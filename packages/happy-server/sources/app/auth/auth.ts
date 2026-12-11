import { enterpriseRelayEnabled, isRelayBindingActive, isRelayBindingActiveOrUnavailable, parseRelayBinding, RelayAuthorizationUnavailable, type RelayBinding } from "@/app/auth/enterpriseRelayAccess";
import * as privacyKit from "privacy-kit";
import { log } from "@/utils/log";
import type { Principal, SessionScopedTokenIssuer } from "@/app/auth/sessionScopedToken";
import { createWorkMachineExecutionTokenIssuer } from "@/app/auth/workMachineExecutionToken";
import {
    BROWSER_SYNC_MAX_TTL_MS,
    createBrowserSyncTokenIssuer,
    type BrowserSyncTokenIssuer,
} from "@/app/auth/browserSyncToken";

/** Cache entries expire after 24 hours */
const TOKEN_CACHE_TTL = 24 * 60 * 60 * 1000;
/** Hard cap to prevent unbounded growth */
const MAX_CACHE_SIZE = 10_000;
/** Run cleanup every 10 minutes */
const CLEANUP_INTERVAL = 10 * 60 * 1000;

interface TokenCacheEntry {
    userId: string;
    extras?: any;
    relayBinding?: RelayBinding;
    cachedAt: number;
}

interface AuthTokens {
    generator: Awaited<ReturnType<typeof privacyKit.createPersistentTokenGenerator>>;
    verifier: Awaited<ReturnType<typeof privacyKit.createPersistentTokenVerifier>>;
    githubVerifier: Awaited<ReturnType<typeof privacyKit.createEphemeralTokenVerifier>>;
    githubGenerator: Awaited<ReturnType<typeof privacyKit.createEphemeralTokenGenerator>>;
}

class AuthModule {
    private tokenCache = new Map<string, TokenCacheEntry>();
    /**
     * The browser sync credential issuer.
     *
     * Not behind managed control: a browser needs this wherever the server
     * runs, and the seed it derives from is the one account tokens already
     * use. See `browserSyncToken.ts` for why browsers stopped carrying the
     * account bearer.
     */
    private browserSync: BrowserSyncTokenIssuer | null = null;

    /** The socket handshake verifies with this directly. */
    get browserSyncIssuer(): BrowserSyncTokenIssuer | null {
        return this.browserSync;
    }
    private workMachineExecution: Awaited<ReturnType<typeof createWorkMachineExecutionTokenIssuer>> | null = null;
    get workMachineExecutionIssuer() {
        return enterpriseRelayEnabled() ? null : this.workMachineExecution;
    }
    private tokens: AuthTokens | null = null;
    private cleanupTimer: ReturnType<typeof setInterval> | null = null;

    async init(): Promise<void> {
        if (this.tokens) {
            return; // Already initialized
        }

        log({ module: 'auth' }, 'Initializing auth module...');

        const generator = await privacyKit.createPersistentTokenGenerator({
            service: 'handy',
            seed: process.env.HANDY_MASTER_SECRET!
        });


        const verifier = await privacyKit.createPersistentTokenVerifier({
            service: 'handy',
            publicKey: Uint8Array.from(generator.publicKey)
        });

        const githubGenerator = await privacyKit.createEphemeralTokenGenerator({
            service: 'github-happy',
            seed: process.env.HANDY_MASTER_SECRET!,
            ttl: 5 * 60 * 1000 // 5 minutes
        });

        const githubVerifier = await privacyKit.createEphemeralTokenVerifier({
            service: 'github-happy',
            publicKey: Uint8Array.from(githubGenerator.publicKey),
        });


        this.workMachineExecution = await createWorkMachineExecutionTokenIssuer(process.env.HANDY_MASTER_SECRET!);
        this.tokens = { generator, verifier, githubVerifier, githubGenerator };
        const browserSync = await createBrowserSyncTokenIssuer({
            seed: process.env.HANDY_MASTER_SECRET!,
        });

        this.browserSync = enterpriseRelayEnabled() ? {
            mint: browserSync.mint,
            async verify(token, now) {
                const verified = await browserSync.verify(token, now);
                if (verified.ok && !await isRelayBindingActive(verified.claims.accountId, verified.claims.relayBinding)) {
                    return { ok: false, reason: 'malformed' };
                }
                return verified;
            },
        } : browserSync;

        // Start periodic cleanup of expired cache entries
        this.cleanupTimer = setInterval(() => this.cleanup(), CLEANUP_INTERVAL);

        log({ module: 'auth' }, 'Auth module initialized');
    }
    
    async createToken(userId: string, extras?: any, relayBinding?: RelayBinding): Promise<string> {
        if (!this.tokens) {
            throw new Error('Auth module not initialized');
        }
        
        const payload: any = { user: userId };
        if (extras) {
            payload.extras = extras;
        }
        
        if (enterpriseRelayEnabled()) {
            if (!await isRelayBindingActive(userId, relayBinding)) throw new Error('Relay access denied');
            payload.extras = { ...extras, relayBinding };
        }
        const token = await this.tokens.generator.new(payload);
        
        // Cache the token immediately
        this.tokenCache.set(token, {
            userId,
            extras,
            ...(relayBinding && { relayBinding }),
            cachedAt: Date.now()
        });
        
        return token;
    }
    
    async verifyToken(token: string): Promise<{ userId: string; extras?: any; relayBinding?: RelayBinding } | null> {
        // Check cache first (with TTL)
        const cached = this.tokenCache.get(token);
        if (cached) {
            if (Date.now() - cached.cachedAt > TOKEN_CACHE_TTL) {
                this.tokenCache.delete(token);
            } else {
                if (enterpriseRelayEnabled() && !await isRelayBindingActiveOrUnavailable(cached.userId, cached.relayBinding)) return null;
                return {
                    userId: cached.userId,
                    extras: cached.extras,
                    ...(cached.relayBinding && { relayBinding: cached.relayBinding }),
                };
            }
        }
        
        // Cache miss - verify token
        if (!this.tokens) {
            throw new Error('Auth module not initialized');
        }
        
        try {
            const verified = await this.tokens.verifier.verify(token);
            if (!verified) {
                return null;
            }
            
            const userId = verified.user as string;
            const extras = verified.extras;
            const relayBinding = enterpriseRelayEnabled() ? parseRelayBinding(extras?.relayBinding) : undefined;
            if (enterpriseRelayEnabled() && !await isRelayBindingActiveOrUnavailable(userId, relayBinding)) return null;
            
            // Evict oldest entries if cache is at capacity
            if (this.tokenCache.size >= MAX_CACHE_SIZE) {
                const oldest = [...this.tokenCache.entries()]
                    .sort((a, b) => a[1].cachedAt - b[1].cachedAt)
                    .slice(0, Math.floor(MAX_CACHE_SIZE * 0.2));
                for (const [key] of oldest) {
                    this.tokenCache.delete(key);
                }
            }

            this.tokenCache.set(token, {
                userId,
                extras,
                ...(relayBinding && { relayBinding }),
                cachedAt: Date.now()
            });
            
            return { userId, extras, ...(relayBinding && { relayBinding }) };
            
        } catch (error) {
            if (error instanceof RelayAuthorizationUnavailable) throw error;
            log({ module: 'auth', level: 'error' }, `Token verification failed: ${error}`);
            return null;
        }
    }
    
    /**
     * Resolves a bearer into one of the two principal kinds.
     *
     * The account verifier runs first and unchanged, so every existing BYOS
     * path behaves exactly as before. Only a bearer it rejects is offered to
     * the scoped issuer, and a scoped result is never folded into the account
     * shape — the caller has to decide what a managed session may do.
     *
     * With no issuer configured the scoped kind does not exist at all: that is
     * the default, and it is what keeps this off until a control plane is
     * actually wired.
     */
    async resolvePrincipal(
        token: string,
        options: { scopedIssuer?: Pick<SessionScopedTokenIssuer, 'verify'>; now?: number } = {},
    ): Promise<Principal | null> {
        const account = await this.verifyToken(token);
        if (account) {
            return {
                kind: 'account',
                accountId: account.userId,
                ...(account.extras !== undefined ? { extras: account.extras } : {}),
                ...(account.relayBinding && { relayBinding: account.relayBinding }),
            };
        }
        if (enterpriseRelayEnabled() || !options.scopedIssuer) return null;

        const scoped = await options.scopedIssuer.verify(token, options.now ?? Date.now());
        return scoped.ok ? { kind: 'managed-session', claims: scoped.claims } : null;
    }

    invalidateUserTokens(userId: string): void {
        // Remove all tokens for a specific user
        // This is expensive but rarely needed
        for (const [token, entry] of this.tokenCache.entries()) {
            if (entry.userId === userId) {
                this.tokenCache.delete(token);
            }
        }
        
        log({ module: 'auth' }, `Invalidated tokens for user: ${userId}`);
    }
    
    invalidateToken(token: string): void {
        this.tokenCache.delete(token);
    }
    
    getCacheStats(): { size: number; oldestEntry: number | null } {
        if (this.tokenCache.size === 0) {
            return { size: 0, oldestEntry: null };
        }
        
        let oldest = Date.now();
        for (const entry of this.tokenCache.values()) {
            if (entry.cachedAt < oldest) {
                oldest = entry.cachedAt;
            }
        }
        
        return {
            size: this.tokenCache.size,
            oldestEntry: oldest
        };
    }
    
    /**
     * Mint a browser's sync credential.
     *
     * `ttlMs` is capped by the issuer, not here — a caller asking for longer
     * gets a refusal rather than a silently shortened credential, because a
     * credential that lives a different length than the caller believes is how
     * a logout appears to work and does not.
     */
    async createBrowserSyncToken(
        accountId: string,
        now: number,
        ttlMs: number = BROWSER_SYNC_MAX_TTL_MS,
        workMachineIngress = false,
        relayBinding?: RelayBinding,
    ): Promise<{ token: string; expiresAt: number } | null> {
        if (!this.browserSync) {
            throw new Error('Auth module not initialized');
        }
        const expiresAt = now + ttlMs;
        const minted = await this.browserSync.mint({
            v: 1, accountId, expiresAt, ...(workMachineIngress ? { workMachineIngress: true } : {}),
            ...(relayBinding && { relayBinding }),
        }, now);
        if (!minted.ok) {
            log({ module: 'auth', level: 'error' }, `Browser sync mint refused: ${minted.reason}`);
            return null;
        }
        // 서명 안의 만료를 그대로 돌려준다 — 따로 계산하면 광고한 값과 서명된
        // 값이 갈라질 수 있고, 그 차이는 만료 뒤에야 드러난다.
        return { token: minted.token, expiresAt };
    }

    async createGithubToken(userId: string): Promise<string> {
        if (!this.tokens) {
            throw new Error('Auth module not initialized');
        }
        
        const payload = { user: userId, purpose: 'github-oauth' };
        const token = await this.tokens.githubGenerator.new(payload);
        
        return token;
    }

    async verifyGithubToken(token: string): Promise<{ userId: string } | null> {
        if (enterpriseRelayEnabled()) return null;
        if (!this.tokens) {
            throw new Error('Auth module not initialized');
        }
        
        try {
            const verified = await this.tokens.githubVerifier.verify(token);
            if (!verified) {
                return null;
            }
            
            return { userId: verified.user as string };
        } catch (error) {
            log({ module: 'auth', level: 'error' }, `GitHub token verification failed: ${error}`);
            return null;
        }
    }

    /** Remove expired entries from the cache */
    cleanup(): void {
        const now = Date.now();
        let removed = 0;
        for (const [token, entry] of this.tokenCache.entries()) {
            if (now - entry.cachedAt > TOKEN_CACHE_TTL) {
                this.tokenCache.delete(token);
                removed++;
            }
        }
        if (removed > 0) {
            log({ module: 'auth' }, `Token cache cleanup: removed ${removed}, remaining ${this.tokenCache.size}`);
        }
    }
}

// Global instance
export const auth = new AuthModule();
