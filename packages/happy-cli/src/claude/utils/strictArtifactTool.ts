/**
 * aplus-dev-studio-desktop specs/desktop-strict-machine-readiness C — `register_artifact` on a strict machine.
 *
 * On a strict PC the Saycode server cannot read the workspace, so the server's own `register_artifact`
 * answers "register it from the PC". This tool reads the file here (inside the session folder, no
 * symlinks, ≤ 10MB) and calls the same Studio tool with the bytes as `content_base64`.
 */
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export const STRICT_ARTIFACT_MAX_BYTES = 10 * 1024 * 1024;

type SaycodeServer = { url: string; headers?: Record<string, string> };

export type StrictArtifactDeps = {
    /** The session folder every path is relative to. */
    cwd: () => string | undefined;
    /** The `saycode` MCP server entry of the current mcp-config, or null when unavailable. */
    saycodeServer: () => Promise<SaycodeServer | null>;
    fetchImpl?: typeof fetch;
};

export type StrictArtifactInput = { request_id: string; path: string; label?: string };
export type StrictArtifactResult = { ok: boolean; text: string };

const fail = (text: string): StrictArtifactResult => ({ ok: false, text });

export async function registerArtifactFromThisPc(deps: StrictArtifactDeps, input: StrictArtifactInput): Promise<StrictArtifactResult> {
    const root = deps.cwd();
    if (!root) return fail('세션 폴더를 확인하지 못했습니다.');
    const lexical = resolve(root, input.path);
    const rel = relative(resolve(root), lexical);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return fail('path는 현재 대화 폴더 안의 파일이어야 합니다.');
    let bytes: Buffer;
    try {
        if ((await lstat(lexical)).isSymbolicLink()) return fail('심볼릭 링크는 등록할 수 없습니다.');
        // A symlinked parent folder would lead outside the session folder.
        const real = await realpath(lexical);
        const realRoot = await realpath(resolve(root));
        if (real !== realRoot && !real.startsWith(realRoot + sep)) return fail('path는 현재 대화 폴더 안의 파일이어야 합니다.');
        const stat = await lstat(real);
        if (!stat.isFile()) return fail('파일만 등록할 수 있습니다.');
        if (stat.size === 0 || stat.size > STRICT_ARTIFACT_MAX_BYTES) return fail('파일은 비어 있지 않고 10MB 이하여야 합니다.');
        bytes = await readFile(real);
    } catch {
        return fail('파일을 읽지 못했습니다. path를 확인해 주세요.');
    }
    if (bytes.byteLength > STRICT_ARTIFACT_MAX_BYTES) return fail('파일은 10MB 이하여야 합니다.');
    const server = await deps.saycodeServer();
    if (!server) return fail('Saycode 연결 정보를 가져오지 못했습니다. 잠시 뒤 다시 시도해 주세요.');
    try {
        const response = await (deps.fetchImpl ?? fetch)(server.url, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(60_000),
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(server.headers ?? {}) },
            body: JSON.stringify({
                jsonrpc: '2.0', id: 1, method: 'tools/call',
                params: { name: 'register_artifact', arguments: { ...input, content_base64: bytes.toString('base64') } },
            }),
        });
        if (!response.ok) return fail(`아티팩트를 등록하지 못했습니다 (${response.status}).`);
        const body = await response.json() as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message?: string } };
        if (body.error) return fail('아티팩트를 등록하지 못했습니다.');
        const text = body.result?.content?.map((part) => part.text ?? '').join('\n') ?? '';
        return { ok: body.result?.isError !== true, text: text || '아티팩트를 등록하지 못했습니다.' };
    } catch {
        return fail('아티팩트를 등록하지 못했습니다. 네트워크를 확인하고 다시 시도해 주세요.');
    }
}

export function registerStrictArtifactTool(
    mcp: McpServer,
    deps: StrictArtifactDeps & { runTool: <T>(work: () => Promise<T>) => Promise<T | { isError: boolean; content: { type: 'text'; text: string }[] }> },
): void {
    mcp.registerTool('register_artifact', {
        title: 'Register Artifact From This PC',
        description: 'Strict 작업PC 전용. 현재 대화 폴더의 HTML/PDF/DOCX/PPTX/XLSX 파일(10MB 이하)을 이 PC에서 읽어 Saycode에 비공개 아티팩트로 등록한다. path는 대화 폴더 기준 상대 경로, request_id는 영문/숫자/_/- 1~64자 재시도 식별자(같은 파일 재시도에는 재사용, 수정본에는 새 값). 공개 링크는 만들지 않는다. 실패하면 등록했다고 말하지 않는다.',
        inputSchema: {
            request_id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
            path: z.string().min(1).max(1024),
            label: z.string().trim().min(1).max(120).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (input) => deps.runTool(async () => {
        const result = await registerArtifactFromThisPc(deps, input);
        return { ...(result.ok ? {} : { isError: true }), content: [{ type: 'text' as const, text: result.text }] };
    }));
}
