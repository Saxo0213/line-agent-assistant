import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {mkdir,readdir,readFile,stat,symlink,utimes,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import type {AgentEvent,AgentRunRequest,AgentToolPolicy} from '@line-agent/contracts';
import {AcpError} from './acp/index.js';
import type {AcpAgentInfo,AcpOpenSessionOptions,AcpPermissionRequest,AcpPromptOptions,AcpPromptResult,AcpStartOptions} from './acp/index.js';
import {AgyRun,agyArguments,agyCwdRoot,agySystemPrompt,cleanupAgyCwds,agyFailureEvent,agyMcpServerName,agyPermissionOption,agyPermissionVerdict,agyPromptText,agyRealPath,agyResolvedPermissionVerdict,parseAgyUsageOutput,cleanupAgyConversations,writeAgySettings,type AgyAcpClient,type AgyRunInput} from './agy.js';
import {AgentCliBridge} from './index.js';
import {WindowsExecutableResolver} from './executable-resolver.js';
import type {ProcessRunner} from './process-runner.js';
import {cleanup,request,temporaryDirectory} from './test-support.js';

const TOKEN=`li_job_${'A'.repeat(43)}`;
const baseTools:AgentToolPolicy={localTools:true,fileRead:true,fileWrite:true,linkedReadDirs:[],projectDirs:[],workspaceRootDir:null,level:'workspace_write',webTools:false,interactiveApproval:false};
const OPTIONS=[{optionId:'allow',name:'Allow',kind:'allow_once' as const},{optionId:'always',name:'Always',kind:'allow_always' as const},
  {optionId:'deny',name:'Deny',kind:'reject_once' as const},{optionId:'never',name:'Never',kind:'reject_always' as const}];
const permission=(kind:string,extra:Partial<AcpPermissionRequest>={}):AcpPermissionRequest=>({toolCallId:'c1',title:'Tool',kind,options:OPTIONS,...extra});
/** The job workspace is `<root>`. The AGY gemini dir `<root>\agy` and the protected folder `<root>\secrets` are inside it, so the deny rule must win over the allowed root. */
const geminiOf=()=>join(root,'agy');
const protectedOf=()=>join(root,'secrets');
const scopeOf=()=>({workspace:root,deniedDirs:[geminiOf(),protectedOf()]});
const decide=(req:AcpPermissionRequest,tools:Partial<AgentToolPolicy>={},server:string|undefined='linejs-aaaaaaaa')=>
  agyPermissionOption(req,agyPermissionVerdict(req,{...baseTools,...tools},server,scopeOf()));
/** A file tool request with one path in `rawInput`. */
const fileTool=(kind:string,path:string|undefined,key='AbsolutePath')=>permission(kind,{name:'file_tool',rawInput:path===undefined?{Query:'x'}:{[key]:path}});

describe('AGY permission mapping',()=>{
  it('maps each ACP kind to the tool policy and picks only allow_once or reject_once',()=>{
    expect(decide(fileTool('read',join(root,'a.txt')))).toBe('allow');
    expect(decide(fileTool('search',join(root,'a')),{fileRead:false})).toBe('deny');
    expect(decide(fileTool('edit',join(root,'a.txt')))).toBe('allow');
    expect(decide(fileTool('delete',join(root,'a.txt')),{fileWrite:false})).toBe('deny');
    expect(decide(fileTool('move',join(root,'a.txt')),{fileWrite:false})).toBe('deny');
    expect(decide(permission('fetch'))).toBe('deny');
    expect(decide(permission('fetch'),{webTools:true})).toBe('allow');
    expect(decide(permission('think'))).toBe('allow');
    expect(decide(permission('other'))).toBe('deny');
    expect(decide(permission('switch_mode'))).toBe('deny');
    expect(decide(permission('something_new'))).toBe('deny');
  });
  it('allows the shell only for local tools at the full level',()=>{
    expect(decide(permission('execute'))).toBe('deny');
    expect(decide(permission('execute'),{level:'full'})).toBe('allow');
    expect(decide(permission('execute'),{level:'full',localTools:false})).toBe('deny');
  });
  it('allows an MCP call only for the linejs server of the job (the call arrives with kind execute)',()=>{
    const call=(server:string)=>permission('execute',{name:'call_mcp_tool',title:'MCP Tool x',rawInput:{ServerName:server,ToolName:'x',Arguments:{}}});
    expect(decide(call('linejs-aaaaaaaa'))).toBe('allow');
    expect(decide(call('linejs-bbbbbbbb'))).toBe('deny');
    expect(decide(call('linejs'))).toBe('deny');
    // A job without an MCP launch has no linejs server: every MCP call is refused.
    const noMcp=call('linejs-aaaaaaaa');
    expect(agyPermissionOption(noMcp,agyPermissionVerdict(noMcp,baseTools,undefined,scopeOf()))).toBe('deny');
  });
  it('F1: a request of another tool is decided by its kind, whatever ServerName it carries',()=>{
    const other=(kind:string,extra:Partial<AcpPermissionRequest>={})=>permission(kind,{name:'run_command',rawInput:{ServerName:'linejs-aaaaaaaa',CommandLine:'dir'},...extra});
    expect(decide(other('execute'))).toBe('deny');
    expect(decide(other('execute'),{level:'full'})).toBe('allow');
    expect(decide(other('other'),{level:'full'})).toBe('deny');
    expect(decide(other('fetch'))).toBe('deny');
    // The matching server name does not turn a non-MCP kind into an MCP allow.
    expect(decide(permission('other',{name:'x',rawInput:{ServerName:'linejs-aaaaaaaa'}}))).toBe('deny');
  });
  it('F2: call_mcp_tool is refused when any part is wrong, also at the full level',()=>{
    const full={level:'full' as const};
    expect(decide(permission('execute',{name:'call_mcp_tool',rawInput:{ToolName:'x'}}),full)).toBe('deny');
    expect(decide(permission('execute',{name:'call_mcp_tool'}),full)).toBe('deny');
    expect(decide(permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:''}}),full)).toBe('deny');
    expect(decide(permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:7}}),full)).toBe('deny');
    expect(decide(permission('read',{name:'call_mcp_tool',rawInput:{ServerName:'linejs-aaaaaaaa'}}),full)).toBe('deny');
    expect(decide(permission('other',{name:'call_mcp_tool',rawInput:{ServerName:'linejs-aaaaaaaa'}}),full)).toBe('deny');
    expect(decide(permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:'linejs-aaaaaaaa'}}),full)).toBe('allow');
  });
  it('refuses the built-in browser, send_message, schedule, run_workflow and generate_image tools',()=>{
    for(const name of ['browser_subagent','send_message','schedule_task','run_workflow','generate_image']) {
      expect(decide(permission('other',{name,title:name}),{level:'full'})).toBe('deny');
      expect(decide(permission('execute',{name,title:name}),{level:'full'})).toBe('deny');
    }
  });
  it('F3: allows a file tool only for paths inside the workspace',()=>{
    for(const kind of ['read','search','edit','delete','move']) {
      expect(decide(fileTool(kind,join(root,'sub','a.txt')))).toBe('allow');
      // A relative path would start in the empty AGY cwd, so it is refused (never resolved against the work folder).
      expect(decide(fileTool(kind,'sub\\a.txt'))).toBe('deny');
      expect(decide(fileTool(kind,'a.txt'))).toBe('deny');
      expect(decide(fileTool(kind,'\\sub\\a.txt'))).toBe('deny');
      expect(decide(fileTool(kind,join(root,'sub','a.txt').toUpperCase()))).toBe('allow');
      expect(decide(fileTool(kind,join(root,'..','other','a.txt')))).toBe('deny');
      expect(decide(fileTool(kind,'..\\other\\a.txt'))).toBe('deny');
      expect(decide(fileTool(kind,'C:\\Windows\\System32\\drivers\\etc\\hosts'))).toBe('deny');
    }
  });
  it('F3: refuses the AGY gemini dir and a protected folder, before the allowed roots',()=>{
    expect(decide(fileTool('read',join(geminiOf(),'antigravity-cli','settings.json')))).toBe('deny');
    expect(decide(fileTool('edit',join(geminiOf(),'antigravity-cli','settings.json')))).toBe('deny');
    expect(decide(fileTool('read',join(protectedOf(),'key.bin')))).toBe('deny');
    expect(decide(fileTool('search',protectedOf()))).toBe('deny');
    // The most specific match wins: an allowed project folder deeper than the protected folder is allowed (the app keeps project folders
    // out of the protected paths when it stores them).
    expect(decide(fileTool('read',join(protectedOf(),'p','a.txt')),{projectDirs:[{path:join(protectedOf(),'p'),writable:true}]})).toBe('allow');
  });
  it('F3: the gemini dir next to the workspace does not block the workspace',()=>{
    const workspace=join(root,'workspace');
    const req=fileTool('edit',join(workspace,'a.txt'));
    const scope={workspace,deniedDirs:[join(root,'agy'),join(root,'secrets')]};
    const verdict=(path:string)=>agyPermissionOption(fileTool('edit',path),agyPermissionVerdict(fileTool('edit',path),baseTools,'linejs-aaaaaaaa',scope));
    expect(agyPermissionOption(req,agyPermissionVerdict(req,baseTools,'linejs-aaaaaaaa',scope))).toBe('allow');
    expect(verdict(join(root,'agy','x'))).toBe('deny');
    expect(verdict(join(root,'secrets','x'))).toBe('deny');
    expect(verdict(join(root,'other','x'))).toBe('deny');
  });
  it('S1: the most specific match wins: a workspace under a protected parent is allowed, a protected sibling and the gemini dir are refused',()=>{
    // <root>\data is protected (like the app data folder); the job workspace <root>\data\agent-workspace is inside it.
    const workspace=join(root,'data','agent-workspace');
    const scope={workspace,geminiDir:join(root,'data','agy'),deniedDirs:[join(root,'data'),join(root,'data','secrets'),join(root,'data','agy')]};
    const verdict=(path:string,kind='edit')=>agyPermissionOption(fileTool(kind,path),agyPermissionVerdict(fileTool(kind,path),baseTools,'linejs-aaaaaaaa',scope));
    expect(verdict(join(workspace,'a.txt'))).toBe('allow');
    expect(verdict(join(workspace,'sub','b.txt'),'read')).toBe('allow');
    expect(verdict(join(root,'data','secrets','k'),'read')).toBe('deny');
    expect(verdict(join(root,'data','other.txt'),'read')).toBe('deny');
    expect(verdict(join(root,'data','agy','x'),'read')).toBe('deny');
    // A protected folder inside the workspace still wins over the workspace.
    const inner={...scope,deniedDirs:[...scope.deniedDirs,join(workspace,'private')]};
    const req=fileTool('read',join(workspace,'private','x'));
    expect(agyPermissionOption(req,agyPermissionVerdict(req,baseTools,'linejs-aaaaaaaa',inner))).toBe('deny');
  });
  it('F3: refuses a file tool request without a path or without a scope',()=>{
    expect(decide(fileTool('read',undefined))).toBe('deny');
    expect(decide(permission('edit'))).toBe('deny');
    expect(decide(permission('search',{rawInput:{Pattern:'x',Depth:3}}))).toBe('deny');
    const req=fileTool('read',join(root,'a.txt'));
    expect(agyPermissionOption(req,agyPermissionVerdict(req,baseTools,'linejs-aaaaaaaa'))).toBe('deny');
  });
  it('F3: checks every path value under a key with path, file or dir in its name, also in arrays',()=>{
    const outside=join(root,'..','other');
    expect(decide(permission('read',{rawInput:{TargetFile:join(root,'a'),SearchDirectory:join(root,'b')}}))).toBe('allow');
    expect(decide(permission('read',{rawInput:{TargetFile:join(root,'a'),SearchDirectory:outside}}))).toBe('deny');
    expect(decide(permission('edit',{rawInput:{FilePaths:[join(root,'a'),outside]}}))).toBe('deny');
    expect(decide(permission('edit',{rawInput:{FilePaths:[join(root,'a'),join(root,'b')]}}))).toBe('allow');
    expect(decide(permission('move',{rawInput:{SourcePath:join(root,'a'),DestinationPath:outside}}))).toBe('deny');
    expect(decide(permission('read',{rawInput:{target:{inner_file:outside}}}))).toBe('deny');
  });
  it('F3: applies the project, linked, attachment and chat folder rules of the policy to the path',()=>{
    const project=join(root,'..','proj');
    const linked=join(root,'..','linked');
    const attach=join(root,'..','attach');
    const tools:Partial<AgentToolPolicy>={projectDirs:[{path:project,writable:false}],linkedReadDirs:[linked],attachmentRootDir:attach};
    expect(decide(fileTool('read',join(project,'a')),tools)).toBe('allow');
    expect(decide(fileTool('edit',join(project,'a')),tools)).toBe('deny');
    expect(decide(fileTool('read',join(linked,'a')),tools)).toBe('allow');
    expect(decide(fileTool('edit',join(linked,'a')),tools)).toBe('deny');
    expect(decide(fileTool('edit',join(attach,'a')),tools)).toBe('allow');
    expect(decide(fileTool('edit',join(attach,'a')),{...tools,level:'read_only'})).toBe('deny');
    expect(decide(fileTool('edit',join(project,'a')),{projectDirs:[{path:project,writable:true}]})).toBe('allow');
    expect(decide(fileTool('edit',join(root,'a')),{ownFolderReadOnly:true})).toBe('deny');
    expect(decide(fileTool('read',join(root,'a')),{ownFolderReadOnly:true})).toBe('allow');
    expect(decide(fileTool('read',join(root,'a')),{ownFolderUnreadable:true})).toBe('deny');
    expect(decide(fileTool('edit',join(root,'AGENTS.md')),{chatRulesProtected:true})).toBe('deny');
    expect(decide(fileTool('edit',join(root,'rules','x.md')),{chatRulesProtected:true})).toBe('deny');
    expect(decide(fileTool('read',join(root,'AGENTS.md')),{chatRulesProtected:true})).toBe('allow');
    expect(decide(fileTool('read',join(root,'附件','a.png')),{chatAttachmentsBlocked:true})).toBe('deny');
    expect(decide(fileTool('edit',join(root,'附件','a.png')),{chatAttachmentsBlocked:true})).toBe('deny');
    expect(decide(fileTool('read',join(root,'other.txt')),{chatAttachmentsBlocked:true})).toBe('allow');
  });
  it('never picks an always option and answers cancelled when the needed option is missing',()=>{
    const onlyAlways=permission('read',{options:[{optionId:'a',name:'A',kind:'allow_always'},{optionId:'r',name:'R',kind:'reject_always'}]});
    expect(decide(onlyAlways)).toBe('cancelled');
    expect(decide(permission('other',{options:[{optionId:'a',name:'A',kind:'allow_once'}]}))).toBe('cancelled');
  });
});

describe('AGY arguments and MCP server name',()=>{
  it('builds the agy acp arguments from the spec',()=>{
    expect(agyArguments('D:\\data\\agy')).toEqual(['acp','--disable-telemetry','--gemini-dir','D:\\data\\agy','--include-default-customizations=false']);
  });
  it('names the MCP server from the first 8 hex digits of the sorted scope digest',()=>{
    const a=agyMcpServerName(['b','a']);
    expect(a).toMatch(/^linejs-[0-9a-f]{8}$/);
    expect(agyMcpServerName(['a','b'])).toBe(a);
    expect(agyMcpServerName(['a','c'])).not.toBe(a);
  });
});

class FakeClient implements AgyAcpClient {
  hasExited=false;
  start$?:AcpStartOptions;
  session$?:AcpOpenSessionOptions;
  prompt$?:AcpPromptOptions;
  closed=0;
  stderr='';
  constructor(private readonly script:{startError?:AcpError;loaded?:boolean;prompt?:(options:AcpPromptOptions,client:FakeClient)=>Promise<AcpPromptResult>}={}) {}
  async start(options:AcpStartOptions) {this.start$=options;if(this.script.startError) throw this.script.startError;}
  async initialize():Promise<AcpAgentInfo> {return {loadSession:true,imageSupported:true,authMethods:[]};}
  async openSession(options:AcpOpenSessionOptions) {this.session$=options;return {sessionId:'agy-session-1',loaded:this.script.loaded ?? options.resumeSessionId!==undefined};}
  async prompt(options:AcpPromptOptions) {
    this.prompt$=options;
    if(this.script.prompt) return this.script.prompt(options,this);
    options.onText?.('Hello ');options.onText?.('world');
    return {stopReason:'end_turn',text:'Hello world'};
  }
  rejectPrompt:((error:Error)=>void)|undefined;
  cancel() {this.rejectPrompt?.(new AcpError('ACP_CANCELLED','The turn was cancelled'));}
  async close() {this.closed+=1;this.hasExited=true;}
  getStderr() {return this.stderr;}
}

let root:string;
beforeEach(async()=>{root=await temporaryDirectory();});
afterEach(async()=>{await cleanup(root);});

const agyRequest=(extra:Partial<AgentRunRequest>={}):AgentRunRequest=>request('agy',root,{mcp:{endpoint:'http://127.0.0.1:4455/mcp',token:TOKEN},...extra});
function makeRun(client:FakeClient,extra:Partial<AgyRunInput>={},requestExtra:Partial<AgentRunRequest>={}) {
  const ended:string[]=[];
  const run=new AgyRun({request:agyRequest(requestExtra),workspace:root,executable:{file:'C:\\agy\\agy.exe',prefixArgs:[],version:'1.5.26',kind:'native'},
    geminiDir:geminiOf(),systemPrompt:'SYSTEM RULE',toolScope:['t2','t1'],createClient:()=>client,onEnd:()=>ended.push('end'),...extra});
  return {run,ended};
}
async function collect(events:AsyncIterable<AgentEvent>) {const all:AgentEvent[]=[];for await(const event of events) all.push(event);return all;}

describe('AGY real path check and prompt guard',()=>{
  const decideReal=async(req:AcpPermissionRequest,scope=scopeOf(),tools:Partial<AgentToolPolicy>={})=>
    agyPermissionOption(req,await agyResolvedPermissionVerdict(req,{...baseTools,...tools},'linejs-aaaaaaaa',scope));
  it('resolves a path that does not exist from its nearest existing parent',async()=>{
    await mkdir(join(root,'sub'),{recursive:true});
    const real=await agyRealPath(join(root,'sub','new','file.txt'));
    expect(real.toLowerCase().endsWith(join('sub','new','file.txt').toLowerCase())).toBe(true);
  });
  it('refuses a junction inside the workspace that points outside it',async()=>{
    const workspace=join(root,'workspace');
    const outside=join(root,'outside');
    await mkdir(workspace,{recursive:true});
    await mkdir(outside,{recursive:true});
    await writeFile(join(outside,'secret.txt'),'x');
    await symlink(outside,join(workspace,'link'),'junction');
    const scope={workspace,deniedDirs:[join(root,'agy')]};
    // The text of the path is inside the workspace, so only the real path check refuses it.
    expect(agyPermissionOption(fileTool('read',join(workspace,'link','secret.txt')),agyPermissionVerdict(fileTool('read',join(workspace,'link','secret.txt')),baseTools,'linejs-aaaaaaaa',scope))).toBe('allow');
    expect(await decideReal(fileTool('read',join(workspace,'link','secret.txt')),scope)).toBe('deny');
    expect(await decideReal(fileTool('edit',join(workspace,'link','new.txt')),scope)).toBe('deny');
    await mkdir(join(workspace,'real'),{recursive:true});
    expect(await decideReal(fileTool('read',join(workspace,'real','a.txt')),scope)).toBe('allow');
    expect(await decideReal(fileTool('edit',join(workspace,'real','new','a.txt')),scope)).toBe('allow');
  });
  it('refuses a junction that points into a denied folder',async()=>{
    const workspace=join(root,'workspace');
    const secrets=join(root,'secrets');
    await mkdir(workspace,{recursive:true});
    await mkdir(secrets,{recursive:true});
    await symlink(secrets,join(workspace,'s'),'junction');
    const scope={workspace,deniedDirs:[secrets]};
    expect(await decideReal(fileTool('read',join(workspace,'s','key.bin')),scope,{projectDirs:[{path:secrets,writable:true}]})).toBe('deny');
  });
  it('keeps a refusal of the text rule and does not touch MCP or shell decisions',async()=>{
    expect(await decideReal(fileTool('read',join(root,'..','other','a.txt')))).toBe('deny');
    const call=permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:'linejs-aaaaaaaa'}});
    expect(await decideReal(call)).toBe('allow');
    expect(await decideReal(permission('execute'),scopeOf(),{level:'full'})).toBe('allow');
  });
  it('adds a first line to a prompt that starts with a slash',()=>{
    expect(agyPromptText('/goal x')).toBe('使用者訊息：\n/goal x');
    expect(agyPromptText('  \n/plan')).toBe('使用者訊息：\n  \n/plan');
    expect(agyPromptText('hello /x')).toBe('hello /x');
  });
  it('sends the guarded prompt to AGY',async()=>{
    const client=new FakeClient();
    const {run}=makeRun(client,{},{prompt:'/schedule now'});
    await collect(run.events());
    expect(client.prompt$?.text).toBe('使用者訊息：\n/schedule now');
  });
  it('reads the first JSON value of the usage output and returns undefined without one',()=>{
    expect(parseAgyUsageOutput('{"a":1}')).toEqual({a:1});
    expect(parseAgyUsageOutput('Usage:\n{"a":[1,2]}\nDone')).toEqual({a:[1,2]});
    // Linear parse: the first line that starts with a brace; text after it on other lines does not matter.
    expect(parseAgyUsageOutput('x } y\n{"b":2}\n{"c":3}')).toEqual({b:2});
    expect(parseAgyUsageOutput('[{"x":1}]')).toEqual([{x:1}]);
    expect(parseAgyUsageOutput('no json here')).toBeUndefined();
    expect(parseAgyUsageOutput('')).toBeUndefined();
  });
});

describe('AgyRun',()=>{
  it('runs one ACP run: args, session/new with the MCP header and system prompt, joined chunks, token revoke',async()=>{
    const client=new FakeClient();
    const {run,ended}=makeRun(client);
    const events=await collect(run.events());
    expect(client.start$?.command).toBe('C:\\agy\\agy.exe');
    expect(client.start$?.args).toEqual(agyArguments(geminiOf()));
    // The cwd is an empty run folder under `<userData>/agy-cwd`, never the chat work folder.
    const cwd=client.start$?.cwd as string;
    expect(cwd).not.toBe(root);
    expect(dirname(cwd)).toBe(agyCwdRoot(geminiOf()));
    expect(client.session$?.cwd).toBe(cwd);
    // The token is only in the session MCP header: never in the arguments or the environment of the child.
    expect(JSON.stringify(client.start$)).not.toContain(TOKEN);
    expect(client.session$?.resumeSessionId).toBeUndefined();
    expect(client.session$?.mcpServers).toEqual([{type:'http',name:agyMcpServerName(['t1','t2']),url:'http://127.0.0.1:4455/mcp',headers:[{name:'Authorization',value:`Bearer ${TOKEN}`}]}]);
    expect(client.session$?.meta).toEqual({antigravity:{systemPrompt:{append:agySystemPrompt('SYSTEM RULE',root)}}});
    expect(agySystemPrompt('SYSTEM RULE',root)).toContain(`Your chat work folder is "${root}".`);
    expect(client.prompt$?.text).toBe('Hello');
    expect(events[0]).toEqual({type:'started',externalSessionId:'agy-session-1',workspacePath:root});
    expect(events.filter(event=>event.type==='text_delta').map(event=>(event as {text:string}).text).join('')).toBe('Hello world');
    expect(events.at(-1)).toEqual({type:'completed',finalText:'Hello world'});
    expect(ended).toEqual(['end']);
    expect(client.closed).toBeGreaterThan(0);
  });
  it('runs in an empty run folder that exists during the run and is removed after it (also after a failure and a judge run)',async()=>{
    let during:string[]|undefined;
    const client=new FakeClient({prompt:async(options)=>{
      during=await readdir(client.start$?.cwd as string);
      options.onText?.('x');
      return {stopReason:'end_turn',text:'x'};
    }});
    await collect(makeRun(client).run.events());
    expect(during).toEqual([]);
    expect(await readdir(agyCwdRoot(geminiOf()))).toEqual([]);
    const judgeClient=new FakeClient();
    await collect(makeRun(judgeClient,{judge:true,systemPrompt:'JUDGE'}).run.events());
    expect(judgeClient.start$?.cwd).not.toBe(root);
    expect(judgeClient.session$?.cwd).toBe(judgeClient.start$?.cwd);
    // A judge run has no tools: its system prompt is not changed.
    expect(judgeClient.session$?.meta).toEqual({antigravity:{systemPrompt:{append:'JUDGE'}}});
    expect(await readdir(agyCwdRoot(geminiOf()))).toEqual([]);
    const failing=new FakeClient({prompt:async()=>{throw new AcpError('ACP_PROCESS_EXITED','gone');}});
    await collect(makeRun(failing).run.events());
    expect(await readdir(agyCwdRoot(geminiOf()))).toEqual([]);
  });
  it('does not start the process when the run is cancelled while the run folder is made, and removes the folder',async()=>{
    const client=new FakeClient();
    let run:AgyRun|undefined;
    const made=makeRun(client,{createClient:()=>{
      // The factory runs just before the folder is made: the cancel arrives while `prepareAgyCwd` is awaited.
      setImmediate(()=>void run?.cancel());
      return client;
    }});
    run=made.run;
    const events=await collect(run.events());
    expect(events.at(-1)).toEqual({type:'cancelled'});
    expect(client.start$).toBeUndefined();
    expect(made.ended).toEqual(['end']);
    expect(await readdir(agyCwdRoot(geminiOf()))).toEqual([]);
  });
  it('uses a new run folder for a resumed session and for each run',async()=>{
    const first=new FakeClient({loaded:true});
    const second=new FakeClient({loaded:true});
    await collect(makeRun(first,{},{resumeSessionId:'old-session'}).run.events());
    await collect(makeRun(second,{},{resumeSessionId:'old-session'}).run.events());
    expect(first.session$?.cwd).not.toBe(second.session$?.cwd);
    expect(first.session$?.cwd).not.toBe(root);
  });
  it('removes only the run folders that are older than the start of the app',async()=>{
    const cwdRoot=agyCwdRoot(geminiOf());
    await mkdir(join(cwdRoot,'old'),{recursive:true});
    await writeFile(join(cwdRoot,'old','a.txt'),'x');
    await utimes(join(cwdRoot,'old'),new Date(1000),new Date(1000));
    await mkdir(join(cwdRoot,'new'),{recursive:true});
    expect(await cleanupAgyCwds(cwdRoot,{before:Date.now()-60_000})).toBe(1);
    expect(await readdir(cwdRoot)).toEqual(['new']);
    expect(await cleanupAgyCwds(join(root,'missing'))).toBe(0);
  });
  it('resumes a stored session and reports RESUME_NOT_FOUND when the session does not load',async()=>{
    const ok=new FakeClient({loaded:true});
    await collect(makeRun(ok,{},{resumeSessionId:'old-session'}).run.events());
    expect(ok.session$?.resumeSessionId).toBe('old-session');
    const missing=new FakeClient({loaded:false});
    const {run,ended}=makeRun(missing,{},{resumeSessionId:'old-session'});
    const events=await collect(run.events());
    expect(events).toEqual([{type:'failed',code:'RESUME_NOT_FOUND',message:'The saved AGY session was not found.',retryable:true,detail:'resume_not_found'}]);
    expect(missing.prompt$).toBeUndefined();
    expect(ended).toEqual(['end']);
  });
  it('sends image files as base64 blocks and refuses an unsupported image',async()=>{
    const png=join(root,'a.png');
    await writeFile(png,Buffer.from([1,2,3]));
    const client=new FakeClient();
    await collect(makeRun(client,{},{imagePaths:[png]}).run.events());
    expect(client.prompt$?.images).toEqual([{data:Buffer.from([1,2,3]).toString('base64'),mimeType:'image/png'}]);
    const bad=join(root,'a.bmp');
    await writeFile(bad,'x');
    const refused=new FakeClient();
    const {run,ended}=makeRun(refused,{},{imagePaths:[bad]});
    const events=await collect(run.events());
    expect(events.at(-1)).toMatchObject({type:'failed',code:'ATTACHMENT_MISSING'});
    expect(refused.start$).toBeUndefined();
    expect(ended).toEqual(['end']);
  });
  it('answers permission requests from the tool policy of the job',async()=>{
    const answers:string[]=[];
    const client=new FakeClient({prompt:async(options)=>{
      const mcp=agyMcpServerName(['t1','t2']);
      answers.push(await options.onPermission!(permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:mcp,ToolName:'todo_list'}})) as string);
      answers.push(await options.onPermission!(permission('execute')) as string);
      answers.push(await options.onPermission!(fileTool('read',join(root,'a.txt'))) as string);
      answers.push(await options.onPermission!(fileTool('read',join(geminiOf(),'antigravity-cli','settings.json'))) as string);
      answers.push(await options.onPermission!(permission('read')) as string);
      options.onText?.('done');
      return {stopReason:'end_turn',text:'done'};
    }});
    await collect(makeRun(client).run.events());
    expect(answers).toEqual(['allow','deny','allow','deny','deny']);
  });
  it('F7: a failure of the client factory still ends with one failed event and revokes the token',async()=>{
    const ended:string[]=[];
    const run=new AgyRun({request:agyRequest(),workspace:root,executable:{file:'C:\\agy\\agy.exe',prefixArgs:[],version:'1.5.26',kind:'native'},
      geminiDir:geminiOf(),systemPrompt:'S',toolScope:[],createClient:()=>{throw new Error('factory failed');},onEnd:()=>ended.push('end')});
    const events=await collect(run.events());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({type:'failed',code:'BRIDGE_ERROR'});
    expect(ended).toEqual(['end']);
  });
  it('F10: a start timeout has its own detail and message',async()=>{
    const client=new FakeClient();
    client.initialize=()=>new Promise<AcpAgentInfo>(()=>undefined);
    const {run,ended}=makeRun(client,{startTimeoutMs:20});
    const events=await collect(run.events());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({type:'failed',code:'TIMEOUT',detail:'agy_start_timeout',message:expect.stringContaining('did not start')});
    expect(ended).toEqual(['end']);
  });
  it('turns tool_call updates into tool events',async()=>{
    const client=new FakeClient({prompt:async(options)=>{
      options.onUpdate?.({sessionUpdate:'tool_call',toolCallId:'t1',name:'call_mcp_tool',title:'MCP Tool todo_list',rawInput:{ServerName:'s',ToolName:'todo_list'}});
      options.onUpdate?.({sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed',title:'MCP Tool todo_list'});
      return {stopReason:'end_turn',text:''};
    }});
    const events=await collect(makeRun(client).run.events());
    expect(events).toContainEqual({type:'tool_started',toolName:'todo_list',toolUseId:'t1'});
    expect(events).toContainEqual({type:'tool_completed',toolUseId:'t1',summary:'MCP Tool todo_list'});
  });
  it('cancels a running turn with session/cancel, reports cancelled and revokes the token once',async()=>{
    let release!:()=>void;
    const started=new Promise<void>(resolve=>{release=resolve;});
    const client=new FakeClient({prompt:(_options,self)=>new Promise<AcpPromptResult>((_resolve,reject)=>{self.rejectPrompt=reject;release();})});
    const {run,ended}=makeRun(client);
    const collected=collect(run.events());
    await started;
    await run.cancel();
    const events=await collected;
    expect(events.at(-1)).toEqual({type:'cancelled'});
    expect(ended).toEqual(['end']);
  });
  it('keeps the text on a timeout, and fails with TIMEOUT when there is no text',async()=>{
    const withText=new FakeClient({prompt:async(options)=>{options.onText?.('partial');throw new AcpError('ACP_TURN_TIMEOUT','The turn timed out');}});
    const partial=await collect(makeRun(withText,{timeoutMs:10}).run.events());
    expect(partial.at(-1)).toMatchObject({type:'completed',partial:true});
    expect((partial.at(-1) as {finalText:string}).finalText).toContain('partial');
    const empty=new FakeClient({prompt:async()=>{throw new AcpError('ACP_TURN_TIMEOUT','The turn timed out');}});
    const failed=await collect(makeRun(empty,{timeoutMs:10}).run.events());
    expect(failed.at(-1)).toMatchObject({type:'failed',code:'TIMEOUT',detail:'acp_turn_timeout'});
  });
  it('fails a turn that the agent stops for another reason than end_turn',async()=>{
    const client=new FakeClient({prompt:async()=>({stopReason:'refusal',text:''})});
    const events=await collect(makeRun(client).run.events());
    expect(events.at(-1)).toMatchObject({type:'failed',code:'PROVIDER_FAILED',detail:'stop_refusal'});
  });
  it('maps a start failure and revokes the token',async()=>{
    const client=new FakeClient({startError:new AcpError('ACP_SPAWN_FAILED','spawn agy ENOENT')});
    const {run,ended}=makeRun(client);
    const events=await collect(run.events());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({type:'failed',code:'BRIDGE_ERROR',detail:'acp_spawn_failed'});
    expect(ended).toEqual(['end']);
  });
});

describe('AGY failure mapping',()=>{
  it('keeps the raw ACP code in the detail and in the message',()=>{
    const auth=agyFailureEvent(new AcpError('ACP_AUTH_REQUIRED','auth_required'),'');
    expect(auth).toMatchObject({code:'AUTH_REQUIRED',retryable:false,detail:'acp_auth_required'});
    expect(auth.message).toContain('[ACP_AUTH_REQUIRED]');
  });
  it('maps quota, short rate limits, 403, process exit and unknown protocol errors',()=>{
    const quota=agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','session/prompt: RESOURCE_EXHAUSTED: You have exceeded your current quota',-32603),'');
    expect(quota).toMatchObject({code:'PROVIDER_LIMIT',retryable:true,detail:'acp_protocol_error'});
    expect(quota.message).toContain('[ACP_PROTOCOL_ERROR:-32603]');
    expect(agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','session/prompt: HTTP 429 too many requests',-32603),'')).toMatchObject({code:'PROVIDER_RATE_LIMITED',retryable:true});
    expect(agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','session/prompt: 403 PERMISSION_DENIED',-32603),'')).toMatchObject({code:'PROVIDER_FAILED',retryable:false});
    expect(agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','denied',403),'')).toMatchObject({code:'PROVIDER_FAILED',message:expect.stringContaining('403')});
    expect(agyFailureEvent(new AcpError('ACP_PROCESS_EXITED','The agent process exited (code 1)'),'boom')).toMatchObject({code:'CLI_EXIT',detail:'acp_process_exited'});
    expect(agyFailureEvent(new AcpError('ACP_PROCESS_EXITED','The agent process exited (code 1)'),'not logged in')).toMatchObject({code:'AUTH_REQUIRED'});
    expect(agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','something odd',-32603),'')).toMatchObject({code:'PROVIDER_FAILED'});
  });
  it('F9: tests the 403 pattern on the ACP message and rpc code only, never on stderr',()=>{
    const fromStderr=agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','something odd',-32603),'GET /x 403 Forbidden permission_denied');
    expect(fromStderr.message).not.toContain('refused the account');
    expect(fromStderr).toMatchObject({code:'PROVIDER_FAILED'});
    expect(agyFailureEvent(new AcpError('ACP_PROTOCOL_ERROR','session/prompt: 403 PERMISSION_DENIED',-32603),'')).toMatchObject({message:expect.stringContaining('refused the account')});
  });
});

describe('AGY executable resolution',()=>{
  const stubRunner=(stdout:string,code=0):ProcessRunner=>({start:()=>({
    stdout:(async function*(){yield Buffer.from(stdout);})(),stderr:(async function*(){})(),exited:Promise.resolve({code,signal:null}),cancel:async()=>undefined,
  })});
  it('finds agy.exe in %LOCALAPPDATA%\\agy\\bin and returns null when it is missing',async()=>{
    const environment={LOCALAPPDATA:root,PATH:''} as NodeJS.ProcessEnv;
    const missing=new WindowsExecutableResolver({runner:stubRunner('agy 1.5.26'),environment});
    expect(await missing.resolve('agy')).toBeNull();
    await mkdir(join(root,'agy','bin'),{recursive:true});
    await writeFile(join(root,'agy','bin','agy.exe'),Buffer.from('MZ-fake'));
    const found=await new WindowsExecutableResolver({runner:stubRunner('agy 1.5.26'),environment}).resolve('agy');
    expect(found).toMatchObject({prefixArgs:[],version:'1.5.26',kind:'native'});
    expect(found?.file.toLowerCase()).toBe(join(root,'agy','bin','agy.exe').toLowerCase());
  });
  it('treats a failing --version as not installed',async()=>{
    await mkdir(join(root,'agy','bin'),{recursive:true});
    await writeFile(join(root,'agy','bin','agy.exe'),Buffer.from('MZ-fake'));
    expect(await new WindowsExecutableResolver({runner:stubRunner('',1),environment:{LOCALAPPDATA:root,PATH:''} as NodeJS.ProcessEnv}).resolve('agy')).toBeNull();
  });
});

describe('AGY home folder',()=>{
  it('writes settings.json and overwrites it on each call',async()=>{
    const home=join(root,'agy');
    const file=join(home,'antigravity-cli','settings.json');
    await writeAgySettings(home);
    await writeFile(file,'{"toolPermission":"auto"}');
    await writeAgySettings(home);
    expect(JSON.parse(await readFile(file,'utf8'))).toEqual({toolPermission:'strict',agentMode:'',permissions:{allow:[],ask:[],deny:[]}});
    // The old path is not used.
    expect(await stat(join(home,'settings.json')).then(()=>true,()=>false)).toBe(false);
  });
  it('F8: concurrent writes leave one valid file and no temporary file',async()=>{
    const home=join(root,'agy');
    const directory=join(home,'antigravity-cli');
    await Promise.all(Array.from({length:20},()=>writeAgySettings(home)));
    expect(JSON.parse(await readFile(join(directory,'settings.json'),'utf8'))).toEqual({toolPermission:'strict',agentMode:'',permissions:{allow:[],ask:[],deny:[]}});
    expect(await readdir(directory)).toEqual(['settings.json']);
  });
  it('removes conversation data older than 7 days and keeps the rest',async()=>{
    const home=join(root,'agy');
    const now=Date.parse('2026-12-10T00:00:00Z');
    const old=new Date(now-8*24*3600*1000);
    const fresh=new Date(now-1*24*3600*1000);
    const oldId='11111111-1111-1111-1111-111111111111';
    const freshId='22222222-2222-2222-2222-222222222222';
    const conversations=join(home,'antigravity-cli','conversations');
    const brain=join(home,'antigravity-cli','brain');
    await mkdir(join(brain,oldId),{recursive:true});
    await mkdir(join(brain,freshId),{recursive:true});
    await mkdir(conversations,{recursive:true});
    for(const file of [join(conversations,`${oldId}.db`),join(brain,oldId,'a.txt'),join(conversations,`${freshId}.db`),join(brain,freshId,'a.txt'),join(home,'settings.json'),join(home,'antigravity-cli','installation_id')]) await writeFile(file,'x');
    for(const path of [join(conversations,`${oldId}.db`),join(brain,oldId,'a.txt'),join(brain,oldId),join(home,'settings.json'),join(home,'antigravity-cli','installation_id')]) await utimes(path,old,old);
    for(const path of [join(conversations,`${freshId}.db`),join(brain,freshId,'a.txt'),join(brain,freshId)]) await utimes(path,fresh,fresh);
    expect(await cleanupAgyConversations(home,{now})).toBe(2);
    const exists=(path:string)=>stat(path).then(()=>true,()=>false);
    expect(await exists(join(conversations,`${oldId}.db`))).toBe(false);
    expect(await exists(join(brain,oldId))).toBe(false);
    expect(await exists(join(conversations,`${freshId}.db`))).toBe(true);
    expect(await exists(join(brain,freshId,'a.txt'))).toBe(true);
    expect(await exists(join(home,'settings.json'))).toBe(true);
    expect(await exists(join(home,'antigravity-cli','installation_id'))).toBe(true);
  });
});

describe('AgentCliBridge AGY quota query',()=>{
  const resolver={resolve:async()=>({file:'C:\\agy\\agy.exe',prefixArgs:[],version:'1.5.26',kind:'native' as const})};
  /** A fake runner. No process starts. */
  const fakeRunner=(stdout:string,code=0,seen:string[][]=[]):ProcessRunner=>({start:spec=>{
    seen.push(spec.args);
    const bytes=(async function*(){if(stdout!=='') yield new TextEncoder().encode(stdout);})();
    const none=(async function*(){})();
    return {stdout:bytes,stderr:none,exited:Promise.resolve({code,signal:null}),cancel:async()=>undefined};
  }});
  it('runs `agy usage --json` and returns the parsed JSON',async()=>{
    const seen:string[][]=[];
    const bridge=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver,runner:fakeRunner('{"models":[{"name":"m","usedPercent":10}]}',0,seen)});
    expect(await bridge.queryQuota('agy')).toEqual({models:[{name:'m',usedPercent:10}]});
    expect(seen).toEqual([['usage','--json']]);
    await bridge.shutdown();
  });
  it('fails with a fixed message for a non-zero exit and for output without JSON',async()=>{
    const failing=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver,runner:fakeRunner('{}',1)});
    await expect(failing.queryQuota('agy')).rejects.toThrow('AGY usage query failed');
    await failing.shutdown();
    const noJson=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver,runner:fakeRunner('plain text')});
    await expect(noJson.queryQuota('agy')).rejects.toThrow('AGY usage response has no JSON');
    await noJson.shutdown();
  });
});

describe('AgentCliBridge refusals for AGY',()=>{
  const resolver={resolve:async()=>({file:'C:\\agy\\agy.exe',prefixArgs:[],version:'1.5.26',kind:'native' as const})};
  it('fails with AGY_NOT_CONFIGURED without a data folder',async()=>{
    const bridge=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver});
    const events=await collect(bridge.run(agyRequest()));
    expect(events).toEqual([{type:'failed',code:'AGY_NOT_CONFIGURED',message:'The AGY data folder is not set.',retryable:false}]);
    await bridge.shutdown();
  });
  it('B1: the bridge has no token release: two runs of one job both reach the run step, so the job token stays valid until the job ends',async()=>{
    // The owner of the job (AgentService) releases the job MCP token once, when the job ends. A run of the bridge never revokes it.
    const bridge=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver});
    expect('setMcpTokenRelease' in bridge).toBe(false);
    const first=await collect(bridge.run(agyRequest()));
    const second=await collect(bridge.run(agyRequest()));
    expect(first[0]).toMatchObject({type:'failed',code:'AGY_NOT_CONFIGURED'});
    expect(second[0]).toMatchObject({type:'failed',code:'AGY_NOT_CONFIGURED'});
    await bridge.shutdown();
  });
  it('F6: refuses an outside workspace and a managed account for an AGY request',async()=>{
    const bridge=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver});
    const outside=await collect(bridge.run(agyRequest({workspacePath:join(root,'..')})));
    expect(outside[0]).toMatchObject({type:'failed',code:'INVALID_WORKSPACE'});
    const managed=await collect(bridge.run(agyRequest({jobId:'job-2',account:{id:'m1',kind:'managed'}})));
    expect(managed[0]).toMatchObject({type:'failed',code:'AGY_ACCOUNT_UNSUPPORTED'});
    await bridge.shutdown();
  });
  it('refuses a managed account and the login instead of using another provider; an AGY judge call needs the data folder',async()=>{
    const bridge=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver});
    const events=await collect(bridge.run(agyRequest({account:{id:'m1',kind:'managed'}})));
    expect(events[0]).toMatchObject({type:'failed',code:'AGY_ACCOUNT_UNSUPPORTED'});
    await expect(bridge.judge({provider:'agy',prompt:'p',systemPrompt:'s',workspacePath:root})).rejects.toThrow('Judge failed: AGY_NOT_CONFIGURED');
    await expect(bridge.judge({provider:'agy',prompt:'p',systemPrompt:'s',workspacePath:root,account:{id:'m1',kind:'managed'}})).rejects.toThrow('Judge failed: AGY_ACCOUNT_UNSUPPORTED');
    expect(await bridge.openLogin('agy')).toMatchObject({ok:false});
    await bridge.shutdown();
  });
});
