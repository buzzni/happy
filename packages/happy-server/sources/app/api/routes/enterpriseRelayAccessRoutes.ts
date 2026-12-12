import { z } from "zod";
import { db } from "@/storage/db";
import { auth } from "@/app/auth/auth";
import { activeRelayBinding, consumeRelayProof, enterpriseRelayEnabled, hashRelayRequest, verifyRelayProof } from "@/app/auth/enterpriseRelayAccess";
import { disconnectRelaySubject } from "@/app/api/socket/enterpriseRelaySockets";
import type { Fastify } from "../types";

export function enterpriseRelayAccessRoutes(app: Fastify) {
    if (!enterpriseRelayEnabled()) return;
    const prefix = "/v1/internal/relay-access";

    app.post(`${prefix}/issue-member-token`, {
        bodyLimit: 4096,
        preParsing: hashRelayRequest,
        schema: { body: z.strictObject({ accountId: z.string().min(1).max(200) }) },
    }, async (request, reply) => {
        const proof = verifyRelayProof(request, "issue-member-token");
        if (!proof?.subject.startsWith("user:")) return reply.code(401).send({ error: "Invalid Studio proof" });
        const { accountId } = request.body;
        const allowed = await db.$transaction(async tx => {
            if (!await consumeRelayProof(tx, proof)) return false;
            const account = await tx.account.findUnique({ where: { id: accountId } });
            return !!account?.relaySubject?.startsWith("service:") && !account.relayDisabledAt;
        });
        const binding = allowed ? await activeRelayBinding(accountId, proof.subject) : null;
        if (!binding) return reply.code(403).send({ error: "Relay access denied" });
        return reply.send({ token: await auth.createToken(accountId, undefined, binding) });
    });

    app.post(`${prefix}/issue-service-token`, {
        bodyLimit: 4096,
        preParsing: hashRelayRequest,
        schema: { body: z.strictObject({ accountId: z.string().min(1).max(200) }) },
    }, async (request, reply) => {
        const proof = verifyRelayProof(request, "issue-service-token");
        if (!proof || !/^service:machine:[a-f0-9-]{36}$/.test(proof.subject)) {
            return reply.code(401).send({ error: "Invalid Studio proof" });
        }
        const { accountId } = request.body;
        const allowed = await db.$transaction(async tx => {
            if (!await consumeRelayProof(tx, proof)) return false;
            const account = await tx.account.findUnique({ where: { id: accountId } });
            if (!account?.relaySubject?.startsWith("service:") || account.relayDisabledAt) return false;
            const subject = await tx.relaySubject.upsert({
                where: { id: proof.subject }, update: {}, create: { id: proof.subject, serviceAccountId: accountId },
            });
            return subject.serviceAccountId === accountId && !subject.relayDisabledAt;
        });
        const binding = allowed ? await activeRelayBinding(accountId, proof.subject) : null;
        if (!binding) return reply.code(403).send({ error: "Relay access denied" });
        return reply.send({ token: await auth.createToken(accountId, undefined, binding) });
    });

    app.post(`${prefix}/revoke`, {
        bodyLimit: 4096,
        preParsing: hashRelayRequest,
        schema: { body: z.strictObject({}) },
    }, async (request, reply) => {
        const proof = verifyRelayProof(request, "revoke");
        const subject = proof?.subject;
        const organizationKey = subject?.match(/^service:([a-f0-9]{64})$/)?.[1];
        if (!proof || !subject || !(organizationKey || subject.startsWith("user:") || /^service:machine:[a-f0-9-]{36}$/.test(subject))) {
            return reply.code(401).send({ error: "Invalid Studio proof" });
        }
        const accountIds = await db.$transaction(async tx => {
            if (!await consumeRelayProof(tx, proof)) return null;
            const disabled = { relayDisabledAt: new Date(), relayTokenEpoch: 1 };
            // A tombstone also fences registration that has not reached this DB.
            await tx.relaySubject.upsert({
                where: { id: subject }, update: {}, create: { id: subject, ...disabled },
            });
            const data = { relayDisabledAt: disabled.relayDisabledAt, relayTokenEpoch: { increment: 1 } };
            await tx.relaySubject.updateMany({ where: { id: subject, relayDisabledAt: null }, data });
            const accounts = await tx.account.findMany({
                where: { OR: [{ relaySubject: subject }, ...(organizationKey ? [{ publicKey: organizationKey, relaySubject: null }] : [])] },
                select: { id: true },
            });
            const ids = accounts.map(account => account.id);
            if (ids.length > 0) {
                await tx.account.updateMany({ where: { id: { in: ids }, relayDisabledAt: null }, data });
                if (organizationKey) {
                    await tx.relaySubject.updateMany({ where: { serviceAccountId: { in: ids }, relayDisabledAt: null }, data });
                }
            }
            return ids;
        });
        if (accountIds === null) return reply.code(401).send({ error: "Invalid Studio proof" });
        if (!await disconnectRelaySubject(subject, accountIds)) {
            return reply.code(503).send({ error: "Relay disconnect pending" });
        }
        return reply.send({ revoked: true });
    });
}
