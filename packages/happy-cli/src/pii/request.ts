import { PiiTable } from './table';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
type Transform = (text: string, context?: string) => string;

function input(value: unknown, transform: Transform): unknown {
    if (typeof value === 'string') return transform(value);
    if (Array.isArray(value)) return value.map(child => input(child, transform));
    if (!record(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [transform(key), input(child, transform)]));
}

function resultContext(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(record).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

function content(value: unknown, transform: Transform, context?: string): unknown {
    if (typeof value === 'string') return transform(value, context);
    if (!Array.isArray(value)) return value;
    return value.map(block => {
        if (!record(block)) return block;
        if (block.type === 'text' && typeof block.text === 'string') return { ...block, text: transform(block.text, context) };
        if (block.type === 'tool_use') return { ...block, input: input(block.input, transform) };
        if (block.type === 'tool_result') return { ...block, content: content(block.content, transform, resultContext(block.content)) };
        // Signed thinking and opaque blocks must retain their original bytes/values.
        return block;
    });
}

function transformRequest<T>(body: T, transform: Transform): T {
    if (!record(body)) throw new Error('pii-invalid-request');
    const result: RecordValue = { ...body };
    if ('system' in body) result.system = content(body.system, transform);
    if (Array.isArray(body.messages)) result.messages = body.messages.map(message => {
        if (!record(message)) return message;
        return { ...message, content: content(message.content, transform) };
    });
    return result as T;
}

/** Session-local request state. The gateway must retain this owner for the conversation. */
export class PiiRequestMasker {
    private readonly history = new Map<string, string>();
    constructor(readonly table = new PiiTable()) {}

    mask<T>(body: T): { body: T; newValues: number; previouslyExposed: boolean; commitExposure: () => void } {
        const before = this.table.size;
        const revision = this.table.revision;
        const current = new Map<string, string>();
        const render = (text: string, context?: string) => {
            const result = this.table.mask(text, undefined, context);
            current.set(text, result);
            return result;
        };
        // Discover across all blocks first, then revisit earlier blocks only if
        // that discovery changed the table (including a new spelling).
        let masked = transformRequest(body, render);
        let previouslyExposed = false;
        if (this.table.revision !== revision) {
            for (const [original, previous] of this.history) {
                const next = this.table.mask(original);
                if (next !== previous) { previouslyExposed = true; current.set(original, next); }
            }
            masked = transformRequest(body, render);
        }
        let committed = false;
        const commitExposure = () => {
            if (committed) return;
            committed = true;
            for (const [original, result] of current) this.history.set(original, result);
        };
        return { body: masked, newValues: this.table.size - before, previouslyExposed, commitExposure };
    }
}
