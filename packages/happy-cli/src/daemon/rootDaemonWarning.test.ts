import { describe, expect, it } from 'vitest'
import { rootDaemonWarning } from './rootDaemonWarning'

// Desktop specs/headless-standalone-server R20 (T31): warn, do not refuse, and do not change the
// permission mode behind the user's back. aplus-dev-studio specs/root-daemon-claude-mode R5: say what to do.
describe('rootDaemonWarning', () => {
  it('warns a root daemon without a root mode and names both ways out', () => {
    const warning = rootDaemonWarning(0, undefined)
    expect(warning).toMatch(/root/)
    expect(warning).toMatch(/regular user/)
    expect(warning).toMatch(/happy root-mode ask/)
    expect(warning).toMatch(/happy root-mode sandbox/)
  })

  it('stays quiet once a root mode was chosen', () => {
    expect(rootDaemonWarning(0, 'ask')).toBeNull()
    expect(rootDaemonWarning(0, 'sandbox')).toBeNull()
  })

  it('stays quiet for regular users and platforms without uids', () => {
    expect(rootDaemonWarning(1000, undefined)).toBeNull()
    expect(rootDaemonWarning(undefined, undefined)).toBeNull()
  })
})
