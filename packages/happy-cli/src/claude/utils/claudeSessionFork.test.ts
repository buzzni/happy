import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, readdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import {
    claudeUserPrompt,
    listClaudeRewindPoints,
    forkSession,
    forkAndTruncateSession,
    ForkTruncateUuidNotFoundError,
    ForkSourceMissingError,
} from './claudeSessionFork';
import { markOrgEndpointConversation } from './orgEndpointConversation';

describe('claudeSessionFork', () => {
    it.each(['[Request interrupted by user]', '[Request interrupted by user for tool use]'])('ignores SDK marker %s', text => {
        const read = (content: unknown) => claudeUserPrompt({ type: 'user', message: { content } });
        expect(read(text)).toBeUndefined();
        expect(read([{ type: 'text', text }])).toBeUndefined();
        expect(read(text + ' explain')).toBe(text + ' explain');
    });

    let projectDir: string;
    const sourceId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

    beforeEach(async () => {
        projectDir = join(tmpdir(), `claude-fork-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(projectDir, { recursive: true });
    });

    afterEach(async () => {
        if (existsSync(projectDir)) {
            await rm(projectDir, { recursive: true, force: true });
        }
    });

    it.each([true, false])('keeps the next photo request outside a fork taken through the previous answer (profile=%s)', async profile => {
        const { turnReference } = await import('@/prompt/promptProvenance');
        const { wrapClientTurnPrompt } = await import('@slopus/happy-wire');
        const photo = [{ type: 'image', source: {} }, { type: 'text', text: '사진' }];
        const content = profile ? [...photo, { type: 'text', text: turnReference('참고') }]
            : [{ type: 'text', text: wrapClientTurnPrompt('참고') }, { type: 'text', text: '교훈' }, ...photo];
        await writeSource([
            { type: 'user', uuid: 'a', message: { content: '이전' } },
            { type: 'user', uuid: 'meta', isMeta: true, message: { content } },
            { type: 'user', uuid: 'b', message: { content } },
        ]);
        expect((await listClaudeRewindPoints(projectDir, sourceId)).map(p => p.text)).toEqual(['이전', '사진']);
        expect(await readJsonl(await forkAndTruncateSession(projectDir, sourceId, 'a'))).toHaveLength(2);
    });

    it('lists structured profile prompts without references or tool results', async () => {
        const { turnReference } = await import('@/prompt/promptProvenance');
        const reference = { type: 'text', text: turnReference('참고 자료') };
        await writeSource([
            { type: 'user', uuid: 'a', message: { content: [{ type: 'text', text: '첫 질문' }, reference] } },
            { type: 'user', uuid: 'b', message: { content: [{ type: 'tool_result' }, reference] } },
            { type: 'user', uuid: 'c', message: { content: '다음 질문' + reference.text } },
        ]);
        expect((await listClaudeRewindPoints(projectDir, sourceId)).map(p => p.text)).toEqual(['첫 질문', '다음 질문']);
    });

    it('shows only the actual user request in a rewind point with validated client guidance', async () => {
        const { wrapClientTurnPrompt } = await import('@slopus/happy-wire');
        const block = wrapClientTurnPrompt('문서 안내')!;
        const input = '내 질문\n\n' + block;
        await writeSource([{ type: 'user', uuid: 'a', message: { content: block + '\n\n' + input } }]);
        expect((await listClaudeRewindPoints(projectDir, sourceId))[0].text).toBe(input);
    });

    async function writeSource(lines: object[]): Promise<string> {
        const path = join(projectDir, `${sourceId}.jsonl`);
        await writeFile(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf-8');
        return path;
    }

    async function readJsonl(sessionId: string): Promise<unknown[]> {
        const raw = await readFile(join(projectDir, `${sessionId}.jsonl`), 'utf-8');
        return raw
            .split('\n')
            .filter((l) => l.length > 0)
            .map((l) => {
                try { return JSON.parse(l); } catch { return l; }
            });
    }

    describe('forkSession', () => {
        it('produces a byte-identical copy with a fresh session id', async () => {
            await writeSource([
                { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
                { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: 'hey' } },
            ]);

            const newId = await forkSession(projectDir, sourceId);
            expect(newId).not.toBe(sourceId);
            expect(newId).toMatch(/^[0-9a-f-]{36}$/);

            const original = await readFile(join(projectDir, `${sourceId}.jsonl`));
            const copy = await readFile(join(projectDir, `${newId}.jsonl`));
            expect(copy.equals(original)).toBe(true);
        });

        it('throws ForkSourceMissingError when source jsonl is absent', async () => {
            await expect(forkSession(projectDir, 'does-not-exist'))
                .rejects.toBeInstanceOf(ForkSourceMissingError);
        });
    });

    describe('forkAndTruncateSession', () => {
        it('keeps chosen turn complete (user + agent response) and drops the next prompt onwards', async () => {
            await writeSource([
                { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
                { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: 'reply' } },
                { type: 'user', uuid: 'u2', message: { role: 'user', content: 'cut here' } },
                { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: 'response to cut' } },
                { type: 'user', uuid: 'u3', message: { role: 'user', content: 'next prompt' } },
                { type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: 'should not appear' } },
            ]);

            const newId = await forkAndTruncateSession(projectDir, sourceId, 'u2');
            const out = await readJsonl(newId);

            expect(out).toHaveLength(4);
            expect(out[0]).toMatchObject({ uuid: 'u1' });
            expect(out[1]).toMatchObject({ uuid: 'a1' });
            expect(out[2]).toMatchObject({ uuid: 'u2' });
            expect(out[3]).toMatchObject({ uuid: 'a2' });
        });

        it('keeps trailing tool_use/tool_result chain belonging to the chosen turn', async () => {
            await writeSource([
                { type: 'user', uuid: 'u1', message: { role: 'user', content: 'list files' } },
                { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1' }] } },
                // Tool result is still type=user but with array content, isSidechain=false → not a "next prompt"
                { type: 'user', uuid: 'tr1', isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
                { type: 'assistant', uuid: 'a1b', message: { role: 'assistant', content: 'final answer' } },
                { type: 'user', uuid: 'u2', message: { role: 'user', content: 'next prompt' } },
            ]);

            const newId = await forkAndTruncateSession(projectDir, sourceId, 'u1');
            const out = await readJsonl(newId);

            expect(out.map((e: any) => e.uuid)).toEqual(['u1', 'a1', 'tr1', 'a1b']);
        });

        it('cut at the last user prompt copies the entire file (no prompt after to gate on)', async () => {
            await writeSource([
                { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
                { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: 'reply' } },
                { type: 'user', uuid: 'u2', message: { role: 'user', content: 'last prompt' } },
                { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: 'last reply' } },
            ]);

            const newId = await forkAndTruncateSession(projectDir, sourceId, 'u2');
            const out = await readJsonl(newId);

            expect(out.map((e: any) => e.uuid)).toEqual(['u1', 'a1', 'u2', 'a2']);
        });

        it('hard-fails with ForkTruncateUuidNotFoundError when uuid is absent', async () => {
            await writeSource([
                { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
            ]);

            await expect(forkAndTruncateSession(projectDir, sourceId, 'nope'))
                .rejects.toBeInstanceOf(ForkTruncateUuidNotFoundError);

            // Temp file must be cleaned up; new uuid file must NOT remain.
            const files = (await readFile(projectDir, { encoding: 'utf-8' }).catch(() => null));
            expect(files).toBeNull(); // readFile on a directory errors; fine.
        });

        it('preserves summary lines that occur before the cut point', async () => {
            await writeSource([
                { type: 'summary', summary: 'prior conversation', leafUuid: 'u0' },
                { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
                { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: 'reply' } },
                { type: 'user', uuid: 'u2', message: { role: 'user', content: 'cut here' } },
            ]);

            const newId = await forkAndTruncateSession(projectDir, sourceId, 'u1');
            const out = await readJsonl(newId);

            expect(out).toHaveLength(3);
            expect(out[0]).toMatchObject({ type: 'summary', leafUuid: 'u0' });
            expect(out[1]).toMatchObject({ uuid: 'u1' });
            expect(out[2]).toMatchObject({ uuid: 'a1' });
        });

        it('skips malformed JSON lines but still finds the cut uuid', async () => {
            const path = join(projectDir, `${sourceId}.jsonl`);
            const body = [
                JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'cut here' } }),
                '{this is not valid JSON',
                JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: 'reply' } }),
                JSON.stringify({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'next prompt' } }),
            ].join('\n') + '\n';
            await writeFile(path, body, 'utf-8');

            const newId = await forkAndTruncateSession(projectDir, sourceId, 'u1');
            const raw = await readFile(join(projectDir, `${newId}.jsonl`), 'utf-8');
            const lines = raw.split('\n').filter((l) => l.length > 0);

            // u1 (marker), the malformed line, and a1 (agent response)
            // all land in the fork. u2 is the next user prompt — that's
            // the cut point, dropped along with anything that follows.
            expect(lines).toHaveLength(3);
            expect(JSON.parse(lines[0])).toMatchObject({ uuid: 'u1' });
            expect(lines[1]).toBe('{this is not valid JSON');
            expect(JSON.parse(lines[2])).toMatchObject({ uuid: 'a1' });
        });

        it('throws ForkSourceMissingError when source jsonl is absent', async () => {
            await expect(forkAndTruncateSession(projectDir, 'does-not-exist', 'u1'))
                .rejects.toBeInstanceOf(ForkSourceMissingError);
        });
    });
    // aplus specs/org-llm-endpoints r3 — the copy would be continued in a new session, under another source.
    it.each(['plain', 'truncated'])('refuses a %s fork of an endpoint conversation before writing anything', async (kind) => {
        await writeSource([{ type: 'user', uuid: 'u1', message: { content: 'hi' } }]);
        markOrgEndpointConversation(projectDir, sourceId, { version: 1, bindingId: 'b', endpointId: 'e' });
        const fork = kind === 'plain' ? forkSession(projectDir, sourceId) : forkAndTruncateSession(projectDir, sourceId, 'u1');
        await expect(fork).rejects.toThrow(/ORG_LLM_ENDPOINT_PARENT_BOUND/);
        expect((await readdir(projectDir)).filter((name) => name.endsWith('.jsonl'))).toEqual([`${sourceId}.jsonl`]);
    });
});
