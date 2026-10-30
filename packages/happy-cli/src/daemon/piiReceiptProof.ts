import nacl from 'tweetnacl';
type Receipt = { projectId: string; machineId: string; changeId: string; directory: string; canonicalDirectory: string; platform: string };
/** Host-owned signing closure only. Never expose the device secret through RPC, provider env or argv. */
export function signPiiReceipt(receipt: Receipt, audience: string, secretKey: Uint8Array, issuedAt = Date.now()) {
    const bytes = new TextEncoder().encode(JSON.stringify(['saycode-pii-folder-receipt', 1, 'POST', '/api/pii-protection/daemon/ack',
        audience, issuedAt, receipt.projectId, receipt.machineId, receipt.changeId, receipt.directory, receipt.canonicalDirectory, receipt.platform]));
    return { version: 1 as const, audience, issuedAt, signature: Buffer.from(nacl.sign.detached(bytes, secretKey)).toString('base64url') };
}
export type PiiReceiptSigner = (receipt: Receipt, audience: string) => ReturnType<typeof signPiiReceipt>;
