import { MAX_ALIAS_BUFFER, PiiTable } from './table';

/** Instantiate per text/tool-input content block, never for signed thinking. */
export class PiiStreamRestorer {
    private tail = '';
    private candidate = '';
    private decoded = '';
    private closed = false;
    constructor(private readonly table: PiiTable, private readonly json = false) {}
    get bufferedLength(): number { return this.tail.length + this.candidate.length; }

    push(chunk: string): string {
        if (this.closed) throw new Error('pii-stream-closed');
        const source = this.tail + chunk;
        this.tail = '';
        let output = '';
        for (let i = 0; i < source.length;) {
            let width = 1, decoded = source[i];
            if (this.json && source[i] === '\\') {
                if (i + 1 === source.length) { this.tail = source.slice(i); break; }
                width = source[i + 1] === 'u' ? 6 : 2;
                if (source.length - i < width) { this.tail = source.slice(i); break; }
                const raw = source.slice(i, i + width);
                try { decoded = JSON.parse('"' + raw + '"'); }
                catch { width = 1; decoded = source[i]; }
            }
            const raw = source.slice(i, i + width);
            i += width;
            if (decoded === '⟦') {
                output += this.candidate;
                this.candidate = raw;
                this.decoded = decoded;
            } else if (this.candidate) {
                this.candidate += raw;
                this.decoded += decoded;
                if (this.candidate.length > MAX_ALIAS_BUFFER) {
                    output += this.candidate;
                    this.candidate = this.decoded = '';
                } else if (decoded === '⟧') {
                    const original = this.table.resolve(this.decoded);
                    output += original === undefined ? this.candidate : this.json ? JSON.stringify(original).slice(1, -1) : original;
                    this.candidate = this.decoded = '';
                }
            } else output += raw;
        }
        if (this.bufferedLength > MAX_ALIAS_BUFFER) {
            output += this.candidate;
            this.candidate = this.decoded = '';
        }
        return output;
    }

    finish(): string {
        const output = this.candidate + this.tail;
        this.candidate = this.decoded = this.tail = '';
        this.closed = true;
        return output;
    }
}

function restoreInput(value: unknown, table: PiiTable): unknown {
    if (typeof value === 'string') return table.restore(value);
    if (Array.isArray(value)) return value.map(child => restoreInput(child, table));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [table.restore(key), restoreInput(child, table)]));
}

export function restoreResponse<T extends { content: unknown[] }>(body: T, table: PiiTable): T {
    return { ...body, content: body.content.map(value => {
        if (value === null || typeof value !== 'object') return value;
        const block = value as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') return { ...block, text: table.restore(block.text) };
        if (block.type === 'tool_use') return { ...block, input: restoreInput(block.input, table) };
        return block;
    }) };
}
