import {CHAT_ATTACHMENTS_FOLDER_NAME,toolApprovalMode,type AgentEvent,type AgentRunRequest} from '@line-agent/contracts';
import {asIdentifier,asObject,asText,asUsage} from './jsonl.js';
import {classifyProviderFailure,providerMessage} from './failure.js';
import {claudeMcpConfig,claudeMcpToolNames,claudePermissionPromptToolName} from './mcp.js';
import {claudeExtensionPlan} from './extensions.js';
import {NO_LOCAL_FILE_MEMORY_RULE} from './project-instructions.js';

/**
 * Claude Code writes `No conversation found with session ID: <id>` to stderr and exits with 1 when `--resume <id>` names a session that
 * does not exist (checked in claude.exe 2.1.295). The text is only tested, never shown.
 */
export function claudeResumeNotFound(text:string):boolean {
  return text.includes('No conversation found with session ID');
}

/**
 * Built-in tools from the Main-resolved policy. `--restricted` keeps file tools inside the working directory.
 * Write/Edit are pre-approved only when both the execution level and principal permissions grant file writes.
 * Bash prompts through the internal permission tool for interactive operator jobs. Non-interactive (LINE) jobs get Bash, WebSearch and WebFetch
 * without a prompt only at the `full` level with local tools; below `full` they never get Bash.
 */
export const CLAUDE_WEB_TOOLS=['WebSearch','WebFetch'] as const;
export function claudeBuiltInTools(policy:AgentRunRequest['tools']):string[] {
  const tools=claudeLevelTools(policy);
  // Every resolved principal may search and open web pages; full access is unrestricted and stays untouched.
  const fullAccess=policy.localTools&&(policy.level ?? 'workspace_write')==='full';
  return policy.webTools&&!fullAccess?[...tools,...CLAUDE_WEB_TOOLS.filter(tool=>!tools.includes(tool))]:tools;
}
function claudeLevelTools(policy:AgentRunRequest['tools']):string[] {
  if(!policy.localTools) return [...(policy.fileRead?['Read','Glob','Grep']:[]),...(policy.fileWrite?['Write','Edit']:[])];
  const level=policy.level ?? (policy.localTools?'workspace_write':'read_only');
  if(level==='full') return [];
  if(level==='read_only') return ['Read','Glob','Grep'];
  if(level==='workspace_write') return ['Read','Glob','Grep','Write','Edit'];
  if(level==='trust') return ['Read','Glob','Grep','Write','Edit','WebFetch','WebSearch'];
  return [...(policy.fileRead?['Read','Glob','Grep']:[]),...(policy.fileWrite?['Write','Edit']:[])];
}
/**
 * Claude permission-rule path form. Rules are matched against POSIX-normalized paths (`C:\a\b` -> `/c/a/b`, UNC `\\s\h\x` -> `//s/h/x`),
 * and a rule starting with `//` means "absolute from the filesystem root" (that first slash is stripped), so the rule path is '/' + the POSIX form.
 * Glob characters `( ) [ ] { } ! ^ # \`` become `?` (one character each), so the deny rule still covers the folder.
 */
export function claudePermissionPath(path:string):string {
  const posix=path.startsWith('\\\\')?path.replaceAll('\\','/'):/^[A-Za-z]:[\\/]/.test(path)?'/'+path[0]!.toLowerCase()+path.slice(2).replaceAll('\\','/'):path.replaceAll('\\','/');
  return '/'+posix.replace(/\/+$/,'').replace(/[()[\]{}!^#`]/g,'?');
}
/** `Edit` deny rules (documented: Edit rules cover every built-in file-editing tool, Write and NotebookEdit included; a deny beats any allow) for every project folder the job may only read. */
export function claudeProjectDenyRules(projectDirs:AgentRunRequest['tools']['projectDirs']):string[] {
  return (projectDirs??[]).filter(dir=>!dir.writable).flatMap(dir=>[dir.path,...(dir.aliasPath?[dir.aliasPath]:[])].map(path=>`Edit(${claudePermissionPath(path)}/**)`));
}
/** `Edit` deny rules for the per-chat rule files of a protected job: AGENTS.md, CLAUDE.md and everything under rules/. */
export function claudeChatRulesDenyRules(workspacePath:string):string[] {
  const base=claudePermissionPath(workspacePath);
  return [`Edit(${base}/AGENTS.md)`,`Edit(${base}/CLAUDE.md)`,`Edit(${base}/rules/**)`];
}
/** Same deny rules for plain directory paths. */
export function claudeReadOnlyDenyRules(paths:readonly string[]):string[] {
  return claudeProjectDenyRules(paths.map(path=>({path,writable:false})));
}
/**
 * The system attachment root of an operator or admin job: one more `--add-dir`. It is writable, so no deny rule exists, unless the
 * level is read_only: then `Edit` rules (covering every file-editing tool) keep it read-only.
 */
export function claudeAttachmentRoot(tools:AgentRunRequest['tools'],level:string):{directories:string[];deny:string[]} {
  const root=tools.attachmentRootDir;
  if(!root) return {directories:[],deny:[]};
  return {directories:[root],deny:level==='read_only'?claudeReadOnlyDenyRules([root]):[]};
}
/**
 * `Read` and `Edit` deny rules for `<chat folder>/附件/**` of a free-mode member job (`chatAttachmentsBlocked`). The `Read` rule covers
 * Glob and Grep; the `Edit` rule covers Write and NotebookEdit. The same path is refused again by the app's permission answer.
 */
export function claudeChatAttachmentsDenyRules(tools:AgentRunRequest['tools'],workspacePath:string):string[] {
  if(!tools.chatAttachmentsBlocked) return [];
  const base=`${claudePermissionPath(workspacePath)}/${CHAT_ATTACHMENTS_FOLDER_NAME}/**`;
  return [`Read(${base})`,`Edit(${base})`];
}
/**
 * The checkpoint tool line of the resident system prompt (CliTalkAgent stream_json_host CHECKPOINT_TOOL_INSTRUCTION, word for word, without its
 * leading blank lines): the Agent calls checkpoint_session when a task segment is done and nothing is pending.
 */
export const CHECKPOINT_TOOL_INSTRUCTION='當你完成一個獨立的任務段落、且沒有待續事項時，呼叫 checkpoint_session 工具宣告段落結束（系統會在你閒置時自動翻頁，將精華蒸餾進記憶）。';
/**
 * One-shot arguments: the text input head, the system prompt (the no-local-file-memory rule, for every run), the LINE tool arguments,
 * and `--resume` last.
 */
export function claudeArguments(request:AgentRunRequest,options:{toolHook?:ClaudeToolHook|undefined}={}) {
  return ['-p','--input-format','text','--output-format','stream-json','--verbose','--include-partial-messages','--append-system-prompt',NO_LOCAL_FILE_MEMORY_RULE,...claudeToolArguments(request,request.mcp?.endpoint,options.toolHook),...(request.resumeSessionId?['--resume',request.resumeSessionId]:[])];
}
/** The tool that waits inside a run. A LINE run ends instead and gets the result in a new turn. */
export const CLAUDE_MONITOR_TOOL='Monitor';
/** `--disallowedTools` entries that every LINE job gets. */
function claudeMonitorDisallow(request:AgentRunRequest):string[] {
  // `effectiveRunAccess` builds a request without a source; that request is not a LINE job.
  return request.source?.type==='line'?[CLAUDE_MONITOR_TOOL]:[];
}
/** The script that Claude runs before each tool call of a LINE job (`claude-tool-hook.mjs`), and the runtime that starts it. */
export interface ClaudeToolHook {
  /** Absolute path of the Node runtime. For the Electron executable, set `runtimeIsElectron`. */
  runtime:string;
  /** Absolute path of claude-tool-hook.mjs. */
  script:string;
  /** The runtime is the Electron executable: the hook command sets ELECTRON_RUN_AS_NODE=1 for the hook process only. */
  runtimeIsElectron?:boolean|undefined;
  /** False when this PC has no Git Bash: Claude Code then runs the hook command in PowerShell. Unset means Git Bash exists. */
  gitBash?:boolean|undefined;
}
const CLAUDE_HOOK_TOOLS=['Bash','Glob','Grep','Read'];
/** The built-in sub-agent tool. The CLI names the tool call `Agent` (checked in claude.exe 2.1.295). */
export const CLAUDE_AGENT_TOOL='Agent';
/** True for the main Agent job of a LINE direct chat. Only this job gets the `Agent` tool and the direct-chat hook mode. */
function isLineDirectJob(request:AgentRunRequest):boolean {
  return request.source?.type==='line'&&request.source.chatType==='direct';
}
/**
 * The `hooks` part of `--settings`: only for a LINE job that has a tool of the hook and only when the bridge has the hook script.
 * A LINE direct-chat job uses hook mode `line-direct` and also hooks `Agent`. Any other LINE job keeps mode `line`.
 * With Git Bash, the command runs in Git Bash: forward slashes, double quotes, and the Electron mode as a prefix of this command only.
 * Without Git Bash, the hook sets `shell:'powershell'` and the command is a PowerShell line (single quotes, `$env:` prefix).
 * In both forms the Claude child and the tools of the job keep their own environment.
 */
function claudeHookSettings(request:AgentRunRequest,tools:readonly string[],hook:ClaudeToolHook|undefined):Record<string,unknown>|undefined {
  const direct=isLineDirectJob(request);
  const hooked=direct?[...CLAUDE_HOOK_TOOLS,CLAUDE_AGENT_TOOL]:CLAUDE_HOOK_TOOLS;
  if(!hook||request.source?.type!=='line'||!tools.some(tool=>hooked.includes(tool))) return undefined;
  const mode=direct?'line-direct':'line';
  if(hook.gitBash===false) {
    // A single quote inside a path is doubled. The script reads the hook JSON from stdin and writes its decision to stdout (exit code 0).
    // `$input |` passes stdin on, and `Out-String` makes PowerShell wait for the Electron executable (a GUI program) and capture its output.
    // Fail closed: a runtime that is missing (terminating error) or ends with a non-zero code exits 2, and exit code 2 blocks the tool call.
    const quote=(value:string)=>`'${value.replaceAll('\'','\'\'')}'`;
    const command=`${hook.runtimeIsElectron?'$env:ELECTRON_RUN_AS_NODE=\'1\'; ':''}try { $o = ($input | & ${quote(hook.runtime)} ${quote(hook.script)} ${mode} | Out-String).Trim(); if ($LASTEXITCODE -ne 0) { exit 2 } } catch { exit 2 }; if ($o) { $o }`;
    return {PreToolUse:[{matcher:hooked.join('|'),hooks:[{type:'command',shell:'powershell',command}]}]};
  }
  const path=(value:string)=>`"${value.replaceAll('\\','/')}"`;
  const command=`${hook.runtimeIsElectron?'ELECTRON_RUN_AS_NODE=1 ':''}${path(hook.runtime)} ${path(hook.script)} ${mode} || exit 2`;
  return {PreToolUse:[{matcher:hooked.join('|'),hooks:[{type:'command',shell:'bash',command}]}]};
}
/**
 * Resident arguments. Same order as CliTalkAgent `build_stream_json_claude_args` (adapters.rs): the stream-json head,
 * `--setting-sources`, the system prompt, `--resume`, `--model`, then the LINE tool arguments.
 */
export function claudeResidentArguments(request:AgentRunRequest,options:{systemPrompt?:string|undefined;model?:string|undefined;mcpEndpoint?:string|undefined;toolHook?:ClaudeToolHook|undefined;checkpoint?:boolean|undefined}) {
  // The no-local-file-memory rule is the last part of the system prompt of every run. It is a rule text, never memory content.
  // The checkpoint line is only for a chat resident process (CliTalkAgent CHECKPOINT_TOOL_INSTRUCTION). A resident schedule process has no checkpoint line.
  const systemPrompt=[options.systemPrompt?.trim(),NO_LOCAL_FILE_MEMORY_RULE,options.checkpoint===false?undefined:CHECKPOINT_TOOL_INSTRUCTION].filter(part=>part).join('\n\n');
  const model=options.model?.trim();
  return ['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--include-partial-messages','--replay-user-messages','--setting-sources','project,local',
    '--append-system-prompt',systemPrompt,
    ...(request.resumeSessionId?['--resume',request.resumeSessionId]:[]),
    '--model',model||'opus',
    ...claudeToolArguments(request,options.mcpEndpoint,options.toolHook)];
}
/** One user turn for the resident stdin: one JSON line (CliTalkAgent stream-json input). */
export function claudeUserTurnLine(text:string,uuid?:string):string {
  return JSON.stringify({type:'user',...(uuid===undefined?{}:{uuid}),message:{role:'user',content:text}})+'\n';
}
/** The echo of a user line that the CLI read into the conversation (`--replay-user-messages`): a `user` line with `isReplay:true` and the same uuid. */
export function isUserEcho(line:unknown,uuid:string):boolean {
  const data=asObject(line);
  return data?.type==='user'&&data.isReplay===true&&data.uuid===uuid;
}
/** The stdin line that interrupts the running turn. The CLI ends the turn with a `result` of subtype `error_during_execution`; the process stays. */
export function interruptRequestLine(requestId:string):string {
  return JSON.stringify({type:'control_request',request_id:requestId,request:{subtype:'interrupt'}})+'\n';
}
/**
 * Arguments of a member job (approval mode `policy`). The CLI starts with the tools, folders and deny rules of the member's permissions.
 * Anything those settings do not allow reaches the internal permission prompt tool, and the app answers it from the current permissions.
 * Only the internal MCP tools are pre-allowed. Never full access, also at level `full`.
 */
function claudePolicyToolArguments(request:AgentRunRequest,mcpEndpoint:string,level:string,toolHook:ClaudeToolHook|undefined):string[] {
  const policy=request.tools;
  const readOnly=level==='read_only';
  const tools:string[]=[
    ...(policy.fileRead?['Read','Glob','Grep']:[]),
    ...(policy.fileWrite&&!readOnly?['Write','Edit']:[]),
    ...(policy.localTools&&!readOnly?['Bash']:[]),
    ...(policy.webTools?CLAUDE_WEB_TOOLS:[]),
    ...(isLineDirectJob(request)?[CLAUDE_AGENT_TOOL]:[]),
  ];
  const projectDirs=policy.projectDirs??[];
  const attachment=claudeAttachmentRoot(policy,level);
  const directories=[...(policy.fileRead?policy.linkedReadDirs:[]),...projectDirs.map(dir=>dir.path),...attachment.directories];
  const chatBase=claudePermissionPath(request.workspacePath);
  const deny=[...claudeProjectDenyRules(projectDirs),...attachment.deny,...claudeChatAttachmentsDenyRules(policy,request.workspacePath),...claudeReadOnlyDenyRules([...(policy.fileWrite?policy.linkedReadDirs:[]),...(policy.ownFolderReadOnly?[request.workspacePath]:[])]),
    `Edit(${chatBase}/.claude/**)`,...claudeChatRulesDenyRules(request.workspacePath),
    ...(policy.ownFolderUnreadable?[`Read(${chatBase}/**)`]:[])];
  const extension=claudeExtensionPlan(request.extensions);
  const allowed=[...new Set([...claudeMcpToolNames(),...extension.allowedTools,...(isLineDirectJob(request)?[CLAUDE_AGENT_TOOL]:[])])];
  const hooks=claudeHookSettings(request,tools,toolHook);
  const disallowed=[...(tools.includes('Bash')?[]:['Bash']),...claudeMonitorDisallow(request)];
  return ['--restricted','--permission-mode','default','--permission-prompt-tool',claudePermissionPromptToolName,'--strict-mcp-config',
    ...directories.flatMap(directory=>['--add-dir',directory]),'--tools',tools.join(','),
    '--settings',JSON.stringify({permissions:{deny},...(hooks?{hooks}:{})}),
    ...(disallowed.length?['--disallowedTools',disallowed.join(',')]:[]),
    '--mcp-config',claudeMcpConfig({endpoint:mcpEndpoint},extension.servers),'--allowedTools',allowed.join(',')];
}
/** The permission, tool, add-dir, settings, MCP and allowedTools arguments. `mcpEndpoint` is the internal MCP URL; without it the job has no internal MCP. */
export function claudeToolArguments(request:AgentRunRequest,mcpEndpoint:string|undefined,toolHook?:ClaudeToolHook):string[] {
  const level=request.tools.level ?? (request.tools.localTools?'workspace_write':'read_only');
  if(toolApprovalMode(request.tools)==='policy'&&mcpEndpoint) return claudePolicyToolArguments(request,mcpEndpoint,level,toolHook);
  const fullAccess=level==='full'&&request.tools.localTools;
  const allowed:string[]=[...(mcpEndpoint?claudeMcpToolNames():[]),...(request.tools.fileWrite&&['workspace_write','trust','full'].includes(level)?['Write','Edit']:[])];
  const interactive=request.tools.interactiveApproval&&!!mcpEndpoint;
  const askBash=interactive&&(level==='workspace_write'||level==='trust');
  const tools=claudeBuiltInTools(request.tools);
  // Extension additions (eligible jobs only; Main leaves `extensions` unset otherwise). They only add: a tool the level already lists is
  // left exactly as it was, full access is already unrestricted, and Bash is added only where the Agent room approval prompt exists.
  const extension=claudeExtensionPlan(request.extensions);
  const toggles=request.extensions?.tools;
  const added=fullAccess||!toggles?[]:[
    ...(toggles.fileRead?['Read','Glob','Grep']:[]),...(toggles.fileWrite?['Write','Edit']:[]),
    ...(toggles.webFetch?['WebFetch']:[]),...(toggles.webSearch?['WebSearch']:[]),
  ].filter(tool=>!tools.includes(tool));
  const bashByToggle=!!toggles?.bash&&!fullAccess&&interactive&&level==='read_only';
  tools.push(...added);
  if(askBash||bashByToggle) tools.push('Bash');
  // The main Agent of a LINE direct chat runs commands and searches through background sub-agents. A sub-agent uses the permission arguments of this job.
  const agentTool=isLineDirectJob(request)?[CLAUDE_AGENT_TOOL]:[];
  tools.push(...agentTool);
  const askBashEffective=askBash||bashByToggle;
  // Non-interactive jobs at full access with local tools (admin, or a user holding agent.local_tools) run Bash unprompted; deny rules still apply.
  const fullUnattended=fullAccess&&!interactive;
  const disallowBash=fullUnattended?false:!interactive||(level==='read_only'&&!bashByToggle);
  // LINE jobs run in dontAsk mode: a tool missing from --allowedTools is refused, so the web tools are listed explicitly.
  const webAllowed=request.tools.webTools&&(!fullAccess||fullUnattended)?CLAUDE_WEB_TOOLS:[];
  allowed.push(...added,...(fullUnattended?['Bash']:[]),...webAllowed,...extension.allowedTools,...agentTool);
  const projectDirs=request.tools.projectDirs??[];
  // Linked folders are always read-only; a job whose writes exist only for project folders must not write its own chat folder either.
  const attachment=claudeAttachmentRoot(request.tools,level);
  const deny=[...claudeProjectDenyRules(projectDirs),...attachment.deny,...claudeChatAttachmentsDenyRules(request.tools,request.workspacePath),...claudeReadOnlyDenyRules([...(request.tools.fileWrite?request.tools.linkedReadDirs:[]),...(request.tools.ownFolderReadOnly?[request.workspacePath]:[])]),...(request.tools.chatRulesProtected?claudeChatRulesDenyRules(request.workspacePath):[])];
  // Full access lists no tools: every tool is there.
  const hooks=claudeHookSettings(request,fullAccess?CLAUDE_HOOK_TOOLS:tools,toolHook);
  const permissions=askBashEffective||deny.length?{permissions:{...(askBashEffective?{ask:['Bash']}:{}),...(deny.length?{deny}:{})}}:{};
  const settings=Object.keys(permissions).length||hooks?['--settings',JSON.stringify({...permissions,...(hooks?{hooks}:{})})]:[];
  const disallowed=[...(disallowBash?['Bash']:[]),...claudeMonitorDisallow(request)];
  return [...(fullAccess?[]:['--restricted']),'--permission-mode',interactive?'default':'dontAsk',...(interactive?['--permission-prompt-tool',claudePermissionPromptToolName]:[]),'--strict-mcp-config',...[...(request.tools.workspaceRootDir?[request.tools.workspaceRootDir]:[]),...request.tools.linkedReadDirs,...projectDirs.map(dir=>dir.path),...attachment.directories].flatMap(directory=>['--add-dir',directory]),...(fullAccess?[]:['--tools',tools.join(',')]),...settings,...(disallowed.length?['--disallowedTools',disallowed.join(',')]:[]),...(mcpEndpoint||Object.keys(extension.servers).length?['--mcp-config',claudeMcpConfig(mcpEndpoint?{endpoint:mcpEndpoint}:undefined,extension.servers)]:[]),...(allowed.length?['--allowedTools',[...new Set(allowed)].join(',')]:[])];
}
/**
 * Claude `stream-json` reader. Port of CliTalkAgent adapters.rs and stream_json_host.rs.
 * A line or a field of the wrong type is skipped. It never fails the job.
 * A result is a failure only when `is_error` is true. After the first terminal event, later events are ignored.
 */
export class ClaudeEvents {
  private terminal=false;
  private sessionSeen=false;
  private assistantText='';
  /** The assistant text written since the last tool call. */
  private stepText='';
  private lastLabel:string|undefined;
  private toolCount=0;
  /** Same meaning as CliTalkAgent `provider_line_has_tool_activity` (any line of the run). */
  hadToolActivity=false;
  /** Same meaning as CliTalkAgent `provider_line_has_effective_output` (any line of the run). */
  hadEffectiveOutput=false;
  pendingFailure():AgentEvent|undefined {return undefined;}
  accept(value:unknown):AgentEvent[] {
    const data=asObject(value);
    if(!data || this.terminal) return [];
    const events:AgentEvent[]=[];
    const sessionId=claudeSessionId(data);
    if(sessionId!==undefined && !this.sessionSeen) {this.sessionSeen=true;events.push({type:'started',externalSessionId:sessionId});}
    this.hadToolActivity||=claudeLineHasToolActivity(data);
    this.hadEffectiveOutput||=claudeLineHasEffectiveOutput(data);
    switch(data.type) {
      case 'stream_event': {
        const event=asObject(data.event);
        const delta=asObject(event?.delta);
        // A sub-agent line is not text of this run (the same rule as stepText).
        if((data.parent_tool_use_id===undefined || data.parent_tool_use_id===null) && event?.type==='content_block_delta' && delta?.type==='text_delta' && typeof delta.text==='string') events.push({type:'text_delta',text:delta.text});
        break;
      }
      case 'assistant': {
        const text=claudeAssistantText(data);
        if(text!==undefined) this.assistantText+=text;
        // The text of a step that a tool call follows is reported once, before the tool. A sub-agent line is not a step of this run.
        if(data.parent_tool_use_id===undefined || data.parent_tool_use_id===null) {
          if(text!==undefined) this.stepText+=text;
          if(claudeToolUseBlocks(data).length>0) {
            const step=stripLeadingTimestamp(this.stepText.trim());
            this.stepText='';
            if(step.trim()) events.push({type:'interim_text',text:step});
          }
        }
        const label=claudeStatusLabel(data);
        if(label!==undefined && label!==this.lastLabel) {
          this.lastLabel=label;
          const tool=claudeToolUseBlocks(data)[0];
          // The writing label is only remembered, so that the same tool label after a text block is reported again.
          if(tool) events.push({type:'tool_started',toolName:label,toolUseId:nonBlank(asText(tool.id)) ?? `tool-${++this.toolCount}`});
        }
        break;
      }
      case 'result': {
        this.terminal=true;
        if(data.is_error===true) {
          events.push(classifyProviderFailure('Claude',claudeResultError(data)));
          break;
        }
        const result=asText(data.result);
        const reply=result!==undefined && result.trim()?result:this.assistantText;
        const usage=asUsage(data.usage);
        events.push({type:'completed',finalText:stripLeadingTimestamp(reply.trim()),...(usage?{usage}:{})});
        break;
      }
      case 'error':
        this.terminal=true;
        events.push(classifyProviderFailure('Claude',nonBlank(asText(data.message)) ?? nonBlank(asText(data.error)) ?? providerMessage(data)));
        break;
      // Forward compatibility: new CLI event types are skipped.
      default: break;
    }
    return events;
  }
}
const nonBlank=(value:string|undefined)=>value!==undefined && value.trim()?value:undefined;
/** CliTalkAgent `claude_stream_session_id`: a top-level `session_id` or `sessionId`. */
function claudeSessionId(data:Record<string,unknown>):string|undefined {
  return asIdentifier(data.session_id) ?? asIdentifier(data.sessionId);
}
/** CliTalkAgent `claude_stream_result_error`, with the other provider error fields as a last fallback. */
function claudeResultError(data:Record<string,unknown>):string {
  return nonBlank(asText(data.result)) ?? nonBlank(asText(data.error)) ?? providerMessage(data) ?? 'Claude stream returned an error';
}
function claudeContent(data:Record<string,unknown>):unknown {
  return asObject(data.message)?.content ?? data.content;
}
/** CliTalkAgent `claude_stream_text_delta`: the complete text of an `assistant` line, or undefined when it is blank. */
function claudeAssistantText(data:Record<string,unknown>):string|undefined {
  if(data.type!=='assistant') return undefined;
  const chunks:string[]=[];
  if(typeof data.text==='string') chunks.push(data.text);
  const content=claudeContent(data);
  if(typeof content==='string') chunks.push(content);
  else if(Array.isArray(content)) for(const block of content) {
    const item=asObject(block);
    if(item?.type==='text' && typeof item.text==='string') chunks.push(item.text);
  }
  const text=chunks.join('');
  return text.trim()?text:undefined;
}
/** The `tool_use` blocks of an `assistant` line (CliTalkAgent `claude_stream_tool_uses`). */
function claudeToolUseBlocks(data:Record<string,unknown>):Record<string,unknown>[] {
  const content=claudeContent(data);
  if(data.type!=='assistant' || !Array.isArray(content)) return [];
  return content.map(asObject).filter((block):block is Record<string,unknown>=>block?.type==='tool_use');
}
/** CliTalkAgent `claude_stream_status_label`: the label of the first tool_use block; a text block alone gives the writing label. */
function claudeStatusLabel(data:Record<string,unknown>):string|undefined {
  if(data.type!=='assistant') return undefined;
  const content=claudeContent(data);
  if(!Array.isArray(content)) return undefined;
  let sawText=false;
  for(const block of content) {
    const item=asObject(block);
    if(item?.type==='tool_use') return claudeToolLabel(asText(item.name) ?? '');
    if(item?.type==='text') sawText=true;
  }
  return sawText?'撰寫回覆…':undefined;
}
/** CliTalkAgent `tool_status_label`. */
function claudeToolLabel(name:string):string {
  switch(name) {
    case 'Read': return '讀取檔案…';
    case 'Glob': case 'Grep': return '搜尋中…';
    case 'Bash': case 'Shell': return '執行指令…';
    case 'Edit': case 'Write': case 'NotebookEdit': return '編輯檔案…';
    case 'WebFetch': case 'WebSearch': return '查詢網路…';
    case 'Task': return '指派子代理…';
    default: return `使用工具：${name}…`;
  }
}
/** CliTalkAgent `provider_line_has_tool_activity` for Claude. */
function claudeLineHasToolActivity(data:Record<string,unknown>):boolean {
  return claudeToolUseBlocks(data).some(block=>typeof block.name==='string') || asObject(asObject(data.event)?.content_block)?.type==='tool_use';
}
/** CliTalkAgent `provider_line_has_effective_output` for Claude. */
function claudeLineHasEffectiveOutput(data:Record<string,unknown>):boolean {
  if(Object.hasOwn(data,'error')) return false;
  const delta=asObject(asObject(data.event)?.delta);
  const text=claudeAssistantText(data) ?? (delta?.type==='text_delta'?asText(delta.text) ?? '':undefined);
  return text!==undefined && text.trim()!=='';
}
/** CliTalkAgent `strip_leading_timestamp`: remove one leading `[HH:MM]` or `[M/D HH:MM]` token and the spaces after it. */
export function stripLeadingTimestamp(reply:string):string {
  const trimmed=reply.trimStart();
  if(!trimmed.startsWith('[')) return reply;
  const close=trimmed.indexOf(']');
  if(close<0) return reply;
  if(!isTimestampShape(trimmed.slice(1,close))) return reply;
  return trimmed.slice(close+1).replace(/^[ \t　]+/,'');
}
function isTimestampShape(inner:string):boolean {
  if(isHourMinute(inner)) return true;
  const space=inner.indexOf(' ');
  return space>=0 && isMonthDay(inner.slice(0,space)) && isHourMinute(inner.slice(space+1));
}
function isHourMinute(text:string):boolean {
  const colon=text.indexOf(':');
  if(colon<0) return false;
  const hour=text.slice(0,colon), minute=text.slice(colon+1);
  if(hour.length===0 || hour.length>2 || !/^[0-9]+$/.test(hour)) return false;
  if(minute.length!==2 || !/^[0-9]+$/.test(minute)) return false;
  return Number(hour)<=23 && Number(minute)<=59;
}
function isMonthDay(text:string):boolean {
  const slash=text.indexOf('/');
  if(slash<0) return false;
  const month=text.slice(0,slash), day=text.slice(slash+1);
  const digits=(part:string)=>part.length>0 && part.length<=2 && /^[0-9]+$/.test(part);
  if(!digits(month) || !digits(day)) return false;
  return Number(month)>=1 && Number(month)<=12 && Number(day)>=1 && Number(day)<=31;
}

/** CliTalkAgent `claude_stream_is_turn_activity`: an `assistant` line or a `stream_event` line. */
export function claudeIsTurnActivity(line:unknown):boolean {
  const type=asObject(line)?.type;
  return type==='assistant'||type==='stream_event';
}
/** CliTalkAgent `claude_stream_user_origin_is_task_notification`: a harness `user` line that reports a background task. */
export function claudeIsTaskNotification(line:unknown):boolean {
  const data=asObject(line);
  if(data?.type!=='user') return false;
  const message=asObject(data.message);
  const kind=asObject(data.origin)?.kind ?? asObject(message?.origin)?.kind;
  if(kind==='task-notification') return true;
  const marker=(text:unknown)=>typeof text==='string'&&text.includes('<task-notification>');
  const content=message?.content;
  if(typeof content==='string') return marker(content);
  if(Array.isArray(content)) return content.some(block=>marker(asObject(block)?.text));
  return false;
}
/** A background sub-agent of the main Agent, read from the `system` lines of the CLI (checked in claude.exe 2.1.295). */
export type ClaudeSubagentEvent=
  |{type:'started';taskId:string;title:string;task:string}
  /** `chars` is the length of the `summary` text of the notification (the text is not kept). */
  |{type:'ended';taskId:string;status:'completed'|'failed';failureCode?:string;chars:number};
const SUBAGENT_TITLE_MAX=80;
const SUBAGENT_TASK_MAX=4000;
/**
 * `system` line `task_started` with `task_type` `local_agent` and `is_backgrounded` true, launched by the main Agent (`spawn_depth` 1 or absent):
 * the sub-agent runs now. `system` line `task_notification` (`status` completed, failed or stopped): a task ended.
 * A notification can name a background command too; the caller keeps only the task ids it saw start.
 * `stopped` is a failure with the code `stopped`. Any other line gives undefined.
 */
export function claudeSubagentEvent(line:unknown):ClaudeSubagentEvent|undefined {
  const data=asObject(line);
  if(data?.type!=='system') return undefined;
  const taskId=asIdentifier(data.task_id);
  if(taskId===undefined) return undefined;
  if(data.subtype==='task_started') {
    if(data.task_type!=='local_agent'||data.is_backgrounded!==true) return undefined;
    if(typeof data.spawn_depth==='number'&&data.spawn_depth>1) return undefined;
    const description=typeof data.description==='string'?data.description.trim():'';
    const prompt=typeof data.prompt==='string'?data.prompt.trim():'';
    const title=(description||(typeof data.subagent_type==='string'?data.subagent_type.trim():'')||'Agent').slice(0,SUBAGENT_TITLE_MAX);
    return {type:'started',taskId,title,task:(prompt||title).slice(0,SUBAGENT_TASK_MAX)};
  }
  if(data.subtype==='task_notification') {
    const chars=typeof data.summary==='string'?data.summary.length:0;
    if(data.status==='completed') return {type:'ended',taskId,status:'completed',chars};
    if(data.status==='failed') return {type:'ended',taskId,status:'failed',failureCode:'failed',chars};
    if(data.status==='stopped') return {type:'ended',taskId,status:'failed',failureCode:'stopped',chars};
  }
  return undefined;
}
/** CliTalkAgent `claude_stream_result_text` and `claude_stream_result_error`: the text and error flag of a `result` line, or undefined for any other line. */
export function claudeResultOf(line:unknown):{text:string;isError:boolean;subtype?:string}|undefined {
  const data=asObject(line);
  if(data?.type!=='result') return undefined;
  const subtype=typeof data.subtype==='string'?{subtype:data.subtype}:{};
  if(data.is_error===true) return {text:claudeResultError(data),isError:true,...subtype};
  return {text:typeof data.result==='string'?data.result:'',isError:false,...subtype};
}
