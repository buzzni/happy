import { expect, it } from 'vitest';
import { createPiiReadTool } from './readTool';
import { PiiReadContexts } from '../pii/readContext';
it('binds only the actual execution id, exact path and exact output', async () => {
 const proof = {path:'/work/a',identity:'1:2',version:'v1'};
 const read = createPiiReadTool(async () => ({text:'account',proof}));
 await read.tool.start({file_path:'/work/a'},new AbortController().signal,{toolUseId:'toolu_a'}).result;
 expect(read.resolve('toolu_a','/work/a','account')).toEqual(proof);
 expect(read.resolve('other','/work/a','account')).toBeUndefined();
 expect(read.resolve('toolu_a','/work/a','forged')).toBeUndefined();
 const contexts = new PiiReadContexts();
 const body={messages:[{content:[{type:'tool_use',id:'toolu_a',name:'mcp__saycode-protected__Read',input:{file_path:'/work/a'}}]},{content:[{type:'tool_result',tool_use_id:'toolu_a',content:'account'}]}]};
 expect(contexts.collect(body,read.resolve).get('toolu_a')).toContain('account');
 await expect(read.tool.start({file_path:'/work/a'},new AbortController().signal,{toolUseId:'toolu_a'}).result).rejects.toThrow();
 await read.tool.close!(); expect(read.resolve('toolu_a','/work/a','account')).toBeUndefined();
});
it('never executes missing metadata or invalid arguments', async () => {
 let calls=0;const read=createPiiReadTool(async()=>{calls++;throw Error();});
 await expect(read.tool.start({file_path:'/work/a'},new AbortController().signal).result).rejects.toThrow();
 await expect(read.tool.start({file_path:'/work/a',offset:0},new AbortController().signal,{toolUseId:'x'}).result).rejects.toThrow();
 expect(calls).toBe(0);
});

it('verifies the SDK newline wrapper without learning context from SDK reminders', async () => {
 const proof={path:'/work/a',identity:'1:2',version:'v1'};
 const read=createPiiReadTool(async()=>({text:'ordinary',proof}));
 await read.tool.start({file_path:'/work/a'},new AbortController().signal,{toolUseId:'toolu_a'}).result;
 const contexts=new PiiReadContexts();
 const body={messages:[{content:[{type:'tool_use',id:'toolu_a',name:'mcp__saycode-protected__Read',input:{file_path:'/work/a'}}]},{content:[{type:'tool_result',tool_use_id:'toolu_a',content:[{type:'text',text:'ordinary\n'},{type:'text',text:'<system-reminder>account passport</system-reminder>'}]}]}]};
 expect(contexts.collect(body,read.resolve).get('toolu_a')).toBe('ordinary\n');
 expect(contexts.snapshot()[0]).toMatchObject({account:false,passport:false});
});
