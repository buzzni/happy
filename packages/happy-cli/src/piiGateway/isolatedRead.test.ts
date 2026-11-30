import { afterEach, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { PII_READ_WORKER, readPiiIsolatedFile } from './isolatedRead';
const roots: string[] = [];
afterEach(async () => { for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true }); });
async function file() { const root = await mkdtemp(join(tmpdir(), 'pii-read-')); roots.push(root); const path = join(root, 'data'); await writeFile(path, 'account\n777555123456\n'); return { root, path }; }
// This test executes the worker, not an OS sandbox. Production must supply the installed launcher.
function launcher(input: SpawnOptions) {
    return spawn(process.execPath, input.args, { cwd: input.cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
}
it('produces a version proof for the exact returned slice from a real file', async () => {
    const f = await file(); const read = () => readPiiIsolatedFile({ spawn: launcher, cwd: f.root, filePath: f.path, offset: 2, limit: 1, signal: new AbortController().signal });
    const a = await read(); expect(a.text).toBe('777555123456'); expect(a.proof.path).toBe(f.path);
    expect(a.proof.identity).toBeTruthy(); expect(a.proof.version).toBeTruthy();
    await writeFile(f.path, 'new version\n'); const b = await read(); expect(b.proof.version).not.toBe(a.proof.version);
});
it('refuses cancellation and invalid slice inputs before spawning', async () => {
    const f = await file(); const controller = new AbortController(); controller.abort(); let count = 0;
    const run = (signal: AbortSignal, offset: number) => readPiiIsolatedFile({ spawn: input => { count++; return launcher(input); }, cwd: f.root, filePath: f.path, offset, signal });
    await expect(run(controller.signal, 1)).rejects.toThrow();
    await expect(run(new AbortController().signal, 0)).rejects.toThrow(); expect(count).toBe(0);
});
it('rejects non-regular files without returning bytes', async () => {
    const f = await file(); await expect(readPiiIsolatedFile({ spawn: launcher, cwd: f.root, filePath: f.root, signal: new AbortController().signal })).rejects.toThrow();
    expect(PII_READ_WORKER).not.toContain('console.log');
});

it('rejects symlinks, oversized files and binary content', async () => {
    const f = await file(); const link = join(f.root, 'link'); await symlink(f.path, link);
    const read = (filePath: string) => readPiiIsolatedFile({ spawn: launcher, cwd: f.root, filePath, signal: new AbortController().signal });
    await expect(read(link)).rejects.toThrow();
    await writeFile(f.path, Buffer.alloc(1048577)); await expect(read(f.path)).rejects.toThrow();
    await writeFile(f.path, Buffer.from([0xff, 0xfe])); await expect(read(f.path)).rejects.toThrow();
});
