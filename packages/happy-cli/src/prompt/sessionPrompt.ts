import { createHash } from 'node:crypto';
import type { UserMessage } from '@/api/types';

export const SESSION_PROMPT_ERROR = 'Could not restore conversation instructions. Please resend your message.';

/** One verified seed per session. A reference always names a durable earlier row, never "the last prompt". */
export class SessionPrompt {
    private cached?: { seq: number; sha256: string; text: string };

    async resolve(
        message: UserMessage,
        read: (seq: number) => Promise<UserMessage | undefined>,
        confirm: (receipt: string) => void,
    ): Promise<string | undefined> {
        const profile = message.meta?.sessionPrompt;
        if (profile === undefined) return undefined;
        if (profile === null) throw new Error('Malformed session prompt');
        const { sha256 } = profile;
        const seq = profile.seq ?? message.serverSeq;
        let seed = profile;
        if (profile.seq !== undefined) {
            if (message.serverSeq === undefined || profile.seq >= message.serverSeq) throw new Error('Invalid session prompt reference');
            if (this.cached?.seq === profile.seq && this.cached.sha256 === sha256) return this.cached.text;
            const row = await read(profile.seq);
            if (row?.serverSeq !== profile.seq || !row.meta?.sessionPrompt) throw new Error('Missing session prompt');
            seed = row.meta.sessionPrompt;
        }
        if (seed.seq !== undefined || seed.text === undefined || seed.sha256 !== sha256
            || createHash('sha256').update(seed.text).digest('hex') !== sha256) {
            throw new Error('Invalid session prompt');
        }
        if (seq && Number.isSafeInteger(seq) && seq > 0) {
            this.cached = { seq, sha256, text: seed.text };
            confirm(`v1:${seq}:${sha256}`);
        }
        return seed.text;
    }
}
