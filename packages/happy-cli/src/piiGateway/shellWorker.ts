/** Private child program: commands arrive in a private file, never argv or diagnostics. */
export const PII_SHELL_WORKER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pipeMode = process.argv[1] === '--pii-stdio';
const inputPath = process.argv[2];
const item = JSON.parse(fs.readFileSync(pipeMode ? 0 : inputPath, 'utf8'));
const root = pipeMode ? '/tmp' : path.dirname(inputPath);
if(pipeMode){if(item.kind!=='bash')process.exit(1);for(const key of Object.keys(process.env))if(/^(ANTHROPIC_|OPENAI_|CLAUDE_CODE_OAUTH_TOKEN$|CLAUDE_CONFIG_DIR$|SAYCODE_PROVIDER_)/i.test(key))delete process.env[key];}
const statePath = path.join(root, 'cwd.txt');
const limit = 64 * 1024;
const chunks = []; let bytes = 0, clipped = false, state = '';
const capture = chunk => {
    const value = Buffer.from(chunk); const remaining = Math.max(0, limit - bytes);
    if (remaining) chunks.push(value.subarray(0, remaining)); bytes += value.length;
    if (bytes > limit) clipped = true;
};
let child;
if (item.kind === 'bash') {
    child = spawn(item.executable, ['--noprofile', '--norc', '-s'], { cwd: item.cwd, env: process.env, stdio: ['pipe','pipe','pipe','pipe'] });
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', chunk => { state += chunk.toString('utf8'); if (state.length > 32768) child.kill(); });
    child.stdin.on('error', () => {});
    child.stdin.end("trap 'printf \"%s\\0%s\" \"$?\" \"$PWD\" >&3' EXIT\n" + item.command + '\n');
} else {
    const quoted = "'" + statePath.replace(/'/g, "''") + "'";
    const script = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)\n$global:LASTEXITCODE=0\ntry {\n'
        + item.command + '\n$piiOk=$?; $piiExit=$LASTEXITCODE; if (!$piiOk -and $piiExit -eq 0) {$piiExit=1}\n'
        + '} finally {[IO.File]::WriteAllText(' + quoted + ', $PWD.ProviderPath)}\nexit $piiExit\n';
    child = spawn(item.executable, ['-NoLogo','-NoProfile','-NonInteractive','-Command',
        '[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false); & ([scriptblock]::Create([Console]::In.ReadToEnd()))'],
        {cwd:item.cwd,env:process.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
    child.stdin.on('error', () => {});
    child.stdin.end(script);

}
child.stdout.on('data', capture); child.stderr.on('data', capture);
child.once('error', () => { process.exitCode=1; });
child.once('close', (code, signal) => {
    if (signal || code === null) {process.exitCode=1; return;}
    const cwd = item.kind === 'bash' ? state.slice(state.indexOf('\0') + 1) : fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
    if (!cwd || (item.kind === 'bash' && !state.includes('\0'))) {process.exitCode=1; return;}
    const result=JSON.stringify({exitCode:code,cwd,output:Buffer.concat(chunks).toString('utf8'),clipped});
    if(pipeMode)process.stdout.end(result);else fs.writeFileSync(path.join(root,'result.json'), result, {mode:0o600});
});
`;
