import {toolApprovalMode,type AgentRunRequest} from '@line-agent/contracts';
import {claudeToolArguments} from './claude.js';
import {codexArguments} from './codex.js';
import {agyRunAccess} from './agy.js';

/** What a run can do with files and commands, read from the final provider configuration of the run. */
export interface RunAccess {
  fileRead:boolean;
  fileWrite:boolean;
  /** Bash (Claude) or the shell (Codex). */
  localCommands:boolean;
}

/** Every value that follows `flag` in the argument list (a flag can appear more than once). */
function flagValues(args:readonly string[],flag:string):string[] {
  return args.flatMap((arg,index)=>arg===flag&&index+1<args.length?[args[index+1]!]:[]);
}
const split=(values:readonly string[]):string[]=>values.flatMap(value=>value.split(',')).filter(item=>item.length>0);

/**
 * The effective file and command access of one run. The values are read from the real CLI arguments that the adapters build
 * (`claudeToolArguments`, `codexArguments`), so they include the level, the approval mode, the run extensions, the sandbox and
 * chat-only mode. The block of the run and the CLI cannot differ.
 * `request` needs `tools`, `workspacePath` and `extensions`. `mcp` is true when the run has the internal MCP endpoint.
 * `codexPermissionHook` is true when the bridge can start the Codex hook of a member job.
 */
export function effectiveRunAccess(provider:'claude'|'codex'|'agy',request:Pick<AgentRunRequest,'tools'|'workspacePath'|'extensions'>,
  options:{mcp:boolean;codexPermissionHook:boolean}):RunAccess {
  const tools=request.tools;
  if(provider==='agy') return agyRunAccess(tools);
  const level=tools.level ?? (tools.localTools?'workspace_write':'read_only');
  const policy=toolApprovalMode(tools)==='policy';
  if(provider==='codex') {
    const built={...request,provider:'codex',prompt:'',...(options.mcp?{mcp:{endpoint:'http://127.0.0.1/mcp',token:'token'}}:{})} as AgentRunRequest;
    const args=codexArguments(built,request.workspacePath,options.codexPermissionHook?{permissionHook:{runtime:'node',script:'hook.mjs'}}:{});
    const sandbox=flagValues(args,'--sandbox')[0];
    // Codex reads files and runs commands through the shell tool; a chat-only run has it switched off.
    const shell=!flagValues(args,'--disable').includes('shell_tool');
    return {fileRead:shell&&tools.fileRead,fileWrite:sandbox!=='read-only',
      // The permission handler of a member job denies commands at the read_only level.
      localCommands:shell&&tools.localTools&&(!policy||level!=='read_only')};
  }
  const built={...request,provider:'claude',prompt:''} as AgentRunRequest;
  const args=claudeToolArguments(built,options.mcp?'http://127.0.0.1/mcp':undefined);
  // Full access has no tool list: the CLI is not restricted.
  if(!args.includes('--restricted')) return {fileRead:true,fileWrite:true,localCommands:true};
  const listed=[...split(flagValues(args,'--tools')),...split(flagValues(args,'--allowedTools'))];
  const bashOff=split(flagValues(args,'--disallowedTools')).includes('Bash');
  return {fileRead:listed.includes('Read'),fileWrite:listed.includes('Write'),localCommands:listed.includes('Bash')&&!bashOff};
}
