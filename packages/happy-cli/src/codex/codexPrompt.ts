import type { MessageMeta, PermissionMode } from '@/api/types';
import { CHANGE_TITLE_INSTRUCTION } from '@/gemini/constants';
import {
    isSaycodePromptBlockEnabled,
    resolveMessagePromptBlocks,
    splitClientTurnPromptBlocks,
    type SaycodePromptBlockOverrides,
} from '@/prompt/promptProvenance';
import { hashObject } from '@/utils/deterministicJson';
import { SAYCODE_API_GATEWAY_PROMPT } from '@/prompt/saycodeApiGatewayPrompt';

import type { ReasoningEffort } from './codexAppServerTypes';
import type { ModelOrigin } from '@/orgRequirements/resolve';

export interface CodexEnhancedMode {
    skill?: { ref: string; messageId: string; localPermit?: { token: string; turnHash: string } };
    permissionMode: PermissionMode;
    model?: string;
    /** Happy app instructions appended to the first Codex prompt for option chips. */
    appendSystemPrompt?: string;
    /** Tokens of the client-turn blocks that belong to one turn (turnPromptDelivery.ts); not part of the mode hash. */
    turnOnlyPromptTokens?: string[];
    /** Explicit policy for Saycode-owned instructions. Missing preserves legacy enabled behavior. */
    saycodeSystemPromptEnabled?: boolean;
    /** Per-block overrides; default-on blocks do not inherit the master policy. */
    saycodePromptBlocks?: SaycodePromptBlockOverrides;
    /** Reasoning effort passed through to Codex's sendTurnAndWait. */
    effort?: ReasoningEffort;
    /**
     * Where `model` came from, for the organization gate (codexcli-org-requirements R10.2a): a model a
     * resumed conversation carried, or none chosen, runs on an allowed one instead of being refused.
     */
    orgModelOrigin?: ModelOrigin;
}

// Keep this identifier and array form stable: Desktop's staged-runtime guard also
// recognizes it in the bundled CLI while older Happy releases still need patching.
const VALID_REMOTE_EFFORTS: readonly ReasoningEffort[] = [
    'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra',
];

export function isSupportedCodexReasoningEffort(value: unknown): value is ReasoningEffort {
    return typeof value === 'string' && VALID_REMOTE_EFFORTS.includes(value as ReasoningEffort);
}

export function resolveCodexSaycodePromptBlocks(
    current: CodexEnhancedMode['saycodePromptBlocks'],
    meta: Pick<MessageMeta, 'saycodePromptBlocks'> | undefined,
): CodexEnhancedMode['saycodePromptBlocks'] {
    return resolveMessagePromptBlocks(current, meta).standing;
}

export function hashCodexEnhancedMode(mode: CodexEnhancedMode): string {
    return hashObject({
        skill: mode.skill,
        permissionMode: mode.permissionMode,
        model: mode.model,
        appendSystemPrompt: mode.appendSystemPrompt,
        saycodeSystemPromptEnabled: mode.saycodeSystemPromptEnabled,
        saycodePromptBlocks: mode.saycodePromptBlocks,
        effort: mode.effort,
    });
}

export function buildCodexDeveloperInstructions({
    clientBlocks,
    connectorGuidance,
    envKeyGuidance,
    mcpServerInstructions,
    checkpointGuidance,
    agentOrchestrationPrompt,
    nextStepsPrompt,
    mode,
}: {
    connectorGuidance?: string;
    /** Which project env keys reached the agent process (aplus F1); a fact, so not under the Saycode switch. */
    envKeyGuidance?: string;
    /** Saycode MCP servers' initialize instructions (skill catalogs); Codex does not surface them itself. */
    mcpServerInstructions?: string;
    checkpointGuidance?: string;
    agentOrchestrationPrompt?: string;
    /** Turn-card guidance (common:next-steps); only on a turn whose client draws the card. */
    nextStepsPrompt?: string;
    /**
     * The client-turn blocks that stay in force, as the thread started with them (runCodex keeps them for the
     * thread; turnPromptDelivery sends what changes later with a turn). Saycode specs/prompt-delivery-restructure.
     */
    clientBlocks?: string;
    mode: Pick<CodexEnhancedMode, 'appendSystemPrompt' | 'saycodeSystemPromptEnabled' | 'saycodePromptBlocks'>;
}): string | undefined {
    const blocks = [connectorGuidance, envKeyGuidance];
    if (mode.saycodeSystemPromptEnabled !== false) {
        blocks.push(mcpServerInstructions);
    }
    blocks.push(checkpointGuidance);
    if (isSaycodePromptBlockEnabled(
        'agentOrchestration',
        mode.saycodePromptBlocks,
        mode.saycodeSystemPromptEnabled,
    )) {
        blocks.push(agentOrchestrationPrompt);
    }
    if (mode.saycodeSystemPromptEnabled !== undefined) {
        // An open Codex thread keeps its first developer instructions, so only what stays in force goes here, as the
        // thread started with it; a block for one turn, and any later change, goes with the turn input.
        blocks.push(splitClientTurnPromptBlocks(mode.appendSystemPrompt).standing);
        blocks.push(clientBlocks);
    }
    if (mode.saycodeSystemPromptEnabled !== false) {
        blocks.push(SAYCODE_API_GATEWAY_PROMPT);
    }
    if (isSaycodePromptBlockEnabled('nextSteps', mode.saycodePromptBlocks, mode.saycodeSystemPromptEnabled)) {
        blocks.push(nextStepsPrompt);
    }
    return blocks.filter((block): block is string => Boolean(block)).join('\n\n') || undefined;
}

export function buildCodexTurnPrompt(opts: {
    message: string;
    mode: Pick<CodexEnhancedMode, 'appendSystemPrompt' | 'saycodeSystemPromptEnabled'>;
    includeAppendSystemPrompt: boolean;
    hasTitle: boolean;
    /**
     * Project lessons recalled for this turn, already bounded and labelled.
     *
     * Placed before the user's message and after the system prompt: it is
     * reference material for the request that follows, not an instruction of
     * its own, and the block says so in its own words.
     */
    lessonBlock?: string;
    /** Host-scoped event memories, bounded before prompt assembly. */
    memoryBlock?: string;
    /**
     * What this turn carries of its client prompt (turnPromptDelivery.ts), null for nothing. Without it, every
     * client-turn block of the mode goes in.
     */
    turnPrompt?: string | null;
}): string {
    const parts: string[] = [];

    if (opts.includeAppendSystemPrompt && opts.mode.appendSystemPrompt) {
        parts.push(opts.mode.appendSystemPrompt);
    } else {
        const turnBlocks = opts.turnPrompt !== undefined ? opts.turnPrompt : splitClientTurnPromptBlocks(opts.mode.appendSystemPrompt).turn;
        if (turnBlocks) parts.push(turnBlocks);
    }
    if (opts.lessonBlock) {
        parts.push(opts.lessonBlock);
    }
    if (opts.memoryBlock) {
        parts.push(opts.memoryBlock);
    }
    parts.push(opts.message);

    if (!opts.hasTitle) {
        parts.push(CHANGE_TITLE_INSTRUCTION);
    }

    return parts.join('\n\n');
}
