import { randomUUID } from 'node:crypto'

export type Owner = { account: string; org: string }
export type Binding = Owner & {
  id: string; asset: string; version: number; machine: string
  source: string; destination: string; config: string
}
type Route = 'ask' | 'bug' | 'summary' | 'skip'
type Lease = { due: number; ticket: string; after: number; until: number; definition: string }
export interface Sql {
  query<T>(sql: string, args?: unknown[]): Promise<{ rows: T[] }>
}
export interface Database extends Sql {
  transaction<T>(fn: (tx: Sql) => Promise<T>): Promise<T>
}

export const matchBinding = `b.id=$1 AND a.id=b.asset AND a.account=$2 AND a.org=$3 AND
  b.asset=$4 AND b.version=$5 AND b.machine=$6 AND b.source=$7 AND b.destination=$8 AND b.config=$9`
export function params(b: Binding) {
  return [b.id, b.account, b.org, b.asset, b.version, b.machine, b.source, b.destination, b.config]
}
export function requireOne(rows: unknown[]) {
  if (rows.length !== 1) throw Error('stale or unavailable workflow')
}

// Server-internal. Account scope comes from authentication, references are opaque and
// config/definition must already be sealed for their readers by the existing key service.
export class WorkflowStore {
  constructor(private db: Database, private clock = Date.now) {}

  async save(owner: Owner, asset: string, expected: number, definition: string) {
    if (!definition || !Number.isSafeInteger(expected) || expected < 0) throw Error('invalid version')
    return this.db.transaction(async tx => {
      const ids = [asset, owner.account, owner.org]
      if (!expected) {
        await tx.query('INSERT INTO wf_asset(id,account,org,latest) VALUES ($1,$2,$3,1)', ids)
      } else {
        requireOne((await tx.query(`UPDATE wf_asset SET latest=latest+1 WHERE id=$1
          AND account=$2 AND org=$3 AND latest=$4 RETURNING id`, [...ids, expected])).rows)
      }
      await tx.query('INSERT INTO wf_version(asset,version,definition) VALUES ($1,$2,$3)', [asset, expected + 1, definition])
      return expected + 1
    })
  }

  async register(b: Binding) {
    requireOne((await this.db.query(`INSERT INTO wf_binding(id,asset,version,machine,source,destination,config)
      SELECT $1,id,$5,$6,$7,$8,$9 FROM wf_asset WHERE account=$2 AND org=$3 AND id=$4 RETURNING id`, params(b))).rows)
  }

  // Re-enabling keeps the last committed watermark.
  async activate(b: Binding, firstDue?: number) {
    const now = this.clock()
    const due = firstDue ?? now + 3600000
    if (!Number.isSafeInteger(due) || due <= now) throw Error('invalid schedule')
    requireOne((await this.db.query(`UPDATE wf_binding b SET active=true, position=COALESCE(position,$10), due=$11
      FROM wf_asset a WHERE ${matchBinding} AND NOT b.active RETURNING b.id`, [...params(b), now, due])).rows)
  }

  async pause(b: Binding) {
    await this.db.transaction(async tx => {
      requireOne((await tx.query(`UPDATE wf_binding b SET active=false, ticket=NULL, expires=NULL, boundary=NULL
        FROM wf_asset a WHERE ${matchBinding} RETURNING b.id`, params(b))).rows)
      await tx.query(`UPDATE wf_approval SET expires=0 WHERE binding=$1 AND state IN ('pending','approved')`, [b.id])
    })
  }

  async claim(b: Binding): Promise<Lease | null> {
    const until = this.clock()
    const ticket = randomUUID()
    const result = await this.db.query<{ due: string; position: string; definition: string }>(`
      UPDATE wf_binding b SET ticket=$10, expires=$11, boundary=$12
      FROM wf_asset a, wf_version v WHERE ${matchBinding} AND b.active
      AND v.asset=b.asset AND v.version=b.version AND b.due <= $12 AND (b.ticket IS NULL OR b.expires <= $12)
      RETURNING b.position,b.due,v.definition`, [...params(b), ticket, until + 60000, until])
    const row = result.rows[0]
    return row ? { due: Number(row.due), ticket, after: Number(row.position), until, definition: row.definition } : null
  }

  async commit(b: Binding, lease: Lease, items: string[], nextDue?: number) {
    if (nextDue !== undefined && (!Number.isSafeInteger(nextDue) || nextDue <= lease.until)) throw Error('invalid schedule')
    await this.db.transaction(async tx => {
      requireOne((await tx.query(`UPDATE wf_binding b SET ticket=NULL, expires=NULL, boundary=NULL,
        position=$11, due=COALESCE($14::bigint, due + (1 + ($11::bigint - due) / 3600000) * 3600000)
        FROM wf_asset a WHERE ${matchBinding} AND b.active AND b.ticket=$10 AND b.boundary=$11
        AND b.position=$12 AND expires > $13 RETURNING b.id`,
      [...params(b), lease.ticket, lease.until, lease.after, this.clock(), nextDue ?? null])).rows)
      await tx.query(`INSERT INTO wf_item(binding,item) SELECT $1,unnest($2::text[])
        ON CONFLICT DO NOTHING`, [b.id, items])
    })
  }

  async active(b: Binding) {
    const result = await this.db.query<{ definition: string }>(`SELECT v.definition FROM wf_binding b
      JOIN wf_asset a ON a.id=b.asset JOIN wf_version v ON v.asset=b.asset AND v.version=b.version
      WHERE ${matchBinding} AND b.active`, params(b))
    return result.rows[0]?.definition ?? null
  }

  async pin(b: Binding, item: string, route: Route) {
    const result = await this.db.query<{ route: Route }>(`UPDATE wf_item i SET route=COALESCE(i.route,$11),
      done=COALESCE(i.route,$11)='skip' FROM wf_binding b, wf_asset a
      WHERE ${matchBinding} AND b.active AND i.binding=b.id AND i.item=$10 AND NOT i.done RETURNING i.route`,
    [...params(b), item, route])
    requireOne(result.rows)
    return result.rows[0].route
  }

  async backlog(b: Binding) {
    const result = await this.db.query<{ item: string; route: Route | null }>(`SELECT i.item,i.route FROM wf_item i
      JOIN wf_binding b ON b.id=i.binding JOIN wf_asset a ON a.id=b.asset
      WHERE ${matchBinding} AND b.active AND NOT i.done ORDER BY i.item`, params(b))
    return result.rows
  }
}
