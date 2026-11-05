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
const folderInventory = z.array(z.object({ projectId: z.string().min(1).max(256), directory: z.string().min(1).max(8192) }).strict()).max(4096);
const modeProjects = receiptProjects.shape.projects.element.extend({ piiMode: z.enum(['isolated', 'host-masking']) });
const snapshot = z.union([receiptProjects.extend({ version: z.literal(5), projects: z.array(modeProjects).max(4096), folders: folderInventory,
    revision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value => BigInt(value) <= 9223372036854775807n) }), legacySnapshot, receiptProjects.extend({ version: z.literal(2) }),
    receiptProjects.extend({ version: z.literal(3), folders: folderInventory }),
    receiptProjects.extend({ version: z.literal(4), folders: folderInventory,
        revision: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value => BigInt(value) <= 9223372036854775807n) }),
]);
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
    onFinalized?: (receipt: PiiFolderReceipt, revision: string) => void;
    configUrl: string; token: string; machineId: string; fence: PiiLaunchFence; signReceipt?: PiiReceiptSigner; fetcher?: typeof fetch;
};
const synchronizationQueues = new WeakMap<PiiLaunchFence, { tail: Promise<void>; count: number }>();
export async function synchronizePiiProtection(input: SynchronizationInput): Promise<PiiFolderReceipt[]> {
    let queue = synchronizationQueues.get(input.fence);
    if (!queue) { queue = { tail: Promise.resolve(), count: 0 }; synchronizationQueues.set(input.fence, queue); }
    if (queue.count >= 8) throw new Error('pii-protection-sync-required');
    queue.count++;
    const run = queue.tail.then(() => synchronizeOnce(input));
    queue.tail = run.then(() => {}, () => {});
    try { return await run; } finally { queue.count--; }
}
async function synchronizeOnce(input: SynchronizationInput): Promise<PiiFolderReceipt[]> {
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
        let value = await readSnapshot('5');
        if (value.version === 1) { await saveLegacy(value); value = await readSnapshot('4'); }
        // Previous servers interpret unknown protocols as v1 even when they support v2/v3.
        // Preserve that positive evidence before negotiation can fail.
        if (value.version === 1) { await saveLegacy(value); value = await readSnapshot('3'); }
        if (value.version === 1) { await saveLegacy(value); value = await readSnapshot('2'); }
        if (new Set(value.projects.map(p => p.projectId)).size !== value.projects.length) throw new Error();
        if ((value.version === 3 || value.version === 4 || value.version === 5) && (new Set(value.folders.map(folder => folder.projectId)).size !== value.folders.length
            || value.projects.some(project => !value.folders.some(folder => folder.projectId === project.projectId && folder.directory === project.directory)))) throw new Error();
        if (value.version === 1) {
            await saveLegacy(value);
        } else {
            const saved = await input.fence.recordBatch(value.projects.map(project => ({ projectId: project.projectId, changeId: project.changeId, directory: project.directory, ...('piiMode' in project ? { piiMode: project.piiMode } : {}), sessionIds: [] })), (value.version === 3 || value.version === 4 || value.version === 5) ? value.folders : []);
            await input.fence.assertNoFolderOverlap();
            if ((value.version === 4 || value.version === 5) && value.revision === '0' && value.projects.length) throw new Error();
            for (const project of value.projects) {
                if (project.state !== 'pending' && project.state !== 'recorded') continue;
                const record = saved.find(record => record.projectId === project.projectId && record.changeId === project.changeId);
                if (!record) throw new Error();
                if (!input.signReceipt) throw new Error();
                const receipt = { projectId: project.projectId, changeId: project.changeId, machineId: input.machineId,
                    directory: project.directory, canonicalDirectory: record.directory, platform: process.platform };
                if ((value.version !== 4 && value.version !== 5) || project.state === 'pending') {
                    const proof = input.signReceipt(receipt, origin.origin);
                    const response = await (input.fetcher ?? fetch)(new URL('/api/pii-protection/daemon/ack', origin).toString(), {
                        method: 'POST', headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
                        redirect: 'error', signal: AbortSignal.timeout(10000), body: JSON.stringify({ ...receipt, proof }),
                    });
                    z.object({ recorded: z.literal(true), executionReady: z.literal(false) }).strict().parse(await readBounded(response, 1024));
                }
                if (value.version === 4 || value.version === 5) {
                    const folders = await input.fence.prepareFolderFinalization(value.folders, project.projectId, project.changeId);
                    if (folders) {
                        const finalizedReceipt = { ...receipt, finalization: { revision: value.revision, folders } };
                        const proof = input.signReceipt(finalizedReceipt, origin.origin);
                        const body = JSON.stringify({ ...finalizedReceipt, proof });
                        if (Buffer.byteLength(body, 'utf8') > 4 * 1024 * 1024) throw new Error();
                        const finalUrl = new URL('/api/pii-protection/daemon/ack', origin);
                        finalUrl.searchParams.set('machineId', input.machineId);
                        const response = await (input.fetcher ?? fetch)(finalUrl.toString(), {
                            method: 'POST', headers: { Authorization: `Bearer ${input.token}`, 'Content-Type': 'application/json' },
                            redirect: 'error', signal: AbortSignal.timeout(10000), body,
                        });
                        z.object({ recorded: z.literal(true), executionReady: z.literal(false), folderFinalized: z.literal(true), revision: z.literal(value.revision) })
                            .strict().parse(await readBounded(response, 1024));
                        input.onFinalized?.(receipt, value.revision);
                    }
                }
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

/** Owner-machine RPC refreshes signed evidence only, never launches a provider. */
export async function refreshPiiProject(input: SynchronizationInput, request: unknown) {
    try {
        const { projectId } = z.object({ projectId: z.string().min(1).max(256) }).strict().parse(request);
        if (!input.signReceipt) throw new Error();
        let confirmed: { directory: string; changeId: string; revision: string } | undefined;
        await synchronizePiiProtection({ ...input, onFinalized: (receipt, revision) => {
            if (receipt.projectId === projectId) confirmed = { directory: receipt.directory, changeId: receipt.changeId, revision };
        } });
        if (!confirmed) throw new Error();
        return { synchronized: true as const, projectId, machineId: input.machineId, ...confirmed, executionReady: false as const };
    } catch { throw new Error('pii-protection-sync-required'); }
}
