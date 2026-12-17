import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PrismaClient } from "@prisma/client";
import fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { PrismaPGlite } from "pglite-prisma-adapter";
import { io as connect } from "socket.io-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSessionPiiModeMigration } from "@/testing/pgliteSessionModeFixture";
import type { Fastify } from "../types";

/**
 * A service PC's bearer acts for the organization account but names one machine
 * (`service:machine:<id>`). It must reach only that machine and the sessions it
 * created, over REST and the socket. Studio-issued member bearers and the cloud
 * (flag off) keep the whole account.
 */

const state = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("@/storage/db", () => ({ get db() { return state.client; } }));

import { auth } from "@/app/auth/auth";
import { activeRelayBinding } from "@/app/auth/enterpriseRelayAccess";
import { enableAuthentication, enableSessionScopeAuthentication } from "@/app/api/utils/enableAuthentication";
import { startSocket } from "../socket";
import { accountRoutes } from "./accountRoutes";
import { kvRoutes } from "./kvRoutes";
import { machinesRoutes } from "./machinesRoutes";
import { sessionRoutes } from "./sessionRoutes";
import { v3SessionRoutes } from "./v3SessionRoutes";

const ORG = "org-account";
const ORG_SUBJECT = "service:" + "ab".repeat(32);
const MACHINE_A = "11111111-1111-4111-8111-111111111111";
const MACHINE_B = "22222222-2222-4222-8222-222222222222";
const MEMBER = "user:구성원";

let sql: string;
let pg: PGlite;
let db: PrismaClient;
let app: Fastify;
let address: string;
let closeSocket: () => Promise<void>;

beforeAll(async () => {
    const require = createRequire(resolve("package.json"));
    sql = (await promisify(execFile)(process.execPath, [require.resolve("prisma/build/index.js"), "migrate", "diff", "--from-empty", "--to-schema-datamodel", "prisma/schema.prisma", "--script"],
        { env: { ...process.env, DATABASE_URL: "postgresql://unused:unused@localhost:5432/unused" }, maxBuffer: 1024 * 1024 })).stdout;
    sql = await withSessionPiiModeMigration(sql);
    vi.stubEnv("HANDY_MASTER_SECRET", "enterprise-relay-machine-scope-test");
    await auth.init();
    const instance = fastify();
    instance.setValidatorCompiler(validatorCompiler);
    instance.setSerializerCompiler(serializerCompiler);
    const typed = instance.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    enableAuthentication(typed);
    enableSessionScopeAuthentication(typed, () => null);
    accountRoutes(typed);
    kvRoutes(typed);
    machinesRoutes(typed);
    sessionRoutes(typed);
    v3SessionRoutes(typed);
    // The socket reads the flag when it starts; enterprise mode is the one under test there.
    vi.stubEnv("HAPPY_ENTERPRISE_RELAY_ACCESS", "1");
    const { close } = startSocket(typed);
    vi.unstubAllEnvs();
    vi.stubEnv("HANDY_MASTER_SECRET", "enterprise-relay-machine-scope-test");
    closeSocket = close;
    address = await typed.listen({ host: "127.0.0.1", port: 0 });
    app = typed;
});
afterAll(async () => {
    await closeSocket?.();
    await app?.close();
    vi.unstubAllEnvs();
});
beforeEach(async () => {
    await (db as PrismaClient | undefined)?.$disconnect();
    await pg?.close();
    pg = new PGlite();
    await pg.exec(sql);
    db = new PrismaClient({ adapter: new PrismaPGlite(pg) });
    state.client = db;
    await db.account.create({ data: { id: ORG, publicKey: "org-public-key", relaySubject: ORG_SUBJECT } });
    await db.relaySubject.createMany({ data: [
        { id: ORG_SUBJECT }, { id: MEMBER },
        { id: `service:machine:${MACHINE_A}`, serviceAccountId: ORG },
        { id: `service:machine:${MACHINE_B}`, serviceAccountId: ORG },
    ] });
});

const enterprise = () => vi.stubEnv("HAPPY_ENTERPRISE_RELAY_ACCESS", "1");
async function bearer(subject: string) {
    const binding = await activeRelayBinding(ORG, subject);
    return auth.createToken(ORG, undefined, binding!);
}
const as = (token: string) => ({ authorization: `Bearer ${token}` });
const createSession = (token: string, tag: string) => app.inject({
    method: "POST", url: "/v1/sessions", headers: as(token), payload: { tag, metadata: `metadata-${tag}` },
});
const registerMachine = (token: string, id: string) => app.inject({
    method: "POST", url: "/v1/machines", headers: as(token), payload: { id, metadata: `metadata-${id}` },
});
const ids = (body: { sessions: Array<{ id: string }> }) => body.sessions.map(session => session.id).sort();

describe("enterprise service PC bearer", () => {
    it("reaches its own machine and sessions only", async () => {
        enterprise();
        const [a, b, member] = await Promise.all([
            bearer(`service:machine:${MACHINE_A}`), bearer(`service:machine:${MACHINE_B}`), bearer(MEMBER),
        ]);
        expect((await registerMachine(a, MACHINE_A)).statusCode).toBe(200);
        expect((await registerMachine(b, MACHINE_B)).statusCode).toBe(200);
        expect((await registerMachine(a, MACHINE_B)).statusCode).toBe(403);
        const own = (await createSession(a, "tag-a")).json().session.id as string;
        const foreign = (await createSession(b, "tag-b")).json().session.id as string;
        const members = (await createSession(member, "tag-member")).json().session.id as string;
        // Resuming by tag must not hand over another machine's or a member's conversation.
        expect((await createSession(a, "tag-a")).json().session.id).toBe(own);
        expect((await createSession(a, "tag-b")).statusCode).toBe(403);
        expect((await createSession(a, "tag-member")).statusCode).toBe(403);

        for (const url of ["/v1/sessions", "/v2/sessions", "/v2/sessions/recent"]) {
            const listed = await app.inject({ url, headers: as(a) });
            expect(listed.statusCode, url).toBe(200);
            expect(ids(listed.json()), url).toEqual([own]);
        }
        await db.session.updateMany({ data: { lastActiveAt: new Date() } });
        expect(ids((await app.inject({ url: "/v2/sessions/active", headers: as(a) })).json())).toEqual([own]);
        const lookup = await app.inject({
            method: "POST", url: "/v2/sessions/lookup", headers: as(a), payload: { ids: [own, foreign, members] },
        });
        expect(ids(lookup.json())).toEqual([own]);

        expect((await app.inject({ url: `/v3/sessions/${own}/messages`, headers: as(a) })).statusCode).toBe(200);
        expect((await app.inject({ url: `/v3/sessions/${foreign}/messages`, headers: as(a) })).statusCode).toBe(403);
        expect((await app.inject({ url: `/v1/sessions/${members}/messages`, headers: as(a) })).statusCode).toBe(403);
        expect((await app.inject({ method: "POST", url: `/v1/sessions/${foreign}/archive`, headers: as(a) })).statusCode).toBe(403);

        const machines = await app.inject({ url: "/v1/machines", headers: as(a) });
        expect(machines.json().map((machine: { id: string }) => machine.id)).toEqual([MACHINE_A]);
        expect((await app.inject({ url: `/v1/machines/${MACHINE_A}`, headers: as(a) })).statusCode).toBe(200);
        expect((await app.inject({ url: `/v1/machines/${MACHINE_B}`, headers: as(a) })).statusCode).toBe(403);
        expect((await app.inject({ url: "/v1/account/profile", headers: as(a) })).statusCode).toBe(200);
        // Routes a service PC has no use for stay closed even though they are account-wide reads.
        expect((await app.inject({ url: "/v1/kv", headers: as(a) })).statusCode).toBe(403);

        // A member bearer on the same account is not narrowed.
        expect(ids((await app.inject({ url: "/v1/sessions", headers: as(member) })).json())).toEqual([own, foreign, members].sort());
        expect((await app.inject({ url: "/v1/machines", headers: as(member) })).json()).toHaveLength(2);
        expect((await app.inject({ url: `/v3/sessions/${foreign}/messages`, headers: as(member) })).statusCode).toBe(200);
    });

    it("keeps its sockets to its own machine and sessions", async () => {
        enterprise();
        const a = await bearer(`service:machine:${MACHINE_A}`);
        const b = await bearer(`service:machine:${MACHINE_B}`);
        await registerMachine(a, MACHINE_A);
        await registerMachine(b, MACHINE_B);
        const own = (await createSession(a, "socket-a")).json().session.id as string;
        const foreign = (await createSession(b, "socket-b")).json().session.id as string;
        const clients: ReturnType<typeof connect>[] = [];
        const open = (auth: Record<string, string>) => new Promise<ReturnType<typeof connect>>((resolve, reject) => {
            const client = connect(address, {
                path: "/v1/updates", forceNew: true, reconnection: false, transports: ["websocket"], auth,
            });
            clients.push(client);
            client.once("connect", () => resolve(client));
            client.once("connect_error", reject);
        });
        try {
            const machine = await open({ token: a, clientType: "machine-scoped", machineId: MACHINE_A });
            expect(await machine.timeout(4_000).emitWithAck("ping")).toEqual({});
            const version = async (id: string) => (await db.machine.findUniqueOrThrow({ where: { id } })).metadataVersion;
            expect(await machine.timeout(4_000).emitWithAck("machine-update-metadata", {
                machineId: MACHINE_A, metadata: "next", expectedVersion: await version(MACHINE_A),
            })).toMatchObject({ result: "success" });
            await expect(machine.timeout(500).emitWithAck("machine-update-metadata", {
                machineId: MACHINE_B, metadata: "hijack", expectedVersion: await version(MACHINE_B),
            })).rejects.toThrow();
            expect((await db.machine.findUnique({ where: { id: MACHINE_B } }))?.metadata).toBe(`metadata-${MACHINE_B}`);
            expect(await machine.timeout(4_000).emitWithAck("rpc-call", { method: `${MACHINE_B}:bash`, params: "" }))
                .toMatchObject({ ok: false });

            const session = await open({ token: a, clientType: "session-scoped", sessionId: own });
            expect(await session.timeout(4_000).emitWithAck("ping")).toEqual({});

            await expect(open({ token: a, clientType: "machine-scoped", machineId: MACHINE_B })).rejects.toThrow();
            await expect(open({ token: a, clientType: "session-scoped", sessionId: foreign })).rejects.toThrow();
            await expect(open({ token: a, clientType: "user-scoped" })).rejects.toThrow();
            await expect(open({ token: a })).rejects.toThrow();

            const member = await open({ token: await bearer(MEMBER), clientType: "user-scoped" });
            expect(await member.timeout(4_000).emitWithAck("ping")).toEqual({});
        } finally {
            for (const client of clients) client.close();
            // Let the server record the machine going offline before the next test swaps the database.
            await new Promise(resolve => setTimeout(resolve, 200));
        }
    }, 20_000);

    it("answers 503, not 401, while the database cannot say whether a bearer is still bound", async () => {
        enterprise();
        const member = await bearer(MEMBER);
        const own = (await createSession(member, "outage")).json().session.id as string;
        state.client = new Proxy(db, {
            get(target, key, receiver) {
                if (key === "relaySubject") return { findUnique: async () => { throw new Error("database unavailable"); } };
                return Reflect.get(target, key, receiver);
            },
        });
        try {
            for (const url of ["/v1/account/profile", `/v3/sessions/${own}/messages`]) {
                expect((await app.inject({ url, headers: as(member) })).statusCode, url).toBe(503);
            }
        } finally {
            state.client = db;
        }
        expect((await app.inject({ url: "/v1/account/profile", headers: as(member) })).statusCode).toBe(200);
    });

    it("leaves a cloud account bearer the whole account when the flag is off", async () => {
        enterprise();
        const a = await bearer(`service:machine:${MACHINE_A}`);
        const mapped = (await createSession(a, "mapped")).json().session.id as string;
        vi.unstubAllEnvs();
        vi.stubEnv("HANDY_MASTER_SECRET", "enterprise-relay-machine-scope-test");
        const cloud = await auth.createToken(ORG);
        const unmapped = (await createSession(cloud, "cloud")).json().session.id as string;
        expect(ids((await app.inject({ url: "/v1/sessions", headers: as(cloud) })).json())).toEqual([mapped, unmapped].sort());
        expect((await app.inject({ url: "/v1/kv", headers: as(cloud) })).statusCode).toBe(200);
        expect((await createSession(cloud, "mapped")).json().session.id).toBe(mapped);
    });
});
