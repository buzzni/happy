import { createHash, createPublicKey, verify } from "node:crypto";
import { Transform } from "node:stream";
import type { FastifyRequest, preParsingHookHandler } from "fastify";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/storage/db";

export function enterpriseRelayEnabled(): boolean {
    return process.env.HAPPY_ENTERPRISE_RELAY_ACCESS === "1";
}

export const relaySubject = z.string().regex(/^(user|service):[\p{L}\p{N}_:-]+$/u).max(200);

const proofSchema = z.strictObject({
    v: z.literal(1),
    kid: z.string(),
    aud: z.string(),
    purpose: z.enum(["auth", "issue-member-token", "issue-service-token", "revoke"]),
    method: z.literal("POST"),
    path: z.string(),
    subject: relaySubject,
    sha256: z.string(),
    iat: z.number().int(),
    exp: z.number().int(),
    nonce: z.string().regex(/^[a-f0-9]{32}$/),
});
type RelayProof = z.infer<typeof proofSchema>;

/** Tolerance for Studio's clock running ahead of this server's; exp and the nonce table still bound replay. */
const CLOCK_SKEW_MS = 5_000;

function readVerifier() {
    const { HAPPY_RELAY_ACCESS_KID: kid, HAPPY_RELAY_ACCESS_AUDIENCE: aud, HAPPY_RELAY_ACCESS_PUBLIC_KEY: publicKey } = process.env;
    if (!kid || !aud || !publicKey) throw new Error("Enterprise relay verifier configuration is incomplete");
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Enterprise relay verifier requires an Ed25519 key");
    return { key, kid, aud };
}

export async function assertEnterpriseRelayReady() {
    if (!enterpriseRelayEnabled()) return;
    if (process.env.HAPPY_SELF_HOST_HARDENING === "1" || process.env.HAPPY_AUTH_ALLOWED_PUBLIC_KEYS) {
        throw new Error("Enterprise relay access requires exclusive use of the Studio lifecycle verifier");
    }
    readVerifier();
    await Promise.all([
        db.relaySubject.findFirst(), db.relayRequestNonce.findFirst(),
        db.account.findFirst({ select: { relaySubject: true, relayTokenEpoch: true, relayDisabledAt: true } }),
    ]);
}

const requestDigests = new WeakMap<FastifyRequest, string>();

export const hashRelayRequest: preParsingHookHandler = (request, _reply, payload, done) => {
    const hash = createHash("sha256");
    const stream = Object.assign(new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            stream.receivedEncodedLength += chunk.length;
            hash.update(chunk);
            callback(null, chunk);
        },
        flush(callback) {
            requestDigests.set(request, hash.digest("hex"));
            callback();
        },
    }), { receivedEncodedLength: 0 });
    payload.on("error", error => stream.destroy(error));
    done(null, payload.pipe(stream));
};

export function verifyRelayProof(request: FastifyRequest, purpose: RelayProof["purpose"], now = Date.now()): RelayProof | null {
    const header = request.headers["x-saycode-relay-proof"];
    if (typeof header !== "string" || header.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(header)) return null;
    const { key, kid, aud } = readVerifier();
    const [payload, signature] = header.split(".");
    if (!verify(null, Buffer.from(payload, "ascii"), key, Buffer.from(signature, "base64url"))) return null;
    try {
        const parsed = proofSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
        if (!parsed.success) return null;
        const proof = parsed.data;
        if (proof.kid !== kid || proof.aud !== aud || proof.purpose !== purpose || proof.method !== request.method
            || proof.path !== request.url || proof.sha256 !== requestDigests.get(request)
            || proof.iat > now + CLOCK_SKEW_MS || proof.exp <= now || proof.exp - proof.iat !== 60_000) return null;
        return proof;
    } catch {
        return null;
    }
}

export async function consumeRelayProof(tx: Prisma.TransactionClient, proof: RelayProof) {
    const now = new Date();
    if (proof.exp <= now.getTime()) return false;
    await tx.relayRequestNonce.deleteMany({ where: { expiresAt: { lte: now } } });
    const inserted = await tx.relayRequestNonce.createMany({
        data: [{ keyId: proof.kid, nonce: proof.nonce, expiresAt: new Date(proof.exp) }],
        skipDuplicates: true,
    });
    return inserted.count === 1;
}

const bindingSchema = z.strictObject({
    subject: relaySubject,
    subjectEpoch: z.number().int().nonnegative(),
    accountEpoch: z.number().int().nonnegative(),
});
export type RelayBinding = z.infer<typeof bindingSchema>;

export function parseRelayBinding(value: unknown): RelayBinding | undefined {
    const parsed = bindingSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
}

export async function activeRelayBinding(accountId: string, subject: string): Promise<RelayBinding | null> {
    const account = await db.account.findUnique({
        where: { id: accountId },
        select: { relaySubject: true, relayDisabledAt: true, relayTokenEpoch: true },
    });
    if (!account?.relaySubject || account.relayDisabledAt) return null;
    const principal = await db.relaySubject.findUnique({ where: { id: subject } });
    if (!principal || principal.relayDisabledAt) return null;
    if (account.relaySubject !== subject && !(account.relaySubject.startsWith("service:")
        && (subject.startsWith("user:") || principal.serviceAccountId === accountId))) return null;
    return { subject, subjectEpoch: principal.relayTokenEpoch, accountEpoch: account.relayTokenEpoch };
}

/** Whether a bearer's binding is still current; "unknown" when the database could not answer. */
export async function relayBindingState(accountId: string, binding: RelayBinding | undefined): Promise<"active" | "revoked" | "unknown"> {
    if (!binding) return "revoked";
    try {
        const current = await activeRelayBinding(accountId, binding.subject);
        return current !== null && current.subjectEpoch === binding.subjectEpoch && current.accountEpoch === binding.accountEpoch
            ? "active" : "revoked";
    } catch {
        return "unknown";
    }
}

export async function isRelayBindingActive(accountId: string, binding: RelayBinding | undefined): Promise<boolean> {
    return await relayBindingState(accountId, binding) === "active";
}

/** The database could not say whether a relay bearer is still bound: answer "retry", not "invalid". */
export class RelayAuthorizationUnavailable extends Error {
    constructor() { super("Relay authorization unavailable"); }
}

/** Like isRelayBindingActive, but an unknown answer throws RelayAuthorizationUnavailable. */
export async function isRelayBindingActiveOrUnavailable(accountId: string, binding: RelayBinding | undefined): Promise<boolean> {
    const state = await relayBindingState(accountId, binding);
    if (state === "unknown") throw new RelayAuthorizationUnavailable();
    return state === "active";
}

export async function bindRelayAccount(publicKey: string, proof: RelayProof): Promise<string | null> {
    return db.$transaction(async tx => {
        if (!await consumeRelayProof(tx, proof)) return null;
        const subject = await tx.relaySubject.upsert({
            where: { id: proof.subject }, update: {}, create: { id: proof.subject },
        });
        if (subject.relayDisabledAt) return null;
        const account = await tx.account.upsert({ where: { publicKey }, update: {}, create: { publicKey, relaySubject: proof.subject } });
        if (account.relayDisabledAt || (account.relaySubject && account.relaySubject !== proof.subject)) return null;
        if (!account.relaySubject) {
            const bound = await tx.account.updateMany({
                where: { id: account.id, relaySubject: null },
                data: { relaySubject: proof.subject, relayTokenEpoch: { increment: 1 } },
            });
            if (bound.count !== 1) return null;
        }
        return account.id;
    }).catch(error => {
        // The subject already belongs to another key pair's account: a refusal, not a server error.
        if ((error as { code?: string }).code === "P2002") return null;
        throw error;
    });
}
