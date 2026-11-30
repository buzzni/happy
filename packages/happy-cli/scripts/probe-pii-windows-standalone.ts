/** Synthetic-only Windows Job → private channel → official Codex → DPAPI acceptance. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { StandaloneLaunchControl } from '../src/daemon/standaloneLaunchControl';
import { StandaloneSessionOwner } from '../src/daemon/standaloneSessionOwner';
import { StandaloneLaunchJournal, protectStandaloneObservationDirectory } from '../src/daemon/standaloneLaunchJournal';
import { launchWindowsSession, type WindowsSessionReceipt } from '../src/daemon/windowsSessionLauncher';
import { consumeStandaloneLaunchBootstrap } from '../src/daemon/standaloneLaunchProtocol';
import { consumePiiChildBootstrap } from '../src/daemon/piiChildBootstrap';
import { SessionLaunchControl } from '../src/sessionDrain/sessionLaunchControl';
import { startCodexHostExecution } from '../src/piiGateway/codexHostExecution';
import { PiiProtectionStore } from '../src/pii/protectionStore';
import { encrypt, encodeBase64 } from '../src/api/encryption';
import { RuntimeProducerGate } from '../src/sessionDrain/runtimeProducerGate';
import { PiiKeyCustody } from '../src/pii/keyCustody';

async function childMain() {
    const controlBootstrap = consumeStandaloneLaunchBootstrap(process.env);
    if (!controlBootstrap) throw new Error("reserved-launch-required");
    const control = await SessionLaunchControl.connect(controlBootstrap);
    const launch = await consumePiiChildBootstrap(process.env, { sessionId: "synthetic-session", agent: "codex", directory: process.cwd() }, control.takePiiLaunch());
    if (!launch || launch.providerId !== "synthetic-provider" || launch.state !== "create" || launch.oauth) throw new Error("synthetic-launch-required");
    const binary = process.env.HAPPY_PII_CODEX_BINARY; if (!binary) throw new Error('official-binary-required');
    const root = launch.directory;
    const stateRoot = launch.stateRoot;
    const fixture = 'pii-windows-001@example.com';
    const evidence = { platform: process.platform, upstreamRequests: 0, originalForwarded: false,
        restored: false, completed: false, childExit: null as number | null, storeReloaded: false,
        custodyBackend: '', originalAtRest: false, keysRemoved: false };
    let storageDrain: Promise<void> | undefined;
    let storageHold: ReturnType<typeof setInterval> | undefined;
    let execution: Awaited<ReturnType<typeof startCodexHostExecution>> | undefined;
    const store = new PiiProtectionStore(join(stateRoot, 'records'), new PiiKeyCustody(join(stateRoot, 'keys')));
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
        execution = await startCodexHostExecution({ store, providerId: launch.providerId, sessionId: launch.sessionId, state: { kind: launch.state },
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
        const reloaded = new PiiProtectionStore(join(stateRoot, 'records'), new PiiKeyCustody(join(stateRoot, 'keys')));
        evidence.storeReloaded = (await reloaded.load('synthetic-provider')).table.size > 0;
        const encrypted = await readFile(join(stateRoot, 'records', store.recordKey('synthetic-provider') + '.json'), 'utf8');
        evidence.custodyBackend = JSON.parse(encrypted).backend;
        evidence.originalAtRest = encrypted.includes(fixture);
    } finally {
        const closed = !execution || await execution.close();
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        try { if (closed && execution) {
            // Also remove native Keychain/Secret Service entries, not just local files.
            // The key ID is scoped to this disposable root and this synthetic provider.
            await store.release('synthetic-provider', 'synthetic-session');
            evidence.keysRemoved = true;
        } } finally {
            await writeFile(join(stateRoot, 'probe-result.json'), JSON.stringify(evidence));
            const fixturePath = process.env.HAPPY_PII_STORAGE_FIXTURE;
            if (fixturePath && evidence.completed && evidence.restored) {
                const cfg = JSON.parse(await readFile(fixturePath, 'utf8'));
                if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(cfg.baseUrl) || !/^[a-z0-9-]+$/.test(cfg.marker)) throw new Error('local-fixture-required');
                const content = encodeBase64(encrypt(Buffer.from(cfg.secret, 'base64'), 'legacy', { role: 'user', content: { type: 'text', text: 'Windows installed storage ' + cfg.marker } }));
                let freeze!: () => void; const frozen = new Promise<void>(resolve => { freeze = resolve; });
                const gate = new RuntimeProducerGate({ hasUndeliveredInput: () => false, canFreezeInbound: () => true,
                    freezeInbound: () => true, stopLoop: () => { gate.loopExited(); freeze(); } });
                let revision = 0;
                // A real runner owns its input loop; this idle fixture needs a ref while waiting for drain.
                storageHold = setInterval(() => {}, 1000);
                control.bind({ freezeInputForShutdown: () => true, interruptTurn: async () => {},
                    endInputAndAwaitExit: async () => ({ exited: evidence.childExit === 0, code: evidence.childExit, signal: null }),
                    waitForOutputDrain: async () => {}, cancelOutputDrain() {}, finishShutdownObservation() {} }, {
                    tracksShutdownStorage: true,
                    async flushForShutdown() {
                        const headers = { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json', 'X-Happy-Pii-Protection': '1' };
                        const url = cfg.baseUrl + '/v3/sessions/' + cfg.sessionId + '/messages';
                        const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ messages: [{ content, localId: 'pii-windows-' + cfg.marker }] }), signal: AbortSignal.timeout(10000) });
                        if (!response.ok) throw new Error('actual-storage-ack-failed');
                        const body = await response.json() as { messages: Array<{ seq: number }> };
                        const seq = body.messages[0]?.seq; if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('actual-storage-ack-failed');
                        const readback = await fetch(url + '?after_seq=' + (seq - 1) + '&limit=10', { headers, signal: AbortSignal.timeout(10000) });
                        const saved = await readback.json() as { messages: Array<{ seq: number; content: { c?: string } }> };
                        if (!readback.ok || !saved.messages.some(message => message.seq === seq && message.content.c === content)) throw new Error('actual-storage-readback-failed');
                        revision = seq; return { stored: true, revision };
                    },
                    isStorageConfirmationCurrent: proof => proof.stored && proof.revision === revision && revision > 0,
                }, gate);
                storageDrain = (async () => { await frozen; if (await gate.waitForShutdownDecision() !== 'confirmed') throw new Error('actual-storage-not-confirmed'); })();
            }
            await writeFile(join(stateRoot, 'probe-ready.json'), '{}');
            try { if (storageDrain) await storageDrain; }
            finally { if (storageHold) clearInterval(storageHold); control.close(); }
        }
    }
    if (evidence.childExit !== 0 || evidence.upstreamRequests !== 2 || evidence.originalForwarded || evidence.originalAtRest
        || (process.platform === 'win32' && evidence.custodyBackend !== 'dpapi')
        || !evidence.restored || !evidence.completed || !evidence.storeReloaded || !evidence.keysRemoved) process.exitCode = 1;
}

async function parentMain() {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('windows-x64-required');
    const supplied = process.env.HAPPY_PII_WINDOWS_HELPER;
    if (!supplied || !process.env.HAPPY_PII_CODEX_BINARY) throw new Error('fixture-binaries-required');
    const root = await mkdtemp(join(tmpdir(), 'pii-standalone-'));
    let control: StandaloneLaunchControl | undefined;
    let owner: StandaloneSessionOwner | undefined;
    let prepared: Awaited<ReturnType<StandaloneSessionOwner['prepare']>> | undefined;
    let final: Promise<WindowsSessionReceipt> | undefined;
    let exited = false;
    const result: Record<string, unknown> = { platform: process.platform, cleanup: false, jobEmpty: false, rootExit: null };
    try {
        await protectStandaloneObservationDirectory(root, true);
        const bytes = await readFile(supplied);
        const helperPath = join(root, 'helper.exe'); await writeFile(helperPath, bytes);
        const helperSha256 = createHash('sha256').update(bytes).digest('hex');
        const work = join(root, 'work'), stateRoot = join(root, 'state');
        await mkdir(work); await mkdir(stateRoot);
        const instanceId = randomUUID();
        control = await StandaloneLaunchControl.open(instanceId);
        const journal = await StandaloneLaunchJournal.open(join(root, 'journal'));
        owner = await StandaloneSessionOwner.open({ instanceId, journal, control, hasUnboundChildren: () => false,
            launch: async input => {
                const native = await launchWindowsSession({ helperPath, helperSha256, executable: process.execPath,
                    args: [resolve(process.argv[1]), '--child'], cwd: input.cwd, env: input.env,
                    instanceId: input.instanceId, launchId: input.launchId, receiptPath: join(root, input.launchId + '.json') });
                final = native.exit;
                return { pid: await native.ready, childProcess: native.child, resume: native.resume,
                    terminate: native.terminate, cancelBeforeResume: native.cancelBeforeResume, exit: native.exit };
            } });
        const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'HAPPY_PII_CODEX_BINARY', 'HAPPY_PII_STORAGE_FIXTURE'].flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []));
        prepared = await owner.prepare({ args: ['codex'], cwd: work, env,
            piiLaunch: { version: 1, mode: 'host-masking', sessionId: 'synthetic-session', projectId: 'synthetic-project',
                providerId: 'synthetic-provider', agent: 'codex', directory: work, stateRoot, state: 'create' } });
        await prepared.resume();
        const timer = setTimeout(() => { void prepared?.terminate?.(); }, 90000);
        let receipt: WindowsSessionReceipt;
        try {
            if (process.env.HAPPY_PII_STORAGE_FIXTURE) {
                const deadline = Date.now() + 65000;
                while (true) {
                    try { await readFile(join(stateRoot, 'probe-ready.json')); break; }
                    catch { if (Date.now() > deadline) throw new Error('child-readiness-timeout'); await new Promise(resolve => setTimeout(resolve, 100)); }
                }
                const stored = await owner.stopRoot(prepared.pid);
                result.serverDrainStored = stored.stored && stored.runtimeExited && stored.jobEmpty;
                if (!result.serverDrainStored) throw new Error('actual-server-drain-incomplete');
            }
            receipt = await final!;
        } finally { clearTimeout(timer); }
        exited = receipt.jobEmpty;
        result.jobEmpty = receipt.jobEmpty; result.rootExit = receipt.rootExit;
        result.resumed = receipt.resumed; result.forced = receipt.forced; result.nativeError = receipt.nativeError;
        Object.assign(result, JSON.parse(await readFile(join(stateRoot, 'probe-result.json'), 'utf8')));
        if (!receipt.jobEmpty || receipt.rootExit !== 0 || !receipt.resumed || receipt.forced || receipt.nativeError !== 0
            || !result.completed || !result.restored || !result.storeReloaded || !result.keysRemoved
            || result.custodyBackend !== 'dpapi' || result.originalForwarded || result.originalAtRest) process.exitCode = 1;
    } finally {
        await control?.close(); await owner?.close();
        if (exited) { await rm(root, { recursive: true, force: true }); result.cleanup = true; }
        console.log(JSON.stringify(result));
    }
}
(process.argv.includes('--child') ? childMain() : parentMain()).catch(() => { console.error('pii-standalone-probe-failed'); process.exitCode = 1; });
