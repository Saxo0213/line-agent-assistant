import type {AgentEvent,AgentRunRequest} from '@line-agent/contracts';
import {AcpClient,AcpError} from './acp/index.js';
import type {AcpHttpMcpServer} from './acp/index.js';
import {AGY_START_TIMEOUT_MS,agyArguments,agyCwdRoot,agyFailureEvent,agyMcpServerName,agyPermissionOption,agyPromptText,agyResolvedPermissionVerdict,agySessionMeta,agySystemPrompt,prepareAgyCwd,readImages,removeAgyCwd,toolEvents,withTimeout} from './agy.js';
import type {AgyAcpClient,AgyPathScope} from './agy.js';
import type {ResolvedExecutable} from './executable-resolver.js';
import type {ResidentHost,ResidentSteerResult} from './resident.js';

/**
 * Resident AGY (docs/architecture/agy-provider.md, G3). One `agy acp` process serves all turns of one resident key, and its ACP session
 * stays open between the turns. `ResidentHost` keeps the registry of the process (key lock, idle reap, capacity, stale mark, reset, close
 * listeners); this module runs the turns.
 *
 * Map of the steps of the Claude resident (resident.ts `runTurn`) to ACP:
 * - New turn: `session/prompt` on the open session. A new process opens the session with `session/new`, or `session/load` with the stored
 *   session id when the app has one (after an app restart or an idle reap).
 * - Steer (a new message during a turn): ACP has no input during a turn, and a cancel can repeat a side effect that already happened.
 *   So the running prompt is NOT cancelled. The message is held. When the prompt ends with `end_turn`, its text goes out as
 *   `segment_completed` (as the Claude `segment_result`), and all held messages go, in order, as ONE next `session/prompt` of the same
 *   session. `steer_echo` is sent at that moment. The job ends after the last prompt. If the process dies while messages are held, they
 *   return as `unechoedSteers`.
 * - Interrupt: `session/cancel`. The turn ends with `interrupted`. The process and the session stay.
 * - Stall and timeout: the same limits as the Claude resident. Both reset the entry (the cancelled turn can still write).
 * - Job token: the resident MCP token is made when the process starts (`bindMcp(true)`) and is in the header of the ACP session. It is
 *   rebound to each job (`bindMcp(false)`) and released when the process closes (`onResidentClosed`).
 */

/** The text of the next prompt after a steer: every held message, in order. Each message already has the steer header line of the app. */
export function agySteerPrompt(steers:readonly string[]):string {
  return steers.join('\n\n');
}

type CancelReason='interrupt'|'stall';
interface SteerLine {uuid:string;text:string}
interface TurnState {jobId:string;promptActive:boolean;steers:SteerLine[];cancelReason:CancelReason|undefined}

/** One resident AGY process with its open ACP session. It is the process object of the host entry. */
export class AgyResidentProcess {
  turn:TurnState|undefined;
  sessionId:string|undefined;
  serverName:string|undefined;
  pathScope:AgyPathScope|undefined;
  /** The empty run folder of the session (process cwd and session cwd). It is removed when the process has exited. */
  cwd:string|undefined;
  private finished=false;
  private closing:Promise<void>|undefined;
  private resolveExit:()=>void=()=>undefined;
  /** Settles when the AGY process has exited, or when it is closed. */
  readonly exited:Promise<void>=new Promise<void>(resolve=>{this.resolveExit=resolve;});
  constructor(readonly client:AgyAcpClient) {}
  markExited():void {this.finished=true;this.resolveExit();}
  /** True when the process has exited or was closed. */
  get isFinished():boolean {return this.finished;}
  /** Keep the run folder of this process. A process that has exited already gives the folder up at once. */
  adoptCwd(directory:string):void {
    this.cwd=directory;
    if(this.finished) void removeAgyCwd(directory);
  }
  /** Close the process. The call is safe to repeat. */
  cancel():Promise<void> {
    return this.closing??=(async()=>{
      try {await this.client.close();} catch {/* The process is gone. */}
      this.markExited();
    })();
  }
  /** Hold a new message of the running turn, in order. The running prompt is NOT cancelled. 'too_late' when no prompt of this job runs. */
  steer(jobId:string,text:string,uuid:string):ResidentSteerResult {
    const turn=this.turn;
    if(this.client.hasExited) return 'unsupported';
    if(!turn||turn.jobId!==jobId||!turn.promptActive) return 'too_late';
    turn.steers.push({uuid,text});
    return 'accepted';
  }
  /** Cancel the running prompt of this job. The turn ends with `interrupted`. */
  interrupt(jobId:string):boolean {
    const turn=this.turn;
    if(this.client.hasExited||!turn||turn.jobId!==jobId||!turn.promptActive) return false;
    turn.cancelReason='interrupt';
    this.client.cancel();
    return true;
  }
}

export interface AgyResidentTurnInput {
  host:ResidentHost;
  key:string;
  /** Hash of everything that is fixed for the process. A change replaces the process (the caller checks it). */
  argsHash:string;
  /** The validated request of this turn (provider `agy`). `tools` and `prompt` are the ones of this turn. */
  request:AgentRunRequest;
  workspace:string;
  executable:ResolvedExecutable;
  geminiDir:string;
  protectedDirectories?:readonly string[]|undefined;
  parentEnv?:NodeJS.ProcessEnv|undefined;
  /** Text for `_meta.antigravity.systemPrompt.append`; used when a new process opens its session. */
  systemPrompt:string;
  /** The MCP launch of a new process. Absent for a live process, and for a process without MCP. */
  mcp?:{endpoint:string;token:string}|undefined;
  toolScope:readonly string[];
  timeoutMs:number;
  /** 0 = stall check off. */
  stallMs:number;
  startTimeoutMs?:number|undefined;
  cancelled():boolean;
  /** True for the process of a resident schedule (see ResidentInfo.pinned). */
  pinned?:boolean|undefined;
  /** Called when the host entry exists (the caller keeps its process for the job cancel). */
  onReady?:(()=>void)|undefined;
  createClient?:(()=>AgyAcpClient)|undefined;
}

/** The resident AGY processes of one bridge. */
export class AgyResidents {
  private readonly processes=new Map<string,AgyResidentProcess>();

  has(key:string):boolean {return this.processes.has(key);}
  /** The answer of a steer, or undefined when this key has no AGY process. */
  steer(key:string,jobId:string,text:string,uuid:string):ResidentSteerResult|undefined {
    return this.processes.get(key)?.steer(jobId,text,uuid);
  }
  /** The answer of an interrupt, or undefined when this key has no AGY process. */
  interrupt(key:string,jobId:string):boolean|undefined {
    return this.processes.get(key)?.interrupt(jobId);
  }

  /** One turn. It yields the job events and ends after exactly one terminal event (completed, failed, cancelled or interrupted). */
  async *turn(input:AgyResidentTurnInput):AsyncGenerator<AgentEvent> {
    const queue:AgentEvent[]=[];
    let wake:(()=>void)|undefined;
    let ended=false;
    const push=(event:AgentEvent)=>{queue.push(event);const resume=wake;wake=undefined;resume?.();};
    const work=this.execute(input,push).finally(()=>{ended=true;const resume=wake;wake=undefined;resume?.();});
    try {
      for(;;) {
        while(queue.length>0) yield queue.shift() as AgentEvent;
        if(ended) break;
        await new Promise<void>(resolve=>{wake=resolve;});
      }
    } finally {
      // A consumer that stops early ends the process: the cancelled prompt can still write.
      if(!ended) input.host.reset(input.key);
      await work.catch(()=>undefined);
    }
  }

  private async execute(input:AgyResidentTurnInput,push:(event:AgentEvent)=>void):Promise<void> {
    const {host,key,request,workspace}=input;
    let output='';
    let hadToolActivity=false;
    let hadEffectiveOutput=false;
    let toolCount=0;
    /** The ids of the tool calls that started and have not completed in the running prompt. */
    const openToolIds=new Set<string>();
    let completed=false;
    let terminal:AgentEvent|undefined;
    let active:AgyResidentProcess|undefined;
    const flagged=(event:Extract<AgentEvent,{type:'failed'}>):AgentEvent=>({...event,hadToolActivity,hadEffectiveOutput});
    const fail=(code:string,message:string,extra:{detail?:string;unechoedSteers?:string[]}={}):Extract<AgentEvent,{type:'failed'}>=>
      ({type:'failed',code,message,retryable:false,...(extra.detail?{detail:extra.detail}:{}),
        ...(extra.unechoedSteers&&extra.unechoedSteers.length>0?{unechoedSteers:extra.unechoedSteers}:{})});
    try {
      run: {
      let images:Array<{data:string;mimeType:string}>;
      try {images=await readImages(request.imagePaths ?? []);}
      catch {terminal={type:'failed',code:'ATTACHMENT_MISSING',message:'An attached image is missing, too large or not a supported image.',retryable:false};break run;}
      if(input.cancelled()) {terminal={type:'cancelled'};break run;}
      let fresh=false;
      host.ensureExternal(key,input.argsHash,()=>{
        const created=new AgyResidentProcess((input.createClient??(()=>new AcpClient()))());
        this.processes.set(key,created);
        fresh=true;
        void created.exited.then(async()=>{
          if(this.processes.get(key)===created) this.processes.delete(key);
          if(created.cwd!==undefined) await removeAgyCwd(created.cwd);
        });
        return created;
      },{cwd:workspace,...(input.pinned===true?{pinned:true}:{})});
      active=this.processes.get(key);
      input.onReady?.();
      if(active===undefined||!host.beginExternalTurn(key,request.jobId)) {
        host.reset(key);
        terminal=fail('CLI_EXIT','The agent CLI exited unsuccessfully.');
        break run;
      }
      const resident=active;
      const client=resident.client;
      if(input.cancelled()) {host.reset(key);terminal={type:'cancelled'};break run;}
      if(fresh) {
        const serverName=input.mcp?agyMcpServerName(input.toolScope):undefined;
        const mcpServers:AcpHttpMcpServer[]=input.mcp&&serverName?[{type:'http',name:serverName,url:input.mcp.endpoint,headers:[{name:'Authorization',value:`Bearer ${input.mcp.token}`}]}]:[];
        resident.serverName=serverName;
        // The gemini dir and the protected folders of the app are never open to file tools.
        resident.pathScope={workspace,geminiDir:input.geminiDir,deniedDirs:[input.geminiDir,...(input.protectedDirectories ?? [])]};
        // The cwd of the session is an empty folder of its own: AGY reads and writes inside its cwd with no permission request. A new
        // folder is made for each process, also for `session/load` after an app restart (the old folder was removed with its process).
        let cwd:string;
        try {
          cwd=await prepareAgyCwd(agyCwdRoot(input.geminiDir));
        } catch {
          host.reset(key);
          terminal=fail('AGY_CWD_FAILED','The AGY run folder could not be prepared.',{detail:'agy_cwd_failed'});
          break run;
        }
        resident.adoptCwd(cwd);
        // A reset or a cancel can arrive while the folder is made. Do not start the process then. `adoptCwd` or the exit handler removes the folder.
        if(resident.isFinished||input.cancelled()) {
          host.reset(key);
          terminal=input.cancelled()?{type:'cancelled'}:fail('CLI_EXIT','The agent CLI exited unsuccessfully.');
          break run;
        }
        const opened=await withTimeout((async()=>{
          await client.start({command:input.executable.file,args:[...input.executable.prefixArgs,...agyArguments(input.geminiDir)],cwd,
            ...(input.parentEnv?{parentEnv:input.parentEnv}:{}),onExit:()=>resident.markExited()});
          await client.initialize();
          return client.openSession({cwd,mcpServers,meta:agySessionMeta(agySystemPrompt(input.systemPrompt,workspace)),
            ...(request.resumeSessionId?{resumeSessionId:request.resumeSessionId}:{})});
        })(),input.startTimeoutMs ?? AGY_START_TIMEOUT_MS);
        if(input.cancelled()) {host.reset(key);terminal={type:'cancelled'};break run;}
        if(request.resumeSessionId!==undefined&&!opened.loaded) {
          host.reset(key);
          terminal={type:'failed',code:'RESUME_NOT_FOUND',message:'The saved AGY session was not found.',retryable:true,detail:'resume_not_found'};
          break run;
        }
        resident.sessionId=opened.sessionId;
        host.setCapturedSessionId(key,opened.sessionId);
      } else if(client.hasExited||resident.sessionId===undefined) {
        host.reset(key);
        terminal=fail('CLI_EXIT','The agent CLI exited unsuccessfully.');
        break run;
      }
      const sessionId=resident.sessionId as string;
      const turn:TurnState={jobId:request.jobId,promptActive:false,steers:[],cancelReason:undefined};
      resident.turn=turn;
      const scope=resident.pathScope as AgyPathScope;
      let message=request.prompt;
      let sentImages=false;
      const deadline=Date.now()+input.timeoutMs;
      push({type:'started',externalSessionId:sessionId,workspacePath:workspace});
      for(;;) {
        if(input.cancelled()) {host.reset(key);terminal={type:'cancelled'};break run;}
        const remaining=deadline-Date.now();
        if(remaining<=0) {host.reset(key);terminal=flagged(fail('TIMEOUT','The CLI did not finish in time.',{unechoedSteers:turn.steers.map(line=>line.uuid)}));break run;}
        output='';
        // The tool calls of an earlier prompt that never completed must not keep the stall check off for this prompt.
        openToolIds.clear();
        turn.cancelReason=undefined;
        let lastEvent=Date.now();
        let stalledMs=0;
        const watchdog=input.stallMs>0?setInterval(()=>{
          if(turn.cancelReason!==undefined) return;
          if(openToolIds.size>0||(host.info(key)?.toolCallsInFlight ?? 0)>0) {lastEvent=Date.now();return;}
          if(Date.now()-lastEvent>=input.stallMs) {stalledMs=Date.now()-lastEvent;turn.cancelReason='stall';client.cancel();}
        },Math.max(1,Math.min(500,input.stallMs))):undefined;
        turn.promptActive=true;
        let stopReason:string;
        try {
          const result=await client.prompt({
            text:agyPromptText(message),
            ...(!sentImages&&images.length>0?{images}:{}),
            timeoutMs:remaining,
            onText:chunk=>{lastEvent=Date.now();host.touchExternal(key);output+=chunk;if(chunk.trim()!=='') hadEffectiveOutput=true;push({type:'text_delta',text:chunk});},
            onUpdate:update=>{
              lastEvent=Date.now();
              host.touchExternal(key);
              for(const event of toolEvents(update,()=>`tool-${++toolCount}`)) {
                hadToolActivity=true;
                if(event.type==='tool_started') openToolIds.add(event.toolUseId);
                else if(event.type==='tool_completed') openToolIds.delete(event.toolUseId);
                push(event);
              }
            },
            // The tool policy is the one of this turn. The MCP server name and the path scope are the ones of the process.
            onPermission:async permission=>{lastEvent=Date.now();return agyPermissionOption(permission,await agyResolvedPermissionVerdict(permission,request.tools,resident.serverName,scope));},
          });
          sentImages=true;
          stopReason=result.stopReason;
        } catch(error) {
          turn.promptActive=false;
          const acp=error instanceof AcpError?error:undefined;
          const unechoed=turn.steers.map(line=>line.uuid);
          if(input.cancelled()) {host.reset(key);terminal={type:'cancelled'};break run;}
          if(acp?.baseCode==='ACP_CANCELLED') {
            const reason=turn.cancelReason;
            if(reason==='stall') {host.reset(key);terminal=flagged(fail('TURN_STALLED',`No CLI output for ${Math.round((stalledMs||input.stallMs)/1000)}s.`,{unechoedSteers:unechoed}));break run;}
            if(reason==='interrupt') {
              // The process and the session stay, unless the agent did not end the turn in time and the client closed it.
              // Held messages had no echo: they go back to the caller.
              if(client.hasExited) host.reset(key);
              terminal={type:'interrupted',...(unechoed.length>0?{unechoedSteers:unechoed}:{})};
              break run;
            }
            // The agent ended the turn with a cancel that this client did not ask for: the entry is reset (as Claude) and held messages return.
            host.reset(key);
            terminal=flagged(fail('CLI_EXIT','The agent CLI exited unsuccessfully.',{unechoedSteers:unechoed}));
            break run;
          }
          host.reset(key);
          terminal=acp?.baseCode==='ACP_TURN_TIMEOUT'
            ?flagged(fail('TIMEOUT','The CLI did not finish in time.',{unechoedSteers:unechoed}))
            // A process that dies while messages are held gives them back to the caller (no echo was sent).
            :flagged({...agyFailureEvent(error,client.getStderr()),...(unechoed.length>0?{unechoedSteers:unechoed}:{})});
          break run;
        } finally {
          turn.promptActive=false;
          if(watchdog) clearInterval(watchdog);
        }
        // Messages held during this prompt: when the prompt ends with end_turn, they go in order as ONE next prompt of the same session.
        // The text of the ended prompt is a segment result (the same event as a Claude `segment_result`), then the echo of each message.
        if(stopReason==='end_turn'&&turn.steers.length>0) {
          const text=output.trim();
          if(text!=='') push({type:'segment_completed',finalText:text});
          const lines=turn.steers.splice(0);
          message=agySteerPrompt(lines.map(line=>line.text));
          for(const line of lines) push({type:'steer_echo',uuid:line.uuid});
          continue;
        }
        if(stopReason==='end_turn') {
          completed=true;
          terminal={type:'completed',finalText:output.trim()};
        } else terminal=flagged(fail('PROVIDER_FAILED',`AGY stopped the turn (${stopReason}).`,{unechoedSteers:turn.steers.map(line=>line.uuid)}));
        break run;
      }
      }
    } catch(error) {
      host.reset(key);
      const held=active?.turn?.steers.map(line=>line.uuid) ?? [];
      terminal=input.cancelled()?{type:'cancelled'}:flagged({...agyFailureEvent(error,active?.client.getStderr() ?? ''),...(held.length>0?{unechoedSteers:held}:{})});
    } finally {
      if(active) active.turn=undefined;
      host.endExternalTurn(key,completed);
    }
    if(terminal!==undefined) push(terminal);
  }
}
