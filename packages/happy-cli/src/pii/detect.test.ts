import { describe, expect, it } from 'vitest';
import { detectPii } from './detect';

const today = '2026-10-29';
const matches = (text: string) => detectPii(text, today).map(hit => [hit.kind, text.slice(hit.start, hit.end)]);

describe('R5 detection', () => {
    it.each([
        ['01012345678@naver.com', 'EMAIL'], ['name+tag@example.com', 'EMAIL'],
        ['4111 1111 1111 1111', 'CARD'], ['4111-1111-1111-1111', 'CARD'],
        ['4111111111111111', 'CARD'], ['378282246310005', 'CARD'], ['5555555555554444', 'CARD'],
        ['1010123456789', 'RRN'], ['900101-1234567', 'RRN'], ['99-00-123456-78', 'LICENSE'], ['0002294234567', 'RRN'], ['900101 5234567', 'RRN'],
        ['11-23-123456-78', 'LICENSE'], ['112312345678', 'LICENSE'],
        ['010-1234-5678', 'PHONE'], ['0111234567', 'PHONE'], ['02-123-4567', 'PHONE'],
        ['0311234567', 'PHONE'], ['070-1234-5678', 'PHONE'], ['0507-1234-5678', 'PHONE'],
        ['+82-10-1234-5678', 'PHONE'], ['(+82) 10 1234 5678', 'PHONE'],
        ['0082-10-1234-5678', 'PHONE'], ['+82 (0)10-1234-5678', 'PHONE'],
        ['０１０－１２３４－５６７８', 'PHONE'],
    ])('detects %s as %s', (value, kind) => expect(matches(value)).toEqual([[kind, value]]));

    it.each([
        '4111 1111 1111 1112', '4000123456789', '4111111111111111111111',
        '990230-1234567', '270101-3234567', '900101-9234567',
        '1588-1234', '1688-1234', '1800-1234', '10101234567890',
        'time: 9001011234567', 'createdAt: 9001011234567', 'timestamp=1793031279342',
        'barcode: 8801011234567', 'M12345678', '123-456-789012',
    ])('leaves nonmatching input unchanged: %s', value => expect(matches(value)).toEqual([]));

    it('scopes account and passport context to the whole block', () => {
        expect(matches('123-456-789012\n계좌번호')).toEqual([['ACCOUNT', '123-456-789012']]);
        expect(matches('M12345678\n여권')).toEqual([['PASSPORT', 'M12345678']]);
        expect(matches('Passport\nM123A4567')).toEqual([['PASSPORT', 'M123A4567']]);
        expect(matches('M12345678')).toEqual([]);
    });
    it('does not take windows inside longer numeric runs', () => {
        expect(matches('8811-23-123456-7899 9010-1234-56789')).toEqual([]);
    });
    it('uses priority without splitting numeric email local parts', () => {
        expect(matches('01012345678@example.com 010-1234-5678')).toEqual([
            ['EMAIL', '01012345678@example.com'], ['PHONE', '010-1234-5678'],
        ]);
    });
    it('detects adjacent card fields without consuming digits from the next field', () => {
        expect(matches('4111111111111111 5555555555554444 01012345678')).toEqual([
            ['CARD', '4111111111111111'], ['CARD', '5555555555554444'], ['PHONE', '01012345678'],
        ]);
    });
    it('keeps barcode-shaped residents protected without barcode context', () => {
        expect(matches('8801011234567')).toEqual([['RRN', '8801011234567']]);
    });
    it('detects every adjacent account field', () => {
        expect(matches('account\n1234567890 777555123456')).toEqual([
            ['ACCOUNT', '1234567890'], ['ACCOUNT', '777555123456'],
        ]);
    });
    it('does not mistake ordinary words ending in ts for timestamp keys', () => {
        expect(matches('attachments: 900101-1234567')).toEqual([['RRN', '900101-1234567']]);
        expect(matches('contents: 9001011234567')).toEqual([['RRN', '9001011234567']]);
    });
    it('detects email before sentence punctuation', () => {
        expect(matches('Contact person@example.com.')).toEqual([['EMAIL', 'person@example.com']]);
    });

    it('does not apply timestamp exceptions to separated residents', () => {
        expect(matches('createdAt: 900101-1234567')).toEqual([['RRN', '900101-1234567']]);
    });
    it.each(['3528000000000007', '6212345678901232', '6440123456789010'])('covers additional card brand %s', value => {
        expect(matches(value)).toEqual([['CARD', value]]);
    });
    it.each(['010.1234.5678', '(02) 123-4567', '02)123-4567', '82-10-1234-5678'])('covers domestic phone spelling %s', value => {
        expect(matches(value)).toEqual([['PHONE', value]]);
    });

    it('accepts 14-digit Diners only with the brand prefix and Luhn', () => {
        expect(matches('36123456789013')).toEqual([['CARD', '36123456789013']]);
        expect(matches('36123456789014')).toEqual([]);
        expect(matches('41111111111114')).toEqual([]);
        expect(matches('9361234567890139')).toEqual([]);
    });

});
