import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createPiiShellTool } from './shellTools';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup(overrides: Partial<Parameters<typeof createPiiShellTool>[0]> = {}) {
    const root = await mkdtemp(join(tmpdir(), 'pii-shell-')); roots.push(root);
    const cwd = join(root, 'work'); await mkdir(cwd); await mkdir(join(cwd, 'nested'));
    const tool = createPiiShellTool({ kind: 'bash', executable: '/bin/bash', cwd, privateRoot: join(root, 'private'),
        environment: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'synthetic-provider-key', anthropic_api_key: 'synthetic-lowercase-key', HTTPS_PROXY: 'http://original.invalid:3128' }, sandbox: 'disabled', allowUncontainedPosixForProbe: true, ...overrides });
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
    it('refuses unsupported background and mandatory sandbox before creating any execution files', async () => {
        for (const options of [{ sandbox: 'required' as const }, {}]) {
            const { root, tool } = await setup(options);
            const args = options.sandbox ? { command: 'printf should-not-run' } : { command: 'printf should-not-run', run_in_background: true };
            expect((await tool.start(args, new AbortController().signal).result).isError).toBe(true);
            expect(await readdir(root)).toEqual(['work']);
        }
    });
    it('does not treat a POSIX process group as production containment', async () => {
        const { root, tool } = await setup({ allowUncontainedPosixForProbe: false });
        expect((await tool.start({ command: 'printf should-not-run' }, new AbortController().signal).result).isError).toBe(true);
        expect(await readdir(root)).toEqual(['work']);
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

it.skipIf(process.platform !== 'linux' || !process.env.HAPPY_PII_BWRAP)('contains a detached setsid child in the verified Linux PID namespace', async () => {
    const executable = process.env.HAPPY_PII_BWRAP!;
    const sha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
    const { root, tool } = await setup({ allowUncontainedPosixForProbe: false, linuxLauncher: { executable, sha256 } });
    const marker = join(root, 'escaped');
    const child = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'escaped'),500)`;
    const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{detached:true,stdio:'ignore'}).unref()`;
    const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
    const running = tool.start({ command: `${quote(process.execPath)} -e ${quote(parent)}` }, new AbortController().signal);
    expect((await running.result).isError).toBe(false);
    expect(await running.stop()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 800));
    await expect(access(marker)).rejects.toThrow();
});
