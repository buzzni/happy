import type { PiiReceiptSigner } from './piiReceiptProof';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PiiLaunchFence } from './piiLaunchFence';
const legacySnapshot = z.object({
    version: z.literal(1),
    projects: z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192) }).strict()).max(4096),
}).strict();
const snapshot = z.union([legacySnapshot, z.object({
    version: z.literal(2),
    projects: z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192),
        changeId: z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n),
        state: z.enum(['pending', 'recorded', 'expired', 'deleted']),
    }).strict()).max(4096),
}).strict()]);
async function readBounded(response: Response, limit: number): Promise<unknown> {
    if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
    try {
        for (;;) {
            const chunk = await reader.read(); if (chunk.done) break;
            length += chunk.value.byteLength; if (length > limit) throw new Error(); chunks.push(chunk.value);
        }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
/** Called before admission, never from an already-held fence callback. No redirects or deletion by absence. */
export async function synchronizePiiProtection(input: {
    configUrl: string; token: string; machineId: string; fence: PiiLaunchFence; signReceipt?: PiiReceiptSigner; fetcher?: typeof fetch;
}): Promise<void> {
    try {
        const origin = new URL(input.configUrl);
        if (origin.username || origin.password || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))) throw new Error();
        const url = new URL('/api/pii-protection/daemon/snapshot', origin);
        url.searchParams.set('machineId', input.machineId);
        url.searchParams.set('protocol', '2');
        const response = await (input.fetcher ?? fetch)(url.toString(), {
            headers: { Authorization: `Bearer ${input.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
        });
        const value = snapshot.parse(await readBounded(response, 1024 * 1024));
        if (new Set(value.projects.map(p => p.projectId)).size !== value.projects.length) throw new Error();
        if (value.version === 1) {
            await input.fence.recordBatch(value.projects.map(project => ({ ...project,
                changeId: `snapshot-${createHash('sha256').update(JSON.stringify(project)).digest('hex')}`, sessionIds: [],
            })));
        } else {
            const saved = await input.fence.recordBatch(value.projects.map(({ projectId, changeId, directory }) => ({ projectId, changeId, directory, sessionIds: [] })));
            for (const project of value.projects) {
                if (project.state !== 'pending' && project.state !== 'recorded') continue;
                const record = saved.find(record => record.projectId === project.projectId && record.changeId === project.changeId);
                if (!record) throw new Error();
                if (!input.signReceipt) throw new Error();
                const receipt = { projectId: project.projectId, changeId: project.changeId, machineId: input.machineId,
                    directory: project.directory, canonicalDirectory: record.directory, platform: process.platform };
                const proof = input.signReceipt(receipt, origin.origin);
                const response = await (input.fetcher ?? fetch)(new URL('/api/pii-protection/daemon/ack', origin).toString(), {
                    method: 'POST', headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
                    redirect: 'error', signal: AbortSignal.timeout(10000),
                    body: JSON.stringify({ ...receipt, proof }),
                });
                z.object({ recorded: z.literal(true), executionReady: z.literal(false) }).strict().parse(await readBounded(response, 1024));
            }
        }
    } catch { throw new Error('pii-protection-sync-required'); }
}
