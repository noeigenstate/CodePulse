import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_INK_PLAN } from '@codepulse/shared'
import { inkAllowsAmbient, inkFeatureAt } from '../apps/desktop/src/main/ambient-plan.js'
import { collectNews } from '../apps/desktop/src/main/ambient-sources.js'
test('fixed plans and bounded cycle slots select the intended content', () => {
  assert.equal(inkAllowsAmbient({ ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'work' }, 0), false)
  // A pinned pet is shown by the ambient service itself; automatic desk content stays off.
  assert.equal(
    inkAllowsAmbient({ ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'plugin:pet' }, 15 * 60000),
    false,
  )
  assert.equal(inkFeatureAt({ ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'todos' }, 0), 'todos')
  assert.equal(
    inkFeatureAt({ ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'plugin:calendar' }, 0),
    'ambient',
  )
  // Any whole-minute interval drives the slot boundaries.
  const every7 = { ...DEFAULT_INK_PLAN, intervalMinutes: 7 }
  assert.equal(inkAllowsAmbient(every7, 6 * 60000), false)
  assert.equal(inkAllowsAmbient(every7, 7 * 60000), true)
  assert.equal(inkAllowsAmbient(DEFAULT_INK_PLAN, 0), false)
  assert.equal(inkAllowsAmbient(DEFAULT_INK_PLAN, 15 * 60000), true)
  assert.equal(inkAllowsAmbient(DEFAULT_INK_PLAN, 30 * 60000), false)
})
test('tech source requests a bounded high-signal front page and uses a safe source link', async () => {
  const now = Date.now()
  const cards = await collectNews(now, async (url) => {
    const u = new URL(url)
    assert.equal(u.hostname, 'hn.algolia.com')
    assert.equal(u.searchParams.get('hitsPerPage'), '12')
    assert.match(u.searchParams.get('numericFilters')!, /points>=100/)
    return {
      hits: [
        {
          objectID: '123',
          title: 'A new discovery',
          points: 200,
          created_at_i: Math.floor(now / 1000),
          url: 'javascript:evil()',
        },
        { objectID: 'bad', title: 'bad', points: 500, created_at_i: Math.floor(now / 1000) },
      ],
    }
  })
  assert.equal(cards.length, 1)
  assert.equal(cards[0]!.url, 'https://news.ycombinator.com/')
  assert.equal(cards[0]!.life?.kind, 'hn')
  if (cards[0]!.life?.kind === 'hn')
    assert.deepEqual(
      cards[0]!.life.stories.map((s) => s.site),
      [''],
      'a script URL gives no site name',
    )
})
