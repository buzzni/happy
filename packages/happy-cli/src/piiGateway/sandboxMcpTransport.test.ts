import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { SandboxMcpTransport } from './sandboxMcpTransport';
it('preserves JSON RPC framing and waits for the owned child to close', async () => {
 const transport=new SandboxMcpTransport(()=>spawn(process.execPath,['-e',"process.stdin.pipe(process.stdout)"],{stdio:['pipe','pipe','pipe']}));
 const message=new Promise(resolve=>{transport.onmessage=resolve});
 await transport.start();await transport.send({jsonrpc:'2.0',id:1,method:'fixture'});
 expect(await message).toMatchObject({id:1,method:'fixture'});await transport.close();await transport.closed;
 await expect(transport.send({jsonrpc:'2.0',id:2,method:'fixture'})).rejects.toThrow();
});
it('rejects malformed output without exposing its payload', async()=>{
 const transport=new SandboxMcpTransport(()=>spawn(process.execPath,['-e',"console.log('synthetic-secret-invalid-json')"],{stdio:['pipe','pipe','pipe']}));
 const error=new Promise<Error>(resolve=>{transport.onerror=resolve});await transport.start();
 expect((await error).message).toBe('pii-mcp-protocol');await transport.closed;await transport.close();
});
it('cannot restart after closing before launch', async () => {
 const transport = new SandboxMcpTransport(() => { throw new Error('must not launch'); });
 await transport.close();
 await expect(transport.start()).rejects.toThrow('pii-mcp-unavailable');
 await transport.closed;
});
it('settles ownership when launch throws without exposing details', async () => {
 const transport = new SandboxMcpTransport(() => { throw new Error('synthetic-private-detail'); });
 await expect(transport.start()).rejects.toThrow('pii-mcp-unavailable');
 await transport.close();
 await transport.closed;
});
