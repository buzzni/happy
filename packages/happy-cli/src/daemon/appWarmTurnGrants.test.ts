import { describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { APP_WARM_LAUNCH_FD_ENV, appWarmLaunchPipe, createAppWarmTurnGrants, newAppWarmLaunchToken } from './appWarmTurnGrants';

const envelope = 'sealed-turn-grant';

function grants(consume = vi.fn((_envelope: string, _context: { projectId: string | null }) => ({ ok: true as const, grant: 'end-user-grant' }))) {
    const registry = createAppWarmTurnGrants({ consume });
    const launchToken = newAppWarmLaunchToken();
    registry.register('warm-session', { launchToken, projectId: 'project-1' });
    return { registry, consume, launchToken };
}

describe('app warm turn grants (specs/agent-app-session-prewarm D7)', () => {
    it('opens the turn envelope for the warm session it was spawned for and hands the grant out once', () => {
        const { registry, consume, launchToken } = grants();

        expect(registry.take('warm-session', launchToken)).toEqual({ status: 'pending' });
        expect(registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope })).toEqual({ ok: true });
        expect(consume).toHaveBeenCalledWith(envelope, { projectId: 'project-1' });

        expect(registry.take('warm-session', launchToken)).toEqual({ status: 'granted', grant: 'end-user-grant' });
        expect(registry.take('warm-session', launchToken)).toEqual({ status: 'refused' });
    });

    it('refuses a session this daemon did not spawn warm, before opening anything', () => {
        const { registry, consume } = grants();

        expect(registry.deliver({ sessionId: 'other-session', mcpCallerGrantEnvelope: envelope })).toEqual({ ok: false, reason: 'not-a-warm-session' });
        expect(consume).not.toHaveBeenCalled();
    });

    it('takes one turn grant per session: a second delivery is refused, also once the first was taken', () => {
        const { registry, launchToken } = grants();
        registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope });

        expect(registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: 'another' })).toEqual({ ok: false, reason: 'turn-already-started' });
        registry.take('warm-session', launchToken);
        expect(registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: 'another' })).toEqual({ ok: false, reason: 'turn-already-started' });
    });

    it('passes on the envelope consumer refusal and keeps waiting for a valid grant', () => {
        const consume = vi.fn()
            .mockReturnValueOnce({ ok: false as const, reason: 'replayed' as const })
            .mockReturnValueOnce({ ok: true as const, grant: 'end-user-grant' });
        const { registry, launchToken } = grants(consume);

        expect(registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope })).toEqual({ ok: false, reason: 'replayed' });
        expect(registry.take('warm-session', launchToken)).toEqual({ status: 'pending' });
        expect(registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope })).toEqual({ ok: true });
    });

    it('hands the grant only to the launch that holds this session capability', () => {
        const { registry, launchToken } = grants();
        const other = { launchToken: newAppWarmLaunchToken() };
        registry.register('other-warm-session', { launchToken: other.launchToken, projectId: 'project-1' });
        registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope });

        expect(registry.take('warm-session', other.launchToken)).toEqual({ status: 'refused' });
        expect(registry.take('warm-session', '')).toEqual({ status: 'refused' });
        expect(registry.take('unknown-session', launchToken)).toEqual({ status: 'refused' });
        expect(registry.take('warm-session', launchToken)).toEqual({ status: 'granted', grant: 'end-user-grant' });
    });

    it('forgets a session that ended', () => {
        const { registry, launchToken } = grants();
        registry.forget('warm-session');

        expect(registry.deliver({ sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope })).toEqual({ ok: false, reason: 'not-a-warm-session' });
        expect(registry.take('warm-session', launchToken)).toEqual({ status: 'refused' });
    });

    it.each([
        ['not an object', 'x'],
        ['a missing envelope', { sessionId: 'warm-session' }],
        ['an extra field', { sessionId: 'warm-session', mcpCallerGrantEnvelope: envelope, meta: {} }],
        ['an empty session id', { sessionId: '', mcpCallerGrantEnvelope: envelope }],
    ])('refuses %s', (_label, params) => {
        const { registry } = grants();

        expect(registry.deliver(params)).toEqual({ ok: false, reason: 'invalid-request' });
    });
});

// Review 2026-11-30 #1 — /proc/<pid>/environ of a same-UID process outlives `delete process.env.X`. The launch
// capability goes down a pipe only that child inherits, read once and closed; its environment names a descriptor.
describe('app warm launch pipe', () => {
    it('hands the spawned child its capability on a private pipe and never in its environment', async () => {
        const launchToken = newAppWarmLaunchToken();
        const pipe = appWarmLaunchPipe(launchToken);
        const { stdio, environment } = pipe.stdio(['ignore', 'pipe', 'inherit']);
        const script = `const fs = require('fs');
            const fd = Number(process.env.${APP_WARM_LAUNCH_FD_ENV});
            const chunks = []; const buffer = Buffer.alloc(256); let n;
            while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) chunks.push(Buffer.from(buffer.subarray(0, n)));
            fs.closeSync(fd);
            process.stdout.write(JSON.stringify({ token: Buffer.concat(chunks).toString(), environ: JSON.stringify(process.env) }));`;
        const child = spawn(process.execPath, ['-e', script], { stdio, env: { ...process.env, ...environment } });
        pipe.attach(child);
        let out = '';
        child.stdout!.on('data', (chunk) => { out += chunk; });
        await new Promise((resolve) => child.once('exit', resolve));

        const seen = JSON.parse(out) as { token: string; environ: string };
        expect(seen.token).toBe(launchToken);
        expect(seen.environ).not.toContain(launchToken);
        expect(Object.values(environment)).toEqual([String((stdio as unknown[]).length - 1)]);
    });

    it('refuses a launch whose pipe could not be set up rather than start a session nobody can give its turn', () => {
        const pipe = appWarmLaunchPipe(newAppWarmLaunchToken());
        pipe.stdio('ignore');

        expect(() => pipe.attach({ stdio: [null, null, null] } as never)).toThrow(/launch pipe/);
    });
});
