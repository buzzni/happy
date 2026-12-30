import { expect,it,vi } from 'vitest';
import {verifyDurableOutput} from './verifyDurableOutput';
const rows=[9,10,999,1000,1001].map(seq=>({seq,id:'id'+seq,row:{localId:'local'+seq,content:'cipher'+seq}}));
const stored=rows.map(({seq,id,row})=>({seq,id,localId:row.localId,content:{t:'encrypted',c:row.content}}));
it('coalesces adjacent rows but never traverses unrelated gaps',async()=>{
 const read=vi.fn(async (afterSeq:number,limit:number)=>stored.filter(r=>r.seq>afterSeq).slice(0,limit));
 const confirm=vi.fn();
 await verifyDurableOutput([...rows].reverse(),read,confirm);
 expect(read.mock.calls).toEqual([[8,2],[998,3]]);
 expect(confirm).toHaveBeenCalledTimes(5);
});
it('does not confirm any row in a contradictory or incomplete group',async()=>{
 const confirm=vi.fn(),read=vi.fn(async()=>[stored[0]]);
 await expect(verifyDurableOutput(rows,read,confirm)).rejects.toThrow('does not match');
 expect(confirm).not.toHaveBeenCalled();
 await expect(verifyDurableOutput([rows[0]!,rows[0]!],read,confirm)).rejects.toThrow('ambiguous');
 expect(confirm).not.toHaveBeenCalled();
});
