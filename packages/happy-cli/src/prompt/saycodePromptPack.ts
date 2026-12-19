/**
 * The Saycode policy pack (Saycode specs/prompt-delivery-restructure R5·R6).
 *
 * Desktop composes the same fixed instructions for every message. A session of this runtime announces the pack
 * version it bundles (session metadata `runtimeCapabilities.saycodePromptPack`); Desktop then sends `{ id, variant }`
 * references for those blocks instead of their text (`meta.saycodePromptPack`), and this module renders exactly the
 * text Desktop would have sent — Saycode blocks in the same client-turn envelope — so everything downstream sees
 * the same prompt. A message naming another version renders nothing: Desktop only sends references for the version
 * the session announced, and sends the full text otherwise.
 */
import { wrapClientTurnPrompt } from '@slopus/happy-wire';
import { z } from 'zod';

import { logger } from '@/ui/logger';

import { SAYCODE_PROMPT_PACK } from './saycodePromptPack.generated';

export const SAYCODE_PROMPT_PACK_VERSION: string = SAYCODE_PROMPT_PACK.version;

/** Stands for the working-folder path the document guide block names; a reference carries the real one. */
const PATH_PLACEHOLDER = '{{path}}';

export const SaycodePromptPackMetaSchema = z.object({
    version: z.string().max(64),
    blocks: z.array(z.object({
        id: z.string().max(64),
        variant: z.string().max(64),
        path: z.string().max(4096).optional(),
    })).max(64),
});

export type SaycodePromptPackMeta = z.infer<typeof SaycodePromptPackMetaSchema>;

type Catalog = { version: string; blocks: Record<string, { provenance: string; variants: Record<string, string> }> };
const catalog = SAYCODE_PROMPT_PACK as unknown as Catalog;

/** One reference as the text Desktop would have composed, or undefined for one this pack cannot render. */
function renderBlock(ref: SaycodePromptPackMeta['blocks'][number]): string | undefined {
    const entry = Object.hasOwn(catalog.blocks, ref.id) ? catalog.blocks[ref.id] : undefined;
    const template = entry && Object.hasOwn(entry.variants, ref.variant) ? entry.variants[ref.variant] : undefined;
    if (template === undefined) return undefined;
    let content = template;
    if (template.includes(PATH_PLACEHOLDER)) {
        if (!ref.path || /[\r\n]/.test(ref.path)) return undefined;
        content = template.replace(PATH_PLACEHOLDER, ref.path);
    }
    return entry!.provenance === 'saycode' ? wrapClientTurnPrompt(content) : content;
}

/** The text a message's pack references stand for, in their order, or undefined when there is nothing to render. */
export function renderSaycodePromptPack(pack: SaycodePromptPackMeta | undefined): string | undefined {
    if (!pack || pack.version !== SAYCODE_PROMPT_PACK_VERSION) return undefined;
    const parts = pack.blocks.map(renderBlock).filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/** A message's client prompt with its pack references rendered after the text it sent. */
export function withSaycodePromptPack(appendSystemPrompt: string | null | undefined, pack: SaycodePromptPackMeta | undefined): string | null | undefined {
    const rendered = renderSaycodePromptPack(pack);
    // Ids and counts only, never text: enough to see in a session log whether a client used the pack.
    if (pack) logger.debug(`[prompt] policy pack ${pack.version}: ${pack.blocks.length} references, ${rendered ? 'rendered' : 'not rendered (another version)'}`);
    if (!rendered) return appendSystemPrompt;
    return appendSystemPrompt ? `${appendSystemPrompt}\n\n${rendered}` : rendered;
}
