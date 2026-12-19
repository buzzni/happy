import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { UserMessageSchema, type UserMessage } from '@/api/types';
import { buildCodexDeveloperInstructions, buildCodexTurnPrompt } from '@/codex/codexPrompt';
import { splitTurnOnlyPromptBlocks } from './promptProvenance';
import { SessionPrompt } from './sessionPrompt';

const text = '기준 📚';
const sha256 = createHash('sha256').update(text).digest('hex');
const raw = '한글  \n질문 😃';
function message(profile: unknown, serverSeq: number): UserMessage {
    return { ...UserMessageSchema.parse({ role: 'user', content: { type: 'text', text: raw },
        meta: { sessionPrompt: profile, saycodeSystemPromptEnabled: true } }), serverSeq };
}
const seed = message({ v: 1, sha256, text }, 13);
const ref = message({ v: 1, sha256, seq: 13 }, 16);

describe('session instructions', () => {
    it('uses only the confirmed seed and leaves ordinary Codex and Claude input alone', async () => {
        const cache = new SessionPrompt();
        const read = vi.fn(async () => seed);
        const confirm = vi.fn();
        for (const incoming of [seed, ref]) {
            const standing = await cache.resolve(incoming, read, confirm);
            expect(standing).toBe(text);
            const mode = { appendSystemPrompt: standing, saycodeSystemPromptEnabled: true, sessionPrompt: true };
            expect(buildCodexDeveloperInstructions({ mode })).toContain(text);
            expect(buildCodexTurnPrompt({ mode, includeAppendSystemPrompt: false, hasTitle: false, message: incoming.content.text })).toBe(raw);
            expect(splitTurnOnlyPromptBlocks(standing, undefined)).toEqual({ provider: text, turnOnly: undefined });
        }
        expect(confirm.mock.calls).toEqual([['v1:13:' + sha256]]);
        expect(read).not.toHaveBeenCalled();
        expect(await cache.resolve(message(undefined, 17), read, confirm)).toBeUndefined();
        expect(await new SessionPrompt().resolve(ref, read, confirm)).toBe(text);
        expect(read.mock.calls).toEqual([[13]]);
    });

    it('keeps malformed references visible for refusal without running the input unprotected', async () => {
        for (const invalid of [{ v: 2, sha256, text }, { v: 1, sha256, seq: 0 }, { v: 1, sha256, text, seq: 13 }]) {
            const incoming = message(invalid, 17);
            expect(incoming.content.text).toBe(raw);
            await expect(new SessionPrompt().resolve(incoming, vi.fn(), vi.fn())).rejects.toThrow();
        }
    });

    it('rejects missing, wrong, indirect or forward references and never caches a corrupt seed', async () => {
        const cache = new SessionPrompt();
        for (const row of [undefined, ref, message({ v: 1, sha256, text: 'other' }, 13)]) {
            await expect(cache.resolve(ref, async () => row, vi.fn())).rejects.toThrow();
        }
        const read = vi.fn(async () => seed);
        await expect(cache.resolve({ ...ref, serverSeq: 13 }, read, vi.fn())).rejects.toThrow();
        expect(read).not.toHaveBeenCalled();
    });
});

it('separates the legacy shared header before routing and keeps user-authored examples intact', () => {
    const author = '<saycode-chat-author>{"userId":"u1","username":"사용자","displayName":null,"picture":null}</saycode-chat-author>\n';
    const input = author + raw;
    const wire = { ...ref, content: { type: 'text', text: author + input }, meta: { ...ref.meta, chatAuthor: 'inline' } };
    const parsed = UserMessageSchema.parse(wire);
    expect(parsed.content.text).toBe(input);
    expect(parsed.meta?.chatAuthor).toBe(author);
    expect(UserMessageSchema.parse(parsed)).toEqual(parsed);
    expect(UserMessageSchema.parse({ ...wire, meta: ref.meta }).content.text).toBe(author + input);
    expect(UserMessageSchema.parse({ ...wire, meta: { chatAuthor: 'inline' } }).content.text).toBe(author + input);
    expect(UserMessageSchema.parse({ ...wire, content: { type: 'text', text: raw } }).content.text).toBe(raw);
});
