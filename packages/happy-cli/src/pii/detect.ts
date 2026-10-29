import { detectSecrets } from './secrets';
import { normalizeTextBlock, type NormalizedTextBlock, type TextSpan } from './textBlock';

export type PiiContext = NormalizedTextBlock['context'];
export type PiiKind = 'EMAIL' | 'CARD' | 'RRN' | 'LICENSE' | 'PHONE' | 'PASSPORT' | 'ACCOUNT' | 'SECRET';
export interface PiiMatch extends TextSpan { kind: PiiKind }

function luhn(value: string): boolean {
    let sum = 0;
    for (let i = value.length - 1, n = 0; i >= 0; i--, n++) {
        let digit = Number(value[i]);
        if (n % 2) { digit *= 2; if (digit > 9) digit -= 9; }
        sum += digit;
    }
    return sum % 10 === 0;
}

function ean13(value: string): boolean {
    return value.length === 13 && [...value].reduce((sum, digit, i) => sum + Number(digit) * (i % 2 ? 3 : 1), 0) % 10 === 0;
}

function residentDate(value: string, today: string): boolean {
    const digits = value.replace(/\D/g, '');
    const gender = Number(digits[6]);
    const year = (gender === 1 || gender === 2 || gender === 5 || gender === 6 ? 1900 : 2000) + Number(digits.slice(0, 2));
    const month = Number(digits.slice(2, 4));
    const day = Number(digits.slice(4, 6));
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
        && date.toISOString().slice(0, 10) <= today;
}

/** Ordered rules operate on NFKC text, but every returned span addresses the original. */
export function detectPii(original: string, today = new Date().toISOString().slice(0, 10), contextText?: string | PiiContext): PiiMatch[] {
    const secrets = detectSecrets(original);
    let safe = '', offset = 0;
    for (const span of secrets) { safe += original.slice(offset, span.start) + ' '.repeat(span.end - span.start); offset = span.end; }
    const block = normalizeTextBlock(safe + original.slice(offset));
    const text = block.text;
    const context = contextText === undefined ? block.context : typeof contextText === 'string' ? normalizeTextBlock(contextText).context : contextText;
    const occupied = new Uint8Array(text.length);
    const hits: PiiMatch[] = secrets.map(span => ({ ...span, kind: 'SECRET' }));
    function scan(kind: PiiKind, pattern: RegExp, accept: (value: string, index: number) => boolean = () => true) {
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(text))) {
            const start = match.index;
            const boundary = kind === 'EMAIL' ? /[A-Za-z0-9._%+\-]/ : /[0-9]/;
            pattern.lastIndex = start + 1;
            if (boundary.test(text[start - 1] ?? '')) continue;
            if ((kind === 'CARD' || kind === 'ACCOUNT') && text[start - 1] === '-' && /\d/.test(text[start - 2] ?? '')) continue;
            // A maximal card candidate can consume the next space-separated field.
            // Try complete numeric boundaries, then resume after the accepted span.
            const variableDigits = kind === 'CARD' || kind === 'ACCOUNT';
            const lengths = variableDigits
                ? Array.from({ length: match[0].length }, (_, i) => match![0].length - i)
                : [match[0].length];
            for (const length of lengths) {
                const value = match[0].slice(0, length);
                if (variableDigits && (!/\d$/.test(value) || value.replace(/\D/g, '').length < (kind === 'CARD' ? 14 : 10))) continue;
                const end = start + length;
                if ((kind === 'CARD' || kind === 'ACCOUNT') && text[end] === '-' && /\d/.test(text[end + 1] ?? '')) continue;
                const sentenceDot = kind === 'EMAIL' && text[end] === '.' && !/[A-Za-z0-9-]/.test(text[end + 1] ?? '');
                if ((!sentenceDot && boundary.test(text[end] ?? '')) || occupied.subarray(start, end).some(Boolean) || !accept(value, start)) continue;
                hits.push({ kind, ...block.originalSpan(start, end) });
                occupied.fill(1, start, end);
                pattern.lastIndex = end;
                break;
            }
        }
    }
    if (text.includes('@')) scan('EMAIL', /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+/g);
    scan('CARD', /\d(?:[ -]?\d){13,18}/g, value => {
        const digits = value.replace(/\D/g, '');
        if (digits.length === 14) return /^(?:30[0-5]|3[689])/.test(digits) && luhn(digits);
        return /^(?:3[47]|35(?:2[89]|[3-8])|4|5[1-5]|2[2-7]|6011|62|64[4-9]|65|9)/.test(digits) && luhn(digits);
    });
    scan('RRN', /\d{6}[ -]?[1-8]\d{6}/g, (value, index) => {
        if (!residentDate(value, today)) return false;
        const prefix = text.slice(Math.max(0, index - 20), index);
        const key = /([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?:[:=]\s*)?["']?\s+$/.exec(prefix)?.[1]
            ?? /([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:=]\s*["']?$/.exec(prefix)?.[1];
        if (/^\d{13}$/.test(value) && key && (/^(?:time|ts|timestamp|epoch|millis)$/i.test(key) || /(?:At|_ms)$/.test(key))) return false;
        return !(/^\d{13}$/.test(value) && context.barcode && ean13(value));
    });
    scan('LICENSE', /\d{2}-\d{2}-\d{6}-\d{2}|(?:1[1-9]|2[0-8])\d{10}/g);
    const domestic = '(?:\\(02\\)[ .-]?|02\\)[ .-]?|(?:01[016789]|070|050[0-9]|02|0(?:3[1-3]|4[1-4]|5[1-5]|6[1-4]))[ .-]?)\\d{3,4}[ .-]?\\d{4}';
    const international = '(?:82[ .-]|\\+82[ .-]?|\\(\\+82\\)[ -]?|0082[ -]?)(?:\\(0\\)[ -]?)?(?:1[016789]|70|50[0-9]|2|(?:3[1-3]|4[1-4]|5[1-5]|6[1-4]))[ -]?\\d{3,4}[ -]?\\d{4}';
    scan('PHONE', new RegExp(`${international}|${domestic}`, 'g'));
    if (context.passport) scan('PASSPORT', /[A-Za-z](?:\d{8}|\d{3}[A-Za-z]\d{4})/g,
        (_value, index) => !/[A-Za-z]/.test(text[index - 1] ?? '') && !/[A-Za-z]/.test(text[index + 9] ?? ''));
    if (context.account) scan('ACCOUNT', /\d(?:[ -]?\d){9,13}/g);
    return hits.sort((a, b) => a.start - b.start);
}
