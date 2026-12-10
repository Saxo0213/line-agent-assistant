import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {readdir,readFile} from 'node:fs/promises';
import {basename,dirname,join} from 'node:path';
import type {AgentEvent,AgentRunRequest} from '@line-agent/contracts';
import {AcpError} from './acp/index.js';
import type {AcpAgentInfo,AcpOpenSessionOptions,AcpPermissionRequest,AcpPromptOptions,AcpPromptResult,AcpStartOptions} from './acp/index.js';
import {agyArguments,agyCwdRoot,agyMcpServerName,agyPermissionOption,type AgyAcpClient} from './agy.js';
import {agySteerPrompt} from './agy-resident.js';
import {AgentCliBridge,type ResidentTurnOptions} from './index.js';
import {LINEJS_MCP_TOOLS} from './mcp.js';
import {cleanup,request,temporaryDirectory} from './test-support.js';

const TOKEN=`li_job_${'A'.repeat(43)}`;
const ENDPOINT='http://127.0.0.1:4455/mcp';
const OPTIONS=[{optionId:'allow',name:'Allow',kind:'allow_once' as const},{optionId:'always',name:'Always',kind:'allow_always' as const},
  {optionId:'deny',name:'Deny',kind:'reject_once' as const},{optionId:'never',name:'Never',kind:'reject_always' as const}];
const permission=(kind:string,extra:Partial<AcpPermissionRequest>={}):AcpPermissionRequest=>({toolCallId:'c1',title:'Tool',kind,options:OPTIONS,...extra});

type PromptScript=(options:AcpPromptOptions,client:FakeClient)=>Promise<AcpPromptResult>;
/** A fake ACP client. It never starts a process. `prompts` has one script for each `session/prompt`. */
class FakeClient implements AgyAcpClient {
  hasExited=false;
  starts=0;
  start$?:AcpStartOptions;
  sessions:AcpOpenSessionOptions[]=[];
  prompts:AcpPromptOptions[]=[];
  closed=0;
  cancels=0;
  private onExit?:(error:AcpError)=>void;
  private rejectPrompt:((error:Error)=>void)|undefined;
  constructor(private readonly script:{loaded?:boolean;prompts?:PromptScript[]}={}) {}
  async start(options:AcpStartOptions) {this.starts+=1;this.start$=options;this.onExit=options.onExit;}
  async initialize():Promise<AcpAgentInfo> {return {loadSession:true,imageSupported:true,authMethods:[]};}
  async openSession(options:AcpOpenSessionOptions) {
    this.sessions.push(options);
    return {sessionId:'agy-session-1',loaded:this.script.loaded ?? options.resumeSessionId!==undefined};
  }
  async prompt(options:AcpPromptOptions) {
    this.prompts.push(options);
    const script=this.script.prompts?.[this.prompts.length-1];
    if(script) return script(options,this);
    options.onText?.(`answer ${this.prompts.length}`);
    return {stopReason:'end_turn',text:`answer ${this.prompts.length}`};
  }
  /** A prompt that waits until `cancel()` is called, then fails like the real client. */
  waitForCancel():Promise<AcpPromptResult> {
    return new Promise<AcpPromptResult>((_resolve,reject)=>{this.rejectPrompt=reject;});
  }
  cancel() {this.cancels+=1;this.rejectPrompt?.(new AcpError('ACP_CANCELLED','The turn was cancelled'));this.rejectPrompt=undefined;}
  async close() {
    this.closed+=1;
    if(this.hasExited) return;
    this.hasExited=true;
    this.rejectPrompt?.(new AcpError('ACP_PROCESS_EXITED','The ACP client was closed'));
    this.onExit?.(new AcpError('ACP_PROCESS_EXITED','The agent process exited'));
  }
  getStderr() {return '';}
}

let root:string;
beforeEach(async()=>{root=await temporaryDirectory();});
afterEach(async()=>{await cleanup(root);});
const geminiOf=()=>join(root,'agy');
const resolver={resolve:async()=>({file:'C:\\agy\\agy.exe',prefixArgs:[],version:'1.5.26',kind:'native' as const})};
const bridgeWith=(clients:FakeClient[])=>{
  let next=0;
  return new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver,agyHomeDirectory:geminiOf(),agyProtectedDirectories:[join(root,'secrets')],
    validateResumeSession:async()=>({status:'valid'}),agyClientFactory:()=>clients[next++] ?? clients[clients.length-1]!});
};
async function collect(events:AsyncIterable<AgentEvent>) {const all:AgentEvent[]=[];for await(const event of events) all.push(event);return all;}

describe('AGY judge call',()=>{
  const judgeInput=()=>({provider:'agy' as const,prompt:'Judge this',systemPrompt:'JUDGE RULES',workspacePath:root,timeoutMs:5000});
  it('runs one ACP run without MCP, with the system prompt in the session meta, and returns the text and the session id',async()=>{
    const client=new FakeClient();
    const bridge=bridgeWith([client]);
    const result=await bridge.judge(judgeInput());
    expect(result).toEqual({text:'answer 1',sessionId:'agy-session-1'});
    expect(client.start$?.args).toEqual(agyArguments(geminiOf()));
    expect(client.sessions).toHaveLength(1);
    expect(client.sessions[0]?.mcpServers).toEqual([]);
    expect(client.sessions[0]?.resumeSessionId).toBeUndefined();
    expect(client.sessions[0]?.meta).toEqual({antigravity:{systemPrompt:{append:'JUDGE RULES'}}});
    expect(client.prompts[0]?.text).toBe('Judge this');
    expect(client.closed).toBeGreaterThan(0);
    // The strict settings file is written before the run, as for an AGY job.
    expect(JSON.parse(await readFile(join(geminiOf(),'antigravity-cli','settings.json'),'utf8')).toolPermission).toBe('strict');
    await bridge.shutdown();
  });
  it('answers every permission request with reject_once, also think and the MCP call',async()=>{
    const answers:string[]=[];
    const client=new FakeClient({prompts:[async(options)=>{
      for(const item of [permission('think'),permission('read',{rawInput:{AbsolutePath:join(root,'a.txt')}}),permission('execute'),permission('fetch'),
        permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:agyMcpServerName(LINEJS_MCP_TOOLS)}})]) {
        answers.push(agyPermissionOption(item,{allow:false,reason:'x'}));
        const answer=await options.onPermission!(item);
        expect(answer).toBe('deny');
      }
      options.onText?.('{"reply":false}');
      return {stopReason:'end_turn',text:''};
    }]});
    const bridge=bridgeWith([client]);
    expect((await bridge.judge(judgeInput())).text).toBe('{"reply":false}');
    expect(answers).toHaveLength(5);
    await bridge.shutdown();
  });
  it('resumes a stored judge session, and fails when the session does not load',async()=>{
    const ok=new FakeClient({loaded:true});
    const bridge=bridgeWith([ok]);
    await bridge.judge({...judgeInput(),resumeSessionId:'old-session'});
    expect(ok.sessions[0]?.resumeSessionId).toBe('old-session');
    await bridge.shutdown();
    const missing=new FakeClient({loaded:false});
    const other=bridgeWith([missing]);
    await expect(other.judge({...judgeInput(),resumeSessionId:'old-session'})).rejects.toThrow('Judge failed: RESUME_NOT_FOUND');
    expect(missing.prompts).toHaveLength(0);
    await other.shutdown();
  });
  it('rejects on a timeout (also with partial text), a start failure and an authentication failure, with the G1 failure code',async()=>{
    const slow=new FakeClient({prompts:[async(options)=>{options.onText?.('part');throw new AcpError('ACP_TURN_TIMEOUT','The turn timed out');}]});
    const timeoutBridge=bridgeWith([slow]);
    await expect(timeoutBridge.judge(judgeInput())).rejects.toThrow(/Judge failed: TIMEOUT/);
    await timeoutBridge.shutdown();
    const auth=new FakeClient({prompts:[async()=>{throw new AcpError('ACP_AUTH_REQUIRED','auth_required');}]});
    const authBridge=bridgeWith([auth]);
    const statuses:string[]=[];
    authBridge.onAuthStatus(status=>statuses.push(`${status.provider}:${status.status}`));
    await expect(authBridge.judge(judgeInput())).rejects.toThrow('Judge failed: AUTH_REQUIRED');
    expect(statuses).toContain('agy:logged_out');
    await authBridge.shutdown();
  });
  it('rejects when the whole call does not end in the time limit',async()=>{
    const hang=new FakeClient({prompts:[(_options,client)=>client.waitForCancel()]});
    const bridge=bridgeWith([hang]);
    await expect(bridge.judge({...judgeInput(),timeoutMs:150})).rejects.toThrow('Judge timed out');
    expect(hang.closed).toBeGreaterThan(0);
    await bridge.shutdown();
  });
});

describe('Resident AGY',()=>{
  const agyRequest=(jobId:string,extra:Partial<AgentRunRequest>={}):AgentRunRequest=>request('agy',root,{jobId,...extra});
  const binds:boolean[]=[];
  const turnOf=(key='["agy",["ui"],1,"agy"]',extra:Partial<ResidentTurnOptions>={}):ResidentTurnOptions=>({key,mcpEndpoint:ENDPOINT,
    bindMcp:(fresh)=>{binds.push(fresh);return fresh?{token:TOKEN}:'rebound';},timeoutMs:60_000,stallMs:0,systemPrompt:'RESIDENT RULES',...extra});
  beforeEach(()=>{binds.length=0;});

  it('keeps one process and one ACP session for all turns of a key, with the token in the session header only once',async()=>{
    const client=new FakeClient();
    const bridge=bridgeWith([client]);
    const closed:string[]=[];
    bridge.onResidentClosed(event=>closed.push(`${event.reason}`));
    const first=await collect(bridge.runResident(agyRequest('job-1',{prompt:'one'}),turnOf()));
    expect(first[0]).toEqual({type:'started',externalSessionId:'agy-session-1',workspacePath:root});
    expect(first.at(-1)).toEqual({type:'completed',finalText:'answer 1'});
    expect(bridge.hasResident(turnOf().key)).toBe(true);
    const second=await collect(bridge.runResident(agyRequest('job-2',{prompt:'two'}),turnOf()));
    expect(second[0]).toEqual({type:'started',externalSessionId:'agy-session-1',workspacePath:root});
    expect(second.at(-1)).toEqual({type:'completed',finalText:'answer 2'});
    expect(client.starts).toBe(1);
    expect(client.sessions).toHaveLength(1);
    expect(client.prompts.map(prompt=>prompt.text)).toEqual(['one','two']);
    expect(client.sessions[0]?.mcpServers).toEqual([{type:'http',name:agyMcpServerName(LINEJS_MCP_TOOLS),url:ENDPOINT,headers:[{name:'Authorization',value:`Bearer ${TOKEN}`}]}]);
    expect(client.sessions[0]?.meta).toMatchObject({antigravity:{systemPrompt:{append:expect.stringContaining('RESIDENT RULES')}}});
    expect(JSON.stringify(client.start$)).not.toContain(TOKEN);
    // A new process gets a token, a live process is rebound. The token ends only when the process closes.
    expect(binds).toEqual([true,false]);
    expect(closed).toEqual([]);
    expect(bridge.residentInfos(()=>true)).toMatchObject([{turnsCompleted:2,capturedSessionId:'agy-session-1',currentJobId:undefined}]);
    await bridge.shutdown();
    expect(client.closed).toBeGreaterThan(0);
  });
  it('uses an empty run folder as the cwd for the whole session, names the work folder in the system prompt, and removes the folder when the process closes',async()=>{
    const cwdRoot=agyCwdRoot(geminiOf());
    let during:string[]|undefined;
    const client=new FakeClient({prompts:[async(options)=>{
      during=await readdir(client.start$?.cwd as string);
      options.onText?.('x');
      return {stopReason:'end_turn',text:'x'};
    }]});
    const bridge=bridgeWith([client]);
    await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    const cwd=client.start$?.cwd as string;
    expect(cwd).not.toBe(root);
    expect(dirname(cwd)).toBe(cwdRoot);
    expect(client.sessions[0]?.cwd).toBe(cwd);
    expect(during).toEqual([]);
    const append=(client.sessions[0]?.meta as {antigravity:{systemPrompt:{append:string}}}).antigravity.systemPrompt.append;
    expect(append).toContain(`Your chat work folder is "${root}".`);
    // The folder lives as long as the session: a second turn does not make a new one.
    await collect(bridge.runResident(agyRequest('job-2'),turnOf()));
    expect(client.starts).toBe(1);
    expect(await readdir(cwdRoot)).toEqual([basename(cwd)]);
    await bridge.shutdown();
    await vi.waitFor(async()=>expect(await readdir(cwdRoot)).toEqual([]));
    // A new process after an app restart gets a new folder, also for session/load.
    const loaded=new FakeClient({loaded:true});
    const other=bridgeWith([loaded]);
    await collect(other.runResident(agyRequest('job-3',{resumeSessionId:'old-session'}),turnOf()));
    expect(loaded.sessions[0]?.cwd).not.toBe(cwd);
    expect(loaded.sessions[0]?.cwd).toBe(loaded.start$?.cwd);
    await other.shutdown();
  });
  it('does not start the process when the job is cancelled while the run folder is made, and removes the folder',async()=>{
    const client=new FakeClient();
    let bridge:AgentCliBridge|undefined;
    let next=0;
    bridge=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver,agyHomeDirectory:geminiOf(),agyProtectedDirectories:[join(root,'secrets')],
      validateResumeSession:async()=>({status:'valid'}),agyClientFactory:()=>{
        // The factory runs just before the folder is made: the cancel arrives while `prepareAgyCwd` is awaited.
        next+=1;
        setImmediate(()=>void bridge?.cancel('job-1'));
        return client;
      }});
    const events=await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    expect(next).toBe(1);
    expect(events.at(-1)).toEqual({type:'cancelled'});
    expect(client.starts).toBe(0);
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await vi.waitFor(async()=>expect(await readdir(agyCwdRoot(geminiOf()))).toEqual([]));
    await bridge.shutdown();
  });
  it('loads the stored session with session/load on a new process, and fails with RESUME_NOT_FOUND when it does not load',async()=>{
    const ok=new FakeClient({loaded:true});
    const bridge=bridgeWith([ok]);
    const events=await collect(bridge.runResident(agyRequest('job-1',{resumeSessionId:'old-session'}),turnOf()));
    expect(ok.sessions[0]?.resumeSessionId).toBe('old-session');
    expect(events.at(-1)).toMatchObject({type:'completed'});
    await bridge.shutdown();
    const missing=new FakeClient({loaded:false});
    const other=bridgeWith([missing]);
    const closed:string[]=[];
    other.onResidentClosed(event=>closed.push(event.reason));
    const failedEvents=await collect(other.runResident(agyRequest('job-1',{resumeSessionId:'old-session'}),turnOf()));
    expect(failedEvents.at(-1)).toMatchObject({type:'failed',code:'RESUME_NOT_FOUND',retryable:true});
    expect(missing.prompts).toHaveLength(0);
    expect(other.hasResident(turnOf().key)).toBe(false);
    expect(closed).toEqual(['reset']);
    await other.shutdown();
  });
  it('replaces the process when the fixed arguments change and ignores the resume id of a live process',async()=>{
    const first=new FakeClient();
    const second=new FakeClient({loaded:true});
    const bridge=bridgeWith([first,second]);
    await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await collect(bridge.runResident(agyRequest('job-2',{resumeSessionId:'agy-session-1'}),turnOf()));
    expect(first.prompts).toHaveLength(2);
    expect(first.sessions).toHaveLength(1);
    await collect(bridge.runResident(agyRequest('job-3',{resumeSessionId:'agy-session-1'}),turnOf(undefined,{systemPrompt:'CHANGED'})));
    expect(first.closed).toBeGreaterThan(0);
    expect(second.sessions[0]?.resumeSessionId).toBe('agy-session-1');
    expect(binds).toEqual([true,false,true]);
    await bridge.shutdown();
  });
  it('decides permission requests from the tool policy of the turn and the MCP server of the process',async()=>{
    const answers:string[]=[];
    const client=new FakeClient({prompts:[async(options)=>{
      const server=agyMcpServerName(LINEJS_MCP_TOOLS);
      answers.push(await options.onPermission!(permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:server}})) as string);
      answers.push(await options.onPermission!(permission('execute',{name:'call_mcp_tool',rawInput:{ServerName:'linejs-00000000'}})) as string);
      answers.push(await options.onPermission!(permission('read',{rawInput:{AbsolutePath:join(root,'a.txt')}})) as string);
      answers.push(await options.onPermission!(permission('read',{rawInput:{AbsolutePath:join(geminiOf(),'antigravity-cli','settings.json')}})) as string);
      answers.push(await options.onPermission!(permission('execute')) as string);
      options.onText?.('ok');
      return {stopReason:'end_turn',text:'ok'};
    }]});
    const bridge=bridgeWith([client]);
    await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    expect(answers).toEqual(['allow','deny','allow','deny','deny']);
    await bridge.shutdown();
  });
  it('holds steer messages without a cancel, then sends them in order as one next prompt; the segment and the echoes follow the first prompt',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    let finish!:()=>void;
    const gate=new Promise<void>(resolve=>{finish=resolve;});
    const client=new FakeClient({prompts:[async(options)=>{options.onText?.('first answer');release();await gate;return {stopReason:'end_turn',text:'first answer'};}]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1',{prompt:'first message'}),turnOf()));
    await running;
    expect(bridge.steerResident(turnOf().key,'job-1','new A','uuid-1')).toBe('accepted');
    expect(bridge.steerResident(turnOf().key,'job-1','new B','uuid-2')).toBe('accepted');
    // The running prompt is not cancelled and no second prompt starts before it ends.
    expect(client.cancels).toBe(0);
    expect(client.prompts).toHaveLength(1);
    finish();
    const events=await collected;
    expect(client.cancels).toBe(0);
    expect(client.prompts).toHaveLength(2);
    expect(client.prompts[1]?.text).toBe(agySteerPrompt(['new A','new B']));
    const types=events.map(event=>event.type);
    expect(types.indexOf('segment_completed')).toBeLessThan(types.indexOf('steer_echo'));
    expect(events.filter(event=>event.type==='segment_completed')).toEqual([{type:'segment_completed',finalText:'first answer'}]);
    expect(events.filter(event=>event.type==='steer_echo')).toEqual([{type:'steer_echo',uuid:'uuid-1'},{type:'steer_echo',uuid:'uuid-2'}]);
    // The job ends after the last prompt; its final text is the answer of that prompt.
    expect(events.at(-1)).toEqual({type:'completed',finalText:'answer 2'});
    expect(events.filter(event=>event.type==='started')).toHaveLength(1);
    expect(client.starts).toBe(1);
    expect(bridge.hasResident(turnOf().key)).toBe(true);
    // No running turn: a steer is too late.
    expect(bridge.steerResident(turnOf().key,'job-1','late','uuid-3')).toBe('too_late');
    await bridge.shutdown();
  });
  it('returns held steer messages as unechoedSteers when the process dies before the next prompt',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    const client=new FakeClient({prompts:[async(_options,self)=>{release();return self.waitForCancel();}]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await running;
    expect(bridge.steerResident(turnOf().key,'job-1','held','uuid-1')).toBe('accepted');
    await client.close();
    const events=await collected;
    expect(events.at(-1)).toMatchObject({type:'failed',unechoedSteers:['uuid-1']});
    expect(events.some(event=>event.type==='steer_echo')).toBe(false);
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('interrupts a running turn: session/cancel, an interrupted event, and the process and session stay',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    const client=new FakeClient({prompts:[async(_options,self)=>{release();return self.waitForCancel();}]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await running;
    expect(bridge.interruptResident(turnOf().key,'other-job')).toBe(false);
    expect(bridge.interruptResident(turnOf().key,'job-1')).toBe(true);
    const events=await collected;
    expect(events.at(-1)).toEqual({type:'interrupted'});
    expect(bridge.hasResident(turnOf().key)).toBe(true);
    expect(client.closed).toBe(0);
    const next=await collect(bridge.runResident(agyRequest('job-2'),turnOf()));
    expect(next.at(-1)).toMatchObject({type:'completed'});
    expect(client.sessions).toHaveLength(1);
    await bridge.shutdown();
  });
  it('returns the held steer messages with the interrupted event: none is lost',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    const client=new FakeClient({prompts:[async(_options,self)=>{release();return self.waitForCancel();}]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await running;
    expect(bridge.steerResident(turnOf().key,'job-1','held A','uuid-1')).toBe('accepted');
    expect(bridge.steerResident(turnOf().key,'job-1','held B','uuid-2')).toBe('accepted');
    expect(bridge.interruptResident(turnOf().key,'job-1')).toBe(true);
    const events=await collected;
    expect(events.at(-1)).toEqual({type:'interrupted',unechoedSteers:['uuid-1','uuid-2']});
    expect(events.some(event=>event.type==='steer_echo')).toBe(false);
    expect(client.prompts).toHaveLength(1);
    await bridge.shutdown();
  });
  it('resets the entry and returns the held messages when the agent ends the turn with a cancel that the client did not ask for',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    const client=new FakeClient({prompts:[async()=>{release();await new Promise(resolve=>setTimeout(resolve,20));throw new AcpError('ACP_CANCELLED','The turn was cancelled');}]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await running;
    expect(bridge.steerResident(turnOf().key,'job-1','held','uuid-1')).toBe('accepted');
    const events=await collected;
    expect(events.at(-1)).toMatchObject({type:'failed',code:'CLI_EXIT',unechoedSteers:['uuid-1']});
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('does not keep the stall check off for a tool call of an earlier prompt that never completed',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    let finish!:()=>void;
    const gate=new Promise<void>(resolve=>{finish=resolve;});
    const client=new FakeClient({prompts:[async(options)=>{
      options.onUpdate?.({sessionUpdate:'tool_call',toolCallId:'t1',title:'x',rawInput:{ToolName:'x'}});
      options.onText?.('first');
      release();
      await gate;
      return {stopReason:'end_turn',text:'first'};
    },(_options,self)=>self.waitForCancel()]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1'),turnOf(undefined,{stallMs:80})));
    await running;
    bridge.steerResident(turnOf().key,'job-1','next','uuid-1');
    finish();
    const events=await collected;
    expect(events.at(-1)).toMatchObject({type:'failed',code:'TURN_STALLED'});
    await bridge.shutdown();
  });
  it('resets the entry on a failure and maps the error like an AGY job',async()=>{
    const client=new FakeClient({prompts:[async()=>{throw new AcpError('ACP_PROTOCOL_ERROR','session/prompt: resource_exhausted quota',429);}]});
    const bridge=bridgeWith([client]);
    const closed:string[]=[];
    bridge.onResidentClosed(event=>closed.push(event.reason));
    const events=await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    expect(events.at(-1)).toMatchObject({type:'failed',code:'PROVIDER_LIMIT'});
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    expect(closed).toEqual(['reset']);
    expect(client.closed).toBeGreaterThan(0);
    await bridge.shutdown();
  });
  it('ends a turn that exceeds the time limit with TIMEOUT and resets the entry',async()=>{
    const client=new FakeClient({prompts:[async()=>{throw new AcpError('ACP_TURN_TIMEOUT','The turn timed out');}]});
    const bridge=bridgeWith([client]);
    const events=await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    expect(events.at(-1)).toMatchObject({type:'failed',code:'TIMEOUT'});
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('ends a stalled turn with TURN_STALLED and returns the steers that had no echo',async()=>{
    const client=new FakeClient({prompts:[(_options,self)=>self.waitForCancel()]});
    const bridge=bridgeWith([client]);
    const events=await collect(bridge.runResident(agyRequest('job-1'),turnOf(undefined,{stallMs:60})));
    expect(events.at(-1)).toMatchObject({type:'failed',code:'TURN_STALLED'});
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('cancels a running turn with the job cancel: a cancelled event, the process is closed and the entry is gone',async()=>{
    let release!:()=>void;
    const running=new Promise<void>(resolve=>{release=resolve;});
    const client=new FakeClient({prompts:[async(_options,self)=>{release();return self.waitForCancel();}]});
    const bridge=bridgeWith([client]);
    const collected=collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await running;
    await bridge.cancel('job-1');
    const events=await collected;
    expect(events.at(-1)).toEqual({type:'cancelled'});
    expect(client.closed).toBeGreaterThan(0);
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('closes an idle resident at the idle reap and reports the session id for the distill and the auto-slim',async()=>{
    const client=new FakeClient();
    const bridge=bridgeWith([client]);
    const closed:string[]=[];
    const reaped:Array<{key:string;turnsCompleted:number;capturedSessionId:string|undefined}>=[];
    bridge.onResidentClosed(event=>closed.push(event.reason));
    bridge.onResidentReaped(event=>reaped.push({key:event.key,turnsCompleted:event.turnsCompleted,capturedSessionId:event.capturedSessionId}));
    await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    const host=(bridge as unknown as {host:{reapIdle():void;now:()=>number}}).host;
    const realNow=Date.now;
    try {
      // The host reads the clock at each check: move it past the idle time.
      Date.now=()=>realNow()+11*60_000;
      host.reapIdle();
    } finally {Date.now=realNow;}
    expect(closed).toEqual(['idle']);
    expect(reaped).toEqual([{key:turnOf().key,turnsCompleted:1,capturedSessionId:'agy-session-1'}]);
    expect(client.closed).toBeGreaterThan(0);
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('removes the entry when the AGY process exits between turns',async()=>{
    const client=new FakeClient();
    const bridge=bridgeWith([client]);
    const closed:string[]=[];
    bridge.onResidentClosed(event=>closed.push(event.reason));
    await collect(bridge.runResident(agyRequest('job-1'),turnOf()));
    await client.close();
    await new Promise(resolve=>setTimeout(resolve,20));
    expect(closed).toEqual(['ended']);
    expect(bridge.hasResident(turnOf().key)).toBe(false);
    await bridge.shutdown();
  });
  it('refuses a resident turn of another provider in the AGY path and a managed account',async()=>{
    const bridge=bridgeWith([new FakeClient()]);
    const managed=await collect(bridge.runResident(agyRequest('job-1',{account:{id:'m1',kind:'managed'}}),turnOf()));
    expect(managed[0]).toMatchObject({type:'failed',code:'AGY_ACCOUNT_UNSUPPORTED'});
    await bridge.shutdown();
    const noHome=new AgentCliBridge({enabled:true,workspaceRoots:[root],resolver});
    const events=await collect(noHome.runResident(agyRequest('job-2'),turnOf()));
    expect(events).toEqual([{type:'failed',code:'AGY_NOT_CONFIGURED',message:'The AGY data folder is not set.',retryable:false}]);
    await noHome.shutdown();
  });
});
