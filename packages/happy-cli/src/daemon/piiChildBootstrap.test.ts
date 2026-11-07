import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { preparePiiChildBootstrap, consumePiiChildBootstrap, PII_CHILD_FD } from './piiChildBootstrap';

it.each(['accepted', 'missing', 'marker', 'session'])('requires the reserved channel and actual child identity: %s', async variant => {
    const value = { version: 1, mode: 'host-masking', sessionId: 's', projectId: 'project', providerId: 'p',
        agent: 'codex', directory: process.cwd(), stateRoot: process.cwd(), state: 'create' };
    const env: NodeJS.ProcessEnv = variant === 'marker' ? {} : { [PII_CHILD_FD]: 'control' };
    const result = consumePiiChildBootstrap(env, { sessionId: variant === 'session' ? 'other' : 's', agent: 'codex', directory: process.cwd() }, variant === 'missing' ? undefined : value);
    if (variant === 'accepted') expect(await result).toEqual(value);
    else await expect(result).rejects.toThrow('pii-bootstrap-unavailable');
    expect(env[PII_CHILD_FD]).toBeUndefined();
});

it.each(['accepted', 'oauth', 'session', 'directory', 'agent'])('binds the inherited descriptor to its actual child: %s', async variant => {
    const cwd = process.cwd();
    const launch = preparePiiChildBootstrap({ version: 1, mode: 'host-masking', sessionId: 's', projectId: 'project', providerId: 'p',
        agent: 'codex', directory: cwd, stateRoot: cwd, state: 'create',
        ...(variant === 'oauth' ? { oauth: { route: 'codex-chatgpt' as const, subject: 'synthetic-user', accessToken: 'synthetic-private-token', accountId: 'account', expiresAt: Date.now() + 60000 } } : {}) });
    const script = `const {consumePiiChildBootstrap}=require('./src/daemon/piiChildBootstrap.ts');
        consumePiiChildBootstrap(process.env,${JSON.stringify({ sessionId: variant === 'session' ? 'other' : 's',
            agent: variant === 'agent' ? 'claude' : 'codex', directory: variant === 'directory' ? '/' : cwd })})
        .then(value=>{if(process.env.${PII_CHILD_FD})throw Error('marker retained'); if(${JSON.stringify(variant)}==='oauth' && value.oauth.accessToken!=='synthetic-private-token')throw Error('private auth missing'); console.log(value.mode);})
        .catch(()=>{process.exitCode=23});`;
    const child = spawn(process.execPath, ['--require', 'tsx/cjs', '-e', script], {
        cwd, env: { ...process.env, ...launch.environment }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'pipe'],
    });
    let output = ''; child.stdout!.on('data', data => { output += data; });
    const exited = new Promise<number | null>((done, fail) => { child.once('exit', done); child.once('error', fail); });
    launch.attach(child);
    expect(() => launch.attach(child)).toThrow('pii-bootstrap-unavailable');
    expect(await exited).toBe(['accepted', 'oauth'].includes(variant) ? 0 : 23);
    expect(output.trim()).toBe(['accepted', 'oauth'].includes(variant) ? 'host-masking' : '');
});

it('accepts only a complete private fork descriptor bound to its source and target', async () => {
 const base={version:1,mode:'host-masking',sessionId:'child',projectId:'project',providerId:'codex:child',agent:'codex',directory:process.cwd(),stateRoot:process.cwd(),state:'fork',
  fork:{sourceSessionId:'parent',sourceProviderId:'codex:parent',sourceNativeId:'11111111-1111-4111-8111-111111111111'}};
 const read=(value:unknown)=>consumePiiChildBootstrap({[PII_CHILD_FD]:'control'},{sessionId:'child',agent:'codex',directory:process.cwd()},value);
 expect(await read(base)).toEqual(base);
 for(const value of [{...base,fork:undefined},{...base,state:'resume'},{...base,fork:{...base.fork,sourceSessionId:'child'}},{...base,fork:{...base.fork,sourceProviderId:'codex:other'}}])await expect(read(value)).rejects.toThrow('pii-bootstrap-unavailable');
});
