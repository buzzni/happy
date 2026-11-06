import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { preparePiiChildBootstrap, PII_CHILD_FD } from './piiChildBootstrap';

it.each(['accepted', 'session', 'directory', 'agent'])('binds the inherited descriptor to its actual child: %s', async variant => {
    const cwd = process.cwd();
    const launch = preparePiiChildBootstrap({ version: 1, mode: 'host-masking', sessionId: 's', projectId: 'project', providerId: 'p',
        agent: 'codex', directory: cwd, stateRoot: cwd, state: 'create' });
    const script = `const {consumePiiChildBootstrap}=require('./src/daemon/piiChildBootstrap.ts');
        consumePiiChildBootstrap(process.env,${JSON.stringify({ sessionId: variant === 'session' ? 'other' : 's',
            agent: variant === 'agent' ? 'claude' : 'codex', directory: variant === 'directory' ? '/' : cwd })})
        .then(value=>{if(process.env.${PII_CHILD_FD})throw Error('marker retained'); console.log(value.mode);})
        .catch(()=>{process.exitCode=23});`;
    const child = spawn(process.execPath, ['--require', 'tsx/cjs', '-e', script], {
        cwd, env: { ...process.env, ...launch.environment }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe'],
    });
    let output = ''; child.stdout!.on('data', data => { output += data; });
    const exited = new Promise<number | null>((done, fail) => { child.once('exit', done); child.once('error', fail); });
    launch.attach(child);
    expect(() => launch.attach(child)).toThrow('pii-bootstrap-unavailable');
    expect(await exited).toBe(variant === 'accepted' ? 0 : 23);
    expect(output.trim()).toBe(variant === 'accepted' ? 'host-masking' : '');
});
