import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPiiShellTool } from './shellTools';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'pii-shell-')); roots.push(root);
    const cwd = join(root, 'work'); await mkdir(cwd); await mkdir(join(cwd, 'nested'));
    const tool = createPiiShellTool({ kind: 'bash', executable: '/bin/bash', cwd, privateRoot: join(root, 'private'),
        environment: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'synthetic-provider-key', anthropic_api_key: 'synthetic-lowercase-key', HTTPS_PROXY: 'http://original.invalid:3128' }, sandbox: 'disabled' });
    return { root, tool };
}
describe.skipIf(process.platform === 'win32')('foreground host shell', () => {
    it('preserves cwd and original proxy, removes provider credentials, and cleans private call files', async () => {
        const { root, tool } = await setup();
        const first = await tool.start({ command: 'cd nested\nprintf "한글:%s:%s" "$HTTPS_PROXY" "${ANTHROPIC_API_KEY-unset}${anthropic_api_key-unset}"' }, new AbortController().signal).result;
        expect(first.isError).toBe(false);
        const firstBody = JSON.parse((first.content[0] as { text: string }).text);
        expect(firstBody.output).toBe('한글:http://original.invalid:3128:unsetunset');
        const second = await tool.start({ command: 'pwd' }, new AbortController().signal).result;
        expect(JSON.parse((second.content[0] as { text: string }).text).output.trim()).toBe(join(root, 'work', 'nested'));
        expect(await readdir(join(root, 'private'))).toEqual([]);
    });
    it('cancels its owned shell group and rejects unsupported background/sandbox execution', async () => {
        const { tool } = await setup();
        const controller = new AbortController();
        const running = tool.start({ command: 'sleep 30' }, controller.signal);
        await new Promise(resolve => setTimeout(resolve, 150)); controller.abort();
        await running.result.catch(() => {});
        expect(await running.stop()).toBe(true);
        expect((await tool.start({ command: 'echo no', run_in_background: true }, new AbortController().signal).result).isError).toBe(true);
    });
});
