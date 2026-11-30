import type { ChildProcess } from 'node:child_process';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/** MCP framing for a child already owned by the installed UID launcher. */
export class SandboxMcpTransport implements Transport {
    onclose?: Transport['onclose'];
    onerror?: Transport['onerror'];
    onmessage?: Transport['onmessage'];
    private child?: ChildProcess;
    private ended = false;
    private closing?: Promise<void>;
    private resolveClosed!: () => void;
    readonly closed = new Promise<void>(resolve => { this.resolveClosed = resolve; });
    constructor(private readonly launch: () => ChildProcess) {}
    async start() {
        if (this.child || this.ended) throw new Error('pii-mcp-unavailable');
        let child: ChildProcess;
        try { child = this.child = this.launch(); }
        catch { this.ended = true; this.resolveClosed(); throw new Error('pii-mcp-unavailable'); }
        let buffer = Buffer.alloc(0);
        let invalidated = false;
        const invalid = () => { invalidated = true; this.ended = true; this.onerror?.(new Error('pii-mcp-protocol')); child.kill('SIGTERM'); };
        child.once('close', () => { this.ended = true; this.resolveClosed(); this.onclose?.(); });
        child.once('error', () => { this.onerror?.(new Error('pii-mcp-unavailable')); if (!child.pid) { this.ended = true; this.resolveClosed(); } });
        child.stderr?.resume();
        child.stdin?.on('error', () => this.onerror?.(new Error('pii-mcp-unavailable')));
        if (!child.stdout || !child.stdin) { child.kill('SIGTERM'); throw new Error('pii-mcp-unavailable'); }
        child.stdout.on('data', (chunk: Buffer) => {
            if (invalidated) return;
            if (buffer.length + chunk.length > 8 * 1024 * 1024) { invalid(); return; }
            buffer = Buffer.concat([buffer, chunk]);
            let end: number;
            while ((end = buffer.indexOf(10)) >= 0) {
                const line = buffer.subarray(0, end); buffer = buffer.subarray(end + 1);
                try {
                    const message = JSONRPCMessageSchema.parse(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(line)));
                    this.onmessage?.(message);
                }
                catch { invalid(); return; }
            }
        });
    }
    async send(message: JSONRPCMessage) {
        if (!this.child?.stdin || this.ended || this.closing) throw new Error('pii-mcp-unavailable');
        const frame = JSON.stringify(message) + '\n';
        if (Buffer.byteLength(frame) > 8 * 1024 * 1024) throw new Error('pii-mcp-limit');
        await new Promise<void>((resolve, reject) => this.child!.stdin!.write(frame, error => error ? reject(new Error('pii-mcp-unavailable')) : resolve()));
    }
    close(): Promise<void> {
        return this.closing ??= (async () => {
            if (!this.child) { this.ended = true; this.resolveClosed(); return; }
            this.child.stdin?.end(); this.child.kill('SIGTERM');
            let timer: ReturnType<typeof setTimeout> | undefined;
            try { await Promise.race([this.closed, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('pii-mcp-stop-unproven')), 5000); })]); }
            finally { clearTimeout(timer); }
        })();
    }
}
