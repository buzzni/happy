import { normalizeTextBlock } from './textBlock';
import { detectPii, type PiiKind, type PiiContext, type PiiMatch } from './detect';

const MAX_NUMBER = 999_999_999;
export const MAX_ALIAS_LENGTH = 30;
export const MAX_ALIAS_BUFFER = MAX_ALIAS_LENGTH * 6;
interface Entry { kind: PiiKind; number: number; forms: Map<string, string> }
interface Trie { children: Map<string, Trie>; match?: { kind: PiiKind; alias: string } }
const trie = (): Trie => ({ children: new Map() });
const escape = (text: string) => text.replace(/[⟦⟧]/g, char => char === '⟦' ? '⟦ESC_L⟧' : '⟦ESC_R⟧');

function canonical(kind: PiiKind, original: string): string {
    const value = original.normalize('NFKC');
    if (kind === 'EMAIL') return value.toLowerCase();
    if (kind === 'PASSPORT') return value.toUpperCase();
    if (kind === 'PHONE') {
        const digits = value.replace(/^(?:\(\+82\)|\+82|0082)[ -]?(?:\(0\))?/, '0').replace(/\D/g, '');
        return digits.startsWith('82') ? '0' + digits.slice(2) : digits;
    }
    return value.replace(/\D/g, '');
}

/** One synchronous mutation owner per session; callers must not clone it per request. */
export class PiiTable {
    private readonly entries = new Map<string, Entry>();
    private readonly counters = new Map<PiiKind, number>();
    private readonly originals = new Map<string, string>([['⟦ESC_L⟧', '⟦'], ['⟦ESC_R⟧', '⟧']]);
    private readonly root = trie();

    get size(): number { return this.entries.size; }
    get revision(): number { return this.originals.size - 2; }
    get counts(): Partial<Record<PiiKind, number>> { return Object.fromEntries(this.counters); }

    private assign(kind: PiiKind, value: string): string {
        const key = kind + ':' + canonical(kind, value);
        let entry = this.entries.get(key);
        if (!entry) {
            const number = (this.counters.get(kind) ?? 0) + 1;
            if (number > MAX_NUMBER) throw new Error('pii-table-capacity');
            entry = { kind, number, forms: new Map() };
            this.entries.set(key, entry);
            this.counters.set(kind, number);
        }
        const existing = entry.forms.get(value);
        if (existing) return existing;
        const variant = entry.forms.size + 1;
        if (variant > MAX_NUMBER) throw new Error('pii-table-capacity');
        const alias = `⟦${kind}_${entry.number}${variant === 1 ? '' : '.' + variant}⟧`;
        entry.forms.set(value, alias);
        this.originals.set(alias, value);
        let node = this.root;
        // UTF-16 traversal matches all source offsets, including fullwidth forms.
        for (let i = 0; i < value.length; i++) {
            const char = value[i];
            let child = node.children.get(char);
            if (!child) { child = trie(); node.children.set(char, child); }
            node = child;
        }
        node.match = { kind, alias };
        return alias;
    }

    private known(text: string): Array<PiiMatch & { alias: string }> {
        const hits: Array<PiiMatch & { alias: string }> = [];
        for (let start = 0; start < text.length; start++) {
            let node: Trie | undefined = this.root;
            let best: (PiiMatch & { alias: string }) | undefined;
            for (let end = start; end < text.length; end++) {
                node = node.children.get(text[end]);
                if (!node) break;
                if (!node.match) continue;
                const boundary = node.match.kind === 'EMAIL' ? /[A-Za-z0-9._%+\-]/ : /\p{Nd}/u;
                const before = ([...text.slice(Math.max(0, start - 2), start)].pop() ?? '').normalize('NFKC');
                const next = text.codePointAt(end + 1);
                const after = (next === undefined ? '' : String.fromCodePoint(next)).normalize('NFKC');
                if (!boundary.test(before) && !boundary.test(after)) best = { start, end: end + 1, ...node.match };
            }
            if (best) { hits.push(best); start = best.end - 1; }
        }
        return hits;
    }

    private knownVariants(original: string, occupied: Uint8Array): PiiMatch[] {
        if (!this.counters.has('ACCOUNT') && !this.counters.has('PASSPORT')) return [];
        const block = normalizeTextBlock(original);
        const hits: PiiMatch[] = [];
        const scan = (kind: 'ACCOUNT' | 'PASSPORT', pattern: RegExp) => {
            let match: RegExpExecArray | null;
            while ((match = pattern.exec(block.text))) {
                const start = match.index;
                pattern.lastIndex = start + 1;
                const boundary = kind === 'PASSPORT' ? /[A-Za-z\p{Nd}]/u : /\p{Nd}/u;
                if (boundary.test(block.text[start - 1] ?? '')) continue;
                for (let length = match[0].length; length >= (kind === 'ACCOUNT' ? 10 : 9); length--) {
                    const value = match[0].slice(0, length), end = start + length;
                    if (!/\d$/.test(value) || boundary.test(block.text[end] ?? '')) continue;
                    if (!this.entries.has(kind + ':' + canonical(kind, value))) continue;
                    const span = block.originalSpan(start, end);
                    if (occupied.subarray(span.start, span.end).some(Boolean)) continue;
                    hits.push({ kind, ...span }); occupied.fill(1, span.start, span.end);
                    pattern.lastIndex = end;
                    break;
                }
            }
        };
        scan('PASSPORT', /[A-Za-z](?:\d{8}|\d{3}[A-Za-z]\d{4})/g);
        scan('ACCOUNT', /\d(?:[ -]?\d){9,13}/g);
        return hits;
    }

    mask(text: string, today?: string, contextText?: string | PiiContext): string {
        const known = this.known(text);
        const occupied = new Uint8Array(text.length);
        for (const hit of known) occupied.fill(1, hit.start, hit.end);
        const variants = this.knownVariants(text, occupied);
        const detected = detectPii(text, today, contextText).filter(hit => !occupied.subarray(hit.start, hit.end).some(Boolean));
        const hits: Array<PiiMatch & { alias?: string }> = [...known, ...variants, ...detected].sort((a, b) => a.start - b.start);
        let output = '';
        let offset = 0;
        for (const hit of hits) {
            output += escape(text.slice(offset, hit.start));
            output += hit.alias ?? this.assign(hit.kind, text.slice(hit.start, hit.end));
            offset = hit.end;
        }
        return output + escape(text.slice(offset));
    }

    snapshot(): Array<{ kind: PiiKind; value: string; alias: string }> {
        return [...this.entries.values()].flatMap(entry => [...entry.forms].map(([value, alias]) => ({ kind: entry.kind, value, alias })));
    }

    static restore(value: unknown): PiiTable {
        if (!Array.isArray(value) || value.length > 100_000) throw new Error('pii-invalid-snapshot');
        const table = new PiiTable();
        const aliases = new Set<string>();
        for (const row of value) {
            if (!row || !['EMAIL', 'CARD', 'RRN', 'LICENSE', 'PHONE', 'PASSPORT', 'ACCOUNT'].includes(row.kind)
                || typeof row.value !== 'string' || !row.value || row.value.length > 4096 || typeof row.alias !== 'string'
                || aliases.has(row.alias) || table.assign(row.kind, row.value) !== row.alias) throw new Error('pii-invalid-snapshot');
            aliases.add(row.alias);
        }
        return table;
    }

    resolve(alias: string): string | undefined { return this.originals.get(alias); }

    restore(text: string): string {
        return text.replace(/⟦[^⟦⟧]{1,28}⟧/g, alias => this.resolve(alias) ?? alias);
    }
}
