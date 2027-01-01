import fastify from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Fastify } from "../types";

type SessionRecord = {
    id: string;
    accountId: string;
    seq: number;
};

type MessageRecord = {
    id: string;
    sessionId: string;
    seq: number;
    localId: string | null;
    content: unknown;
    createdAt: Date;
    updatedAt: Date;
};

const {
    state,
    emitUpdateMock,
    dbMock,
    accountUpdateMock,
    resetState,
    seedSession,
    seedMessage
} = vi.hoisted(() => {
    const state = {
        sessions: [] as SessionRecord[],
        messages: [] as MessageRecord[],
        accountSeqById: new Map<string, number>(),
        nextMessageId: 1,
        nowMs: 1700000000000,
        // Simulated DB latency of every query made inside an interactive
        // transaction, charged against the transaction's timeout like Prisma.
        txQueryLatencyMs: 0
    };

    const resetState = () => {
        state.sessions = [];
        state.messages = [];
        state.accountSeqById = new Map<string, number>();
        state.nextMessageId = 1;
        state.nowMs = 1700000000000;
        state.txQueryLatencyMs = 0;
    };

    const seedSession = (input: Partial<SessionRecord> & Pick<SessionRecord, "id" | "accountId">) => {
        state.sessions.push({
            id: input.id,
            accountId: input.accountId,
            seq: input.seq ?? 0
        });
        if (!state.accountSeqById.has(input.accountId)) {
            state.accountSeqById.set(input.accountId, 0);
        }
    };

    const seedMessage = (input: {
        sessionId: string;
        seq: number;
        localId: string | null;
        content: unknown;
    }) => {
        const createdAt = new Date(state.nowMs);
        state.nowMs += 1;
        const msg: MessageRecord = {
            id: `seed-${state.nextMessageId}`,
            sessionId: input.sessionId,
            seq: input.seq,
            localId: input.localId,
            content: input.content,
            createdAt,
            updatedAt: createdAt
        };
        state.nextMessageId += 1;
        state.messages.push(msg);
    };

    const selectFields = <T extends Record<string, unknown>>(row: T, select?: Record<string, boolean>) => {
        if (!select) {
            return { ...row };
        }
        const picked: Record<string, unknown> = {};
        for (const [key, enabled] of Object.entries(select)) {
            if (enabled) {
                picked[key] = row[key];
            }
        }
        return picked;
    };

    const sessionFindFirst = vi.fn(async (args: any) => {
        const row = state.sessions.find((session) => (
            session.id === args?.where?.id &&
            session.accountId === args?.where?.accountId
        ));
        if (!row) {
            return null;
        }
        return selectFields(row as unknown as Record<string, unknown>, args?.select) as SessionRecord;
    });

    const sessionUpdate = vi.fn(async (args: any) => {
        const session = state.sessions.find((item) => item.id === args?.where?.id);
        if (!session) {
            throw new Error("Session not found");
        }
        const increment = args?.data?.seq?.increment ?? 0;
        session.seq += increment;
        return selectFields(session as unknown as Record<string, unknown>, args?.select);
    });

    const accountUpdate = vi.fn(async (args: any) => {
        const accountId = args?.where?.id as string;
        const current = state.accountSeqById.get(accountId) ?? 0;
        const increment = args?.data?.seq?.increment ?? 0;
        const next = current + increment;
        state.accountSeqById.set(accountId, next);
        return selectFields({ seq: next }, args?.select);
    });

    const sessionMessageFindMany = vi.fn(async (args: any) => {
        // Emulate the actual Prisma/PostgreSQL INT4 constraint, not JS numbers.
        for (const value of Object.values(args?.where?.seq ?? {})) {
            if (typeof value === "number" && (value > 2_147_483_647 || value < -2_147_483_648)) throw new Error("INT4 overflow");
        }
        let rows = [...state.messages];

        if (args?.where?.sessionId) {
            rows = rows.filter((message) => message.sessionId === args.where.sessionId);
        }
        if (typeof args?.where?.seq?.gt === "number") {
            rows = rows.filter((message) => message.seq > args.where.seq.gt);
        }
        if (typeof args?.where?.seq?.lt === "number") {
            rows = rows.filter((message) => message.seq < args.where.seq.lt);
        }
        if (Array.isArray(args?.where?.localId?.in)) {
            const localIds = new Set(args.where.localId.in);
            rows = rows.filter((message) => localIds.has(message.localId));
        }
        if (args?.orderBy?.seq === "asc") {
            rows.sort((a, b) => a.seq - b.seq);
        }
        if (args?.orderBy?.seq === "desc") {
            rows.sort((a, b) => b.seq - a.seq);
        }
        if (args?.orderBy?.createdAt === "desc") {
            rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        }
        if (typeof args?.take === "number") {
            rows = rows.slice(0, args.take);
        }

        return rows.map((row) => selectFields(row as unknown as Record<string, unknown>, args?.select));
    });

    const sessionMessageCreate = vi.fn(async (args: any) => {
        const createdAt = new Date(state.nowMs);
        state.nowMs += 1;
        const row: MessageRecord = {
            id: `msg-${state.nextMessageId}`,
            sessionId: args?.data?.sessionId,
            seq: args?.data?.seq,
            localId: args?.data?.localId ?? null,
            content: args?.data?.content,
            createdAt,
            updatedAt: createdAt
        };
        state.nextMessageId += 1;
        state.messages.push(row);
        return selectFields(row as unknown as Record<string, unknown>, args?.select);
    });

    const sessionMessageCreateManyAndReturn = vi.fn(async (args: any) => {
        const rows = [];
        for (const data of args?.data ?? []) {
            rows.push(await sessionMessageCreate({ data, select: args?.select }));
        }
        return rows;
    });

    // Prisma's interactive-transaction default when no `timeout` is passed.
    const PRISMA_DEFAULT_TX_TIMEOUT_MS = 5000;

    const transaction = vi.fn(async (fn: any, options?: { timeout?: number }) => {
        const timeoutMs = options?.timeout ?? PRISMA_DEFAULT_TX_TIMEOUT_MS;
        let elapsedMs = 0;
        const timed = (query: (args: any) => Promise<any>) => async (args: any) => {
            const result = await query(args);
            elapsedMs += state.txQueryLatencyMs;
            if (elapsedMs > timeoutMs) {
                throw Object.assign(new Error(
                    `Transaction already closed: The timeout for this transaction was ${timeoutMs} ms, ` +
                    `however ${elapsedMs} ms passed since the start of the transaction.`
                ), { code: "P2028" });
            }
            return result;
        };
        return fn({
            $queryRaw: timed(async () => [{ id: 'locked-session' }]),
            session: {
                update: timed(sessionUpdate)
            },
            sessionMessage: {
                findMany: timed(sessionMessageFindMany),
                create: timed(sessionMessageCreate),
                createManyAndReturn: timed(sessionMessageCreateManyAndReturn)
            },
            account: {
                update: timed(accountUpdate)
            }
        });
    });

    const dbMock = {
        session: {
            findFirst: sessionFindFirst,
            update: sessionUpdate
        },
        account: {
            update: accountUpdate
        },
        sessionMessage: {
            findMany: sessionMessageFindMany,
            create: sessionMessageCreate
        },
        $transaction: transaction
    };

    const emitUpdateMock = vi.fn();

    return {
        state,
        emitUpdateMock,
        dbMock,
        accountUpdateMock: accountUpdate,
        resetState,
        seedSession,
        seedMessage
    };
});

vi.mock("@/storage/db", () => ({
    db: dbMock
}));

vi.mock("@/utils/randomKeyNaked", () => ({
    randomKeyNaked: vi.fn(() => "update-id")
}));

vi.mock("@/app/events/eventRouter", () => ({
    eventRouter: {
        emitUpdate: emitUpdateMock
    },
    buildNewMessageUpdate: vi.fn((message: unknown, sessionId: string, updateSeq: number, updateId: string) => ({
        id: updateId,
        seq: updateSeq,
        body: {
            t: "new-message",
            sid: sessionId,
            message
        },
        createdAt: Date.now()
    }))
}));

import { v3SessionRoutes } from "./v3SessionRoutes";

async function createApp() {
    const app = fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;

    typed.decorate("authenticate", async (request: any, reply: any) => {
        const userId = request.headers["x-user-id"];
        if (typeof userId !== "string") {
            return reply.code(401).send({ error: "Unauthorized" });
        }
        request.userId = userId;
    });

    // These cases are about the account path, so the session-scope decorator
    // stands in as the same account-only check. It has to be present: the
    // routes refuse to register without it rather than losing their preHandler.
    typed.decorate("authenticateSessionScope", (typed as any).authenticate);

    v3SessionRoutes(typed);
    await typed.ready();
    return typed;
}

describe("v3SessionRoutes", () => {
    let app: Fastify;

    beforeEach(() => {
        resetState();
        emitUpdateMock.mockClear();
        accountUpdateMock.mockClear();
    });

    afterEach(async () => {
        if (app) {
            await app.close();
        }
    });

    it("reads messages in seq order from the beginning", async () => {
        seedSession({ id: "session-1", accountId: "user-1" });
        seedMessage({ sessionId: "session-1", seq: 2, localId: "l2", content: { t: "encrypted", c: "b" } });
        seedMessage({ sessionId: "session-1", seq: 1, localId: "l1", content: { t: "encrypted", c: "a" } });

        app = await createApp();
        const response = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" }
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.hasMore).toBe(false);
        expect(body.messages.map((message: any) => message.seq)).toEqual([1, 2]);
    });

    it("supports cursor pagination with hasMore", async () => {
        seedSession({ id: "session-1", accountId: "user-1" });
        for (let seq = 1; seq <= 5; seq += 1) {
            seedMessage({ sessionId: "session-1", seq, localId: `l${seq}`, content: { t: "encrypted", c: String(seq) } });
        }

        app = await createApp();
        const page1 = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?after_seq=0&limit=2",
            headers: { "x-user-id": "user-1" }
        });
        const body1 = page1.json();
        expect(body1.messages.map((message: any) => message.seq)).toEqual([1, 2]);
        expect(body1.hasMore).toBe(true);

        const page2 = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?after_seq=2&limit=2",
            headers: { "x-user-id": "user-1" }
        });
        const body2 = page2.json();
        expect(body2.messages.map((message: any) => message.seq)).toEqual([3, 4]);
        expect(body2.hasMore).toBe(true);

        const page3 = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?after_seq=4&limit=2",
            headers: { "x-user-id": "user-1" }
        });
        const body3 = page3.json();
        expect(body3.messages.map((message: any) => message.seq)).toEqual([5]);
        expect(body3.hasMore).toBe(false);
    });

    it("supports backward pagination with before_seq returning newest first", async () => {
        seedSession({ id: "session-1", accountId: "user-1" });
        for (let seq = 1; seq <= 5; seq += 1) {
            seedMessage({ sessionId: "session-1", seq, localId: `l${seq}`, content: { t: "encrypted", c: String(seq) } });
        }

        app = await createApp();
        // No before_seq cursor → ask for the latest page.
        // Use Number.MAX_SAFE_INTEGER as the upper bound so the server returns
        // the newest messages first without the client needing to know the
        // current max seq.
        const latest = await app.inject({
            method: "GET",
            url: `/v3/sessions/session-1/messages?before_seq=${Number.MAX_SAFE_INTEGER}&limit=2`,
            headers: { "x-user-id": "user-1" }
        });
        expect(latest.statusCode).toBe(200);
        const body1 = latest.json();
        expect(body1.messages.map((message: any) => message.seq)).toEqual([5, 4]);
        expect(body1.hasMore).toBe(true);
        expect(dbMock.sessionMessage.findMany.mock.calls.at(-1)?.[0].where).toEqual({ sessionId: "session-1" });

        // Cursor backward from the lowest seq returned in the previous page.
        const older = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?before_seq=4&limit=2",
            headers: { "x-user-id": "user-1" }
        });
        const body2 = older.json();
        expect(body2.messages.map((message: any) => message.seq)).toEqual([3, 2]);
        expect(body2.hasMore).toBe(true);

        // Final page: only seq=1 remains.
        const oldest = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?before_seq=2&limit=2",
            headers: { "x-user-id": "user-1" }
        });
        const body3 = oldest.json();
        expect(body3.messages.map((message: any) => message.seq)).toEqual([1]);
        expect(body3.hasMore).toBe(false);
    });

    it("rejects requests that combine after_seq and before_seq", async () => {
        seedSession({ id: "session-1", accountId: "user-1" });
        seedMessage({ sessionId: "session-1", seq: 1, localId: "l1", content: { t: "encrypted", c: "a" } });

        app = await createApp();
        const response = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?after_seq=0&before_seq=10",
            headers: { "x-user-id": "user-1" }
        });
        expect(response.statusCode).toBe(400);
    });

    it("returns empty results for empty sessions and after_seq beyond latest", async () => {
        seedSession({ id: "session-1", accountId: "user-1" });
        seedMessage({ sessionId: "session-1", seq: 1, localId: "l1", content: { t: "encrypted", c: "a" } });

        app = await createApp();
        const emptyResponse = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?after_seq=1",
            headers: { "x-user-id": "user-1" }
        });

        expect(emptyResponse.statusCode).toBe(200);
        const body = emptyResponse.json();
        expect(body.messages).toEqual([]);
        expect(body.hasMore).toBe(false);
    });

    it("enforces read query bounds and auth/session ownership", async () => {
        seedSession({ id: "session-1", accountId: "owner-user" });
        app = await createApp();

        const invalidLimit = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?limit=0",
            headers: { "x-user-id": "owner-user" }
        });
        expect(invalidLimit.statusCode).toBe(400);

        const tooLargeLimit = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages?limit=501",
            headers: { "x-user-id": "owner-user" }
        });
        expect(tooLargeLimit.statusCode).toBe(400);

        const unauthorized = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages"
        });
        expect(unauthorized.statusCode).toBe(401);

        const wrongOwner = await app.inject({
            method: "GET",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "another-user" }
        });
        expect(wrongOwner.statusCode).toBe(404);
    });

    it("sends a single message and emits a new-message update", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 0 });

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: [
                    { localId: "l1", content: "enc-content-1" }
                ]
            }
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.messages).toHaveLength(1);
        expect(body.messages[0].seq).toBe(1);
        expect(body.messages[0].localId).toBe("l1");

        expect(state.messages).toHaveLength(1);
        expect(state.messages[0].content).toEqual({ t: "encrypted", c: "enc-content-1" });
        expect(emitUpdateMock).toHaveBeenCalledTimes(1);
    });

    it("sends multiple messages with sequential seq numbers", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 0 });

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: [
                    { localId: "l1", content: "enc-1" },
                    { localId: "l2", content: "enc-2" },
                    { localId: "l3", content: "enc-3" }
                ]
            }
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.messages.map((message: any) => message.seq)).toEqual([1, 2, 3]);
        expect(emitUpdateMock).toHaveBeenCalledTimes(3);
    });

    it("allocates every update seq for a batch in one Account.seq update", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 0 });

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: [
                    { localId: "l1", content: "enc-1" },
                    { localId: "l2", content: "enc-2" },
                    { localId: "l3", content: "enc-3" }
                ]
            }
        });

        expect(response.statusCode).toBe(200);
        // Every account writer contends on the same row, so the whole batch
        // takes its update seqs in a single increment.
        expect(accountUpdateMock).toHaveBeenCalledTimes(1);
        expect(accountUpdateMock).toHaveBeenCalledWith({
            where: { id: "user-1" },
            select: { seq: true },
            data: { seq: { increment: 3 } }
        });

        // Each emitted update still carries its own strictly increasing seq,
        // in the same order as the messages it announces.
        const emitted = emitUpdateMock.mock.calls.map(([call]: any[]) => call);
        expect(emitted.map((call: any) => call.payload.seq)).toEqual([1, 2, 3]);
        expect(emitted.map((call: any) => call.payload.body.message.seq)).toEqual([1, 2, 3]);
        expect(emitted.map((call: any) => call.payload.body.message.content.c)).toEqual([
            "enc-1",
            "enc-2",
            "enc-3"
        ]);
    });

    it("allocates update seqs only for messages it actually announces", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 1 });
        seedMessage({ sessionId: "session-1", seq: 1, localId: "existing", content: { t: "encrypted", c: "old" } });

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: [
                    { localId: "existing", content: "ignored" },
                    { localId: "new-1", content: "new-content" }
                ]
            }
        });

        expect(response.statusCode).toBe(200);
        // A retry that only re-sends already persisted messages must not burn
        // update seqs, and the deduplicated one must not either.
        expect(accountUpdateMock).toHaveBeenCalledTimes(1);
        expect(accountUpdateMock).toHaveBeenCalledWith({
            where: { id: "user-1" },
            select: { seq: true },
            data: { seq: { increment: 1 } }
        });
        expect(emitUpdateMock).toHaveBeenCalledTimes(1);
    });

    it("deduplicates repeated localIds within a batch before allocating announcement seqs", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 0 });
        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: { messages: [
                { localId: "l1", content: "first" },
                { localId: "l1", content: "ignored-duplicate" },
                { localId: "l2", content: "second" }
            ] }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().messages.map((m: any) => m.localId)).toEqual(["l1", "l2"]);
        expect(state.messages).toHaveLength(2);
        expect(accountUpdateMock).toHaveBeenCalledTimes(1);
        expect(accountUpdateMock).toHaveBeenCalledWith({
            where: { id: "user-1" }, select: { seq: true }, data: { seq: { increment: 2 } }
        });
        const emitted = emitUpdateMock.mock.calls.map(([call]: any[]) => call.payload);
        expect(emitted.map((payload: any) => payload.seq)).toEqual([1, 2]);
        expect(emitted.map((payload: any) => payload.body.message.content.c)).toEqual(["first", "second"]);
    });

    it("does not touch Account.seq when every message is already persisted", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 1 });
        seedMessage({ sessionId: "session-1", seq: 1, localId: "existing", content: { t: "encrypted", c: "old" } });

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: [{ localId: "existing", content: "ignored" }]
            }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().messages.map((message: any) => message.localId)).toEqual(["existing"]);
        expect(accountUpdateMock).not.toHaveBeenCalled();
        expect(emitUpdateMock).not.toHaveBeenCalled();
    });

    it("deduplicates by localId and returns mixed existing/new messages sorted by seq", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 1 });
        seedMessage({ sessionId: "session-1", seq: 1, localId: "existing", content: { t: "encrypted", c: "old" } });

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: [
                    { localId: "new-1", content: "new-content" },
                    { localId: "existing", content: "ignored" }
                ]
            }
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.messages.map((message: any) => message.localId)).toEqual(["existing", "new-1"]);
        expect(body.messages.map((message: any) => message.seq)).toEqual([1, 2]);
        expect(state.messages).toHaveLength(2);
        expect(emitUpdateMock).toHaveBeenCalledTimes(1);
    });

    it("stores a full 100-message batch when every DB round-trip inside the transaction is slow", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 0 });
        state.txQueryLatencyMs = 120;

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: {
                messages: Array.from({ length: 100 }, (_, index) => ({
                    localId: `l-${index}`,
                    content: `enc-${index}`
                }))
            }
        });

        // The round-trip count must not grow with the batch size, or a slow
        // DB pushes a large daemon batch past the transaction timeout (P2028).
        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body.messages.map((message: any) => message.seq)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
        expect(body.messages.map((message: any) => message.localId)).toEqual(Array.from({ length: 100 }, (_, index) => `l-${index}`));
        expect(state.messages).toHaveLength(100);
        expect(state.messages[99].content).toEqual({ t: "encrypted", c: "enc-99" });
        const emitted = emitUpdateMock.mock.calls.map(([call]: any[]) => call.payload);
        expect(emitted).toHaveLength(100);
        expect(emitted[99].body.message.seq).toBe(100);
        expect(emitted[99].body.message.content.c).toBe("enc-99");
    });

    it("tolerates the observed ~7s slow-DB transaction instead of failing at Prisma's 5s default", async () => {
        seedSession({ id: "session-1", accountId: "user-1", seq: 0 });
        // Three round-trips at 2.4s each ≈ the 6.9s seen in production.
        state.txQueryLatencyMs = 2400;

        app = await createApp();
        const response = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "user-1" },
            payload: { messages: [{ localId: "l1", content: "enc-1" }] }
        });

        expect(response.statusCode).toBe(200);
        expect(response.json().messages.map((message: any) => message.seq)).toEqual([1]);
    });

    it("enforces send validation limits and auth/session ownership", async () => {
        seedSession({ id: "session-1", accountId: "owner-user" });
        app = await createApp();

        const emptyBatch = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "owner-user" },
            payload: { messages: [] }
        });
        expect(emptyBatch.statusCode).toBe(400);

        const overLimitBatch = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "owner-user" },
            payload: {
                messages: Array.from({ length: 101 }, (_, index) => ({
                    localId: `l-${index}`,
                    content: `enc-${index}`
                }))
            }
        });
        expect(overLimitBatch.statusCode).toBe(400);

        const unauthorized = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            payload: {
                messages: [{ localId: "l1", content: "enc-1" }]
            }
        });
        expect(unauthorized.statusCode).toBe(401);

        const wrongOwner = await app.inject({
            method: "POST",
            url: "/v3/sessions/session-1/messages",
            headers: { "x-user-id": "another-user" },
            payload: {
                messages: [{ localId: "l1", content: "enc-1" }]
            }
        });
        expect(wrongOwner.statusCode).toBe(404);
    });
});
