/**
 * Keeps a long Claude turn in the language its person writes in.
 *
 * The response-language instruction sits in the system prompt, far behind the latest tool results. On a long turn
 * (aplus-dev-studio-desktop specs/prompt-delivery-restructure local-verification §12, C-2: 144 tool calls) Claude
 * switched to English right after an English tool error and wrote its progress updates and final report in English.
 * A PostToolUse hook can put one line next to such a result (Claude Code wraps it in a system reminder). Written as a
 * fact, not an order, as the hooks documentation advises; kept rare so it costs a few lines per long turn.
 *
 * Only Korean, Japanese and Chinese are told apart: a person writing English cannot drift into English, and a turn
 * whose text shows no such script (a command, code) gets no reminder.
 */

export type ScriptLanguage = 'ko' | 'ja' | 'zh';

const LANGUAGE_NAMES: Record<ScriptLanguage, string> = { ko: 'Korean', ja: 'Japanese', zh: 'Chinese' };
const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힣]/g;
const KANA = /[぀-ヿ]/g;
const HAN = /[一-鿿]/g;
const LATIN = /[A-Za-z]/g;
/** Below this length a result is a status line, not text that sets a tone. */
const MIN_RESULT_CHARS = 300;
/** A result with at least this share of the person's script among its letters is already in their language. */
const OWN_SCRIPT_SHARE = 0.05;
const MIN_SCRIPT_CHARS = 4;

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** The script a person wrote in, or null when the text shows none of these scripts. */
export function dominantScript(text: string): ScriptLanguage | null {
    const hangul = count(text, HANGUL), kana = count(text, KANA), han = count(text, HAN);
    // Korean writers quote Japanese and Chinese; Japanese and Chinese writers rarely write Hangul.
    if (hangul >= MIN_SCRIPT_CHARS) return 'ko';
    if (kana >= MIN_SCRIPT_CHARS) return 'ja';
    if (han >= MIN_SCRIPT_CHARS) return 'zh';
    return null;
}

function scriptChars(text: string, language: ScriptLanguage): number {
    if (language === 'ko') return count(text, HANGUL);
    if (language === 'ja') return count(text, KANA) + count(text, HAN);
    return count(text, HAN);
}

/** Keys that hold encoded bytes or labels, never text a person reads. */
const NON_TEXT_KEYS = new Set(['data', 'source', 'type', 'mimeType', 'media_type', 'base64']);
const MAX_SCAN_CHARS = 20_000;

/**
 * The text of a tool result. Each tool shapes it differently (Bash `stdout`/`stderr`, Read `file.content`, MCP
 * text blocks), so this gathers the strings wherever they sit, skipping images and encoded bytes, up to a bound.
 */
function resultText(result: unknown): string {
    const parts: string[] = [];
    let length = 0;
    const visit = (value: unknown, depth: number) => {
        if (length >= MAX_SCAN_CHARS || depth > 4) return;
        if (typeof value === 'string') { parts.push(value); length += value.length; return; }
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
        if ((value as { type?: unknown }).type === 'image') return;
        for (const [key, item] of Object.entries(value)) if (!NON_TEXT_KEYS.has(key)) visit(item, depth + 1);
    };
    visit(result, 0);
    return parts.join('\n').slice(0, MAX_SCAN_CHARS);
}

export function createTurnLanguageReminder(options: { every?: number } = {}) {
    const every = options.every ?? 10;
    let language: ScriptLanguage | null = null;
    // Tool results since the last reminder of this turn; null until the turn's first one.
    let sinceReminder: number | null = null;
    return {
        startTurn(text: string): void {
            language = dominantScript(text);
            sinceReminder = null;
        },
        /** The line to add after this tool result, if any. */
        afterTool(result: unknown): string | undefined {
            if (!language) return undefined;
            if (sinceReminder !== null) sinceReminder += 1;
            const text = resultText(result);
            if (text.length < MIN_RESULT_CHARS) return undefined;
            const own = scriptChars(text, language);
            if (own / Math.max(1, own + count(text, LATIN)) >= OWN_SCRIPT_SHARE) return undefined;
            if (sinceReminder !== null && sinceReminder < every) return undefined;
            sinceReminder = 0;
            const name = LANGUAGE_NAMES[language];
            return `The person's latest message in this conversation is written in ${name}, and this tool result is not. `
                + `Unless they asked for another response language, the progress updates and the final report they read are in ${name}.`;
        },
    };
}
