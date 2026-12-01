import type { MachineRunProfile } from './machineRunProfile';

export const SEIMA_REVIEW_PROFILE = {
    id: 'buzzni.seima.review',
    executable: 'shorts-director',
    argv: ['review', '{{runId}}'],
    parameters: { runId: { type: 'string', maxLength: 32 } },
    cwd: 'workspaceRoot',
    envAllowlist: ['HOME'],
    timeoutMs: 300_000,
    outputLimitBytes: 32_768,
    stdin: 'none',
    writeScope: 'project',
    descendantAllowlist: ['ffmpeg', 'ffprobe', 'osascript'],
} satisfies MachineRunProfile;

export const SEIMA_AUTO_REVIEW_PROFILE = {
    ...SEIMA_REVIEW_PROFILE,
    id: 'buzzni.seima.auto-review',
    argv: ['auto-review', '{{runId}}'],
} satisfies MachineRunProfile;

export const SEIMA_CAMPAIGN_REVIEW_PROFILE = {
    id: 'buzzni.seima.campaign-review',
    executable: 'shorts-director',
    argv: ['campaign-review', '{{runId}}', '--brief={{brief}}'],
    parameters: { runId: { type: 'string', maxLength: 32 }, brief: { type: 'string', maxLength: 3500 } },
    cwd: 'workspaceRoot',
    envAllowlist: [],
    timeoutMs: 30_000,
    outputLimitBytes: 32_768,
    stdin: 'none',
} satisfies MachineRunProfile;

export const SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE = {
    ...SEIMA_CAMPAIGN_REVIEW_PROFILE,
    id: 'buzzni.seima.web-campaign-review',
    argv: ['web-campaign-review', '{{runId}}', '--brief={{brief}}'],
    envAllowlist: ['HOME'],
    timeoutMs: 150_000,
    descendantAllowlist: ['codex'],
} satisfies MachineRunProfile;

export function isSeimaProfile(id: string): boolean {
    return id === SEIMA_REVIEW_PROFILE.id || id === SEIMA_AUTO_REVIEW_PROFILE.id
        || id === SEIMA_CAMPAIGN_REVIEW_PROFILE.id || id === SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE.id;
}
