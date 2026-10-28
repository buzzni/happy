import { describe, expect, it } from 'vitest';
import { normalizeTextBlock } from './textBlock';

describe('PII text block normalization', () => {
    it('maps normalized matches to the original UTF-16 span', () => {
        const original = '😀 연락: ０１０－１２３４－５６７８ 끝';
        const block = normalizeTextBlock(original);
        const start = block.text.indexOf('010-1234-5678');
        const span = block.originalSpan(start, start + 13);
        expect(original.slice(span.start, span.end)).toBe('０１０－１２３４－５６７８');
        expect(original.slice(0, span.start) + 'MASK' + original.slice(span.end)).toBe('😀 연락: MASK 끝');
    });
    it.each(['A\u0327\u0301', 'ｶﾞ', 'ㄱㅏ', 'ㄱㅏㄱ', 'ﬃ', 'e\u0301', '\u1100\u1161', '㍿', '👩‍💻', 'Ａ\u030a'])('preserves normalization and source coverage for %s', (original) => {
        const block = normalizeTextBlock(original);
        expect(block.text).toBe(original.normalize('NFKC'));
        expect(block.originalSpan(0, block.text.length)).toEqual({ start: 0, end: original.length });
    });
    it('does not permit replacing only part of an expanded source character', () => {
        const block = normalizeTextBlock('xﬃy');
        expect(() => block.originalSpan(1, 2)).toThrow();
        expect(block.originalSpan(1, 4)).toEqual({ start: 1, end: 2 });
    });
    it('applies context anywhere in one block, across CSV lines, without leaking to another block', () => {
        expect(normalizeTextBlock('１２３\n４５６\nＡＣＣＯＵＮＴ').context.account).toBe(true);
        expect(normalizeTextBlock('１２３\n４５６').context.account).toBe(false);
        expect(normalizeTextBlock('여권 Passport').context.passport).toBe(true);
        expect(normalizeTextBlock('상품코드\n8801234567893').context.barcode).toBe(true);
    });
    it('maps a long fullwidth block without losing source boundaries', () => {
        const block = normalizeTextBlock('Ａ'.repeat(60_000) + '０１０－１２３４－５６７８');
        expect(block.originalSpan(60_000, 60_013)).toEqual({ start: 60_000, end: 60_013 });
    });
    it('rejects invalid ranges and handles empty blocks', () => {
        expect(normalizeTextBlock('').text).toBe('');
        const block = normalizeTextBlock('abc');
        for (const [start, end] of [[-1, 1], [2, 1], [0, 4], [0.5, 2]]) {
            expect(() => block.originalSpan(start, end)).toThrow();
        }
    });
});
