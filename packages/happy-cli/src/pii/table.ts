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

    mask(text: string, today?: string, contextText?: string | PiiContext): string {
        const known = this.known(text);
        const occupied = new Uint8Array(text.length);
        for (const hit of known) occupied.fill(1, hit.start, hit.end);
        const detected = detectPii(text, today, contextText).filter(hit => !occupied.subarray(hit.start, hit.end).some(Boolean));
        const hits: Array<PiiMatch & { alias?: string }> = [...known, ...detected].sort((a, b) => a.start - b.start);
        let output = '';
        let offset = 0;
        for (const hit of hits) {
            output += escape(text.slice(offset, hit.start));
            output += hit.alias ?? this.assign(hit.kind, text.slice(hit.start, hit.end));
            offset = hit.end;
        }
        return output + escape(text.slice(offset));
    }

    resolve(alias: string): string | undefined { return this.originals.get(alias); }

    restore(text: string): string {
        return text.replace(/⟦[^⟦⟧]{1,28}⟧/g, alias => this.resolve(alias) ?? alias);
    }
}
