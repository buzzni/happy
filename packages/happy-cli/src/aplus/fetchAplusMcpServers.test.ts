import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    withoutRecoveredConfigFailure,
    fetchAplusMcpServers,
    fetchAplusMcpServerNames,
    fetchAplusMcpServersResult,
    isConnectorPlatformConfigured,
    mcpConfigFailureStatuses,
    resolveMcpFloorServerNames,
} from './fetchAplusMcpServers';
import { onMcpCallerGrantExpired } from './refreshMcpCallerGrant';
import { currentInputControlRule, resetInputControlPolicyForTest } from '@/inputControl/rule';

describe('fetchAplusMcpServersResult', () => {
    beforeEach(() => {
        delete process.env.HAPPY_APLUS_EXPECTED_CONNECTORS;
        delete process.env.HAPPY_APLUS_EXPECTED_MCP_SERVICES;
        delete process.env.HAPPY_BROWSER_VIEWER_KEY;
        delete process.env.HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED;
        process.env.HAPPY_APLUS_MCP_CONFIG_URL = 'http://aplus.test/api/me/mcp-config';
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        delete process.env.HAPPY_APLUS_MCP_CONFIG_URL;
        delete process.env.HAPPY_APLUS_MCP_CALLER_GRANT;
        delete process.env.HAPPY_APLUS_EXPECTED_CONNECTORS;
        delete process.env.HAPPY_APLUS_EXPECTED_MCP_SERVICES;
        delete process.env.HAPPY_APLUS_MCP_INITIAL_LIFECYCLE;
        delete process.env.HAPPY_BROWSER_VIEWER_KEY;
        delete process.env.HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED;
    });

    it('uses the latest session execution proof without forwarding it to redirects or untrusted Studio URLs', async () => {
        vi.stubEnv('HAPPY_APLUS_STUDIO_ORIGIN', 'https://studio.test');
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(Response.json({ mcpServers: {} }));
        vi.stubGlobal('fetch', fetchMock);
        const liveProof = vi.fn().mockReturnValueOnce('wmx_first').mockReturnValueOnce('wmx_renewed');
        const workMachineExecution = { sessionId: 'happy-session', token: liveProof };
        await expect(fetchAplusMcpServersResult('account', 'machine-1', {
            configUrl: 'https://studio.test/api/me/mcp-config', workMachineExecution,
        })).resolves.toMatchObject({ ok: true });
        expect(fetchMock.mock.calls.map(([, init]) => init?.headers)).toEqual([
            expect.objectContaining({ 'X-Aplus-Work-Machine-Execution': 'wmx_first', 'X-Aplus-Session-Id': 'happy-session' }),
            expect.objectContaining({ 'X-Aplus-Work-Machine-Execution': 'wmx_renewed', 'X-Aplus-Session-Id': 'happy-session' }),
        ]);
        expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
        await expect(fetchAplusMcpServersResult('account', 'machine-1', {
            configUrl: 'https://untrusted.test/api/me/mcp-config', workMachineExecution,
        })).resolves.toMatchObject({ ok: false });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries a 5xx instead of starting the session with no A+ servers', async () => {
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response('upstream down', { status: 503 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                mcpServers: { argos: { type: 'http', url: 'https://argos.test/mcp' } },
            }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServersResult('happy-token', 'machine-1')).resolves.toEqual({
            ok: true,
            servers: { argos: { type: 'http', url: 'https://argos.test/mcp' } },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('retries a network failure instead of starting the session with no A+ servers', async () => {
        const fetchMock = vi.fn<typeof fetch>()
            .mockRejectedValueOnce(new Error('socket hang up'))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                mcpServers: { argos: { type: 'http', url: 'https://argos.test/mcp' } },
            }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServersResult('happy-token', 'machine-1')).resolves.toEqual({
            ok: true,
            servers: { argos: { type: 'http', url: 'https://argos.test/mcp' } },
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not retry a 403 — an expired or forged grant will not fix itself', async () => {
        const fetchMock = vi.fn<typeof fetch>(async () => new Response('nope', { status: 403 }));
        vi.stubGlobal('fetch', fetchMock);

        const result = await fetchAplusMcpServersResult('happy-token', 'machine-1');

        expect(result).toMatchObject({ ok: false, reason: 'http-error' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const grantWithExp = (exp: number) => `${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;

    it('tells the conversation once to restart when mcp-config rejects its expired caller grant', async () => {
        process.env.HAPPY_APLUS_MCP_CALLER_GRANT = grantWithExp(Date.now() - 60_000);
        vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ error: 'Invalid MCP caller grant' }, { status: 403 })));
        const notice = vi.fn();
        const unsubscribe = onMcpCallerGrantExpired(notice);

        await fetchAplusMcpServersResult('happy-token', 'machine-1');
        await fetchAplusMcpServersResult('happy-token', 'machine-1');

        expect(notice).toHaveBeenCalledTimes(1);
        unsubscribe();
    });

    it('does not tell the conversation to restart when a grant that has not expired is refused (revoked machine, lost access)', async () => {
        process.env.HAPPY_APLUS_MCP_CALLER_GRANT = grantWithExp(Date.now() + 3_600_000);
        vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ error: 'Invalid MCP caller grant' }, { status: 403 })));
        const notice = vi.fn();
        const unsubscribe = onMcpCallerGrantExpired(notice);

        await fetchAplusMcpServersResult('happy-token', 'machine-1');

        expect(notice).not.toHaveBeenCalled();
        unsubscribe();
    });

    it('does not tell the conversation to restart when mcp-config refuses for another reason', async () => {
        process.env.HAPPY_APLUS_MCP_CALLER_GRANT = 'live-grant';
        vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ error: 'Work machine execution proof required' }, { status: 403 })));
        const notice = vi.fn();
        const unsubscribe = onMcpCallerGrantExpired(notice);

        await fetchAplusMcpServersResult('happy-token', 'machine-1');

        expect(notice).not.toHaveBeenCalled();
        unsubscribe();
    });

    it('returns a successful server map', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            mcpServers: {
                argos: { type: 'http', url: 'https://argos.test/mcp' },
            },
        }), { status: 200 })));

        await expect(fetchAplusMcpServersResult('happy-token', 'machine-1')).resolves.toEqual({
            ok: true,
            servers: {
                argos: { type: 'http', url: 'https://argos.test/mcp' },
            },
        });
    });

    it('takes the account input control rule from the same answer, and keeps it through a failed one', async () => {
        resetInputControlPolicyForTest();
        const inputControl = { version: 1, categories: ['rrn'], keywords: [] };
        vi.stubGlobal('fetch', vi.fn<typeof fetch>()
            .mockResolvedValueOnce(Response.json({ mcpServers: {}, inputControl }))
            .mockResolvedValueOnce(new Response('nope', { status: 403 }))
            .mockResolvedValueOnce(Response.json({ mcpServers: {} })));

        await fetchAplusMcpServersResult('input-control-token', 'machine-1');
        expect(currentInputControlRule()).toEqual(inputControl);
        await fetchAplusMcpServersResult('input-control-token', 'machine-1');
        expect(currentInputControlRule()).toEqual(inputControl);
        await fetchAplusMcpServersResult('input-control-token', 'machine-1');
        expect(currentInputControlRule()).toBeNull();
    });

    it('sends the child-only caller grant on initial and subsequent config fetches', async () => {
        process.env.HAPPY_APLUS_MCP_CALLER_GRANT = 'signed-caller-grant';
        const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ mcpServers: {} }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await fetchAplusMcpServersResult('company-happy-token', 'machine-1');
        await fetchAplusMcpServersResult('company-happy-token', 'machine-1');

        expect(fetchMock).toHaveBeenCalledTimes(2);
        for (const [, init] of fetchMock.mock.calls) {
            expect(init?.headers).toMatchObject({
                Authorization: 'Bearer company-happy-token',
                'X-Aplus-Machine-Id': 'machine-1',
                'X-Aplus-Caller-Grant': 'signed-caller-grant',
            });
        }
    });

    it('installs only the server-resolved viewer routing key in the child process', async () => {
        process.env.HAPPY_APLUS_MCP_CALLER_GRANT = 'signed-caller-grant';
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            mcpServers: {},
            browserViewerRouting: { required: true, viewerKey: 'bv1_abcdefghijklmnopqrstuvwxyz012345' },
        }), { status: 200 })));

        await fetchAplusMcpServersResult('company-token', 'machine-1');

        expect(process.env.HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED).toBe('1');
        expect(process.env.HAPPY_BROWSER_VIEWER_KEY).toBe('bv1_abcdefghijklmnopqrstuvwxyz012345');
    });

    it('uses an explicit automation context without copying credentials into process env', async () => {
        const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
            mcpServers: { gmail: { type: 'http', url: 'https://saycode.test/mcp/connector/gmail' } },
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServersResult('company-token', 'machine-1', {
            configUrl: 'https://saycode.test/api/me/mcp-config',
            projectId: 'project-1',
            callerGrant: 'automation-grant',
            expectedConnectors: ['gmail'],
            sessionId: 'session-1',
            lifecycle: 'spawn',
        })).resolves.toMatchObject({ ok: true, servers: { gmail: expect.anything() } });

        expect(fetchMock).toHaveBeenCalledWith(
            'https://saycode.test/api/me/mcp-config?project_id=project-1',
            expect.objectContaining({
                headers: expect.objectContaining({
                    'X-Aplus-Caller-Grant': 'automation-grant',
                    'X-Aplus-Expected-Connectors': 'gmail',
                }),
            }),
        );
        expect(process.env.HAPPY_APLUS_MCP_CALLER_GRANT).toBeUndefined();
    });

    it('distinguishes an HTTP failure without exposing the bearer token', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('unavailable', { status: 503 })));

        const result = await fetchAplusMcpServersResult('super-secret-token', 'machine-1');

        expect(result).toEqual({
            ok: false,
            reason: 'http-error',
            error: 'mcp-config responded with 503',
        });
        expect(JSON.stringify(result)).not.toContain('super-secret-token');
    });

    it('keeps the legacy map wrapper empty on failure', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));

        await expect(fetchAplusMcpServers('happy-token', 'machine-1')).resolves.toEqual({});
    });

    it('re-fetches config once when an expected connector is missing', async () => {
        process.env.HAPPY_APLUS_EXPECTED_CONNECTORS = '["gmail","knoi"]';
        process.env.HAPPY_APLUS_MCP_INITIAL_LIFECYCLE = 'spawn';
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response(JSON.stringify({
                mcpServers: { gmail: { type: 'http', url: 'https://saycode.test/mcp/connector/gmail' } },
            }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                mcpServers: {
                    gmail: { type: 'http', url: 'https://saycode.test/mcp/connector/gmail' },
                    knoi: { type: 'http', url: 'https://saycode.test/mcp/connector/knoi' },
                },
            }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServersResult(
            'happy-token',
            'machine-1',
            { sessionId: 'session-1', lifecycle: 'spawn' },
        )).resolves.toMatchObject({ ok: true, servers: { gmail: expect.anything(), knoi: expect.anything() } });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
            'X-Aplus-Expected-Connectors': 'gmail,knoi',
            'X-Aplus-Session-Id': 'session-1',
            'X-Aplus-Mcp-Lifecycle': 'spawn',
        });
    });

    it('returns connector-config-missing after one retry without exposing credentials', async () => {
        process.env.HAPPY_APLUS_EXPECTED_CONNECTORS = '["gmail","knoi"]';
        const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
            mcpServers: {
                gmail: {
                    type: 'http',
                    url: 'https://saycode.test/mcp/connector/gmail',
                    headers: { Authorization: 'Bearer connector-secret' },
                },
            },
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        const result = await fetchAplusMcpServersResult(
            'happy-secret-token',
            'machine-1',
            { sessionId: 'session-1', lifecycle: 'resume' },
        );

        expect(result).toEqual({
            ok: false,
            reason: 'connector-config-missing',
            error: 'Expected connector configuration is missing: knoi',
            expected: ['gmail', 'knoi'],
            configured: ['gmail'],
            missing: ['knoi'],
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(result)).not.toContain('connector-secret');
        expect(JSON.stringify(result)).not.toContain('happy-secret-token');
        expect(mcpConfigFailureStatuses(result, 123)).toEqual([{
            name: 'knoi',
            status: 'connector-config-missing',
            error: 'Expected connector configuration is missing: knoi',
            checkedAt: 123,
        }]);
    });

    it('adopts authoritative expected connectors after disconnect or needsReauth', async () => {
        process.env.HAPPY_APLUS_EXPECTED_CONNECTORS = '["gmail","knoi"]';
        const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
            mcpServers: {
                gmail: { type: 'http', url: 'https://saycode.test/mcp/connector/gmail' },
            },
            connectorReadiness: {
                status: 'ready',
                expected: ['gmail'],
                configured: ['gmail'],
                missing: [],
            },
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServersResult('happy-token', 'machine-1', {
            sessionId: 'session-1', lifecycle: 'turn',
        })).resolves.toMatchObject({ ok: true, servers: { gmail: expect.anything() } });

        expect(fetchMock).toHaveBeenCalledOnce();
        expect(process.env.HAPPY_APLUS_EXPECTED_CONNECTORS).toBe('["gmail"]');
    });

    it('treats an effectively connected Argos missing from config as mcp-config-missing', async () => {
        process.env.HAPPY_APLUS_EXPECTED_CONNECTORS = '["gmail","knoi"]';
        const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
            mcpServers: {
                'aplus-common': { type: 'http', url: 'https://saycode.test/mcp/common' },
            },
            connectorReadiness: {
                status: 'ready',
                expected: ['gmail'],
                configured: ['gmail'],
                missing: [],
            },
            mcpReadiness: {
                status: 'mcp-config-missing',
                expected: ['argos'],
                configured: [],
                missing: [{ name: 'argos', reason: 'missing-headers' }],
            },
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        const result = await fetchAplusMcpServersResult(
            'happy-secret-token',
            'machine-1',
            { sessionId: 'session-1', lifecycle: 'turn' },
        );

        expect(result).toEqual({
            ok: false,
            reason: 'mcp-config-missing',
            error: 'Expected MCP service configuration is missing: argos',
            expected: ['argos'],
            configured: [],
            missing: [{ name: 'argos', reason: 'missing-headers' }],
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(process.env.HAPPY_APLUS_EXPECTED_MCP_SERVICES).toBe('["argos"]');
        expect(process.env.HAPPY_APLUS_EXPECTED_CONNECTORS).toBe('["gmail"]');
        expect(mcpConfigFailureStatuses(result, 123)).toEqual([{
            name: 'argos',
            status: 'mcp-config-missing',
            error: 'Expected MCP service configuration is missing: argos',
            checkedAt: 123,
        }]);
    });

    it('keeps healthy MCP servers available when another expected service is missing', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            mcpServers: {
                'aplus-common': { type: 'http', url: 'https://saycode.test/mcp/common' },
                gmail: { type: 'http', url: 'https://saycode.test/mcp/connector/gmail' },
            },
            mcpReadiness: {
                status: 'mcp-config-missing',
                expected: ['argos', 'gmail'],
                configured: ['gmail'],
                missing: [{ name: 'argos', reason: 'missing-headers' }],
            },
        }), { status: 200 })));

        await expect(fetchAplusMcpServers('happy-token', 'machine-1')).resolves.toEqual({
            'aplus-common': { type: 'http', url: 'https://saycode.test/mcp/common' },
            gmail: { type: 'http', url: 'https://saycode.test/mcp/connector/gmail' },
        });
    });

    it('preserves connector-specific status inside unified MCP readiness', () => {
        expect(mcpConfigFailureStatuses({
            ok: false,
            reason: 'mcp-config-missing',
            error: 'Expected MCP service configuration is missing: argos, gmail',
            expected: ['argos', 'gmail'],
            configured: [],
            missing: [
                { name: 'argos', reason: 'missing-headers' },
                { name: 'gmail', reason: 'connector-config-missing' },
            ],
        }, 123)).toEqual([
            {
                name: 'argos',
                status: 'mcp-config-missing',
                error: 'Expected MCP service configuration is missing: argos, gmail',
                checkedAt: 123,
            },
            {
                name: 'gmail',
                status: 'connector-config-missing',
                error: 'Expected MCP service configuration is missing: argos, gmail',
                checkedAt: 123,
            },
        ]);
    });

    it('clears stale expected MCP services from authoritative empty readiness', async () => {
        process.env.HAPPY_APLUS_EXPECTED_MCP_SERVICES = '["argos"]';
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            mcpServers: {
                'aplus-common': { type: 'http', url: 'https://saycode.test/mcp/common' },
            },
            mcpReadiness: {
                status: 'ready',
                expected: [],
                configured: [],
                missing: [],
            },
        }), { status: 200 })));

        await expect(fetchAplusMcpServersResult(
            'happy-token',
            'machine-1',
            { sessionId: 'session-1', lifecycle: 'turn' },
        )).resolves.toMatchObject({ ok: true });

        expect(process.env.HAPPY_APLUS_EXPECTED_MCP_SERVICES).toBe('[]');
    });

    describe('organization requirements on the same response (codexcli-org-requirements T13)', () => {
        const requirements = { schemaVersion: 1, companyId: 'c1', revision: 2, modelPolicyUpdatedAt: null, issuedAt: 1, items: {} };
        const headersOf = (mock: ReturnType<typeof vi.fn>) => (mock.mock.calls[0]![1] as RequestInit).headers as Record<string, string>;

        it('asks for requirements only when a reader is attached, and hands over the outcome', async () => {
            const fetchMock = vi.fn(async () => new Response(JSON.stringify({ mcpServers: {}, requirementsStatus: 'ok', requirements }), { status: 200 }));
            vi.stubGlobal('fetch', fetchMock);
            const outcomes: unknown[] = [];
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { sessionId: 's1', onRequirements: (outcome) => outcomes.push(outcome) });
            expect(headersOf(fetchMock)['x-aplus-requirements-version']).toBe('1');
            expect(outcomes).toEqual([{ kind: 'response', status: 'ok', requirements }]);
        });

        it('sends no requirements header without a reader (an older runtime path stays byte-identical)', async () => {
            const fetchMock = vi.fn(async () => new Response(JSON.stringify({ mcpServers: {} }), { status: 200 }));
            vi.stubGlobal('fetch', fetchMock);
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { sessionId: 's1' });
            expect(headersOf(fetchMock)).not.toHaveProperty('x-aplus-requirements-version');
        });

        it('reads a response without the fields as a Studio that does not serve them', async () => {
            vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ mcpServers: {} }), { status: 200 })));
            const outcomes: unknown[] = [];
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { onRequirements: (outcome) => outcomes.push(outcome) });
            expect(outcomes).toEqual([{ kind: 'response', status: undefined, requirements: undefined }]);
        });

        it('passes a garbled status on as no status rather than trusting it', async () => {
            vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ mcpServers: {}, requirementsStatus: 'released', requirements: null }), { status: 200 })));
            const outcomes: unknown[] = [];
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { onRequirements: (outcome) => outcomes.push(outcome) });
            expect(outcomes).toEqual([{ kind: 'response', status: undefined, requirements: null }]);
        });

        it('keeps requirements independent of an MCP readiness failure on the same response', async () => {
            vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
                mcpServers: {},
                mcpReadiness: { status: 'mcp-config-missing', expected: ['argos'], configured: [], missing: [{ name: 'argos', reason: 'not-configured' }] },
                requirementsStatus: 'ok',
                requirements,
            }), { status: 200 })));
            const outcomes: unknown[] = [];
            const result = await fetchAplusMcpServersResult('happy-token', 'machine-1', { onRequirements: (outcome) => outcomes.push(outcome) });
            expect(result).toMatchObject({ ok: false, reason: 'mcp-config-missing' });
            expect(outcomes).toEqual([{ kind: 'response', status: 'ok', requirements }]);
        });

        it('reports a failed lookup once, after the retry', async () => {
            const fetchMock = vi.fn(async () => new Response('down', { status: 503 }));
            vi.stubGlobal('fetch', fetchMock);
            const outcomes: unknown[] = [];
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { onRequirements: (outcome) => outcomes.push(outcome) });
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(outcomes).toEqual([{ kind: 'failed' }]);
        });

        it('reports a run with no config URL as not configured', async () => {
            delete process.env.HAPPY_APLUS_MCP_CONFIG_URL;
            const outcomes: unknown[] = [];
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { onRequirements: (outcome) => outcomes.push(outcome) });
            expect(outcomes).toEqual([{ kind: 'not-configured' }]);
        });

        it('names the five-minute refresh in the lifecycle header', async () => {
            const fetchMock = vi.fn(async () => new Response(JSON.stringify({ mcpServers: {} }), { status: 200 }));
            vi.stubGlobal('fetch', fetchMock);
            await fetchAplusMcpServersResult('happy-token', 'machine-1', { lifecycle: 'requirements-refresh', onRequirements: () => {} });
            expect(headersOf(fetchMock)['X-Aplus-Mcp-Lifecycle']).toBe('requirements-refresh');
        });
    });

    describe('resolveMcpFloorServerNames', () => {
        it('protects org-registered servers but not connectors', () => {
            const names = resolveMcpFloorServerNames(
                { 'aplus-common': {} as any, argos: {} as any, notion: {} as any },
                ['notion'],
            );
            expect(names).toEqual(['aplus-common', 'argos']);
        });

        it('returns nothing when the session started with connectors only', () => {
            expect(resolveMcpFloorServerNames({ notion: {} as any }, ['notion'])).toEqual([]);
        });
    });
});

describe('isConnectorPlatformConfigured', () => {
    const previousConfigUrl = process.env.HAPPY_APLUS_MCP_CONFIG_URL;

    afterEach(() => {
        if (previousConfigUrl === undefined) delete process.env.HAPPY_APLUS_MCP_CONFIG_URL;
        else process.env.HAPPY_APLUS_MCP_CONFIG_URL = previousConfigUrl;
    });

    it('is false for a plain local run with no daemon-injected config URL', () => {
        delete process.env.HAPPY_APLUS_MCP_CONFIG_URL;
        expect(isConnectorPlatformConfigured()).toBe(false);
    });

    it('is true once the daemon injected the trusted config URL', () => {
        process.env.HAPPY_APLUS_MCP_CONFIG_URL = 'http://aplus.test/api/me/mcp-config';
        expect(isConnectorPlatformConfigured()).toBe(true);
    });
});

describe('withoutRecoveredConfigFailure', () => {
    const stale = { name: 'aplus-config', status: 'config-fetch-failed' as const, error: 'mcp-config responded with 403', checkedAt: 1 };
    const gmail = { name: 'gmail', status: 'connected' as const, checkedAt: 2 };

    it('drops a config failure left by an earlier process once this process fetched the config', () => {
        // 재개한 대화는 새 grant 로 정상인데, 이전 프로세스의 403 이 남으면
        // Desktop 이 '새 대화 필요'를 띄운다.
        expect(withoutRecoveredConfigFailure({ ok: true, servers: {} }, [stale, gmail])).toEqual([gmail]);
    });

    it('leaves metadata alone when there is nothing to clear or the fetch failed', () => {
        expect(withoutRecoveredConfigFailure({ ok: true, servers: {} }, [gmail])).toBeNull();
        expect(withoutRecoveredConfigFailure({ ok: true, servers: {} }, undefined)).toBeNull();
        expect(withoutRecoveredConfigFailure({ ok: false, reason: 'http-error', error: 'mcp-config responded with 403' }, [stale])).toBeNull();
    });
});

describe('fetchAplusMcpServerNames', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        delete process.env.HAPPY_APLUS_EXPECTED_CONNECTORS;
        delete process.env.HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED;
    });

    const childEnv = {
        HAPPY_APLUS_MCP_CONFIG_URL: 'http://aplus.test/api/me/mcp-config?project_id=p1',
        HAPPY_APLUS_MCP_CALLER_GRANT: 'grant-1',
    };

    it('names the servers the session process will be given, with the same URL and grant', async () => {
        const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
            mcpServers: { github: { type: 'http', url: 'https://gw.test/github', headers: { Authorization: 'Bearer cap' } } },
            connectorReadiness: { expected: ['github'] },
            browserViewerRouting: { required: true },
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServerNames(childEnv, 'happy-token', 'machine-1')).resolves.toEqual(['github']);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe('http://aplus.test/api/me/mcp-config?project_id=p1');
        expect(init?.headers).toEqual({
            Authorization: 'Bearer happy-token',
            'X-Aplus-Machine-Id': 'machine-1',
            'X-Aplus-Caller-Grant': 'grant-1',
        });
        // The daemon's own environment is every later session's: the lookup must not write to it.
        expect(process.env.HAPPY_APLUS_EXPECTED_CONNECTORS).toBeUndefined();
        expect(process.env.HAPPY_BROWSER_VIEWER_SCOPE_REQUIRED).toBeUndefined();
    });

    it('answers null when there is no configuration to ask or the answer is unusable', async () => {
        const fetchMock = vi.fn<typeof fetch>()
            .mockResolvedValueOnce(new Response('down', { status: 503 }))
            .mockRejectedValueOnce(new Error('socket hang up'))
            .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchAplusMcpServerNames({}, 'happy-token', 'machine-1')).resolves.toBeNull();
        await expect(fetchAplusMcpServerNames(childEnv, 'happy-token', undefined)).resolves.toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
        for (let i = 0; i < 3; i++) {
            await expect(fetchAplusMcpServerNames(childEnv, 'happy-token', 'machine-1')).resolves.toBeNull();
        }
    });
});

// aplus-dev-studio specs/agent-app-session-prewarm P3 re-review #1 — the request carries the account token, the end
// user's caller grant and the machine id. A redirect may move it within Studio's origin, never off it.
describe('the mcp-config request across redirects', () => {
    const servers: import('node:http').Server[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
        })));
    });
    const listen = async (handle: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) => {
        const { createServer } = await import('node:http');
        const seen: Array<{ path: string; headers: import('node:http').IncomingHttpHeaders }> = [];
        const server = createServer((req, res) => { seen.push({ path: req.url ?? '', headers: req.headers }); handle(req, res); });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        return { seen, url: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}` };
    };
    const setUp = async (location: (elsewhere: string) => string) => {
        const elsewhere = await listen((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"mcpServers":{}}'); });
        const studio = await listen((req, res) => {
            if (req.url?.startsWith('/api/me/mcp-config-moved')) {
                res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"mcpServers":{}}');
                return;
            }
            res.writeHead(302, { Location: location(elsewhere.url) }).end();
        });
        process.env.HAPPY_APLUS_MCP_CONFIG_URL = `${studio.url}/api/me/mcp-config`;
        process.env.HAPPY_APLUS_MCP_CALLER_GRANT = 'end-user-grant';
        return { studio, elsewhere };
    };
    it('applies the same redirect boundary when looking up server names', async () => {
        const { elsewhere } = await setUp(other => other + '/moved');
        await expect(fetchAplusMcpServerNames(process.env, 'account-token', 'machine-1')).resolves.toBeNull();
        expect(elsewhere.seen).toEqual([]);

        const { studio } = await setUp(() => '/api/me/mcp-config-moved');
        await expect(fetchAplusMcpServerNames(process.env, 'account-token', 'machine-1')).resolves.toEqual([]);
        expect(studio.seen).toHaveLength(2);
    });

    it('never sends the credentials to another origin', async () => {
        const { elsewhere } = await setUp((other) => `${other}/collect`);

        const result = await fetchAplusMcpServersResult('account-token', 'machine-1', { sessionId: 'session-1' });

        expect(result.ok).toBe(false);
        expect(elsewhere.seen).toEqual([]);
    });

    it('follows a redirect within Studio with the request it was', async () => {
        const { studio } = await setUp(() => '/api/me/mcp-config-moved');

        const result = await fetchAplusMcpServersResult('account-token', 'machine-1', { sessionId: 'session-1' });

        expect(result.ok).toBe(true);
        expect(studio.seen.find(({ path }) => path.startsWith('/api/me/mcp-config-moved'))?.headers).toMatchObject({
            authorization: 'Bearer account-token', 'x-aplus-caller-grant': 'end-user-grant', 'x-aplus-machine-id': 'machine-1',
        });
    });
});
