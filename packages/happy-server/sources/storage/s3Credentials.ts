/**
 * How the S3 clients authenticate.
 *
 * Two sources, in this order:
 *
 * 1. Static keys (`S3_ACCESS_KEY` / `S3_SECRET_KEY`), when both are non-empty.
 *    This is what every deployment used so far, and it stays first so that
 *    annotating a ServiceAccount for IRSA changes nothing until the keys are
 *    actually removed from the environment.
 * 2. Web identity (IRSA): `AWS_WEB_IDENTITY_TOKEN_FILE` + `AWS_ROLE_ARN`, as
 *    injected by the EKS pod identity webhook. Temporary credentials from
 *    `AssumeRoleWithWebIdentity`, refreshed before they expire.
 *
 * With neither, the clients are built exactly as before (empty keys, i.e.
 * anonymous) so a misconfigured deployment fails the same way it always did.
 */
import type { ClientOptions } from 'minio';
import { IamAwsProvider } from 'minio/dist/esm/IamAwsProvider.mjs';
import type { Credentials } from 'minio/dist/esm/Credentials.mjs';

/**
 * Refresh credentials once fewer than this many milliseconds remain.
 *
 * Presigned URLs are signed with whatever credentials the client holds at
 * signing time and stop working when those credentials expire, whatever
 * `X-Amz-Expires` says. Attachment URLs live 15 minutes, so credentials must
 * have at least that much left when they sign one. The SDK's own provider
 * only refreshes 10 seconds before expiry.
 */
export const S3_CREDENTIAL_REFRESH_MARGIN_MS = 20 * 60 * 1000;

/**
 * Below this much remaining lifetime a failed refresh is an error; above it,
 * the still-valid credentials keep serving while the next call retries.
 */
const STALE_FALLBACK_MIN_MS = 60 * 1000;
// Keep a minute of headroom beyond the 15-minute attachment URL lifetime.
const BACKGROUND_REFRESH_MIN_MS = 16 * 60 * 1000;

/** The SDK provider's private members this subclass relies on. */
type IamAwsProviderInternals = {
    fetchCredentials(): Promise<Credentials>;
    accessExpiresAt: string;
};

/**
 * `IamAwsProvider` with a refresh margin long enough for presigned URLs, and
 * one STS call at a time however many requests are waiting for credentials.
 */
export class EarlyRefreshIamAwsProvider extends IamAwsProvider {
    private current: Credentials | null = null;
    private currentExpiresAtMs = 0;
    private inflight: Promise<Credentials> | null = null;

    constructor(
        private readonly refreshMarginMs: number = S3_CREDENTIAL_REFRESH_MARGIN_MS,
        private readonly now: () => number = Date.now,
    ) {
        super({});
    }

    override async getCredentials(): Promise<Credentials> {
        if (this.current && this.now() + this.refreshMarginMs < this.currentExpiresAtMs) {
            return this.current;
        }
        if (!this.inflight) {
            this.inflight = this.refresh().finally(() => {
                this.inflight = null;
            });
            // Observe a background failure once per refresh. Foreground callers still await
            // the original promise, and the next request can retry after finally runs.
            void this.inflight.catch(() => {});
        }
        if (this.current && this.now() + BACKGROUND_REFRESH_MIN_MS < this.currentExpiresAtMs) {
            return this.current;
        }
        try {
            return await this.inflight;
        } catch (err) {
            if (this.current && this.now() + STALE_FALLBACK_MIN_MS < this.currentExpiresAtMs) {
                return this.current;
            }
            throw err;
        }
    }

    private async refresh(): Promise<Credentials> {
        const sdk = this as unknown as IamAwsProviderInternals;
        const credentials = await sdk.fetchCredentials();
        const expiresAtMs = Date.parse(sdk.accessExpiresAt);
        this.current = credentials;
        // No parseable expiry: treat as already due, so the next call refreshes.
        this.currentExpiresAtMs = Number.isFinite(expiresAtMs) ? expiresAtMs : 0;
        return credentials;
    }
}

export type S3CredentialMode = 'static' | 'web-identity' | 'none';

export type S3CredentialOptions = Pick<ClientOptions, 'accessKey' | 'secretKey' | 'credentialsProvider'>;

export function s3CredentialMode(env: NodeJS.ProcessEnv = process.env): S3CredentialMode {
    if (env.S3_ACCESS_KEY?.trim() && env.S3_SECRET_KEY?.trim()) return 'static';
    if (env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim() && env.AWS_ROLE_ARN?.trim()) return 'web-identity';
    return 'none';
}

/**
 * Credential options for a minio `Client`. Pass the same `provider` to every
 * client of a process so they share one set of temporary credentials.
 */
export function s3CredentialOptions(
    env: NodeJS.ProcessEnv = process.env,
    provider: () => EarlyRefreshIamAwsProvider = () => new EarlyRefreshIamAwsProvider(),
): S3CredentialOptions {
    switch (s3CredentialMode(env)) {
        case 'static':
            return { accessKey: env.S3_ACCESS_KEY!, secretKey: env.S3_SECRET_KEY! };
        case 'web-identity':
            // The SDK types the option with its CommonJS class; at runtime this
            // server loads the ESM build, whose client uses this very class.
            return { credentialsProvider: provider() as unknown as ClientOptions['credentialsProvider'] };
        case 'none':
            return { accessKey: env.S3_ACCESS_KEY ?? '', secretKey: env.S3_SECRET_KEY ?? '' };
    }
}
