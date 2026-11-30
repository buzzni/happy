import { describe, expect, it } from 'vitest';
import { PiiTable } from './table';

describe('R6-R8 session mapping', () => {
    it('reuses numbers across spellings, restores original forms, and escapes literal brackets', () => {
        const table = new PiiTable();
        const source = '010-1234-5678 01012345678 +82 (0)10-1234-5678 ⟦PHONE_1⟧ ⟦ ⟧';
        const masked = table.mask(source);
        expect(masked).toBe('⟦PHONE_1⟧ ⟦PHONE_1.2⟧ ⟦PHONE_1.3⟧ ⟦ESC_L⟧PHONE_1⟦ESC_R⟧ ⟦ESC_L⟧ ⟦ESC_R⟧');
        expect(table.restore(masked)).toBe(source);
        expect(table.mask(source)).toBe(masked);
    });
    it('matches previously learned values without context, but not numeric/email continuations', () => {
        const table = new PiiTable();
        expect(table.mask('계좌: 123-456-789012')).toBe('계좌: ⟦ACCOUNT_1⟧');
        expect(table.mask('export-123-456-789012.csv')).toBe('export-⟦ACCOUNT_1⟧.csv');
        expect(table.mask('9123-456-7890123')).toBe('9123-456-7890123');
        table.mask('a@b.com');
        expect(table.mask('aa@b.com')).toBe('⟦EMAIL_2⟧');
    });
    it('does not reuse a shorter number inside another number, including Unicode digits', () => {
        const table = new PiiTable();
        expect(table.mask('0101234567')).toBe('⟦PHONE_1⟧');
        expect(table.mask('01012345678')).toBe('⟦PHONE_2⟧');
        table.mask('계좌 123-456-789012');
        expect(table.mask('𝟡123-456-789012𝟡')).toBe('𝟡123-456-789012𝟡');
    });
    it('keeps number allocation synchronous across callers and preserves unchanged prefixes', async () => {
        const table = new PiiTable();
        const before = table.mask('메일 first@example.com');
        expect(await Promise.all(Array.from({ length: 20 }, async () => table.mask('01012345678'))))
            .toEqual(Array(20).fill('⟦PHONE_1⟧'));
        expect(table.mask('메일 first@example.com')).toBe(before);
    });
    it('does not recursively restore original text that itself looks like a token', () => {
        const table = new PiiTable();
        expect(table.restore(table.mask('⟦ESC_L⟧ ⟦PHONE_999⟧'))).toBe('⟦ESC_L⟧ ⟦PHONE_999⟧');
        expect(table.restore('⟦phone_1⟧ ⟦PHONE_999⟧')).toBe('⟦phone_1⟧ ⟦PHONE_999⟧');
    });
    it('canonicalizes fullwidth and case variants while retaining spelling', () => {
        const table = new PiiTable();
        const source = 'Ａ＠Ｂ．ＣＯＭ a@b.com';
        expect(table.mask(source)).toBe('⟦EMAIL_1⟧ ⟦EMAIL_1.2⟧');
        expect(table.restore(table.mask(source))).toBe(source);
    });
    it('round trips a phone ending in an expanded compatibility character', () => {
        const table = new PiiTable();
        const source = '연락 010-1234-567⒏ 다음';
        expect(table.mask(source)).toBe('연락 ⟦PHONE_1⟧ 다음');
        expect(table.restore(table.mask(source))).toBe(source);
    });
    it('masks previously learned emails before a sentence-final period', () => {
        const table = new PiiTable(); table.mask('person@example.com');
        expect(table.mask('Contact person@example.com.')).toBe('Contact ⟦EMAIL_1⟧.');
    });

    it('learns new spellings of known accounts and passports without spreading context', () => {
        const table = new PiiTable();
        table.mask('계좌 3333-01-1234567 여권 M123A4567');
        const source = '3333011234567 ３３３３－０１－１２３４５６７ m123a4567';
        expect(table.mask(source)).toBe('⟦ACCOUNT_1.2⟧ ⟦ACCOUNT_1.3⟧ ⟦PASSPORT_1.2⟧');
        expect(table.restore(table.mask(source))).toBe(source);
        expect(table.mask('733330112345679 M876B5432')).toBe('733330112345679 M876B5432');
    });
    it('does not swallow an adjacent known account or match inside Unicode digits', () => {
        const table = new PiiTable(); table.mask('account 777-555-1234 777-555-123456');
        expect(table.mask('7775551234 777555123456')).toBe('⟦ACCOUNT_1.2⟧ ⟦ACCOUNT_2.2⟧');
        expect(table.mask('𝟡7775551234𝟡')).toBe('𝟡7775551234𝟡');
    });

});
