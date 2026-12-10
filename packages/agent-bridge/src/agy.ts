import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readdir,readFile,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,extname,join,win32} from 'node:path';
import type {AgentEvent,AgentRunRequest,AgentToolPolicy} from '@line-agent/contracts';
import {AcpClient,AcpError} from './acp/index.js';
import type {AcpAgentInfo,AcpHttpMcpServer,AcpOpenSessionOptions,AcpPermissionRequest,AcpPromptOptions,AcpPromptResult,AcpSessionUpdate,AcpStartOptions} from './acp/index.js';
import type {ResolvedExecutable} from './executable-resolver.js';
import {isAuthenticationDiagnostic,isQuotaExhaustedMessage,isTransientRateLimitMessage,providerFailureResetAt} from './failure.js';
import {redactSensitive} from './redact.js';

/**
 * AGY (Antigravity CLI) provider. One AGY job is one ACP run of `agy acp` (docs/architecture/agy-provider.md, G1).
 * A judge call (`judge` input flag, G3) is the same run with no MCP and no allowed tool. A resident AGY process is in `agy-resident.ts`.
 * The job never uses `agy -p`, `--dangerously-skip-permissions` or the `auto` permission mode, and it never answers `allow_always`.
 */

/** The longest wait for process start, `initialize` and session open together. */
export const AGY_START_TIMEOUT_MS=60_000;
/** The largest image file that goes to the agent as a base64 block. */
export const AGY_IMAGE_MAX_BYTES=5*1024*1024;
const IMAGE_MIME:Readonly<Record<string,string>>={'.png':'image/png','.gif':'image/gif','.webp':'image/webp','.jpg':'image/jpeg','.jpeg':'image/jpeg'};

/** Arguments of `agy acp`. The gemini directory is the app-owned folder `<userData>/agy`; the user's `~/.gemini` is never loaded. */
export function agyArguments(geminiDir:string):string[] {
  return ['acp','--disable-telemetry','--gemini-dir',geminiDir,'--include-default-customizations=false'];
}

/**
 * Name of the linejs MCP server in the AGY session: `linejs-` and the first 8 hex digits of the SHA-256 of the sorted tool scope list.
 * A different scope gives a different name, so AGY does not share its tool description cache between scopes.
 */
export function agyMcpServerName(toolScope:readonly string[]):string {
  const digest=createHash('sha256').update([...toolScope].sort().join('\n')).digest('hex').slice(0,8);
  return `linejs-${digest}`;
}

// ---- permission mapping ----

/** Agent tools that are always refused, whatever their ACP kind is (browser, send_message, schedule, run_workflow, generate_image). */
const REFUSED_TOOL_NAME=/browser|send_message|schedule|run_workflow|generate_image/i;

export interface AgyPermissionVerdict {allow:boolean;reason:string}
const allow=(reason:string):AgyPermissionVerdict=>({allow:true,reason});
const refuse=(reason:string):AgyPermissionVerdict=>({allow:false,reason});

function asRecord(value:unknown):Record<string,unknown> {
  return typeof value==='object'&&value!==null&&!Array.isArray(value)?value as Record<string,unknown>:{};
}
/** The name of the AGY tool that calls an MCP server (checked in the agy 1.5.26 probe: kind `execute`, `rawInput.ServerName`). */
const MCP_TOOL_NAME='call_mcp_tool';

/** The file and command access of an AGY job. The path rules of the policy are checked per request, so they do not reduce this access. */
export function agyRunAccess(tools:AgentToolPolicy):{fileRead:boolean;fileWrite:boolean;localCommands:boolean} {
  return {fileRead:tools.fileRead,fileWrite:tools.fileWrite,localCommands:tools.localTools&&tools.level==='full'};
}

// ---- path check ----

/**
 * Where an AGY file tool may work. `workspace` is the chat work folder. It is not the AGY `cwd` (that is an empty run folder).
 * `geminiDir` (the AGY data folder) is always refused.
 * `deniedDirs` (the protected app folders) follow the most specific match: a path inside an allowed root is allowed, unless a protected folder
 * that is inside that root also contains the path. A protected folder that contains the root itself does not block the root.
 */
export interface AgyPathScope {
  workspace:string;
  deniedDirs:readonly string[];
  geminiDir?:string|undefined;
}

const PATH_KEY=/path|file|dir/i;

/** Every string value under a key that names a path, file or directory (also arrays of strings and nested objects). */
function collectPaths(value:unknown,keyIsPath:boolean,found:string[],depth=0):void {
  if(depth>6) return;
  if(typeof value==='string') {if(keyIsPath&&value.trim()!=='') found.push(value);return;}
  if(Array.isArray(value)) {for(const item of value) collectPaths(item,keyIsPath,found,depth+1);return;}
  if(typeof value==='object'&&value!==null) {
    for(const [key,child] of Object.entries(value as Record<string,unknown>)) collectPaths(child,keyIsPath||PATH_KEY.test(key),found,depth+1);
  }
}

/**
 * True when the path has a drive letter or is a UNC path. AGY resolves a relative path against its own `cwd`, which is an empty folder
 * that sends no permission request. A relative path in a request is therefore refused, and a path with no drive is relative.
 */
function isDriveOrUncPath(path:string):boolean {
  return /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(path);
}
/** True when `target` is `root` or inside it. The compare is case-insensitive (Windows). */
function isInside(root:string,target:string):boolean {
  const relation=win32.relative(win32.resolve(root),win32.resolve(target));
  return relation===''||(!relation.startsWith('..')&&!win32.isAbsolute(relation));
}
function isInsideAny(roots:readonly string[],target:string):boolean {
  return roots.some(root=>isInside(root,target));
}

/**
 * The most specific match wins. `denied` when the path is inside the gemini dir, or inside a protected folder that no allowed root is
 * deeper than; `outside` when no allowed root contains the path; else `ok`.
 */
function pathAccess(roots:readonly string[],denied:readonly string[],geminiDir:string|undefined,target:string):'ok'|'denied'|'outside' {
  if(geminiDir!==undefined&&isInside(geminiDir,target)) return 'denied';
  const containing=roots.filter(root=>isInside(root,target));
  if(containing.length===0) return isInsideAny(denied,target)?'denied':'outside';
  const free=containing.some(root=>!denied.some(dir=>isInside(root,dir)&&isInside(dir,target)));
  return free?'ok':'denied';
}

/** The folders where the job may read (`write` false) or write (`write` true), from the same policy that Claude jobs follow. */
function allowedRoots(tools:AgentToolPolicy,workspace:string,write:boolean):string[] {
  const roots:string[]=[];
  if(write?tools.ownFolderReadOnly!==true:tools.ownFolderUnreadable!==true) roots.push(workspace);
  for(const dir of tools.projectDirs) {
    if(write&&!dir.writable) continue;
    roots.push(dir.path);
    if(dir.aliasPath!==undefined) roots.push(dir.aliasPath);
  }
  if(!write) roots.push(...tools.linkedReadDirs);
  if(tools.workspaceRootDir!==null) roots.push(tools.workspaceRootDir);
  if(tools.attachmentRootDir!=null&&!(write&&tools.level==='read_only')) roots.push(tools.attachmentRootDir);
  return roots;
}

/** Folders and files of the job chat folder that a write must never change, and folders that no access may reach. */
function protectedByPolicy(tools:AgentToolPolicy,workspace:string,target:string,write:boolean):boolean {
  if(tools.chatAttachmentsBlocked===true&&isInside(win32.join(workspace,'附件'),target)) return true;
  if(write&&tools.chatRulesProtected===true) {
    if(isInside(win32.join(workspace,'AGENTS.md'),target)||isInside(win32.join(workspace,'CLAUDE.md'),target)||isInside(win32.join(workspace,'rules'),target)) return true;
  }
  return false;
}

/**
 * The path rule for a file tool. It fails closed:
 * - The request must name at least one path (a string under a key that has `path`, `file` or `dir` in its name).
 * - Each path must be absolute (drive letter or UNC). A relative path is refused: it would start in the empty AGY `cwd`.
 * - Each path must be inside the job workspace or a folder that the job policy allows (project folders, linked folders, the workspace
 *   root, the attachment root). Write access needs a writable folder.
 * - A path inside the AGY gemini dir is always refused. A path inside a protected app folder is refused unless an allowed root that is
 *   deeper than the protected folder contains it (`pathAccess`: the most specific match wins).
 * - A protected chat file or folder of the policy (rule files, attachment folder) is refused.
 */
function pathVerdict(request:AcpPermissionRequest,tools:AgentToolPolicy,scope:AgyPathScope|undefined,write:boolean):AgyPermissionVerdict {
  const reason=write?'file_write':'file_read';
  if(scope===undefined) return refuse(`${reason}_no_scope`);
  const found:string[]=[];
  collectPaths(request.rawInput,false,found);
  if(found.length===0) return refuse(`${reason}_no_path`);
  const roots=allowedRoots(tools,scope.workspace,write);
  for(const path of found) {
    if(!isDriveOrUncPath(path)) return refuse(`${reason}_relative_path`);
    const target=win32.resolve(path);
    const access=pathAccess(roots,scope.deniedDirs,scope.geminiDir,target);
    if(access==='denied') return refuse(`${reason}_denied_dir`);
    if(access==='outside') return refuse(`${reason}_outside`);
    if(protectedByPolicy(tools,scope.workspace,target,write)) return refuse(`${reason}_protected`);
  }
  return allow(reason);
}

/**
 * The decision for one `session/request_permission` of AGY, from the `AgentToolPolicy` of the job.
 * - MCP call: the request must be the tool `call_mcp_tool`, of kind `execute`, with `rawInput.ServerName` equal to the linejs MCP server
 *   of this job (`mcpServerName`). A `call_mcp_tool` request that fails any part is refused. A request of another tool is decided by its
 *   kind only, whatever `ServerName` it carries.
 * - `read`, `search`: `fileRead` and the path rule. `edit`, `delete`, `move`: `fileWrite` and the path rule. `fetch`: `webTools`. `think`: allowed.
 * - `execute`: only for local tools at the `full` level (the same level at which a Claude LINE job runs Bash).
 * - `other`, `switch_mode` and every unknown kind: refused.
 * The path rule needs `scope`. Without it every file tool is refused.
 */
export function agyPermissionVerdict(request:AcpPermissionRequest,tools:AgentToolPolicy,mcpServerName:string|undefined,scope?:AgyPathScope):AgyPermissionVerdict {
  if(request.name===MCP_TOOL_NAME) {
    const server=asRecord(request.rawInput).ServerName;
    return request.kind==='execute'&&mcpServerName!==undefined&&typeof server==='string'&&server===mcpServerName?allow('linejs_mcp'):refuse('mcp_call_refused');
  }
  if(REFUSED_TOOL_NAME.test(request.name??'')||REFUSED_TOOL_NAME.test(request.title)) return refuse('refused_tool');
  switch(request.kind) {
    case 'read':
    case 'search':
      return tools.fileRead?pathVerdict(request,tools,scope,false):refuse('file_read_denied');
    case 'edit':
    case 'delete':
    case 'move':
      return tools.fileWrite?pathVerdict(request,tools,scope,true):refuse('file_write_denied');
    case 'execute':
      return tools.localTools&&tools.level==='full'?allow('shell'):refuse('shell_denied');
    case 'fetch':
      return tools.webTools?allow('web'):refuse('web_denied');
    case 'think':
      return allow('think');
    default:
      return refuse('kind_refused');
  }
}

// ---- real path check ----

/**
 * The real path of `target`. A junction or a symlink in the path is resolved with `fs.realpath`.
 * A path that does not exist yet gets the real path of its nearest existing parent, and the missing names are appended.
 * Any error other than "not found" is thrown, so the caller fails closed.
 */
export async function agyRealPath(target:string):Promise<string> {
  const missing:string[]=[];
  let current=win32.resolve(target);
  for(;;) {
    try {
      const real=await realpath(current);
      return missing.length>0?win32.join(real,...missing.reverse()):real;
    } catch(error) {
      const code=(error as NodeJS.ErrnoException|undefined)?.code;
      if(code!=='ENOENT'&&code!=='ENOTDIR') throw error;
      const parent=win32.dirname(current);
      if(parent===current) throw error;
      missing.push(win32.basename(current));
      current=parent;
    }
  }
}

/** True when one of the request paths of a file tool is not inside the allowed real roots, or is inside a denied real folder. Fails closed on any error. */
async function realPathRefusal(request:AcpPermissionRequest,tools:AgentToolPolicy,scope:AgyPathScope,write:boolean):Promise<string|undefined> {
  const reason=write?'file_write':'file_read';
  try {
    const found:string[]=[];
    collectPaths(request.rawInput,false,found);
    const realWorkspace=await agyRealPath(scope.workspace);
    const realDenied=await Promise.all(scope.deniedDirs.map(dir=>agyRealPath(dir)));
    const realGemini=scope.geminiDir===undefined?undefined:await agyRealPath(scope.geminiDir);
    const realRoots:string[]=[];
    for(const root of allowedRoots(tools,scope.workspace,write)) {
      // A root that cannot be resolved gives no access (fail closed).
      try {realRoots.push(await agyRealPath(root));} catch {/* No access through this root. */}
    }
    for(const path of found) {
      if(!isDriveOrUncPath(path)) return `${reason}_relative_path`;
      const target=await agyRealPath(win32.resolve(path));
      const access=pathAccess(realRoots,realDenied,realGemini,target);
      if(access==='denied') return `${reason}_denied_dir`;
      if(access==='outside') return `${reason}_outside`;
      if(protectedByPolicy(tools,realWorkspace,target,write)) return `${reason}_protected`;
    }
    return undefined;
  } catch {
    return `${reason}_path_unresolved`;
  }
}

/**
 * The decision for one `session/request_permission`: the rule of `agyPermissionVerdict` first, then, for a file tool that passed it,
 * the same path rule on the real paths (junctions and symlinks resolved). A refusal of either step is final.
 */
export async function agyResolvedPermissionVerdict(request:AcpPermissionRequest,tools:AgentToolPolicy,mcpServerName:string|undefined,scope?:AgyPathScope):Promise<AgyPermissionVerdict> {
  const verdict=agyPermissionVerdict(request,tools,mcpServerName,scope);
  if(!verdict.allow||scope===undefined||request.name===MCP_TOOL_NAME) return verdict;
  const write=verdict.reason==='file_write';
  if(!write&&verdict.reason!=='file_read') return verdict;
  const refusal=await realPathRefusal(request,tools,scope,write);
  return refusal===undefined?verdict:refuse(refusal);
}

/**
 * The text that goes to AGY as the prompt. AGY reads a first character `/` as a built-in command (`/goal`, `/schedule`, `/browser`, `/plan`),
 * so such a prompt gets a plain first line before it.
 */
export function agyPromptText(prompt:string):string {
  return /^\s*\//.test(prompt)?`使用者訊息：\n${prompt}`:prompt;
}

/**
 * The option id for a verdict. Only `allow_once` and `reject_once` are ever chosen. Without the needed option the result is
 * `cancelled`, which the client sends as a cancelled outcome. `allow_always` and `reject_always` are never chosen.
 */
export function agyPermissionOption(request:AcpPermissionRequest,verdict:AgyPermissionVerdict):string {
  const wanted=verdict.allow?'allow_once':'reject_once';
  return request.options.find(option=>option.kind===wanted)?.optionId ?? 'cancelled';
}

// ---- failure mapping ----

const AGY_QUOTA_WORDS=['resource_exhausted','resource exhausted','exceeded your current quota','quota will reset','model quota','usage limit'];
const AGY_FORBIDDEN=/\b403\b|permission[_ ]denied|forbidden|account (?:is )?(?:suspended|disabled)|has been suspended/i;
const MAX_MESSAGE=500;

function detailOf(code:string):string {
  const detail=code.toLowerCase().replace(/[^a-z_]+/g,'_').replace(/^_+|_+$/g,'').slice(0,60);
  return detail===''?'acp_error':detail;
}
function shorten(text:string):string {
  return redactSensitive(text).replace(/\s+/g,' ').trim().slice(0,MAX_MESSAGE);
}

/**
 * Maps an error of the ACP run to an existing failure category. The category is the `code` of the event (AUTH_REQUIRED, PROVIDER_LIMIT,
 * PROVIDER_RATE_LIMITED, PROVIDER_FAILED, CLI_EXIT, TIMEOUT, BRIDGE_ERROR). The raw ACP code stays in `detail` (lower case) and in the message.
 */
export function agyFailureEvent(error:unknown,diagnostic:string,observedAt=Date.now()):Extract<AgentEvent,{type:'failed'}> {
  const acp=error instanceof AcpError?error:undefined;
  const raw=acp?.code ?? 'BRIDGE_ERROR';
  const detail=detailOf(acp?.baseCode ?? 'bridge_error');
  const reason=shorten(`${acp?.message ?? (error instanceof Error?error.message:String(error))} ${diagnostic}`);
  const tag=`[${raw}]`;
  const failed=(code:string,message:string,retryable:boolean,extra:{quotaRecoveryAt?:string}={}):Extract<AgentEvent,{type:'failed'}>=>
    ({type:'failed',code,message:`${message} ${tag}`,retryable,detail,...extra});
  if(acp?.baseCode==='ACP_AUTH_REQUIRED') return failed('AUTH_REQUIRED','AGY is not signed in. Sign in with the AGY login of Windows and retry the job.',false);
  if(error instanceof AgyStartTimeoutError) return {type:'failed',code:'TIMEOUT',message:'The AGY process did not start in time. [AGY_START_TIMEOUT]',retryable:false,detail:'agy_start_timeout'};
  if(acp?.baseCode==='ACP_TURN_TIMEOUT') return failed('TIMEOUT','The AGY run did not finish in time.',false);
  if(acp?.baseCode==='ACP_SPAWN_FAILED') return failed('BRIDGE_ERROR','The AGY process could not start.',false);
  if(acp===undefined) return failed('BRIDGE_ERROR','The optional agent could not start.',false);
  const lower=reason.toLowerCase();
  if(isTransientRateLimitMessage(reason)) return failed('PROVIDER_RATE_LIMITED',`AGY is limited for a short time: ${reason}`,true);
  if(isQuotaExhaustedMessage(reason)||AGY_QUOTA_WORDS.some(word=>lower.includes(word))) {
    const quotaRecoveryAt=providerFailureResetAt(reason,observedAt);
    return failed('PROVIDER_LIMIT',`AGY reached its usage limit: ${reason}`,true,quotaRecoveryAt?{quotaRecoveryAt}:{});
  }
  // The 403 pattern is tested on the ACP message and the rpc code only. The stderr text may hold any word.
  if(acp.rpcCode===403||AGY_FORBIDDEN.test(acp.message)) return failed('PROVIDER_FAILED',`AGY refused the account (403): ${reason}`,false);
  if(isAuthenticationDiagnostic(reason)) return failed('AUTH_REQUIRED','AGY is not signed in. Sign in with the AGY login of Windows and retry the job.',false);
  if(acp.baseCode==='ACP_PROCESS_EXITED') return failed('CLI_EXIT',`The agent CLI exited unsuccessfully.${reason?` ${reason}`:''}`,false);
  return failed('PROVIDER_FAILED',`AGY could not finish this job: ${reason}`,false);
}

// ---- run ----

/** The part of `AcpClient` that the AGY run uses. A test passes a fake. */
export interface AgyAcpClient {
  readonly hasExited:boolean;
  start(options:AcpStartOptions):Promise<void>;
  initialize():Promise<AcpAgentInfo>;
  openSession(options:AcpOpenSessionOptions):Promise<{sessionId:string;loaded:boolean}>;
  prompt(options:AcpPromptOptions):Promise<AcpPromptResult>;
  cancel():void;
  close():Promise<void>;
  getStderr():string;
}

export interface AgyRunInput {
  /** The validated request (provider `agy`). `imagePaths` are already checked against the workspace roots. */
  request:AgentRunRequest;
  workspace:string;
  executable:ResolvedExecutable;
  /** `<userData>/agy`, passed to `--gemini-dir`. */
  geminiDir:string;
  /** App-private folders (for example the secrets folder). File tools never reach them, even inside an allowed root. */
  protectedDirectories?:readonly string[]|undefined;
  parentEnv?:NodeJS.ProcessEnv|undefined;
  /** Text for `_meta.antigravity.systemPrompt.append`. */
  systemPrompt:string;
  /** The tool names that the job MCP token can use. It selects the MCP server name. */
  toolScope:readonly string[];
  /** Turn timeout in ms. Without it the turn has no limit. */
  timeoutMs?:number|undefined;
  startTimeoutMs?:number|undefined;
  createClient?:(()=>AgyAcpClient)|undefined;
  /** Called once when the ACP work ends (completed, failed or cancelled). The caller revokes the job MCP token here. */
  onEnd?:(()=>void)|undefined;
  /**
   * Judge run (G3). The run has no MCP server, every `request_permission` gets `reject_once` (also `think`), and a timeout never keeps
   * a partial text: the caller must treat a judge answer that is not complete as no answer.
   */
  judge?:boolean|undefined;
}

/** `_meta` of session/new and session/load: the system prompt of the app is appended to the agent system prompt. */
export function agySessionMeta(systemPrompt:string):Record<string,unknown> {
  return {antigravity:{systemPrompt:{append:systemPrompt}}};
}

/**
 * The system prompt of an AGY run with tools: the given text, then one line with the absolute path of the chat work folder.
 * AGY works in an empty `cwd`, so the work folder must be named in the prompt.
 */
export function agySystemPrompt(systemPrompt:string,workspace:string):string {
  const line=`Your chat work folder is "${workspace}". Do all file work in this folder and use absolute paths. The current directory is empty and temporary.`;
  return systemPrompt.trim()===''?line:`${systemPrompt}\n\n${line}`;
}

// ---- empty run folder ----

export const AGY_CWD_DIRECTORY='agy-cwd';
/** The parent of the empty run folders: `<userData>/agy-cwd`, next to the AGY data folder `<userData>/agy`. */
export function agyCwdRoot(geminiDir:string):string {
  return join(dirname(geminiDir),AGY_CWD_DIRECTORY);
}
const CWD_REMOVE_OPTIONS={recursive:true,force:true,maxRetries:5,retryDelay:100} as const;

/**
 * Makes the empty run folder `<root>/<runId>` and returns its path. AGY reads and writes every path inside its `cwd` without a permission
 * request, so the `cwd` of a run is never the chat work folder. A leftover folder of the same name is emptied.
 */
export async function prepareAgyCwd(root:string,runId:string=randomUUID()):Promise<string> {
  const directory=join(root,runId);
  await rm(directory,CWD_REMOVE_OPTIONS);
  await mkdir(directory,{recursive:true});
  return directory;
}
/** Removes one run folder. Best effort: a folder that stays is removed by `cleanupAgyCwds` at the next start. */
export async function removeAgyCwd(directory:string):Promise<void> {
  await rm(directory,CWD_REMOVE_OPTIONS).catch(()=>undefined);
}
/**
 * Removes the run folders of `<root>` that are older than `before` (default: now). Call it at app start, when no AGY process of this
 * app runs. A folder that a run makes after `before` is kept. Returns the number of removed folders.
 */
export async function cleanupAgyCwds(root:string,options:{before?:number}={}):Promise<number> {
  const before=options.before ?? Date.now();
  let names:string[];
  try {names=await readdir(root);} catch {return 0;}
  let removed=0;
  for(const name of names) {
    const path=join(root,name);
    try {
      if((await stat(path)).mtimeMs>=before) continue;
      await rm(path,CWD_REMOVE_OPTIONS);
      removed+=1;
    } catch {/* An entry that cannot be read or removed stays for the next cleanup. */}
  }
  return removed;
}

/** The AGY process, `initialize` or the session open did not finish in the start time limit. It has its own failure detail `agy_start_timeout`. */
export class AgyStartTimeoutError extends AcpError {
  constructor() {super('ACP_TURN_TIMEOUT','The AGY process did not start in time');}
}

/** Rejects with `AgyStartTimeoutError` when `work` does not end in `ms`. */
export async function withTimeout<T>(work:Promise<T>,ms:number):Promise<T> {
  let timer:NodeJS.Timeout|undefined;
  const deadline=new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new AgyStartTimeoutError()),ms);});
  try {return await Promise.race([work,deadline]);} finally {if(timer) clearTimeout(timer);}
}

const text=(value:unknown):string|undefined=>typeof value==='string'&&value.trim()!==''?value:undefined;

/** One AGY job. `events()` yields the job events and ends after exactly one terminal event (completed, failed or cancelled). */
export class AgyRun {
  private cancelled=false;
  private client:AgyAcpClient|undefined;
  private promptActive=false;
  private revoked=false;
  private exitedResolve:()=>void=()=>undefined;
  /** Resolves when the AGY process has exited, or at once when none was started. */
  readonly exited:Promise<void>=new Promise<void>(resolve=>{this.exitedResolve=resolve;});

  constructor(private readonly input:AgyRunInput) {}

  get isCancelled():boolean {return this.cancelled;}

  /** Cancel the run: `session/cancel` during a turn (the client kills the process after 5 s), otherwise close the process. */
  async cancel():Promise<void> {
    this.cancelled=true;
    const client=this.client;
    if(!client||client.hasExited) return;
    if(this.promptActive) client.cancel();
    else await client.close();
    await this.exited;
  }

  private revoke():void {
    if(this.revoked) return;
    this.revoked=true;
    try {this.input.onEnd?.();} catch {/* Revoke is best effort; durable job state still fences requests. */}
  }

  async *events():AsyncGenerator<AgentEvent> {
    const queue:AgentEvent[]=[];
    let wake:(()=>void)|undefined;
    let ended=false;
    const push=(event:AgentEvent)=>{queue.push(event);const resume=wake;wake=undefined;resume?.();};
    const work=this.execute(push).finally(()=>{ended=true;const resume=wake;wake=undefined;resume?.();});
    try {
      for(;;) {
        while(queue.length>0) yield queue.shift() as AgentEvent;
        if(ended) break;
        await new Promise<void>(resolve=>{wake=resolve;});
      }
    } finally {
      // A consumer that stops early ends the run.
      if(!ended) await this.cancel().catch(()=>undefined);
      await work.catch(()=>undefined);
      this.revoke();
      this.exitedResolve();
    }
  }

  private async execute(push:(event:AgentEvent)=>void):Promise<void> {
    const {request,workspace,executable,geminiDir}=this.input;
    let output='';
    let hadToolActivity=false;
    let hadEffectiveOutput=false;
    let toolCount=0;
    const flagged=(event:Extract<AgentEvent,{type:'failed'}>):AgentEvent=>({...event,hadToolActivity,hadEffectiveOutput});
    let created:AgyAcpClient|undefined;
    let terminal:AgentEvent|undefined;
    /** The empty run folder: the process cwd and the session cwd. It is removed after the process closes. */
    let runCwd:string|undefined;
    try {
      // A `break run` leaves the block with `terminal` set. A `return` here would skip the push after the finally block.
      run: {
      // The client is made inside the try, so a failure here also ends with a terminal event.
      const client=(this.input.createClient??(()=>new AcpClient()))();
      created=client;
      this.client=client;
      const mcp=request.mcp;
      const serverName=mcp?agyMcpServerName(this.input.toolScope):undefined;
      const mcpServers:AcpHttpMcpServer[]=mcp&&serverName?[{type:'http',name:serverName,url:mcp.endpoint,headers:[{name:'Authorization',value:`Bearer ${mcp.token}`}]}]:[];
      let images:Array<{data:string;mimeType:string}>;
      try {
        images=await readImages(request.imagePaths ?? []);
      } catch {
        terminal={type:'failed',code:'ATTACHMENT_MISSING',message:'An attached image is missing, too large or not a supported image.',retryable:false};
        break run;
      }
      if(this.cancelled) {terminal={type:'cancelled'};break run;}
      try {
        runCwd=await prepareAgyCwd(agyCwdRoot(geminiDir));
      } catch {
        terminal={type:'failed',code:'AGY_CWD_FAILED',message:'The AGY run folder could not be prepared.',retryable:false,detail:'agy_cwd_failed'};
        break run;
      }
      // A cancel can arrive while the folder is made. Do not start the process then. The finally block removes the folder.
      if(this.cancelled) {terminal={type:'cancelled'};break run;}
      const cwd=runCwd;
      // A judge run has no tools, so its system prompt does not name the work folder.
      const systemPrompt=this.input.judge===true?this.input.systemPrompt:agySystemPrompt(this.input.systemPrompt,workspace);
      const startTimeoutMs=this.input.startTimeoutMs ?? AGY_START_TIMEOUT_MS;
      const opened=await withTimeout((async()=>{
        await client.start({command:executable.file,args:[...executable.prefixArgs,...agyArguments(geminiDir)],cwd,
          ...(this.input.parentEnv?{parentEnv:this.input.parentEnv}:{}),onExit:()=>this.exitedResolve()});
        await client.initialize();
        return client.openSession({cwd,mcpServers,meta:agySessionMeta(systemPrompt),
          ...(request.resumeSessionId?{resumeSessionId:request.resumeSessionId}:{})});
      })(),startTimeoutMs);
      if(this.cancelled) {terminal={type:'cancelled'};break run;}
      if(request.resumeSessionId!==undefined&&!opened.loaded) {
        terminal={type:'failed',code:'RESUME_NOT_FOUND',message:'The saved AGY session was not found.',retryable:true,detail:'resume_not_found'};
        break run;
      }
      push({type:'started',externalSessionId:opened.sessionId,workspacePath:workspace});
      this.promptActive=true;
      // The gemini dir and the protected folders of the app are never open to file tools.
      const pathScope:AgyPathScope={workspace,geminiDir,deniedDirs:[geminiDir,...(this.input.protectedDirectories ?? [])]};
      const result=await client.prompt({
        text:agyPromptText(request.prompt),
        ...(images.length>0?{images}:{}),
        ...(this.input.timeoutMs!==undefined?{timeoutMs:this.input.timeoutMs}:{}),
        onText:chunk=>{output+=chunk;if(chunk.trim()!=='') hadEffectiveOutput=true;push({type:'text_delta',text:chunk});},
        onUpdate:update=>{
          const events=toolEvents(update,()=>`tool-${++toolCount}`);
          if(events.length>0) hadToolActivity=true;
          for(const event of events) push(event);
        },
        onPermission:async permission=>this.input.judge===true
          ?agyPermissionOption(permission,refuse('judge_no_tools'))
          :agyPermissionOption(permission,await agyResolvedPermissionVerdict(permission,request.tools,serverName,pathScope)),
      });
      this.promptActive=false;
      const finalText=output.trim();
      if(result.stopReason==='end_turn') terminal={type:'completed',finalText};
      else if(result.stopReason==='cancelled') terminal={type:'cancelled'};
      else terminal=flagged({type:'failed',code:'PROVIDER_FAILED',message:`AGY stopped the turn (${shorten(String(result.stopReason))}).`,retryable:false,detail:detailOf(`stop_${String(result.stopReason)}`)});
      }
    } catch(error) {
      this.promptActive=false;
      const acp=error instanceof AcpError?error:undefined;
      if(this.cancelled||acp?.baseCode==='ACP_CANCELLED') terminal={type:'cancelled'};
      else if(acp?.baseCode==='ACP_TURN_TIMEOUT'&&output.trim()!==''&&this.input.judge!==true) {
        // A timeout keeps the text that already came (the same rule as a Codex run).
        terminal={type:'completed',finalText:`回覆逾時，保留已收到的內容：\n\n${output.trim()}`,partial:true};
      } else terminal=flagged(agyFailureEvent(error,created?.getStderr() ?? ''));
    } finally {
      // The job MCP token ends with the ACP work, before the process is closed.
      this.revoke();
      await created?.close().catch(()=>undefined);
      if(runCwd!==undefined) await removeAgyCwd(runCwd);
      this.exitedResolve();
    }
    if(terminal!==undefined) push(terminal);
  }
}

/** The job events of one `session/update`. A tool call starts a tool; a finished tool call completes it. */
export function toolEvents(update:AcpSessionUpdate,nextId:()=>string):AgentEvent[] {
  const raw=asRecord(update.rawInput);
  const id=text(update.toolCallId);
  if(update.sessionUpdate==='tool_call') {
    const name=text(raw.ToolName) ?? text(update.name) ?? text(update.title) ?? 'tool';
    return [{type:'tool_started',toolName:name,toolUseId:id ?? nextId()}];
  }
  if(update.sessionUpdate==='tool_call_update'&&(update.status==='completed'||update.status==='failed')&&id!==undefined) {
    const title=text(update.title) ?? '';
    return [{type:'tool_completed',toolUseId:id,summary:update.status==='failed'?`${title} (failed)`.trim():title}];
  }
  return [];
}

export async function readImages(paths:readonly string[]):Promise<Array<{data:string;mimeType:string}>> {
  const images:Array<{data:string;mimeType:string}>=[];
  for(const path of paths) {
    const mimeType=IMAGE_MIME[extname(path).toLowerCase()];
    if(mimeType===undefined) throw new Error('Unsupported image type');
    if((await stat(path)).size>AGY_IMAGE_MAX_BYTES) throw new Error('Image is too large');
    images.push({data:(await readFile(path)).toString('base64'),mimeType});
  }
  return images;
}

// ---- quota ----

/** Arguments of the quota query. */
export const AGY_USAGE_ARGUMENTS:readonly string[]=['usage','--json'];
export const AGY_USAGE_TIMEOUT_MS=15_000;
export const AGY_USAGE_MAX_BYTES=256_000;

/**
 * The JSON value in the output of `agy usage --json`. The parse is linear: first the whole trimmed output, then the first line that starts
 * with `{` (a line of text may come before the JSON). The shape of the value is not fixed here. The result is `undefined` when neither
 * parses.
 */
export function parseAgyUsageOutput(output:string):unknown {
  const trimmed=output.trim();
  if(trimmed==='') return undefined;
  try {return JSON.parse(trimmed) as unknown;} catch {/* The output has other text. Try the first line that starts with a brace. */}
  const line=trimmed.split(/\r?\n/).find(item=>item.trimStart().startsWith('{'));
  if(line===undefined) return undefined;
  try {return JSON.parse(line.trim()) as unknown;} catch {return undefined;}
}

// ---- AGY home folder ----

/** The CLI data root inside the gemini directory. AGY reads its `settings.json` from here. */
export const AGY_DATA_DIRECTORY='antigravity-cli';
export const AGY_SETTINGS_FILE='settings.json';
/**
 * The content of `<geminiDir>/antigravity-cli/settings.json`.
 * `toolPermission:"strict"` makes AGY ask before every tool action, file reads included, even when a rule matches.
 * The rule lists stay empty: the app decides each call through `agyPermissionVerdict`.
 */
export const AGY_SETTINGS={toolPermission:'strict',agentMode:'',permissions:{allow:[] as string[],ask:[] as string[],deny:[] as string[]}} as const;

/** The writes of `settings.json` of this process run one after the other. */
let settingsWrites:Promise<unknown>=Promise.resolve();
let settingsWriteCount=0;

/**
 * Writes `<geminiDir>/antigravity-cli/settings.json`. The file is overwritten on each call. Call it before every AGY run.
 * The content goes to a temporary file in the same folder, and a rename puts it in place, so a reader never sees a partial file.
 * The writes are serialized, so two jobs that start together do not write at the same time.
 */
export function writeAgySettings(geminiDir:string):Promise<void> {
  const write=async():Promise<void> => {
    const directory=join(geminiDir,AGY_DATA_DIRECTORY);
    await mkdir(directory,{recursive:true});
    const temporary=join(directory,`${AGY_SETTINGS_FILE}.${process.pid}.${++settingsWriteCount}.tmp`);
    try {
      await writeFile(temporary,`${JSON.stringify(AGY_SETTINGS,null,2)}\n`,'utf8');
      await rename(temporary,join(directory,AGY_SETTINGS_FILE));
    } catch(error) {
      await rm(temporary,{force:true}).catch(()=>undefined);
      throw error;
    }
  };
  const result=settingsWrites.then(write,write);
  settingsWrites=result.catch(()=>undefined);
  return result;
}

export const AGY_CONVERSATION_MAX_AGE_MS=7*24*60*60*1000;
const CONVERSATION_ROOTS=['antigravity','antigravity-cli'] as const;
const CONVERSATION_FOLDERS=['conversations','brain'] as const;
const CONVERSATION_ENTRY=/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.db(?:-wal|-shm)?)?$/i;

async function newestMtime(path:string):Promise<number> {
  const facts=await stat(path);
  let newest=facts.mtimeMs;
  if(facts.isDirectory()) for(const child of await readdir(path)) newest=Math.max(newest,await newestMtime(join(path,child)));
  return newest;
}

/**
 * Removes the AGY conversation data of `<geminiDir>` that is older than 7 days: the entries `<id>.db`, `<id>.db-wal`, `<id>.db-shm`
 * of `conversations` and the folders `<id>` of `brain`, under `antigravity` and `antigravity-cli`. The data keeps the token string of the
 * job, so it must not stay. All entries of one conversation id are removed together, and only when each is older than the limit.
 * Other files (`settings.json`, state, caches) are never touched. Returns the number of removed entries.
 */
export async function cleanupAgyConversations(geminiDir:string,options:{maxAgeMs?:number;now?:number}={}):Promise<number> {
  const cutoff=(options.now ?? Date.now())-(options.maxAgeMs ?? AGY_CONVERSATION_MAX_AGE_MS);
  let removed=0;
  for(const root of CONVERSATION_ROOTS) {
    // The same conversation id has entries in both folders; the decision is made per folder and id.
    for(const folder of CONVERSATION_FOLDERS) {
      const directory=join(geminiDir,root,folder);
      let names:string[];
      try {names=await readdir(directory);} catch {continue;}
      const groups=new Map<string,string[]>();
      for(const name of names) {
        const id=CONVERSATION_ENTRY.exec(name)?.[1]?.toLowerCase();
        if(id!==undefined) groups.set(id,[...(groups.get(id) ?? []),name]);
      }
      for(const members of groups.values()) {
        try {
          const newest=Math.max(...await Promise.all(members.map(name=>newestMtime(join(directory,name)))));
          if(newest>=cutoff) continue;
          for(const name of members) {await rm(join(directory,name),{recursive:true,force:true});removed+=1;}
        } catch {/* An entry that cannot be read or removed stays for the next cleanup. */}
      }
    }
  }
  return removed;
}
