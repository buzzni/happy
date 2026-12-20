import { randomUUID } from 'node:crypto'
import { matchBinding, params, requireOne, type Binding, type Database, type Sql } from './workflowStore'

type Entry = { request: string; subject: string; result: string | null }

// One instance per admitted source item. All references here are opaque; plaintext belongs on the worker.
export class WorkflowJournal {
  constructor(private db: Database, private binding: Binding, private item: string, private clock = Date.now) {}

  private locked<T>(fn: (tx: Sql) => Promise<T>) {
    return this.db.transaction(async tx => {
      requireOne((await tx.query(`SELECT b.id FROM wf_binding b JOIN wf_asset a ON a.id=b.asset
        JOIN wf_item i ON i.binding=b.id WHERE ${matchBinding} AND b.active AND i.item=$10 AND NOT i.done
        FOR UPDATE OF b,i`, [...params(this.binding), this.item])).rows)
      return fn(tx)
    })
  }

  private async reserve(tx: Sql, kind: string, source: string, identity: string) {
    const keys = [this.binding.destination, kind, source, identity, this.binding.id, this.item]
    const result = await tx.query(`INSERT INTO wf_guard VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(destination,kind,source,identity) DO UPDATE SET item=EXCLUDED.item
      WHERE wf_guard.binding=EXCLUDED.binding AND wf_guard.item=EXCLUDED.item RETURNING item`, keys)
    if (!result.rows.length) throw Error('conflict')
  }

  async open(step: string, subject: string) {
    return this.locked(async tx => {
      const b = this.binding
      const keys = [b.id, this.item, step]
      const prior = (await tx.query<Entry>(`SELECT request,subject,result FROM wf_effect
        WHERE binding=$1 AND item=$2 AND step=$3`, keys)).rows[0]
      if (prior) {
        if (prior.subject !== subject) throw Error('target changed')
        return { request: prior.request, fresh: false, result: prior.result ?? undefined }
      }
      if (step === 'issue') await this.reserve(tx, 'post', b.source, this.item)
      if (step === 'delegate') {
        requireOne((await tx.query(`SELECT request FROM wf_effect WHERE binding=$1 AND item=$2
          AND step='issue' AND result=$3`, [b.id, this.item, subject])).rows)
        await this.reserve(tx, 'issue', '', subject)
      }
      const request = randomUUID()
      await tx.query(`INSERT INTO wf_effect(binding,item,step,subject,request) VALUES($1,$2,$3,$4,$5)`,
        [...keys, subject, request])
      return { request, fresh: true, result: undefined }
    })
  }

  async settle(request: string, result: string) {
    if (!result.trim()) throw Error('invalid result')
    await this.locked(async tx => {
      requireOne((await tx.query(`UPDATE wf_effect SET result=$1 WHERE request=$2 AND binding=$3
        AND item=$4 AND (result IS NULL OR result=$1) RETURNING request`,
      [result, request, this.binding.id, this.item])).rows)
    })
  }

  async finish() {
    await this.locked(async tx => {
      requireOne((await tx.query(`UPDATE wf_item SET done=true WHERE binding=$1 AND item=$2 AND EXISTS
        (SELECT 1 FROM wf_effect WHERE binding=$1 AND item=$2 AND step='report' AND result IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM wf_effect WHERE binding=$1 AND item=$2 AND result IS NULL) RETURNING item`,
      [this.binding.id, this.item])).rows)
    })
  }
}
