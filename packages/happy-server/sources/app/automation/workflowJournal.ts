import { randomUUID } from 'node:crypto'
import { matchBinding, params, requireOne, type Owner, type Binding, type Database, type Sql } from './workflowStore'

const previous = new Map([
  ['delegate', 'issue'], ['reproduce', 'delegate'], ['fix', 'reproduce'], ['clean', 'fix'],
  ['review', 'clean'], ['verify', 'review'], ['draft', 'verify'], ['dm', 'report'],
])

type Entry = { request: string; subject: string; result: string | null }

// One instance per admitted source item. All references here are opaque; plaintext belongs on the worker.
export class WorkflowJournal {
  constructor(private db: Database, private binding: Binding, private item: string, private clock = Date.now) {}

  private locked<T>(fn: (tx: Sql, route: string | null) => Promise<T>) {
    return this.db.transaction(async tx => {
      const { rows } = await tx.query<{ route: string | null }>(`SELECT i.route FROM wf_binding b JOIN wf_asset a ON a.id=b.asset
        JOIN wf_item i ON i.binding=b.id WHERE ${matchBinding} AND b.active AND i.item=$10 AND NOT i.done
        FOR UPDATE OF b,i`, [...params(this.binding), this.item])
      requireOne(rows)
      return fn(tx, rows[0].route)
    })
  }

  private async reserve(tx: Sql, kind: string, source: string, identity: string) {
    const keys = [this.binding.destination, kind, source, identity, this.binding.id, this.item]
    const result = await tx.query(`INSERT INTO wf_guard VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(destination,kind,source,identity) DO UPDATE SET item=EXCLUDED.item
      WHERE wf_guard.binding=EXCLUDED.binding AND wf_guard.item=EXCLUDED.item RETURNING item`, keys)
    if (!result.rows.length) throw Error('conflict')
  }

  async approval(head: string) {
    return this.locked(async tx => {
      const keys = [this.binding.id, this.item, head]
      requireOne((await tx.query(`SELECT request FROM wf_effect WHERE binding=$1 AND item=$2
        AND step='verify' AND subject=$3 AND result=$3`, keys)).rows)
      const now = this.clock()
      await tx.query(`INSERT INTO wf_approval(binding,item,head,id,expires) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(binding,item) DO UPDATE SET id=EXCLUDED.id,expires=EXCLUDED.expires,state='pending'
        WHERE wf_approval.expires <= $6 AND wf_approval.state IN ('pending','approved')
        AND wf_approval.head=EXCLUDED.head`, [...keys, randomUUID(), now + 900000, now])
      const { rows } = await tx.query<{ id: string; state: string }>(
        'SELECT id,state FROM wf_approval WHERE binding=$1 AND item=$2 AND head=$3', keys)
      requireOne(rows)
      return rows[0]
    })
  }

  async question() {
    return this.locked(async tx => {
      const now = this.clock()
      const keys = [this.binding.id, this.item]
      await tx.query(`UPDATE wf_item SET question_id=$3,question_expires=$4
        WHERE binding=$1 AND item=$2 AND route='ask' AND (question_id IS NULL OR question_expires <= $5)`,
      [...keys, randomUUID(), now + 900000, now])
      const { rows } = await tx.query<{ question_id: string }>(
        "SELECT question_id FROM wf_item WHERE binding=$1 AND item=$2 AND route='ask'", keys)
      requireOne(rows)
      return rows[0].question_id
    })
  }

  async answer(actor: Owner, id: string, answer: 'summary' | 'skip') {
    if (actor.account !== this.binding.account || actor.org !== this.binding.org) throw Error('wrong owner')
    if (answer !== 'summary' && answer !== 'skip') throw Error('invalid answer')
    await this.locked(async tx => {
      requireOne((await tx.query(`UPDATE wf_item SET route=$3,done=$4,question_id=NULL,question_expires=NULL
        WHERE binding=$1 AND item=$2 AND route='ask' AND question_id=$5 AND question_expires>$6
        RETURNING item`, [this.binding.id, this.item, answer, answer === 'skip', id, this.clock()])).rows)
    })
  }

  async decide(actor: Owner, id: string, head: string, allow: boolean) {
    if (actor.account !== this.binding.account || actor.org !== this.binding.org) throw Error('wrong owner')
    await this.locked(async tx => {
      requireOne((await tx.query(`UPDATE wf_approval SET state=$1 WHERE binding=$2 AND item=$3 AND id=$4
        AND head=$5 AND expires > $6 AND state='pending' RETURNING id`,
      [allow === true ? 'approved' : 'declined', this.binding.id, this.item, id, head, this.clock()])).rows)
      if (allow !== true) await tx.query('UPDATE wf_item SET done=true WHERE binding=$1 AND item=$2',
        [this.binding.id, this.item])
    })
  }

  async open(step: string, subject: string) {
    return this.locked(async (tx, route) => {
      if (route !== 'bug' && route !== 'summary') throw Error('unresolved route')
      if (route === 'summary' && step !== 'report' && step !== 'dm') throw Error('report only')
      if (step === 'report' && route === 'summary' && subject !== this.item) throw Error('wrong item')
      const b = this.binding
      const keys = [b.id, this.item, step]
      const prior = (await tx.query<Entry>(`SELECT request,subject,result FROM wf_effect
        WHERE binding=$1 AND item=$2 AND step=$3`, keys)).rows[0]
      if (prior) {
        if (prior.subject !== subject) throw Error('target changed')
        return { request: prior.request, fresh: false as const, result: prior.result ?? undefined }
      }
      if (step === 'issue') {
        if (subject !== this.item) throw Error('wrong item')
        await this.reserve(tx, 'post', b.source, this.item)
      }
      const predecessor = step === 'report' && route === 'bug' ? 'draft' : previous.get(step)
      if (predecessor) {
        requireOne((await tx.query(`SELECT request FROM wf_effect WHERE binding=$1 AND item=$2
          AND step=$3 AND result=$4`, [b.id, this.item, predecessor, subject])).rows)
      } else if (step !== 'issue' && step !== 'report') throw Error('unsupported step')
      if (step === 'delegate') {
        await this.reserve(tx, 'issue', '', subject)
      }
      if (step === 'draft') {
        requireOne((await tx.query(`UPDATE wf_approval SET state='used' WHERE binding=$1 AND item=$2
          AND head=$3 AND expires > $4 AND state='approved' RETURNING id`, [b.id, this.item, subject, this.clock()])).rows)
      }
      const request = randomUUID()
      await tx.query(`INSERT INTO wf_effect(binding,item,step,subject,request) VALUES($1,$2,$3,$4,$5)`,
        [...keys, subject, request])
      return { request, fresh: true as const, cancelUnsent: () => this.cancelUnsent(request) }
    })
  }

  // Only the creating worker receives this capability, and only before calling a transport.
  // Scope it to the fresh request even when a pause has already invalidated the binding.
  private async cancelUnsent(request: string) {
    await this.db.transaction(async tx => {
      const b = this.binding
      const { rows } = await tx.query<{ step: string }>(`DELETE FROM wf_effect e USING wf_binding b,wf_asset a
        WHERE ${matchBinding} AND e.binding=b.id AND e.item=$10 AND e.request=$11 AND e.result IS NULL
        RETURNING e.step`, [...params(b), this.item, request])
      const step = rows[0]?.step
      if (step === 'issue' || step === 'delegate') {
        // Cancelling the handoff must not relinquish the already created issue's source post.
        requireOne((await tx.query(`DELETE FROM wf_guard WHERE binding=$1 AND item=$2 AND kind=$3 RETURNING item`,
          [b.id, this.item, step === 'issue' ? 'post' : 'issue'])).rows)
      }
      if (step === 'draft') {
        requireOne((await tx.query(`DELETE FROM wf_approval WHERE binding=$1 AND item=$2
          AND state='used' RETURNING id`, [b.id, this.item])).rows)
      }
    })
  }

  async settle(request: string, result: string) {
    if (!result.trim()) throw Error('invalid result')
    await this.locked(async tx => {
      requireOne((await tx.query(`UPDATE wf_effect SET result=$1 WHERE request=$2 AND binding=$3
        AND item=$4 AND (step NOT IN ('verify','review') OR subject=$1) AND (result IS NULL OR result=$1) RETURNING request`,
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
