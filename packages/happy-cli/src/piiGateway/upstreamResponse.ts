import { PiiStreamRestorer, restoreResponse } from '../pii/restore';
import { PiiTable } from '../pii/table';

const frame = (event: Record<string, unknown>) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** Transforms complete SSE frames; UTF-8 decoding belongs to the HTTP reader. */
export class PiiSseTransformer {
    private pending = '';
    private readonly serverTools = new Set<number>();
    private readonly blocks = new Map<number, { restorer: PiiStreamRestorer; json: boolean }>();
    constructor(private readonly table: PiiTable) {}

    private event(raw: string): string {
        const data = raw.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data || data === '[DONE]') return raw + '\n\n';
        const event = JSON.parse(data);
        if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw new Error('pii-invalid-sse');
        if (event.type === 'content_block_start') {
            const block = event.content_block;
            if (!block || typeof event.index !== 'number') throw new Error('pii-invalid-sse');
            if (this.blocks.has(event.index)) throw new Error('pii-invalid-sse');
            if (block.type === 'server_tool_use') this.serverTools.add(event.index);
            if (block.type === 'text' || block.type === 'tool_use') {
                const json = block.type === 'tool_use';
                const restorer = new PiiStreamRestorer(this.table, json);
                this.blocks.set(event.index, { restorer, json });
                event.content_block = json
                    ? restoreResponse({ content: [block] }, this.table).content[0]
                    : { ...block, text: restorer.push(block.text ?? '') };
            }
        } else if (event.type === 'content_block_delta') {
            const block = this.blocks.get(event.index);
            if (this.serverTools.has(event.index) || (!block?.json && event.delta?.type === 'citations_delta')) return frame(event);
            if (block) {
                const field = block.json ? 'partial_json' : 'text';
                const type = block.json ? 'input_json_delta' : 'text_delta';
                if (event.delta?.type !== type || typeof event.delta[field] !== 'string') throw new Error('pii-invalid-sse');
                event.delta[field] = block.restorer.push(event.delta[field]);
            } else if (event.delta?.type === 'text_delta' || event.delta?.type === 'input_json_delta') throw new Error('pii-invalid-sse');
        } else if (event.type === 'content_block_stop') {
            this.serverTools.delete(event.index);
            const block = this.blocks.get(event.index);
            if (block) {
                this.blocks.delete(event.index);
                const tail = block.restorer.finish();
                if (tail) return frame({ type: 'content_block_delta', index: event.index,
                    delta: block.json ? { type: 'input_json_delta', partial_json: tail } : { type: 'text_delta', text: tail } }) + frame(event);
            }
        }
        return frame(event);
    }

    push(chunk: string): string {
        this.pending += chunk;
        let output = '';
        let separator: RegExpExecArray | null;
        while ((separator = /\r?\n\r?\n/.exec(this.pending))) {
            if (separator.index > 1024 * 1024) throw new Error('pii-sse-capacity');
            output += this.event(this.pending.slice(0, separator.index));
            this.pending = this.pending.slice(separator.index + separator[0].length);
        }
        if (this.pending.length > 1024 * 1024) throw new Error('pii-sse-capacity');
        return output;
    }

    finish(): string {
        const output = this.pending.trim() ? this.event(this.pending) : '';
        this.pending = '';
        if (this.blocks.size || this.serverTools.size) throw new Error('pii-incomplete-sse');
        return output;
    }
}
