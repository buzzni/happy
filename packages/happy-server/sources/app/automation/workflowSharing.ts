import { randomUUID } from 'node:crypto'
import { requireOne, type Database, type Owner, type Sql } from './workflowStore'

type Rules = {
  mode: 'pr' | 'summary'; suggestions: 'ask' | 'report'
  weekdays: boolean; cadence: 'hourly' | 'daily' | 'weekly'
}
type Share = { publisher: string; id: string; version: number; rules: Rules }
type Copy = { asset: string; received: number; applied: number; latest: number }

function snapshot(input: unknown): Rules {
  if (!input || typeof input !== 'object' || Object.keys(input).sort().join(',') !== 'cadence,mode,suggestions,weekdays') {
    throw Error('unsupported fields')
  }
  const { mode, suggestions, weekdays, cadence } = input as Rules
  if ((mode !== 'pr' && mode !== 'summary') || (suggestions !== 'ask' && suggestions !== 'report') ||
      (mode === 'summary' && suggestions !== 'report') || typeof weekdays !== 'boolean' ||
      !['hourly', 'daily', 'weekly'].includes(cadence)) throw Error('unsupported rules')
  return { mode, suggestions, weekdays, cadence }
}

const visible = `SELECT a.account AS publisher,s.id,s.version,s.rules FROM wf_share s JOIN wf_asset a ON a.id=s.asset
  WHERE a.org=$1 AND a.account<>$2 AND (s.recipient IS NULL OR s.recipient=$2) AND NOT s.ended`

export class WorkflowSharing {
  constructor(
    private db: Database,
    private member: (owner: Owner, tx: Sql) => Promise<boolean>,
    private portable: (owner: Owner, sealed: string) => Promise<Rules>,
    private seal: (recipient: Owner, rules: Rules) => Promise<string>,
  ) {}

  // Explicitly reviewed portable fields only. Neither the private ciphertext nor binding is copied.
  async publish(actor: Owner, asset: string, version: number, to: string | null, reviewed: unknown, update?: string) {
    const rules = snapshot(reviewed)
    return this.db.transaction(async tx => {
      if (await this.member(actor, tx) !== true || (to !== null && (!to || to === actor.account ||
          await this.member({ ...actor, account: to }, tx) !== true))) throw Error('denied')
      if ((await tx.query('SELECT 1 FROM wf_copy WHERE asset=$1', [asset])).rows.length) throw Error('denied')
      const versionRow = await tx.query<{ definition: string }>(`SELECT v.definition FROM wf_version v
        JOIN wf_asset a ON a.id=v.asset WHERE a.org=$1 AND a.account=$2 AND a.id=$3 AND v.version=$4`,
      [actor.org, actor.account, asset, version])
      requireOne(versionRow.rows)
      const stored = snapshot(await this.portable(actor, versionRow.rows[0].definition))
      if (JSON.stringify(stored) !== JSON.stringify(rules)) throw Error('review mismatch')
      const id = update ?? randomUUID()
      const keys = [actor.org, actor.account, asset, version, to, JSON.stringify(rules), id]
      const result = update === undefined
        ? await tx.query(`INSERT INTO wf_share(asset,version,recipient,rules,id)
            SELECT a.id,$4,$5,$6,$7 FROM wf_asset a WHERE a.org=$1 AND a.account=$2 AND a.id=$3 RETURNING id`, keys)
        : await tx.query(`UPDATE wf_share s SET version=$4,rules=$6 FROM wf_asset a WHERE a.org=$1 AND a.account=$2
            AND a.id=$3 AND s.asset=a.id AND s.version<$4 AND s.recipient IS NOT DISTINCT FROM $5
            AND s.id=$7 AND NOT s.ended RETURNING s.id`, keys)
      requireOne(result.rows)
      return id
    })
  }

  async list(actor: Owner) {
    return this.db.transaction(async tx => {
      if (await this.member(actor, tx) !== true) return []
      const { rows } = await tx.query<Share>(visible, [actor.org, actor.account])
      const active = new Map<string, boolean>()
      for (const { publisher } of rows) {
        if (!active.has(publisher)) active.set(publisher, await this.member({ org: actor.org, account: publisher }, tx))
      }
      return rows.filter(row => active.get(row.publisher) === true).map(({ id, version, rules }) => ({ id, version, rules }))
    })
  }

  async end(actor: Owner, id: string) {
    requireOne((await this.db.query(`UPDATE wf_share s SET ended=true FROM wf_asset a WHERE a.id=s.asset
      AND a.org=$1 AND a.account=$2 AND s.id=$3 RETURNING s.id`, [actor.org, actor.account, id])).rows)
  }

  async copy(actor: Owner, id: string, reviewed: number, expectedLocal?: number) {
    return this.db.transaction(async tx => {
      const keys = [actor.org, actor.account, id]
      const share = (await tx.query<Share>(visible + ' AND s.id=$3 FOR UPDATE OF s', keys)).rows[0]
      if (!share || share.version !== reviewed || await this.member(actor, tx) !== true ||
          await this.member({ org: actor.org, account: share.publisher }, tx) !== true) throw Error('unavailable')
      const old = (await tx.query<Copy>(`SELECT c.asset,c.received,c.applied,a.latest FROM wf_copy c
        JOIN wf_asset a ON a.id=c.asset WHERE c.org=$1 AND c.account=$2 AND c.share=$3 FOR UPDATE OF a`, keys)).rows[0]
      if (old?.received === reviewed) return old.asset
      if (old && (old.latest !== old.applied || expectedLocal !== old.latest)) throw Error('conflict')
      const asset = old?.asset ?? randomUUID()
      const next = (old?.latest ?? 0) + 1
      const definition = await this.seal(actor, snapshot(share.rules))
      if (!definition) throw Error('missing recipient envelope')
      if (old) {
        await tx.query('UPDATE wf_asset SET latest=$2 WHERE id=$1', [asset, next])
        await tx.query('UPDATE wf_copy SET received=$2,applied=$3 WHERE asset=$1', [asset, reviewed, next])
      } else {
        await tx.query('INSERT INTO wf_asset(org,account,id,latest) VALUES($1,$2,$3,1)', [actor.org, actor.account, asset])
        await tx.query(`INSERT INTO wf_copy(org,account,share,asset,received,applied)
          VALUES($1,$2,$3,$4,$5,1)`, [...keys, asset, reviewed])
      }
      await tx.query('INSERT INTO wf_version(asset,version,definition) VALUES($1,$2,$3)', [asset, next, definition])
      return asset
    })
  }
}
