/**
 * Reads cswap's own slot file to tell whether the accounts it last listed are still there, so that a turn does not
 * have to start cswap. The file never adds an account or a right: what it cannot confirm, the CLI answers.
 */
import { isAbsolute, join } from 'node:path'
import { managedSetupTokenId } from './claudeSetupToken'

type Account = { managedAccountId: string; disabled: boolean }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Where cswap keeps its slot list (claude_swap/paths.py get_backup_root). Null for a data folder it would expand
 * or ignore: the CLI answers then instead of a guess.
 */
export function swapRosterPath(homeDir: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'linux') return join(homeDir, '.claude-swap-backup', 'sequence.json')
  const data = env.XDG_DATA_HOME || join(homeDir, '.local', 'share')
  return isAbsolute(data) ? join(data, 'claude-swap', 'sequence.json') : null
}

/**
 * saycode-claude-swap 0.27.0b4 derives list order, synthetic email and disabled from
 * sequence.json on every system. The managed accounts it shows, in list order; null when
 * any slot is not in that shape.
 */
function rosterAccounts(text: string): Array<Account & { credentialGeneration: unknown }> | null {
  if (text.length > 1024 * 1024) return null
  let data: unknown
  try { data = JSON.parse(text) } catch { return null }
  if (!record(data) || !Array.isArray(data.sequence) || !record(data.accounts)
    || data.sequence.length !== Object.keys(data.accounts).length) return null

  const slots = new Set<number>()
  const accounts = new Map<string, Account & { credentialGeneration: unknown }>()
  for (const slot of data.sequence) {
    if (!Number.isSafeInteger(slot) || slot < 1 || slots.has(slot)) return null
    slots.add(slot)
    const row = data.accounts[String(slot)]
    if (!record(row) || typeof row.email !== 'string' || !row.email
      || (row.disabled !== undefined && typeof row.disabled !== 'boolean')) return null
    const id = managedSetupTokenId(row.email)
    if (!id) {
      if (row.managedAccountId != null) return null
      continue
    }
    if (accounts.has(id) || row.managedAccountId !== id || row.credentialType !== 'setup_token') return null
    accounts.set(id, { managedAccountId: id, disabled: row.disabled === true, credentialGeneration: row.credentialGeneration })
  }
  return [...accounts.values()]
}

/**
 * Compares only the two fields used by turn admission with a successful CLI observation; null when the file cannot
 * tell: not in the known shape, or the CLI named no account it could confirm.
 * Never introduce a new account, issue a credential or authorize a launch from the file.
 */
export function matchesSetupTokenRoster(text: string, expected: readonly Account[]): boolean | null {
  const accounts = rosterAccounts(text)
  if (!accounts || (expected.length === 0 && accounts.length === 0)) return null
  return accounts.length === expected.length
    && accounts.every((account, index) => account.managedAccountId === expected[index]!.managedAccountId && account.disabled === expected[index]!.disabled)
}

/** Whether the slot list still shows this account enabled at the generation cswap last exported for it. */
export function rosterHoldsSetupToken(text: string, managedAccountId: string, credentialGeneration: number): boolean {
  return !!rosterAccounts(text)?.some(account => account.managedAccountId === managedAccountId
    && account.credentialGeneration === credentialGeneration && !account.disabled)
}
