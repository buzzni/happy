import { PiiRequestMasker } from '../pii/request';
import { PiiStreamRestorer } from '../pii/restore';
import { PiiTable } from '../pii/table';

type Value = Record<string, any>;
function object(value: unknown): asserts value is Value {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('pii-responses-invalid');
}
function keys(value: Value, allowed: string[]) {
    if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error('pii-responses-unsupported');
}
/** Adapt only supported Responses content to the existing persistent masker. Unknown content fails closed. */
export function maskResponsesRequest(input: unknown, masker: PiiRequestMasker) {
    object(input);
    const body: Value = structuredClone(input);
    keys(body, ['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'store',
        'client_metadata', 'stream', 'stream_options', 'include', 'prompt_cache_key', 'text', 'service_tier', 'max_output_tokens', 'temperature', 'top_p']);
    if (typeof body.model !== 'string' || !body.model || (body.stream !== undefined && typeof body.stream !== 'boolean')) throw new Error('pii-responses-invalid');
    const blocks: Value[] = [];
    const setters: Array<(block: Value) => void> = [];
    const text = (holder: Value, key: string) => {
        if (typeof holder[key] !== 'string') throw new Error('pii-responses-invalid');
        blocks.push({ type: 'text', text: holder[key] }); setters.push(block => { holder[key] = block.text; });
    };
    const json = (holder: Value, key: string) => {
        if (typeof holder[key] !== 'string') throw new Error('pii-responses-invalid');
        const parsed = JSON.parse(holder[key]); object(parsed);
        blocks.push({ type: 'tool_use', id: `argument-${blocks.length}`, name: holder.name ?? 'tool', input: parsed });
        setters.push(block => { holder[key] = JSON.stringify(block.input); });
    };
    const prose = (value: unknown): void => {
        if (Array.isArray(value)) { value.forEach(prose); return; }
        if (!value || typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value)) {
            if ((key === 'description' || key === 'title') && typeof child === 'string') text(value, key);
            else prose(child);
        }
    };
    const content = (value: unknown) => {
        if (!Array.isArray(value)) throw new Error('pii-responses-invalid');
        for (const block of value) {
            object(block); keys(block, ['type', 'text', 'annotations']);
            // Codex replays output_text history with empty annotations. Nonempty
            // citations can contain additional sensitive text/URLs; fail closed.
            if (block.annotations !== undefined && (block.type !== 'output_text'
                || !Array.isArray(block.annotations) || block.annotations.length !== 0)) throw new Error('pii-responses-unsupported');
            if (!['input_text', 'output_text'].includes(block.type)) throw new Error('pii-responses-unsupported');
            text(block, 'text');
        }
    };
    function tools(items: unknown, depth = 0): void {
        if (!Array.isArray(items) || depth > 16) throw new Error('pii-responses-invalid');
        for (const tool of items) {
            object(tool);
            if (tool.type === 'function') keys(tool, ['type', 'name', 'description', 'parameters', 'strict']);
            else if (tool.type === 'custom') keys(tool, ['type', 'name', 'description', 'format']);
            else if (tool.type === 'namespace') { keys(tool, ['type', 'name', 'description', 'tools']); tools(tool.tools, depth + 1); }
            else if (tool.type === 'web_search') {
                keys(tool, ['type', 'external_web_access']);
                if (tool.external_web_access !== undefined && typeof tool.external_web_access !== 'boolean') throw new Error('pii-responses-invalid');
            } else throw new Error('pii-responses-unsupported');
            if (tool.description !== undefined) text(tool, 'description');
            prose(tool.parameters);
        }
    }
    if (body.client_metadata !== undefined) {
        object(body.client_metadata);
        for (const key of Object.keys(body.client_metadata)) text(body.client_metadata, key);
    }
    if (body.instructions !== undefined) text(body, 'instructions');
    if (typeof body.input === 'string') text(body, 'input');
    else {
        if (!Array.isArray(body.input)) throw new Error('pii-responses-invalid');
        for (const item of body.input) {
            object(item);
            if (item.type === 'message' || item.type === undefined) {
                keys(item, ['type', 'id', 'role', 'content', 'status', 'phase']);
                if (!['system', 'developer', 'user', 'assistant'].includes(item.role)) throw new Error('pii-responses-invalid');
                if (typeof item.content === 'string') text(item, 'content'); else content(item.content);
            } else if (item.type === 'additional_tools') {
                keys(item, ['type', 'id', 'role', 'tools']);
                if (item.role !== 'developer' || (item.id !== undefined && typeof item.id !== 'string')) throw new Error('pii-responses-invalid');
                // Keep insertion order; definitions become available at this exact history position.
                tools(item.tools);
            } else if (item.type === 'function_call') {
                keys(item, ['type', 'id', 'name', 'namespace', 'call_id', 'arguments', 'status']); json(item, 'arguments');
            } else if (item.type === 'custom_tool_call') {
                keys(item, ['type', 'id', 'name', 'namespace', 'call_id', 'input', 'status']); text(item, 'input');
            } else if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
                keys(item, ['type', 'id', 'call_id', 'output', 'status']);
                if (typeof item.output === 'string') text(item, 'output'); else content(item.output);
            } else if (item.type === 'reasoning') {
                keys(item, ['type', 'id', 'summary', 'content', 'encrypted_content', 'status']);
                // Only the encrypted reasoning is opaque. Its plaintext summaries still need masking.
                for (const field of ['summary', 'content']) {
                    if (item[field] === undefined) continue;
                    if (!Array.isArray(item[field])) throw new Error('pii-responses-invalid');
                    for (const block of item[field]) {
                        object(block); keys(block, ['type', 'text']);
                        if (block.type !== (field === 'summary' ? 'summary_text' : 'reasoning_text')) throw new Error('pii-responses-unsupported');
                        text(block, 'text');
                    }
                }
                if (item.encrypted_content !== undefined && item.encrypted_content !== null && typeof item.encrypted_content !== 'string') throw new Error('pii-responses-invalid');
            } else throw new Error('pii-responses-unsupported');
        }
    }
    if (body.tools !== undefined) tools(body.tools);
    if (body.text !== undefined) prose(body.text);
    const masked = masker.mask({ messages: [{ role: 'user', content: blocks }] });
    masked.body.messages[0].content.forEach((block, index) => setters[index](block));
    return { ...masked, body, blockedMedia: 0 };
}

export function restoreResponses(value: unknown, table: PiiTable): unknown {
    if (Array.isArray(value)) return value.map(item => restoreResponses(item, table));
    if (!value || typeof value !== 'object') return value;
    const item = value as Value;
    if (item.type === 'reasoning') return item;
    const result = { ...item };
    for (const key of ['output', 'content', 'item', 'response']) if (key in result) result[key] = restoreResponses(result[key], table);
    if (item.type === 'output_text' && typeof item.text === 'string') result.text = table.restore(item.text);
    if (item.type === 'custom_tool_call' && typeof item.input === 'string') result.input = table.restore(item.input);
    if (item.type === 'function_call' && typeof item.arguments === 'string') {
        const restorer = new PiiStreamRestorer(table, true);
        result.arguments = restorer.push(item.arguments) + restorer.finish();
    }
    return result;
}
const frame = (event: Value) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
export class ResponsesSseTransformer {
    private pending = '';
    private streams = new Map<string, { restorer: PiiStreamRestorer; event: Value }>();
    constructor(private table: PiiTable) {}
    private event(raw: string): string {
        const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') return raw + '\n\n';
        let event = JSON.parse(data); object(event);
        if (typeof event.type !== 'string') throw new Error('pii-invalid-sse');
        const prefix = ['response.output_text', 'response.function_call_arguments', 'response.custom_tool_call_input'].find(type => event.type === `${type}.delta` || event.type === `${type}.done`);
        let output = '';
        if (prefix) {
            if (typeof event.item_id !== 'string') throw new Error('pii-invalid-sse');
            const key = JSON.stringify([prefix, event.item_id, event.content_index ?? 0]);
            const json = prefix === 'response.function_call_arguments';
            if (event.type.endsWith('.delta')) {
                if (typeof event.delta !== 'string') throw new Error('pii-invalid-sse');
                const stream = this.streams.get(key) ?? { restorer: new PiiStreamRestorer(this.table, json), event: { ...event } };
                this.streams.set(key, stream); event.delta = stream.restorer.push(event.delta);
            } else {
                const stream = this.streams.get(key);
                if (stream) { const tail = stream.restorer.finish(); if (tail) output += frame({ ...stream.event, delta: tail }); this.streams.delete(key); }
                const field = json ? 'arguments' : prefix === 'response.output_text' ? 'text' : 'input';
                if (typeof event[field] !== 'string') throw new Error('pii-invalid-sse');
                const restorer = new PiiStreamRestorer(this.table, json); event[field] = restorer.push(event[field]) + restorer.finish();
            }
        } else event = restoreResponses(event, this.table);
        return output + frame(event);
    }
    push(chunk: string) {
        this.pending += chunk;
        let output = '', separator: RegExpExecArray | null;
        while ((separator = /\r?\n\r?\n/.exec(this.pending))) {
            if (separator.index > 1024 * 1024) throw new Error('pii-sse-capacity');
            output += this.event(this.pending.slice(0, separator.index));
            this.pending = this.pending.slice(separator.index + separator[0].length);
        }
        if (this.pending.length > 1024 * 1024) throw new Error('pii-sse-capacity');
        return output;
    }
    finish() {
        const output = this.pending.trim() ? this.event(this.pending) : ''; this.pending = '';
        if (this.streams.size) throw new Error('pii-incomplete-sse');
        return output;
    }
}
