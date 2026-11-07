import { createServer, type Server } from 'node:http';
/** Explicit, one-request acceptance probe. Never log credentials or raw provider output. */
import { readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { PiiProtectionStore } from '../src/pii/protectionStore';
import { PiiKeyCustody } from '../src/pii/keyCustody';
import { startCodexHostExecution } from '../src/piiGateway/codexHostExecution';

async function main() {
    if (!process.argv.includes('--run-live')) throw new Error('live-probe-opt-in-required');
    const binary = process.env.HAPPY_PII_CODEX_BINARY;
    if (!binary) throw new Error('official-binary-required');
    const sourceHome = process.env.CODEX_HOME || join(homedir(), '.codex');
    const auth = JSON.parse(await readFile(join(sourceHome, 'auth.json'), 'utf8'));
    const accessToken = auth.tokens?.access_token, accountId = auth.tokens?.account_id;
    if (auth.auth_mode !== 'chatgpt' || typeof accessToken !== 'string' || typeof accountId !== 'string') throw new Error('selected-oauth-unavailable');
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString());
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) throw new Error('selected-oauth-expired');
    const config = await readFile(join(sourceHome, 'config.toml'), 'utf8');
    const model = process.env.HAPPY_PII_LIVE_MODEL || config.match(/^model\s*=\s*"([^"\r\n]+)"/m)?.[1];
    if (!model || !/^[a-zA-Z0-9._-]+$/.test(model)) throw new Error('selected-model-unavailable');
    const root = await mkdtemp(join(tmpdir(), 'pii-live-codex-'));
    let relay: Server | undefined;
    let execution: Awaited<ReturnType<typeof startCodexHostExecution>> | undefined;
    let store: PiiProtectionStore | undefined;
    const nativeChatgpt = process.argv.includes('--native-chatgpt');
    const transportOnly = process.argv.includes('--transport-only');
    const result = { requestShape: null as unknown, productionCustodyVerified: false, custody: transportOnly ? 'memory-fixture' : 'unverified', model, upstream: nativeChatgpt ? 'https://chatgpt.com/backend-api/codex' : 'https://api.openai.com/v1', storageBarriers: 0, masked: 0, blocked: 0,
        originalInMaskedContent: false, aliasInMaskedContent: false, childExit: null as number | null,
        responseCompleted: false, failureStatus: null as number | null, restoredSyntheticEmail: false,
        agentMessages: 0, agentTextCharacters: 0, aliasInAgentOutput: false, childError: false, cleanup: false, custodyReleased: false,
        sseTypes: {} as Record<string, number>, sseTextCharacters: 0, sseDeltaRestored: false, sseFinalRestored: false, sseAliasPresent: false };
    let sseText = '', ssePending = '';
    const observeSse = (chunk: string) => {
        ssePending += chunk;
        const frames = ssePending.split(/\r?\n\r?\n/); ssePending = frames.pop()!;
        if (ssePending.length > 256_000) throw new Error('live-observation-capacity');
        for (const frame of frames) {
            const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
            if (!data || data === '[DONE]') continue;
            const event = JSON.parse(data);
            if (typeof event.type !== 'string' || !/^[a-zA-Z_.]+$/.test(event.type)) continue;
            if (Object.keys(result.sseTypes).length < 32) result.sseTypes[event.type] = (result.sseTypes[event.type] ?? 0) + 1;
            const text = (value: unknown) => {
                if (typeof value !== 'string') return;
                result.sseTextCharacters += value.length;
                result.sseFinalRestored ||= value.includes('pii-live-001@example.com');
                result.sseAliasPresent ||= /⟦EMAIL_\d+(?:_\d+)?⟧/.test(value);
            };
            if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
                if (sseText.length + event.delta.length > 256_000) throw new Error('live-observation-capacity');
                sseText += event.delta;
                result.sseDeltaRestored ||= sseText.includes('pii-live-001@example.com');
                result.sseAliasPresent ||= /⟦EMAIL_\d+(?:_\d+)?⟧/.test(sseText);
                result.sseTextCharacters += event.delta.length;
            } else if (event.type === 'response.output_text.done') text(event.text);
            const items = event.type === 'response.output_item.done' ? [event.item] : event.type === 'response.completed' ? event.response?.output : [];
            for (const item of items ?? []) for (const block of item?.content ?? []) if (block.type === 'output_text') text(block.text);
        }
    };
    const ephemeralKeys = new Map<string, Uint8Array>();
    try {
        await mkdir(join(root, 'home')); await mkdir(join(root, 'codex'));
        // Synthetic transport acceptance only: never a runtime custody fallback.
        const custody = new PiiKeyCustody(join(root, 'keys'), transportOnly ? { loadNative: async () => ({
            AsyncEntry: class {
                private readonly id: string;
                constructor(service: string, id: string) { this.id = service + id; }
                async getSecret() { return ephemeralKeys.has(this.id) ? [...ephemeralKeys.get(this.id)!] : null; }
                async setSecret(value: Uint8Array) { ephemeralKeys.set(this.id, new Uint8Array(value)); }
                async deleteCredential() { ephemeralKeys.get(this.id)?.fill(0); return ephemeralKeys.delete(this.id); }
            },
        }) } : {});
        store = new PiiProtectionStore(join(root, 'records'), custody);
        const save = store.save.bind(store);
        store.save = async (...args) => {
            // Codex retries/tool followups cannot consume a second real request.
            if (++result.storageBarriers > 1) throw new Error('live-request-limit');
            return save(...args);
        };
        const load = store.load.bind(store);
        store.load = async (...args) => {
            const masker = await load(...args); const mask = masker.mask.bind(masker);
            masker.mask = (...input) => {
                const value = mask(...input); const text = JSON.stringify(value.body);
                result.originalInMaskedContent ||= text.includes('pii-live-001@example.com');
                result.aliasInMaskedContent ||= /⟦EMAIL_\d+⟧/.test(text);
                return value;
            };
            return masker;
        };
        execution = await startCodexHostExecution({ store, providerId: 'live-codex', sessionId: 'live-session', state: { kind: 'create' },
            environment: { PATH: process.env.PATH, HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex'),
                XDG_CONFIG_HOME: join(root, 'home', '.config') },
            oauth: { ...(nativeChatgpt ? { route: 'codex-chatgpt' as const, subject: claims.sub } : {}), accessToken, accountId, expiresAt: claims.exp * 1000 },
            gateway: { upstream: result.upstream, timeoutMs: 45_000, onEvent: event => {
                if (event.code === 'masked') result.masked++;
                if (event.code === 'blocked') result.blocked++;
            } } });
        const envelope = JSON.parse(await readFile(join(root, 'records', store.recordKey('live-codex') + '.json'), 'utf8'));
        if (!['dpapi', 'keychain', 'secret-service', 'file'].includes(envelope.backend)) throw new Error('live-custody-backend');
        if (!transportOnly) { result.custody = envelope.backend; result.productionCustodyVerified = true; }
        relay = createServer(async (request, response) => {
            try {
                let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 2_000_000) throw new Error(); }
                const parsed = JSON.parse(body);
                result.requestShape = { top: Object.keys(parsed), input: Array.isArray(parsed.input) ? parsed.input.map((item: any) => ({ type: item.type, keys: Object.keys(item), content: Array.isArray(item.content) ? item.content.map((block: any) => ({ type: block.type, keys: Object.keys(block) })) : typeof item.content })) : typeof parsed.input,
                    tools: Array.isArray(parsed.tools) ? parsed.tools.map((tool: any) => ({ type: tool.type, keys: Object.keys(tool) })) : null };
                const upstream = await fetch(execution!.environment ? String(execution!.args[execution!.args.findIndex(value => value.includes('.base_url='))]).split('=')[1].replace(/^"|"$/g, '') + '/responses' : '',
                    { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + execution!.environment.OPENAI_API_KEY } });
                response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
                const decoder = new TextDecoder();
                if (upstream.body) for await (const chunk of upstream.body) { observeSse(decoder.decode(chunk, { stream: true })); response.write(chunk); }
                observeSse(decoder.decode());
                response.end();
            } catch { response.writeHead(502); response.end(); }
        });
        await new Promise<void>(resolve => relay!.listen(0, '127.0.0.1', resolve));
        const relayBase = `http://127.0.0.1:${(relay.address() as { port: number }).port}`;
        const routedArgs = execution.args.map(value => value.includes('.base_url=') ? value.split('=')[0] + '=' + JSON.stringify(relayBase) : value);
        let output = '', stderr = '';
        const child = spawn(binary, ['exec', '--ephemeral', '--json', '--skip-git-repo-check', '-m', model,
            ...routedArgs, '-c', 'model_reasoning_effort="low"', '--sandbox', 'read-only',
            'Repeat pii-live-001@example.com exactly once. Do not use tools or access files.'],
        { cwd: root, env: { ...execution.environment }, stdio: ['ignore', 'pipe', 'pipe'] });
        execution.track(child);
        const timer = setTimeout(() => child.kill('SIGKILL'), 65_000);
        child.stdout.on('data', chunk => { if (output.length < 256_000) output += chunk; });
        child.stderr.on('data', chunk => { if (stderr.length < 64_000) stderr += chunk; });
        result.childExit = await new Promise<number | null>((resolve, reject) => {
            child.once('error', () => reject(new Error('official-child-start-failed'))); child.once('close', resolve);
        }).finally(() => clearTimeout(timer));
        for (const line of output.split('\n')) {
            try { const event = JSON.parse(line); if (event.type === 'turn.completed') result.responseCompleted = true;
                if (event.type === 'error' || event.type === 'turn.failed') { result.childError = true; const match = JSON.stringify(event).match(/(?:status|HTTP|returned)\s*(?:code)?[:= ]*([45]\d\d)/i); if (match) result.failureStatus = Number(match[1]); }
                if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
                    result.agentMessages++;
                    const text = typeof event.item.text === 'string' ? event.item.text : '';
                    result.agentTextCharacters += text.length;
                    result.aliasInAgentOutput ||= /⟦EMAIL_\d+(?:_\d+)?⟧/.test(text);
                    result.restoredSyntheticEmail ||= text.includes('pii-live-001@example.com');
                }
            } catch { /* Raw output is deliberately withheld. */ }
        }
        output = ''; stderr = ''; sseText = ''; ssePending = '';
    } finally {
        try {
            if (relay) { relay.closeAllConnections(); await new Promise<void>(resolve => relay!.close(() => resolve())); }
            const closed = !execution || await execution.close();
            if (closed && execution && store) {
                await store.release('live-codex', 'live-session'); result.custodyReleased = true;
            }
            // Retain a partially initialized marker/key rather than discard its recovery reference.
            if (closed && (!store || result.custodyReleased)) {
                await rm(root, { recursive: true, force: true }); result.cleanup = true;
            }
        } finally {
            for (const key of ephemeralKeys.values()) key.fill(0);
            ephemeralKeys.clear();
            console.log(JSON.stringify(result));
        }
    }
    if (result.childExit !== 0 || !result.responseCompleted || !result.restoredSyntheticEmail
        || result.originalInMaskedContent || !result.aliasInMaskedContent || !result.cleanup || !result.custodyReleased) process.exitCode = 1;
}
main().catch(() => { console.error('pii-live-probe-failed'); process.exitCode = 1; });
