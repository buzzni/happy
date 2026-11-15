import { PiiProtectionStore } from '../pii/protectionStore';
import type { ReadProofResolver } from '../pii/readContext';
import type { PiiRequestMasker } from '../pii/request';
import { startPiiGateway, type PiiGatewayOptions } from './gateway';

interface Options {
    store: Pick<PiiProtectionStore, 'create' | 'load' | 'save' | 'attach' | 'fork'>;
    readProof?: ReadProofResolver;
    /** Private native-only phases may reject all model requests before any persistence or network. */
    beforeModelRequest?: () => void | Promise<void>;
    providerId: string;
    sessionId: string;
    state: { kind: 'create' } | { kind: 'resume' } | { kind: 'fork'; sourceProviderId: string };
    gateway: Omit<PiiGatewayOptions, 'masker' | 'persistBeforeForward'>;
}

/** PC-local lifetime; closing a process must not release the persisted conversation reference. */
export async function startPiiSession(options: Options): Promise<Awaited<ReturnType<typeof startPiiGateway>>> {
    const { store, providerId, sessionId, state } = options;
    try {
        let masker: PiiRequestMasker;
        if (state.kind === 'create') {
            await store.create(providerId, sessionId);
            masker = await store.load(providerId, options.readProof);
        } else {
            if (state.kind === 'fork') await store.fork(state.sourceProviderId, providerId, sessionId);
            else await store.attach(providerId, sessionId);
            masker = await store.load(providerId, options.readProof);
        }
        return await startPiiGateway({ ...options.gateway, masker,
            persistBeforeForward: async () => { await options.beforeModelRequest?.(); await store.save(providerId, sessionId, masker); } });
    } catch {
        // Never recreate missing state or delete a partially initialized protection marker.
        throw new Error('pii-protection-unavailable');
    }
}
