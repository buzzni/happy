import { managedSetupTokenId } from './claudeSetupToken'

type Account = { managedAccountId: string; disabled: boolean }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * saycode-claude-swap 0.27.0b4 derives list order, synthetic email and disabled from
 * sequence.json on every system. The managed accounts it shows, in list order; null when
 * any slot is not in that shape.
 */
function rosterAccounts(text: string): Account[] | null {
  if (text.length > 1024 * 1024) return null
  let data: unknown
  try { data = JSON.parse(text) } catch { return null }
  if (!record(data) || !Array.isArray(data.sequence) || !record(data.accounts)
    || data.sequence.length !== Object.keys(data.accounts).length) return null

  const slots = new Set<number>()
  const accounts = new Map<string, Account>()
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
    accounts.set(id, { managedAccountId: id, disabled: row.disabled === true })
  }
  return [...accounts.values()]
}

/**
 * Compares only the two fields used by turn admission with a successful CLI observation.
 * Never introduce a new account, issue a credential or authorize a launch from the file.
 */
export function matchesSetupTokenRoster(text: string, expected: readonly Account[]): boolean {
  const accounts = rosterAccounts(text)
  return !!accounts && expected.length > 0 && accounts.length === expected.length
    && accounts.every((account, index) => account.managedAccountId === expected[index]!.managedAccountId && account.disabled === expected[index]!.disabled)
}
