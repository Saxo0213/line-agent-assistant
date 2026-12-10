import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {join} from 'node:path';
import type {AgentEvent,AgentRunRequest} from '@line-agent/contracts';
import {AgentCliBridge} from './index.js';
import {claudeArguments,claudeBuiltInTools,claudePermissionPath,claudeToolArguments,claudeProjectDenyRules} from './claude.js';
import {claudeMcpConfig,claudeMcpToolNames,claudePermissionPromptToolName} from './mcp.js';
import {codexArguments} from './codex.js';
import {NO_LOCAL_FILE_MEMORY_RULE} from './project-instructions.js';
import {NodeProcessRunner} from './process-runner.js';
import {cleanup,fixtures,request,temporaryDirectory} from './test-support.js';

const mcp={endpoint:'http://127.0.0.1:38471/mcp',token:`li_job_${'T'.repeat(43)}`};
const none={localTools:false,fileRead:false,fileWrite:false,linkedReadDirs:[],projectDirs:[],workspaceRootDir:null,level:'read_only' as const,webTools:false,interactiveApproval:false};
let root:string;
beforeEach(async()=>{root=await temporaryDirectory();});
afterEach(async()=>{await cleanup(root);});
async function collect(events:AsyncIterable<AgentEvent>) {const out:AgentEvent[]=[];for await(const event of events) out.push(event);return out;}
const value=(args:string[],flag:string)=>args[args.indexOf(flag)+1];
function previousClaudeArguments(req:AgentRunRequest) {
  const level=req.tools.level??(req.tools.localTools?'workspace_write':'read_only');
  const fullAccess=level==='full'&&req.tools.localTools;
  const allowed=[...(req.mcp?claudeMcpToolNames():[]),...(req.tools.fileWrite&&['workspace_write','trust','full'].includes(level)?['Write','Edit']:[])];
  return ['-p','--input-format','text','--output-format','stream-json','--verbose','--include-partial-messages','--append-system-prompt',NO_LOCAL_FILE_MEMORY_RULE,...(fullAccess?[]:['--restricted']),'--permission-mode','dontAsk','--strict-mcp-config',...[...(req.tools.workspaceRootDir?[req.tools.workspaceRootDir]:[]),...req.tools.linkedReadDirs].flatMap(directory=>['--add-dir',directory]),...(fullAccess?[]:['--tools',claudeBuiltInTools(req.tools).join(',')]),'--disallowedTools','Bash',...(req.mcp?['--mcp-config',claudeMcpConfig(req.mcp)]:[]),...(allowed.length?['--allowedTools',allowed.join(',')]:[]),...(req.resumeSessionId?['--resume',req.resumeSessionId]:[])];
}
function bridge(provider:'codex'|'claude') {
  return new AgentCliBridge({enabled:true,workspaceRoots:[root],runner:new NodeProcessRunner(),environment:process.env,
    resolver:{resolve:async()=>({file:process.execPath,prefixArgs:[join(fixtures,'bridge-cli.cjs'),provider,'echo'],version:provider==='codex'?'0.144.5':'2.1.295',kind:'native'})}});
}

describe('Claude built-in tools come from the Main-resolved policy',()=>{
  it('maps the default workspace-write level and never puts Bash in --allowedTools',()=>{
    const args=claudeArguments({...request('claude',root),mcp});
    expect(value(args,'--tools')).toBe('Read,Glob,Grep,Write,Edit');
    expect(args).not.toContain('--add-dir');
    expect(args).toContain('--restricted');
    expect(value(args,'--permission-mode')).toBe('dontAsk');
    expect(value(args,'--allowedTools')).toContain('Write,Edit');
    expect(value(args,'--allowedTools')).not.toContain('Bash');
  });
  it('disables every built-in tool when neither folder permission is granted',()=>{
    const args=claudeArguments({...request('claude',root,{tools:none}),mcp});
    expect(value(args,'--tools')).toBe('');
    expect(args).not.toContain('--add-dir');
    expect(value(args,'--allowedTools')).toBe('mcp__linejs__list_targets,mcp__linejs__query_target_messages,mcp__linejs__query_target_messages_by_time,mcp__linejs__list_active_chats,mcp__linejs__list_chat_albums,mcp__linejs__get_chat_album,mcp__linejs__read_message_attachment,mcp__linejs__query_agent_room_history,mcp__linejs__list_send_targets,mcp__linejs__send_to_target,mcp__linejs__list_schedules,mcp__linejs__create_schedule,mcp__linejs__update_schedule,mcp__linejs__delete_schedule,mcp__linejs__list_chat_download_folders,mcp__linejs__add_chat_download_folder,mcp__linejs__set_chat_download_folder_description,mcp__linejs__set_chat_default_download_folder,mcp__linejs__remove_chat_download_folder,mcp__linejs__forward_to_session,mcp__linejs__get_summary_guide,mcp__linejs__set_summary_guide,mcp__linejs__get_chat_rules,mcp__linejs__set_chat_rules,mcp__linejs__get_chat_notes,mcp__linejs__update_chat_notes,mcp__linejs__todo_list,mcp__linejs__todo_add,mcp__linejs__todo_update,mcp__linejs__codex_assist,mcp__linejs__delete_files,mcp__linejs__save_message_attachment,mcp__linejs__reply_plan,mcp__linejs__reply_item,mcp__linejs__reply_item_skip,mcp__linejs__save_memory,mcp__linejs__search_memory,mcp__linejs__rate_memory,mcp__linejs__manage_skill,mcp__linejs__search_skills,mcp__linejs__set_session_state,mcp__linejs__checkpoint_session,mcp__linejs__task_create,mcp__linejs__task_answer,mcp__linejs__task_list,mcp__linejs__task_get,mcp__linejs__task_cancel,mcp__linejs__task_events,mcp__linejs__task_update,mcp__linejs__task_stage,mcp__linejs__task_trigger_set,mcp__linejs__task_trigger_remove,mcp__linejs__task_ask,mcp__linejs__task_close,mcp__linejs__task_note_set,mcp__linejs__task_note_remove,mcp__linejs__start_worker,mcp__linejs__list_workers,mcp__linejs__stop_worker,mcp__linejs__list_mcp_servers,mcp__linejs__save_mcp_server,mcp__linejs__delete_mcp_server,mcp__linejs__set_mcp_server_enabled');
  });
  it('grants read tools for chat_folder.read and adds Write/Edit (explicitly allowed) for chat_folder.write',()=>{
    const read=claudeArguments(request('claude',root,{tools:{...none,fileRead:true,level:'workspace_write'}}));
    expect(value(read,'--tools')).toBe('Read,Glob,Grep');
    expect(read).not.toContain('--allowedTools');
    const write=claudeArguments({...request('claude',root,{tools:{...none,fileRead:true,fileWrite:true,level:'workspace_write'}}),mcp});
    expect(value(write,'--tools')).toBe('Read,Glob,Grep,Write,Edit');
    expect(value(write,'--allowedTools')).toContain('Write,Edit');
    expect(value(claudeArguments(request('claude',root,{tools:{...none,fileWrite:true,level:'workspace_write'}})),'--tools')).toBe('Write,Edit');
  });
  it('mounts each linked folder with one --add-dir',()=>{
    const args=claudeArguments(request('claude',root,{tools:{...none,fileRead:true,linkedReadDirs:['C:\\ws\\groups\\a','C:\\ws\\groups\\b']}}));
    const dirs=args.flatMap((arg,index)=>args[index-1]==='--add-dir'?[arg]:[]);
    expect(dirs).toEqual(['C:\\ws\\groups\\a','C:\\ws\\groups\\b']);
    expect(args.indexOf('--add-dir')).toBeLessThan(args.indexOf('--tools'));
  });
  it('mounts the workspace root for an admin job running below it, before the linked folders',()=>{
    const args=claudeArguments(request('claude',root,{tools:{localTools:true,fileRead:true,fileWrite:true,linkedReadDirs:[],workspaceRootDir:'C:\\ws',level:'workspace_write'}}));
    expect(args.flatMap((arg,index)=>args[index-1]==='--add-dir'?[arg]:[])).toEqual(['C:\\ws']);
    expect(claudeArguments(request('claude',root))).not.toContain('--add-dir');
    const both=claudeArguments(request('claude',root,{tools:{...none,fileRead:true,linkedReadDirs:['C:\\ws\\groups\\a'],workspaceRootDir:null}}));
    expect(both.flatMap((arg,index)=>both[index-1]==='--add-dir'?[arg]:[])).toEqual(['C:\\ws\\groups\\a']);
  });
  it.each([
    ['read_only','Read,Glob,Grep',false],
    ['workspace_write','Read,Glob,Grep,Write,Edit',true],
    ['trust','Read,Glob,Grep,Write,Edit,WebFetch,WebSearch',true],
  ] as const)('builds Claude tool flags for %s', (level,tools,hasWrite) => {
    const args=claudeArguments({...request('claude',root,{tools:{...request('claude',root).tools,level}}),mcp});
    expect(value(args,'--tools')).toBe(tools);
    expect(value(args,'--allowedTools')).not.toContain('Bash');
    expect(value(args,'--allowedTools')).toContain(hasWrite?'Write,Edit':'mcp__linejs__');
  });
  it.each(['read_only','workspace_write','trust'] as const)('denies Bash on fresh and resumed %s launches', level => {
    for (const resumeSessionId of [undefined,'session-1']) {
      const requestForLevel={...request('claude',root,{tools:{...request('claude',root).tools,level}}),mcp,...(resumeSessionId?{resumeSessionId}:{})};
      const args=claudeArguments(requestForLevel);
      expect(value(args,'--disallowedTools')).toContain('Bash');
      expect(args.indexOf('--disallowedTools')).toBeLessThan(args.indexOf('--resume')===-1?args.length:args.indexOf('--resume'));
      if(args.includes('--tools')) expect(value(args,'--tools')).not.toContain('Bash');
      if(args.includes('--allowedTools')) expect(value(args,'--allowedTools')).not.toContain('Bash');
    }
  });
  it('lets a non-interactive full-access local-tools job run Bash and web tools unprompted, fresh and resumed',()=>{
    for (const resumeSessionId of [undefined,'session-1']) {
      const base=request('claude',root,{tools:{...request('claude',root).tools,level:'full',webTools:true,projectDirs:[{path:'D:/ro',writable:false}],ownFolderReadOnly:true}});
      const args=claudeArguments({...base,mcp,...(resumeSessionId?{resumeSessionId}:{})});
      expect(args).not.toContain('--disallowedTools');
      expect(args).not.toContain('--tools');
      expect(value(args,'--permission-mode')).toBe('dontAsk');
      expect(args).not.toContain('--permission-prompt-tool');
      const allowed=value(args,'--allowedTools')!.split(',');
      for(const tool of ['Bash','WebSearch','WebFetch','Write','Edit']) expect(allowed).toContain(tool);
      const deny=JSON.parse(value(args,'--settings')!).permissions;
      expect(deny.deny).toHaveLength(2);
      expect(deny.ask).toBeUndefined();
    }
  });
  it('keeps Bash disallowed at full access without the local tools permission',()=>{
    const args=claudeArguments(request('claude',root,{tools:{...none,fileRead:true,webTools:true,level:'full'}}));
    expect(value(args,'--disallowedTools')).toBe('Bash');
    expect(value(args,'--allowedTools')??'').not.toContain('Bash');
    expect(args).toContain('--restricted');
  });
  it('does not grant Bash below full access to a non-interactive job even with web tools',()=>{
    for (const level of ['read_only','workspace_write','trust'] as const) {
      const args=claudeArguments(request('claude',root,{tools:{...request('claude',root).tools,level,webTools:true}}));
      expect(value(args,'--disallowedTools')).toBe('Bash');
      expect(value(args,'--allowedTools')??'').not.toContain('Bash');
    }
  });
  it.each(['read_only','workspace_write','trust','full'] as const)('sets interactive MCP Bash behavior for %s', level => {
    for (const interactiveApproval of [false,true]) for (const hasMcp of [false,true]) {
      const req={...request('claude',root,{tools:{...request('claude',root).tools,level,interactiveApproval}}),...(hasMcp?{mcp}:{})};
      const args=claudeArguments(req);
      const active=interactiveApproval&&hasMcp;
      const expected=previousClaudeArguments(req);
      if(!active&&level==='full') {
        expected.splice(expected.indexOf('--disallowedTools'),2);
        expected[expected.indexOf('--allowedTools')+1]+=',Bash';
        expect(args).toEqual(expected);
      } else if(!active) expect(args).toEqual(expected);
      else {
        expected[expected.indexOf('--permission-mode')+1]='default';
        expected.splice(expected.indexOf('--permission-mode')+2,0,'--permission-prompt-tool',claudePermissionPromptToolName);
        if(level==='workspace_write'||level==='trust') {
          expected[expected.indexOf('--tools')+1]=`${expected[expected.indexOf('--tools')+1]},Bash`;
          expected.splice(expected.indexOf('--disallowedTools'),2);
          expected.splice(expected.indexOf('--mcp-config'),0,'--settings',JSON.stringify({permissions:{ask:['Bash']}}));
        } else if(level==='full') expected.splice(expected.indexOf('--disallowedTools'),2);
        expect(args).toEqual(expected);
      }
      expect(value(args,'--permission-mode')).toBe(active?'default':'dontAsk');
      expect(args.includes('--permission-prompt-tool')).toBe(active);
      if(active&&level==='workspace_write'||active&&level==='trust') {
        expect(value(args,'--tools')).toContain('Bash');
        expect(JSON.parse(value(args,'--settings')!)).toEqual({permissions:{ask:['Bash']}});
        expect(args).not.toContain('--disallowedTools');
      } else if(active&&level==='full') {
        expect(args).not.toContain('--tools'); expect(args).not.toContain('--disallowedTools'); expect(args).not.toContain('--settings');
      } else if(level==='full') {
        expect(args).not.toContain('--disallowedTools'); expect(value(args,'--allowedTools')).toContain('Bash');
      } else {
        expect(value(args,'--disallowedTools')).toBe('Bash');
        if(args.includes('--tools')) expect(value(args,'--tools')).not.toContain('Bash');
      }
      if(args.includes('--allowedTools')&&!(level==='full'&&!active)) expect(value(args,'--allowedTools')).not.toContain('Bash');
    }
  });
  it('omits --tools and --restricted for full local-tool policy',()=>{
    const args=claudeArguments(request('claude',root,{tools:{...request('claude',root).tools,level:'full'}}));
    expect(args).not.toContain('--tools');
    expect(args).not.toContain('--restricted');
  });
  it('requires the policy at the contract boundary and delivers an empty --tools value through the real process host',async()=>{
    const {tools:_tools,...withoutTools}=request('claude',root);
    const events=await collect(bridge('claude').run(withoutTools as AgentRunRequest));
    expect(events).toEqual([{type:'failed',code:'INVALID_REQUEST',message:'Invalid agent request.',retryable:false}]);
    const done=await collect(bridge('claude').run(request('claude',root,{tools:none})));
    const last=done.at(-1);
    expect(last?.type).toBe('completed');
    const args:string[]=JSON.parse(last&&'finalText' in last?last.finalText:'{}').args;
    expect(args[args.indexOf('--tools')+1]).toBe('');
  });
});

describe('Codex fails closed without the local tools permission',()=>{
  it.each([
    ['read_only','read-only'], ['workspace_write','workspace-write'], ['trust','workspace-write'], ['full','danger-full-access'],
  ] as const)('maps %s to sandbox %s', (level,sandbox) => {
    expect(codexArguments(request('codex',root,{tools:{...request('codex',root).tools,level}}),root)).toContain(sandbox);
    expect(codexArguments(request('codex',root,{tools:{...request('codex',root).tools,fileWrite:false}}),root)).toContain('read-only');
  });
  it('runs chat-only without the local tools permission: read-only sandbox and every local-execution feature disabled',async()=>{
    const chat=codexArguments(request('codex',root,{tools:none}),root);
    expect(value(chat,'--sandbox')).toBe('read-only');
    for(const feature of ['shell_tool','unified_exec','computer_use','browser_use','code_mode_host']) expect(chat.some((arg,index)=>arg===feature&&chat[index-1]==='--disable')).toBe(true);
    expect(codexArguments(request('codex',root),root)).not.toContain('--disable');
    expect(codexArguments(request('codex',root),root)).toContain('workspace-write');
    expect(codexArguments(request('codex',root,{tools:{...request('codex',root).tools,level:'read_only'}}),root)).toContain('read-only');
    expect(codexArguments(request('codex',root,{tools:{...request('codex',root).tools,level:'full'}}),root)).toContain('danger-full-access');
    expect(codexArguments(request('codex',root,{tools:{...request('codex',root).tools,fileWrite:false}}),root)).toContain('read-only');
    const events=await collect(bridge('codex').run(request('codex',root,{tools:{...none,fileRead:true,fileWrite:true}})));
    expect(events.at(-1)?.type).toBe('completed');
    const allowed=await collect(bridge('codex').run(request('codex',root)));
    expect(allowed.at(-1)?.type).toBe('completed');
  });
});

describe('project folders (/folder) reach the providers',()=>{
  const ro={path:'D:\\Company\\Docs Read',writable:false};
  const rw={path:'D:\\Company\\Docs Write',writable:true};
  const projectTools=(extra={})=>({localTools:true,fileRead:true,fileWrite:true,linkedReadDirs:[],projectDirs:[ro,rw],workspaceRootDir:null,level:'workspace_write' as const,interactiveApproval:false,...extra});
  const dirsOf=(args:string[])=>args.flatMap((arg,index)=>args[index-1]==='--add-dir'?[arg]:[]);
  it('writes permission-rule paths in the POSIX form Claude matches, with // for an absolute path',()=>{
    expect(claudePermissionPath('D:\\Company\\Docs')).toBe('//d/Company/Docs');
    expect(claudePermissionPath('c:\\Users\\boss\\專案 一\\')).toBe('//c/Users/boss/專案 一');
    expect(claudePermissionPath('\\\\server\\share\\Docs')).toBe('///server/share/Docs');
    expect(claudePermissionPath('C:\\Work\\a (b)[c]{d}!^#`')).toBe('//c/Work/a ?b??c??d?????');
  });
  it('mounts every project folder with --add-dir after the linked folders',()=>{
    const args=claudeArguments(request('claude',root,{tools:projectTools({linkedReadDirs:['C:\\ws\\groups\\a'],workspaceRootDir:'C:\\ws'})}));
    expect(dirsOf(args)).toEqual(['C:\\ws','C:\\ws\\groups\\a',ro.path,rw.path]);
    expect(args.indexOf('--add-dir')).toBeLessThan(args.indexOf('--tools'));
  });
  it('denies Edit (which covers Write and NotebookEdit) under read-only folders only, through --settings',()=>{
    const args=claudeArguments(request('claude',root,{tools:projectTools()}));
    expect(JSON.parse(value(args,'--settings'))).toEqual({permissions:{deny:['Edit(//d/Company/Docs Read/**)']}});
    expect(value(args,'--tools')).toBe('Read,Glob,Grep,Write,Edit');
    expect(value(args,'--allowedTools')).toContain('Write,Edit');
    expect(claudeProjectDenyRules([rw])).toEqual([]);
    expect(claudeProjectDenyRules(undefined)).toEqual([]);
  });
  it('writes UNC rules with the root-relative double slash kept',()=>{
    expect(claudeProjectDenyRules([{path:'\\\\server\\share\\Docs',writable:false}])[0]).toBe('Edit(///server/share/Docs/**)');
  });
  it('denies both spellings of a network folder when aliasPath is set',()=>{
    expect(claudeProjectDenyRules([{path:'Z:\\Docs',writable:false,aliasPath:'\\\\server\\share\\Docs'}])).toEqual(['Edit(//z/Docs/**)','Edit(///server/share/Docs/**)']);
  });
  it('merges the deny rules with the interactive Bash ask rule into one --settings value',()=>{
    const args=claudeArguments({...request('claude',root,{tools:projectTools({interactiveApproval:true})}),mcp});
    expect(args.filter(arg=>arg==='--settings')).toHaveLength(1);
    const settings=JSON.parse(value(args,'--settings'));
    expect(settings.permissions.ask).toEqual(['Bash']);
    expect(settings.permissions.deny).toHaveLength(1);
  });
  it('a member job (policy) pre-allows only the internal MCP tools and uses the permission prompt tool',()=>{
    const args=claudeArguments({...request('claude',root,{tools:projectTools({approvalMode:'policy',localTools:false,webTools:true,level:'full'})}),mcp});
    expect(value(args,'--permission-mode')).toBe('default');
    expect(value(args,'--permission-prompt-tool')).toBe(claudePermissionPromptToolName);
    expect(args).toContain('--restricted');
    expect(value(args,'--tools')).toBe('Read,Glob,Grep,Write,Edit,WebSearch,WebFetch');
    expect(value(args,'--allowedTools')).toBe(claudeMcpToolNames().join(','));
    expect(dirsOf(args)).toEqual([ro.path,rw.path]);
    const deny=JSON.parse(value(args,'--settings')).permissions.deny as string[];
    expect(deny).toEqual(expect.arrayContaining(['Edit(//d/Company/Docs Read/**)',expect.stringContaining('/.claude/**'),expect.stringContaining('/AGENTS.md')]));
    expect(args).toContain('--disallowedTools');
    const withBash=claudeArguments({...request('claude',root,{tools:projectTools({approvalMode:'policy'})}),mcp});
    expect(value(withBash,'--tools')).toContain('Bash');
    expect(value(withBash,'--allowedTools')).not.toContain('Bash');
  });
  it('a Codex member job (policy) runs the permission hook, never danger-full-access, and keeps other approval modes unchanged',()=>{
    const hook={runtime:'C:\\Program Files\\app\\app.exe',script:'C:\\app\\native\\codex-permission-hook.mjs'};
    const off=(args:string[],feature:string)=>args.some((arg,index)=>arg===feature&&args[index-1]==='--disable');
    const member=(tools:Partial<AgentRunRequest['tools']>)=>codexArguments({...request('codex',root,{tools:projectTools({approvalMode:'policy',...tools})}),mcp},root,{permissionHook:hook});
    const full=member({level:'full',localTools:true});
    expect(full).toContain('--dangerously-bypass-hook-trust');
    expect(full).not.toContain('danger-full-access');
    expect(value(full,'--sandbox')).toBe('workspace-write');
    const hookConfig=full.find(arg=>arg.startsWith('hooks.PreToolUse='))!;
    expect(hookConfig).toContain('matcher="*"');
    expect(hookConfig).toContain(JSON.stringify(`& '${hook.runtime}' '${hook.script}' '${mcp.endpoint}'`).slice(1,-1));
    expect(hookConfig).toContain('Out-String');
    expect(off(full,'shell_tool')).toBe(false);
    expect(off(full,'computer_use')).toBe(false);
    const readOnlyMember=member({localTools:false,fileWrite:false});
    expect(value(readOnlyMember,'--sandbox')).toBe('read-only');
    expect(off(readOnlyMember,'shell_tool')).toBe(false);
    expect(off(readOnlyMember,'computer_use')).toBe(true);
    const noFiles=member({localTools:false,fileRead:false,fileWrite:false,projectDirs:[]});
    expect(off(noFiles,'shell_tool')).toBe(true);
    // Without the hook script a member job runs chat-only.
    const noHook=codexArguments({...request('codex',root,{tools:projectTools({approvalMode:'policy',localTools:true,level:'full'})}),mcp},root);
    expect(noHook.some(arg=>arg.startsWith('hooks.'))).toBe(false);
    expect(value(noHook,'--sandbox')).toBe('read-only');
    expect(off(noHook,'shell_tool')).toBe(true);
    // Other approval modes keep their arguments.
    expect(codexArguments({...request('codex',root),mcp},root,{permissionHook:hook})).toEqual(codexArguments({...request('codex',root),mcp},root));
  });
  it('adds nothing when there are no project folders or all of them are writable',()=>{
    expect(claudeArguments(request('claude',root))).toEqual(previousClaudeArguments(request('claude',root)));
    const writableOnly=claudeArguments(request('claude',root,{tools:projectTools({projectDirs:[rw]})}));
    expect(dirsOf(writableOnly)).toEqual([rw.path]);
    expect(writableOnly).not.toContain('--settings');
  });
  it('keeps the deny rules in full-access mode too (a deny rule beats the pre-approved Write/Edit)',()=>{
    const args=claudeArguments(request('claude',root,{tools:projectTools({level:'full'})}));
    expect(args).not.toContain('--tools');
    expect(JSON.parse(value(args,'--settings')).permissions.deny).toHaveLength(1);
    expect(value(args,'--allowedTools')).toContain('Write,Edit');
  });

  it('Codex adds each writable project folder with --add-dir in the workspace-write sandbox, before resume',()=>{
    const fresh=codexArguments(request('codex',root,{tools:projectTools()}),root);
    expect(value(fresh,'--sandbox')).toBe('workspace-write');
    expect(dirsOf(fresh)).toEqual([rw.path]);
    const resumed=codexArguments({...request('codex',root,{tools:projectTools()}),resumeSessionId:'thread-1'},root);
    expect(dirsOf(resumed)).toEqual([rw.path]);
    expect(resumed.indexOf('--add-dir')).toBeLessThan(resumed.indexOf('resume'));
  });
  it('Codex adds no writable directory in a read-only sandbox, and never widens to full access around a read-only folder',()=>{
    const readOnly=codexArguments(request('codex',root,{tools:projectTools({fileWrite:false})}),root);
    expect(value(readOnly,'--sandbox')).toBe('read-only');
    expect(readOnly).not.toContain('--add-dir');
    const levelReadOnly=codexArguments(request('codex',root,{tools:projectTools({level:'read_only'})}),root);
    expect(levelReadOnly).not.toContain('--add-dir');
    const full=codexArguments(request('codex',root,{tools:projectTools({level:'full'})}),root);
    expect(value(full,'--sandbox')).toBe('workspace-write');
    expect(dirsOf(full)).toEqual([rw.path]);
    const fullAllWritable=codexArguments(request('codex',root,{tools:projectTools({level:'full',projectDirs:[rw]})}),root);
    expect(value(fullAllWritable,'--sandbox')).toBe('danger-full-access');
    expect(codexArguments(request('codex',root),root)).not.toContain('--add-dir');
  });
});

describe('project folder writes never widen elsewhere',()=>{
  const rw={path:'D:\\Company\\Docs Write',writable:true};
  const tools=(extra={})=>({localTools:true,fileRead:true,fileWrite:true,linkedReadDirs:[],projectDirs:[rw],workspaceRootDir:null,level:'workspace_write' as const,interactiveApproval:false,...extra});
  const own='C:\\ws\\groups\\own';
  it('Claude denies writes in the own chat folder when fileWrite exists only for a writable project folder',()=>{
    const args=claudeArguments({...request('claude',own,{tools:tools({ownFolderReadOnly:true})})});
    const deny=JSON.parse(value(args,'--settings')).permissions.deny as string[];
    expect(deny).toEqual(['Edit(//c/ws/groups/own/**)']);
    expect(JSON.stringify(deny)).not.toContain('Docs Write');
  });
  it('Claude leaves the own folder writable when the principal can write it, and for admin',()=>{
    expect(claudeArguments(request('claude',own,{tools:tools()}))).not.toContain('--settings');
  });
  it('Claude always denies writes in linked read-only folders while file writes are on',()=>{
    const args=claudeArguments(request('claude',own,{tools:tools({projectDirs:[],linkedReadDirs:['C:\\ws\\groups\\a','C:\\ws\\groups\\b']})}));
    const deny=JSON.parse(value(args,'--settings')).permissions.deny as string[];
    expect(deny).toEqual(['Edit(//c/ws/groups/a/**)','Edit(//c/ws/groups/b/**)']);
    expect(deny.some(rule=>!rule.startsWith('Edit('))).toBe(false);
    const noWrite=claudeArguments(request('claude',own,{tools:tools({projectDirs:[],fileWrite:false,linkedReadDirs:['C:\\ws\\groups\\a']})}));
    expect(noWrite).not.toContain('--settings');
  });
  it('Codex stays read-only when the own folder is not writable, even with a writable project folder',()=>{
    const args=codexArguments(request('codex',own,{tools:tools({ownFolderReadOnly:true})}),own);
    expect(value(args,'--sandbox')).toBe('read-only');
    expect(args).not.toContain('--add-dir');
  });
});

describe('web tools for resolved principals',()=>{
  const web=(extra={})=>({...none,webTools:true,...extra});
  const lists=(args:string[])=>[value(args,'--tools')!.split(','),(value(args,'--allowedTools')??'').split(',')];
  it.each([
    ['user without local tools',web({fileRead:true,level:'workspace_write' as const})],
    ['free-mode member',web()],
    ['admin workspace_write',web({localTools:true,fileRead:true,fileWrite:true,level:'workspace_write' as const})],
    ['read_only',web({localTools:true,fileRead:true,level:'read_only' as const})],
    ['trust',web({localTools:true,fileRead:true,fileWrite:true,level:'trust' as const})],
  ])('adds WebSearch and WebFetch once to --tools and --allowedTools: %s',(_,tools)=>{
    const [toolList,allowed]=lists(claudeArguments({...request('claude',root,{tools}),mcp}));
    for(const name of ['WebSearch','WebFetch']) {
      expect(toolList.filter(item=>item===name)).toHaveLength(1);
      expect(allowed.filter(item=>item===name)).toHaveLength(1);
    }
    expect(toolList).not.toContain('Bash');
  });
  it('gives an unresolved principal no web tools and leaves full access unrestricted',()=>{
    const args=claudeArguments(request('claude',root,{tools:none}));
    expect(value(args,'--tools')).toBe('');
    expect(args).not.toContain('--allowedTools');
    const full=claudeArguments(request('claude',root,{tools:web({localTools:true,fileRead:true,fileWrite:true,level:'full'})}));
    expect(full).not.toContain('--tools');
    expect(value(full,'--allowedTools')).toBe('Write,Edit,Bash,WebSearch,WebFetch');
    const admin=claudeArguments(request('claude',root,{tools:web({localTools:true,fileRead:true,fileWrite:true,level:'full'})}));
    expect(admin).not.toContain('--disallowedTools');
  });
  it('does not duplicate the extension toggles',()=>{
    const toggles={webSearch:true,webFetch:true,bash:false,fileRead:false,fileWrite:false};
    const [toolList,allowed]=lists(claudeArguments(request('claude',root,{tools:web(),extensions:{servers:[],tools:toggles}})));
    expect(toolList.filter(item=>item==='WebSearch')).toHaveLength(1);
    expect(allowed.filter(item=>item==='WebFetch')).toHaveLength(1);
  });
  it('enables Codex live web search once',()=>{
    const flag=(args:string[])=>args.filter((arg,index)=>args[index-1]==='-c'&&arg==='web_search="live"').length;
    expect(flag(codexArguments(request('codex',root),'C:\ws'))).toBe(0);
    expect(flag(codexArguments(request('codex',root,{tools:{...request('codex',root).tools,webTools:true}}),'C:\ws'))).toBe(1);
    const both=request('codex',root,{tools:{...request('codex',root).tools,webTools:true},extensions:{servers:[],tools:{webSearch:true,webFetch:false,bash:false,fileRead:false,fileWrite:false}}});
    expect(flag(codexArguments(both,'C:\ws'))).toBe(1);
  });
});

describe('Claude PreToolUse hook command by shell',()=>{
  const lineRequest=request('claude',root,{source:{type:'line',chatType:'direct'} as never});
  const hooks=(gitBash:boolean|undefined)=>{
    const args=claudeToolArguments(lineRequest,undefined,{runtime:"C:\\Program Files\\App's\\app.exe",script:'C:\\res\\claude-tool-hook.mjs',runtimeIsElectron:true,gitBash});
    return JSON.parse(value(args,'--settings')!).hooks.PreToolUse[0].hooks[0] as {type:string;shell:string;command:string};
  };
  it('uses a PowerShell line and shell powershell when Git Bash is missing',()=>{
    const hook=hooks(false);
    expect(hook.shell).toBe('powershell');
    expect(hook.command).toBe("$env:ELECTRON_RUN_AS_NODE='1'; try { $o = ($input | & 'C:\\Program Files\\App''s\\app.exe' 'C:\\res\\claude-tool-hook.mjs' line-direct | Out-String).Trim(); if ($LASTEXITCODE -ne 0) { exit 2 } } catch { exit 2 }; if ($o) { $o }");
  });
  it('keeps the Git Bash line with shell bash when Git Bash exists',()=>{
    const hook=hooks(true);
    expect(hook.shell).toBe('bash');
    expect(hook.command).toBe('ELECTRON_RUN_AS_NODE=1 "C:/Program Files/App\'s/app.exe" "C:/res/claude-tool-hook.mjs" line-direct || exit 2');
  });
});
