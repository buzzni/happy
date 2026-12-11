import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { runPGliteMigration } from "@/storage/pgliteLoader";
import { PrismaPGlite } from "pglite-prisma-adapter";
import { PrismaClient } from "@prisma/client";
import fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { io as connect } from "socket.io-client";
import nacl from "tweetnacl";
import { expect, it, vi } from "vitest";
import { auth } from "@/app/auth/auth";
import { authRoutes } from "./authRoutes";
import { enterpriseRelayAccessRoutes } from "./enterpriseRelayAccessRoutes";
import { startSocket } from "../socket";
import { relayAccountRoom, relaySubjectRoom } from "../socket/enterpriseRelaySockets";
import type { Fastify } from "../types";

const sql = vi.hoisted(() => ({ db: null as PrismaClient | null }));
vi.mock("@/storage/db", () => ({ get db() { return sql.db; } }));

it("keeps service access while revoking cached, uncached and browser tokens plus an open member socket", async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TABLE "Account" (
      "id" TEXT PRIMARY KEY, "publicKey" TEXT UNIQUE NOT NULL,
      "seq" INTEGER DEFAULT 0, "feedSeq" BIGINT DEFAULT 0,
      "createdAt" TIMESTAMP DEFAULT NOW(), "updatedAt" TIMESTAMP DEFAULT NOW(),
      "settings" TEXT, "settingsVersion" INTEGER DEFAULT 0, "githubUserId" TEXT,
      "firstName" TEXT, "lastName" TEXT, "username" TEXT, "avatar" JSONB
    )`);
    await pg.exec(await readFile("prisma/migrations/20261211000000_enterprise_relay_access/migration.sql", "utf8"));
    await runPGliteMigration(pg, await readFile("prisma/migrations/20261211000100_enterprise_relay_subject_index/migration.sql", "utf8"));
    const db = new PrismaClient({ adapter: new PrismaPGlite(pg) });
    sql.db = db;

    const key = generateKeyPairSync("ed25519");
    vi.stubEnv("HAPPY_ENTERPRISE_RELAY_ACCESS", "1");
    vi.stubEnv("HAPPY_RELAY_ACCESS_KID", "test");
    vi.stubEnv("HAPPY_RELAY_ACCESS_AUDIENCE", "https://studio.example");
    vi.stubEnv("HAPPY_RELAY_ACCESS_PUBLIC_KEY", key.publicKey.export({ format: "der", type: "spki" }).toString("base64"));
    vi.stubEnv("HANDY_MASTER_SECRET", "enterprise-relay-test");
    await auth.init();
    const app = fastify().withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    app.setValidatorCompiler(validatorCompiler).setSerializerCompiler(serializerCompiler);
    app.decorate("authenticate", async () => {});
    authRoutes(app);
    enterpriseRelayAccessRoutes(app);

    const { io, close } = startSocket(app);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(io).not.toHaveProperty("opts.connectionStateRecovery");
    const socket = (token: string) => connect(address, {
        path: "/v1/updates", forceNew: true, reconnection: false, autoConnect: false,
        auth: { token, clientType: "user-scoped" }, transports: ["websocket"],
    });
    const clients: ReturnType<typeof connect>[] = [];
    const open = async (token: string) => {
        const client = socket(token);
        clients.push(client);
        await new Promise<void>((resolve, reject) => {
            client.once("connect", resolve);
            client.once("connect_error", reject);
            client.connect();
        });
        expect(await client.timeout(4_000).emitWithAck("ping")).toEqual({});
        return client;
    };
    const subject = "user:구성원";
    const base = "/v1/internal/relay-access";
    function request(purpose: string, subject: string, path: string, value: object, iat = Date.now()) {
        const payload = JSON.stringify(value);
        const wire = Buffer.from(JSON.stringify({
            v: 1, kid: "test", aud: "https://studio.example", purpose, method: "POST", path, subject,
            sha256: createHash("sha256").update(payload).digest("hex"),
            iat, exp: iat + 60_000, nonce: randomBytes(16).toString("hex"),
        })).toString("base64url");
        return { method: "POST" as const, url: path, payload, headers: {
            "content-type": "application/json", "x-saycode-relay-proof": `${wire}.${sign(null, Buffer.from(wire), key.privateKey).toString("base64url")}`,
        } };
    }
    const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64");
    const register = (subject: string, iat?: number) => {
        const pair = nacl.sign.keyPair();
        const challenge = randomBytes(32);
        return request("auth", subject, "/v1/auth", {
            publicKey: b64(pair.publicKey), challenge: b64(challenge), signature: b64(nacl.sign.detached(challenge, pair.secretKey)),
        }, iat);
    };
    try {
        const personal = register(subject);
        expect((await app.inject({ ...personal, payload: personal.payload + " " })).statusCode).toBe(401);
        const login = await app.inject(personal);
        expect(login.statusCode, login.body).toBe(200);
        expect((await app.inject(personal)).statusCode).toBe(403);
        // The subject already belongs to that key pair; another one is refused, not a server error.
        expect((await app.inject(register(subject))).statusCode).toBe(403);
        const serviceSubject = "service:" + "ab".repeat(32);
        const service = await app.inject(register(serviceSubject));
        expect(service.statusCode, service.body).toBe(200);
        const serviceToken = service.json().token as string;
        // Studio's clock may run a little ahead of this server's.
        expect((await app.inject(register("user:clock-ahead", Date.now() + 4_000))).statusCode).toBe(200);
        expect((await app.inject(register("user:clock-too-far-ahead", Date.now() + 10_000))).statusCode).toBe(401);
        const accountId = (await auth.verifyToken(serviceToken))!.userId;
        const issued = await app.inject(request("issue-member-token", subject, `${base}/issue-member-token`, { accountId }));
        expect(issued.statusCode, issued.body).toBe(200);
        const bearer = issued.json().token as string;
        const binding = (await auth.verifyToken(bearer))!.relayBinding!;
        const browser = await auth.createBrowserSyncToken(accountId, Date.now(), 60_000, false, binding);
        expect((await auth.browserSyncIssuer!.verify(browser!.token, Date.now())).ok).toBe(true);

        const client = await open(bearer);
        expect((await io.in(relaySubjectRoom(subject)).fetchSockets()).map(peer => peer.id)).toContain(client.id);
        expect((await io.in(relayAccountRoom(accountId)).fetchSockets()).map(peer => peer.id)).toContain(client.id);
        sql.db = new Proxy(db, {
            get(target, key, receiver) {
                if (key === "relaySubject") return { findUnique: async () => { throw new Error("database unavailable"); } };
                return Reflect.get(target, key, receiver);
            },
        });
        try {
            await new Promise(resolve => setTimeout(resolve, 2_100));
            await expect(client.timeout(250).emitWithAck("ping")).rejects.toThrow();
            expect(client.connected).toBe(true);
            // A new connection is told to retry, not that its bearer is invalid.
            const retry = socket(bearer);
            clients.push(retry);
            await expect(new Promise<void>((resolve, reject) => {
                retry.once("connect", resolve);
                retry.once("connect_error", reject);
                retry.connect();
            })).rejects.toThrow("Authorization unavailable");
        } finally {
            sql.db = db;
        }
        expect(await auth.verifyToken(bearer)).toMatchObject({ userId: accountId });
        expect(await client.timeout(4_000).emitWithAck("ping")).toEqual({});
        const disconnected = new Promise(resolve => client.once("disconnect", resolve));
        const revoked = await app.inject(request("revoke", subject, `${base}/revoke`, {}));
        expect(revoked.json()).toEqual({ revoked: true });
        expect(await disconnected).toBe("io server disconnect");

        const denied = socket(bearer);
        clients.push(denied);
        await expect(new Promise<void>((resolve, reject) => {
            denied.once("connect", resolve);
            denied.once("connect_error", reject);
            denied.connect();
        })).rejects.toThrow("Invalid authentication token");

        expect(await auth.verifyToken(bearer)).toBeNull();
        auth.invalidateToken(bearer);
        expect(await auth.verifyToken(bearer)).toBeNull();
        expect(await auth.verifyToken(login.json().token)).toBeNull();
        expect((await auth.browserSyncIssuer!.verify(browser!.token, Date.now())).ok).toBe(false);
        expect((await app.inject(register(subject))).statusCode).toBe(403);
        expect(await auth.verifyToken(serviceToken)).toMatchObject({ userId: accountId });
        expect((await app.inject(request("revoke", subject, `${base}/revoke`, {}))).json()).toEqual({ revoked: true });
        expect((await db.relaySubject.findUnique({ where: { id: subject } }))?.relayTokenEpoch).toBe(1);
        const machineSubject = "service:machine:12345678-1234-1234-1234-123456789abc";
        const machine = await app.inject(request("issue-service-token", machineSubject, `${base}/issue-service-token`, { accountId }));
        expect(machine.statusCode).toBe(200);
        expect((await app.inject(request("revoke", machineSubject, `${base}/revoke`, {}))).statusCode).toBe(200);
        expect(await auth.verifyToken(machine.json().token)).toBeNull();
        expect(await auth.verifyToken(serviceToken)).not.toBeNull();
        const watched = await open(serviceToken);
        const watchedClosed = new Promise(resolve => watched.once("disconnect", resolve));
        // Change authority without the Redis notification to exercise the actual socket sweep.
        await db.relaySubject.update({ where: { id: serviceSubject }, data: { relayDisabledAt: new Date() } });
        expect(await watchedClosed).toBe("io server disconnect");
        const other = "user:organization-member";
        expect((await app.inject(register(other))).statusCode).toBe(200);
        const otherIssue = await app.inject(request("issue-member-token", other, `${base}/issue-member-token`, { accountId }));
        const otherSocket = await open(otherIssue.json().token);
        const otherClosed = new Promise(resolve => otherSocket.once("disconnect", resolve));
        expect((await app.inject(request("revoke", serviceSubject, `${base}/revoke`, {}))).statusCode).toBe(200);
        expect(await otherClosed).toBe("io server disconnect");
        expect(await auth.verifyToken(otherIssue.json().token)).toBeNull();
        const legacyPublicKey = "cd".repeat(32);
        const legacyOrganization = await db.account.create({ data: { publicKey: legacyPublicKey } });
        const legacyRevoke = await app.inject(request("revoke", `service:${legacyPublicKey}`, `${base}/revoke`, {}));
        expect(legacyRevoke.statusCode).toBe(200);
        expect(await db.account.findUnique({ where: { id: legacyOrganization.id } })).toMatchObject({
            relayDisabledAt: expect.any(Date), relayTokenEpoch: 1,
        });
        expect((await db.relaySubject.findUnique({ where: { id: subject } }))?.relayTokenEpoch).toBe(1);
    } finally {
        for (const client of clients) client.close();
        await close();
        await app.close();
        await db.$disconnect();
        await pg.close();
        vi.unstubAllEnvs();
    }
}, 20_000);
