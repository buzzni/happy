import type { Metadata } from '@/api/types';

/** The lists the SDK reports on system/init, mirrored into session metadata. */
export type SdkMetadata = Pick<Metadata, 'tools' | 'slashCommands' | 'mcpServers' | 'skills' | 'plugins'>;

const FIELDS = ['tools', 'slashCommands', 'mcpServers', 'skills', 'plugins'] as const;

/**
 * aplus-dev-studio specs/platform-speed-optimization V1-4(e) — the SDK repeats system/init on every turn of a query.
 * Returns `current` itself when nothing it reports changed, so `updateMetadata(..., { skipUnchanged: true })` sends no
 * write (no DB write, no broadcast to every client); otherwise the merged metadata, exactly as before.
 */
export function withSdkMetadata(current: Metadata, sdk: SdkMetadata): Metadata {
    const unchanged = FIELDS.every((field) => JSON.stringify(current[field] ?? null) === JSON.stringify(sdk[field] ?? null));
    if (unchanged) return current;
    return {
        ...current,
        tools: sdk.tools,
        slashCommands: sdk.slashCommands,
        mcpServers: sdk.mcpServers,
        skills: sdk.skills,
        plugins: sdk.plugins,
    };
}
