import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
    buildDaemonIdentity,
    checkExecutableReplaced,
    createBundleRemovalWatcher,
    createBundleReplacementWatcher,
    probeProcess,
    readExecutableDigest,
    readOwnDaemonIdentity,
    verifyDaemonIdentity,
    type DaemonIdentity,
} from './daemonIdentity'

function bundle(content: string): string {
    const path = join(mkdtempSync(join(tmpdir(), 'daemon-identity-')), 'index.mjs')
    writeFileSync(path, content)
    return path
}

describe('readExecutableDigest', () => {
    it('records path, size, mtime and sha256', () => {
        const path = bundle('console.log(1)')
        const digest = readExecutableDigest(path)
        expect(digest).toMatchObject({ path, size: 14 })
        expect(digest?.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(typeof digest?.mtimeMs).toBe('number')
    })

    it('is undefined when the bundle is missing', () => {
        expect(readExecutableDigest('/nonexistent/dist/index.mjs')).toBeUndefined()
    })
})

describe('checkExecutableReplaced (R18: same content reinstall is not a replacement)', () => {
    it('does not hash while size and mtime are unchanged', () => {
        const path = bundle('a')
        const baseline = readExecutableDigest(path)!
        const hash = vi.fn(() => 'never')
        expect(checkExecutableReplaced(baseline, { hash })).toEqual({ replaced: false, baseline })
        expect(hash).not.toHaveBeenCalled()
    })

    it('treats a rewrite with identical content as not replaced and moves the baseline', () => {
        const path = bundle('same')
        const baseline = readExecutableDigest(path)!
        writeFileSync(path, 'same')
        utimesSync(path, new Date(), new Date(Date.now() + 5_000))
        const result = checkExecutableReplaced(baseline)
        expect(result.replaced).toBe(false)
        expect(result.baseline.mtimeMs).not.toBe(baseline.mtimeMs)
        expect(result.baseline.sha256).toBe(baseline.sha256)
    })

    it('reports a replacement when the content differs', () => {
        const path = bundle('old')
        const baseline = readExecutableDigest(path)!
        writeFileSync(path, 'new bundle')
        expect(checkExecutableReplaced(baseline).replaced).toBe(true)
    })

    it('keeps the baseline when the file is temporarily missing', () => {
        const baseline = { path: '/nonexistent/x', size: 1, mtimeMs: 1, sha256: 'a'.repeat(64) }
        expect(checkExecutableReplaced(baseline)).toEqual({ replaced: false, baseline })
    })
})

describe('buildDaemonIdentity', () => {
    it('reads its own start time once and includes the boot id when known', () => {
        const startedAt = vi.fn(() => 1_000)
        expect(buildDaemonIdentity({
            pid: 42, readStartedAt: startedAt, readBootId: () => 'boot-a', readStartTicks: () => 7_000, executable: undefined,
        })).toEqual({ pid: 42, startedAt: 1_000, bootId: 'boot-a', startTicks: 7_000 })
        expect(startedAt).toHaveBeenCalledWith(42)
    })

    it('omits fields it could not read instead of inventing them', () => {
        expect(buildDaemonIdentity({
            pid: 42, readStartedAt: () => undefined, readBootId: () => undefined, readStartTicks: () => undefined, executable: undefined,
        })).toEqual({ pid: 42 })
    })
})

describe('verifyDaemonIdentity (R19)', () => {
    const recorded: DaemonIdentity = { pid: 7, startedAt: 10_000, bootId: 'boot-a' }
    const deps = (overrides: Partial<Parameters<typeof verifyDaemonIdentity>[1]> = {}) => ({
        isPidAlive: () => true,
        readStartedAt: () => 10_400,
        readBootId: () => 'boot-a',
        platform: 'darwin' as NodeJS.Platform,
        ...overrides,
    })

    it('matches the same process within one second of start time', async () => {
        await expect(verifyDaemonIdentity(recorded, deps())).resolves.toBe('match')
    })

    it('is dead when the pid is gone', async () => {
        await expect(verifyDaemonIdentity(recorded, deps({ isPidAlive: () => false }))).resolves.toBe('dead')
    })

    it('is a different process when the pid was reused later', async () => {
        await expect(verifyDaemonIdentity(recorded, deps({ readStartedAt: () => 10_000 + 60_000 }))).resolves.toBe('mismatch')
    })

    it('cannot tell after a small wall-clock step on Linux (lstart moves with boot time)', async () => {
        await expect(verifyDaemonIdentity(recorded, deps({ readStartedAt: () => 10_000 + 5_000 }))).resolves.toBe('unknown')
    })

    it('is a different process after a reboot even if times look close', async () => {
        await expect(verifyDaemonIdentity(recorded, deps({ readBootId: () => 'boot-b' }))).resolves.toBe('mismatch')
    })

    // A restarted container runs the same steps again, so the new daemon often gets the old one's pid: seconds later
    // the start times are too close to call, and a slim image has no `ps` to read them at all.
    it('tells a reused pid apart by its start ticks within one boot', async () => {
        const ticks: DaemonIdentity = { ...recorded, startTicks: 500 }
        for (const readStartedAt of [() => undefined, () => 10_400, () => 10_000 + 60_000]) {
            await expect(verifyDaemonIdentity(ticks, deps({ readStartedAt, readStartTicks: () => 501 }))).resolves.toBe('mismatch')
            await expect(verifyDaemonIdentity(ticks, deps({ readStartedAt, readStartTicks: () => 500 }))).resolves.toBe('match')
        }
    })

    it('goes by the start time when the ticks are missing or from an unknown boot', async () => {
        await expect(verifyDaemonIdentity(recorded, deps({ readStartTicks: () => 501 }))).resolves.toBe('match')
        await expect(verifyDaemonIdentity({ ...recorded, startTicks: 500 }, deps({ readStartTicks: () => undefined }))).resolves.toBe('match')
        await expect(verifyDaemonIdentity({ ...recorded, startTicks: 500 }, deps({ readStartTicks: () => 501, readBootId: () => undefined }))).resolves.toBe('match')
    })

    it.runIf(process.platform === 'linux')('recognises its own process from the record without ps', async () => {
        const own = await readOwnDaemonIdentity('/nonexistent/dist/index.mjs')
        expect(own.startTicks).toBeGreaterThan(0)
        await expect(verifyDaemonIdentity(own, { readStartedAt: () => undefined })).resolves.toBe('match')
        await expect(verifyDaemonIdentity({ ...own, startTicks: own.startTicks! - 1 }, { readStartedAt: () => undefined })).resolves.toBe('mismatch')
    })

    it('requires an exact start time on Windows', async () => {
        await expect(verifyDaemonIdentity({ pid: 7, startedAt: 10_000 }, deps({ platform: 'win32', readStartedAt: () => 10_001 })))
            .resolves.toBe('mismatch')
        await expect(verifyDaemonIdentity({ pid: 7, startedAt: 10_000 }, deps({ platform: 'win32', readStartedAt: () => 10_000 })))
            .resolves.toBe('match')
    })

    it('cannot verify when the live start time is unreadable or the record has none', async () => {
        await expect(verifyDaemonIdentity(recorded, deps({ readStartedAt: () => undefined }))).resolves.toBe('unknown')
        await expect(verifyDaemonIdentity({ pid: 7 }, deps())).resolves.toBe('unknown')
    })
})

describe('probeProcess', () => {
    it('answers for a running process and reports a missing one', () => {
        expect(() => probeProcess(process.pid)).not.toThrow()
        expect(() => probeProcess(3058947)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    })

    // A restarted container hands out the same small numbers again, and the CLI starting the new daemon has ten threads.
    it.runIf(process.platform === 'linux')('reports a number only a thread holds as missing, although signal 0 reaches it', async () => {
        const thread = readdirSync('/proc/self/task').map(Number).find((id) => id !== process.pid)!
        expect(() => process.kill(thread, 0)).not.toThrow()
        expect(() => probeProcess(thread)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
        await expect(verifyDaemonIdentity({ pid: thread, startedAt: 1 })).resolves.toBe('dead')
    })
})

describe('createBundleReplacementWatcher', () => {
    it('hashes a replaced bundle once, then answers from its size and mtime', () => {
        const path = bundle('old')
        const hash = vi.fn((p: string) => readExecutableDigest(p)!.sha256)
        const watcher = createBundleReplacementWatcher(readExecutableDigest(path)!, { hash })
        expect(watcher.check()).toBe(false)
        writeFileSync(path, 'replaced bundle')
        expect(watcher.check()).toBe(true)
        expect(watcher.check()).toBe(true)
        expect(watcher.check()).toBe(true)
        expect(hash).toHaveBeenCalledTimes(1)
    })
})


describe('createBundleRemovalWatcher', () => {
    it('reports removal only after the bundle stayed missing for the whole grace period', () => {
        const path = bundle('installed')
        let now = 0
        const watcher = createBundleRemovalWatcher(path, { graceMs: 120_000, now: () => now })
        expect(watcher.check()).toBe(false)
        rmSync(path)
        expect(watcher.check()).toBe(false)
        now = 119_999
        expect(watcher.check()).toBe(false)
        now = 120_000
        expect(watcher.check()).toBe(true)
    })

    it('restarts the grace period when the bundle comes back mid-install', () => {
        const path = bundle('installed')
        let now = 0
        const watcher = createBundleRemovalWatcher(path, { graceMs: 120_000, now: () => now })
        rmSync(path)
        expect(watcher.check()).toBe(false)
        now = 60_000
        writeFileSync(path, 'reinstalled')
        expect(watcher.check()).toBe(false)
        rmSync(path)
        now = 120_000
        expect(watcher.check()).toBe(false)
        now = 239_999
        expect(watcher.check()).toBe(false)
        now = 240_000
        expect(watcher.check()).toBe(true)
    })
})
