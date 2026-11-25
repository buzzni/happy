import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { parsePiiChildLaunch } from './piiChildBootstrap';

const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9._-]+$/);
export const STANDALONE_LAUNCH_ENV = 'HAPPY_STANDALONE_LAUNCH_V1';
export const launchBootstrapSchema = z.object({ version: z.literal(1), instanceId: id, launchId: id,
  port: z.number().int().min(1).max(65535), secret: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type StandaloneLaunchBootstrap = z.infer<typeof launchBootstrapSchema>;
/** Consume before any command starts subprocesses. Never include the rejected value in an error. */
export function consumeStandaloneLaunchBootstrap(env: NodeJS.ProcessEnv): StandaloneLaunchBootstrap | undefined {
  const raw = env[STANDALONE_LAUNCH_ENV]; delete env[STANDALONE_LAUNCH_ENV];
  if (raw === undefined) return undefined;
  try {
    if (raw.length > 1024) throw new Error();
    return launchBootstrapSchema.parse(JSON.parse(raw));
  } catch { throw new Error('Invalid standalone launch bootstrap'); }
}
/** The only non-session child the Windows runtime launches: one protected generation inside its own Job. */
export const PII_ONE_SHOT_COMMAND = 'pii-one-shot';
export const piiOneShotRequestSchema = z.object({ version: z.literal(1), cwd: z.string().min(1).max(4096),
  prompt: z.string().min(1).max(512 * 1024), model: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  timeoutMs: z.number().int().min(1).max(120_000) }).strict();
export type PiiOneShotRequest = z.infer<typeof piiOneShotRequestSchema>;
export const piiOneShotResultSchema = z.union([
  z.object({ ok: z.literal(true), text: z.string().min(1).max(262_144) }).strict(),
  z.object({ ok: z.literal(false), code: z.enum(['invalid-request', 'generation-failed', 'cancelled', 'timeout', 'cleanup-unconfirmed']) }).strict(),
]);
const drainCommands = [
  z.object({ type: z.literal('drain'), nonce: id, sessionBudgetMs: z.number().finite().positive().max(30000),
    releaseBudgetMs: z.number().finite().positive().max(10000) }).strict(),
  z.object({ type: z.literal('release'), nonce: id }).strict(),
  z.object({ type: z.literal('ack'), nonce: id }).strict(),
  z.object({ type: z.literal('abandon'), nonce: id }).strict(),
] as const;
/** The drain protocol alone, for channels that never carry protected one-shot frames (workspace context control). */
export const drainCommandSchema = z.discriminatedUnion('type', [...drainCommands]);
export const launchCommandSchema = z.discriminatedUnion('type', [
  ...drainCommands,
  z.object({ type: z.literal('pii-one-shot-verified'), nonce: id, ok: z.boolean() }).strict(),
  // The child exits successfully only after this: its result is then settled before the Job can be empty.
  z.object({ type: z.literal('pii-one-shot-received') }).strict(),
]);
const drainReplies = [
  z.object({ type: z.literal('ready'), instanceId: id, launchId: id }).strict(),
  z.object({ type: z.literal('receipt'), nonce: id, launchId: id, stored: z.boolean(),
    ownership: z.enum(['none', 'held', 'unknown']), reason: z.string().max(128).nullable() }).strict(),
  z.object({ type: z.literal('intent'), nonce: id, launchId: id }).strict(),
  z.object({ type: z.literal('outcome'), nonce: id, launchId: id, decision: z.enum(['none', 'confirmed', 'blocked']) }).strict(),
] as const;
export const drainReplySchema = z.discriminatedUnion('type', [...drainReplies]);
export const launchReplySchema = z.discriminatedUnion('type', [
  ...drainReplies,
  z.object({ type: z.literal('pii-one-shot-verify'), nonce: id, launchId: id }).strict(),
  z.object({ type: z.literal('pii-one-shot-result'), launchId: id, result: piiOneShotResultSchema }).strict(),
]);

/** The runtimes that implement the session drain; nothing else may run in the Windows standalone runtime. */
export const STANDALONE_DRAIN_PROVIDERS = ['codex', 'claude', 'opencode', 'grok'] as const;
export type StandaloneDrainProvider = typeof STANDALONE_DRAIN_PROVIDERS[number];
/** The provider a Happy CLI invocation runs, as the daemon spawns it; opencode runs over ACP (`acp opencode`). */
export function standaloneDrainProviderForArgs(args: readonly string[]): StandaloneDrainProvider | undefined {
  const [command, agent] = args;
  if (command === 'acp') return agent === 'opencode' ? 'opencode' : undefined;
  return command === 'codex' || command === 'claude' || command === 'grok' ? command : undefined;
}
// index.ts captures before loading provider modules with import-time side effects.
let entryBootstrap: StandaloneLaunchBootstrap | undefined;
export function captureStandaloneLaunchBootstrap(env: NodeJS.ProcessEnv, args: readonly string[]): void {
  entryBootstrap = consumeStandaloneLaunchBootstrap(env);
  if (entryBootstrap && !standaloneDrainProviderForArgs(args) && !(args.length === 1 && args[0] === PII_ONE_SHOT_COMMAND)) {
    entryBootstrap = undefined; throw new Error('Standalone launch requires a drainable agent');
  }
}
export function takeStandaloneLaunchBootstrap(env: NodeJS.ProcessEnv): StandaloneLaunchBootstrap | undefined {
  const bootstrap = entryBootstrap ?? consumeStandaloneLaunchBootstrap(env);
  entryBootstrap = undefined;
  return bootstrap;
}

export function launchAuthProof(config: StandaloneLaunchBootstrap, side: 'client' | 'server', nonce: string): string {
  return createHmac('sha256', Buffer.from(config.secret, 'hex'))
    .update(JSON.stringify([1, side, config.instanceId, config.launchId, config.port, nonce])).digest('hex');
}
export function equalLaunchProof(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual)
    && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}
export const launchAuthenticationSchema = z.object({ type: z.literal('authenticated'),
  nonce: z.string().regex(/^[a-f0-9]{64}$/), proof: z.string().regex(/^[a-f0-9]{64}$/),
  piiLaunch: z.unknown().optional(), piiProof: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  piiOneShot: z.unknown().optional(), piiOneShotProof: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().refine(value => (value.piiLaunch === undefined) === (value.piiProof === undefined)
  && (value.piiOneShot === undefined) === (value.piiOneShotProof === undefined)
  && (value.piiLaunch === undefined || value.piiOneShot === undefined));
/** Separate domain binds private contents to this launch, server and client nonce. */
export function launchPiiProof(config: StandaloneLaunchBootstrap, nonce: string, input: unknown): string {
  const payload = parsePiiChildLaunch(input);
  return createHmac('sha256', Buffer.from(config.secret, 'hex'))
    .update(JSON.stringify(['saycode-pii-launch/v1', config.instanceId, config.launchId, config.port, nonce, payload])).digest('hex');
}
/** Separate domain: a one-shot prompt can only be accepted by the launch, server and nonce it was issued for. */
export function launchPiiOneShotProof(config: StandaloneLaunchBootstrap, nonce: string, input: unknown): string {
  const payload = piiOneShotRequestSchema.parse(input);
  return createHmac('sha256', Buffer.from(config.secret, 'hex'))
    .update(JSON.stringify(['saycode-pii-one-shot/v1', config.instanceId, config.launchId, config.port, nonce, payload])).digest('hex');
}
