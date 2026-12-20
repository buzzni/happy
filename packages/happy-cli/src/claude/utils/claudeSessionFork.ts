import { rewindUserText } from '@/prompt/promptProvenance';
import { configuration } from '@/configuration';
import { agentPlanThreadsDir, readAgentPlanThread, recordAgentPlanThreadSync } from '@/launcher/agentPlanThreads';
/**
 * Fork the on-disk Claude session JSONL so a brand-new Happy session can
 * `claude --resume <newUuid>` against a copy of the prior conversation
 * — optionally truncated at a specific user-chosen message.
 *
 * Two surfaces:
 *   - forkSession(...)             → exact copy, no truncation
 *   - forkAndTruncateSession(...)  → copy up to but excluding the line
 *                                    whose `.uuid` matches truncateBeforeUuid
 *
 * Truncation hard-fails if the UUID is not found in the source. Silently
 * returning a non-truncated copy would lie to the caller about the rewind
 * point, which is worse than failing.
 */

import { randomUUID } from "node:crypto";
import { copyFile, rename, readFile, unlink } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { logger } from "@/ui/logger";
import { isOrgEndpointConversation } from "./orgEndpointConversation";

export type ClaudeRewindPoint = {
    uuid: string;
    text: string;
    timestamp: number;
};

export class ForkTruncateUuidNotFoundError extends Error {
    constructor(public readonly cutAfterUuid: string, public readonly sourcePath: string) {
        super(`Truncation UUID ${cutAfterUuid} not found in ${sourcePath}`);
        this.name = 'ForkTruncateUuidNotFoundError';
    }
}

export class ForkSourceMissingError extends Error {
    constructor(public readonly sourcePath: string) {
        super(`Source Claude session JSONL not found: ${sourcePath}`);
        this.name = 'ForkSourceMissingError';
    }
}

/** A copy of an endpoint conversation would be continued in a new session, under another source (aplus specs/org-llm-endpoints r3). */
function assertForkable(projectDir: string, sourceClaudeSessionId: string): void {
    if (isOrgEndpointConversation(projectDir, sourceClaudeSessionId)) {
        throw new Error('ORG_LLM_ENDPOINT_PARENT_BOUND: this conversation ran on an organization LLM endpoint and cannot be forked; '
            + 'resume the same session, or start a new conversation.');
    }
}

function jsonlPath(projectDir: string, sessionId: string): string {
    return join(projectDir, `${sessionId}.jsonl`);
}

// The SDK may keep photos before the typed text and a reference after it.
// Never split a turn at a tool result, metadata or a sidechain record.
export function claudeUserPrompt(record: any): string | undefined {
    if (record?.type !== 'user' || record.isSidechain || record.isMeta) return;
    const content = record.message?.content;
    const isInterrupt = (text: string) => /^\[Request interrupted by user(?: for tool use)?\]$/.test(text);
    if (typeof content === 'string') return isInterrupt(content) ? undefined : content;
    if (!Array.isArray(content)) return;
    const last = content.at(-1);
    const hasReference = last?.type === 'text' && typeof last.text === 'string' && last.text && rewindUserText(last.text) === '';
    const end = content.length - (hasReference ? 2 : 1);
    const prompt = content[end];
    if (prompt?.type !== 'text' || typeof prompt.text !== 'string') return;
    // Older SDK requests insert guidance and lessons before the photos.
    const photo = content.findIndex(part => part?.type === 'image');
    if (end > 0 && (photo < 0 || !content.slice(0, photo).every(part => part?.type === 'text')
        || !content.slice(photo, end).every(part => part?.type === 'image'))) return;
    if (content.length === 1 && isInterrupt(prompt.text)) return;
    return prompt.text;
}

/**
 * Copy the source JSONL to a new file under the same project dir.
 * Returns the new Claude session UUID. The file copy is atomic at the FS
 * level (single copyFile call), so concurrent writes by Claude to the
 * source do not corrupt the destination.
 */
export async function forkSession(projectDir: string, sourceClaudeSessionId: string): Promise<string> {
    assertForkable(projectDir, sourceClaudeSessionId);
    const newId = randomUUID();
    const src = jsonlPath(projectDir, sourceClaudeSessionId);
    const dst = jsonlPath(projectDir, newId);

    try {
        await copyFile(src, dst);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new ForkSourceMissingError(src);
        }
        throw error;
    }

    logger.debug(`[CLAUDE FORK] Forked ${sourceClaudeSessionId} -> ${newId}`);
    const threads = agentPlanThreadsDir(configuration.happyHomeDir);
    const plan = readAgentPlanThread(threads, sourceClaudeSessionId);
    if (plan) recordAgentPlanThreadSync(threads, newId, { sessionId: plan.sessionId, grantId: plan.grantId, agent: 'claude' });
    return newId;
}

/**
 * Stream-copy the source JSONL into a new file, keeping the line whose
 * `.uuid` matches `cutAfterUuid` AND every line that follows it up to —
 * but not including — the next user prompt (a non-sidechain user message
 * whose content is a plain string). Atomic rename at the end so partial
 * writes are never visible.
 *
 * Semantics: the chosen turn stays in the forked session — the user
 * message, the agent's response to it, plus any tool_use / tool_result
 * cycles that belong to that turn — and the next prompt the user typed
 * (and everything after) is dropped. The user opens the fork on a
 * complete turn and continues the conversation from there.
 *
 * Throws `ForkTruncateUuidNotFoundError` if the marker is not found in
 * the source — we refuse to silently produce a full copy when truncation
 * was requested.
 */
export async function forkAndTruncateSession(
    projectDir: string,
    sourceClaudeSessionId: string,
    cutAfterUuid: string,
): Promise<string> {
    assertForkable(projectDir, sourceClaudeSessionId);
    const newId = randomUUID();
    const src = jsonlPath(projectDir, sourceClaudeSessionId);
    const finalDst = jsonlPath(projectDir, newId);
    const tempDst = `${finalDst}.tmp-${process.pid}-${Date.now()}`;

    const readStream = createReadStream(src, { encoding: 'utf-8' });
    const writeStream = createWriteStream(tempDst, { encoding: 'utf-8' });
    const rl = createInterface({ input: readStream, crlfDelay: Infinity });

    let foundMarker = false;
    let iterationError: unknown = null;
    try {
        for await (const line of rl) {
            if (line.length === 0) {
                continue;
            }

            let parsed: any = null;
            try {
                parsed = JSON.parse(line);
            } catch {
                // Malformed line in the source. Carry it through verbatim;
                // claude --resume will skip it the same way it did originally.
                logger.debug(`[CLAUDE FORK] Skipped malformed JSON line during truncation copy`);
            }

            // Once we're past the marker, the next non-sidechain user-typed
            // prompt (string content) is the cut point — that line and
            // everything after it stay out of the fork.
            if (foundMarker && claudeUserPrompt(parsed) !== undefined) {
                break;
            }

            await new Promise<void>((resolve, reject) => {
                writeStream.write(`${line}\n`, (err) => (err ? reject(err) : resolve()));
            });

            if (!foundMarker && parsed && typeof parsed.uuid === 'string' && parsed.uuid === cutAfterUuid) {
                foundMarker = true;
            }
        }
    } catch (e) {
        iterationError = e;
    } finally {
        rl.close();
        readStream.destroy();
        await new Promise<void>((resolve, reject) => writeStream.end((err?: Error | null) => (err ? reject(err) : resolve())));
    }

    if (iterationError) {
        await unlink(tempDst).catch(() => undefined);
        if ((iterationError as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new ForkSourceMissingError(src);
        }
        throw iterationError;
    }

    if (!foundMarker) {
        await unlink(tempDst).catch(() => undefined);
        throw new ForkTruncateUuidNotFoundError(cutAfterUuid, src);
    }

    await rename(tempDst, finalDst);
    logger.debug(`[CLAUDE FORK] Forked ${sourceClaudeSessionId} -> ${newId}, cut after ${cutAfterUuid}`);
    const threads = agentPlanThreadsDir(configuration.happyHomeDir);
    const plan = readAgentPlanThread(threads, sourceClaudeSessionId);
    if (plan) recordAgentPlanThreadSync(threads, newId, { sessionId: plan.sessionId, grantId: plan.grantId, agent: 'claude' });
    return newId;
}

/**
 * List user-text messages from a Claude JSONL — used by the app's
 * DuplicateSheet picker to populate a list of valid rewind points
 * directly from disk. The on-disk file is the source of truth: it
 * contains every message in the conversation including ones that
 * went through the legacy `sentFrom: 'web'` path on the server,
 * which never carry a claudeUuid in their session-protocol envelope.
 */
export async function listClaudeRewindPoints(
    projectDir: string,
    claudeSessionId: string,
): Promise<ClaudeRewindPoint[]> {
    const path = jsonlPath(projectDir, claudeSessionId);
    let raw: string;
    try {
        raw = await readFile(path, 'utf-8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new ForkSourceMissingError(path);
        }
        throw error;
    }

    const points: ClaudeRewindPoint[] = [];
    for (const line of raw.split('\n')) {
        if (line.length === 0) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        const content = claudeUserPrompt(parsed);
        if (content === undefined || typeof parsed.uuid !== 'string' || parsed.uuid.length === 0) continue;
        const text = rewindUserText(content);
        if (!text.trim()) continue;
        const timestampRaw = parsed.timestamp;
        const timestamp = typeof timestampRaw === 'string'
            ? Date.parse(timestampRaw)
            : (typeof timestampRaw === 'number' ? timestampRaw : Date.now());
        points.push({
            uuid: parsed.uuid,
            text,
            timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
        });
    }

    return points;
}
