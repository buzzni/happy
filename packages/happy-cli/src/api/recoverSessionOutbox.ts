import { DurableSessionOutbox, type DurableOutboxScope, type DurableOutboxRow } from './durableSessionOutbox';
import { verifyDurableOutput } from './verifyDurableOutput';
import { decodeBase64, decrypt } from './encryption';

/**
 * Recovery happens before opening a live socket, so no new input/turn can be
 * dispatched until the original encrypted content is proven stored. This
 * function never invokes a provider and never accepts a different localId.
 */
export async function openRecoveredSessionOutbox(input: {
    scope: DurableOutboxScope;
    verifyOwner: () => Promise<void>;
    post: (rows: DurableOutboxRow[]) => Promise<unknown>;
    read: (afterSeq: number, limit:number) => Promise<unknown>;
}) {
    const owner = await DurableSessionOutbox.open(input.scope);
    try {
        await input.verifyOwner();
        const pending = owner.journal.pending();
        // All outbox rows are created by the CLI. Never introduce a root user
        // message that the receiver could interpret as a new task.
        for (const row of pending) {
            const value = decrypt(input.scope.key, input.scope.variant, decodeBase64(row.content));
            if (!value || !['session','agent'].includes(value.role)) throw new Error('Recovered output contains a non-runtime message');
        }
        for (let i = 0; i < pending.length; i += 20) {
            const batch = pending.slice(i, i + 20);
            const reply = await input.post(batch);
            if (!Array.isArray(reply)) throw new Error('Recovered output receipt unavailable');
            const receipts = batch.map(row => {
                const matches = reply.filter(r => r && r.localId === row.localId);
                if (matches.length !== 1 || typeof matches[0].id !== 'string' || !matches[0].id || !Number.isSafeInteger(matches[0].seq) || matches[0].seq <= 0) {
                    throw new Error('Recovered output receipt is ambiguous');
                }
                return { row, id: matches[0].id, seq: matches[0].seq as number };
            });
            // The legacy relay ACK only reports the localId. A conflicting
            // existing row with the same caller-chosen ID must not be erased.
            // Verify each ACK against the actual stored ciphertext before
            // deleting any corresponding journal row.
            await verifyDurableOutput(receipts,input.read,row=>owner.journal.confirm(row));
        }
        return owner;
    } catch (error) {
        await owner.close();
        throw error;
    }
}
