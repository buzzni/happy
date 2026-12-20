import { expect, it } from 'vitest'
import { collectWorkflowItems } from './workflowSource'
const window = { after: 100, until: 200, source: 's' }
const item = { id: '글', micros: '100001', kind: 'original' }
const ready = async () => true
it('keeps the exact lower bound, skips replies and deduplicates replays', async () => {
  const result = await collectWorkflowItems(window, ready, async q => ({
    source: q.source, next: q.cursor ? null : '다음',
    items: [item, { ...item, id: 'old', micros: '100000' }, { ...item, id: 'reply', kind: 'reply' },
      { ...item, id: 'last', micros: '200000' }],
  }))
  expect(result).toEqual(['글', 'last'])
})
it('discards partial reads on revoked access, invalid pages and cursor loops', async () => {
  let active = true
  const page = { source: 's', next: null, items: [item] }
  await expect(collectWorkflowItems(window, async () => active, async () => {
    active = false
    return page
  })).rejects.toThrow('access')
  for (const bad of [{ source: 'other' }, { next: 'loop' }, { items: [{ ...item, micros: 'broken' }] }]) {
    await expect(collectWorkflowItems(window, ready, async () => ({ ...page, ...bad }))).rejects.toThrow()
  }
})
