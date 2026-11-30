import { normalizeTextBlock } from './textBlock';

/** Evidence must come from the local Read execution, never from the model request. */
export interface ReadFileProof { path: string; identity: string; version: string }
export type ReadProofResolver = (toolUseId: string, path: string, result: string) => ReadFileProof | undefined;
export interface FileContext extends ReadFileProof { account: boolean; passport: boolean }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export class PiiReadContexts {
    private readonly files = new Map<string, FileContext>();
    collect(body: unknown, verify?: ReadProofResolver): Map<string, string> {
        const result = new Map<string, string>();
        if (!verify || !record(body) || !Array.isArray(body.messages)) return result;
        const reads = new Map<string, { path: string; protectedRead: boolean }>();
        const seen = new Set<string>();
        for (const message of body.messages) {
            if (!record(message) || !Array.isArray(message.content)) continue;
            for (const block of message.content) {
                if (!record(block)) continue;
                if (block.type === 'tool_use' && typeof block.id === 'string') {
                    if (seen.has(block.id)) { reads.delete(block.id); continue; }
                    seen.add(block.id);
                    if ((block.name === 'Read' || block.name === 'mcp__saycode-protected__Read') && record(block.input) && typeof block.input.file_path === 'string') reads.set(block.id, { path: block.input.file_path, protectedRead: block.name === 'mcp__saycode-protected__Read' });
                }
                if (block.type !== 'tool_result' || block.is_error === true || typeof block.tool_use_id !== 'string') continue;
                const read = reads.get(block.tool_use_id);
                reads.delete(block.tool_use_id);
                if (!read) continue;
                const { path } = read;
                let text = typeof block.content === 'string' ? block.content : Array.isArray(block.content)
                    ? block.content.filter(record).filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
                // The pinned SDK appends a newline and separate reminder blocks to MCP text.
                // Verify only the actual first text result; never let reminders establish file context.
                if (read.protectedRead && Array.isArray(block.content)) {
                    const first = block.content[0];
                    text = record(first) && first.type === 'text' && typeof first.text === 'string' ? first.text : '';
                }
                let proof = verify(block.tool_use_id, path, text);
                if (!proof && read.protectedRead && text.endsWith('\n')) {
                    const original = text.slice(0, -1);
                    proof = verify(block.tool_use_id, path, original);
                    if (proof) text = original;
                }
                if (!proof || proof.path !== path || !proof.identity || !proof.version) { this.files.delete(path); continue; }
                const previous = this.files.get(path);
                const same = previous?.identity === proof.identity && previous.version === proof.version;
                let fileText = text;
                if (read.protectedRead) {
                    try {
                        const native = JSON.parse(text);
                        if (native?.type === 'text' && native.file?.filePath === path && typeof native.file.content === 'string') fileText = native.file.content;
                    } catch { /* The bounded text reader returns plain text. */ }
                }
                const own = normalizeTextBlock(fileText).context;
                const next: FileContext = { ...proof, account: own.account || !!(same && previous.account), passport: own.passport || !!(same && previous.passport) };
                this.files.set(path, next);
                result.set(block.tool_use_id, fileText + '\n' + [next.account ? 'account' : '', next.passport ? 'passport' : ''].filter(Boolean).join(' '));
            }
        }
        return result;
    }
    snapshot(): FileContext[] { return [...this.files.values()].map(value => ({ ...value })); }
    static restore(value: unknown): PiiReadContexts {
        if (!Array.isArray(value) || value.length > 100_000) throw new Error('pii-invalid-snapshot');
        const result = new PiiReadContexts();
        for (const entry of value) {
            if (!record(entry) || typeof entry.path !== 'string' || !entry.path || typeof entry.identity !== 'string' || !entry.identity || typeof entry.version !== 'string' || !entry.version || typeof entry.account !== 'boolean' || typeof entry.passport !== 'boolean' || result.files.has(entry.path)) throw new Error('pii-invalid-snapshot');
            result.files.set(entry.path, { path: entry.path, identity: entry.identity, version: entry.version, account: entry.account, passport: entry.passport });
        }
        return result;
    }
}
