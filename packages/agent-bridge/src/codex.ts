import {toolApprovalMode,type AgentEvent,type AgentRunRequest} from '@line-agent/contracts';
import {asIdentifier,asObject,asText,asUsage} from './jsonl.js';
import {classifyProviderFailure} from './failure.js';
import {codexMcpOverrides} from './mcp.js';
import {codexExtensionPlan,codexWebSearchOverrides} from './extensions.js';

/** Codex features that run commands or read local files. A job without the local tools permission runs with all of them off. */
export const CODEX_LOCAL_FEATURES=['shell_tool','unified_exec','computer_use','browser_use','browser_use_external','code_mode_host','view_image','multi_agent'] as const;
/** Codex features that can save facts in local files. They are off for every run. */
export const CODEX_MEMORY_FEATURES=['memories','chronicle'] as const;
/** Codex features that stay off for a member job even when the member has local tools. */
// `code_mode_host` is not in the list: Codex 0.163 finds and calls its shell and MCP tools through it, so the tools fail while it is off.
const CODEX_MEMBER_OFF_FEATURES=['computer_use','browser_use','browser_use_external','multi_agent'] as const;
/** The script that Codex runs before each tool call of a member job, and the runtime that starts it. */
export interface CodexPermissionHook {
  /** Absolute path of the Node runtime (for Electron, the Electron executable; the caller sets ELECTRON_RUN_AS_NODE=1 in the child environment). */
  runtime:string;
  /** Absolute path of codex-permission-hook.mjs. */
  script:string;
}
/** Environment variable that makes the Electron executable run a script as plain Node. */
export const ELECTRON_RUN_AS_NODE_ENV='ELECTRON_RUN_AS_NODE';
/** The `-c` hook arguments. The command runs the script with the MCP endpoint; the token reaches it through the child environment. */
function codexHookArguments(endpoint:string,hook:CodexPermissionHook):string[] {
  // Codex runs a hook command in PowerShell and lets the call continue when the hook cannot run. The wrapper turns a script that did not run
  // (no runtime, no output, output that is not a JSON object) into a deny. `Out-String` makes PowerShell wait for the Electron executable
  // (a GUI program) and capture its output.
  const quote=(value:string)=>`'${value.replaceAll('\'','\'\'')}'`;
  const denyOutput=JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:'The asker has no permission for this.'}});
  const command=`$o = ([string]($input | & ${quote(hook.runtime)} ${quote(hook.script)} ${quote(endpoint)} | Out-String)).Trim(); if ($o.StartsWith('{')) { $o } else { ${quote(denyOutput)} }`;
  return ['-c',`hooks.PreToolUse=[{matcher="*",hooks=[{type="command",command=${JSON.stringify(command)}}]}]`,'--dangerously-bypass-hook-trust'];
}
/**
 * The Codex sandbox of a run. A member job (`policy`) never gets danger-full-access. A run that may not write its own folder
 * (`ownFolderReadOnly`) stays read-only, and no writable project folder is added to a read-only sandbox.
 */
export function codexSandboxMode(tools:AgentRunRequest['tools'],policy:boolean,chatOnly:boolean):'read-only'|'workspace-write'|'danger-full-access' {
  const level=tools.level ?? 'workspace_write';
  if(chatOnly||!tools.fileWrite||tools.ownFolderReadOnly||level==='read_only') return 'read-only';
  if(policy) return 'workspace-write';
  return level==='full'&&!(tools.projectDirs??[]).some(dir=>!dir.writable)?'danger-full-access':'workspace-write';
}
export function codexArguments(request:AgentRunRequest,workspace:string,options:{permissionHook?:CodexPermissionHook}={}) {
  // A member job (approval mode `policy`): the app answers every tool call from the current permissions through a PreToolUse hook.
  // Without the hook or the MCP endpoint the app cannot answer, so the job runs chat-only.
  const policy=toolApprovalMode(request.tools)==='policy';
  const hookArguments=policy&&request.mcp&&options.permissionHook?codexHookArguments(request.mcp.endpoint,options.permissionHook):undefined;
  // Codex has no approval broker, so its sandbox is the enforcement boundary.
  // Without the local tools permission, the run is plain conversation plus the MCP tools: read-only sandbox and every local-execution feature off.
  const chatOnly=policy?hookArguments===undefined:!request.tools.localTools;
  const level=request.tools.level ?? 'workspace_write';
  // A read-only project folder cannot be protected inside danger-full-access, so such a job runs in workspace-write instead.
  // A member job never runs in danger-full-access: file changes need file write and the hook checks every file.
  const sandbox=codexSandboxMode(request.tools,policy,chatOnly);
  // A member job keeps the shell tool (the hook allows only the commands the member may run) when the member has a file or local permission.
  const memberShell=policy&&!chatOnly&&(request.tools.fileRead||request.tools.fileWrite||request.tools.localTools);
  // Every member job keeps the code mode host (see above); it also keeps MCP tools working when the shell is off.
  const offFeatures:readonly string[]=policy&&!chatOnly
    ?[...(memberShell?[]:['shell_tool','unified_exec']),'view_image',...(request.tools.localTools?[]:CODEX_MEMBER_OFF_FEATURES)]
    :chatOnly?CODEX_LOCAL_FEATURES:[];
  // Local memory features of Codex stay off for every run, whatever the default. `-c features.<name>=false` is used, not `--disable <name>`:
  // Codex 0.163 fails the run with "Unknown feature flag" for an unknown `--disable` name, and ignores an unknown `-c features.<name>` key.
  const disabled=[...offFeatures.flatMap(feature=>['--disable',feature]),...CODEX_MEMORY_FEATURES.flatMap(feature=>['-c',`features.${feature}=false`])];
  // `--add-dir` (an exec-level option, so it also precedes `resume`) adds writable roots to the workspace-write sandbox only; reading is never limited by directory.
  // The system attachment root (operator and admin jobs) is one more writable dir; a read_only level already gives the read-only sandbox.
  // A free-mode job (`chatAttachmentsBlocked`) gets no writable entry for `<chat folder>\附件`; the workspace-write sandbox cannot exclude a
  // folder below its working directory and Codex reads are not limited by directory, so the permission answer of the app (PreToolUse hook) refuses that path.
  const attachmentDirs=request.tools.attachmentRootDir&&level!=='read_only'?[request.tools.attachmentRootDir]:[];
  const writableDirs=sandbox==='workspace-write'?[...(request.tools.projectDirs??[]).filter(dir=>dir.writable).map(dir=>dir.path),...attachmentDirs].flatMap(path=>['--add-dir',path]):[];
  const images=codexImageArguments(request);
  const resume=request.resumeSessionId!==undefined;
  const model=request.model?.trim();
  // Order follows CliTalkAgent. A fresh `--image` is variadic, so it goes before `--sandbox`: the trailing `-` then cannot become an image value.
  // On `resume` the flag is a single-value option after the session id. The process cwd is the workspace, so there is no `-C`.
  return ['exec','--json','--skip-git-repo-check','--ignore-user-config',...(resume?[]:images),'--sandbox',sandbox,...disabled,...writableDirs,...(model?['-m',model]:[]),...(request.mcp?codexMcpOverrides(request.mcp):[]),...(hookArguments?['-c','windows.sandbox="elevated"',...hookArguments]:[]),...codexExtensionPlan(request.extensions).overrides,...codexWebSearchOverrides(request.extensions,request.tools.webTools),...(resume?['resume',request.resumeSessionId!,...images]:[]),'-'];
}
/** CliTalkAgent `normalize_model_for_provider` (Codex): 1-128 characters, `[A-Za-z0-9._:/-]`, and not a Claude alias. */
export function isValidCodexModel(value:string):boolean {
  const model=value.trim();
  if(model.length<1||model.length>128) return false;
  if(['haiku','sonnet','opus'].includes(model.toLowerCase())) return false;
  return /^[A-Za-z0-9._:/-]+$/.test(model);
}
/** CliTalkAgent `should_retry_without_resume` (Codex): the saved thread is gone. */
export function codexResumeNotFound(text:string):boolean {
  const lower=text.toLowerCase();
  return (lower.includes('thread') && (lower.includes('not found') || lower.includes('does not exist'))) || lower.includes('failed to load rollout');
}
/**
 * One `--image=<abs path>` per validated image. Codex splits an image value on commas, so a path containing one
 * is not passed as a flag; the prompt still names the file and Codex reads it from the workspace.
 */
function codexImageArguments(request:AgentRunRequest):string[] {
  return (request.imagePaths ?? []).filter(path=>!path.includes(',')).map(path=>`--image=${path}`);
}
/**
 * Codex `exec --json` reader. Port of CliTalkAgent adapters.rs `parse_codex_jsonl_output`.
 * A line or a field of the wrong type is skipped. It never fails the job.
 * The reply is the trimmed text of the completed `agent_message` items after the last tool item, joined with a new line.
 * With no message after the last tool item, the reply is the last message before it. With no tool item, every message is used.
 * Intended difference from CliTalkAgent `parse_codex_jsonl_output`: the commentary Codex writes before a tool call is not part of the reply.
 * An `error` event and a `turn.failed` event both fail the turn. The last message wins.
 * After the first terminal event, later events are ignored.
 */
export class CodexEvents {
  private terminal=false;
  private sessionSeen=false;
  private messages:string[]=[];
  /** The number of messages received when the last tool item was seen. */
  private toolBoundary=0;
  private lastError:string|undefined;
  private lastLabel:string|undefined;
  private toolCount=0;
  /** Same meaning as CliTalkAgent `provider_line_has_tool_activity` (any line of the run). */
  hadToolActivity=false;
  /** Same meaning as CliTalkAgent `provider_line_has_effective_output` (any line of the run). */
  hadEffectiveOutput=false;
  /** The raw text of the last remembered Codex error. Callers test it; they never show it. */
  get rawError():string|undefined {return this.errorText();}
  /** Every completed agent message so far, joined with a new line and trimmed. */
  get messageText():string {return this.messages.join('\n').trim();}
  /** A remembered `error` that never got a terminal event (EOF after it). */
  pendingFailure():AgentEvent|undefined {
    return this.terminal || !this.errorText()?undefined:classifyProviderFailure('Codex',this.errorText());
  }
  /** The messages after the last tool item; else the last message before it; else an empty string. */
  private finalReply():string {
    const after=this.messages.slice(this.toolBoundary);
    if(after.length) return after.join('\n').trim();
    return (this.messages.at(-1) ?? '').trim();
  }
  private errorText():string|undefined {
    return this.lastError!==undefined && this.lastError.trim()?this.lastError:undefined;
  }
  accept(value:unknown):AgentEvent[] {
    const data=asObject(value);
    if(!data || this.terminal) return [];
    const events:AgentEvent[]=[];
    const item=asObject(data.item);
    if(codexLineHasToolActivity(data,item)) {
      // The messages written since the last tool item are one step that this tool item follows. They are reported once.
      const step=this.messages.slice(this.toolBoundary).join('\n').trim();
      this.hadToolActivity=true;this.toolBoundary=this.messages.length;
      if(step) events.push({type:'interim_text',text:step});
    }
    this.hadEffectiveOutput||=codexLineHasEffectiveOutput(data,item);
    switch(data.type) {
      case 'thread.started': {
        const id=asIdentifier(data.thread_id);
        if(id!==undefined && !this.sessionSeen) {this.sessionSeen=true;events.push({type:'started',externalSessionId:id});}
        break;
      }
      case 'item.started': {
        const label=codexItemLabel(item);
        if(label!==undefined && label!==this.lastLabel) {
          this.lastLabel=label;
          events.push({type:'tool_started',toolName:label,toolUseId:nonBlank(asText(item?.id)) ?? `tool-${++this.toolCount}`});
        }
        break;
      }
      case 'item.completed': {
        const message=item?.type==='agent_message'?asText(item.text)?.trim():undefined;
        if(message) {
          events.push({type:'text_delta',text:this.messages.length?`\n${message}`:message});
          this.messages.push(message);
        }
        break;
      }
      case 'turn.completed': {
        this.terminal=true;
        const error=this.errorText();
        if(error!==undefined) {events.push(classifyProviderFailure('Codex',error));break;}
        const finalText=this.finalReply();
        if(!finalText) {
          events.push({type:'failed',code:'NO_ASSISTANT_TEXT',message:'Codex 沒有回傳任何回覆文字。',retryable:false,detail:'no_assistant_text'});
          break;
        }
        const usage=asUsage(data.usage);
        events.push({type:'completed',finalText,...(usage?{usage}:{})});
        break;
      }
      case 'turn.failed':
        this.terminal=true;
        this.lastError=codexErrorMessage(data) ?? this.lastError;
        events.push(classifyProviderFailure('Codex',this.errorText()));
        break;
      // A later message replaces the earlier one, as in CliTalkAgent. A message with no text clears it.
      case 'error': this.lastError=codexErrorMessage(data); break;
      // Forward compatibility: new CLI event types are skipped.
      default: break;
    }
    return events;
  }
}
const nonBlank=(value:string|undefined)=>value!==undefined && value.trim()?value:undefined;
/** CliTalkAgent `codex_error_message`: `message`, then `error` as text, then `error.message`. */
function codexErrorMessage(data:Record<string,unknown>):string|undefined {
  return asText(data.message) ?? asText(data.error) ?? asText(asObject(data.error)?.message);
}
/** CliTalkAgent `codex_line_status`: the label of a command or an MCP tool call that starts. */
function codexItemLabel(item:Record<string,unknown>|undefined):string|undefined {
  switch(item?.type) {
    // Raw commands can contain host paths and credentials, so the label does not show them.
    case 'command_execution': return '執行命令';
    case 'mcp_tool_call': {
      const server=asText(item.server), name=asText(item.name);
      return server!==undefined && name!==undefined?`MCP：${server}.${name}`:undefined;
    }
    default: return undefined;
  }
}
/** CliTalkAgent `provider_line_has_tool_activity` for Codex. */
function codexLineHasToolActivity(data:Record<string,unknown>,item:Record<string,unknown>|undefined):boolean {
  const kind=asText(item?.type);
  return asText(data.type)?.startsWith('item.')===true && kind!==undefined && !['agent_message','reasoning','error'].includes(kind);
}
/** CliTalkAgent `provider_line_has_effective_output` for Codex. */
function codexLineHasEffectiveOutput(data:Record<string,unknown>,item:Record<string,unknown>|undefined):boolean {
  if(Object.hasOwn(data,'error')) return false;
  return item?.type==='agent_message' && (asText(item.text) ?? '').trim()!=='';
}
