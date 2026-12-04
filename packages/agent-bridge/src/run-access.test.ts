import {describe,expect,it} from 'vitest';
import type {AgentRunExtensions,AgentToolPolicy} from '@line-agent/contracts';
import {claudeToolArguments} from './claude.js';
import {effectiveRunAccess} from './run-access.js';

const member=(overrides:Partial<AgentToolPolicy>={}):AgentToolPolicy=>({localTools:false,fileRead:true,fileWrite:true,linkedReadDirs:[],
  projectDirs:[{path:'D:/p',writable:true}],ownFolderReadOnly:true,workspaceRootDir:null,level:'workspace_write',webTools:true,
  interactiveApproval:false,approvalMode:'policy',...overrides});
const admin=(level:AgentToolPolicy['level']):AgentToolPolicy=>({localTools:true,fileRead:true,fileWrite:level!=='read_only',linkedReadDirs:[],projectDirs:[],workspaceRootDir:null,
  level,webTools:true,interactiveApproval:false,approvalMode:'none'});
const on={mcp:true,codexPermissionHook:true};
const req=(tools:AgentToolPolicy,extensions?:AgentRunExtensions)=>({tools,workspacePath:'D:/chat',...(extensions?{extensions}:{})});
const toggles=(overrides:Partial<AgentRunExtensions['tools']>):AgentRunExtensions=>({servers:[],
  tools:{fileRead:false,fileWrite:false,bash:false,webFetch:false,webSearch:false,...overrides} as AgentRunExtensions['tools']});

describe('effectiveRunAccess',()=>{
  it('member with a writable project folder only: Claude writes, Codex stays read-only',()=>{
    expect(effectiveRunAccess('claude',req(member()),on)).toEqual({fileRead:true,fileWrite:true,localCommands:false});
    expect(effectiveRunAccess('codex',req(member()),on)).toEqual({fileRead:true,fileWrite:false,localCommands:false});
  });
  it('member with the chat folder write permission: Codex writes in workspace-write',()=>{
    expect(effectiveRunAccess('codex',req(member({ownFolderReadOnly:false})),on).fileWrite).toBe(true);
    expect(effectiveRunAccess('codex',req(member({ownFolderReadOnly:false,level:'read_only'})),on).fileWrite).toBe(false);
  });
  it('a Codex member job without the permission hook is chat-only',()=>{
    expect(effectiveRunAccess('codex',req(member({ownFolderReadOnly:false,localTools:true})),{mcp:true,codexPermissionHook:false}))
      .toEqual({fileRead:false,fileWrite:false,localCommands:false});
  });
  it('member commands need localTools and a level above read_only, for Claude and Codex',()=>{
    expect(effectiveRunAccess('claude',req(member({localTools:true})),on).localCommands).toBe(true);
    expect(effectiveRunAccess('codex',req(member({localTools:true,ownFolderReadOnly:false})),on).localCommands).toBe(true);
    expect(effectiveRunAccess('claude',req(member({localTools:true,level:'read_only'})),on)).toMatchObject({localCommands:false,fileWrite:false});
    expect(effectiveRunAccess('codex',req(member({localTools:true,level:'read_only'})),on)).toMatchObject({localCommands:false,fileWrite:false});
  });
  it('an unattended admin job has Bash only at full access',()=>{
    expect(effectiveRunAccess('claude',req(admin('workspace_write')),on)).toEqual({fileRead:true,fileWrite:true,localCommands:false});
    expect(effectiveRunAccess('claude',req(admin('full')),on)).toEqual({fileRead:true,fileWrite:true,localCommands:true});
  });
  it('run extensions add file write to an admin run at read_only',()=>{
    expect(effectiveRunAccess('claude',req(admin('read_only')),on).fileWrite).toBe(false);
    expect(effectiveRunAccess('claude',req(admin('read_only'),toggles({fileWrite:true})),on).fileWrite).toBe(true);
  });
  it('matches the final Claude tool arguments in every case',()=>{
    const cases=[req(member()),req(member({localTools:true})),req(member({level:'read_only',localTools:true})),req(admin('read_only')),
      req(admin('read_only'),toggles({fileWrite:true})),req(admin('workspace_write')),req(admin('trust')),req(admin('full')),
      req(admin('read_only'),toggles({fileRead:true,fileWrite:true}))];
    for(const request of cases) {
      const args=claudeToolArguments({...request,provider:'claude',prompt:''} as never,'http://127.0.0.1/mcp');
      const list=args.filter((_,index)=>['--tools','--allowedTools'].includes(args[index-1]??'')).join(',').split(',');
      const unrestricted=!args.includes('--restricted');
      const access=effectiveRunAccess('claude',request,on);
      expect(access.fileWrite).toBe(unrestricted||list.includes('Write'));
      expect(access.fileRead).toBe(unrestricted||list.includes('Read'));
      expect(access.localCommands).toBe(unrestricted||(list.includes('Bash')&&!args.some((arg,index)=>args[index-1]==='--disallowedTools'&&arg==='Bash')));
    }
  });
});
