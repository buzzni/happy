import { expect, it } from 'vitest';
import nacl from 'tweetnacl';
import { signPiiReceipt } from './piiReceiptProof';
it('signs the server protocol bytes with the daemon device key', () => {
    const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
    const receipt = { projectId: 'project', machineId: 'machine', changeId: '42', directory: '/work', canonicalDirectory: '/real/work', platform: 'linux' };
    const proof = signPiiReceipt(receipt, 'https://studio.test', key.secretKey, 1793370000000);
    const expected = new TextEncoder().encode(JSON.stringify(['saycode-pii-folder-receipt', 1, 'POST', '/api/pii-protection/daemon/ack', 'https://studio.test', 1793370000000, 'project', 'machine', '42', '/work', '/real/work', 'linux']));
    expect(nacl.sign.detached.verify(expected, Buffer.from(proof.signature, 'base64url'), key.publicKey)).toBe(true);
    expect(proof).toMatchObject({ version: 1, audience: 'https://studio.test', issuedAt: 1793370000000 });
});
it('signs the installation ACK protocol without granting a plain folder receipt', () => {
    const key = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
    const receipt = { projectId: 'project', machineId: 'machine', changeId: '42', directory: '/work', canonicalDirectory: '/real/work', platform: 'linux', adoption: { installationId: 'desktop-a', revision: '12' } };
    const proof = signPiiReceipt(receipt, 'https://studio.test', key.secretKey, 1793370000000);
    const expected = new TextEncoder().encode(JSON.stringify(['saycode-pii-adoption-receipt', 1, 'POST', '/api/pii-protection/daemon/ack', 'https://studio.test', 1793370000000, 'project', 'machine', '42', '/work', '/real/work', 'linux', 'desktop-a', '12']));
    expect(nacl.sign.detached.verify(expected, Buffer.from(proof.signature, 'base64url'), key.publicKey)).toBe(true);
});
