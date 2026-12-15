import { managedSetupTokenId } from './claudeSetupToken'

type Account = { managedAccountId: string; disabled: boolean }
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Windows saycode-claude-swap 0.27.0b4 derives list order, synthetic email and
 * disabled from sequence.json. Compare only the two fields used by turn
 * admission with a successful CLI observation. Never introduce a new account,
 * issue a credential or authorize a launch from the file.
 */
export function matchesWindowsSetupTokenRoster(text: string, expected: readonly Account[]): boolean {
  if (!expected.length || text.length > 1024 * 1024) return false
  let data: unknown
  try { data = JSON.parse(text) } catch { return false }
  if (!record(data) || !Array.isArray(data.sequence) || !record(data.accounts)
    || data.sequence.length !== Object.keys(data.accounts).length) return false

  const slots = new Set<number>()
  const seen = new Set<string>()
  for (const slot of data.sequence) {
    if (!Number.isSafeInteger(slot) || slot < 1 || slots.has(slot)) return false
    slots.add(slot)
    const row = data.accounts[String(slot)]
    if (!record(row) || typeof row.email !== 'string' || !row.email
      || (row.disabled !== undefined && typeof row.disabled !== 'boolean')) return false
    const id = managedSetupTokenId(row.email)
    if (!id) {
      if (row.managedAccountId != null) return false
      continue
    }
    const prior = expected[seen.size]
    if (seen.has(id) || row.managedAccountId !== id || row.credentialType !== 'setup_token'
      || prior?.managedAccountId !== id || prior.disabled !== (row.disabled === true)) return false
    seen.add(id)
  }
  return seen.size === expected.length
}
