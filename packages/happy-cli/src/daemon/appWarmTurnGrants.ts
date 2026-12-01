/**
 * aplus-dev-studio specs/agent-app-session-prewarm D7 — the end user's MCP caller grant for a warm app session's turn.
 *
 * A warm session is spawned before its turn with a caller grant that names no end user. The turn's grant is sealed
 * to this machine, so only the daemon can open it: the platform sends it with the machine RPC `app-warm-turn`, the
 * daemon opens it with the spawn's envelope consumer (machine key, replay protection, machine and project checks)
 * and keeps it for that one session, and the session takes it from the control server when its first message comes.
 *
 * The take is authorised by a capability this daemon minted for that one launch and handed to it at spawn, the way
 * a managed child proves which launch reports (launch/managedReportCredential.ts). The daemon-wide control bearer
 * does not suffice: every session's tools on this host can read it, and with it any of them could take another
 * session's end-user grant. The capability goes down a pipe only that child inherits (`appWarmLaunchPipe`), never in
 * its environment: `/proc/<pid>/environ` keeps the start environment for any same-UID reader after the child
 * deletes the variable.
 *
 * Message `meta` never carries the grant: organization members can open a session's messages with the company key.
 */
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Writable } from 'node:stream';
import { logger } from '@/ui/logger';
import type { McpCallerGrantEnvelopeResult } from './mcpCallerGrantEnvelope';

export const APP_WARM_TURN_METHOD = 'app-warm-turn';

/** Names the inherited pipe that carries the launch capability; the value is only a descriptor number. */
export const APP_WARM_LAUNCH_FD_ENV = 'HAPPY_APP_WARM_LAUNCH_FD';

export type AppWarmTurnDelivery =
    | { ok: true }
    | { ok: false; reason: 'invalid-request' | 'not-a-warm-session' | 'turn-already-started' | Extract<McpCallerGrantEnvelopeResult, { ok: false }>['reason'] };

export type AppWarmTurnTake =
    | { status: 'granted'; grant: string }
    | { status: 'pending' }
    | { status: 'refused' };

type WarmSession = {
    launchDigest: Buffer;
    projectId: string | null;
    grant: string | null;
    /** A grant was delivered: the session is no longer waiting for its first turn. */
    started: boolean;
    taken: boolean;
};

const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;

const digest = (value: string) => createHash('sha256').update(value).digest();

export function newAppWarmLaunchToken(): string {
    return randomBytes(32).toString('base64url');
}

/**
 * One more private pipe on the spawn's stdio, the way the owner contact capability travels
 * (agentCallerLaunches.ts): `stdio` adds it and names its descriptor, `attach` writes the capability once and ends it.
 * A child that did not get the pipe is refused: it would start a warm session that can never take its turn.
 */
export function appWarmLaunchPipe(launchToken: string) {
    let index = -1;
    return {
        stdio(base: StdioOptions): { stdio: StdioOptions; environment: Record<string, string> } {
            const list = Array.isArray(base) ? [...base] : [base, base, base];
            while (list.length < 3) list.push('ignore');
            index = list.length;
            list.push('pipe');
            return { stdio: list, environment: { [APP_WARM_LAUNCH_FD_ENV]: String(index) } };
        },
        attach(child: Pick<ChildProcess, 'stdio'>): void {
            const pipe = child.stdio[index] as Writable | null | undefined;
            if (index < 3 || !pipe) throw new Error('App warm launch pipe is missing');
            pipe.on('error', (error) => logger.warn(`[app-warm] Launch pipe failed: ${error.name}`));
            pipe.end(launchToken);
        },
    };
}

export function createAppWarmTurnGrants(deps: {
    consume: (envelope: string, context: { projectId: string | null }) => McpCallerGrantEnvelopeResult;
}) {
    const sessions = new Map<string, WarmSession>();

    return {
        /** After the spawn succeeded: the session id exists only now. */
        register(sessionId: string, launch: { launchToken: string; projectId: string | null }): void {
            sessions.set(sessionId, { launchDigest: digest(launch.launchToken), projectId: launch.projectId, grant: null, started: false, taken: false });
        },

        /** The machine RPC. Refuses before opening anything unless the session is warm and still waiting. */
        deliver(params: unknown): AppWarmTurnDelivery {
            if (typeof params !== 'object' || params === null || Array.isArray(params)) return { ok: false, reason: 'invalid-request' };
            const record = params as Record<string, unknown>;
            if (Object.keys(record).some(key => key !== 'sessionId' && key !== 'mcpCallerGrantEnvelope')) return { ok: false, reason: 'invalid-request' };
            const { sessionId, mcpCallerGrantEnvelope } = record;
            if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof mcpCallerGrantEnvelope !== 'string' || !mcpCallerGrantEnvelope) {
                return { ok: false, reason: 'invalid-request' };
            }
            const session = sessions.get(sessionId);
            if (!session) return { ok: false, reason: 'not-a-warm-session' };
            if (session.started) return { ok: false, reason: 'turn-already-started' };
            const opened = deps.consume(mcpCallerGrantEnvelope, { projectId: session.projectId });
            if (!opened.ok) return opened;
            session.grant = opened.grant;
            session.started = true;
            return { ok: true };
        },

        /** The session's own control call. Once granted, never again; anything but its own launch is refused. */
        take(sessionId: string, launchToken: string): AppWarmTurnTake {
            const session = sessions.get(sessionId);
            if (!session || session.taken || !timingSafeEqual(session.launchDigest, digest(launchToken))) return { status: 'refused' };
            if (session.grant === null) return { status: 'pending' };
            const grant = session.grant;
            session.grant = null;
            session.taken = true;
            return { status: 'granted', grant };
        },

        forget(sessionId: string): void {
            sessions.delete(sessionId);
        },
    };
}

export type AppWarmTurnGrants = ReturnType<typeof createAppWarmTurnGrants>;
