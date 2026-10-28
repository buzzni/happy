import { describe, expect, it } from 'vitest';
import { PiiTable, MAX_ALIAS_BUFFER } from './table';
import { PiiStreamRestorer, restoreResponse } from './restore';

function streamed(table: PiiTable, input: string, json: boolean, cuts: number[]) {
    const restorer = new PiiStreamRestorer(table, json);
    let output = '', start = 0;
    for (const end of [...cuts, input.length]) { output += restorer.push(input.slice(start, end)); start = end; }
    return output + restorer.finish();
}

describe('R10 streaming restoration', () => {
    const table = new PiiTable();
    table.mask('010-1234-5678');
    it('restores at every text split and one character at a time', () => {
        const value = '앞 ⟦PHONE_1⟧ 뒤 ⟦ESC_L⟧PHONE_1⟦ESC_R⟧';
        const expected = '앞 010-1234-5678 뒤 ⟦PHONE_1⟧';
        for (let i = 0; i <= value.length; i++) expect(streamed(table, value, false, [i])).toBe(expected);
        expect(streamed(table, value, false, Array.from({ length: value.length }, (_, i) => i))).toBe(expected);
    });
    it.each([
        '{"old_string":"⟦PHONE_1⟧"}',
        '{"old_string":"\\u27E6PHONE_1\\u27e7"}',
        '{"old_string":"\\u27e6\\u0050\\u0048\\u004f\\u004e\\u0045\\u005f\\u0031\\u27e7"}',
    ])('restores JSON strings at every split: %s', value => {
        for (let i = 0; i <= value.length; i++) expect(JSON.parse(streamed(table, value, true, [i]))).toEqual({ old_string: '010-1234-5678' });
        expect(JSON.parse(streamed(table, value, true, Array.from({ length: value.length }, (_, i) => i)))).toEqual({ old_string: '010-1234-5678' });
    });
    it('preserves escaped backslashes, quotes and unknown aliases', () => {
        const value = '{"a":"\\\\u27e6PHONE_1\\\\u27e7", "b":"\\\"⟦PHONE_999⟧ ⟦phone_1⟧"}';
        for (let i = 0; i <= value.length; i++) expect(streamed(table, value, true, [i])).toBe(value);
    });
    it('escapes restored brackets safely inside JSON strings without recursively interpreting them', () => {
        const source = '⟦ESC_L⟧ ⟧';
        const wire = JSON.stringify({ value: table.mask(source) });
        expect(JSON.parse(streamed(table, wire, true, Array.from({ length: wire.length }, (_, i) => i)))).toEqual({ value: source });
    });
    it('bounds unfinished tokens and flushes incomplete tails unchanged', () => {
        const restorer = new PiiStreamRestorer(table, true);
        const value = '⟦' + 'x'.repeat(MAX_ALIAS_BUFFER * 4) + '\\u27';
        let output = '';
        for (const char of value) { output += restorer.push(char); expect(restorer.bufferedLength).toBeLessThanOrEqual(MAX_ALIAS_BUFFER); }
        expect(output + restorer.finish()).toBe(value);
    });
    it('preserves signed thinking in nonstreaming responses', () => {
        const body = { content: [
            { type: 'text', text: '⟦PHONE_1⟧' },
            { type: 'thinking', thinking: '⟦PHONE_1⟧', signature: 'same' },
            { type: 'tool_use', input: { old_string: '⟦PHONE_1⟧' } },
        ] };
        expect(restoreResponse(body, table)).toEqual({ content: [
            { type: 'text', text: '010-1234-5678' }, body.content[1],
            { type: 'tool_use', input: { old_string: '010-1234-5678' } },
        ] });
    });
});
