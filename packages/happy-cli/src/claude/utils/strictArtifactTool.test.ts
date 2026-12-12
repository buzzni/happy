import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerArtifactFromThisPc, STRICT_ARTIFACT_MAX_BYTES } from './strictArtifactTool';

let root: string;
let outside: string;
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'strict-art-'));
    outside = await mkdtemp(join(tmpdir(), 'strict-art-out-'));
    await mkdir(join(root, 'documents'));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); });

const server = { url: 'https://studio.example/mcp/documents', headers: { Authorization: 'Bearer t', 'X-Aplus-Machine-Id': 'm1' } };
const okFetch = () => vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"visibility":"private"}' }] } }), { status: 200 }));

describe('registerArtifactFromThisPc', () => {
    it('sends the file bytes to the Studio tool with the saycode headers', async () => {
        await writeFile(join(root, 'documents', 'a.html'), '<p>hi</p>');
        const fetchImpl = okFetch();
        const result = await registerArtifactFromThisPc({ cwd: () => root, saycodeServer: async () => server, fetchImpl: fetchImpl as unknown as typeof fetch }, { request_id: 'r1', path: 'documents/a.html', label: 'A' });
        expect(result).toEqual({ ok: true, text: '{"visibility":"private"}' });
        const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe(server.url);
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer t');
        const body = JSON.parse(init.body as string);
        expect(body.params).toEqual({ name: 'register_artifact', arguments: { request_id: 'r1', path: 'documents/a.html', label: 'A', content_base64: Buffer.from('<p>hi</p>').toString('base64') } });
    });

    it('refuses paths outside the session folder, symlinks and oversize files without calling the server', async () => {
        await writeFile(join(outside, 'secret.html'), 'x');
        await symlink(join(outside, 'secret.html'), join(root, 'documents', 'link.html'));
        await symlink(outside, join(root, 'linked-dir'));
        await writeFile(join(root, 'documents', 'big.pdf'), Buffer.alloc(STRICT_ARTIFACT_MAX_BYTES + 1));
        const fetchImpl = okFetch();
        const deps = { cwd: () => root, saycodeServer: async () => server, fetchImpl: fetchImpl as unknown as typeof fetch };
        for (const path of ['../x.html', join(outside, 'secret.html'), 'documents/link.html', 'linked-dir/secret.html', 'documents/big.pdf', 'documents', 'documents/none.html']) {
            expect((await registerArtifactFromThisPc(deps, { request_id: 'r', path })).ok).toBe(false);
        }
        expect(fetchImpl).not.toHaveBeenCalled();
    });

    it('reports a failed server answer and a missing connection as failures', async () => {
        await writeFile(join(root, 'a.html'), 'x');
        const bad = vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, content: [{ type: 'text', text: '실패' }] } }), { status: 200 }));
        expect(await registerArtifactFromThisPc({ cwd: () => root, saycodeServer: async () => server, fetchImpl: bad as unknown as typeof fetch }, { request_id: 'r', path: 'a.html' })).toEqual({ ok: false, text: '실패' });
        expect((await registerArtifactFromThisPc({ cwd: () => root, saycodeServer: async () => null }, { request_id: 'r', path: 'a.html' })).ok).toBe(false);
    });
});
