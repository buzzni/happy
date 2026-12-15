/**
 * aplus-dev-studio specs/work-machine-migration — the AI usage Studio's chat
 * polls, read by a fixed script instead of a caller-supplied `bash` command.
 */
import { execFileSync as runSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import type { MetadataDeps } from './machineMetadataMethods';
import { createMachineAiUsageHandler, CSWAP_COMMAND_RUNTIME, CSWAP_ENV_SCRIPT, MACHINE_AI_USAGE_SCRIPT } from './machineAiUsage';

const payload = { claude: [{ id: '1', label: 'a@b' }], claudeError: null, codex: null, claudeWriterProtected: false };

function setup(runFile: MetadataDeps['runFile'], platform = 'darwin') {
    const spy = vi.fn(runFile);
    return { runFile: spy, handler: createMachineAiUsageHandler({ runFile: spy, nodePath: '/usr/local/bin/node', platform }) };
}


/** A throwaway enterprise bundle; HAPPY_CLAUDE_SWAP_RUNTIME points the daemon at it (aplus-dev-studio#6800). */
async function withCswapBundle(work: (bundle: { bin: string; python: string; site: string }) => Promise<void>, python = process.execPath, module = '') {
    const { mkdtemp, mkdir, writeFile, rm, symlink } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'cswap-bundle-'));
    const bin = join(root, 'bin'), site = join(root, 'site-packages');
    await mkdir(bin);
    await mkdir(join(root, 'python'));
    await mkdir(join(site, 'claude_swap'), { recursive: true });
    await writeFile(join(site, 'claude_swap', '__init__.py'), '');
    await writeFile(join(site, 'claude_swap', '__main__.py'), module);
    await symlink(python, join(root, 'python', 'python3'));
    await writeFile(join(bin, process.platform === 'win32' ? 'cswap.cmd' : 'cswap'), '');
    await writeFile(join(root, 'runtime.json'), JSON.stringify({ version: '0.27.0b4', python: 'python/python3', sitePackages: 'site-packages' }));
    const previous = process.env.HAPPY_CLAUDE_SWAP_RUNTIME;
    process.env.HAPPY_CLAUDE_SWAP_RUNTIME = join(root, 'runtime.json');
    try { await work({ bin, python: join(root, 'python', 'python3'), site }); } finally {
        if (previous === undefined) delete process.env.HAPPY_CLAUDE_SWAP_RUNTIME; else process.env.HAPPY_CLAUDE_SWAP_RUNTIME = previous;
        await rm(root, { recursive: true, force: true });
    }
}

describe('machine-ai-usage', () => {
    // The usage script runs cswap with execFileSync and no shell, which cannot start the Windows cswap.cmd launcher.
    const modernPython = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'].find((candidate) => {
        try { return runSync(candidate, ['-P', '-c', 'print(1)'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === '1'; } catch { return false; }
    });
    it.skipIf(!modernPython)('runs cswap on the bundled Python itself, without a launcher', async () => {
        const module = 'import os, sys\nprint("cswap 0.27.0b4", os.environ.get("PYTHONNOUSERSITE"), " ".join(sys.argv[1:]))\n';
        await withCswapBundle(async ({ python, site }) => {
            const { execFileSync } = await import('node:child_process');
            const script = `${CSWAP_ENV_SCRIPT}${CSWAP_COMMAND_RUNTIME}process.stdout.write(cswap(["list","--json"],30000))`;
            const env = { HOME: process.env.HOME, PATH: '/usr/bin:/bin', HAPPY_CLAUDE_SWAP_PYTHON: python, HAPPY_CLAUDE_SWAP_SITE_PACKAGES: site };
            expect(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env }).trim()).toBe('cswap 0.27.0b4 1 list --json');
        }, modernPython, module);
    });

    it('lets the usage script find the bundled cswap on an offline enterprise PC', async () => {
        await withCswapBundle(async ({ bin, python, site }) => {
            const { handler, runFile } = setup(async () => ({ code: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' }));
            await handler({});
            expect(runFile.mock.calls[0][2].env).toMatchObject({ UV_TOOL_BIN_DIR: bin, HAPPY_CLAUDE_SWAP_PYTHON: python, HAPPY_CLAUDE_SWAP_SITE_PACKAGES: site });
        });
    });

    it('runs the fixed usage script with node, whatever command the caller sends, and returns its answer', async () => {
        const { handler, runFile } = setup(async () => ({ code: 0, stdout: `${JSON.stringify(payload)}\n`, stderr: '' }));

        expect(await handler({ command: 'touch /tmp/pwned' })).toEqual({ success: true, usage: payload });

        expect(runFile).toHaveBeenCalledTimes(1);
        const [command, args, options] = runFile.mock.calls[0];
        expect(command).toBe('/usr/local/bin/node');
        expect(args).toEqual(['-e', MACHINE_AI_USAGE_SCRIPT]);
        expect(options.timeoutMs).toBe(45_000);
        expect(Object.keys(options.env).length).toBeGreaterThan(0);
    });

    it('starts with the Claude writer protected only when asked', async () => {
        const { handler, runFile } = setup(async () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }), 'win32');

        await handler({ protectClaude: true });
        await handler({ protectClaude: 'yes' });

        expect(runFile.mock.calls[0][1][1]).toContain('let enhancedClaude=true;');
        expect(runFile.mock.calls[0][2].timeoutMs).toBe(150_000);
        expect(runFile.mock.calls[1][1][1]).toBe(MACHINE_AI_USAGE_SCRIPT);
        expect(MACHINE_AI_USAGE_SCRIPT).toContain('let enhancedClaude=false;');
    });

    it('is a script node can compile', () => {
        expect(() => new Function('require', MACHINE_AI_USAGE_SCRIPT)).not.toThrow();
    });

    it('reports a script that fails, prints no JSON or cannot start', async () => {
        const failed = setup(async () => ({ code: 1, stdout: '', stderr: 'boom' }));
        expect(await failed.handler({})).toEqual({ success: false, errorCode: 'USAGE_FAILED', error: 'boom' });
        const garbled = setup(async () => ({ code: 0, stdout: 'not json', stderr: '' }));
        expect(await garbled.handler({})).toMatchObject({ success: false, errorCode: 'USAGE_FAILED' });
        const missing = setup(async () => { throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }); });
        expect(await missing.handler({})).toMatchObject({ success: false, errorCode: 'USAGE_FAILED' });
    });
});
