import { close, read } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import { z } from 'zod';

export const PII_CHILD_FD = 'HAPPY_PII_CHILD_FD';
const id = z.string().min(1).max(256);
const path = z.string().min(1).max(4096).refine(isAbsolute);
const schema = z.object({ version: z.literal(1), mode: z.literal('host-masking'),
    sessionId: id, projectId: id, providerId: id, agent: z.enum(['claude', 'codex']), directory: path,
    stateRoot: path, state: z.enum(['create', 'resume', 'fork']),
    fork: z.object({ sourceSessionId: id, sourceProviderId: id, sourceNativeId: z.string().uuid() }).strict().optional(),
    oauth: z.object({ route: z.literal('codex-chatgpt'), subject: z.string().regex(/^[\x21-\x7e]{1,256}$/), accessToken: z.string().regex(/^[\x21-\x7e]{1,8192}$/),
        accountId: z.string().regex(/^[\x21-\x7e]{1,256}$/), expiresAt: z.number().int().positive() }).strict().optional(),
}).strict().refine(value => !value.oauth || value.agent === 'codex')
    .refine(value => (value.state === 'fork') === !!value.fork)
    .refine(value => !value.fork || value.fork.sourceSessionId !== value.sessionId
        && value.fork.sourceProviderId === `${value.agent}:${value.fork.sourceSessionId}`
        && value.providerId === `${value.agent}:${value.sessionId}`);
export type PiiChildLaunch = z.infer<typeof schema>;
const limit = 16384;

/** Normalize before channel signing; reject oversized private payloads on both ends. */
export function parsePiiChildLaunch(input: unknown): PiiChildLaunch {
    try {
        const value = schema.parse(input);
        if (Buffer.byteLength(JSON.stringify(value)) > limit) throw new Error();
        return value;
    } catch { throw new Error('pii-bootstrap-unavailable'); }
}

/** The caller must obtain this descriptor from verified owned-spawn state, never RPC input.
 * Descriptor 4 is a one-use inherited pipe, not an environment-carried protection claim.
 */
export function preparePiiChildBootstrap(input: PiiChildLaunch) {
    const value = parsePiiChildLaunch(input);
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > limit) throw new Error('pii-bootstrap-unavailable');
    let attached = false;
    return {
        environment: { [PII_CHILD_FD]: '4' },
        attach(child: ChildProcess) {
            if (attached || !child.pid) throw new Error('pii-bootstrap-unavailable');
            attached = true;
            const pipe = child.stdio[4] as Writable | null;
            if (!pipe || typeof pipe.end !== 'function') throw new Error('pii-bootstrap-unavailable');
            // A failed handoff must never leave a child running without its execution binding.
            pipe.once('error', () => { try { child.kill(); } catch { /* Parent launch owner observes exit. */ } });
            pipe.end(bytes, () => bytes.fill(0));
        },
    };
}

/** Read before provider startup, clear the environment marker and close the fd on every path. */
export async function consumePiiChildBootstrap(env: NodeJS.ProcessEnv, expected: {
    sessionId?: string; agent: 'claude' | 'codex'; directory: string;
}, controlPayload?: unknown): Promise<PiiChildLaunch | undefined> {
    const fd = env[PII_CHILD_FD]; delete env[PII_CHILD_FD];
    if (fd === undefined && controlPayload === undefined) return undefined;
    if (fd === 'control') {
        try { return bind(parsePiiChildLaunch(controlPayload)); }
        catch { throw new Error('pii-bootstrap-unavailable'); }
    }
    if (controlPayload !== undefined) throw new Error('pii-bootstrap-unavailable');
    if (fd !== '4') throw new Error('pii-bootstrap-unavailable');
    function bind(value: PiiChildLaunch) {
        if (value.sessionId !== expected.sessionId || value.agent !== expected.agent
            || resolve(value.directory) !== resolve(expected.directory)) throw new Error('pii-bootstrap-unavailable');
        return value;
    }
    const chunks: Buffer[] = []; let size = 0;
    try {
        for (;;) {
            const buffer = Buffer.alloc(limit + 1);
            const count = await new Promise<number>((done, fail) => read(4, buffer, 0, buffer.length, null,
                (error, count) => error ? fail(error) : done(count)));
            if (!count) break;
            size += count;
            if (size > limit) throw new Error();
            chunks.push(buffer.subarray(0, count));
        }
        return bind(parsePiiChildLaunch(JSON.parse(Buffer.concat(chunks).toString())));
    } catch { throw new Error('pii-bootstrap-unavailable'); }
    finally {
        chunks.forEach(chunk => chunk.fill(0));
        await new Promise<void>(done => close(4, () => done()));
    }
}
