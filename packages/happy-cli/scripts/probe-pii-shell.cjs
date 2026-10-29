/** Run with a separately bundled shellTools CJS module and, on Windows, the native Job helper. */
const { resolve, join } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtemp, mkdir, readdir, rm, realpath } = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
async function main() {
    if (!process.argv[2]) throw new Error('Usage: node probe-pii-shell.cjs <shellTools.cjs> [Windows helper.exe]');
    const { createPiiShellTool } = require(resolve(process.argv[2]));
    const windows = process.platform === 'win32';
    const helper = process.argv[3] && resolve(process.argv[3]);
    if (windows && !helper) throw new Error('Windows requires a native Job helper');
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pii-shell-probe-')));
    const checks = { platform: process.platform, node: process.version };
    try {
        const cwd = join(root, 'work'); await mkdir(cwd); await mkdir(join(cwd, 'nested'));
        const options = { kind: windows ? 'powershell' : 'bash', executable: windows ? 'powershell.exe' : '/bin/bash', cwd,
            privateRoot: join(root, 'private'), sandbox: 'disabled',
            environment: { ...process.env, anthropic_api_key: 'synthetic-provider-key', HTTPS_PROXY: 'http://original.invalid:3128' },
            ...(helper ? { windowsLauncher: { helperPath: helper, helperSha256: createHash('sha256').update(readFileSync(helper)).digest('hex') } } : {}) };
        const tool = createPiiShellTool(options);
        const run = async command => {
            const result = await tool.start({ command }, new AbortController().signal).result;
            assert.equal(result.isError, false, 'shell command failed'); return JSON.parse(result.content[0].text);
        };
        const first = await run(windows
            ? 'Set-Location nested; Write-Output "한글:$env:HTTPS_PROXY"; if ($env:anthropic_api_key) {throw "credential inherited"}'
            : 'cd nested; printf "한글:%s" "$HTTPS_PROXY"; test -z "$anthropic_api_key"');
        assert.equal(first.output.trim(), '한글:http://original.invalid:3128'); checks.unicodeProxyCredential = true;
        const second = await run(windows ? 'Write-Output $PWD.ProviderPath' : 'pwd');
        assert.equal(second.output.trim(), join(cwd, 'nested')); checks.cwd = true;
        const controller = new AbortController();
        const running = tool.start({ command: windows ? 'Start-Sleep -Seconds 30' : 'sleep 30' }, controller.signal);
        await new Promise(resolve => setTimeout(resolve, 2500)); controller.abort();
        await running.result.catch(() => {}); assert.equal(await running.stop(), true); checks.cancel = true;
        await run(windows ? 'Write-Output resumed' : 'printf resumed'); checks.reuse = true;
        const broken = createPiiShellTool({ ...options, executable: 'pii-nonexistent-synthetic-shell' });
        const failed = broken.start({ command: 'synthetic' }, new AbortController().signal);
        assert.equal((await failed.result).isError, true); assert.equal(await failed.stop(), true); checks.launchFailureStopped = true;
        assert.deepEqual(await readdir(join(root, 'private')), []); checks.privateCleanup = true;
    } finally { await rm(root, { recursive: true, force: true }); }
    console.log(JSON.stringify(checks));
}
main().catch(() => { console.error('pii-shell-probe-failed'); process.exitCode = 1; });
