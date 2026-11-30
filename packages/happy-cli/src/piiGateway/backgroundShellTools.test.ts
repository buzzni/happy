import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm, access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createPiiBackgroundShellTools } from './backgroundShellTools';
import { startPiiToolBroker } from './toolBroker';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'pii-background-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const executable = process.env.HAPPY_PII_BWRAP;
    const tools = createPiiBackgroundShellTools({ kind: 'bash', executable: '/bin/bash', cwd: root, privateRoot: join(root, 'private'), environment: { PATH: process.env.PATH }, sandbox: 'disabled',
        allowUncontainedPosixForProbe: !executable,
        linuxLauncher: executable ? { executable, sha256: createHash('sha256').update(await readFile(executable)).digest('hex') } : undefined });
    const broker = await startPiiToolBroker({ tools, authorize: async () => true }); cleanup.push(broker.close);
    const client = new Client({ name: 'test', version: '1' }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(broker.url), { requestInit: { headers: { authorization: 'Bearer ' + broker.token } } }));
    const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        return { error: result.isError, body: JSON.parse((result.content as Array<{ text: string }>)[0].text) };
    };
    return { root, broker, call };
}
it.skipIf(process.platform === 'win32')('returns a task handle then reads completed output through the same authenticated broker', async () => {
    const { call } = await setup();
    const task = await call('Bash', { command: 'printf background-result', run_in_background: true });
    expect(task.error).not.toBe(true);
    const output = await call('TaskOutput', { task_id: task.body.task_id, block: true, timeout: 5000 });
    expect(output.body.status).toBe('completed');
    expect(JSON.parse(output.body.result.content[0].text).output).toBe('background-result');
    expect((await call('TaskOutput', { task_id: 'unknown' })).error).toBe(true);
});
it.skipIf(process.platform === 'win32')('stops an owned background process and leaves foreground shell usable', async () => {
    const { call } = await setup();
    const task = await call('Bash', { command: 'sleep 30', run_in_background: true });
    const stopped = await call('TaskStop', { task_id: task.body.task_id });
    expect(stopped.body.status).toBe('stopped');
    expect((await call('TaskOutput', { task_id: task.body.task_id })).body.status).toBe('stopped');
    expect((await call('Bash', { command: 'printf foreground-result' })).body.output).toBe('foreground-result');
});
it.skipIf(process.platform === 'win32')('broker revocation owns jobs even after the start call has returned', async () => {
    const { root, broker, call } = await setup();
    await call('Bash', { command: 'sleep 1; touch escaped', run_in_background: true });
    expect(await broker.revoke()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1100));
    await expect(access(join(root, 'escaped'))).rejects.toThrow();
});

it.skipIf(process.platform === 'win32')('background tasks inherit current cwd without changing foreground cwd on completion', async () => {
    const { root, call } = await setup();
    await call('Bash', { command: 'mkdir nested; cd nested' });
    const task = await call('Bash', { command: 'pwd; cd ..', run_in_background: true });
    const output = await call('TaskOutput', { task_id: task.body.task_id, block: true, timeout: 5000 });
    expect(JSON.parse(output.body.result.content[0].text).output.trim()).toBe(join(root, 'nested'));
    expect((await call('Bash', { command: 'pwd' })).body.output.trim()).toBe(join(root, 'nested'));
});

it.skipIf(process.platform === 'win32')('keeps concurrent outputs isolated and preserves a completed failure when stopping it', async () => {
    const { call, broker } = await setup();
    const tasks = await Promise.all(['A', 'B'].map(value => call('Bash', { command: `printf ${value}`, run_in_background: true })));
    const results = await Promise.all(tasks.map(task => call('TaskOutput', { task_id: task.body.task_id, block: true, timeout: 5000 })));
    expect(results.map(result => JSON.parse(result.body.result.content[0].text).output)).toEqual(['A', 'B']);
    const failed = await call('Bash', { command: 'exit 3', run_in_background: true });
    expect((await call('TaskOutput', { task_id: failed.body.task_id, block: true, timeout: 5000 })).body.status).toBe('failed');
    expect((await call('TaskStop', { task_id: failed.body.task_id })).body.status).toBe('failed');
    expect(await broker.revoke()).toBe(true);
});
