import type { PiiReceiptSigner, PiiFolderReceipt } from './piiReceiptProof';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PiiLaunchFence } from './piiLaunchFence';
const legacySnapshot = z.object({
    version: z.literal(1),
    projects: z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192) }).strict()).max(4096),
}).strict();
const receiptProjects = z.object({
    version: z.union([z.literal(2), z.literal(3)]),
    projects: z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192),
        changeId: z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n),
        state: z.enum(['pending', 'recorded', 'expired', 'deleted']),
    }).strict()).max(4096),
}).strict();
const snapshot = z.union([legacySnapshot, receiptProjects.extend({ version: z.literal(2) }), receiptProjects.extend({ version: z.literal(3),
    folders: z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192) }).strict()).max(4096),
})]);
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
type SynchronizationInput = {
    configUrl: string; token: string; machineId: string; fence: PiiLaunchFence; signReceipt?: PiiReceiptSigner; fetcher?: typeof fetch;
};
export async function synchronizePiiProtection(input: SynchronizationInput): Promise<PiiFolderReceipt[]> {
    try {
        const receipts: PiiFolderReceipt[] = [];
        const origin = new URL(input.configUrl);
        if (origin.username || origin.password || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))) throw new Error();
        const url = new URL('/api/pii-protection/daemon/snapshot', origin);
        url.searchParams.set('machineId', input.machineId);
        const readSnapshot = async (protocol: string) => {
            url.searchParams.set('protocol', protocol);
            const response = await (input.fetcher ?? fetch)(url.toString(), {
                headers: { Authorization: `Bearer ${input.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
            });
            return snapshot.parse(await readBounded(response, 1024 * 1024));
        };
        const saveLegacy = async (value: z.infer<typeof legacySnapshot>) => input.fence.recordBatch(value.projects.map(project => ({ ...project,
            changeId: `snapshot-${createHash('sha256').update(JSON.stringify(project)).digest('hex')}`, sessionIds: [],
        })));
        let value = await readSnapshot('3');
        // Previous servers interpret unknown protocols as v1 even when they support v2.
        // Preserve that positive evidence before negotiation can fail.
        if (value.version === 1) { await saveLegacy(value); value = await readSnapshot('2'); }
        if (new Set(value.projects.map(p => p.projectId)).size !== value.projects.length) throw new Error();
        if (value.version === 3 && (new Set(value.folders.map(folder => folder.projectId)).size !== value.folders.length
            || value.projects.some(project => !value.folders.some(folder => folder.projectId === project.projectId && folder.directory === project.directory)))) throw new Error();
        if (value.version === 1) {
            await saveLegacy(value);
        } else {
            const saved = await input.fence.recordBatch(value.projects.map(({ projectId, changeId, directory }) => ({ projectId, changeId, directory, sessionIds: [] })), value.version === 3 ? value.folders : []);
            await input.fence.assertNoFolderOverlap();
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
                receipts.push(receipt);
            }
        }
        return receipts;
    } catch { throw new Error('pii-protection-sync-required'); }
}

/** Acknowledges only daemon-derived protected IDs after the installation inventory is durable.
 * No adoption path is sent to Studio. Registration is not folder finalization or execution permission.
 */
export async function recordAndAcknowledgePiiAdoptions(input: SynchronizationInput, request: unknown) {
    try {
        if (!input.signReceipt) throw new Error();
        const receipts = await synchronizePiiProtection(input);
        const evidence = await input.fence.recordAdoptions(request);
        const origin = new URL(input.configUrl);
        for (const projectId of evidence.protectedProjectIds) {
            const folder = receipts.find(item => item.projectId === projectId);
            if (!folder) throw new Error();
            const receipt = { ...folder, adoption: { installationId: evidence.installationId, revision: evidence.revision } };
            const proof = input.signReceipt(receipt, origin.origin);
            const response = await (input.fetcher ?? fetch)(new URL('/api/pii-protection/daemon/ack', origin).toString(), {
                method: 'POST', headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
                redirect: 'error', signal: AbortSignal.timeout(10000), body: JSON.stringify({ ...receipt, proof }),
            });
            z.object({ recorded: z.literal(true), executionReady: z.literal(false), adoptionRecorded: z.literal(true) }).strict().parse(await readBounded(response, 1024));
        }
        return { recorded: true as const, adoptionRecorded: true as const, finalized: false as const };
    } catch { throw new Error('pii-protection-sync-required'); }
}
