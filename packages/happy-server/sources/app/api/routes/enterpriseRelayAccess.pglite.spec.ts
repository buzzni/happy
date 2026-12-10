import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { PrismaPGlite } from "pglite-prisma-adapter";
import { PrismaClient } from "@prisma/client";
import fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { Server } from "socket.io";
import { io as connect } from "socket.io-client";
import nacl from "tweetnacl";
import { expect, it, vi } from "vitest";
import { auth } from "@/app/auth/auth";
import { authRoutes } from "./authRoutes";
import { enterpriseRelayAccessRoutes } from "./enterpriseRelayAccessRoutes";
import { installEnterpriseRelaySockets, relaySubjectRoom } from "../socket/enterpriseRelaySockets";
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

    const http = createServer();
    const io = new Server(http);
    const stop = installEnterpriseRelaySockets(io, false);
    const subject = "user:구성원";
    const base = "/v1/internal/relay-access";
    function request(purpose: string, subject: string, path: string, value: object) {
        const payload = JSON.stringify(value);
        const iat = Date.now();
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
    const register = (subject: string) => {
        const pair = nacl.sign.keyPair();
        const challenge = randomBytes(32);
        return request("auth", subject, "/v1/auth", {
            publicKey: b64(pair.publicKey), challenge: b64(challenge), signature: b64(nacl.sign.detached(challenge, pair.secretKey)),
        });
    };
    try {
        const personal = register(subject);
        expect((await app.inject({ ...personal, payload: personal.payload + " " })).statusCode).toBe(401);
        const login = await app.inject(personal);
        expect(login.statusCode, login.body).toBe(200);
        expect((await app.inject(personal)).statusCode).toBe(403);
        const service = await app.inject(register("service:organization"));
        expect(service.statusCode, service.body).toBe(200);
        const serviceToken = service.json().token as string;
        const accountId = (await auth.verifyToken(serviceToken))!.userId;
        const issued = await app.inject(request("issue-member-token", subject, `${base}/issue-member-token`, { accountId }));
        expect(issued.statusCode, issued.body).toBe(200);
        const bearer = issued.json().token as string;
        const binding = (await auth.verifyToken(bearer))!.relayBinding!;
        const browser = await auth.createBrowserSyncToken(accountId, Date.now(), 60_000, false, binding);
        expect((await auth.browserSyncIssuer!.verify(browser!.token, Date.now())).ok).toBe(true);

        await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
        io.on("connection", socket => {
            void socket.join(relaySubjectRoom(binding.subject));
            socket.emit("ready");
        });
        const address = http.address() as { port: number };
        const client = connect(`http://127.0.0.1:${address.port}`, { forceNew: true });
        try {
            await new Promise<void>(resolve => client.once("ready", resolve));
            const disconnected = new Promise(resolve => client.once("disconnect", resolve));
            const revoked = await app.inject(request("revoke", subject, `${base}/revoke`, {}));
            expect(revoked.json()).toEqual({ revoked: true });
            expect(await disconnected).toBe("io server disconnect");
        } finally {
            client.close();
        }

        expect(await auth.verifyToken(bearer)).toBeNull();
        auth.invalidateToken(bearer);
        expect(await auth.verifyToken(bearer)).toBeNull();
        expect(await auth.verifyToken(login.json().token)).toBeNull();
        expect((await auth.browserSyncIssuer!.verify(browser!.token, Date.now())).ok).toBe(false);
        expect((await app.inject(register(subject))).statusCode).toBe(403);
        expect(await auth.verifyToken(serviceToken)).toMatchObject({ userId: accountId });
        expect((await app.inject(request("revoke", subject, `${base}/revoke`, {}))).json()).toEqual({ revoked: true });
        expect((await db.relaySubject.findUnique({ where: { id: subject } }))?.relayTokenEpoch).toBe(1);
    } finally {
        stop();
        await io.close();
        await app.close();
        await db.$disconnect();
        await pg.close();
        vi.unstubAllEnvs();
    }
}, 20_000);
