import { tmpdir } from 'node:os';
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { hashObject } from '../../utils/deterministicJson';
import {
    createTypedMachineRunHandler,
    MACHINE_RUN_MAX_OUTPUT_BYTES,
    MACHINE_RUN_MAX_TIMEOUT_MS,
    type TrustedMachineRunSpawn,
    type TypedMachineRunRequest,
    type TypedMachineRunResponse,
    type TypedMachineRunHandlerOptions,
} from './typedMachineRun';
import { validatePath } from './pathSecurity';
import { MOAI_MACHINE_RUN_PROFILES } from './moaiMachineRunProfiles';
import { isSeimaProfile, SEIMA_AUTO_REVIEW_PROFILE, SEIMA_CAMPAIGN_REVIEW_PROFILE, SEIMA_REVIEW_PROFILE, SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE } from './seimaMachineRunProfile';
import {
    managedMachineToolPlatform,
    managedMachineToolStatus,
    resolveManagedMachineToolExecutable,
    type ManagedMachineTool,
    type ManagedMachineToolPlatform,
    type ManagedMachineToolStatus,
} from './managedMachineTool';
import packageJson from '../../../package.json';

export type MachineRunJsonValue = string | number | boolean | null | MachineRunJsonValue[] | { [key: string]: MachineRunJsonValue };

export type MachineRunParameter =
    | { type: 'string'; maxLength: number; values?: string[] }
    | { type: 'integer'; min: number; max: number };

export interface MachineRunProfile {
    id: string;
    executable: string;
    argv: string[];
    parameters: Record<string, MachineRunParameter>;
    cwd: 'workspaceRoot' | 'extensionData' | 'temp';
    envAllowlist: string[];
    timeoutMs: number;
    outputLimitBytes: number;
    stdin: 'none';
    writeScope?: 'none' | 'moai' | 'project';
    descendantAllowlist?: string[];
}

/** A profile after the daemon has validated and sealed its host-owned identity. */
export interface TrustedMachineRunProfile extends MachineRunProfile {
    profileDigest: string;
}

export interface MachineRunProfileResolver {
    resolve(profileId: string): TrustedMachineRunProfile | undefined;
    list(): readonly TrustedMachineRunProfile[];
}

/**
 * A profile resolver is the daemon's trust boundary. Extension input must not
 * be used to populate it at runtime; only a host-owned registry may do that.
 */
export type TrustedMachineRunProfileRegistry = MachineRunProfileResolver;

export type MachineRunCapabilityRequest =
    | { action: 'capabilities'; version?: 1 }
    | { action: 'start'; profileId: string; profileDigest: string; workspaceRoot: string; parameters: Record<string, MachineRunJsonValue> }
    | { action: 'status'; operationId: string }
    | { action: 'cancel'; operationId: string };

export type MachineRunCapabilityResponse =
    | {
        version: 1;
        action: 'capabilities';
        protocolVersion: 1;
        /** Runtime identity lets a host verify that the RPC came from its pinned artifact. */
        runtime: {
            packageName: string;
            packageVersion: string;
            protocolVersion: 1;
        };
        capabilities: readonly ['machine.run.v1'];
        supported: boolean;
        shell: false;
        stdin: 'none';
        maxTimeoutMs: number;
        maxOutputLimitBytes: number;
        /** Only profiles whose write scope and descendants this daemon enforces. */
        profiles: Array<Pick<TrustedMachineRunProfile, 'id' | 'cwd' | 'parameters' | 'timeoutMs' | 'outputLimitBytes' | 'profileDigest'> & {
            writeScope: 'none' | 'moai' | 'project';
            descendantAllowlist: string[];
            /** Managed tool this profile runs; it must be installed before a start succeeds. */
            tool?: string;
        }>;
        /** Install state of the managed tools behind the advertised profiles. */
        tools: ManagedMachineToolStatus[];
        reason?: string;
    }
    | Omit<TypedMachineRunResponse, 'version'>;

export interface MachineRunProfileHandlerOptions {
    platform?: NodeJS.Platform;
    /** Environment values are read by name; no other daemon environment is inherited. */
    environment?: NodeJS.ProcessEnv;
    extensionDataDirectory?: string;
    tempDirectory?: string;
    /** Reuse the legacy lifecycle store when both RPC shapes share a method. */
    typedHandler?: (input: TypedMachineRunRequest, trusted?: TrustedMachineRunSpawn) => Promise<TypedMachineRunResponse>;
    /** Admission for the default process adapter; a custom typedHandler owns its own lifecycle. */
    admitSubprocess?: TypedMachineRunHandlerOptions['admitSubprocess'];
    /** Host-owned policy required before any profile with a write scope can run. */
    writeScopePolicy?: MachineRunWriteScopePolicy;
    /** A profile whose executable names one of these tools runs only its verified install. */
    managedTools?: MachineRunManagedTools;
}

export interface MachineRunManagedTools {
    root: string;
    tools: readonly ManagedMachineTool[];
    /** Defaults to the daemon's own platform and architecture. */
    platform?: ManagedMachineToolPlatform | null;
}

export interface MachineRunWriteScopePolicy {
    /** Validate the resolved workspace and reserve it for one active operation. */
    acquire(input: { profile: TrustedMachineRunProfile; workspaceRoot: string }): Promise<() => void>;
}

/**
 * Conservative default policy for managed project writes. It validates the
 * workspace identity and rejects protected control-plane entries. The caller
 * must still explicitly install it in the daemon; no write profile is enabled
 * by default.
 */
export function createManagedProjectWriteScopePolicy(): MachineRunWriteScopePolicy {
    const locks = new Set<string>();
    return {
        async acquire({ profile, workspaceRoot }) {
            if (profile.writeScope !== 'project' && profile.writeScope !== 'moai') throw new Error('MACHINE_RUN_WRITE_SCOPE_DENIED: unsupported write scope');
            const root = await realpath(workspaceRoot).catch(() => null);
            if (!root) throw new Error('MACHINE_RUN_WRITE_SCOPE_DENIED: workspace root is unavailable');
            const metadata = resolve(root, '.moai');
            const metadataInfo = await lstat(metadata).catch(() => null);
            if (metadataInfo?.isSymbolicLink()) throw new Error('MACHINE_RUN_WRITE_SCOPE_DENIED: .moai must not be a symlink');
            if (metadataInfo) {
                const metadataReal = await realpath(metadata).catch(() => null);
                if (!metadataReal || (metadataReal !== root && !metadataReal.startsWith(`${root}${sep}`))) {
                    throw new Error('MACHINE_RUN_WRITE_SCOPE_DENIED: .moai escapes workspace');
                }
            }
            const protectedNames = new Set(['.git', '.claude', '.aplus', 'AGENTS.md', 'CLAUDE.md']);
            for (const name of protectedNames) {
                const entry = resolve(root, name);
                const info = await lstat(entry).catch(() => null);
                if (info?.isSymbolicLink()) throw new Error(`MACHINE_RUN_WRITE_SCOPE_DENIED: protected symlink ${name}`);
            }
            // One lock per workspace: a project write covers .moai, so the two scopes must not overlap.
            const key = root;
            if (locks.has(key)) throw new Error('MACHINE_RUN_WRITE_SCOPE_BUSY: workspace has an active write operation');
            locks.add(key);
            let released = false;
            return () => { if (!released) { released = true; locks.delete(key); } };
        },
    };
}

const PROFILE_ID = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const EXECUTABLE = /^[a-z][a-z0-9._-]*$/;
const FORBIDDEN_EXECUTABLE = /^(?:sh|bash|zsh|fish|cmd|powershell|pwsh|node|nodejs|deno|bun|python|python2|python3|ruby|perl|php|java|awk|gawk|osascript|npm|npx|env|xargs|ssh|tmux|make|cargo)$/i;
const FORBIDDEN_FLAG = /^(?:--from|--wake|--interactive|--tty|--tui|-i)$/;
const DANGEROUS_ENV = /^(?:PATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_|NODE_OPTIONS|BASH_ENV|GIT_SSH_COMMAND|GIT_CONFIG_|PYTHONSTARTUP)/;
const PARAMETER_NAME = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{([a-z][a-zA-Z0-9_]{0,63})\}\}/g;

function profileError(message: string): Error {
    return new Error(`MACHINE_RUN_PROFILE_INVALID: ${message}`);
}

function cloneParameter(parameter: MachineRunParameter): MachineRunParameter {
    return parameter.type === 'string'
        ? { type: 'string', maxLength: parameter.maxLength, ...(parameter.values ? { values: [...parameter.values] } : {}) }
        : { type: 'integer', min: parameter.min, max: parameter.max };
}

function validateProfile(raw: MachineRunProfile): TrustedMachineRunProfile {
    if (!raw || typeof raw !== 'object') throw profileError('profile must be an object');
    if (typeof raw.id !== 'string' || !PROFILE_ID.test(raw.id)) throw profileError('invalid profile id');
    if (typeof raw.executable !== 'string' || !EXECUTABLE.test(raw.executable) || FORBIDDEN_EXECUTABLE.test(raw.executable)) {
        throw profileError(`unsupported executable for ${raw.id}`);
    }
    if (!Array.isArray(raw.argv) || raw.argv.length === 0 || raw.argv.length > 32) throw profileError(`invalid argv for ${raw.id}`);
    for (const arg of raw.argv) {
        if (typeof arg !== 'string' || arg.length > 4096 || arg.includes('\0') || FORBIDDEN_FLAG.test(arg) || (arg.includes('{{workspaceRoot}}') && arg !== '{{workspaceRoot}}') || (arg !== '{{workspaceRoot}}' && (arg.startsWith('/') || /^[A-Za-z]:[\\/]/.test(arg)))) {
            throw profileError(`unsafe argument template for ${raw.id}`);
        }
    }
    if (!raw.parameters || typeof raw.parameters !== 'object' || Array.isArray(raw.parameters)) throw profileError(`invalid parameters for ${raw.id}`);
    const parameters: Record<string, MachineRunParameter> = {};
    for (const [name, rawParameter] of Object.entries(raw.parameters)) {
        if (!PARAMETER_NAME.test(name) || !rawParameter || typeof rawParameter !== 'object') throw profileError(`invalid parameter ${name}`);
        const parameter = rawParameter as MachineRunParameter;
        if (parameter.type === 'string') {
            if (!Number.isSafeInteger(parameter.maxLength) || parameter.maxLength < 1 || parameter.maxLength > 4096) throw profileError(`invalid parameter ${name}`);
            if (parameter.values !== undefined && (!Array.isArray(parameter.values) || parameter.values.some((value) => typeof value !== 'string' || value.length > parameter.maxLength || value.includes('\0')))) {
                throw profileError(`invalid values for parameter ${name}`);
            }
        } else if (parameter.type === 'integer') {
            if (!Number.isSafeInteger(parameter.min) || !Number.isSafeInteger(parameter.max) || parameter.min > parameter.max) throw profileError(`invalid parameter ${name}`);
        } else {
            throw profileError(`unsupported parameter type for ${name}`);
        }
        parameters[name] = cloneParameter(parameter);
    }
    if (raw.cwd !== 'workspaceRoot' && raw.cwd !== 'extensionData' && raw.cwd !== 'temp') throw profileError(`unsupported cwd for ${raw.id}`);
    if (!Array.isArray(raw.envAllowlist) || raw.envAllowlist.some((key) => typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(key) || DANGEROUS_ENV.test(key))) {
        throw profileError(`unsafe environment allowlist for ${raw.id}`);
    }
    if (new Set(raw.envAllowlist).size !== raw.envAllowlist.length) throw profileError(`duplicate environment key for ${raw.id}`);
    if (!Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > MACHINE_RUN_MAX_TIMEOUT_MS) throw profileError(`invalid timeout for ${raw.id}`);
    if (!Number.isSafeInteger(raw.outputLimitBytes) || raw.outputLimitBytes < 1 || raw.outputLimitBytes > MACHINE_RUN_MAX_OUTPUT_BYTES) throw profileError(`invalid output limit for ${raw.id}`);
    if (raw.stdin !== 'none') throw profileError(`stdin must be none for ${raw.id}`);
    if (raw.writeScope !== undefined && raw.writeScope !== 'none' && raw.writeScope !== 'moai' && raw.writeScope !== 'project') throw profileError(`unsupported write scope for ${raw.id}`);
    if (raw.descendantAllowlist !== undefined && (!Array.isArray(raw.descendantAllowlist) || raw.descendantAllowlist.length > 8 || raw.descendantAllowlist.some((name) => typeof name !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/i.test(name) || /^(?:sh|bash|zsh|fish|cmd|powershell|pwsh|node|python|python3|npm|npx|env|xargs|ssh|tmux|vi|vim|nvim|nano|less|more)$/i.test(name)))) throw profileError(`unsafe descendants for ${raw.id}`);

    // Validate placeholders against the profile's declaration while keeping the
    // declaration immutable after the trusted host has accepted it.
    const names = new Set(Object.keys(parameters));
    for (const arg of raw.argv) {
        for (const match of arg.matchAll(PLACEHOLDER)) if (match[1] !== 'workspaceRoot' && !names.has(match[1])) throw profileError(`unknown parameter ${match[1]} in ${raw.id}`);
        if (arg.includes('{{') && !arg.match(PLACEHOLDER)) throw profileError(`malformed parameter template in ${raw.id}`);
    }
    const profile: MachineRunProfile = {
        id: raw.id,
        executable: raw.executable,
        argv: [...raw.argv],
        parameters,
        cwd: raw.cwd,
        envAllowlist: [...raw.envAllowlist],
        timeoutMs: raw.timeoutMs,
        outputLimitBytes: raw.outputLimitBytes,
        stdin: 'none',
        ...(raw.writeScope ? { writeScope: raw.writeScope } : {}),
        ...(raw.descendantAllowlist ? { descendantAllowlist: [...raw.descendantAllowlist] } : {}),
    };
    const sealedProfile = {
        ...profile,
        argv: Object.freeze(profile.argv) as unknown as string[],
        parameters: Object.freeze(Object.fromEntries(Object.entries(parameters).map(([name, parameter]) => [
            name,
            Object.freeze(parameter.type === 'string' && parameter.values
                ? { ...parameter, values: Object.freeze([...parameter.values]) }
                : parameter),
        ]))) as Record<string, MachineRunParameter>,
        envAllowlist: Object.freeze(profile.envAllowlist) as unknown as string[],
        ...(profile.descendantAllowlist
            ? { descendantAllowlist: Object.freeze([...profile.descendantAllowlist]) as unknown as string[] }
            : {}),
    } as TrustedMachineRunProfile;
    sealedProfile.profileDigest = hashObject(sealedProfile);
    return Object.freeze(sealedProfile);
}

export function createTrustedMachineRunProfileResolver(profiles: readonly MachineRunProfile[]): MachineRunProfileResolver {
    const byId = new Map<string, TrustedMachineRunProfile>();
    for (const profile of profiles) {
        const validated = validateProfile(profile);
        if (byId.has(validated.id)) throw profileError(`duplicate profile id ${validated.id}`);
        byId.set(validated.id, validated);
    }
    return Object.freeze({
        resolve: (profileId: string) => byId.get(profileId),
        list: () => [...byId.values()],
    });
}

/** Host-owned profiles shipped by this daemon build. */
export const TRUSTED_MACHINE_RUN_PROFILE_REGISTRY: TrustedMachineRunProfileRegistry =
    createTrustedMachineRunProfileResolver([
        ...MOAI_MACHINE_RUN_PROFILES, SEIMA_REVIEW_PROFILE, SEIMA_AUTO_REVIEW_PROFILE,
        SEIMA_CAMPAIGN_REVIEW_PROFILE, SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE,
    ]);

/**
 * A profile is enforceable when its descendants are confined to a restricted
 * PATH (POSIX), a write scope has a host write policy, and a managed tool has a
 * pinned artifact for this machine.
 */
function profileEnforceable(profile: TrustedMachineRunProfile, platform: NodeJS.Platform, writeEnabled: boolean, managedTools?: MachineRunManagedTools): boolean {
    if (platform === 'win32') return false;
    if (isSeimaProfile(profile.id) && platform !== 'darwin') return false;
    const tool = managedToolFor(profile, managedTools);
    if (tool) {
        const toolPlatform = managedToolPlatform(platform, managedTools);
        if (!toolPlatform || !tool.artifacts[toolPlatform]) return false;
    }
    return (profile.writeScope ?? 'none') === 'none' || writeEnabled;
}

function managedToolFor(profile: MachineRunProfile, managedTools?: MachineRunManagedTools): ManagedMachineTool | undefined {
    return managedTools?.tools.find((tool) => tool.executable === profile.executable);
}

function managedToolPlatform(platform: NodeJS.Platform, managedTools?: MachineRunManagedTools): ManagedMachineToolPlatform | null {
    return managedTools?.platform !== undefined ? managedTools.platform : managedMachineToolPlatform(platform);
}

export function machineRunCapabilitySupported(
    registry: TrustedMachineRunProfileRegistry,
    platform: NodeJS.Platform = process.platform,
    writeEnabled = false,
    managedTools?: MachineRunManagedTools,
): boolean {
    return registry.list().some((profile) => profileEnforceable(profile, platform, writeEnabled, managedTools));
}

function resolverFor(source: MachineRunProfileResolver | readonly MachineRunProfile[]): MachineRunProfileResolver {
    return typeof source === 'object' && 'resolve' in source && 'list' in source
        ? source
        : createTrustedMachineRunProfileResolver(source as readonly MachineRunProfile[]);
}

function assertCapabilityRequest(value: unknown): asserts value is MachineRunCapabilityRequest {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('MACHINE_RUN_INVALID: request must be an object');
    const request = value as Record<string, unknown>;
    if (request.action === 'capabilities') {
        assertKnownFields(request, ['action', 'version']);
        if (request.version !== undefined && request.version !== 1) throw new Error('MACHINE_RUN_INVALID: unsupported version');
        return;
    }
    if (request.action === 'start') {
        assertKnownFields(request, ['action', 'profileId', 'profileDigest', 'workspaceRoot', 'parameters']);
        if (typeof request.profileId !== 'string' || request.profileId.length === 0 || request.profileId.length > 256) throw new Error('MACHINE_RUN_INVALID: profileId is required');
        if (typeof request.profileDigest !== 'string' || request.profileDigest.length !== 64 || !/^[a-f0-9]{64}$/.test(request.profileDigest)) throw new Error('MACHINE_RUN_INVALID: profileDigest is required');
        if (typeof request.workspaceRoot !== 'string' || request.workspaceRoot.length === 0 || !isAbsolute(request.workspaceRoot)) throw new Error('MACHINE_RUN_INVALID: workspaceRoot must be absolute');
        if (!request.parameters || typeof request.parameters !== 'object' || Array.isArray(request.parameters)) throw new Error('MACHINE_RUN_INVALID: parameters must be an object');
        return;
    }
    if (request.action === 'status' || request.action === 'cancel') {
        assertKnownFields(request, ['action', 'operationId']);
        if (typeof request.operationId !== 'string' || request.operationId.length === 0 || request.operationId.length > 256) throw new Error('MACHINE_RUN_INVALID: operationId is required');
        return;
    }
    throw new Error('MACHINE_RUN_INVALID: unsupported action');
}

function assertKnownFields(request: Record<string, unknown>, allowed: readonly string[]): void {
    const allowedFields = new Set(allowed);
    const unknown = Object.keys(request).find((key) => !allowedFields.has(key));
    if (unknown) throw new Error(`MACHINE_RUN_INVALID: unknown field ${unknown}`);
}

async function resolveWorkspaceRoot(target: string, workingDirectory: string): Promise<string> {
    const lexical = validatePath(target, workingDirectory);
    if (!lexical.valid || !lexical.resolvedPath) throw new Error(`MACHINE_RUN_WORKSPACE_ROOT_DENIED: ${lexical.error ?? 'workspaceRoot is outside the daemon root'}`);
    const [root, resolved] = await Promise.all([
        realpath(workingDirectory).catch(() => null),
        realpath(lexical.resolvedPath).catch(() => null),
    ]);
    if (!root || !resolved || (resolved !== root && !resolved.startsWith(`${root}/`))) throw new Error('MACHINE_RUN_WORKSPACE_ROOT_DENIED: realpath is outside the daemon root');
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw new Error('MACHINE_RUN_WORKSPACE_ROOT_DENIED: workspaceRoot must be a directory');
    return resolved;
}

function parameterValue(parameter: MachineRunParameter, value: unknown, name: string): string {
    if (parameter.type === 'string') {
        if (typeof value !== 'string' || value.length === 0 || value.length > parameter.maxLength || value.includes('\0') || value.startsWith('-') || value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.split('/').includes('..')) throw new Error(`MACHINE_RUN_INVALID: invalid parameter ${name}`);
        if (parameter.values && !parameter.values.includes(value)) throw new Error(`MACHINE_RUN_INVALID: invalid parameter ${name}`);
        return value;
    }
    if (!Number.isSafeInteger(value) || (value as number) < parameter.min || (value as number) > parameter.max) throw new Error(`MACHINE_RUN_INVALID: invalid parameter ${name}`);
    return String(value);
}

function buildArguments(profile: MachineRunProfile, supplied: Record<string, MachineRunJsonValue>): string[] {
    const known = new Set(Object.keys(profile.parameters));
    for (const name of Object.keys(supplied)) if (!known.has(name)) throw new Error(`MACHINE_RUN_INVALID: unknown parameter ${name}`);
    const values = new Map<string, string>();
    for (const [name, parameter] of Object.entries(profile.parameters)) {
        if (!(name in supplied)) throw new Error(`MACHINE_RUN_INVALID: missing parameter ${name}`);
        values.set(name, parameterValue(parameter, supplied[name], name));
    }
    const used = new Set<string>();
    const args = profile.argv.map((template) => template.replace(PLACEHOLDER, (_match, name: string) => {
        if (name === 'workspaceRoot') return '__WORKSPACE_ROOT__';
        used.add(name);
        const value = values.get(name);
        if (value === undefined) throw new Error(`MACHINE_RUN_INVALID: missing parameter ${name}`);
        return value;
    }));
    // A profile may use positional parameters without template markers. Their
    // declaration order is stable because manifests are parsed in order.
    for (const [name, value] of values) if (!used.has(name)) args.push(value);
    if (args.length > 64) throw new Error('MACHINE_RUN_INVALID: too many arguments');
    return args;
}

async function capabilityResponse(resolver: MachineRunProfileResolver, platform: NodeJS.Platform, writeEnabled: boolean, managedTools?: MachineRunManagedTools): Promise<Extract<MachineRunCapabilityResponse, { action: 'capabilities' }>> {
    const supported = machineRunCapabilitySupported(resolver, platform, writeEnabled, managedTools);
    const profiles = resolver.list().filter((profile) => profileEnforceable(profile, platform, writeEnabled, managedTools));
    const usedTools = [...new Set(profiles.map((profile) => managedToolFor(profile, managedTools)).filter((tool): tool is ManagedMachineTool => Boolean(tool)))];
    const tools = supported && managedTools
        ? await Promise.all(usedTools.map((tool) => managedMachineToolStatus(tool, managedTools.root, managedToolPlatform(platform, managedTools))))
        : [];
    return {
        version: 1,
        action: 'capabilities',
        protocolVersion: 1,
        runtime: {
            packageName: packageJson.name,
            packageVersion: packageJson.version,
            protocolVersion: 1,
        },
        capabilities: ['machine.run.v1'],
        supported,
        shell: false,
        stdin: 'none',
        maxTimeoutMs: MACHINE_RUN_MAX_TIMEOUT_MS,
        maxOutputLimitBytes: MACHINE_RUN_MAX_OUTPUT_BYTES,
        profiles: supported ? profiles.map((profile) => {
            const tool = managedToolFor(profile, managedTools);
            return {
                id: profile.id, cwd: profile.cwd, parameters: profile.parameters, timeoutMs: profile.timeoutMs,
                outputLimitBytes: profile.outputLimitBytes, profileDigest: profile.profileDigest,
                writeScope: profile.writeScope ?? 'none',
                descendantAllowlist: [...(profile.descendantAllowlist ?? [])],
                ...(tool ? { tool: tool.id } : {}),
            };
        }) : [],
        tools,
        ...(platform === 'win32'
            ? { reason: 'MACHINE_RUN_UNSUPPORTED_PLATFORM: Windows Job backend is required' }
            : supported
                ? {}
                : { reason: 'MACHINE_RUN_PROFILE_REGISTRY_UNAVAILABLE: no trusted profiles are registered' }),
    };
}

/**
 * Git launched by a managed tool must not run workspace hooks, page output or
 * prompt for credentials: none of that is in the approved profile.
 */
const GIT_DESCENDANT_ENVIRONMENT: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_PAGER: 'cat',
    GIT_EDITOR: 'false',
};

async function findExecutable(name: string, searchPath: string): Promise<string | null> {
    for (const directory of searchPath.split(delimiter)) {
        if (!directory || !isAbsolute(directory)) continue;
        const candidate = join(directory, name);
        const info = await stat(candidate).catch(() => null);
        if (!info?.isFile() || !(await access(candidate, constants.X_OK).then(() => true, () => false))) continue;
        return realpath(candidate).catch(() => null);
    }
    return null;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isWorkspaceExecutable(target: string, workspaceRoot: string): boolean {
    const fromWorkspace = relative(workspaceRoot, target);
    return !isAbsolute(fromWorkspace) && !fromWorkspace.startsWith('..' + sep);
}

async function isInstalledNodeEntrypoint(target: string, packageName: string, binName: string, filename: string): Promise<boolean> {
    if (basename(target) !== filename || basename(dirname(target)) !== 'bin') return false;
    const installed = await readFile(join(dirname(dirname(target)), 'package.json'), 'utf8')
        .then(text => JSON.parse(text)).catch(() => null);
    return installed?.name === packageName && installed.bin?.[binName] === `bin/${filename}`;
}

/**
 * Build a PATH that names only the profile executable and its allowlisted
 * descendants. Each entry is a host-written wrapper that execs the absolute
 * binary, so tools that locate helpers from their own path keep working.
 * This confines name lookup; it is not a sandbox against absolute exec.
 */
async function createRestrictedPath(profile: TrustedMachineRunProfile, searchPath: string, tempRoot: string, workspaceRoot: string, executableTarget?: string): Promise<string> {
    const directory = await mkdtemp(join(tempRoot, 'saycode-machine-run-path-'));
    try {
        const names = [profile.executable, ...(profile.descendantAllowlist ?? [])];
        for (const [index, name] of names.entries()) {
            const target = index === 0 && executableTarget ? executableTarget : await findExecutable(name, searchPath);
            if (!target) {
                if (index === 0 || isSeimaProfile(profile.id)) throw new Error(`MACHINE_RUN_EXECUTABLE_NOT_FOUND: ${name}`);
                continue;
            }
            const runsShortsDirector = index === 0 && isSeimaProfile(profile.id);
            const runsCodex = profile.id === SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE.id && name === 'codex';
            if (runsShortsDirector && (isWorkspaceExecutable(target, workspaceRoot)
                || !await isInstalledNodeEntrypoint(target, '@buzzni/shorts-director', 'shorts-director', 'shorts-director.mjs'))) {
                throw new Error('MACHINE_RUN_EXECUTABLE_NOT_FOUND: installed shorts-director required');
            }
            if (runsCodex && isWorkspaceExecutable(target, workspaceRoot)) {
                throw new Error('MACHINE_RUN_EXECUTABLE_NOT_FOUND: installed Codex outside the project required');
            }
            // The npm Codex launcher uses env node, which is absent from this PATH.
            const needsNode = runsShortsDirector || (runsCodex
                && await isInstalledNodeEntrypoint(target, '@openai/codex', 'codex', 'codex.js'));
            const interpreter = needsNode ? `${shellQuote(await realpath(process.execPath))} ` : '';
            await writeFile(join(directory, name), `#!/bin/sh\nexec ${interpreter}${shellQuote(target)} "$@"\n`, { mode: 0o700 });
        }
        return directory;
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}

function withoutVersion(response: TypedMachineRunResponse): Omit<TypedMachineRunResponse, 'version'> {
    const { version: _version, ...result } = response;
    return result;
}

export function createProfileAwareMachineRunHandler(
    workingDirectory: string,
    source: MachineRunProfileResolver | readonly MachineRunProfile[],
    options: MachineRunProfileHandlerOptions = {},
): (input: unknown) => Promise<MachineRunCapabilityResponse> {
    const platform = options.platform ?? process.platform;
    const environment = options.environment ?? process.env;
    const installedProfiles = resolverFor(source);
    // A machine operator opts in before remote requests can use this OS user's Codex login.
    const allowProfile = (profile: TrustedMachineRunProfile) => profile.id !== SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE.id
        || environment.SAYCODE_SEIMA_WEB_CAMPAIGN_ENABLED === '1';
    const resolver: MachineRunProfileResolver = {
        list: () => installedProfiles.list().filter(allowProfile),
        resolve(id) {
            const profile = installedProfiles.resolve(id);
            return profile && allowProfile(profile) ? profile : undefined;
        },
    };
    const baseEnvironment: Record<string, string> = { PATH: environment.PATH ?? '' };
    const legacyHandler = options.typedHandler ?? createTypedMachineRunHandler(workingDirectory, {
        platform,
        baseEnvironment,
        allowAbsoluteArguments: true,
        allowStructuredArguments: true,
        admitSubprocess: options.admitSubprocess,
    });
    const campaignStarts = new Map<string, { brief: MachineRunJsonValue; operation: Promise<MachineRunCapabilityResponse>; expiresAt: number }>();

    async function start(profile: TrustedMachineRunProfile, requestedWorkspaceRoot: string, args: string[]): Promise<MachineRunCapabilityResponse> {
        let releaseWrite: (() => void) | undefined;
        let pathDirectory: string | undefined;
        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            releaseWrite?.();
            if (pathDirectory) void rm(pathDirectory, { recursive: true, force: true });
        };
        try {
            if ((profile.writeScope ?? 'none') !== 'none') {
                if (!options.writeScopePolicy) throw new Error(`MACHINE_RUN_WRITE_SCOPE_UNSUPPORTED: ${profile.id}`);
                releaseWrite = await options.writeScopePolicy.acquire({ profile, workspaceRoot: requestedWorkspaceRoot });
            }
            const cwd = profile.cwd === 'workspaceRoot'
                ? requestedWorkspaceRoot
                : profile.cwd === 'extensionData'
                    ? options.extensionDataDirectory
                    : options.tempDirectory ?? tmpdir();
            if (!cwd) throw new Error(`MACHINE_RUN_PROFILE_ROOT_UNAVAILABLE: ${profile.cwd}`);
            const env: Record<string, string> = {};
            for (const name of profile.envAllowlist) {
                const value = environment[name];
                if (value !== undefined) env[name] = value;
            }
            const tool = managedToolFor(profile, options.managedTools);
            const executableTarget = tool && options.managedTools
                ? await resolveManagedMachineToolExecutable(tool, options.managedTools.root, managedToolPlatform(platform, options.managedTools))
                : undefined;
            pathDirectory = await createRestrictedPath(profile, environment.PATH ?? '', options.tempDirectory ?? tmpdir(), requestedWorkspaceRoot, executableTarget);
            const trustedEnv: Record<string, string> = {
                PATH: pathDirectory,
                ...(profile.descendantAllowlist?.includes('git') ? GIT_DESCENDANT_ENVIRONMENT : {}),
            };
            const result = await legacyHandler({
                version: 1,
                action: 'start',
                executable: profile.executable,
                args,
                cwd: resolve(cwd),
                env,
                timeoutMs: profile.timeoutMs,
                outputLimitBytes: profile.outputLimitBytes,
            }, { env: trustedEnv, onSettled: cleanup, workspaceRoots: [requestedWorkspaceRoot] });
            return withoutVersion(result);
        } catch (error) {
            cleanup();
            throw error;
        }
    }

    return async (input: unknown) => {
        assertCapabilityRequest(input);
        if (input.action === 'capabilities') return capabilityResponse(resolver, platform, Boolean(options.writeScopePolicy), options.managedTools);
        if (platform === 'win32') throw new Error('MACHINE_RUN_UNSUPPORTED_PLATFORM: Windows Job backend is required');
        if (input.action === 'status' || input.action === 'cancel') {
            return withoutVersion(await legacyHandler({ version: 1, action: input.action, operationId: input.operationId }));
        }

        const profile = resolver.resolve(input.profileId);
        if (!profile) throw new Error(`MACHINE_RUN_PROFILE_NOT_FOUND: ${input.profileId}`);
        if (profile.profileDigest !== input.profileDigest) throw new Error(`MACHINE_RUN_PROFILE_DIGEST_MISMATCH: ${input.profileId}`);
        if (isSeimaProfile(profile.id) && platform !== 'darwin') {
            throw new Error('MACHINE_RUN_UNSUPPORTED_PLATFORM: shorts-director requires macOS');
        }
        const workspaceRoot = await resolveWorkspaceRoot(input.workspaceRoot, workingDirectory);
        const args = buildArguments(profile, input.parameters).map(arg => arg === '__WORKSPACE_ROOT__' ? workspaceRoot : arg);
        if (profile.id !== SEIMA_WEB_CAMPAIGN_REVIEW_PROFILE.id) return start(profile, workspaceRoot, args);

        // The panel can close after the start reaches Happy and before it receives the operation ID.
        const { runId, brief } = input.parameters;
        const key = JSON.stringify([workspaceRoot, runId]);
        const previous = campaignStarts.get(key);
        const now = Date.now();
        if (previous && previous.expiresAt > now) {
            if (brief !== previous.brief) throw new Error('MACHINE_RUN_INVALID: campaign ID already bound');
            return previous.operation;
        }
        campaignStarts.delete(key);
        const operation = start(profile, workspaceRoot, args).catch(error => {
            if (campaignStarts.get(key)?.operation === operation) campaignStarts.delete(key);
            throw error;
        });
        campaignStarts.set(key, { brief, operation, expiresAt: now + 10 * 60_000 });
        if (campaignStarts.size > 128) campaignStarts.delete(campaignStarts.keys().next().value!);
        return operation;
    };
}

// Names used by different Desktop integration layers; keep one implementation.
export const createMachineRunCapabilityHandler = createProfileAwareMachineRunHandler;
export const createMachineRunProfileHandler = createProfileAwareMachineRunHandler;
