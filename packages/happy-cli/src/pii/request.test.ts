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

});
