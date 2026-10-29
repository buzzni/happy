import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PiiLaunchFence } from './piiLaunchFence';
const snapshot = z.object({
    version: z.literal(1),
    projects: z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192) }).strict()).max(4096),
}).strict();
/** Called before admission, never from an already-held fence callback. No redirects or deletion by absence. */
export async function synchronizePiiProtection(input: {
    configUrl: string; token: string; machineId: string; fence: PiiLaunchFence; fetcher?: typeof fetch;
}): Promise<void> {
    try {
        const origin = new URL(input.configUrl);
        if (origin.username || origin.password || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))) throw new Error();
        const url = new URL('/api/pii-protection/daemon/snapshot', origin);
        url.searchParams.set('machineId', input.machineId);
        const response = await (input.fetcher ?? fetch)(url.toString(), {
            headers: { Authorization: `Bearer ${input.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
        });
        if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(); }
        const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let length = 0;
        try {
            for (;;) {
                const chunk = await reader.read(); if (chunk.done) break;
                length += chunk.value.byteLength; if (length > 1024 * 1024) throw new Error(); chunks.push(chunk.value);
            }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const value = snapshot.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (new Set(value.projects.map(p => p.projectId)).size !== value.projects.length) throw new Error();
        await input.fence.recordBatch(value.projects.map(project => ({ ...project,
            // This identifies immutable root evidence, not a completed folder-change ACK.
            changeId: `snapshot-${createHash('sha256').update(JSON.stringify(project)).digest('hex')}`, sessionIds: [],
        })));
    } catch { throw new Error('pii-protection-sync-required'); }
}
