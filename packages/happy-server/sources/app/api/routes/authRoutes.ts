import { activeRelayBinding, bindRelayAccount, enterpriseRelayEnabled, hashRelayRequest, verifyRelayProof } from "@/app/auth/enterpriseRelayAccess";
import { z } from "zod";
import { createHash } from "node:crypto";
import { type Fastify } from "../types";
import * as privacyKit from "privacy-kit";
import { db } from "@/storage/db";
import { auth } from "@/app/auth/auth";
import { requireAccountPrincipal } from "@/app/api/utils/enableAuthentication";
import type { ControlAssertionVerifier } from "@/app/managed/managedControlAssertion";
import { log } from "@/utils/log";
import {
    AUTH_FIELD_MAX_LENGTH,
    createRateLimiter,
    createReplayGuard,
    createUsedPairings,
    keyFingerprint,
    readSelfHostAuthPolicy,
    type SelfHostAuthPolicy,
} from "@/app/auth/selfHostAuthPolicy";

const AUTH_LIMITS = {
    ip: { limit: 30, windowMs: 60_000 },
    key: { limit: 20, windowMs: 60_000 },
    global: { limit: 600, windowMs: 60_000 },
    // A machine re-checks its own pending pairing code about once a second until the owner
    // approves it (Desktop specs/headless-standalone-server R29); only that has its own budget.
    poll: { limit: 120, windowMs: 60_000 },
};

/**
 * Decodes a client-supplied base64 field without letting a malformed value become a 500.
 * Keeps privacy-kit's accepted spellings (padding is optional).
 */
function decodeAuthField(value: string): ReturnType<typeof privacyKit.decodeBase64> | null {
    try {
        return privacyKit.decodeBase64(value);
    } catch {
        return null;
    }
}

const SIGN_PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

export function authRoutes(app: Fastify, options: {
    policy?: SelfHostAuthPolicy;
    now?: () => number;
    workMachineIngressVerifier?: ControlAssertionVerifier;
} = {}) {
    // Read once at registration so a broken self-host config fails startup instead of serving open sign-up.
    const policy = options.policy ?? readSelfHostAuthPolicy(process.env);
    const now = options.now ?? Date.now;
    const replayGuard = createReplayGuard(policy.pairingTtlMs);
    const usedPairings = createUsedPairings();
    const limiter = createRateLimiter(AUTH_LIMITS);
    // Classification itself reads the database. Bound that work before looking up a key,
    // allowing an initial request plus the pending-poll budget in the same window.
    const pairingIngressLimiter = createRateLimiter({
        ip: { ...AUTH_LIMITS.ip, limit: AUTH_LIMITS.ip.limit + AUTH_LIMITS.poll.limit },
        key: { ...AUTH_LIMITS.poll, limit: AUTH_LIMITS.poll.limit + 1 },
        global: AUTH_LIMITS.global,
    });
    const clientAddress = (request: any): string => {
        const forwarded = policy.trustProxy ? String(request.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
        return forwarded || request.socket?.remoteAddress || 'unknown';
    };
    /** Self-host only: true when answered with 400/429. After ingress, pending codes use only `poll`. */
    const refuseUnauthenticated = (request: any, reply: any, fields: Record<string, unknown>, pendingPollKey: string | null = null): boolean => {
        if (!policy.hardened) return false;
        for (const [name, value] of Object.entries(fields)) {
            const max = AUTH_FIELD_MAX_LENGTH[name as keyof typeof AUTH_FIELD_MAX_LENGTH];
            if (typeof value === 'string' && max !== undefined && value.length > max) {
                reply.code(400).send({ error: 'Field too long' });
                return true;
            }
        }
        const at = now();
        const waits = pendingPollKey !== null ? [limiter('poll', pendingPollKey, at)] : [
            limiter('ip', clientAddress(request), at),
            limiter('global', 'all', at),
            typeof fields.publicKey === 'string' ? limiter('key', fields.publicKey, at) : 0,
        ];
        const wait = Math.max(...waits);
        if (wait > 0) {
            reply.code(429).header('Retry-After', String(wait)).send({ error: 'Too many requests' });
            return true;
        }
        return false;
    };
    const refusePairingIngress = (request: any, reply: any, publicKeyField: string): boolean => {
        if (!policy.hardened || publicKeyField.length > AUTH_FIELD_MAX_LENGTH.publicKey) return false;
        const publicKey = decodeAuthField(publicKeyField);
        if (!publicKey) return false; // Malformed fields cannot trigger a classification lookup.
        const at = now();
        const wait = Math.max(
            pairingIngressLimiter('ip', clientAddress(request), at),
            pairingIngressLimiter('key', privacyKit.encodeHex(publicKey), at),
            pairingIngressLimiter('global', 'all', at),
        );
        if (wait > 0) {
            reply.code(429).header('Retry-After', String(wait)).send({ error: 'Too many requests' });
            return true;
        }
        return false;
    };
    const pairingExpired = (row: { createdAt: Date }) => policy.hardened && now() - row.createdAt.getTime() > policy.pairingTtlMs;
    /** Self-host only: canonical key of an unanswered, unexpired pairing request. */
    const isPendingPairing = async (table: 'terminal' | 'account', publicKeyField: unknown): Promise<string | null> => {
        if (!policy.hardened || typeof publicKeyField !== 'string' || publicKeyField.length > AUTH_FIELD_MAX_LENGTH.publicKey) return null;
        const publicKey = decodeAuthField(publicKeyField);
        if (!publicKey) return null;
        const publicKeyHex = privacyKit.encodeHex(publicKey);
        const where = { where: { publicKey: publicKeyHex } };
        const row = table === 'terminal' ? await db.terminalAuthRequest.findUnique(where) : await db.accountAuthRequest.findUnique(where);
        return row && !row.response && !pairingExpired(row) ? publicKeyHex : null;
    };
    const logKey = (publicKeyHex: string) => policy.hardened ? `fp:${keyFingerprint(publicKeyHex)}` : publicKeyHex;

    const enterprise = enterpriseRelayEnabled();
    app.post('/v1/auth', {
        ...(enterprise ? { preParsing: hashRelayRequest, bodyLimit: 4096 } : {}),
        schema: {
            body: z.object({
                publicKey: z.string(),
                challenge: z.string(),
                signature: z.string()
            })
        }
    }, async (request, reply) => {
        const proof = enterprise ? verifyRelayProof(request, 'auth') : null;
        if (enterprise && !proof) return reply.code(401).send({ error: 'Invalid Studio proof' });
        if (refuseUnauthenticated(request, reply, request.body)) return reply;
        const tweetnacl = (await import("tweetnacl")).default;
        const publicKey = decodeAuthField(request.body.publicKey);
        const challenge = decodeAuthField(request.body.challenge);
        const signature = decodeAuthField(request.body.signature);
        if (!publicKey || !challenge || !signature || publicKey.length !== SIGN_PUBLIC_KEY_BYTES || signature.length !== SIGNATURE_BYTES) {
            return reply.code(400).send({ error: 'Invalid request' });
        }
        const isValid = tweetnacl.sign.detached.verify(challenge, signature, publicKey);
        if (!isValid) {
            return reply.code(401).send({ error: 'Invalid signature' });
        }

        // Create or update user in database
        const publicKeyHex = privacyKit.encodeHex(publicKey);
        if (proof) {
            const accountId = await bindRelayAccount(publicKeyHex, proof);
            const binding = accountId ? await activeRelayBinding(accountId, proof.subject) : null;
            if (!accountId || !binding) return reply.code(403).send({ error: 'Relay access denied' });
            return reply.send({ success: true, token: await auth.createToken(accountId, undefined, binding) });
        }
        if (policy.allowedPublicKeysHex && !policy.allowedPublicKeysHex.has(publicKeyHex.toLowerCase())) {
            return reply.code(403).send({ error: 'Account not allowed' });
        }
        // Track the decoded challenge so equivalent base64 spellings cannot bypass replay protection.
        const canonicalChallenge = privacyKit.encodeBase64(challenge);
        if (policy.hardened && !replayGuard(publicKeyHex, canonicalChallenge, now())) {
            return reply.code(401).send({ error: 'Challenge already used' });
        }
        const user = await db.account.upsert({
            where: { publicKey: publicKeyHex },
            update: { updatedAt: new Date() },
            create: { publicKey: publicKeyHex }
        });

        return reply.send({
            success: true,
            token: await auth.createToken(user.id)
        });
    });

    if (!enterprise) {
    app.post('/v1/auth/request', {
        schema: {
            body: z.object({
                publicKey: z.string(),
                supportsV2: z.boolean().nullish()
            }),
            response: {
                400: z.object({ error: z.literal('Invalid request') }),
                200: z.union([z.object({
                    state: z.literal('requested'),
                }), z.object({
                    state: z.literal('authorized'),
                    token: z.string(),
                    response: z.string()
                })]),
                401: z.object({
                    error: z.literal('Invalid public key')
                }),
                410: z.object({
                    error: z.literal('Request expired')
                })
            }
        }
    }, async (request, reply) => {
        if (refusePairingIngress(request, reply, request.body.publicKey)) return reply;
        if (refuseUnauthenticated(request, reply, request.body, await isPendingPairing('terminal', request.body.publicKey))) return reply;
        const tweetnacl = (await import("tweetnacl")).default;
        const publicKey = decodeAuthField(request.body.publicKey);
        if (!publicKey) {
            return reply.code(400).send({ error: 'Invalid request' });
        }
        const isValid = tweetnacl.box.publicKeyLength === publicKey.length;
        if (!isValid) {
            return reply.code(401).send({ error: 'Invalid public key' });
        }

        const publicKeyHex = privacyKit.encodeHex(publicKey);
        log({ module: 'auth-request' }, `Terminal auth request - publicKey: ${logKey(publicKeyHex)}`);
        if (policy.hardened && usedPairings.has(`terminal:${publicKeyHex}`, now())) {
            return reply.code(410).send({ error: 'Request expired' });
        }

        const answer = await db.terminalAuthRequest.upsert({
            where: { publicKey: publicKeyHex },
            update: {},
            create: { publicKey: publicKeyHex, supportsV2: request.body.supportsV2 ?? false }
        });
        if (pairingExpired(answer)) {
            await db.terminalAuthRequest.deleteMany({ where: { id: answer.id } });
            return reply.code(410).send({ error: 'Request expired' });
        }

        if (answer.response && answer.responseAccountId) {
            // Self-host: the pairing code is shown on screen, so whoever polls it after
            // approval would get the owner's token. Hand it out to the first poll only.
            if (policy.hardened) {
                const consumed = await db.terminalAuthRequest.deleteMany({ where: { id: answer.id, response: { not: null } } });
                if (consumed.count !== 1) return reply.send({ state: 'requested' });
                usedPairings.add(`terminal:${publicKeyHex}`, now());
            }
            const token = await auth.createToken(answer.responseAccountId!, { session: answer.id });
            return reply.send({
                state: 'authorized',
                token: token,
                response: answer.response
            });
        }

        return reply.send({ state: 'requested' });
    });

    // Get auth request status
    app.get('/v1/auth/request/status', {
        schema: {
            querystring: z.object({
                publicKey: z.string(),
            }),
            response: {
                400: z.object({ error: z.literal('Invalid request') }),
                200: z.object({
                    status: z.enum(['not_found', 'pending', 'authorized']),
                    supportsV2: z.boolean()
                })
            }
        }
    }, async (request, reply) => {
        if (refusePairingIngress(request, reply, request.query.publicKey)) return reply;
        if (refuseUnauthenticated(request, reply, request.query, await isPendingPairing('terminal', request.query.publicKey))) return reply;
        const tweetnacl = (await import("tweetnacl")).default;
        const publicKey = decodeAuthField(request.query.publicKey);
        if (!publicKey) {
            return reply.code(400).send({ error: 'Invalid request' });
        }
        const isValid = tweetnacl.box.publicKeyLength === publicKey.length;
        if (!isValid) {
            return reply.send({ status: 'not_found', supportsV2: false });
        }

        const publicKeyHex = privacyKit.encodeHex(publicKey);
        const authRequest = await db.terminalAuthRequest.findUnique({
            where: { publicKey: publicKeyHex }
        });

        if (!authRequest || pairingExpired(authRequest)) {
            return reply.send({ status: 'not_found', supportsV2: false });
        }

        if (authRequest.response && authRequest.responseAccountId) {
            return reply.send({ status: 'authorized', supportsV2: false });
        }

        return reply.send({ status: 'pending', supportsV2: authRequest.supportsV2 });
    });

    // Approve auth request
    //
    // Approving hands `/v1/auth/request` an account bearer for whoever is
    // polling it, so this may not be done with the browser's short-lived sync
    // credential — that would turn a 15-minute credential into one nobody can
    // revoke. web-ui approves through its own server, which holds the account
    // bearer and checks the browser session first.
    app.post('/v1/auth/response', {
        preHandler: [app.authenticate, requireAccountPrincipal],
        schema: {
            body: z.object({
                response: z.string(),
                publicKey: z.string()
            })
        }
    }, async (request, reply) => {
        log({ module: 'auth-response' }, `Auth response endpoint hit - user: ${request.userId}`);
        const tweetnacl = (await import("tweetnacl")).default;
        const publicKey = decodeAuthField(request.body.publicKey);
        if (!publicKey) {
            return reply.code(400).send({ error: 'Invalid request' });
        }
        const isValid = tweetnacl.box.publicKeyLength === publicKey.length;
        if (!isValid) {
            log({ module: 'auth-response' }, `Invalid public key length: ${publicKey.length}`);
            return reply.code(401).send({ error: 'Invalid public key' });
        }
        const publicKeyHex = privacyKit.encodeHex(publicKey);
        log({ module: 'auth-response' }, `Looking for auth request with publicKey: ${logKey(publicKeyHex)}`);
        const authRequest = await db.terminalAuthRequest.findUnique({
            where: { publicKey: publicKeyHex }
        });
        if (authRequest && pairingExpired(authRequest)) {
            // Left in place: the polling CLI sees 410 and stops, and that poll removes it.
            return reply.code(410).send({ error: 'Request expired' });
        }
        if (!authRequest && policy.hardened) {
            return reply.code(404).send({ error: 'Request not found' });
        }
        if (!authRequest) {
            log({ module: 'auth-response' }, `Auth request not found for publicKey: ${publicKeyHex}`);
            // Let's also check what auth requests exist
            const allRequests = await db.terminalAuthRequest.findMany({
                take: 5,
                orderBy: { createdAt: 'desc' }
            });
            log({ module: 'auth-response' }, `Recent auth requests in DB: ${JSON.stringify(allRequests.map(r => ({ id: r.id, publicKey: r.publicKey.substring(0, 20) + '...', hasResponse: !!r.response })))}`);
            return reply.code(404).send({ error: 'Request not found' });
        }
        if (!authRequest.response) {
            await db.terminalAuthRequest.update({
                where: { id: authRequest.id },
                data: { response: request.body.response, responseAccountId: request.userId }
            });
        } else if (policy.hardened) {
            return reply.send({ success: true, alreadyApproved: true });
        }
        return reply.send({ success: true });
    });

    // Account auth request
    app.post('/v1/auth/account/request', {
        schema: {
            body: z.object({
                publicKey: z.string(),
            }),
            response: {
                400: z.object({ error: z.literal('Invalid request') }),
                200: z.union([z.object({
                    state: z.literal('requested'),
                }), z.object({
                    state: z.literal('authorized'),
                    token: z.string(),
                    response: z.string()
                })]),
                401: z.object({
                    error: z.literal('Invalid public key')
                }),
                410: z.object({
                    error: z.literal('Request expired')
                })
            }
        }
    }, async (request, reply) => {
        if (refusePairingIngress(request, reply, request.body.publicKey)) return reply;
        if (refuseUnauthenticated(request, reply, request.body, await isPendingPairing('account', request.body.publicKey))) return reply;
        const tweetnacl = (await import("tweetnacl")).default;
        const publicKey = decodeAuthField(request.body.publicKey);
        if (!publicKey) {
            return reply.code(400).send({ error: 'Invalid request' });
        }
        const isValid = tweetnacl.box.publicKeyLength === publicKey.length;
        if (!isValid) {
            return reply.code(401).send({ error: 'Invalid public key' });
        }

        if (policy.hardened && usedPairings.has(`account:${privacyKit.encodeHex(publicKey)}`, now())) {
            return reply.code(410).send({ error: 'Request expired' });
        }
        const answer = await db.accountAuthRequest.upsert({
            where: { publicKey: privacyKit.encodeHex(publicKey) },
            update: {},
            create: { publicKey: privacyKit.encodeHex(publicKey) }
        });
        if (pairingExpired(answer)) {
            await db.accountAuthRequest.deleteMany({ where: { id: answer.id } });
            return reply.code(410).send({ error: 'Request expired' });
        }

        if (answer.response && answer.responseAccountId) {
            if (policy.hardened) {
                const consumed = await db.accountAuthRequest.deleteMany({ where: { id: answer.id, response: { not: null } } });
                if (consumed.count !== 1) return reply.send({ state: 'requested' });
                usedPairings.add(`account:${answer.publicKey}`, now());
            }
            const token = await auth.createToken(answer.responseAccountId!);
            return reply.send({
                state: 'authorized',
                token: token,
                response: answer.response
            });
        }

        return reply.send({ state: 'requested' });
    });

    // Approve account auth request
    //
    // Same reason as `/v1/auth/response`, and more directly: the account bearer
    // `/v1/auth/account/request` returns is not even session-bound.
    app.post('/v1/auth/account/response', {
        preHandler: [app.authenticate, requireAccountPrincipal],
        schema: {
            body: z.object({
                response: z.string(),
                publicKey: z.string()
            })
        }
    }, async (request, reply) => {
        const tweetnacl = (await import("tweetnacl")).default;
        const publicKey = decodeAuthField(request.body.publicKey);
        if (!publicKey) {
            return reply.code(400).send({ error: 'Invalid request' });
        }
        const isValid = tweetnacl.box.publicKeyLength === publicKey.length;
        if (!isValid) {
            return reply.code(401).send({ error: 'Invalid public key' });
        }
        const authRequest = await db.accountAuthRequest.findUnique({
            where: { publicKey: privacyKit.encodeHex(publicKey) }
        });
        if (!authRequest) {
            return reply.code(404).send({ error: 'Request not found' });
        }
        if (!authRequest.response) {
            await db.accountAuthRequest.update({
                where: { id: authRequest.id },
                data: { response: request.body.response, responseAccountId: request.userId }
            });
        }
        return reply.send({ success: true });
    });


    /**
     * Mint a browser's sync credential.
     *
     * Called by the web app's server with the account bearer it already holds,
     * never by a browser: the whole point is that the browser does not have
     * that bearer. What it gets back names the account and expires on its own,
     * so a browser that stops being reissued falls off the socket.
     *
     * The account bearer can mint ordinary browser sync. Work machine ingress
     * also requires a control assertion from a separately authenticated Studio
     * browser session, so an older daemon's account bearer cannot mint it.
     *
     * It must be the *account* bearer, and that is enforced rather than merely
     * described: this credential now authenticates REST, so without the guard a
     * browser could mint its own replacement forever and logout — which works by
     * refusing to reissue — would stop cutting anything off.
     */
    }
    app.post('/v1/auth/browser-sync', {
        preHandler: [app.authenticate, requireAccountPrincipal],
        schema: {
            response: {
                200: z.object({
                    token: z.string(),
                    expiresAt: z.number(),
                }),
                403: z.union([
                    z.object({ error: z.literal('Forbidden'), reason: z.literal('account-bearer-required') }),
                    z.object({ error: z.literal('Invalid work machine ingress assertion') }),
                ]),
                503: z.object({
                    error: z.literal('Browser sync credential unavailable'),
                }),
            },
        },
    }, async (request, reply) => {
        const issuedAt = now();
        const assertion = request.headers['x-happy-control-assertion'];
        let workMachineIngress = false;
        if (assertion !== undefined) {
            const bearer = request.headers.authorization?.slice(7);
            if (typeof assertion !== 'string' || !bearer || !options.workMachineIngressVerifier?.verify({
                assertion,
                operation: 'work-machine-browser-sync',
                body: { accountTokenDigest: createHash('sha256').update(bearer).digest('hex') },
                now: issuedAt,
            }).ok) {
                return reply.code(403).send({ error: 'Invalid work machine ingress assertion' });
            }
            workMachineIngress = true;
        }
        const binding = enterprise
            ? (await auth.verifyToken(request.headers.authorization!.slice(7)))?.relayBinding
            : undefined;
        if (enterprise && (!binding || !binding.subject.startsWith('user:'))) {
            return reply.code(403).send({ error: 'Forbidden', reason: 'account-bearer-required' });
        }
        const minted = await auth.createBrowserSyncToken(request.userId, issuedAt, undefined, workMachineIngress, binding);
        if (!minted) {
            // The issuer refused. Reporting success with no usable credential
            // would surface later as a socket that cannot connect, for reasons
            // nobody can trace back to here.
            log({ module: 'auth', level: 'error' }, 'Browser sync credential mint failed');
            return reply.code(503).send({ error: 'Browser sync credential unavailable' as const });
        }
        return reply.send(minted);
    });

}
