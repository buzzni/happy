import { PiiTable } from './table';
import { normalizeTextBlock } from './textBlock';
import type { PiiContext } from './detect';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
type Transform = (text: string, context?: string) => string;

function input(value: unknown, transform: Transform, context = JSON.stringify(value)): unknown {
    if (typeof value === 'string') return transform(value, context);
    if (Array.isArray(value)) return value.map(child => input(child, transform, context));
    if (!record(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [transform(key, context), input(child, transform, context)]));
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

// Schema identifiers and constraints are controls; only prose is transformed.
function schemaProse(value: unknown, transform: Transform): unknown {
    if (Array.isArray(value)) return value.map(child => schemaProse(child, transform));
    if (!record(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
        (key === 'description' || key === 'title') && typeof child === 'string'
            ? transform(child) : schemaProse(child, transform)]));
}

function transformRequest<T>(body: T, transform: Transform): T {
    if (!record(body)) throw new Error('pii-invalid-request');
    const result: RecordValue = { ...body };
    if (Array.isArray(body.tools)) result.tools = body.tools.map(tool => {
        if (!record(tool)) return tool;
        return { ...tool, ...(typeof tool.description === 'string' ? { description: transform(tool.description) } : {}),
            ...('input_schema' in tool ? { input_schema: schemaProse(tool.input_schema, transform) } : {}) };
    });
    if ('system' in body) result.system = content(body.system, transform);
    if (Array.isArray(body.messages)) result.messages = body.messages.map(message => {
        if (!record(message)) return message;
        return { ...message, content: content(message.content, transform) };
    });
    return result as T;
}

/** Session-local request state. The gateway must retain this owner for the conversation. */
export class PiiRequestMasker {
    private readonly history = new Map<string, { original: string; result: string; context?: PiiContext }>();
    private exposureRevision = -1;
    constructor(readonly table = new PiiTable()) {}

    mask<T>(body: T): { body: T; newValues: number; previouslyExposed: boolean; commitExposure: () => void } {
        const before = this.table.size;
        const revision = this.table.revision;
        const current = new Map<string, { original: string; result: string; context?: PiiContext }>();
        const contexts = new Map<string, PiiContext>();
        const render = (text: string, context?: string) => {
            let blockContext = context === undefined ? undefined : contexts.get(context);
            if (context !== undefined && !blockContext) {
                blockContext = normalizeTextBlock(context).context;
                contexts.set(context, blockContext);
            }
            const result = this.table.mask(text, undefined, blockContext);
            current.set(JSON.stringify([text, blockContext]), { original: text, result, context: blockContext });
            return result;
        };
        // Discover across all blocks first, then revisit earlier blocks only if
        // that discovery changed the table (including a new spelling).
        let masked = transformRequest(body, render);
        let previouslyExposed = false;
        if (this.table.revision !== this.exposureRevision) {
            for (const [key, previous] of this.history) {
                const next = this.table.mask(previous.original, undefined, previous.context);
                if (next !== previous.result) { previouslyExposed = true; current.set(key, { ...previous, result: next }); }
            }
        }
        if (this.table.revision !== revision) masked = transformRequest(body, render);
        const committedRevision = this.table.revision;
        let committed = false;
        const commitExposure = () => {
            if (committed) return;
            committed = true;
            this.exposureRevision = committedRevision;
            for (const [original, result] of current) this.history.set(original, result);
        };
        return { body: masked, newValues: this.table.size - before, previouslyExposed, commitExposure };
    }
}
