import { randomUUID } from 'node:crypto';
import type { InputRef, InputEvidenceV1 } from '@slopus/happy-wire';
import type { QueueInputEvidence } from '@/api/turnInputEvidence';
import { logger } from "@/ui/logger";
import type { InputAttendance } from "@/api/turnAttendance";

export type PendingAttachment = { data: Uint8Array; mimeType: string; name: string };

/** An opt-in, daemon-local marker for one browser chat input. It never holds text or a session id. */
export type QueueLatencyTrace = { id: string; receivedAt: number };

export interface QueueItem<T> {
    evidence?: QueueInputEvidence;
    message: string;
    mode: T;
    modeHash: string;
    isolate?: boolean; // If true, this message must be processed alone
    /** Decoded image attachments owned by *this* message (per-message ownership). */
    attachments?: PendingAttachment[];
    latencyTrace?: QueueLatencyTrace;
    /**
     * Identifiers for whatever produced this message (auto-routing client request
     * ids today). They ride *beside* the mode rather than inside it: the mode is
     * hashed to decide batching, so putting per-message ids there would give every
     * message a unique hash and destroy the batching itself.
     */
    requestIds?: string[];
    /**
     * Core-minted handle for a turn that answers an external messenger request
     * (Saycode specs/desktop-messenger-channels). Kept apart from `requestIds`: those are
     * auto-routing ids that ordinary Desktop input carries too, and anything that reads "has an
     * id" as "came from a channel" would then put every routed Desktop message behind channel
     * execution approval and switch off its slash commands.
     */
    channelRequestId?: string;
    /**
     * Who sent this input (codexcli-approval-session-binding R10a). Beside the mode for the same
     * reason as `requestIds`: inside it, it would split batches. Absent means a person.
     */
    attendance?: InputAttendance;
    /**
     * The person's own text when `message` adds the daemon's to it (a title instruction, a continuation
     * transcript): what the organization's input control judges (aplus-dev-studio-desktop specs/org-input-control R9).
     */
    inputText?: string;
}

export type CollectedBatch<T> = {
    /** Original entries survive dequeue so a mode transition can remove only guarded inputs. */
    items?: QueueItem<T>[];
    inputs?: InputRef[];
    continuation?: InputEvidenceV1;
    message: string;
    /** Present when an entry carries its person's own text: each entry's, else its message, in batch order. */
    inputText?: string;
    mode: T;
    hash: string;
    isolate: boolean;
    attachments?: PendingAttachment[];
    /**
     * Every merged message's request ids, in batch order. A consumer that commits
     * per-execution state needs all of them: attributing a merged batch to its
     * first input alone loses the rest.
     */
    requestIds?: string[];
    inputCount: number;
    latencyTraces: QueueLatencyTrace[];
    /**
     * The channel request this batch answers. Channel turns are always pushed isolated, so a
     * batch carries at most one — and a batch with one carries nothing else.
     */
    channelRequestId?: string;
    /**
     * Every merged input was sent by something nobody watches. The batch is one turn, so a single
     * input from anyone else makes the whole turn attended (plan §3.4).
     */
    allUnattended: boolean;
}

/**
 * A mode-aware message queue that stores messages with their modes.
 * Returns consistent batches of messages with the same mode.
 */
export class MessageQueue2<T> {
    public queue: QueueItem<T>[] = []; // Made public for testing
    private waiter: ((hasMessages: boolean) => void) | null = null;
    private closed = false;
    private onMessageHandler: ((message: string, mode: T) => void) | null = null;
    modeHasher: (mode: T) => string;
    /** `batchMode` is the mode the batch keeps: its first message's. */
    private readonly canCoalesce: (mode: T, message: string, batchMode: T) => boolean;
    private inputValidator: ((input: QueueInputEvidence) => boolean) | null = null;

    private inputAccepted: ((input: QueueInputEvidence) => void) | null = null;
    setInputValidator(validator: (input: QueueInputEvidence) => boolean, accepted?: (input: QueueInputEvidence) => void): void {
        this.inputValidator = validator;
        this.inputAccepted = accepted ?? null;
    }
    private valid(item: QueueItem<T>): boolean { return !item.evidence || !this.inputValidator || this.inputValidator(item.evidence); }
    discardInvalid(): void { this.queue = this.queue.filter(item => this.valid(item)); }
    revalidateBatch(batch: CollectedBatch<T>): CollectedBatch<T> | null {
        if (!batch.items) return batch;
        const items = batch.items.filter(item => this.valid(item));
        if (items.length === batch.items.length) return batch;
        if (!items.length) return null;
        const queue = new MessageQueue2<T>(this.modeHasher, null, { canCoalesce: this.canCoalesce });
        queue.queue = items;
        const rebuilt = queue.collectBatch()!;
        return { ...rebuilt, mode: batch.mode, hash: batch.hash };
    }

    constructor(
        modeHasher: (mode: T) => string,
        onMessageHandler: ((message: string, mode: T) => void) | null = null,
        options?: { canCoalesce?: (mode: T, message: string, batchMode: T) => boolean }
    ) {
        this.modeHasher = modeHasher;
        this.onMessageHandler = onMessageHandler;
        this.canCoalesce = options?.canCoalesce ?? (() => true);
        logger.debug(`[MessageQueue2] Initialized`);
    }

    /**
     * Set a handler that will be called when a message arrives
     */
    setOnMessage(handler: ((message: string, mode: T) => void) | null): void {
        this.onMessageHandler = handler;
    }

    /** Remove only a tagged channel request; ordinary Desktop input is never selected. */
    removeByRequestId(requestId: string): number {
        const before = this.queue.length;
        this.queue = this.queue.filter(item => item.channelRequestId !== requestId);
        return before - this.queue.length;
    }

    /**
     * Push a message to the queue with a mode and an optional list of
     * attachments that travel with this message. `isolate` keeps it out of
     * any batch, e.g. a message the input control will refuse, so it never
     * takes the next accepted message down with it.
     */
    push(message: string, mode: T, attachments?: PendingAttachment[], requestIds?: string[], latencyTrace?: QueueLatencyTrace, attendance?: InputAttendance, evidence?: QueueInputEvidence, inputText?: string, isolate = false): void {
        if (evidence && this.inputValidator && !this.inputValidator(evidence)) return;
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] push() called with mode hash: ${modeHash}`);

        this.queue.push({
            message,
            mode,
            evidence,
            modeHash,
            isolate,
            attachments,
            requestIds,
            latencyTrace,
            ...(attendance ? { attendance } : {}),
            ...(inputText !== undefined ? { inputText } : {}),
        });

        if (evidence) this.inputAccepted?.(evidence);

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        if (this.waiter) {
            logger.debug(`[MessageQueue2] Notifying waiter`);
            const waiter = this.waiter;
            this.waiter = null;
            waiter(true);
        }

        logger.debug(`[MessageQueue2] push() completed. Queue size: ${this.queue.length}`);
    }

    /**
     * Push a message immediately without batching delay.
     * Does not clear the queue or enforce isolation.
     */
    pushImmediate(message: string, mode: T, latencyTrace?: QueueLatencyTrace, evidence?: QueueInputEvidence): void {
        if (evidence && this.inputValidator && !this.inputValidator(evidence)) return;
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushImmediate() called with mode hash: ${modeHash}`);

        this.queue.push({
            message,
            mode,
            evidence,
            modeHash,
            isolate: false,
            latencyTrace,
        });

        if (evidence) this.inputAccepted?.(evidence);

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        if (this.waiter) {
            logger.debug(`[MessageQueue2] Notifying waiter for immediate message`);
            const waiter = this.waiter;
            this.waiter = null;
            waiter(true);
        }

        logger.debug(`[MessageQueue2] pushImmediate() completed. Queue size: ${this.queue.length}`);
    }

    /**
     * Push a message that must be processed in complete isolation.
     * Clears any pending messages and ensures this message is never batched with others.
     * Used for special commands that require dedicated processing.
     */
    /**
     * Returns the request ids of the messages this call discarded. They were
     * accepted but will never execute, so a consumer holding per-request state
     * needs to know they are dead — otherwise their decisions sit in the state
     * forever, indistinguishable from work still in flight.
     */
    pushIsolateAndClear(message: string, mode: T, attachments?: PendingAttachment[], latencyTrace?: QueueLatencyTrace, attendance?: InputAttendance, evidence?: QueueInputEvidence): string[] {
        if (evidence && this.inputValidator && !this.inputValidator(evidence)) return [];
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushIsolateAndClear() called with mode hash: ${modeHash} - clearing ${this.queue.length} pending messages`);

        // Clear any pending messages to ensure this message is processed in complete isolation
        const discarded = this.queue.flatMap((item) => item.requestIds ?? []);
        this.queue = [];

        this.queue.push({
            message,
            mode,
            evidence,
            modeHash,
            isolate: true,
            attachments,
            latencyTrace,
            ...(attendance ? { attendance } : {}),
        });

        if (evidence) this.inputAccepted?.(evidence);

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        if (this.waiter) {
            logger.debug(`[MessageQueue2] Notifying waiter for isolated message`);
            const waiter = this.waiter;
            this.waiter = null;
            waiter(true);
        }

        logger.debug(`[MessageQueue2] pushIsolateAndClear() completed. Queue size: ${this.queue.length}`);
        return discarded;
    }

    /**
     * Push a message that must be processed alone without discarding
     * already-queued user prompts.
     */
    pushIsolated(
        message: string,
        mode: T,
        attachments?: PendingAttachment[],
        requestIds?: string[],
        channelRequestId?: string,
        latencyTrace?: QueueLatencyTrace,
        evidence?: QueueInputEvidence,
    ): void {
        if (evidence && this.inputValidator && !this.inputValidator(evidence)) return;
        if (this.closed) {
            throw new Error('Cannot push to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] pushIsolated() called with mode hash: ${modeHash}`);

        this.queue.push({
            message,
            mode,
            evidence,
            modeHash,
            isolate: true,
            attachments,
            requestIds,
            latencyTrace,
            channelRequestId,
        });

        if (evidence) this.inputAccepted?.(evidence);

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        if (this.waiter) {
            logger.debug(`[MessageQueue2] Notifying waiter for isolated message`);
            const waiter = this.waiter;
            this.waiter = null;
            waiter(true);
        }

        logger.debug(`[MessageQueue2] pushIsolated() completed. Queue size: ${this.queue.length}`);
    }

    /**
     * Put a message at the front without allowing it to batch with messages
     * that were already queued. Used for an automation turn that wakes an
     * existing session while preserving subsequent user input.
     */
    unshiftIsolated(message: string, mode: T, latencyTrace?: QueueLatencyTrace, attendance?: InputAttendance, evidence?: QueueInputEvidence): void {
        if (evidence && this.inputValidator && !this.inputValidator(evidence)) return;
        if (this.closed) {
            throw new Error('Cannot unshift to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        this.queue.unshift({ message, mode, evidence, modeHash, isolate: true, latencyTrace, ...(attendance ? { attendance } : {}) });
        if (evidence) this.inputAccepted?.(evidence);
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }
        if (this.waiter) {
            const waiter = this.waiter;
            this.waiter = null;
            waiter(true);
        }
    }

    /**
     * Push a message to the beginning of the queue with a mode.
     */
    unshift(message: string, mode: T, latencyTrace?: QueueLatencyTrace, evidence?: QueueInputEvidence): void {
        if (evidence && this.inputValidator && !this.inputValidator(evidence)) return;
        if (this.closed) {
            throw new Error('Cannot unshift to closed queue');
        }

        const modeHash = this.modeHasher(mode);
        logger.debug(`[MessageQueue2] unshift() called with mode hash: ${modeHash}`);

        this.queue.unshift({
            message,
            mode,
            evidence,
            modeHash,
            isolate: false,
            latencyTrace,
        });

        if (evidence) this.inputAccepted?.(evidence);

        // Trigger message handler if set
        if (this.onMessageHandler) {
            this.onMessageHandler(message, mode);
        }

        // Notify waiter if any
        if (this.waiter) {
            logger.debug(`[MessageQueue2] Notifying waiter`);
            const waiter = this.waiter;
            this.waiter = null;
            waiter(true);
        }

        logger.debug(`[MessageQueue2] unshift() completed. Queue size: ${this.queue.length}`);
    }

    /**
     * Reset the queue - clears all messages and resets to empty state
     */
    reset(): void {
        logger.debug(`[MessageQueue2] reset() called. Clearing ${this.queue.length} messages`);
        this.queue = [];
        this.closed = false;

        // Clear waiter without calling it since we're not closing
        this.waiter = null;
    }

    /**
     * Close the queue - no more messages can be pushed
     */
    close(): void {
        logger.debug(`[MessageQueue2] close() called`);
        this.closed = true;

        // Notify any waiting caller
        if (this.waiter) {
            const waiter = this.waiter;
            this.waiter = null;
            waiter(false);
        }
    }

    /**
     * Check if the queue is closed
     */
    isClosed(): boolean {
        return this.closed;
    }

    /**
     * Get the current queue size
     */
    size(): number {
        this.discardInvalid();
        return this.queue.length;
    }

    /**
     * Wait for messages and return all messages with the same mode as a single string
     * Returns { message: string, mode: T } or null if aborted/closed
     */
    async waitForMessagesAndGetAsString(abortSignal?: AbortSignal, claim?: () => boolean,
        beforeDequeue?: () => Promise<boolean>): Promise<CollectedBatch<T> | null> {
        this.discardInvalid();
        // If we have messages, return them immediately
        if (this.queue.length > 0) {
            if (beforeDequeue && (!await beforeDequeue() || abortSignal?.aborted || this.closed)) return null;
            return this.collectBatch(claim);
        }

        // If closed or already aborted, return null
        if (this.closed || abortSignal?.aborted) {
            return null;
        }

        // Wait for messages to arrive
        const hasMessages = await this.waitForMessages(abortSignal);

        if (!hasMessages) {
            return null;
        }

        if (beforeDequeue && (!await beforeDequeue() || abortSignal?.aborted || this.closed)) return null;
        return this.collectBatch(claim);
    }

    /**
     * Collect a batch of messages with the same mode, respecting isolation requirements
     */
    private collectBatch(claim?: () => boolean): CollectedBatch<T> | null {
        this.discardInvalid();
        if (this.queue.length === 0) {
            return null;
        }

        // Claim ownership before dequeue and before the async caller can yield. Refusal preserves the batch.
        if (claim && !claim()) return null;
        const firstItem = this.queue[0];
        const items: QueueItem<T>[] = [];
        const sameModeMessages: string[] = [];
        const collectedAttachments: PendingAttachment[] = [];
        const collectedRequestIds: string[] = [];
        const latencyTraces: QueueLatencyTrace[] = [];
        let channelRequestId: string | undefined;
        let allUnattended = true;
        let mode = firstItem.mode;
        let isolate = firstItem.isolate ?? false;
        const targetModeHash = firstItem.modeHash;

        // If the first message requires isolation or must not be coalesced, process it alone
        if (firstItem.isolate || !this.canCoalesce(firstItem.mode, firstItem.message, mode)) {
            const item = this.queue.shift()!;
            items.push(item);
            sameModeMessages.push(item.message);
            if (item.attachments) collectedAttachments.push(...item.attachments);
            if (item.requestIds) collectedRequestIds.push(...item.requestIds);
            if (item.latencyTrace) latencyTraces.push(item.latencyTrace);
            if (item.attendance !== 'unattended') allUnattended = false;
            channelRequestId = item.channelRequestId;
            logger.debug(`[MessageQueue2] Collected single message with mode hash: ${targetModeHash}`);
        } else {
            // Collect all messages with the same mode until we hit an isolated or non-coalescing message
            while (this.queue.length > 0 &&
                this.queue[0].modeHash === targetModeHash &&
                !this.queue[0].isolate &&
                this.canCoalesce(this.queue[0].mode, this.queue[0].message, mode)) {
                const item = this.queue.shift()!;
                items.push(item);
                sameModeMessages.push(item.message);
                if (item.attachments) collectedAttachments.push(...item.attachments);
                if (item.requestIds) collectedRequestIds.push(...item.requestIds);
                if (item.latencyTrace) latencyTraces.push(item.latencyTrace);
                if (item.attendance !== 'unattended') allUnattended = false;
            }
            logger.debug(`[MessageQueue2] Collected batch of ${sameModeMessages.length} messages with mode hash: ${targetModeHash}`);
        }

        // Join all messages with newlines
        const combinedMessage = sameModeMessages.join('\n');

        return {
            items,
            inputs: items.map(item => {
                if (!item.evidence) item.evidence = { ref: item.channelRequestId
                    ? { kind: 'channel', channelRequestId: item.channelRequestId }
                    : { kind: 'unidentified', runtimeInputId: randomUUID() } };
                return item.evidence.ref;
            }),
            ...(items[0]?.evidence?.continuation ? { continuation: items[0].evidence.continuation } : {}),
            message: combinedMessage,
            ...(items.some(item => item.inputText !== undefined)
                ? { inputText: items.map(item => item.inputText ?? item.message).join('\n') } : {}),
            mode,
            hash: targetModeHash,
            isolate,
            inputCount: sameModeMessages.length,
            latencyTraces,
            attachments: collectedAttachments.length > 0 ? collectedAttachments : undefined,
            requestIds: collectedRequestIds.length > 0 ? collectedRequestIds : undefined,
            ...(channelRequestId !== undefined ? { channelRequestId } : {}),
            allUnattended,
        };
    }

    /**
     * Wait for messages to arrive
     */
    private waitForMessages(abortSignal?: AbortSignal): Promise<boolean> {
        return new Promise((resolve) => {
            let abortHandler: (() => void) | null = null;

            // Set up abort handler
            if (abortSignal) {
                abortHandler = () => {
                    logger.debug('[MessageQueue2] Wait aborted');
                    // Clear waiter if it's still set
                    if (this.waiter === waiterFunc) {
                        this.waiter = null;
                    }
                    resolve(false);
                };
                abortSignal.addEventListener('abort', abortHandler);
            }

            const waiterFunc = (hasMessages: boolean) => {
                // Clean up abort handler
                if (abortHandler && abortSignal) {
                    abortSignal.removeEventListener('abort', abortHandler);
                }
                resolve(hasMessages);
            };

            // Check again in case messages arrived or queue closed while setting up
            if (this.queue.length > 0) {
                if (abortHandler && abortSignal) {
                    abortSignal.removeEventListener('abort', abortHandler);
                }
                resolve(true);
                return;
            }

            if (this.closed || abortSignal?.aborted) {
                if (abortHandler && abortSignal) {
                    abortSignal.removeEventListener('abort', abortHandler);
                }
                resolve(false);
                return;
            }

            // Set the waiter. One slot: a replaced wait never resolves, so its caller hangs silently.
            if (this.waiter) logger.debug('[MessageQueue2] Replacing a pending waiter; the earlier wait will never resolve');
            this.waiter = waiterFunc;
            logger.debug('[MessageQueue2] Waiting for messages...');
        });
    }
}
