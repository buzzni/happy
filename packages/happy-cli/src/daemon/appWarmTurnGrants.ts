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
 * session's end-user grant.
 *
 * Message `meta` never carries the grant: organization members can open a session's messages with the company key.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { McpCallerGrantEnvelopeResult } from './mcpCallerGrantEnvelope';

export const APP_WARM_TURN_METHOD = 'app-warm-turn';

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
