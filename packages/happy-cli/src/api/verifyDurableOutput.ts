import type { DurableOutboxRow } from './durableSessionOutbox';
export type DurableReceipt={row:DurableOutboxRow;id:string;seq:number};

/** Fetch only bounded, adjacent ranges. Do not traverse large unrelated gaps,
 * accept an incomplete page, or consider an ACK alone proof of stored bytes. */
export async function verifyDurableOutput(
    receipts: readonly DurableReceipt[],
    read: (afterSeq:number,limit:number)=>Promise<unknown>,
    onVerified: (row:DurableOutboxRow)=>void,
):Promise<void>{
    const ordered=[...receipts].sort((a,b)=>a.seq-b.seq);
    const sequences=new Set<number>();
    for(const receipt of ordered){
        if(!Number.isSafeInteger(receipt.seq)||receipt.seq<=0||sequences.has(receipt.seq))throw new Error('Recovered output receipt is ambiguous');
        sequences.add(receipt.seq);
    }
    for(let i=0;i<ordered.length;){
        const start=i++;
        while(i<ordered.length&&i-start<50&&ordered[i]!.seq===ordered[i-1]!.seq+1)i++;
        const group=ordered.slice(start,i);
        const stored=await read(group[0]!.seq-1,group.length);
        if(!Array.isArray(stored)||stored.length!==group.length)throw new Error('Recovered output does not match the relay row');
        for(let n=0;n<group.length;n++){
            const receipt=group[n]!,row=stored[n];
            if(!row||row.id!==receipt.id||row.seq!==receipt.seq||row.localId!==receipt.row.localId||row.content?.t!=='encrypted'||row.content.c!==receipt.row.content)throw new Error('Recovered output does not match the relay row');
        }
        for(const receipt of group)onVerified(receipt.row);
    }
}
