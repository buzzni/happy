import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { ReadFileProof } from '../pii/readContext';

/** Runs only in the already prepared mandatory UID sandbox. No paths or data in argv. */
export const PII_READ_WORKER = String.raw`
const fs=require('node:fs'),crypto=require('node:crypto');
let input='';process.stdin.setEncoding('utf8');
process.stdin.on('data',c=>{input+=c;if(Buffer.byteLength(input)>65536)process.exit(1)});
process.stdin.on('end',()=>{let fd;try{
 const p=JSON.parse(input);if(!require('node:path').isAbsolute(p.path))throw Error();
 fd=fs.openSync(p.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 const before=fs.fstatSync(fd,{bigint:true});if(!before.isFile()||before.size>1048576n)throw Error();
 const bytes=Buffer.alloc(Number(before.size)+1);let length=0;
 while(length<bytes.length){const n=fs.readSync(fd,bytes,length,bytes.length-length,length);if(!n)break;length+=n;}
 const after=fs.fstatSync(fd,{bigint:true}),pathStat=fs.lstatSync(p.path,{bigint:true});
 for(const key of ['dev','ino','size','mtimeNs','ctimeNs'])if(before[key]!==after[key]||after[key]!==pathStat[key])throw Error();
 if(pathStat.isSymbolicLink()||BigInt(length)!==before.size)throw Error();
 const buffer=bytes.subarray(0,length),text=new TextDecoder('utf-8',{fatal:true}).decode(buffer);
 if(text.includes('\u0000'))throw Error();
 const slice=text.split(/\r?\n/).slice(p.offset-1,p.offset-1+p.limit).join('\n');
 const digest=x=>crypto.createHash('sha256').update(x).digest('hex');
 const proof={path:p.path,identity:String(before.dev)+':'+String(before.ino),version:digest([before.size,before.mtimeNs,before.ctimeNs].join(':')+':'+digest(buffer))};
 fs.closeSync(fd);fd=undefined;process.stdout.end(JSON.stringify({text:slice,proof,digest:digest(slice)}));
 }catch{if(fd!==undefined)try{fs.closeSync(fd)}catch{}process.exitCode=1;}
});`;

/** The host owns spawn (prepareClaudeProcessSandbox), never an RPC/model supplied launcher.
 * Proofs stay on the host; callers must bind them to the exact provider tool-use id/result.
 * This primitive alone does not establish that correlation or enable native Read parity.
 */
export async function readPiiIsolatedFile(input: {
    spawn(options: SpawnOptions): ChildProcess;
    cwd: string; filePath: string; offset?: number; limit?: number; signal: AbortSignal;
}): Promise<{ text: string; proof: ReadFileProof }> {
    const offset = input.offset ?? 1, limit = input.limit ?? 2000;
    if (input.signal.aborted || !isAbsolute(input.filePath) || input.filePath.includes('\0')
        || !Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) throw new Error('pii-read-unavailable');
    const frame = JSON.stringify({ path: input.filePath, offset, limit });
    if (Buffer.byteLength(frame) > 65536) throw new Error('pii-read-unavailable');
    const child = input.spawn({ command: '/usr/bin/node', args: ['-e', PII_READ_WORKER], cwd: input.cwd, env: {}, signal: input.signal });
    return new Promise((resolve, reject) => {
        let bytes = 0, failed = false; const chunks: Buffer[] = [];
        const abort = () => { failed = true; child.kill('SIGTERM'); };
        const timer = setTimeout(abort, 30000);
        const cleanup = () => { clearTimeout(timer); input.signal.removeEventListener('abort', abort); };
        input.signal.addEventListener('abort', abort, { once: true });
        if (input.signal.aborted) abort();
        child.stdout?.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > 8 * 1024 * 1024) abort(); else chunks.push(chunk); });
        child.stderr?.resume();
        child.stdin?.on('error', abort);
        child.once('error', () => {
            if (child.pid) { abort(); return; } // A started reader is not stopped until close.
            cleanup(); reject(new Error('pii-read-unavailable'));
        });
        child.once('close', code => {
            cleanup();
            try {
                if (failed || input.signal.aborted || code !== 0) throw new Error();
                const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (typeof value.text !== 'string' || value.proof?.path !== input.filePath
                    || typeof value.proof.identity !== 'string' || !/^\d+:\d+$/.test(value.proof.identity)
                    || !/^[a-f0-9]{64}$/.test(value.proof.version)
                    || value.digest !== createHash('sha256').update(value.text).digest('hex')) throw new Error();
                resolve({ text: value.text, proof: { path: value.proof.path, identity: value.proof.identity, version: value.proof.version } });
            } catch { reject(new Error('pii-read-unavailable')); }
        });
        child.stdin?.end(frame);
    });
}
