import { describe, expect, it } from 'vitest';
import { PiiTable } from './table';
import { PiiRequestMasker } from './request';
import { PiiStreamRestorer } from './restore';
import { detectPii } from './detect';

const key = 'sk-ant-syntheticOnly_AbCdEf0123456789';
const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljU2lnbmF0dXJl';
const pem = '-----BEGIN PRIVATE KEY-----\n' + 'QUJD'.repeat(1500) + '\n-----END PRIVATE KEY-----';

describe('body SECRET boundary', () => {
    it.each([key, jwt, 'ghp_' + 'A'.repeat(36), 'github_pat_' + 'B'.repeat(32), 'glpat-' + 'C'.repeat(24),
        'xoxb-' + '1'.repeat(12) + '-' + 'a'.repeat(24), 'AKIA' + 'A'.repeat(16), 'AIza' + 'a'.repeat(35), pem])('masks a synthetic credential shape %#', value => {
        const table = new PiiTable();
        expect(table.mask(value)).toBe('⟦SECRET_1⟧'); expect(table.restore(table.mask(value))).toBe(value);
    });
    it.each([
        ['password="short value"', 'short value'], ['{"api_key":"alpha\\\"beta"}', 'alpha\\\"beta'],
        ['--password short', 'short'], ['https://example.invalid/?access_token=abcXYZ&x=1', 'abcXYZ'],
        ['Bearer synthetic/abc+=', 'synthetic/abc+='], ['CLIENT_SECRET=hello#world', 'hello#world'],
    ])('masks only the explicit field value: %s', (text, value) => {
        const hits = detectPii(text); expect(hits).toHaveLength(1); expect(hits[0].kind).toBe('SECRET');
        expect(text.slice(hits[0].start, hits[0].end)).toBe(value);
    });
    it('gives a complete secret precedence over learned PII and restores case-sensitive originals', () => {
        const table = new PiiTable(); table.mask('01012345678');
        expect(table.mask('password=prefix01012345678suffix')).toBe('password=⟦SECRET_1⟧');
        expect(table.mask('password=Abc password=abc')).toBe('password=⟦SECRET_2⟧ password=⟦SECRET_3⟧');
        expect(table.mask('prefix01012345678suffix')).toBe('⟦SECRET_1⟧');
    });
    it('does not invent credentials from ordinary identifiers or entropy alone', () => {
        expect(detectPii('max_tokens=128 token_count=10 public_key=example password_policy=strict cache_key=abcdef ' + 'Z'.repeat(1024 * 1024))).toEqual([]);
    });
    it('masks structured tool-input secret fields and retains exact snapshot/JSON stream restoration', () => {
        const masker = new PiiRequestMasker();
        const body = { messages: [{ content: [{ type: 'tool_use', id: 'x', name: 'Write', input: { password: 'p"a\\ss\nword', nested: { apiKey: key } } }] }] };
        const result = masker.mask(body); result.commitExposure();
        expect(result.body.messages[0].content[0].input).toEqual({ password: '⟦SECRET_1⟧', nested: { apiKey: '⟦SECRET_2⟧' } });
        const restored = PiiRequestMasker.restore(JSON.parse(JSON.stringify(masker.snapshot())));
        expect(restored.mask(body).body).toEqual(result.body);
        const wire = JSON.stringify(result.body.messages[0].content[0].input);
        for (let cut = 0; cut <= wire.length; cut++) {
            const stream = new PiiStreamRestorer(restored.table, true);
            expect(JSON.parse(stream.push(wire.slice(0, cut)) + stream.push(wire.slice(cut)) + stream.finish())).toEqual(body.messages[0].content[0].input);
        }
        const table = new PiiTable(); table.mask(pem);
        expect(PiiTable.restore(table.snapshot()).restore('⟦SECRET_1⟧')).toBe(pem);
    });
    it('keeps exact Unicode and escaped values distinct and invalidates past exposure', () => {
        const masker = new PiiRequestMasker();
        const earlier = { messages: [{ content: 'syntheticOpaqueValue' }] };
        masker.mask(earlier).commitExposure();
        expect(masker.mask({ messages: [{ content: 'password=syntheticOpaqueValue' }] }).previouslyExposed).toBe(true);
        const table = new PiiTable();
        expect(table.mask('password="Ａbc" password="Abc"')).toBe('password="⟦SECRET_1⟧" password="⟦SECRET_2⟧"');
        expect(table.restore('⟦SECRET_1⟧')).toBe('Ａbc');
        expect(() => masker.mask({ messages: [{ content: [{ type: 'tool_use', input: { password: 123456 } }] }] })).toThrow('pii-secret-nontext');
    });
    it('reads legacy snapshots but rejects coerced version identifiers', () => {
        const old = new PiiRequestMasker().snapshot();
        old.version = 1;
        expect(PiiRequestMasker.restore(old).table.size).toBe(0);
        expect(() => PiiRequestMasker.restore({ ...old, version: '2' })).toThrow('pii-invalid-snapshot');
    });
    it('rejects incomplete/oversize secret blocks rather than forwarding their remainder', () => {
        for (const text of ['-----BEGIN PRIVATE KEY-----\nAAAA', 'password="unterminated', 'password=' + 'A'.repeat(65537)]) {
            expect(() => new PiiTable().mask(text)).toThrow(/pii-secret-/);
        }
    });
});
