import { expect, it, vi } from 'vitest';
import { createProviderToolGuard } from './providerToolGuard';
const input=(name:string,args={})=>({hook_event_name:'PreToolUse' as const,session_id:'fixture',transcript_path:'/unused',cwd:'/work',tool_name:name,tool_input:args,tool_use_id:'call_1'});
it('rejects native and invented MCP tools outside the immutable registered surface',async()=>{
 const authorize=vi.fn(async()=>true),guard=createProviderToolGuard({brokerNames:['mcp__saycode-protected__Read'],nativeNames:[],authorize,isClosed:()=>false});
 const signal=new AbortController().signal;
 expect(await guard(input('Bash'),'call_1',{signal})).toMatchObject({hookSpecificOutput:{permissionDecision:'deny'}});
 expect(await guard(input('mcp__other__Read'),'call_1',{signal})).toMatchObject({hookSpecificOutput:{permissionDecision:'deny'}});
 expect(await guard(input('mcp__saycode-protected__Read'),'call_1',{signal})).toEqual({});expect(authorize).not.toHaveBeenCalled();
});
it('uses the same authorizer and rechecks its decision for native orchestration',async()=>{
 const authorize=vi.fn<Parameters<typeof createProviderToolGuard>[0]['authorize']>(async()=>({allowed:true,arguments:{prompt:'approved'},recheck:()=>true}));
 const guard=createProviderToolGuard({brokerNames:[],nativeNames:['Agent'],authorize,isClosed:()=>false});
 expect(await guard(input('Agent',{prompt:'original'}),'call_1',{signal:new AbortController().signal})).toMatchObject({hookSpecificOutput:{permissionDecision:'allow',updatedInput:{prompt:'approved'}}});
 expect(authorize.mock.calls[0][0]).toMatchObject({name:'Agent',id:'call_1',arguments:{prompt:'original'}});
});
it('does not accept late approval after execution closes',async()=>{
 let closed=false;const guard=createProviderToolGuard({brokerNames:[],nativeNames:['Agent'],authorize:async()=>{closed=true;return true},isClosed:()=>closed});
 expect(await guard(input('Agent'),'call_1',{signal:new AbortController().signal})).toMatchObject({hookSpecificOutput:{permissionDecision:'deny'}});
});
