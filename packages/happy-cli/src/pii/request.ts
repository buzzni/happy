import { isSecretField } from './secrets';
import { PiiReadContexts, type ReadProofResolver } from './readContext';
import { PiiTable } from './table';
import { normalizeTextBlock } from './textBlock';
import type { PiiContext } from './detect';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const historyKey = (text: string, context?: PiiContext, secret = false) => JSON.stringify([text, context?.passport, context?.account, context?.barcode, secret]);
type Transform = (text: string, context?: string, secret?: boolean) => string;

function input(value: unknown, transform: Transform, context = JSON.stringify(value), secret = false): unknown {
    if (typeof value === 'string') return transform(value, context, secret);
    if (secret && value !== null && value !== undefined) throw new Error('pii-secret-nontext');
    if (Array.isArray(value)) return value.map(child => input(child, transform, context));
    if (!record(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [transform(key, context), input(child, transform, context, isSecretField(key))]));
}

function resultContext(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.filter(record).filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
}

function content(value: unknown, transform: Transform, context?: string, reads = new Map<string, string>()): unknown {
    if (typeof value === 'string') return transform(value, context);
    if (!Array.isArray(value)) return value;
    return value.map(block => {
        if (!record(block)) return block;
        if (block.type === 'text' && typeof block.text === 'string') return { ...block, text: transform(block.text, context) };
        if (block.type === 'tool_use') return { ...block, input: input(block.input, transform) };
        if (block.type === 'tool_result') return { ...block, content: content(block.content, transform, typeof block.tool_use_id === 'string' ? reads.get(block.tool_use_id) ?? resultContext(block.content) : resultContext(block.content), reads) };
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

function transformRequest<T>(body: T, transform: Transform, reads = new Map<string, string>()): T {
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
        return { ...message, content: content(message.content, transform, undefined, reads) };
    });
    return result as T;
}

/** Session-local request state. The gateway must retain this owner for the conversation. */
export class PiiRequestMasker {
    private readonly history = new Map<string, { original: string; result: string; context?: PiiContext; secret?: boolean }>();
    private exposureRevision = -1;
    private readContexts = new PiiReadContexts();
    constructor(readonly table = new PiiTable(), private readonly readProof?: ReadProofResolver) {}

    /** Ephemeral owners call only after revoking gateway admission. Durable sessions retain their state. */
    clear(): void {
        this.table.clear(); this.history.clear(); this.readContexts = new PiiReadContexts(); this.exposureRevision = -1;
    }

    snapshot() {
        return { version: 2, table: this.table.snapshot(), history: [...this.history.values()].map(value => ({ ...value, context: value.context && { ...value.context } })),
            exposureRevision: this.exposureRevision, readContexts: this.readContexts.snapshot() };
    }

    static restore(value: unknown, readProof?: ReadProofResolver): PiiRequestMasker {
        if (!record(value) || (value.version !== 1 && value.version !== 2) || !Array.isArray(value.history) || value.history.length > 100_000) throw new Error('pii-invalid-snapshot');
        const masker = new PiiRequestMasker(PiiTable.restore(value.table), readProof);
        if (!Number.isInteger(value.exposureRevision) || Number(value.exposureRevision) < -1 || Number(value.exposureRevision) > masker.table.revision) throw new Error('pii-invalid-snapshot');
        masker.exposureRevision = Number(value.exposureRevision);
        masker.readContexts = PiiReadContexts.restore(value.readContexts);
        for (const row of value.history) {
            if (!record(row) || typeof row.original !== 'string' || typeof row.result !== 'string') throw new Error('pii-invalid-snapshot');
            let context: PiiContext | undefined;
            if (row.context !== undefined) {
                if (!record(row.context) || ['account', 'passport', 'barcode'].some(key => typeof (row.context as RecordValue)[key] !== 'boolean')) throw new Error('pii-invalid-snapshot');
                context = { account: row.context.account as boolean, passport: row.context.passport as boolean, barcode: row.context.barcode as boolean };
            }
            if (row.secret !== undefined && typeof row.secret !== 'boolean') throw new Error('pii-invalid-snapshot');
            const secret = row.secret === true;
            const key = historyKey(row.original, context, secret);
            if (masker.history.has(key)) throw new Error('pii-invalid-snapshot');
            masker.history.set(key, { original: row.original, result: row.result, context, secret });
        }
        return masker;
    }

    mask<T>(body: T): { body: T; newValues: number; previouslyExposed: boolean; commitExposure: () => void } {
        const reads = this.readContexts.collect(body, this.readProof);
        const before = this.table.size;
        const revision = this.table.revision;
        const current = new Map<string, { original: string; result: string; context?: PiiContext; secret?: boolean }>();
        const contexts = new Map<string, PiiContext>();
        const render = (text: string, context?: string, secret = false) => {
            let blockContext = context === undefined ? undefined : contexts.get(context);
            if (context !== undefined && !blockContext) {
                blockContext = normalizeTextBlock(context).context;
                contexts.set(context, blockContext);
            }
            const result = this.table.mask(text, undefined, blockContext, secret);
            current.set(historyKey(text, blockContext, secret), { original: text, result, context: blockContext, secret });
            return result;
        };
        // Discover across all blocks first, then revisit earlier blocks only if
        // that discovery changed the table (including a new spelling).
        let masked = transformRequest(body, render, reads);
        let previouslyExposed = false;
        if (this.table.revision !== this.exposureRevision) {
            for (const [key, previous] of this.history) {
                const next = this.table.mask(previous.original, undefined, previous.context, previous.secret);
                if (next !== previous.result) { previouslyExposed = true; current.set(key, { ...previous, result: next }); }
            }
        }
        if (this.table.revision !== revision) masked = transformRequest(body, render, reads);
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
