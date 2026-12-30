import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DurableSessionOutbox } from './durableSessionOutbox';
import { openRecoveredSessionOutbox } from './recoverSessionOutbox';
import { encrypt, encodeBase64 } from './encryption';

const cleanup:string[]=[];
afterEach(()=>{for(const root of cleanup.splice(0))rmSync(root,{recursive:true,force:true});});
async function fixture(role='session'){
 const root=mkdtempSync(join(tmpdir(),'sei-recover-before-start-'));cleanup.push(root);
 const scope={root,server:'https://relay.invalid',sessionId:'qa',key:randomBytes(32),variant:'dataKey' as const};
 const owner=await DurableSessionOutbox.open(scope);
 const rows=[{localId:'a',content:encodeBase64(encrypt(scope.key,scope.variant,{role,content:{role:'agent',text:'qa'}}))},{localId:'b',content:encodeBase64(encrypt(scope.key,scope.variant,{role,content:{role:'agent',text:'qa-end'}}))}];
 for(const row of rows)owner.journal.put(row);await owner.close();
 const stored=rows.map((r,i)=>({id:'id'+i,seq:i+1,localId:r.localId,content:{t:'encrypted',c:r.content}}));
 const post=vi.fn(async()=>stored.map(({content,...ack})=>ack));
 const read=vi.fn(async(afterSeq:number,limit:number)=>stored.slice(afterSeq,afterSeq+limit));
 const verifyOwner=vi.fn(async()=>{});
 return {scope,rows,stored,post,read,verifyOwner};
}
describe('pre-runtime recovered output',()=>{
 it('requires owner before transport, verifies exact stored ciphertext, then allows new runtime',async()=>{
  const f=await fixture();
  const owner=await openRecoveredSessionOutbox(f);
  expect(f.verifyOwner.mock.invocationCallOrder[0]).toBeLessThan(f.post.mock.invocationCallOrder[0]!);
  expect(f.post).toHaveBeenCalledWith(f.rows);
  expect(owner.journal.pending()).toEqual([]);
  await owner.close();
 });
 it('keeps rows on unauthorized lookup, no POST or provider invocation',async()=>{
  const f=await fixture();f.verifyOwner.mockRejectedValueOnce(new Error('403'));
  await expect(openRecoveredSessionOutbox(f)).rejects.toThrow('403');
  expect(f.post).not.toHaveBeenCalled();
  const owner=await DurableSessionOutbox.open(f.scope);expect(owner.journal.pending()).toEqual(f.rows);await owner.close();
 });
 it('retains matching localId but wrong ciphertext or uncertain ACK',async()=>{
  const f=await fixture();f.read.mockResolvedValueOnce([{...f.stored[0]!,content:{t:'encrypted',c:f.rows[1]!.content}},f.stored[1]!]);
  await expect(openRecoveredSessionOutbox(f)).rejects.toThrow('does not match');
  const owner=await DurableSessionOutbox.open(f.scope);expect(owner.journal.pending()).toEqual(f.rows);await owner.close();
  f.post.mockResolvedValueOnce([]);
  await expect(openRecoveredSessionOutbox(f)).rejects.toThrow('ambiguous');
  const retry=await DurableSessionOutbox.open(f.scope);expect(retry.journal.pending()).toEqual(f.rows);await retry.close();
 });
 it('refuses any root user message, never reposts it',async()=>{
  const f=await fixture('user');await expect(openRecoveredSessionOutbox(f)).rejects.toThrow('non-runtime');
  expect(f.post).not.toHaveBeenCalled();
 });
});
