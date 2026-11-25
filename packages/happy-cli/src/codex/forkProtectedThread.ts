import { z } from 'zod';
import { resolve } from 'node:path';
import { startCodexHostExecution } from '@/piiGateway/codexHostExecution';
import { CodexAppServerClient } from './codexAppServerClient';

type Options = Pick<Parameters<typeof startCodexHostExecution>[0], 'store' | 'environment' | 'oauth'> & {
    sourceProviderId: string; sourceSessionId: string; sourceNativeId: string; cwd: string;
};

/** Copy native history before cloning its latest masking table. No model turn is permitted. */
export async function forkProtectedThread(options: Options): Promise<string> {
    let blockedRequests = 0;
    const execution = await startCodexHostExecution({ ...options, providerId: options.sourceProviderId,
        sessionId: options.sourceSessionId, state: { kind: 'resume' }, nativeForkSource: options.sourceNativeId,
        beforeModelRequest: () => { blockedRequests++; throw new Error('pii-native-copy-only'); },
        gateway: { upstream: 'https://api.openai.com/v1' } });
    const client = new CodexAppServerClient(undefined, undefined, undefined, 'owner-choice', undefined, undefined, false, undefined, undefined, false, false, execution);
    try {
        await client.connect();
        const source = (await client.readThread({ threadId: options.sourceNativeId, includeTurns: false })).thread;
        const pinned = execution.request('thread/resume', { threadId: options.sourceNativeId }) as { modelProvider: string };
        const directory = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
        if (source.id !== options.sourceNativeId || typeof source.cwd !== 'string'
            || directory(source.cwd) !== directory(options.cwd) || source.modelProvider !== pinned.modelProvider) throw new Error('pii-fork-unavailable');
        const result = await client.forkThread({ threadId: options.sourceNativeId, cwd: options.cwd, mcpServers: {} });
        const id = z.string().uuid().parse(result.threadId);
        if (id === options.sourceNativeId || blockedRequests) throw new Error('pii-fork-unavailable');
        return id;
    } catch { throw new Error('pii-fork-unavailable'); }
    finally {
        // Even a failed connect can have started a child. Keep its gateway until exit is proven.
        try { await client.disconnect(); }
        finally { if (!await execution.close()) throw new Error('pii-fork-unavailable'); }
    }
}
