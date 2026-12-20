import { afterEach, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import nodeModule from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectPath } from '@/projectPath'

// Every new conversation starts a fresh CLI process. With Node's compile cache
// the second start reuses the compiled code instead of compiling it again
// (about 0.07s per start measured on macOS). Node 20 has no compile cache.
const supported = typeof (nodeModule as { enableCompileCache?: unknown }).enableCompileCache === 'function'
const dirs: string[] = []

afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

it.skipIf(!supported)('keeps the compiled CLI code in the temp folder for the next start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'compile-cache-'))
    dirs.push(dir)
    // No NODE_COMPILE_CACHE: Node would turn the cache on by itself and hide what the CLI does.
    const env = { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, HAPPY_HOME_DIR: join(dir, 'happy'), TMPDIR: dir, TMP: dir, TEMP: dir }

    // A command that only prints usage: it reaches the bootstrap and exits.
    spawnSync(process.execPath, [join(projectPath(), 'dist', 'index.mjs'), 'agent'], { env, stdio: 'ignore', timeout: 20_000 })

    expect(await readdir(join(dir, 'node-compile-cache')).catch(() => [])).not.toEqual([])
}, 30_000)
