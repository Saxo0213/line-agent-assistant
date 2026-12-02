import {describe,expect,it,vi} from 'vitest';
import {DENY_REASON,decide,denyOutput,permissionInput} from '../native/codex-permission-hook.mjs';

const hook={hook_event_name:'PreToolUse',tool_name:'Bash',tool_input:{command:'Get-Content a.txt'},tool_use_id:'t1'};
const answer=(decision:unknown,extra:Record<string,unknown>={})=>vi.fn(async()=>new Response(JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[{type:'text',text:JSON.stringify(decision)}],isError:false,...extra}}),{status:200}));
const options={endpoint:'http://127.0.0.1:1/mcp',token:`li_job_${'T'.repeat(43)}`};

describe('Codex permission hook',()=>{
  it('allows only an explicit allow answer and sends the tool call to request_permission with the bearer token',async()=>{
    const fetchImpl=answer({behavior:'allow',updatedInput:{}});
    expect(await decide(hook,{...options,fetchImpl})).toEqual({allow:true});
    const [url,init]=fetchImpl.mock.calls[0] as unknown as [string,RequestInit];
    expect(url).toBe(options.endpoint);
    expect((init.headers as Record<string,string>).authorization).toBe(`Bearer ${options.token}`);
    expect(JSON.parse(init.body as string).params).toEqual({name:'request_permission',arguments:{tool_name:'Bash',input:{command:'Get-Content a.txt'},tool_use_id:'t1'}});
    expect(await decide(hook,{...options,fetchImpl:answer({behavior:'deny',message:'No.'})})).toEqual({allow:false,reason:'No.'});
  });
  it('denies on every error (fail closed)',async()=>{
    const deny={allow:false,reason:DENY_REASON};
    expect(await decide(hook,{endpoint:options.endpoint,token:undefined})).toEqual(deny);
    expect(await decide(hook,{endpoint:undefined,token:options.token})).toEqual(deny);
    expect(await decide({...hook,tool_name:undefined},{...options,fetchImpl:answer({behavior:'allow'})})).toEqual(deny);
    expect(await decide(hook,{...options,fetchImpl:vi.fn(async()=>{throw new Error('network');})})).toEqual(deny);
    expect(await decide(hook,{...options,fetchImpl:vi.fn(async()=>new Response('{}',{status:500}))})).toEqual(deny);
    expect(await decide(hook,{...options,fetchImpl:vi.fn(async()=>new Response('not json',{status:200}))})).toEqual(deny);
    expect(await decide(hook,{...options,fetchImpl:answer({behavior:'allow'},{isError:true})})).toEqual(deny);
    expect(await decide(hook,{...options,fetchImpl:answer({})})).toEqual(deny);
    expect(await decide(hook,{...options,timeoutMs:20,fetchImpl:(_url:unknown,init?:RequestInit)=>new Promise<Response>((_resolve,reject)=>init?.signal?.addEventListener('abort',()=>reject(new Error('timeout'))))})).toEqual(deny);
  });
  it('sends only the header lines of a patch, and the deny output has the Codex shape',()=>{
    const patch={command:'*** Begin Patch\n*** Add File: a.txt\n+secret body\n*** End Patch'};
    expect(permissionInput('apply_patch',patch)).toEqual({command:'*** Begin Patch\n*** Add File: a.txt\n*** End Patch'});
    expect(permissionInput('Bash',{command:'dir'})).toEqual({command:'dir'});
    expect(JSON.parse(denyOutput())).toEqual({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:DENY_REASON}});
  });
});
