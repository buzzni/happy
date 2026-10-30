import nacl from 'tweetnacl';
export type PiiFolderReceipt = { projectId: string; machineId: string; changeId: string; directory: string; canonicalDirectory: string; platform: string; adoption?: { installationId: string; revision: string } };
/** Host-owned signing closure only. Never expose the device secret through RPC, provider env or argv. */
export function signPiiReceipt(receipt: PiiFolderReceipt, audience: string, secretKey: Uint8Array, issuedAt = Date.now()) {
    const bytes = new TextEncoder().encode(JSON.stringify([receipt.adoption ? 'saycode-pii-adoption-receipt' : 'saycode-pii-folder-receipt', 1, 'POST', '/api/pii-protection/daemon/ack',
        audience, issuedAt, receipt.projectId, receipt.machineId, receipt.changeId, receipt.directory, receipt.canonicalDirectory, receipt.platform, ...(receipt.adoption ? [receipt.adoption.installationId, receipt.adoption.revision] : [])]));
    return { version: 1 as const, audience, issuedAt, signature: Buffer.from(nacl.sign.detached(bytes, secretKey)).toString('base64url') };
}
export type PiiReceiptSigner = (receipt: PiiFolderReceipt, audience: string) => ReturnType<typeof signPiiReceipt>;
