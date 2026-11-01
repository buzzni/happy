import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { authorizeBrokerCall, mintBrokerGrant, type BrokerGrant } from '../launcher/toolBroker';

export interface PiiHostTool {
    definition: Tool;
    /** Optional session-owned work outliving individual calls. */
    close?(): Promise<boolean>;
    signal?: AbortSignal;
    /** Original policy name, selected by the host, never by model arguments. */
    policyName: string;
    /** Host executor owns its original proxy/sandbox. Never inherit provider env here. */
    start(args: Record<string, unknown>, signal: AbortSignal, context?: { toolUseId?: string }): {
        result: Promise<CallToolResult>;
        /** True means the executor proved the call stopped, not just sent an abort. */
        stop(): Promise<boolean>;
    };
}
export interface PiiToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    annotations?: Tool['annotations'];
}
export type PiiToolDecision = boolean | { allowed: boolean; arguments: Record<string, unknown>; recheck(): boolean };
export type PiiToolAuthorize = (call: PiiToolCall, signal: AbortSignal) => Promise<PiiToolDecision>;
interface Options {
    tools: PiiHostTool[];
    /** Must apply both machine policy and the ordinary session permission decision. */
    authorize: PiiToolAuthorize;
    ttlMs?: number;
    timeoutMs?: number;
    approvalTimeoutMs?: number;
    maxActiveCalls?: number;
    terminationWaitMs?: number;
}
const errorResult = (code: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: code }] });
function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) { void work.catch(() => {}); return Promise.reject(new Error('pii-tool-cancelled')); }
    return new Promise((resolve, reject) => {
        const abort = () => reject(new Error('pii-tool-cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

/** Host-process MCP boundary. It shares authentication primitives, not the cloud UID executor. */
export interface PiiToolBroker {
    url: string;
    token: string;
    signal: AbortSignal;
    terminationProven(): boolean;
    revoke(): Promise<boolean>;
    close(): Promise<boolean>;
}
export async function startPiiToolBroker(options: Options): Promise<PiiToolBroker> {
    const ttl = options.ttlMs ?? 3_600_000, timeout = options.timeoutMs ?? 120_000, stopWait = options.terminationWaitMs ?? 5_000;
    const approvalTimeout = options.approvalTimeoutMs ?? 30 * 60_000, maxActive = options.maxActiveCalls ?? 64;
    if (![ttl, timeout, stopWait, approvalTimeout, maxActive].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('pii-tool-config');
    const tools = new Map(options.tools.map(tool => [tool.definition.name, { ...tool, definition: structuredClone(tool.definition) }]));
    if (tools.size !== options.tools.length || [...tools].some(([name, tool]) => !/^[A-Za-z0-9_-]{1,64}$/.test(name) || !tool.policyName)) throw new Error('pii-tool-config');
    let grant: BrokerGrant | null = mintBrokerGrant({ scope: tools.keys(), expiresMonotonic: performance.now() + ttl });
    const token = grant.token;
    const controllers = new Set<AbortController>();
    const pending = new Set<Promise<unknown>>();
    const transports = new Map<string, StreamableHTTPServerTransport>();
    const servers = new Set<Server>();
    let proven = true, opening = 0;
    const revoked = new AbortController();
    let ownedClosing: Promise<void> | undefined, ownedClosed = false;
    const closeOwned = () => ownedClosing ??= Promise.all([...tools.values()].filter(tool => tool.close).map(async tool => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const stopped = await Promise.race([Promise.resolve().then(() => tool.close!()).catch(() => false),
                new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), stopWait); })]);
            if (!stopped) proven = false;
        } finally { clearTimeout(timer); }
    })).then(() => { ownedClosed = true; });
    const fence = () => { grant = null; for (const controller of controllers) controller.abort(); void closeOwned(); revoked.abort(); };
    const toolFailed = () => { proven = false; fence(); };
    for (const tool of tools.values()) {
        tool.signal?.addEventListener('abort', toolFailed, { once: true });
        if (tool.signal?.aborted) toolFailed();
    }
    const lifetime = setTimeout(fence, Math.min(ttl, 2_147_483_647));
    lifetime.unref();
    const execute = async (name: string, args: Record<string, unknown>, signal: AbortSignal, toolUseId?: string): Promise<CallToolResult> => {
        const tool = tools.get(name), admitted = grant;
        if (!tool || !admitted || controllers.size >= maxActive || performance.now() >= admitted.expiresMonotonic) return errorResult('pii-tool-denied');
        const controller = new AbortController(); controllers.add(controller);
        const cancel = () => controller.abort(); signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) controller.abort();
        let timer = setTimeout(cancel, Math.min(approvalTimeout, admitted.expiresMonotonic - performance.now()));
        let startEntered = false;
        let execution: ReturnType<PiiHostTool['start']> | undefined;
        try {
            const original = structuredClone(args);
            const approved = await bounded(Promise.resolve().then(() => options.authorize({ id: randomUUID(), name: tool.policyName,
                arguments: structuredClone(original), annotations: structuredClone(tool.definition.annotations) }, controller.signal)), controller.signal);
            const accepted = approved === true || (typeof approved === 'object' && approved.allowed && approved.recheck());
            if (!accepted || controller.signal.aborted || grant !== admitted || performance.now() >= admitted.expiresMonotonic) return errorResult('pii-tool-denied');
            const input = typeof approved === 'object' ? structuredClone(approved.arguments) : original;
            clearTimeout(timer);
            timer = setTimeout(cancel, Math.min(timeout, admitted.expiresMonotonic - performance.now()));
            startEntered = true;
            execution = tool.start(input, controller.signal, { toolUseId });
            return await bounded(execution.result, controller.signal);
        } catch {
            if (startEntered && !execution) { proven = false; fence(); }
            if (execution) {
                let stopTimer: ReturnType<typeof setTimeout> | undefined;
                const stopped = await Promise.race([Promise.resolve().then(() => execution!.stop()).catch(() => false),
                    new Promise<boolean>(resolve => { stopTimer = setTimeout(() => resolve(false), stopWait); })]);
                clearTimeout(stopTimer);
                if (!stopped) { proven = false; fence(); }
            }
            return errorResult(controller.signal.aborted ? 'pii-tool-cancelled' : 'pii-tool-failed');
        } finally { clearTimeout(timer); signal.removeEventListener('abort', cancel); controllers.delete(controller); }
    };
    const server = createServer(async (req, res) => {
        const authorized = authorizeBrokerCall({ header: req.headers.authorization, toolName: null,
            deps: { grant: () => grant, monotonicNow: () => performance.now() } });
        if (!authorized.ok || req.url !== '/mcp' || req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403).end(); return; }
        try {
            const id = req.headers['mcp-session-id'];
            let transport = typeof id === 'string' ? transports.get(id) : undefined;
            if (id && !transport) { res.writeHead(404).end(); return; }
            let body: unknown;
            if (req.method === 'POST') {
                const chunks: Buffer[] = []; let bytes = 0;
                for await (const chunk of req) {
                    bytes += chunk.length;
                    if (bytes > 1024 * 1024) { res.writeHead(413).end(); return; }
                    chunks.push(chunk);
                }
                body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
            }
            if (!transport) {
                if (req.method !== 'POST' || !body || typeof body !== 'object' || (body as { method?: unknown }).method !== 'initialize') { res.writeHead(400).end(); return; }
                if (servers.size + opening >= 32) { res.writeHead(429).end(); return; }
                opening++;
                try {
                    const mcp = new Server({ name: 'saycode-protected-tools', version: '1' }, { capabilities: { tools: {} } });
                    servers.add(mcp);
                    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID,
                        onsessioninitialized: sessionId => { transports.set(sessionId, transport!); } });
                    const owned = transport;
                    mcp.onclose = () => { servers.delete(mcp); if (owned.sessionId) transports.delete(owned.sessionId); };
                    mcp.setRequestHandler(ListToolsRequestSchema, async () => {
                        if (!grant) throw new Error('pii-tool-denied');
                        return { tools: [...tools.values()].map(tool => structuredClone(tool.definition)) };
                    });
                    mcp.setRequestHandler(CallToolRequestSchema, (request, extra) => {
                        const work = execute(request.params.name, request.params.arguments ?? {}, extra.signal, typeof request.params._meta?.['claudecode/toolUseId'] === 'string' ? request.params._meta['claudecode/toolUseId'] : undefined);
                        pending.add(work); void work.finally(() => pending.delete(work)); return work;
                    });
                    await mcp.connect(owned);
                } finally { opening--; }
            }
            await transport.handleRequest(req, res, body);
        } catch { if (!res.headersSent) res.writeHead(400).end(); else res.destroy(); }
    });
    let port = 0;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}/mcp`, token, signal: revoked.signal, terminationProven: () => proven && controllers.size === 0 && (!ownedClosing || ownedClosed),
        revoke: async () => { fence(); await Promise.allSettled([...pending]); await closeOwned(); return proven; },
        close: async () => {
            clearTimeout(lifetime); fence();
            await Promise.allSettled([...pending]);
            await closeOwned();
            for (const tool of tools.values()) tool.signal?.removeEventListener('abort', toolFailed);
            await Promise.allSettled([...servers].map(mcp => mcp.close()));
            await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
            return proven;
        } };
}
