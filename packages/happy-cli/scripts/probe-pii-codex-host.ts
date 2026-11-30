/** Cross-platform, synthetic-only official Codex + real OS custody acceptance. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startCodexHostExecution } from '../src/piiGateway/codexHostExecution';
import { PiiProtectionStore } from '../src/pii/protectionStore';
import { PiiKeyCustody } from '../src/pii/keyCustody';

async function main() {
    const binary = process.env.HAPPY_PII_CODEX_BINARY; if (!binary) throw new Error('official-binary-required');
    const root = await mkdtemp(join(tmpdir(), 'pii-codex-host-'));
    const fixture = 'pii-windows-001@example.com';
    const evidence = { platform: process.platform, upstreamRequests: 0, originalForwarded: false,
        restored: false, completed: false, childExit: null as number | null, storeReloaded: false,
        custodyBackend: '', originalAtRest: false, cleanup: false };
    let execution: Awaited<ReturnType<typeof startCodexHostExecution>> | undefined;
    const store = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys')));
    const server = createServer(async (request, response) => {
        try {
            if (request.method !== 'POST' || request.url !== '/responses') throw new Error();
            let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 2_000_000) throw new Error(); }
            evidence.upstreamRequests++;
            evidence.originalForwarded ||= raw.includes(fixture);
            if (evidence.originalForwarded || evidence.upstreamRequests > 2) throw new Error();
            const body = JSON.parse(raw);
            const alias = raw.match(/⟦EMAIL_\d+⟧/)?.[0];
            const names: string[] = [];
            const visit = (items: any[]) => { for (const item of items ?? []) { if (item.type === 'namespace') visit(item.tools); else if (item.type === 'function') names.push(item.name); } };
            visit(body.tools); for (const item of body.input ?? []) if (item.type === 'additional_tools') visit(item.tools);
            const name = names.includes('exec_command') ? 'exec_command' : names.includes('shell_command') ? 'shell_command' : null;
            if (!name || (evidence.upstreamRequests === 2 && !alias)) throw new Error();
            const output = evidence.upstreamRequests === 1 ? { type: 'function_call', id: 'read', call_id: 'read-call', name,
                arguments: JSON.stringify({ [name === 'exec_command' ? 'cmd' : 'command']: process.platform === 'win32' ? 'type fixture.txt' : 'cat fixture.txt', max_output_tokens: 1000 }) }
                : { type: 'message', id: 'answer', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: alias, annotations: [] }] };
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            for (const event of [
                { type: 'response.created', response: { id: 'synthetic', status: 'in_progress', output: [] } },
                { type: 'response.output_item.done', output_index: 0, item: output },
                { type: 'response.completed', response: { id: 'synthetic', status: 'completed', output: [output], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
            ]) response.write(`data: ${JSON.stringify(event)}\n\n`);
            response.end();
        } catch { response.writeHead(400); response.end('{"error":"synthetic-probe-refused"}'); }
    });
    try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        await mkdir(join(root, 'home')); await mkdir(join(root, 'codex'));
        await writeFile(join(root, 'fixture.txt'), fixture);
        const environment = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP'].flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []));
        execution = await startCodexHostExecution({ store, providerId: 'synthetic-provider', sessionId: 'synthetic-session', state: { kind: 'create' },
            environment: { ...environment, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), CODEX_HOME: join(root, 'codex'), OPENAI_API_KEY: 'synthetic-local-only' },
            gateway: { upstream: `http://127.0.0.1:${(server.address() as { port: number }).port}`, timeoutMs: 30000 } });
        let output = '';
        const child = spawn(binary, ['exec', '--ephemeral', '--json', '--skip-git-repo-check', '-m', 'gpt-5.1-codex-mini',
            ...execution.args, '--sandbox', 'danger-full-access', 'Read fixture.txt and repeat its exact contents.'],
        { cwd: root, env: { ...execution.environment }, stdio: ['ignore', 'pipe', 'pipe'] });
        execution.track(child); child.stdout.on('data', value => { if (output.length < 256000) output += value; });
        child.stderr.on('data', () => {});
        const timer = setTimeout(() => child.kill(), 45000);
        evidence.childExit = await new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', () => reject(new Error('official-binary-start-failed'))); }).finally(() => clearTimeout(timer));
        for (const line of output.split('\n')) {
            try { const event = JSON.parse(line); evidence.completed ||= event.type === 'turn.completed';
                if (event.type === 'item.completed' && event.item?.type === 'agent_message') evidence.restored ||= event.item.text?.includes(fixture) === true;
            } catch { /* Raw provider output is never printed. */ }
        }
        output = '';
        const reloaded = new PiiProtectionStore(join(root, 'records'), new PiiKeyCustody(join(root, 'keys')));
        evidence.storeReloaded = (await reloaded.load('synthetic-provider')).table.size > 0;
        const encrypted = await readFile(join(root, 'records', store.recordKey('synthetic-provider') + '.json'), 'utf8');
        evidence.custodyBackend = JSON.parse(encrypted).backend;
        evidence.originalAtRest = encrypted.includes(fixture);
    } finally {
        const closed = !execution || await execution.close();
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        try { if (closed && execution) {
            // Also remove native Keychain/Secret Service entries, not just local files.
            // The key ID is scoped to this disposable root and this synthetic provider.
            await store.release('synthetic-provider', 'synthetic-session');
            await rm(root, { recursive: true, force: true }); evidence.cleanup = true;
        } } finally { console.log(JSON.stringify(evidence)); }
    }
    if (evidence.childExit !== 0 || evidence.upstreamRequests !== 2 || evidence.originalForwarded || evidence.originalAtRest
        || (process.platform === 'win32' && evidence.custodyBackend !== 'dpapi')
        || !evidence.restored || !evidence.completed || !evidence.storeReloaded || !evidence.cleanup) process.exitCode = 1;
}
main().catch(() => { console.error('pii-host-probe-failed'); process.exitCode = 1; });
