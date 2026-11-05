/** The mobile/web client may display protected sessions, but cannot execute or forward them to voice.
 * Missing flags are legacy ordinary sessions while capability opt-in remains disabled.
 * A missing session itself is never sufficient evidence to send its content.
 */
export function canUseSessionOnMobile(session: { piiProtection?: boolean; piiMode?: string } | null | undefined): boolean {
    return !!session && (session.piiProtection === false || session.piiProtection === undefined)
        && (session.piiMode === undefined || session.piiMode === 'none');
}
export function assertSessionUsableOnMobile(session: { piiProtection?: boolean; piiMode?: string } | null | undefined): void {
    if (!canUseSessionOnMobile(session)) throw new Error('pii-protection-mobile-read-only');
}
