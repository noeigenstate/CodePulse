import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { detectAgents, publishStableHookLaunchers } from '@codepulse/local-server'
import { formatSqliteSizeDetail, StartupTimer } from '../apps/desktop/src/main/startup-timer.js'
import { AgentRefreshCoordinator } from '../apps/desktop/src/main/agent-refresh.js'
import { AssistantService } from '../apps/desktop/src/main/assistant-service.js'
import type { AssistantStore } from '../apps/desktop/src/main/assistant-store.js'
import type { AssistantProvider } from '../apps/desktop/src/main/assistant-provider.js'
import {
  attachWindowReveal,
  WINDOW_POST_LOAD_REVEAL_FALLBACK_MS,
  WINDOW_TIMEOUT_REVEAL_FALLBACK_MS,
  type RevealableWindow,
  type WindowRevealReason,
} from '../apps/desktop/src/main/window-reveal.js'

test('StartupTimer is a no-op when disabled and flushes early entries when enabled', async () => {
  const disabledLines: string[] = []
  const disabledFiles: string[] = []
  const off = new StartupTimer({
    enabled: false,
    sink: (line) => disabledLines.push(line),
    appendFile: (_path, content) => disabledFiles.push(content),
  })
  off.mark('module-loaded')
  assert.equal(
    off.measure('sync', () => 42),
    42,
  )
  assert.equal(await off.measureAsync('async', async () => 'ok'), 'ok')
  off.setLogFile('/tmp/ignored.log')
  assert.equal(disabledLines.length, 0)
  assert.equal(disabledFiles.length, 0)
  assert.equal(off.entries().length, 0)

  let clock = 100
  const lines: string[] = []
  const writes: Array<{ path: string; content: string }> = []
  const on = new StartupTimer({
    enabled: true,
    now: () => clock,
    startedAt: 100,
    sink: (line) => lines.push(line),
    appendFile: (path, content) => writes.push({ path, content }),
  })
  clock = 115
  on.mark('module-loaded')
  clock = 125
  on.measure('core-init', () => {
    clock = 140
  })
  assert.equal(writes.length, 0)

  on.setLogFile('/tmp/startup-timing.log')
  assert.equal(writes.length, 1)
  assert.match(writes[0]!.content, /module-loaded: 15\.0ms/)
  assert.match(writes[0]!.content, /core-init: 15\.0ms/)

  await on.measureAsync('local-server', async () => {
    clock = 175
  })
  assert.equal(writes.length, 2)
  assert.match(lines[2]!, /\+75\.0ms local-server: 35\.0ms/)
})

test('AgentRefreshCoordinator coalesces overlapping probes and upgrades when local server becomes ready', async () => {
  let now = 1_000
  const calls: boolean[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  const coordinator = new AgentRefreshCoordinator({
    ttlMs: 15_000,
    now: () => now,
    run: async (ready) => {
      calls.push(ready)
      if (calls.length === 1) await firstGate
      return [
        {
          id: 'codex',
          type: 'codex',
          name: 'Codex',
          installed: true,
          configured: ready,
        },
      ]
    },
  })

  const p1 = coordinator.refresh(false)
  const p2 = coordinator.refresh(false)
  const p3 = coordinator.refresh(true)
  releaseFirst()

  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1[0]!.configured, false)
  assert.equal(r2[0]!.configured, false)
  assert.equal(r3[0]!.configured, true)
  assert.deepEqual(calls, [false, true])

  // Subsequent call within TTL reuses cached ready result without re-probing.
  now += 2_000
  const r4 = await coordinator.refresh(true)
  assert.equal(r4[0]!.configured, true)
  assert.deepEqual(calls, [false, true])

  // After TTL expires, refreshes again.
  now += 20_000
  await coordinator.refresh(true)
  assert.deepEqual(calls, [false, true, true])
})

test('detectAgents runs CLI probes concurrently while keeping deterministic agent order', async () => {
  let active = 0
  let peakConcurrency = 0
  const agents = await detectAgents({
    platform: 'win32',
    env: {
      CLAUDE_CLI_PATH: 'claude',
      CODEX_CLI_PATH: 'codex',
      GROK_CLI_PATH: 'grok',
      KIMI_CLI_PATH: 'kimi',
      OPENCODE_CLI_PATH: 'opencode',
      ANTIGRAVITY_CLI_PATH: 'antigravity',
    },
    runCommand: async (command) => {
      active += 1
      peakConcurrency = Math.max(peakConcurrency, active)
      await new Promise((resolve) => setTimeout(resolve, 15))
      active -= 1
      return { ok: true, stdout: `${command} 1.0.0` }
    },
  })

  assert.ok(peakConcurrency >= 4, `expected parallel probes, saw peak ${peakConcurrency}`)
  assert.deepEqual(
    agents.map((a) => a.type),
    ['claude_code', 'codex', 'grok', 'kimi', 'opencode', 'antigravity'],
  )
})

test('publishStableHookLaunchers skips rewriting unchanged launchers on repeat startup', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codepulse-launchers-'))
  t.after(() => void rm(home, { recursive: true, force: true }))
  const hookBinDir = join(home, 'install', 'bin')

  const stableBin = await publishStableHookLaunchers({ homeDir: home, hookBinDir })
  const runtimePath = join(home, '.codepulse', 'hook-runtime.json')
  const launcherPath = join(stableBin, 'claude-hook.js')
  const firstRuntime = await readFile(runtimePath, 'utf8')
  const firstStat = await stat(launcherPath)

  await new Promise((resolve) => setTimeout(resolve, 25))
  await publishStableHookLaunchers({ homeDir: home, hookBinDir })

  assert.equal(await readFile(runtimePath, 'utf8'), firstRuntime)
  assert.equal((await stat(launcherPath)).mtimeMs, firstStat.mtimeMs)
})

test('AssistantService.tick avoids redundant announcement pruning writes when idle', () => {
  let pruneCalls = 0
  const store = {
    announcements: () => [],
    due: () => [],
    pruneAnnouncements: () => {
      pruneCalls += 1
    },
    list: () => [],
    memories: () => [],
  } as unknown as AssistantStore
  const provider = {} as AssistantProvider

  const service = new AssistantService({
    store,
    provider,
    keys: () => ({ llmKey: '', speechAppKey: '', speechToken: '' }),
    save: () => {},
    changed: () => {},
    notify: () => false,
    now: () => 100_000,
  })

  service.tick()
  service.tick()
  service.tick()
  assert.equal(pruneCalls, 1)
})

test('formatSqliteSizeDetail formats database and WAL sizes for startup timing entries', () => {
  const sizes = new Map<string, number>([
    ['/data/codepulse.sqlite', Math.round(281.4 * 1024 * 1024)],
    ['/data/codepulse.sqlite-wal', Math.round(4.5 * 1024 * 1024)],
  ])
  assert.equal(
    formatSqliteSizeDetail('/data/codepulse.sqlite', (p) => sizes.get(p)),
    'db=281.4MB, wal=4.5MB',
  )
  assert.equal(
    formatSqliteSizeDetail('/data/missing.sqlite', () => undefined),
    undefined,
  )

  let clock = 50
  const lines: string[] = []
  const timer = new StartupTimer({
    enabled: true,
    now: () => clock,
    startedAt: 0,
    sink: (line) => lines.push(line),
    appendFile: () => {},
  })
  timer.measure(
    'db-open',
    () => {
      clock += 120
    },
    formatSqliteSizeDetail('/data/codepulse.sqlite', (p) => sizes.get(p)),
  )
  timer.measure(
    'db-prune-events',
    () => {
      clock += 45
    },
    formatSqliteSizeDetail('/data/codepulse.sqlite', (p) => sizes.get(p)),
  )
  assert.match(lines[0]!, /db-open: 120\.0ms \(db=281\.4MB, wal=4\.5MB\)/)
  assert.match(lines[1]!, /db-prune-events: 45\.0ms \(db=281\.4MB, wal=4\.5MB\)/)
})

function createFakeRevealWindow() {
  const winEvents = new EventEmitter()
  const webEvents = new EventEmitter()
  let visible = false
  let destroyed = false
  let showCalls = 0
  const win: RevealableWindow = {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    show: () => {
      showCalls += 1
      visible = true
      winEvents.emit('show')
    },
    on: (event, listener) => {
      winEvents.on(event, listener)
      return win
    },
    webContents: {
      once: (event, listener) => {
        webEvents.once(event, listener)
        return webEvents
      },
    },
  }
  return {
    win,
    winEvents,
    webEvents,
    showCalls: () => showCalls,
    isVisible: () => visible,
    destroy: () => {
      destroyed = true
      winEvents.emit('closed')
    },
  }
}

test('attachWindowReveal reveals after did-finish-load or timeout when ready-to-show is dropped, without showing hidden launches', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    // 1. ready-to-show dropped after did-finish-load -> fallback reveals window and unblocks deferred init.
    const dropped = createFakeRevealWindow()
    const droppedReasons: WindowRevealReason[] = []
    attachWindowReveal(dropped.win, {
      shouldShow: () => true,
      onSettled: (reason) => droppedReasons.push(reason),
    })
    dropped.webEvents.emit('did-finish-load')
    assert.equal(dropped.showCalls(), 0, 'gives normal ready-to-show a short grace period')
    t.mock.timers.tick(WINDOW_POST_LOAD_REVEAL_FALLBACK_MS)
    assert.equal(dropped.showCalls(), 1)
    assert.deepEqual(droppedReasons, ['did-finish-load'])
    // Hard timeout and late ready-to-show must not double-trigger show or deferred init.
    t.mock.timers.tick(WINDOW_TIMEOUT_REVEAL_FALLBACK_MS)
    dropped.winEvents.emit('ready-to-show')
    assert.equal(dropped.showCalls(), 1)
    assert.deepEqual(droppedReasons, ['did-finish-load'])

    // 2. Neither ready-to-show nor did-finish-load arrives -> short timeout reveals window and runs deferred init.
    const stalled = createFakeRevealWindow()
    const stalledReasons: WindowRevealReason[] = []
    attachWindowReveal(stalled.win, {
      shouldShow: () => true,
      onSettled: (reason) => stalledReasons.push(reason),
    })
    t.mock.timers.tick(WINDOW_TIMEOUT_REVEAL_FALLBACK_MS)
    assert.equal(stalled.showCalls(), 1)
    assert.deepEqual(stalledReasons, ['timeout'])

    // 3. Hidden / start-to-tray launch -> fallback must NOT call show(), yet deferred init still runs.
    const hidden = createFakeRevealWindow()
    const hiddenReasons: WindowRevealReason[] = []
    attachWindowReveal(hidden.win, {
      shouldShow: () => false,
      onSettled: (reason) => hiddenReasons.push(reason),
    })
    hidden.webEvents.emit('did-finish-load')
    t.mock.timers.tick(WINDOW_POST_LOAD_REVEAL_FALLBACK_MS)
    assert.equal(hidden.showCalls(), 0, 'hidden startup must never be shown by fallback')
    assert.deepEqual(hiddenReasons, ['did-finish-load'])

    // 4. Normal ready-to-show wins immediately and cancels fallbacks.
    const normal = createFakeRevealWindow()
    const normalReasons: WindowRevealReason[] = []
    attachWindowReveal(normal.win, {
      shouldShow: () => true,
      onSettled: (reason) => normalReasons.push(reason),
    })
    normal.webEvents.emit('did-finish-load')
    normal.winEvents.emit('ready-to-show')
    t.mock.timers.tick(WINDOW_TIMEOUT_REVEAL_FALLBACK_MS)
    assert.equal(normal.showCalls(), 1)
    assert.deepEqual(normalReasons, ['ready-to-show'])
  } finally {
    t.mock.timers.reset()
  }
})
