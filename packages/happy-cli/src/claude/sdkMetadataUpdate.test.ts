import { describe, expect, it } from 'vitest';
import type { Metadata } from '@/api/types';
import { withSdkMetadata, type SdkMetadata } from './sdkMetadataUpdate';

// aplus-dev-studio specs/platform-speed-optimization V1-4(e) — the SDK repeats system/init on every turn of a query.
// Writing the same tools/skills back each time cost a metadata write, a DB write and a broadcast to every client.
const sdk: SdkMetadata = {
    tools: ['Read', 'Bash'], slashCommands: ['/compact'], mcpServers: [{ name: 'notion', status: 'connected' }],
    skills: ['docx'], plugins: [{ name: 'p', path: '/p' }],
};
const current = { path: '/w', host: 'h', ...sdk } as unknown as Metadata;

describe('withSdkMetadata', () => {
    it('returns the current metadata object itself when the SDK reports the same lists', () => {
        expect(withSdkMetadata(current, structuredClone(sdk))).toBe(current);
    });

    it('returns updated metadata when any reported list changed', () => {
        for (const change of [
            { tools: ['Read'] }, { slashCommands: [] }, { mcpServers: [{ name: 'notion', status: 'failed' }] },
            { skills: ['docx', 'pdf'] }, { plugins: undefined },
        ] as Partial<SdkMetadata>[]) {
            const next = withSdkMetadata(current, { ...sdk, ...change });
            expect(next).not.toBe(current);
            expect(next).toEqual({ ...current, ...sdk, ...change });
        }
    });

    it('treats extra status fields kept on the session as a change, as before', () => {
        const withError = { ...current, mcpServers: [{ name: 'notion', status: 'connected', error: 'x', checkedAt: 1 }] } as Metadata;
        expect(withSdkMetadata(withError, sdk)).not.toBe(withError);
    });
});
