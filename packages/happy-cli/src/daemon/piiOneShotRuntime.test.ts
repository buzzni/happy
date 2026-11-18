import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiiLaunchFence } from './piiLaunchFence';
import { createDaemonPiiOneShotRuntime, type DaemonPiiOneShotOptions } from './piiOneShotRuntime';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture() {
    const root = await mkdtemp(join(tmpdir(), 'pii-one-shot-runtime-')); roots.push(root);
    const directory = join(root, 'work'); await mkdir(directory);
    const fence = new PiiLaunchFence(join(root, 'fence'));
    await fence.record({ projectId: 'protected', directory, changeId: '1', piiMode: 'host-masking', sessionIds: ['owned'] });
    const synchronize = vi.fn(async () => {}); fence.setSynchronizer(synchronize);
    const authority = { personalSelected: false, oneShotPolicyCompatible: true, launch: { version: 1 as const, mode: 'host-masking' as const,
        projectId: 'protected', sessionId: 'owned', providerId: 'claude:owned', agent: 'claude' as const,
        directory, stateRoot: join(root, 'pii'), state: 'resume' as const } };
    const resolve = vi.fn(async () => authority);
    const selected = { CLAUDE_CODE_OAUTH_TOKEN: 'selected-fixture-only' };
    const sessionEnvironment = vi.fn(async () => selected);
    const launchSession = vi.fn(async (_env, work: () => Promise<unknown>) => work());
    const execute = vi.fn(async (_input: Parameters<NonNullable<DaemonPiiOneShotOptions['execute']>>[0]) => ({ ok: true as const, text: 'restored result' }));
    let ready = true;
    const input: DaemonPiiOneShotOptions = { platform: 'linux', environment: { PATH: '/fixture', ANTHROPIC_API_KEY: 'inherited-must-not-spend' },
        ready: () => ready, resolve, fence, credentials: { sessionEnvironment, launchSession: launchSession as DaemonPiiOneShotOptions['credentials']['launchSession'] }, execute };
    const scope = { projectId: 'protected', cwd: directory, sessionId: 'owned', confirmedReceipt: { opaque: 'fixture-proof' } };
    const request = { ...scope, runId: 'run1', prompt: 'synthetic-fixture', model: 'haiku' };
    return { root, directory, fence, synchronize, authority, resolve, selected, sessionEnvironment, launchSession,
        execute, input, scope, request, stop: () => { ready = false; } };
}
describe('daemon protected one-shot authority and credentials', () => {
    it('requires a fresh owned scope, synchronizes folders, and launches under the selected credential lock', async () => {
        const f = await fixture(), runtime = createDaemonPiiOneShotRuntime(f.input);
        expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
        expect(f.resolve).toHaveBeenCalledWith('owned', f.scope.confirmedReceipt);
        expect(f.synchronize).toHaveBeenCalledOnce();
        expect(f.launchSession).toHaveBeenCalledWith(f.selected, expect.any(Function));
        expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ cwd: f.directory, prompt: 'synthetic-fixture',
            environment: expect.objectContaining({ CLAUDE_CODE_OAUTH_TOKEN: 'selected-fixture-only' }) }));
        expect(f.execute.mock.calls[0][0].environment.ANTHROPIC_API_KEY).toBeUndefined();
    });
    it('never accepts a project-only claim or descriptor supplied by an RPC caller', async () => {
        const f = await fixture(), runtime = createDaemonPiiOneShotRuntime(f.input);
        expect(await runtime.capabilities({ projectId: 'protected', cwd: f.directory })).toEqual({ piiOneShotV1: false });
        expect(await runtime.generate({ ...f.request, launch: f.authority.launch })).toEqual({ ok: false, code: 'invalid-request' });
        expect(f.resolve).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled();
    });
    it.each(['wrong-project', 'wrong-session', 'wrong-folder', 'personal', 'org-bundle-unproven', 'zai-default', 'custom-headers', 'codex', 'missing-auth', 'policy-mismatch', 'not-ready', 'windows', 'mandatory', 'project-policy', 'alternate-provider', 'managed', 'sync-failed'])('refuses %s without a model invocation', async reason => {
        const f = await fixture();
        let request = f.request;
        const input = { ...f.input };
        if (reason === 'wrong-project') request = { ...request, projectId: 'other' };
        if (reason === 'wrong-session') f.resolve.mockResolvedValue({ ...f.authority, launch: { ...f.authority.launch, sessionId: 'other' } });
        if (reason === 'wrong-folder') request = { ...request, cwd: f.root };
        if (reason === 'personal') f.resolve.mockResolvedValue({ ...f.authority, personalSelected: true });
        if (reason === 'org-bundle-unproven') f.resolve.mockResolvedValue({ ...f.authority, authSelection: 'org-bundle' } as typeof f.authority);
        // A trial Z.AI lease is the daemon default too, but its token must never be sent to the Anthropic upstream.
        if (reason === 'zai-default') f.sessionEnvironment.mockResolvedValue({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'zai-fixture-only' } as unknown as typeof f.selected);
        if (reason === 'custom-headers') f.sessionEnvironment.mockResolvedValue({ ...f.selected, ANTHROPIC_CUSTOM_HEADERS: 'x: y' } as unknown as typeof f.selected);
        if (reason === 'codex') f.resolve.mockResolvedValue({ ...f.authority, launch: { ...f.authority.launch, agent: 'codex' } } as unknown as typeof f.authority);
        if (reason === 'missing-auth') f.sessionEnvironment.mockResolvedValue({} as typeof f.selected);
        if (reason === 'policy-mismatch') f.resolve.mockResolvedValue({ ...f.authority, oneShotPolicyCompatible: false });
        if (reason === 'not-ready') f.stop();
        if (reason === 'windows') input.platform = 'win32';
        if (reason === 'mandatory') input.environment = { ...input.environment, HAPPY_SANDBOX_POLICY_MODE: 'mandatory' } as typeof input.environment;
        if (reason === 'project-policy') input.environment = { ...input.environment, HAPPY_PROJECT_SANDBOX_CONFIG: '{"policyMode":"mandatory"}' };
        if (reason === 'alternate-provider') input.environment = { ...input.environment, CLAUDE_CODE_USE_BEDROCK: '1' };
        if (reason === 'managed') input.managed = true;
        if (reason === 'sync-failed') f.synchronize.mockRejectedValue(new Error('private sync error'));
        const runtime = createDaemonPiiOneShotRuntime(input);
        const { projectId, cwd, sessionId, confirmedReceipt } = request;
        expect(await runtime.capabilities({ projectId, cwd, sessionId, confirmedReceipt })).toEqual({ piiOneShotV1: false });
        expect((await runtime.generate(request)).ok).toBe(false);
        expect(f.execute).not.toHaveBeenCalled();
    });
    it('spends an explicit organisation selection only with the daemon\'s positive applied-source proof', async () => {
        const f = await fixture(), authority = { ...f.authority, authSelection: 'org-bundle' as const };
        f.resolve.mockResolvedValue(authority);
        const organisation = { CLAUDE_CODE_OAUTH_TOKEN: 'org-fixture-only', HAPPY_AI_AUTH_SOURCE: 'org-bundle' };
        f.sessionEnvironment.mockResolvedValue(organisation as unknown as typeof f.selected);
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
        expect(f.sessionEnvironment).toHaveBeenCalledWith('claude', { kind: 'org-bundle' });
        expect(f.launchSession).toHaveBeenCalledWith(organisation, expect.any(Function));
        expect(f.execute.mock.calls[0][0].environment.CLAUDE_CODE_OAUTH_TOKEN).toBe('org-fixture-only');
    });
    it('refuses a later organisation selection change before the model request', async () => {
        const f = await fixture(), authority = { ...f.authority, authSelection: 'org-bundle' as const };
        f.resolve.mockResolvedValue(authority);
        f.sessionEnvironment.mockResolvedValue({ CLAUDE_CODE_OAUTH_TOKEN: 'org-fixture-only', HAPPY_AI_AUTH_SOURCE: 'org-bundle' } as unknown as typeof f.selected);
        f.execute.mockImplementation(async input => {
            f.resolve.mockResolvedValue(f.authority); // Selection no longer matches the one that chose the credential.
            await input.beforeModelRequest!();
            return { ok: true, text: 'must-not-return' };
        });
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect((await runtime.generate(f.request)).ok).toBe(false);
    });
    it('never looks up a substitute for an explicit personal Claude selection', async () => {
        const f = await fixture(); f.resolve.mockResolvedValue({ ...f.authority, personalSelected: true, authSelection: 'machine-personal' } as typeof f.authority);
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect((await runtime.generate(f.request)).ok).toBe(false);
        expect(f.sessionEnvironment).not.toHaveBeenCalled(); expect(f.execute).not.toHaveBeenCalled();
    });
    describe('explicit personal Claude selection', () => {
        const login = { accountRef: 'a'.repeat(64), accessToken: 'sk-ant-oat01-synthetic-personal', expiresAt: Date.now() + 3_600_000 };
        const personal = { CLAUDE_CODE_OAUTH_TOKEN: login.accessToken, HAPPY_AI_AUTH_SOURCE: 'personal-subscription', HAPPY_AI_AUTH_PERSONAL_EXPIRES_AT: String(login.expiresAt) };
        async function personalFixture() {
            const f = await fixture();
            f.resolve.mockResolvedValue({ ...f.authority, personalSelected: true, authSelection: 'machine-personal' } as typeof f.authority);
            let current = login;
            const environments = new WeakSet<object>();
            f.sessionEnvironment.mockImplementation((async () => { const environment = { ...personal, CLAUDE_CODE_OAUTH_TOKEN: current.accessToken };
                environments.add(environment); return environment; }) as never);
            const proven = new WeakMap<object, typeof login>();
            const personalCredential = vi.fn((environment: Record<string, string>) => {
                if (!environments.has(environment)) return undefined;
                if (!proven.has(environment)) proven.set(environment, { ...current });
                return { ...proven.get(environment)! };
            });
            const recheckPersonal = vi.fn(async (environment: Record<string, string>) => {
                const bound = proven.get(environment); return !!bound && bound.accessToken === current.accessToken && bound.accountRef === current.accountRef;
            });
            return { ...f, personalCredential, recheckPersonal, replace: (next: typeof login) => { current = next; },
                input: { ...f.input, credentials: { ...f.input.credentials, personalCredential, recheckPersonal } } };
        }
        it('spends it only with the runtime proof and keeps the token in gateway custody, never in the provider environment', async () => {
            const f = await personalFixture(), runtime = createDaemonPiiOneShotRuntime(f.input);
            expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: true });
            expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
            expect(f.sessionEnvironment).toHaveBeenCalledWith('claude', { kind: 'machine-personal' });
            expect(f.sessionEnvironment).not.toHaveBeenCalledWith('claude');
            const call = f.execute.mock.calls[0][0];
            expect(call.selectedOAuth).toEqual({ accessToken: login.accessToken, expiresAt: login.expiresAt });
            expect(JSON.stringify(call.environment)).not.toContain(login.accessToken);
        });
        it('refuses when the proven login changes before the model request', async () => {
            const f = await personalFixture();
            f.execute.mockImplementation(async input => { f.replace({ ...login, accessToken: 'sk-ant-oat01-replaced' }); await input.beforeModelRequest!(); return { ok: true, text: 'must-not-return' }; });
            expect((await createDaemonPiiOneShotRuntime(f.input).generate(f.request)).ok).toBe(false);
        });
        it('runs under Linux mandatory policy inside the UID launcher with only a placeholder crossing the boundary', async () => {
            const f = await personalFixture(), mandatoryIsolation = { available: vi.fn(async () => true), prepare: vi.fn() };
            const runtime = createDaemonPiiOneShotRuntime({ ...f.input, policyMode: () => 'mandatory', mandatoryIsolation });
            expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
            const call = f.execute.mock.calls[0][0];
            expect(call.isolation).toBe(mandatoryIsolation.prepare);
            expect(call.selectedOAuth).toEqual({ accessToken: login.accessToken, expiresAt: login.expiresAt });
            expect(JSON.stringify(call.environment)).not.toContain(login.accessToken);
            expect(call.environment.HTTPS_PROXY).toBe('http://127.0.0.1:3128');
        });
        it.each(['unproven', 'no-custody', 'windows'])('refuses a %s personal selection without substituting another credential', async reason => {
            const f = await personalFixture();
            let input: DaemonPiiOneShotOptions = f.input;
            if (reason === 'unproven') f.sessionEnvironment.mockResolvedValue({} as typeof f.selected);
            if (reason === 'no-custody') input = { ...input, credentials: { ...f.input.credentials, personalCredential: undefined, recheckPersonal: undefined } };
            if (reason === 'windows') input = { ...input, platform: 'win32', windowsExecute: vi.fn(async () => ({ ok: true as const, text: 'must-not-run' })) };
            const runtime = createDaemonPiiOneShotRuntime(input);
            expect((await runtime.generate(f.request)).ok).toBe(false);
            expect(f.execute).not.toHaveBeenCalled();
            expect(f.sessionEnvironment).not.toHaveBeenCalledWith('claude');
        });
    });
    describe('unselected default login (the app does not send a selection for an ordinary personal login)', () => {
        const login = { accountRef: 'b'.repeat(64), accessToken: 'sk-ant-oat01-synthetic-default', expiresAt: Date.now() + 3_600_000 };
        async function defaultFixture() {
            const f = await fixture(); let current = login;
            const environments = new WeakSet<object>(), proven = new WeakMap<object, typeof login>();
            f.sessionEnvironment.mockImplementation((async () => { const environment = {}; environments.add(environment); return environment; }) as never);
            const proveDefaultPersonal = vi.fn(async (environment: Record<string, string>) => {
                if (!environments.has(environment)) return undefined; proven.set(environment, { ...current }); return { ...current };
            });
            const personalCredential = vi.fn((environment: Record<string, string>) => proven.has(environment) ? { ...proven.get(environment)! } : undefined);
            const recheckPersonal = vi.fn(async (environment: Record<string, string>) => proven.get(environment)?.accessToken === current.accessToken);
            return { ...f, replace: (next: typeof login) => { current = next; },
                input: { ...f.input, environment: { PATH: '/fixture' }, credentials: { ...f.input.credentials, personalCredential, recheckPersonal, proveDefaultPersonal } } };
        }
        it('spends the privately proven default login only in gateway custody', async () => {
            const f = await defaultFixture(), runtime = createDaemonPiiOneShotRuntime(f.input);
            expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
            expect(f.sessionEnvironment).toHaveBeenCalledWith('claude');
            const call = f.execute.mock.calls[0][0];
            expect(call.selectedOAuth).toEqual({ accessToken: login.accessToken, expiresAt: login.expiresAt });
            expect(JSON.stringify(call.environment)).not.toContain(login.accessToken);
        });
        it.each(['inherited-credential', 'unproven', 'swapped'])('refuses a default login that is %s', async reason => {
            const f = await defaultFixture(); let input: DaemonPiiOneShotOptions = f.input;
            // The session then spends the daemon's inherited key, not the personal login.
            if (reason === 'inherited-credential') input = { ...input, environment: { PATH: '/fixture', ANTHROPIC_API_KEY: 'inherited' } };
            if (reason === 'unproven') input = { ...input, credentials: { ...input.credentials, proveDefaultPersonal: vi.fn(async () => undefined) } };
            if (reason === 'swapped') f.execute.mockImplementation(async exec => { f.replace({ ...login, accessToken: 'sk-ant-oat01-other' }); await exec.beforeModelRequest!(); return { ok: true, text: 'must-not-return' }; });
            const result = await createDaemonPiiOneShotRuntime(input).generate(f.request);
            expect(result.ok).toBe(false);
            if (reason !== 'swapped') expect(f.execute).not.toHaveBeenCalled();
        });
    });
    it('runs a Windows one-shot only through the native Job executor, under the same authority and credential lock', async () => {
        const f = await fixture();
        const windowsExecute = vi.fn(async (input: Parameters<NonNullable<DaemonPiiOneShotOptions['execute']>>[0]) => {
            await input.beforeModelRequest!();
            return { ok: true as const, text: 'job result' };
        });
        const runtime = createDaemonPiiOneShotRuntime({ ...f.input, platform: 'win32', windowsExecute });
        expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: true });
        expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'job result' });
        expect(f.execute).not.toHaveBeenCalled();
        expect(f.launchSession).toHaveBeenCalledWith(f.selected, expect.any(Function));
        expect(windowsExecute.mock.calls[0][0].environment).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'selected-fixture-only' });
        expect(f.resolve).toHaveBeenCalledTimes(4); // capability, admission, launch-lock recheck, model request
    });
    it('refuses when the root-owned machine policy is mandatory even without the environment marker', async () => {
        const f = await fixture(), runtime = createDaemonPiiOneShotRuntime({ ...f.input, policyMode: () => 'mandatory' });
        expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: false });
        expect((await runtime.generate(f.request)).ok).toBe(false);
        expect(f.execute).not.toHaveBeenCalled();
    });
    it('runs a Linux mandatory one-shot only inside the UID launcher, with the gateway upstream on the installation proxy', async () => {
        const f = await fixture(), mandatoryIsolation = { available: vi.fn(async () => true), prepare: vi.fn() };
        const runtime = createDaemonPiiOneShotRuntime({ ...f.input, policyMode: () => 'mandatory', mandatoryIsolation,
            environment: { ...f.input.environment, HTTPS_PROXY: 'http://corporate.invalid:8080', all_proxy: 'socks5://corporate.invalid', NO_PROXY: 'api.anthropic.com' } });
        expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: true });
        expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
        const call = f.execute.mock.calls[0][0];
        expect(call.isolation).toBe(mandatoryIsolation.prepare);
        expect(mandatoryIsolation.available).toHaveBeenCalledWith(f.directory);
        expect(call.environment).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:3128', HTTP_PROXY: 'http://127.0.0.1:3128',
            https_proxy: 'http://127.0.0.1:3128', http_proxy: 'http://127.0.0.1:3128', CLAUDE_CODE_OAUTH_TOKEN: 'selected-fixture-only' });
        expect(Object.keys(call.environment).filter(key => /^(?:all|no)_proxy$/i.test(key))).toEqual([]);
    });
    it('never advertises mandatory support from an injected factory alone: the installation must be positively verified', async () => {
        const f = await fixture(), mandatoryIsolation = { available: vi.fn(async () => false), prepare: vi.fn() };
        const runtime = createDaemonPiiOneShotRuntime({ ...f.input, policyMode: () => 'mandatory', mandatoryIsolation });
        expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: false });
        expect((await runtime.generate(f.request)).ok).toBe(false);
        expect(f.execute).not.toHaveBeenCalled(); expect(mandatoryIsolation.prepare).not.toHaveBeenCalled();
    });
    it('keeps an owner-choice one-shot on the host path even when an isolation factory exists', async () => {
        const f = await fixture(), mandatoryIsolation = { available: vi.fn(async () => true), prepare: vi.fn() };
        const runtime = createDaemonPiiOneShotRuntime({ ...f.input, policyMode: () => 'owner-choice', mandatoryIsolation });
        expect(await runtime.generate(f.request)).toEqual({ ok: true, text: 'restored result' });
        expect(f.execute.mock.calls[0][0].isolation).toBeUndefined(); expect(mandatoryIsolation.available).not.toHaveBeenCalled();
    });
    it.each(['darwin', 'win32'] as const)('keeps mandatory refused on %s even with an isolation factory', async platform => {
        const f = await fixture();
        const runtime = createDaemonPiiOneShotRuntime({ ...f.input, platform, policyMode: () => 'mandatory', mandatoryIsolation: { available: vi.fn(async () => true), prepare: vi.fn() },
            windowsExecute: vi.fn(async () => ({ ok: true as const, text: 'must-not-run' })) });
        expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: false });
        expect((await runtime.generate(f.request)).ok).toBe(false);
    });
    it('refuses when the machine policy changes before the model request', async () => {
        const f = await fixture(); let mode: 'owner-choice' | 'mandatory' = 'owner-choice';
        f.execute.mockImplementation(async input => { mode = 'mandatory'; await input.beforeModelRequest!(); return { ok: true, text: 'must-not-return' }; });
        const runtime = createDaemonPiiOneShotRuntime({ ...f.input, policyMode: () => mode, mandatoryIsolation: { available: vi.fn(async () => true), prepare: vi.fn() } });
        expect((await runtime.generate(f.request)).ok).toBe(false);
    });
    it('does not start generation after the selected credential changes while waiting for its launch lock', async () => {
        const f = await fixture(); f.launchSession.mockRejectedValue(new Error('CLAUDE_SETUP_TOKEN_BINDING_STALE'));
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect((await runtime.generate(f.request)).ok).toBe(false);
        expect(f.execute).not.toHaveBeenCalled();
    });
    it('rechecks signed authority immediately before the model request and refuses a stale receipt', async () => {
        const f = await fixture();
        f.execute.mockImplementation(async input => {
            f.resolve.mockRejectedValue(new Error('expired signed receipt'));
            await input.beforeModelRequest!();
            return { ok: true, text: 'must-not-return' };
        });
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect(await runtime.generate(f.request)).toEqual({ ok: false, code: 'cleanup-unconfirmed' });
        expect(await runtime.capabilities(f.scope)).toEqual({ piiOneShotV1: false });
    });
    it('rechecks readiness after waiting for the selected credential launch lock', async () => {
        const f = await fixture(); f.launchSession.mockImplementation(async (_env, work) => { f.stop(); return work(); });
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect((await runtime.generate(f.request)).ok).toBe(false);
        expect(f.execute).not.toHaveBeenCalled();
    });
    it('holds the folder writer barrier until generation is fully cleaned up', async () => {
        const f = await fixture(); let release!: () => void;
        f.execute.mockImplementation(async () => { await new Promise<void>(resolve => { release = resolve; }); return { ok: true, text: 'done' }; });
        const runtime = createDaemonPiiOneShotRuntime(f.input), generation = runtime.generate(f.request);
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        let saved = false;
        const writer = f.fence.record({ projectId: 'other', directory: f.root, piiMode: 'host-masking', changeId: '1', sessionIds: [] }).then(() => { saved = true; });
        await new Promise(resolve => setTimeout(resolve, 10)); expect(saved).toBe(false);
        release(); await generation; await writer;
        expect(saved).toBe(true);
    });
    it.skipIf(process.platform === 'win32')('canonicalizes same-folder aliases but refuses retargeting', async () => {
        const f = await fixture(), alias = join(f.root, 'alias'); await symlink(f.directory, alias);
        const runtime = createDaemonPiiOneShotRuntime(f.input);
        expect(await runtime.generate({ ...f.request, cwd: alias })).toEqual({ ok: true, text: 'restored result' });
        expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ cwd: f.directory }));
    });
});
