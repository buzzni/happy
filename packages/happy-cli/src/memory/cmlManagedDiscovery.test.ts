import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveServiceEntry } from './cmlLessonHost';

const account = vi.hoisted(() => ({ home: '', platform: 'darwin' }));
vi.mock('node:os', async (load) => ({
    ...await load<typeof import('node:os')>(),
    platform: () => account.platform,
    userInfo: () => ({ homedir: account.home }),
}));

describe('managed CML discovery', () => {
    let service: string;
    beforeEach(() => {
        account.home = realpathSync(mkdtempSync(join(tmpdir(), 'managed cml #')));
        account.platform = 'darwin';
        service = join(account.home, '.aplus/tools/npm-packages/lib/node_modules/claude-memory-layer/dist/services/lesson-host-service.js');
        mkdirSync(dirname(service), { recursive: true });
        writeFileSync(service, '');
        // No usable npm, even if the test machine has a global CML installation.
        vi.stubEnv('PATH', account.home);
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        rmSync(account.home, { recursive: true, force: true });
    });
    it('uses the account install without invoking npm or trusting a supplied HOME or PATH', async () => {
        expect(await resolveServiceEntry({ HOME: '/other', PATH: '/other' })).toBe(service);
    });
    it('respects explicit checkout and npm overrides even when missing', async () => {
        expect(await resolveServiceEntry({ CLAUDE_MEMORY_LESSON_HOST_ROOT: account.home })).toBeNull();
        expect(await resolveServiceEntry({ CLAUDE_MEMORY_NPM_BIN: join(account.home, 'missing') })).toBeNull();
    });
    it.skipIf(process.platform === 'win32')('does not resolve an entry outside the managed installation', async () => {
        rmSync(service);
        const outside = join(account.home, 'other.js');
        writeFileSync(outside, '');
        symlinkSync(outside, service);
        expect(await resolveServiceEntry({})).toBeNull();
    });
    it('ignores the macOS prefix on other platforms', async () => {
        account.platform = 'linux';
        expect(await resolveServiceEntry({})).toBeNull();
    });
});
