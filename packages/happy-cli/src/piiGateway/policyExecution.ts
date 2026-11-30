import { createPiiToolAuthorizer } from './authorization';
import { startPiiExecution } from './execution';

type ExecutionOptions = Parameters<typeof startPiiExecution>[0];
type Authority = Parameters<typeof createPiiToolAuthorizer>[0] & {
    /** Session owner aborts on disposal or authority revocation. Never an RPC capability. */
    signal: AbortSignal;
};

/** Process-local host factory: all registered/native/shell tools share the ordinary
 * machine policy + PermissionHandler boundary. Does not authorize daemon admission
 * or attest that an executor preserves the mandatory OS sandbox.
 */
export async function startPiiPolicyExecution(input: Omit<ExecutionOptions, 'authorize'> & { authority: Authority }) {
    const { authority, ...options } = input;
    const generation = authority.generation();
    const current = () => !authority.signal.aborted && authority.generation() === generation;
    if (!current()) throw new Error('pii-authority-changed');
    const authorize = createPiiToolAuthorizer(authority);
    const execution = await startPiiExecution({ ...options,
        environment: { ...options.environment },
        tools: options.tools.map(tool => ({ ...tool, definition: structuredClone(tool.definition) })),
        shell: options.shell && structuredClone(options.shell),
        nativeWeb: options.nativeWeb && { ...options.nativeWeb },
        authorize: async (call, signal) => {
            if (!current()) return false;
            const decision = await authorize(call, signal);
            if (!current() || !decision) return false;
            if (typeof decision === 'boolean') return decision;
            const recheck = decision.recheck;
            return { ...decision, recheck: () => current() && recheck() };
        },
    });
    const revoke = () => { void execution.close().catch(() => {}); };
    authority.signal.addEventListener('abort', revoke, { once: true });
    const close = () => { authority.signal.removeEventListener('abort', revoke); return execution.close(); };
    if (!current()) { await close(); throw new Error('pii-authority-changed'); }
    return { ...execution, close,
        query: ((create, params) => {
            if (!current()) { revoke(); throw new Error('pii-authority-changed'); }
            return execution.query(create, params);
        }) as typeof execution.query,
    };
}
