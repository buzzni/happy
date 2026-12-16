#!/usr/bin/env node

// Assemble offline CLI distributions from the workspace lockfile and a signed Node release.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createMessage, readKey, readSignature, verify } from 'openpgp';
import { parse, stringify } from 'yaml';

// Keep in sync with Desktop's scripts/lib/nodeRuntimeStaging.mjs. When updating,
// check the release signer against https://github.com/nodejs/release-keys.
const nodeVersion = '22.23.1';
const nodeSigner = '890c08db8579162fee0df9db8beab4dfcf555ef4';
const nodeOrigin = `https://nodejs.org/dist/v${nodeVersion}`;
const nodeKeyUrl = `https://raw.githubusercontent.com/nodejs/release-keys/main/keys/${nodeSigner.toUpperCase()}.asc`;
const targets = [
    { platform: 'darwin', arch: 'arm64', nodePlatform: 'darwin', extension: 'tar.gz', markers: { sys_platform: 'darwin', platform_system: 'Darwin', os_name: 'posix', platform_machine: 'arm64' } },
    { platform: 'win32', arch: 'x64', nodePlatform: 'win', extension: 'zip', markers: { sys_platform: 'win32', platform_system: 'Windows', os_name: 'nt', platform_machine: 'AMD64' } }
];
// aplus-dev-studio#6800: Python and saycode-claude-swap for offline PCs, pinned with their digests.
const claudeSwapPins = JSON.parse(await readFile(new URL('./enterprise-claude-swap.json', import.meta.url), 'utf8'));
const root = resolve(import.meta.dirname, '../../..');
const cliPath = 'packages/happy-cli';
const wirePath = 'packages/happy-wire';
const cliDir = join(root, cliPath);
const epoch = new Date('2000-01-01T00:00:00Z'); // Also representable in ZIP.

function run(command, args, options = {}) {
    return execFileSync(command, args, { stdio: 'inherit', windowsHide: true, ...options });
}

// Only downloads checked against a pinned digest may follow redirects (GitHub release assets redirect).
async function download(url, { followRedirects = false } = {}) {
    const response = await fetch(url, { redirect: followRedirects ? 'follow' : 'error', signal: AbortSignal.timeout(180_000) });
    if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
    return Buffer.from(await response.arrayBuffer());
}

async function signedChecksums() {
    const [sums, signature, key] = await Promise.all([
        download(`${nodeOrigin}/SHASUMS256.txt`),
        download(`${nodeOrigin}/SHASUMS256.txt.sig`),
        download(nodeKeyUrl)
    ]);
    const verificationKeys = await readKey({ armoredKey: key.toString('utf8') });
    if (verificationKeys.getFingerprint() !== nodeSigner) throw new Error('Unexpected Node release key');
    const { signatures } = await verify({
        message: await createMessage({ binary: sums }),
        signature: await readSignature({ binarySignature: signature }),
        verificationKeys
    });
    if (signatures.length !== 1) throw new Error('Expected one Node release signature');
    await signatures[0].verified;
    return sums.toString('utf8');
}

async function stageNode(payload, work, target, checksums) {
    const archiveRoot = `node-v${nodeVersion}-${target.nodePlatform}-${target.arch}`;
    const name = `${archiveRoot}.${target.extension}`;
    const rows = checksums.split(/\r?\n/).map(line => line.trim().split(/\s+/));
    const matches = rows.filter(([, file]) => file === name);
    if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(matches[0][0])) {
        throw new Error(`Missing or ambiguous signed Node checksum for ${name}`);
    }
    const archive = await download(`${nodeOrigin}/${name}`);
    if (createHash('sha256').update(archive).digest('hex') !== matches[0][0]) {
        throw new Error(`Node archive checksum mismatch: ${name}`);
    }
    const archivePath = join(work, name);
    await writeFile(archivePath, archive);
    const runtime = join(payload, 'node-runtime');
    await mkdir(runtime);
    const executable = target.platform === 'win32' ? 'node.exe' : 'bin/node';
    run('bsdtar', ['-xf', archivePath, '-C', runtime, '--strip-components', '1',
        `${archiveRoot}/${executable}`, `${archiveRoot}/LICENSE`]);
    await chmod(join(runtime, executable), 0o755);
}

// pkgroll declarations are for TypeScript consumers and can vary across builds.
const runtimeFiles = { recursive: true, filter: path => !/\.d\.[cm]?ts(?:\.map)?$/.test(path) };

async function stageApplication(payload, target) {
    const app = join(payload, 'app');
    const cli = join(app, cliPath);
    const wire = join(app, wirePath);
    await mkdir(cli, { recursive: true });
    await mkdir(wire, { recursive: true });
    await copyFile(join(root, 'package.json'), join(app, 'package.json'));
    await copyFile(join(cliDir, 'package.json'), join(cli, 'package.json'));
    await cp(join(root, wirePath, 'dist'), join(wire, 'dist'), runtimeFiles);
    await copyFile(join(root, wirePath, 'package.json'), join(wire, 'package.json'));
    await copyFile(join(root, wirePath, 'README.md'), join(wire, 'README.md'));

    // Keep the original importers and locked graph for just this application.
    // A hoisted install uses regular directories across both target platforms.
    const lock = parse(await readFile(join(root, 'pnpm-lock.yaml'), 'utf8'));
    lock.importers = Object.fromEntries(['.', cliPath, wirePath].map(path => [path, lock.importers[path]]));
    await writeFile(join(app, 'pnpm-lock.yaml'), stringify(lock));
    await writeFile(join(app, 'pnpm-workspace.yaml'), stringify({
        packages: [cliPath, wirePath],
        supportedArchitectures: { os: [target.platform], cpu: [target.arch] }
    }));
    run('corepack', ['pnpm', 'install', '--filter', '@buzzni/happy-cli', '--frozen-lockfile', '--prod',
        '--ignore-scripts', '--config.node-linker=hoisted',
        '--config.package-import-method=copy'], { cwd: app });
    // The lockfile links happy-wire to the workspace. Replace that link with
    // the built package so the Windows archive needs no symlink support.
    const wireLink = join(cli, 'node_modules', '@slopus', 'happy-wire');
    await rm(wireLink);
    await rename(wire, wireLink);
    await Promise.all(['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'node_modules/.modules.yaml',
        'node_modules/.pnpm', 'node_modules/.pnpm-workspace-state.json'].map(path => rm(join(app, path), { recursive: true, force: true })));

    const requireFromCli = createRequire(join(cli, 'package.json'));
    await stat(requireFromCli.resolve('@slopus/happy-wire'));
    const pty = dirname(requireFromCli.resolve('node-pty/package.json'));
    const prebuilds = join(pty, 'prebuilds');
    const platformArch = `${target.platform}-${target.arch}`;
    const ptyPrebuild = join(prebuilds, platformArch);
    if (target.platform === 'win32') {
        for (const path of ['conpty.node', 'conpty_console_list.node', 'pty.node',
            'conpty/OpenConsole.exe', 'conpty/conpty.dll', 'winpty-agent.exe', 'winpty.dll']) {
            await stat(join(ptyPrebuild, path));
        }
    } else {
        await stat(join(ptyPrebuild, 'pty.node'));
        await chmod(join(ptyPrebuild, 'spawn-helper'), 0o755);
    }
    for (const name of await readdir(prebuilds)) {
        if (name !== platformArch) await rm(join(prebuilds, name), { recursive: true });
    }

    // Same runtime inputs as the package's files allowlist, with tools staged below.
    await copyFile(join(root, 'LICENSE'), join(cli, 'LICENSE'));
    const cliPackage = JSON.parse(await readFile(join(cli, 'package.json'), 'utf8'));
    for (const path of cliPackage.files) {
        if (path === 'package.json' || path === 'tools/archives') continue;
        await cp(join(cliDir, path), join(cli, path), path === 'dist' ? runtimeFiles : { recursive: true });
    }
    const unpacked = join(cli, 'tools', 'unpacked');
    await mkdir(unpacked, { recursive: true });
    for (const tool of ['difftastic', 'ripgrep']) {
        const archive = join(cliDir, 'tools', 'archives', `${tool}-${target.arch}-${target.platform}.tar.gz`);
        run('bsdtar', ['-xf', archive, '-C', unpacked]);
    }
    for (const binary of target.platform === 'win32' ? ['rg.exe', 'difft.exe'] : ['rg', 'difft']) {
        await chmod(join(unpacked, binary), 0o755);
    }
    await stat(join(unpacked, 'ripgrep.node'));
}

function matchesPin(bytes, pin) {
    if (pin.sha256) return createHash('sha256').update(bytes).digest('hex') === pin.sha256;
    if (pin.sha512) return createHash('sha512').update(bytes).digest('hex') === pin.sha512;
    return false;
}

async function pinnedDownload(pin, label) {
    const bytes = await download(pin.url, { followRedirects: true });
    if (!matchesPin(bytes, pin)) throw new Error(`${label} checksum mismatch: ${pin.url}`);
    return bytes;
}

async function removeLinks(directory) {
    for (const name of await readdir(directory)) {
        const path = join(directory, name);
        const entry = await lstat(path);
        if (entry.isSymbolicLink()) await rm(path);
        else if (entry.isDirectory()) await removeLinks(path);
    }
}

const distributionName = name => name.toLowerCase().replace(/[-_.]+/g, '-');

// Environment markers in the form wheels use here: `name op 'value'` joined by and/or. Anything else stops the build.
function markerHolds(marker, environment, extra) {
    const compare = (left, operator, right, version) => {
        if (version) {
            const [a, b] = [left, right].map(value => value.split('.').map(Number));
            const order = a[0] - b[0] || (a[1] ?? 0) - (b[1] ?? 0) || (a[2] ?? 0) - (b[2] ?? 0);
            return { '<': order < 0, '<=': order <= 0, '>': order > 0, '>=': order >= 0, '==': order === 0, '!=': order !== 0 }[operator];
        }
        return { '==': left === right, '!=': left !== right }[operator];
    };
    return marker.split(/\s+or\s+/).some(any => any.split(/\s+and\s+/).every(clause => {
        const match = /^\(?\s*([a-z_]+)\s*(<=|>=|==|!=|<|>)\s*["']([^"']*)["']\s*\)?$/.exec(clause.trim());
        if (!match) throw new Error(`Unsupported environment marker: ${marker}`);
        const [, name, operator, value] = match;
        if (name === 'extra') return compare(extra, operator, value, false);
        if (name === 'python_version' || name === 'python_full_version') return compare(environment[name], operator, value, true);
        if (!(name in environment)) throw new Error(`Unsupported environment marker: ${marker}`);
        const result = compare(environment[name], operator, value, false);
        if (result === undefined) throw new Error(`Unsupported environment marker: ${marker}`);
        return result;
    }));
}

async function stageClaudeSwap(payload, work, target) {
    // An offline PC cannot `uv tool install` claude-swap (aplus-dev-studio#6800), so the bundle carries it.
    const pin = claudeSwapPins.python[`${target.platform}-${target.arch}`];
    const folder = join(payload, 'claude-swap');
    const python = join(folder, 'python');
    const site = join(folder, 'site-packages');
    await mkdir(python, { recursive: true });
    await mkdir(site);
    const archivePath = join(work, `python-${target.platform}-${target.arch}`);
    await writeFile(archivePath, await pinnedDownload(pin, 'Python archive'));
    run('bsdtar', ['-xf', archivePath, '-C', python, '--strip-components', '1', pin.archiveRoot]);
    // Version links (bin/python3 -> python3.13) are dropped: the archives hold regular files only and the daemon
    // calls the real interpreter. Binaries are left untouched so their signatures stay valid.
    await removeLinks(python);
    await stat(join(python, pin.executable));
    if (target.platform !== 'win32') await chmod(join(python, pin.executable), 0o755);

    const packages = new Map();
    for (const wheel of claudeSwapPins.claudeSwap.wheels) {
        const name = decodeURIComponent(new URL(wheel.url).pathname.split('/').pop());
        if (!/-py3-none-any\.whl$/.test(name)) throw new Error(`Only pure-Python wheels unpack without an installer: ${name}`);
        const path = join(work, name);
        await writeFile(path, await pinnedDownload(wheel, 'Wheel'));
        const entries = execFileSync('bsdtar', ['-tf', path], { encoding: 'utf8' }).split('\n').filter(Boolean);
        if (entries.some(entry => /^[^/]+\.data\//.test(entry))) throw new Error(`Wheel with install-time data: ${name}`);
        const metadata = entries.map(entry => entry.split('/')[0]).find(top => top.endsWith('.dist-info'));
        if (!metadata) throw new Error(`Wheel without metadata: ${name}`);
        run('bsdtar', ['-xf', path, '-C', site]);
        packages.set(distributionName(metadata.replace(/-[^-]+\.dist-info$/, '')), metadata);
    }
    // Every requirement claude-swap reaches on this platform and Python must be in the bundle.
    const environment = { ...target.markers, platform_python_implementation: 'CPython', implementation_name: 'cpython',
        python_version: pin.version.split('.').slice(0, 2).join('.'), python_full_version: pin.version };
    const queue = [[distributionName(claudeSwapPins.claudeSwap.package), '']];
    const seen = new Set();
    while (queue.length) {
        const [name, extra] = queue.shift();
        if (seen.has(`${name}[${extra}]`)) continue;
        seen.add(`${name}[${extra}]`);
        const metadata = packages.get(name);
        if (!metadata) throw new Error(`The bundle lacks ${name}, which claude-swap needs on ${target.platform}`);
        for (const line of (await readFile(join(site, metadata, 'METADATA'), 'utf8')).split(/\r?\n/)) {
            const requirement = /^Requires-Dist:\s*([A-Za-z0-9._-]+)(?:\[([^\]]*)\])?[^;]*(?:;\s*(.+))?$/.exec(line);
            if (!requirement || (requirement[3] && !markerHolds(requirement[3], environment, extra))) continue;
            const dependency = distributionName(requirement[1]);
            queue.push([dependency, '']);
            for (const wanted of (requirement[2] ?? '').split(',').map(value => value.trim()).filter(Boolean)) queue.push([dependency, wanted]);
        }
    }

    await writeFile(join(folder, 'runtime.json'), JSON.stringify({
        version: claudeSwapPins.claudeSwap.version, python: `python/${pin.executable}`, sitePackages: 'site-packages', pythonVersion: pin.version,
    }, null, 2) + '\n');
    // Launchers for the fixed child scripts that run `cswap` from PATH; the daemon calls the interpreter itself.
    await mkdir(join(folder, 'bin'));
    if (target.platform === 'win32') {
        await writeFile(join(folder, 'bin', 'cswap.cmd'), [
            '@echo off',
            'setlocal DisableDelayedExpansion',
            'set "PYTHONHOME="',
            'set "PYTHONNOUSERSITE=1"',
            'set "PYTHONIOENCODING=utf-8"',
            'set "PYTHONUTF8=1"',
            'set "PYTHONPATH=%~dp0..\\site-packages"',
            `"%~dp0..\\python\\${pin.executable}" -P -m claude_swap %*`,
            'exit /b %errorlevel%',
            ''
        ].join('\r\n'), 'ascii');
    } else {
        await writeFile(join(folder, 'bin', 'cswap'), [
            '#!/bin/sh',
            'set -eu',
            'root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)',
            'unset PYTHONHOME',
            'export PYTHONNOUSERSITE=1 PYTHONIOENCODING=utf-8 PYTHONUTF8=1 PYTHONPATH="$root/site-packages"',
            `exec "$root/python/${pin.executable}" -P -m claude_swap "$@"`,
            ''
        ].join('\n'), { mode: 0o755 });
    }
    return { pythonVersion: pin.version, claudeSwapVersion: claudeSwapPins.claudeSwap.version };
}

async function stageLauncher(payload, target) {
    // NODE_USE_SYSTEM_CA also covers the daemon and workers that spawn Node directly.
    // Quiet flags keep happy.mjs from starting a second Node without our CLI flags.
    if (target.platform === 'win32') {
        await writeFile(join(payload, 'happy.cmd'), [
            '@echo off',
            'setlocal DisableDelayedExpansion',
            'set "NODE_USE_SYSTEM_CA=1"',
            'set "PATH=%~dp0node-runtime;%PATH%"',
            '"%~dp0node-runtime\\node.exe" --use-system-ca --no-warnings --no-deprecation "%~dp0app\\packages\\happy-cli\\bin\\happy.mjs" %*',
            'exit /b %errorlevel%',
            ''
        ].join('\r\n'), 'ascii');
    } else {
        await mkdir(join(payload, 'bin'));
        await writeFile(join(payload, 'bin', 'happy'), [
            '#!/bin/sh',
            'set -eu',
            // Follow links first: an installer may put a symlink to this launcher on PATH.
            'self=$0',
            'while [ -L "$self" ]; do',
            '    link=$(readlink -- "$self")',
            '    case $link in /*) self=$link ;; *) self=$(dirname -- "$self")/$link ;; esac',
            'done',
            'root=$(CDPATH= cd -- "$(dirname -- "$self")/.." && pwd)',
            'export NODE_USE_SYSTEM_CA=1',
            'export PATH="$root/node-runtime/bin:$PATH"',
            'exec "$root/node-runtime/bin/node" --use-system-ca --no-warnings --no-deprecation "$root/app/packages/happy-cli/bin/happy.mjs" "$@"',
            ''
        ].join('\n'), { mode: 0o755 });
    }
}

async function normalizeArchiveEntries(directory, parent = '') {
    const paths = [];
    for (const name of (await readdir(join(directory, parent))).sort()) {
        // pnpm creates host-specific bin links even with scripts disabled.
        if (name === '.bin' && (parent === 'node_modules' || parent.endsWith('/node_modules'))) continue;
        const path = parent ? `${parent}/${name}` : name;
        const absolute = join(directory, path);
        const entry = await lstat(absolute);
        if (!entry.isDirectory() && !entry.isFile()) throw new Error(`Unsupported bundle entry: ${path}`);
        paths.push(path);
        if (entry.isDirectory()) paths.push(...await normalizeArchiveEntries(directory, path));
        await chmod(absolute, entry.isDirectory() || entry.mode & 0o111 ? 0o755 : 0o644);
        await utimes(absolute, epoch, epoch);
    }
    return paths;
}

async function archivePayload(payload, archivePath, target) {
    const paths = await normalizeArchiveEntries(payload);
    const env = { ...process.env, COPYFILE_DISABLE: '1', TZ: 'UTC' };
    const stdio = ['pipe', 'inherit', 'inherit'];
    if (target.extension === 'zip') {
        // libarchive writes ctime to ZIP extra fields. Info-ZIP -X omits them.
        if (paths.some(path => /[\r\n]/.test(path))) throw new Error('ZIP input paths must fit on one line');
        run('zip', ['-X', '-q', '-9', archivePath, '-@'], {
            cwd: payload, input: paths.join('\n') + '\n', stdio, env
        });
        return;
    }
    run('bsdtar', ['-czf', archivePath, '--format', 'paxr', '--options', 'gzip:!timestamp',
        '--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root', '--no-acls', '--no-xattrs',
        '--no-fflags', '--no-recursion', '-C', payload, '--null', '-T', '-'], {
        input: paths.join('\0') + '\0', stdio, env
    });
}

async function sha256(path) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

// The archive name carries only the version, so its contents must come from a committed tree.
// Build outputs (made by the build step below) are the only untracked files allowed in.
const buildOutputs = new Set(['dist', 'browser-extension', 'package.json', 'tools/archives']);

async function sourceCommit(allowDirty) {
    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const { files } = JSON.parse(await readFile(join(cliDir, 'package.json'), 'utf8'));
    const copied = files.filter(path => !buildOutputs.has(path)).map(path => `${cliPath}/${path}`);
    const dirty = [
        git(['status', '--porcelain', '--untracked-files=all', '--', 'LICENSE', 'package.json', 'pnpm-lock.yaml', cliPath, wirePath]),
        git(['ls-files', '--others', '--ignored', '--exclude-standard', '--', ...copied, `${wirePath}/README.md`]),
    ].filter(Boolean).join('\n');
    if (dirty && !allowDirty) {
        throw new Error(`Uncommitted or ignored files would enter the bundle (pass --allow-dirty for a local test build):\n${dirty}`);
    }
    return git(['rev-parse', 'HEAD']) + (dirty ? '-dirty' : '');
}

async function build(output, allowDirty) {
    const commit = await sourceCommit(allowDirty);
    await mkdir(output, { recursive: true });
    const work = await mkdtemp(join(output, '.enterprise-bundle-'));
    try {
        const checksums = await signedChecksums();
        run('corepack', ['pnpm', '--filter', '@slopus/happy-wire', 'run', 'build'], { cwd: root });
        run('corepack', ['pnpm', '--filter', '@buzzni/happy-cli', 'run', 'build'], { cwd: root });
        const { version } = JSON.parse(await readFile(join(cliDir, 'package.json'), 'utf8'));
        const bundles = [];
        for (const target of targets) {
            const { platform, arch, extension } = target;
            const payload = join(work, `${platform}-${arch}`);
            const file = `saycode-cli-${version}-${platform}-${arch}.${extension}`;
            const archivePath = join(work, file);
            await mkdir(payload);
            await stageNode(payload, work, target, checksums);
            await stageApplication(payload, target);
            const tokenRuntime = await stageClaudeSwap(payload, work, target);
            await stageLauncher(payload, target);
            await archivePayload(payload, archivePath, target);
            bundles.push({ file, sha256: await sha256(archivePath), version, platform, arch, nodeVersion, ...tokenRuntime });
        }
        for (const { file, sha256: digest } of bundles) {
            const destination = join(output, file);
            try {
                await link(join(work, file), destination);
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                if (await sha256(destination) !== digest) {
                    throw new Error(`Different archive already exists: ${destination}. Use a new output directory.`);
                }
            }
        }
        const manifest = 'cli-bundles.json';
        await writeFile(join(work, manifest), JSON.stringify({ schemaVersion: 1, sourceCommit: commit, bundles }, null, 2) + '\n');
        await rename(join(work, manifest), join(output, manifest));
        console.log(`Wrote ${join(output, manifest)}`);
    } finally {
        await rm(work, { recursive: true, force: true });
    }
}

try {
    const { values } = parseArgs({ options: { out: { type: 'string' }, 'allow-dirty': { type: 'boolean' } } });
    if (!values.out) throw new Error('Usage: node scripts/build-enterprise-bundle.mjs --out <directory> [--allow-dirty]');
    if (!['darwin', 'linux'].includes(process.platform)) throw new Error('Build on macOS or Linux with bsdtar and Info-ZIP');
    await build(resolve(values.out), values['allow-dirty'] === true);
} catch (error) {
    console.error(error);
    process.exitCode = 1;
}
