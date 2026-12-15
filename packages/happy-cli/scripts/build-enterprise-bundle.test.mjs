// Artifact acceptance tests. Run with BUNDLE_TEST_OUT set to the builder's --out directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

const output = process.env.BUNDLE_TEST_OUT;
assert.ok(output, 'Set BUNDLE_TEST_OUT to the directory containing cli-bundles.json');
const { schemaVersion, bundles } = JSON.parse(await readFile(join(output, 'cli-bundles.json'), 'utf8'));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

async function extract(t, platform, arch, extension) {
    const bundle = bundles.find(entry => entry.platform === platform && entry.arch === arch);
    assert.ok(bundle);
    assert.equal(bundle.version, version);
    assert.equal(bundle.nodeVersion, '22.23.1');
    assert.equal(bundle.file, `saycode-cli-${version}-${platform}-${arch}.${extension}`);
    const archive = resolve(output, bundle.file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    assert.equal(hash.digest('hex'), bundle.sha256);

    const temporary = await mkdtemp(join(tmpdir(), 'happy-bundle-'));
    t.after(() => rm(temporary, { recursive: true, force: true }));
    const directory = join(temporary, '한글 & space');
    await mkdir(directory);
    // Windows' own tar.exe is libarchive (bsdtar). Named by path: Git Bash's GNU tar comes first on a CI PATH and reads `D:` as a host.
    const bsdtar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'bsdtar';
    // The folder goes in as the working directory, not `-C`: tar.exe reads arguments in the ANSI code page and loses the Korean name.
    execFileSync(bsdtar, ['-xf', archive], { cwd: directory, windowsHide: true });
    const installed = await readdir(join(directory, 'app', 'node_modules'));
    assert.ok(!installed.includes('.pnpm-workspace-state.json'), 'Archive contains host-specific pnpm state');
    return directory;
}

async function assertX64PE(path) {
    const bytes = await readFile(path);
    assert.equal(bytes.subarray(0, 2).toString('ascii'), 'MZ', path);
    const pe = bytes.readUInt32LE(0x3c);
    assert.equal(bytes.readUInt32LE(pe), 0x4550, path);
    assert.equal(bytes.readUInt16LE(pe + 4), 0x8664, path);
    assert.equal(bytes.readUInt16LE(pe + 24), 0x20b, path);
}

test('manifest lists only the two supported targets', () => {
    assert.equal(schemaVersion, 1);
    assert.deepEqual(bundles.map(({ platform, arch }) => [platform, arch]), [['darwin', 'arm64'], ['win32', 'x64']]);
});

test('Windows bundle contains x64 Node and ConPTY, and the offline launcher', async t => {
    const root = await extract(t, 'win32', 'x64', 'zip');
    const cli = join(root, 'app', 'packages', 'happy-cli');
    const requireFromCli = createRequire(join(cli, 'package.json'));
    await assertX64PE(join(root, 'node-runtime', 'node.exe'));
    const pty = join(dirname(requireFromCli.resolve('node-pty/package.json')), 'prebuilds');
    assert.deepEqual(await readdir(pty), ['win32-x64']);
    for (const name of ['conpty.node', 'conpty_console_list.node', 'pty.node',
        'winpty-agent.exe', 'winpty.dll', 'conpty/OpenConsole.exe', 'conpty/conpty.dll']) {
        await assertX64PE(join(pty, 'win32-x64', name));
    }
    for (const name of ['rg.exe', 'difft.exe', 'ripgrep.node']) {
        await assertX64PE(join(cli, 'tools', 'unpacked', name));
    }
    requireFromCli.resolve('@slopus/happy-wire');
    requireFromCli.resolve('@buzzni/saycode-cli/package.json');
    const requireFromSdk = createRequire(requireFromCli.resolve('@anthropic-ai/claude-agent-sdk'));
    requireFromSdk.resolve('@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
    const launcher = await readFile(join(root, 'happy.cmd'), 'ascii');
    assert.match(launcher, /set "NODE_USE_SYSTEM_CA=1"\r\n/);
    assert.match(launcher, /"%~dp0node-runtime\\node\.exe" --use-system-ca .* "%~dp0app\\packages\\happy-cli\\bin\\happy\.mjs" %\*/);
});

test('macOS bundle runs CLI and native tools without an installed Node or reachable server',
    { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, async t => {
        const root = await extract(t, 'darwin', 'arm64', 'tar.gz');
        const home = join(root, '..', 'home');
        await mkdir(home);
        const cli = join(root, 'app', 'packages', 'happy-cli');
        const options = {
            env: { HOME: home, PATH: '/usr/bin:/bin', HAPPY_SERVER_URL: 'http://127.0.0.1:1' },
            cwd: home,
            encoding: 'utf8',
            timeout: 30_000
        };
        const launcher = join(root, 'bin', 'happy');
        assert.equal(execFileSync(launcher, ['--version'], options).trim(), `happy version: ${version}`);
        assert.match(execFileSync(launcher, ['--help'], options), /usage:/i);
        // Installers may link the launcher onto PATH; it must still find its own runtime.
        const linked = join(home, 'linked bin', 'happy');
        await mkdir(dirname(linked));
        await symlink(launcher, linked);
        assert.equal(execFileSync(linked, ['--version'], options).trim(), `happy version: ${version}`);
        const node = join(root, 'node-runtime', 'bin', 'node');
        assert.equal(execFileSync(node, ['--use-system-ca', '-p', 'process.version + " " + process.arch'], options).trim(),
            'v22.23.1 arm64');
        assert.match(execFileSync(node, [join(cli, 'scripts', 'ripgrep_launcher.cjs'), '["--version"]'], options), /ripgrep [1-9]/);
        assert.match(execFileSync(join(cli, 'tools', 'unpacked', 'difft'), ['--version'], options), /difft/i);

        const ptySmoke = `
            const pty = require('node-pty');
            let output = '';
            const child = pty.spawn('/bin/sh', ['-c', 'printf bundle-pty-ok'], { env: process.env });
            child.onData(chunk => { output += chunk; });
            child.onExit(({ exitCode }) => {
                if (exitCode !== 0 || !output.includes('bundle-pty-ok')) process.exit(1);
                console.log('bundle-pty-ok');
            });
        `;
        assert.equal(execFileSync(node, ['-e', ptySmoke], { ...options, cwd: cli }).trim(), 'bundle-pty-ok');
    });

// aplus-dev-studio#6800: the bundle carries the Claude token runtime an offline PC cannot install.
const pins = JSON.parse(await readFile(new URL('./enterprise-claude-swap.json', import.meta.url), 'utf8'));
const wheelDistributions = pins.claudeSwap.wheels.map(({ url }) => decodeURIComponent(url.split('/').pop()).replace(/-py3-none-any\.whl$/, ''));

async function assertTokenRuntime(root, platform, arch) {
    const python = pins.python[`${platform}-${arch}`];
    const bundle = bundles.find(entry => entry.platform === platform && entry.arch === arch);
    assert.equal(bundle.claudeSwapVersion, pins.claudeSwap.version);
    assert.equal(bundle.pythonVersion, python.version);
    const folder = join(root, 'claude-swap');
    assert.deepEqual(JSON.parse(await readFile(join(folder, 'runtime.json'), 'utf8')), {
        version: pins.claudeSwap.version, python: `python/${python.executable}`, sitePackages: 'site-packages', pythonVersion: python.version,
    });
    await readFile(join(folder, 'python', python.executable));
    const site = await readdir(join(folder, 'site-packages'));
    assert.ok(site.includes('claude_swap'));
    for (const distribution of wheelDistributions) assert.ok(site.includes(`${distribution}.dist-info`), distribution);
    assert.ok(!site.some(name => name.endsWith('.data')), 'unpacked wheel data folder');
    await readFile(join(folder, 'bin', platform === 'win32' ? 'cswap.cmd' : 'cswap'));
    return folder;
}

// The runtime is exercised with nothing else on PATH: no uv, Homebrew or system Python to fall back on.
function assertRunsBundledClaudeSwap(folder, python, options) {
    const env = { ...options.env, PYTHONPATH: join(folder, 'site-packages'), PYTHONNOUSERSITE: '1', PYTHONUTF8: '1' };
    const run = args => execFileSync(python, ['-P', ...args], { ...options, env });
    assert.equal(run(['-m', 'claude_swap', '--version']).trim(), `cswap ${pins.claudeSwap.version}`);
    assert.ok(resolve(run(['-c', 'import sys; print(sys.executable)']).trim()).startsWith(resolve(folder)), 'interpreter outside the bundle');
    const capabilities = JSON.parse(run(['-m', 'claude_swap', 'token-runtime', 'capabilities']));
    assert.equal(capabilities.artifact, 'saycode-setup-token-runtime-v1');
    assert.equal(capabilities.managedAccountMetadata, true);
}

test('both bundles carry the pinned Claude token runtime', async t => {
    await assertTokenRuntime(await extract(t, 'darwin', 'arm64', 'tar.gz'), 'darwin', 'arm64');
    await assertTokenRuntime(await extract(t, 'win32', 'x64', 'zip'), 'win32', 'x64');
});

test('macOS bundle runs claude-swap on its own Python', { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, async t => {
    const root = await extract(t, 'darwin', 'arm64', 'tar.gz');
    const folder = await assertTokenRuntime(root, 'darwin', 'arm64');
    const home = join(root, '..', 'home');
    await mkdir(home);
    const options = { env: { HOME: home, PATH: '/usr/bin:/bin' }, cwd: home, encoding: 'utf8', timeout: 60_000 };
    assertRunsBundledClaudeSwap(folder, join(folder, 'python', pins.python['darwin-arm64'].executable), options);
    assert.equal(execFileSync(join(folder, 'bin', 'cswap'), ['--version'], options).trim(), `cswap ${pins.claudeSwap.version}`);
});

test('Windows bundle runs claude-swap on its own Python', { skip: process.platform !== 'win32' }, async t => {
    const root = await extract(t, 'win32', 'x64', 'zip');
    const folder = await assertTokenRuntime(root, 'win32', 'x64');
    const home = join(root, '..', 'home');
    await mkdir(home);
    const env = { USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
        SystemRoot: process.env.SystemRoot, PATH: process.env.SystemRoot ? join(process.env.SystemRoot, 'System32') : '' };
    const options = { env, cwd: home, encoding: 'utf8', timeout: 120_000, windowsHide: true };
    assertRunsBundledClaudeSwap(folder, join(folder, 'python', pins.python['win32-x64'].executable), options);
    // cmd /s /c keeps the quoted path whole, `&` and Korean included.
    const versionLine = execFileSync('cmd.exe', ['/d', '/s', '/c', `""${join(root, 'happy.cmd')}" --version"`], { ...options, windowsVerbatimArguments: true });
    assert.match(versionLine, new RegExp(`happy version: ${version.replace(/\./g, '\\.')}`));
});
