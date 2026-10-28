import { describe, expect, it } from 'vitest';
import { PiiRequestMasker } from './request';

describe('R5/R7 request boundary', () => {
    it('masks system, messages, tool results and nested input while preserving controls and signatures', () => {
        const masker = new PiiRequestMasker();
        const request = {
            model: '01012345678', max_tokens: 1024,
            system: [{ type: 'text', text: '01012345678', cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'assistant', content: [
                { type: 'thinking', thinking: '01012345678', signature: '01012345678' },
                { type: 'redacted_thinking', data: '01012345678' },
                { type: 'tool_use', id: '01012345678', name: 'Edit', input: { nested: ['01012345678'], count: 1 } },
            ] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: '01012345678', content: '01012345678' }] }],
        };
        const original = JSON.stringify(request);
        const result = masker.mask(request);
        expect(result.body.system[0].text).toBe('⟦PHONE_1⟧');
        expect(result.body.messages[0].content[2]).toMatchObject({ id: '01012345678', input: { nested: ['⟦PHONE_1⟧'], count: 1 } });
        expect(result.body.messages[1].content[0]).toMatchObject({ content: '⟦PHONE_1⟧', tool_use_id: '01012345678' });
        expect(result.body.messages[0].content.slice(0, 2)).toEqual(request.messages[0].content.slice(0, 2));
        expect(result.body.model).toBe(request.model);
        expect(JSON.stringify(request)).toBe(original);
        expect(result.newValues).toBe(1);
        expect(JSON.stringify(masker.mask(request).body)).toBe(JSON.stringify(result.body));
    });
    it('shares context within a tool result but not with a different message', () => {
        const masker = new PiiRequestMasker();
        const result = masker.mask({ messages: [{ role: 'user', content: [
            { type: 'text', text: 'M87654321' },
            { type: 'tool_result', content: [{ type: 'text', text: 'Passport' }, { type: 'text', text: 'M12345678' }] },
        ] }] });
        expect(JSON.stringify(result.body)).toContain('⟦PASSPORT_1⟧');
        expect(JSON.stringify(result.body)).toContain('M87654321');
    });
    it('warns when a later discovery changes a previously transmitted prefix', () => {
        const masker = new PiiRequestMasker();
        const first = { messages: [{ role: 'user', content: 'M12345678' }] };
        const sent = masker.mask(first);
        expect(sent.previouslyExposed).toBe(false);
        sent.commitExposure();
        const second = { messages: [...first.messages, { role: 'user', content: 'Passport M12345678' }] };
        const result = masker.mask(second);
        expect(result.previouslyExposed).toBe(true);
        expect(result.body.messages[0].content).toBe('⟦PASSPORT_1⟧');
        result.commitExposure();
        expect(masker.mask(second).previouslyExposed).toBe(false);
    });
    it('does not claim unsent requests exposed an original value', () => {
        const masker = new PiiRequestMasker();
        masker.mask({ messages: [{ role: 'user', content: 'M12345678' }] });
        expect(masker.mask({ messages: [{ role: 'user', content: 'Passport M12345678' }] }).previouslyExposed).toBe(false);
    });

    it('retains exposure warnings after an unsent request has learned the value', () => {
        const masker = new PiiRequestMasker();
        masker.mask({ messages: [{ role: 'user', content: 'M12345678' }] }).commitExposure();
        const contextual = { messages: [{ role: 'user', content: 'Passport M12345678' }] };
        masker.mask(contextual);
        const next = masker.mask(contextual);
        expect(next.previouslyExposed).toBe(true);
        next.commitExposure();
        expect(masker.mask(contextual).previouslyExposed).toBe(false);
    });
    it('uses the complete tool input as context, including field names', () => {
        const masker = new PiiRequestMasker();
        const result = masker.mask({ messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: 'Write', id: 'x', input: { 계좌번호: '777555123456', 여권: 'M12345678' } }] }] });
        expect(result.body.messages[0].content[0].input).toEqual({ 계좌번호: '⟦ACCOUNT_1⟧', 여권: '⟦PASSPORT_1⟧' });
    });

    it('keeps barcode context during exposure-history checks', () => {
        const masker = new PiiRequestMasker();
        const first = { messages: [{ role: 'user', content: [{ type: 'tool_result', content: [
            { type: 'text', text: 'barcode list' }, { type: 'text', text: '8801011234567' },
        ] }] }] };
        const sent = masker.mask(first); sent.commitExposure();
        const next = masker.mask({ messages: [...first.messages, { role: 'user', content: '01012345678' }] });
        expect(next.previouslyExposed).toBe(false);
        expect(next.body.messages[0]).toEqual(sent.body.messages[0]);
        expect(masker.table.counts).toEqual({ PHONE: 1 });
    });
    it('masks tool descriptions and schema prose without changing schema identifiers', () => {
        const masker = new PiiRequestMasker();
        const result = masker.mask({ tools: [{ name: 'lookup', description: 'Call 010-1234-5678', input_schema: {
            type: 'object', properties: { phone: { type: 'string', description: '010-1234-5678' } }, required: ['phone'],
        } }], messages: [] });
        expect(result.body.tools[0].description).toBe('Call ⟦PHONE_1⟧');
        expect(result.body.tools[0].input_schema.properties.phone.description).toBe('⟦PHONE_1⟧');
        expect(result.body.tools[0].input_schema.required).toEqual(['phone']);
    });

    it('preserves aliases, spellings and exposure history after a snapshot round trip', () => {
        const masker = new PiiRequestMasker();
        masker.mask({ messages: [{ content: 'M87654321' }] }).commitExposure();
        masker.mask({ messages: [{ content: 'account 777-555-123456' }] }).commitExposure();
        const restored = PiiRequestMasker.restore(JSON.parse(JSON.stringify(masker.snapshot())));
        expect(restored.mask({ messages: [{ content: 'Passport M87654321 777555123456' }] })).toMatchObject({
            body: { messages: [{ content: 'Passport ⟦PASSPORT_1⟧ ⟦ACCOUNT_1.2⟧' }] }, previouslyExposed: true,
        });
        expect(() => PiiRequestMasker.restore({ version: 99 })).toThrow('pii-invalid-snapshot');
    });
    it('uses verified Read context for later file chunks without affecting other messages', () => {
        const masker = new PiiRequestMasker(undefined, (_id, path) => ({ path, identity: path, version: '1' }));
        const read = (id: string, text: string) => [
            { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: '/customers.csv' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] },
        ];
        masker.mask({ messages: read('a', '계좌번호,여권') });
        expect(JSON.stringify(masker.mask({ messages: read('b', '777555123456,M87654321') }).body)).toContain('⟦ACCOUNT_1⟧,⟦PASSPORT_1⟧');
        expect(masker.mask({ messages: [{ content: 'M12345678' }] }).body.messages[0].content).toBe('M12345678');
    });

    it('can resume, commit contextual history, and resume again without duplicate history', () => {
        const body = { messages: [{ content: [{ type: 'tool_result', content: 'account 777555123456' }] }] };
        const first = new PiiRequestMasker(); first.mask(body).commitExposure();
        const second = PiiRequestMasker.restore(JSON.parse(JSON.stringify(first.snapshot()))); second.mask(body).commitExposure();
        expect(() => PiiRequestMasker.restore(JSON.parse(JSON.stringify(second.snapshot())))).not.toThrow();
    });

});
