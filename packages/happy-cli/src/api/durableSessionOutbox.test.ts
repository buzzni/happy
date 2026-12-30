import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { DurableSessionOutbox } from './durableSessionOutbox';
import { encrypt } from './encryption';
const paths: string[] = [];
const closeAll: (()=>Promise<void>)[]=[];
async function open(scope: Parameters<typeof DurableSessionOutbox.open>[0]) {
    const owner=await DurableSessionOutbox.open(scope);closeAll.push(owner.close);return owner;
}
function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'sei-test-outbox-')); paths.push(root);
    const scope = { root, server:'https://test.invalid', sessionId:'qa-only', key: randomBytes(32), variant: 'dataKey' as const };
    const row = (localId:string, text:string) => ({localId,content:Buffer.from(encrypt(scope.key,scope.variant,{text})).toString('base64')});
    return {scope,row};
}
afterEach(async()=> { for(const close of closeAll.splice(0)) await close(); for(const path of paths.splice(0)) rmSync(path,{recursive:true,force:true}); });
describe('encrypted session outbox',()=>{
    it('restores exact ordered wire rows with unchanged ids and no plaintext, including after partial acknowledgement',async()=>{
        const {scope,row}=fixture();
        const a=row('input-evidence','QA-only sensitive'),b=row('final','secret result'),c=row('turn-end','done');
        const initial=await open(scope);
        initial.journal.put(a); initial.journal.put(b); initial.journal.put(c);
        expect(readFileSync(join(initial.journal.directory,readdirSync(initial.journal.directory)[1]!)).includes('secret result')).toBe(false);
        expect(statSync(initial.journal.directory).mode&0o777).toBe(0o700);
        await expect(DurableSessionOutbox.open(scope)).rejects.toThrow('file lock is held');
        initial.journal.confirm(a);
        await initial.close();
        expect(()=>initial.journal.put(b)).toThrow();
        const restored=await open(scope);
        expect(restored.journal.pending()).toEqual([b,c]);
        restored.journal.put(b); expect(restored.journal.pending()).toEqual([b,c]);
        restored.journal.confirm(b); restored.journal.confirm(c);
        await restored.close();
        expect((await open(scope)).journal.pending()).toEqual([]);
    });
    it('isolates another session, origin and encryption key',async()=>{
        const {scope,row}=fixture();
        const {journal}=await open(scope);journal.put(row('a','only this account'));
        expect((await open({...scope,sessionId:'other'})).journal.pending()).toEqual([]);
        expect((await open({...scope,server:'https://other.invalid'})).journal.pending()).toEqual([]);
        expect((await open({...scope,key:randomBytes(32)})).journal.pending()).toEqual([]);
    });
    it('rejects contradictory localId or tampered persisted data without clearing the original',async()=>{
        const {scope,row}=fixture();const owner=await open(scope); const journal=owner.journal;
        const a=row('a','a');journal.put(a);
        expect(()=>journal.put(row('a','b'))).toThrow();
        expect(()=>journal.confirm(row('a','b'))).toThrow();
        const f=join(journal.directory,readdirSync(journal.directory)[0]!);
        writeFileSync(f,randomBytes(128));
        await owner.close();
        await expect(DurableSessionOutbox.open(scope)).rejects.toThrow();
        expect(readFileSync(f).length).toBe(128);
    });
    it('refuses a symlink at the committed-row path',async()=>{
        const {scope}=fixture();const owner=await open(scope);
        symlinkSync('/dev/null',join(owner.journal.directory,'000000000001.enc'));
        await owner.close();
        await expect(DurableSessionOutbox.open(scope)).rejects.toThrow();
    });
    it('recovers exact wire bytes and reclaims a dead owner after SIGKILL before ACK', async()=>{
        const {scope,row}=fixture();
        const { spawn }=await import('node:child_process');
        const rows=[row('evidence','input observed'),row('final','turn completed'),row('end','done')];
        const proc=spawn(process.execPath,['--import','tsx','--input-type=module','-e',`
          import { DurableSessionOutbox } from './src/api/durableSessionOutbox.ts';
          const config=JSON.parse(process.env.QA_OUTBOX);
          const owner=await DurableSessionOutbox.open({...config.scope,key:Buffer.from(config.scope.key,'hex')});
          for(const row of config.rows)owner.journal.put(row);
          console.log('DURABLE');
          setInterval(()=>{},1000);
        `],{
          cwd:process.cwd(),env:{...process.env,QA_OUTBOX:JSON.stringify({scope:{...scope,key:scope.key.toString('hex')},rows})},stdio:['ignore','pipe','pipe'],windowsHide:true,
        });
        const killed=new Promise(resolve=>proc.once('exit',resolve));
        try {
          await new Promise<void>((resolve,reject)=>{
            const timer=setTimeout(()=>reject(new Error('child never persisted')),3000);
            proc.stdout.on('data',buffer=>{if(buffer.toString().includes('DURABLE')){clearTimeout(timer);resolve();}});
            proc.once('error',error=>{clearTimeout(timer);reject(error);});
            proc.once('exit',()=>{clearTimeout(timer);reject(new Error('child exited before durable commit'));});
          });
          await expect(DurableSessionOutbox.open(scope)).rejects.toThrow('file lock is held');
        } finally { proc.kill('SIGKILL');await killed; }
        const restored=await open(scope);
        expect(restored.journal.pending()).toEqual(rows);
        // Simulate an ambiguous ACK: retain all rows and replay exact ids, then
        // remove only after the relay explicitly confirms those ids.
        const replay=restored.journal.pending();
        expect(replay).toEqual(rows);
        for(const row of replay)restored.journal.confirm(row);
        await restored.close();
        expect((await open(scope)).journal.pending()).toEqual([]);
    });
});
