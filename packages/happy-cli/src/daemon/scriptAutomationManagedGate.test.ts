import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { shouldRunScriptAutomations } from './run';

/**
 * The one decision that keeps the script automation worker out of a managed
 * runtime. It is asserted here rather than through `startDaemon`, which pulls
 * in the whole daemon bootstrap; what this pins is the predicate the
 * initialisation branch actually calls.
 */

describe('script automations in a managed runtime', () => {
    it('does not start when the runtime is managed, whatever the flag says', () => {
        // The worker drives Docker directly. Nothing it does passes through
        // `spawnSession`, so a managed run's lease, epoch and budget checks
        // would never see it.
        expect(shouldRunScriptAutomations({ managedRuntimeActive: true, enabled: '1' })).toBe(false);
        expect(shouldRunScriptAutomations({ managedRuntimeActive: true, enabled: undefined })).toBe(false);
        expect(shouldRunScriptAutomations({ managedRuntimeActive: true, enabled: '0' })).toBe(false);
    });

    it('is on by default for BYOS and only an explicit opt-out turns it off', () => {
        expect(shouldRunScriptAutomations({ managedRuntimeActive: false, enabled: '1' })).toBe(true);
        expect(shouldRunScriptAutomations({ managedRuntimeActive: false, enabled: undefined })).toBe(true);
        expect(shouldRunScriptAutomations({ managedRuntimeActive: false, enabled: '0' })).toBe(false);
        expect(shouldRunScriptAutomations({ managedRuntimeActive: false, enabled: 'true' })).toBe(false);
    });
});

it('starts the Docker preflight independently of daemon launch readiness and machine connection', () => {
    // The behavior lives in the composition root, beyond the supervisor's own unit tests.
    const source = readFileSync(new URL('./run.ts', import.meta.url), 'utf8');
    const startup = source.slice(source.indexOf('let scriptRuntime:'), source.indexOf('// Emit session-end events'));
    const ready = startup.indexOf('launchReadiness.markReady();');
    const connect = startup.indexOf('apiMachine.connect();');

    expect(ready).toBeGreaterThanOrEqual(0);
    expect(connect).toBeGreaterThan(ready);
    expect(startup.match(/[^\n]*scriptRuntime\??\.start\(\)[^\n]*/g)).toEqual(['    void scriptRuntime?.start();']);
    expect(startup.indexOf('scriptRuntime?.start()')).toBeGreaterThan(connect);
});
