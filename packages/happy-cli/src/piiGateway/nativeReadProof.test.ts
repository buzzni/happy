import { expect, it, vi } from 'vitest';
import { bindNativeReadProof } from './nativeReadProof';
const proof = { path: '/work/file', identity: '1:2', version: 'version-a' };
const output = JSON.stringify({ type: 'text', file: { filePath: proof.path, content: 'account', startLine: 1 } });
function fixture() {
 const read = vi.fn<Parameters<typeof bindNativeReadProof>[1]>(async () => ({ text: 'account', proof }));
 const start = vi.fn(() => ({ result: Promise.resolve({ content: [{ type: 'text' as const, text: output }] }), stop: async () => true }));
 const bound = bindNativeReadProof({ definition: { name: 'Read', inputSchema: { type: 'object' } }, policyName: 'Read', start }, read);
 return { read, start, ...bound };
}
it('binds native JSON result to the same file version and trusted SDK call id', async () => {
 const f = fixture();await f.tool.start({file_path:proof.path},new AbortController().signal,{toolUseId:'tool_1'}).result;
 expect(f.resolve('tool_1',proof.path,output)).toEqual(proof);
 expect(f.resolve('tool_1',proof.path,output+'changed')).toBeUndefined();
 await f.tool.close?.();expect(f.resolve('tool_1',proof.path,output)).toBeUndefined();
});
it('does not attest a changed file or a different native read result', async () => {
 const f = fixture();f.read.mockResolvedValueOnce({text:'account',proof}).mockResolvedValueOnce({text:'account',proof:{...proof,version:'changed'}});
 await f.tool.start({file_path:proof.path},new AbortController().signal,{toolUseId:'tool_1'}).result;
 expect(f.resolve('tool_1',proof.path,output)).toBeUndefined();
 const g=fixture();g.read.mockResolvedValue({text:'unrelated',proof});
 await g.tool.start({file_path:proof.path},new AbortController().signal,{toolUseId:'tool_2'}).result;
 expect(g.resolve('tool_2',proof.path,output)).toBeUndefined();
});
it('rejects missing or reused call ids before touching the native tool', async () => {
 const f=fixture();await expect(f.tool.start({file_path:proof.path},new AbortController().signal).result).rejects.toThrow();
 expect(f.start).not.toHaveBeenCalled();
 await f.tool.start({file_path:proof.path},new AbortController().signal,{toolUseId:'tool_1'}).result;
 await expect(f.tool.start({file_path:proof.path},new AbortController().signal,{toolUseId:'tool_1'}).result).rejects.toThrow();
 expect(f.start).toHaveBeenCalledTimes(1);
});
it('keeps native binary results without granting text context evidence', async () => {
 const f=fixture();f.read.mockRejectedValue(new Error('not bounded text'));
 await expect(f.tool.start({file_path:proof.path},new AbortController().signal,{toolUseId:'tool_1'}).result).resolves.toHaveProperty('content');
 expect(f.resolve('tool_1',proof.path,output)).toBeUndefined();
});
it('aborts pending proof work and never starts the native operation after cancellation', async () => {
 const f=fixture();f.read.mockImplementation(async input => new Promise<never>((_resolve,reject) => input.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true})));
 const controller=new AbortController();const job=f.tool.start({file_path:proof.path},controller.signal,{toolUseId:'cancelled'});
 controller.abort();await expect(job.result).rejects.toThrow('pii-read-unavailable');
 expect(f.start).not.toHaveBeenCalled();expect(await job.stop()).toBe(true);
 expect(f.resolve('cancelled',proof.path,output)).toBeUndefined();
});
