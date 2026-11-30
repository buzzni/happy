import type { TextSpan } from './textBlock';

export const MAX_SECRET_LENGTH = 65_536;
const field = /^(?:(?:[a-z][a-z0-9]*[_-])*)(?:api[_-]?key|access[_-]?(?:key|token)|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd|secret|token|private[_-]?key)$/i;
export const isSecretField = (name: string): boolean => field.test(name);
export const secretBoundary = /[\p{L}\p{N}_./+~=-]/u;

/** Raw offsets and bytes are retained: credentials must never be NFKC-normalized. */
export function detectSecrets(text: string): TextSpan[] {
    const hits: TextSpan[] = [];
    const add = (start: number, end: number) => {
        if (end - start > MAX_SECRET_LENGTH) throw new Error('pii-secret-capacity');
        if (end > start) hits.push({ start, end });
    };
    const pem = /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----/g;
    for (const match of text.matchAll(pem)) {
        const endMarker = `-----END ${match[1]}-----`;
        const end = text.indexOf(endMarker, match.index + match[0].length);
        if (end < 0) throw new Error('pii-secret-malformed');
        add(match.index, end + endMarker.length);
    }
    const fields = /(?<![A-Za-z0-9_-])(?:--)?[A-Za-z][A-Za-z0-9_-]*(?:["']?\s*[:=]\s*|\s+)/g;
    for (const match of text.matchAll(fields)) {
        if (/[A-Za-z0-9_-]/.test(text[match.index - 1] ?? '')) continue;
        const name = /^(?:--)?([A-Za-z][A-Za-z0-9_-]*)/.exec(match[0])![1];
        if (!isSecretField(name)) continue;
        if (!/[:=]/.test(match[0]) && !match[0].startsWith('--')) continue;
        let start = match.index + match[0].length;
        if (hits.some(hit => start >= hit.start && start < hit.end)) continue;
        const quote = text[start];
        let end = start;
        if (quote === '"' || quote === "'") {
            start++; end = start;
            while (end < text.length && text[end] !== quote) {
                if (text[end] === '\\') end++;
                end++;
            }
            if (end >= text.length) throw new Error('pii-secret-malformed');
        } else {
            while (end < text.length && !/[\s,;&}\]"'<>]/.test(text[end])) end++;
        }
        add(start, end);
    }
    const tokens = /(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
    for (const match of text.matchAll(tokens)) {
        if (!secretBoundary.test(text[match.index - 1] ?? '') && !secretBoundary.test(text[match.index + match[0].length] ?? '')) add(match.index, match.index + match[0].length);
    }
    for (const match of text.matchAll(/\bBearer[ \t]+([^\s,"'<>;]+)/gi)) add(match.index + match[0].length - match[1].length, match.index + match[0].length);
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: TextSpan[] = [];
    for (const hit of hits) {
        const last = merged[merged.length - 1];
        if (last && hit.start < last.end) {
            last.end = Math.max(last.end, hit.end);
            if (last.end - last.start > MAX_SECRET_LENGTH) throw new Error('pii-secret-capacity');
        } else merged.push({ ...hit });
    }
    return merged;
}
