import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { FSWatcher } from 'node:fs'
import { appendFile, mkdir, rm, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { StatusHub } from '@codepulse/core'
import { TurnState } from '@codepulse/shared'
import {
  ACTIVE_STEADY_INTERVAL_MS,
  CLI_ALIVE_CACHE_MS,
  IDLE_STEADY_INTERVAL_MS,
  invalidateCliAliveNegativeCache,
  isCliProcessAlive,
  isCliToolInstalled,
  SessionSyncService,
  type CodexRolloutSnapshot,
} from '@codepulse/local-server'
import {
  CODEX_ROLLOUT_DISCOVERY_LIMITS,
  listLiveCodexRollouts,
  shouldTriggerWatchSync,
  type CodexRolloutDiscoveryFs,
} from '../packages/local-server/src/session-sync.js'

test('SessionSyncService hydrates Codex project from local rollout within one scan', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-')
  const sessions = join(home, 'sessions', '2026', '07', '14')
  const sessionId = '019f7000-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/background-task'
  const rollout = join(sessions, `rollout-2026-07-14T12-00-00-${sessionId}.jsonl`)
  const futureReset = Math.floor(Date.now() / 1000) + 86_400

  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: sessionId, cwd },
      }),
      JSON.stringify({
        timestamp: '2026-07-14T12:00:00.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.6-sol', effort: 'max' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'noise', value: 'x'.repeat(600_000) },
      }),
      JSON.stringify({
        timestamp: '2026-07-14T12:01:00.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-5.6-terra', effort: 'ultra' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 51200, output_tokens: 100, total_tokens: 51300 },
          },
          rate_limits: {
            limit_id: 'codex',
            primary: {
              used_percent: 37,
              window_minutes: 10080,
              resets_at: futureReset,
            },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )
  const now = new Date()
  await utimes(rollout, now, now)

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow()
    const codex = hub.snapshot().agents.find((a) => a.agentType === 'codex')
    assert.ok(codex, 'expected codex agent after disk sync')
    assert.equal(codex?.workspacePath?.replace(/\\/g, '/'), cwd.replace(/\\/g, '/'))
    assert.ok(
      (codex?.token?.contextUsedPercent ?? 0) > 15,
      `expected context % from last_token_usage, got ${codex?.token?.contextUsedPercent}`,
    )
    assert.equal(codex?.token?.rateLimits?.sevenDay?.usedPercent, 37)
    assert.equal(codex?.model, 'gpt-5.6-terra')
    assert.equal(codex?.reasoningEffort, 'ultra')
    assert.equal(codex?.modelObservedAt, Date.parse('2026-07-14T12:01:00.000Z'))
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService synchronizes Codex native active and completed task timing', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-codex-timing-')
  const sessions = join(home, 'sessions', '2026', '07', '16')
  const sessionId = '019f7009-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/codex-timing'
  const rollout = join(sessions, `rollout-2026-07-16T12-00-00-${sessionId}.jsonl`)
  const completedStartSeconds = Math.floor(Date.now() / 1000) - 20
  const completedAtSeconds = completedStartSeconds + 4

  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }),
      JSON.stringify({
        timestamp: new Date((completedStartSeconds - 30) * 1000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_started',
          started_at: completedStartSeconds - 30,
        },
      }),
      JSON.stringify({
        timestamp: new Date(completedStartSeconds * 1000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: 'turn-complete',
          started_at: completedStartSeconds,
        },
      }),
      JSON.stringify({
        timestamp: new Date(completedAtSeconds * 1000).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'turn-complete',
          completed_at: completedAtSeconds,
          duration_ms: 4_321,
        },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(rollout, new Date(), new Date())

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    let codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.deepEqual(codex?.turnTiming, {
      state: 'completed',
      externalTurnId: 'turn-complete',
      startedAt: completedStartSeconds * 1000,
      elapsedMs: 4_321,
      observedAt: completedAtSeconds * 1000,
    })
    assert.equal(
      codex?.state,
      TurnState.IDLE,
      'an unidentified historical start must not revive a completed Codex task',
    )

    const activeStartSeconds = completedAtSeconds + 1
    await writeFile(
      rollout,
      [
        JSON.stringify({
          timestamp: new Date((activeStartSeconds - 1) * 1000).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_started',
            turn_id: 'turn-after-terminal-earlier',
            started_at: activeStartSeconds - 1,
          },
        }),
        JSON.stringify({
          timestamp: new Date(activeStartSeconds * 1000).toISOString(),
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: 'turn-active', started_at: activeStartSeconds },
        }),
      ]
        .map((line) => `\n${line}`)
        .join(''),
      { encoding: 'utf8', flag: 'a' },
    )
    await utimes(rollout, new Date(), new Date())
    await sync.syncNow(['codex'])

    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.deepEqual(codex?.turnTiming, {
      state: 'active',
      externalTurnId: 'turn-active',
      startedAt: activeStartSeconds * 1000,
      observedAt: activeStartSeconds * 1000,
    })
    assert.equal(codex?.turnStartedAt, activeStartSeconds * 1000)
    assert.equal(codex?.state, TurnState.PROMPT_SUBMITTED)

    // A fresh server process has no hook memory. The native active snapshot
    // must still recover a running card. A static record is not a heartbeat;
    // only a later real rollout write refreshes the watchdog timestamp.
    let restartNow = Date.now()
    const restartedHub = new StatusHub({ sessionThrottleMs: 0 })
    const restartedSync = new SessionSyncService({
      hub: restartedHub,
      userHome: home,
      codexHome: home,
      grokHome: join(home, 'no-grok'),
      claudeHome: join(home, 'no-claude'),
      disableWatch: true,
      now: () => restartNow,
      codexProcessAlive: () => true,
    })
    try {
      await restartedSync.syncNow(['codex'])
      let restored = restartedHub.snapshot().agents.find((agent) => agent.agentType === 'codex')
      assert.equal(restored?.state, TurnState.PROMPT_SUBMITTED)
      assert.equal(restored?.terminalAt, undefined)
      const restoredAt = restored?.lastEventAt

      restartNow += 3_500
      await restartedSync.syncNow(['codex'])
      restored = restartedHub.snapshot().agents.find((agent) => agent.agentType === 'codex')
      assert.equal(restored?.lastEventAt, restoredAt)
      assert.equal(restored?.terminalAt, undefined)

      await writeFile(
        rollout,
        `\n${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 101, total_tokens: 101 } } } })}`,
        { encoding: 'utf8', flag: 'a' },
      )
      await utimes(rollout, new Date(restartNow), new Date(restartNow))
      await restartedSync.syncNow(['codex'])
      restored = restartedHub.snapshot().agents.find((agent) => agent.agentType === 'codex')
      assert.equal(restored?.lastEventAt, restartNow)
    } finally {
      restartedSync.stop()
    }
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService validates Codex native terminal timing against the root turn', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-codex-root-turn-')
  const sessions = join(home, 'sessions', '2026', '07', '20')
  const sessionId = '019f8000-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/codex-root-turn'
  const rollout = join(sessions, `rollout-2026-07-20T12-00-00-${sessionId}.jsonl`)

  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 100, total_tokens: 100 } },
        },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(rollout, new Date(), new Date())

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const notifications: Array<{ dedupeKey: string }> = []
  hub.on('notification', (notification) => notifications.push(notification))
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  /** Appends native Codex lifecycle rows and forces a new file revision. */
  const appendLifecycleRows = async (
    rows: Array<{ timestamp: number; payload: Record<string, unknown> }>,
  ): Promise<void> => {
    await writeFile(
      rollout,
      rows
        .map(({ timestamp, payload }) =>
          JSON.stringify({
            timestamp: new Date(timestamp).toISOString(),
            type: 'event_msg',
            payload,
          }),
        )
        .map((line) => `\n${line}`)
        .join(''),
      { encoding: 'utf8', flag: 'a' },
    )
    const revision = rows.at(-1)?.timestamp ?? Date.now()
    const changedAt = new Date(Date.now() + (revision % 10_000))
    await utimes(rollout, changedAt, changedAt)
  }

  /** Appends one paired native Codex task and its terminal outcome. */
  const appendTask = async (
    turnId: string,
    outcome: 'task_complete' | 'turn_aborted',
    startedAt: number,
  ): Promise<void> => {
    const completedAt = startedAt + 1_000
    await appendLifecycleRows([
      {
        timestamp: startedAt,
        payload: { type: 'task_started', turn_id: turnId, started_at: startedAt / 1_000 },
      },
      {
        timestamp: completedAt,
        payload: {
          type: outcome,
          turn_id: turnId,
          completed_at: completedAt / 1_000,
          duration_ms: 1_000,
        },
      },
    ])
  }

  try {
    const rootStartedAt = Date.now()
    await appendLifecycleRows([
      {
        timestamp: rootStartedAt,
        payload: {
          type: 'task_started',
          turn_id: 'root-a',
          started_at: rootStartedAt / 1_000,
        },
      },
    ])
    await appendTask('nested-b', 'task_complete', rootStartedAt + 1_000)
    await sync.syncNow(['codex'])
    let codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.PROMPT_SUBMITTED)
    assert.equal(codex?.externalTurnId, 'root-a')
    assert.equal(notifications.length, 0)

    hub.ingest({
      id: 'root-a-stop',
      source: 'codex',
      eventType: 'turn_stop',
      externalSessionId: sessionId,
      externalTurnId: 'root-a',
      cwd,
      timestamp: rootStartedAt + 3_000,
    })
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.DONE)
    assert.equal(notifications.length, 1)

    await appendLifecycleRows([
      {
        timestamp: rootStartedAt + 3_000,
        payload: {
          type: 'task_complete',
          turn_id: 'root-a',
          completed_at: (rootStartedAt + 3_000) / 1_000,
          duration_ms: 3_000,
        },
      },
    ])
    await sync.syncNow(['codex'])
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]?.dedupeKey.startsWith('done:'), true)

    hub.ingest({
      id: 'root-c-prompt',
      source: 'codex',
      eventType: 'prompt_submit',
      externalSessionId: sessionId,
      externalTurnId: 'root-c',
      cwd,
      timestamp: rootStartedAt + 5_000,
    })
    await appendTask('root-c', 'turn_aborted', rootStartedAt + 6_000)
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.CANCELLED)
    assert.equal(notifications.length, 1, 'cancelled turns must not emit a completion toast')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService never lets a Codex subagent rollout end the root turn', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-codex-subagent-')
  const sessions = join(home, 'sessions', '2026', '07', '20')
  const rootSessionId = '019f8100-aaaa-bbbb-cccc-ddddeeeeffff'
  const childThreadId = '019f8101-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/codex-subagent'
  const rootRollout = join(sessions, `rollout-root-${rootSessionId}.jsonl`)
  const childRollout = join(sessions, `rollout-child-${childThreadId}.jsonl`)
  const rootStartedAt = Date.now() - 2_000
  const childStartedAt = rootStartedAt + 500

  await mkdir(sessions, { recursive: true })
  await writeFile(
    childRollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: childThreadId,
          session_id: rootSessionId,
          cwd,
          // Put the only child-lineage marker beyond the normal 512 KiB head.
          padding: 'x'.repeat(600_000),
          forked_from_id: rootSessionId,
        },
      }),
      JSON.stringify({
        timestamp: new Date(rootStartedAt).toISOString(),
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'root-a', started_at: rootStartedAt / 1_000 },
      }),
      JSON.stringify({
        timestamp: new Date(childStartedAt).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_started',
          turn_id: 'child-b',
          started_at: childStartedAt / 1_000,
        },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(childRollout, new Date(), new Date())

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const notifications: Array<{ dedupeKey: string }> = []
  hub.on('notification', (notification) => notifications.push(notification))
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    let codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.externalSessionId, rootSessionId)
    assert.equal(codex?.externalTurnId, undefined)
    assert.equal(codex?.state, TurnState.IDLE)
    assert.equal(notifications.length, 0)

    await writeFile(
      rootRollout,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: rootSessionId, session_id: rootSessionId, cwd },
        }),
        JSON.stringify({
          timestamp: new Date(rootStartedAt).toISOString(),
          type: 'event_msg',
          payload: {
            type: 'task_started',
            turn_id: 'root-a',
            started_at: rootStartedAt / 1_000,
          },
        }),
      ].join('\n'),
      'utf8',
    )
    await utimes(rootRollout, new Date(Date.now() + 1_000), new Date(Date.now() + 1_000))
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.PROMPT_SUBMITTED)
    assert.equal(codex?.externalTurnId, 'root-a')
    assert.equal(notifications.length, 0)

    const childCompletedAt = childStartedAt + 1_000
    await writeFile(
      childRollout,
      `\n${JSON.stringify({
        timestamp: new Date(childCompletedAt).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'child-b',
          completed_at: childCompletedAt / 1_000,
          duration_ms: 1_000,
        },
      })}`,
      { encoding: 'utf8', flag: 'a' },
    )
    await utimes(childRollout, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000))
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.PROMPT_SUBMITTED)
    assert.equal(codex?.externalTurnId, 'root-a')
    assert.equal(notifications.length, 0)

    const rootCompletedAt = rootStartedAt + 4_000
    await writeFile(
      rootRollout,
      `\n${JSON.stringify({
        timestamp: new Date(rootCompletedAt).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'root-a',
          completed_at: rootCompletedAt / 1_000,
          duration_ms: 4_000,
        },
      })}`,
      { encoding: 'utf8', flag: 'a' },
    )
    await utimes(rootRollout, new Date(Date.now() + 3_000), new Date(Date.now() + 3_000))
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.DONE)
    assert.equal(notifications.length, 1)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService keeps a user-created Codex fork as a root rollout', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-codex-user-fork-')
  const sessions = join(home, 'sessions', '2026', '07', '20')
  const parentSessionId = '019f8200-aaaa-bbbb-cccc-ddddeeeeffff'
  const forkSessionId = '019f8201-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/codex-user-fork'
  const rollout = join(sessions, `rollout-user-fork-${forkSessionId}.jsonl`)
  const startedAt = Date.now() - 1_000

  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: forkSessionId,
          session_id: forkSessionId,
          cwd,
          thread_source: 'user',
          forked_from_id: parentSessionId,
        },
      }),
      JSON.stringify({
        timestamp: new Date(startedAt).toISOString(),
        type: 'event_msg',
        payload: { type: 'task_started', turn_id: 'fork-root-a', started_at: startedAt / 1_000 },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(rollout, new Date(), new Date())

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const notifications: Array<{ dedupeKey: string }> = []
  hub.on('notification', (notification) => notifications.push(notification))
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    let codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.externalSessionId, forkSessionId)
    assert.equal(codex?.externalTurnId, 'fork-root-a')
    assert.equal(codex?.state, TurnState.PROMPT_SUBMITTED)

    const completedAt = startedAt + 1_000
    await writeFile(
      rollout,
      `\n${JSON.stringify({
        timestamp: new Date(completedAt).toISOString(),
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'fork-root-a',
          completed_at: completedAt / 1_000,
          duration_ms: 1_000,
        },
      })}`,
      { encoding: 'utf8', flag: 'a' },
    )
    await utimes(rollout, new Date(Date.now() + 1_000), new Date(Date.now() + 1_000))
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.state, TurnState.DONE)
    assert.equal(notifications.length, 1)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService keeps model configurations separate for same-workspace native sessions', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-model-priority-')
  const sessions = join(home, 'sessions', '2026', '07', '16')
  const cwd = 'E:/work/same-workspace'
  const solId = '019f7004-aaaa-bbbb-cccc-ddddeeeeffff'
  const terraId = '019f7005-aaaa-bbbb-cccc-ddddeeeeffff'
  const solRollout = join(sessions, `rollout-2026-07-16T12-00-00-${solId}.jsonl`)
  const terraRollout = join(sessions, `rollout-2026-07-16T12-01-00-${terraId}.jsonl`)

  await mkdir(sessions, { recursive: true })
  const writeRollout = async (
    file: string,
    sessionId: string,
    model: string,
    effort: string,
    timestamp: string,
  ): Promise<void> => {
    await writeFile(
      file,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }),
        JSON.stringify({ timestamp, type: 'turn_context', payload: { model, effort } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101 } },
          },
        }),
      ].join('\n'),
      'utf8',
    )
  }

  await writeRollout(solRollout, solId, 'gpt-5.6-sol', 'max', '2026-07-16T12:00:00.000Z')
  await writeRollout(terraRollout, terraId, 'gpt-5.6-terra', 'ultra', '2026-07-16T12:01:00.000Z')
  const now = Date.now()
  // Simulate an older Sol session writing a later token snapshot after Terra changed model.
  await utimes(terraRollout, new Date(now - 1_000), new Date(now - 1_000))
  await utimes(solRollout, new Date(now), new Date(now))

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    const agents = hub.snapshot().agents.filter((agent) => agent.agentType === 'codex')
    assert.equal(agents.length, 2)
    const terra = agents.find((agent) => agent.externalSessionId === terraId)
    const sol = agents.find((agent) => agent.externalSessionId === solId)
    assert.equal(terra?.model, 'gpt-5.6-terra')
    assert.equal(terra?.reasoningEffort, 'ultra')
    assert.equal(sol?.model, 'gpt-5.6-sol')
    assert.equal(sol?.reasoningEffort, 'max')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService start() resolves after first disk hydrate', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-start-')
  const sessions = join(home, 'sessions', '2026', '07', '14')
  const sessionId = '019f7001-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/ready-before-window'
  const rollout = join(sessions, `rollout-2026-07-14T12-00-00-${sessionId}.jsonl`)

  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: sessionId, cwd, model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 64000, output_tokens: 10, total_tokens: 64010 },
          },
          rate_limits: {
            limit_id: 'codex',
            primary: {
              used_percent: 12,
              window_minutes: 10080,
              resets_at: Date.now() / 1000 + 3600,
            },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(rollout, new Date(), new Date())

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.start()
    const codex = hub.snapshot().agents.find((a) => a.agentType === 'codex')
    assert.ok(codex, 'start() should leave hub hydrated before resolve')
    assert.ok((codex?.token?.contextUsedPercent ?? 0) > 20)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService ignores dormant Codex rollouts and closed CLI', async () => {
  // Advance the injected clock beyond this test's real filesystem ChangeTime.
  // That models a genuinely dormant NTFS file instead of a newly created file
  // whose LastWriteTime the fixture then moves backwards.
  const virtualNow = Date.now() + 10 * 60_000
  const home = await mkdtempJoin('codepulse-session-sync-dormant-')
  const sessions = join(home, 'sessions', '2026', '07', '14')
  const liveId = '019f7100-aaaa-bbbb-cccc-ddddeeeeffff'
  const dormantId = '019f7101-aaaa-bbbb-cccc-ddddeeeeffff'
  const liveCwd = 'E:/work/open-cli'
  const dormantCwd = 'E:/work/never-opened-today'
  const liveRollout = join(sessions, `rollout-2026-07-14T12-00-00-${liveId}.jsonl`)
  const dormantRollout = join(sessions, `rollout-2026-07-14T10-00-00-${dormantId}.jsonl`)

  await mkdir(sessions, { recursive: true })
  const body = (id: string, cwd: string) =>
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id, cwd, model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 20000, output_tokens: 1, total_tokens: 20001 },
          },
          rate_limits: {
            limit_id: 'codex',
            primary: {
              used_percent: 8,
              window_minutes: 10080,
              resets_at: Math.floor(Date.now() / 1000) + 86_400,
            },
          },
        },
      }),
    ].join('\n')

  await writeFile(liveRollout, body(liveId, liveCwd), 'utf8')
  await writeFile(dormantRollout, body(dormantId, dormantCwd), 'utf8')
  await utimes(liveRollout, new Date(virtualNow), new Date(virtualNow))
  // 20 minutes ago — outside CODEX_LIVE_MS (5m), still inside 48h quota fallback only if alone
  const old = new Date(virtualNow - 20 * 60_000)
  await utimes(dormantRollout, old, old)

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    now: () => virtualNow,
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow()
    const codexAgents = hub.snapshot().agents.filter((a) => a.agentType === 'codex')
    assert.equal(codexAgents.length, 1, 'only live open-CLI project should hydrate')
    assert.equal(codexAgents[0]?.workspacePath?.replace(/\\/g, '/'), liveCwd)
  } finally {
    sync.stop()
  }

  // Closed CLI: even live mtime must not resurrect projects.
  const hub2 = new StatusHub({ sessionThrottleMs: 0 })
  const sync2 = new SessionSyncService({
    hub: hub2,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => false,
  })
  try {
    await sync2.syncNow()
    assert.equal(
      hub2.snapshot().agents.filter((a) => a.agentType === 'codex').length,
      0,
      'no codex process → no project cards from disk',
    )
  } finally {
    sync2.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService ignores its App Server descendants without hiding a real Codex CLI', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-codex-pid-exclusion-')
  const sessions = join(home, 'sessions', '2026', '08', '12')
  const rollout = join(sessions, 'rollout-recently-closed.jsonl')
  const appServerWrapperPid = 42_424
  const appServerNodePid = 42_425
  const appServerCodexPid = 42_426
  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: '019fa004-1111-2222-3333-444455556666',
        cwd: 'E:/work/recently-closed',
      },
    }),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  let exposedAppServerPid: number | undefined
  let exclusionsBeforeQuery = new Set<number>()
  let exclusionsAfterQuery = new Set<number>()
  const initialCommands: string[] = []
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    excludedCodexProcessIds: () => (exposedAppServerPid === undefined ? [] : [exposedAppServerPid]),
    codexProcessAlive: async (readExcludedProcessIds) => {
      exclusionsBeforeQuery = new Set(readExcludedProcessIds())
      const alive = await isCliProcessAlive('codex', {
        platform: 'win32',
        excludedProcessIds: readExcludedProcessIds,
        runCommand: async (command, args) => {
          initialCommands.push(command)
          if (command === 'tasklist') {
            assert.deepEqual(args, ['/FI', 'IMAGENAME eq codex.exe', '/FO', 'CSV', '/NH'])
            exposedAppServerPid = appServerWrapperPid
            return `"codex.exe","${appServerCodexPid}","Console","1","20,000 K"`
          }
          assert.equal(command, 'powershell.exe')
          assert.equal(
            args.includes(
              'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Csv -NoTypeInformation',
            ),
            true,
          )
          return [
            '"ProcessId","ParentProcessId","Name"',
            `"${appServerWrapperPid}","100","cmd.exe"`,
            `"${appServerNodePid}","${appServerWrapperPid}","node.exe"`,
            `"${appServerCodexPid}","${appServerNodePid}","codex.exe"`,
          ].join('\r\n')
        },
      })
      exclusionsAfterQuery = new Set(readExcludedProcessIds())
      return alive
    },
  })

  try {
    await sync.syncNow(['codex'])
    assert.deepEqual([...exclusionsBeforeQuery], [])
    assert.deepEqual([...exclusionsAfterQuery], [appServerWrapperPid])
    assert.deepEqual(initialCommands, ['tasklist', 'powershell.exe'])
    assert.equal(
      hub.snapshot().agents.filter((agent) => agent.agentType === 'codex').length,
      0,
      'the background App Server alone must not revive a recently closed rollout',
    )

    const stableCommands: string[] = []
    assert.equal(
      await isCliProcessAlive('codex', {
        platform: 'win32',
        excludedProcessIds: [appServerWrapperPid],
        runCommand: async (command) => {
          stableCommands.push(command)
          assert.equal(command, 'tasklist', 'a stable classification must not query CIM again')
          return `"codex.exe","${appServerCodexPid}","Console","1","20,000 K"`
        },
      }),
      false,
      'the cached descendant classification must remain excluded',
    )
    assert.deepEqual(stableCommands, ['tasklist'])

    const changedTargetCommands: string[] = []
    assert.equal(
      await isCliProcessAlive('codex', {
        platform: 'win32',
        excludedProcessIds: [appServerWrapperPid],
        runCommand: async (command) => {
          changedTargetCommands.push(command)
          if (command === 'tasklist') {
            return [
              `"codex.exe","${appServerCodexPid}","Console","1","20,000 K"`,
              '"codex.exe","52525","Console","1","40,000 K"',
            ].join('\r\n')
          }
          return [
            '"ProcessId","ParentProcessId","Name"',
            `"${appServerWrapperPid}","100","cmd.exe"`,
            `"${appServerNodePid}","${appServerWrapperPid}","node.exe"`,
            `"${appServerCodexPid}","${appServerNodePid}","codex.exe"`,
            '"52525","200","codex.exe"',
          ].join('\r\n')
        },
      }),
      true,
      'a second, non-excluded Codex process must still count as interactive',
    )
    assert.deepEqual(
      changedTargetCommands,
      ['tasklist', 'powershell.exe'],
      'a changed target PID set must refresh the tree classification',
    )
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('Windows CLI liveness caches failed CIM classification by exact root and target sets', async () => {
  let wrapperPid = 62_424
  let codexPid = 62_426
  let commands: string[] = []

  /**
   * Runs one failed Windows tree classification with the current fake PIDs.
   *
   * @returns Conservative liveness result after the injected CIM failure.
   */
  const detect = async (): Promise<boolean> =>
    isCliProcessAlive('codex', {
      platform: 'win32',
      excludedProcessIds: [wrapperPid],
      runCommand: async (command) => {
        commands.push(command)
        if (command === 'tasklist') {
          return `"codex.exe","${codexPid}","Console","1","20,000 K"`
        }
        throw new Error('CIM unavailable')
      },
    })

  assert.equal(await detect(), false)
  assert.deepEqual(commands, ['tasklist', 'powershell.exe'])

  commands = []
  assert.equal(await detect(), false)
  assert.deepEqual(commands, ['tasklist'], 'the exact failed classification must suppress CIM')

  codexPid += 1
  commands = []
  assert.equal(await detect(), false)
  assert.deepEqual(
    commands,
    ['tasklist', 'powershell.exe'],
    'a changed target PID set must retry CIM immediately',
  )

  wrapperPid += 1
  commands = []
  assert.equal(await detect(), false)
  assert.deepEqual(
    commands,
    ['tasklist', 'powershell.exe'],
    'a changed excluded root set must retry CIM immediately',
  )
})

test('Windows CLI liveness skips CIM when no excluded roots exist', async () => {
  const commands: string[] = []
  const alive = await isCliProcessAlive('kimi', {
    platform: 'win32',
    runCommand: async (command) => {
      commands.push(command)
      assert.equal(command, 'tasklist')
      return '"kimi.exe","72525","Console","1","20,000 K"'
    },
  })

  assert.equal(alive, true)
  assert.deepEqual(commands, ['tasklist'])
})

test('Unix CLI liveness caches descendant classification and refreshes changed targets', async () => {
  const wrapperPid = 82_424
  const nodePid = 82_425
  const appServerCodexPid = 82_426
  const independentCodexPid = 82_525
  let excludedWrapperPid = wrapperPid
  let targetPids = [appServerCodexPid]
  let commands: string[] = []
  const runCommand = async (command: string, args: readonly string[]): Promise<string> => {
    commands.push(command)
    if (command === 'pgrep') {
      assert.deepEqual(args, ['-x', 'codex'])
      return targetPids.join('\n')
    }
    assert.equal(command, 'ps')
    assert.deepEqual(args, ['-axo', 'pid=,ppid=,comm='])
    return [
      `  ${excludedWrapperPid}       100 node`,
      `  ${nodePid}     ${excludedWrapperPid} /usr/local/bin/node`,
      `  ${appServerCodexPid}     ${nodePid} /vendor/codex`,
      ...(targetPids.includes(independentCodexPid)
        ? [`  ${independentCodexPid}       200 /opt/codex/bin/codex`]
        : []),
    ].join('\n')
  }

  assert.equal(
    await isCliProcessAlive('codex', {
      platform: 'linux',
      excludedProcessIds: [excludedWrapperPid],
      runCommand,
    }),
    false,
    'a vendor Codex descendant of the npm wrapper must be excluded',
  )
  assert.deepEqual(commands, ['pgrep', 'ps'])

  commands = []
  assert.equal(
    await isCliProcessAlive('codex', {
      platform: 'linux',
      excludedProcessIds: [excludedWrapperPid],
      runCommand,
    }),
    false,
  )
  assert.deepEqual(commands, ['pgrep'], 'a stable root and target set must reuse classification')

  commands = []
  targetPids = [appServerCodexPid, independentCodexPid]
  assert.equal(
    await isCliProcessAlive('codex', {
      platform: 'linux',
      excludedProcessIds: [excludedWrapperPid],
      runCommand,
    }),
    true,
    'an independent Codex process must still count as interactive',
  )
  assert.deepEqual(commands, ['pgrep', 'ps'], 'a changed target set must refresh classification')

  commands = []
  excludedWrapperPid = 82_624
  targetPids = [appServerCodexPid]
  assert.equal(
    await isCliProcessAlive('codex', {
      platform: 'linux',
      excludedProcessIds: [excludedWrapperPid],
      runCommand,
    }),
    false,
  )
  assert.deepEqual(
    commands,
    ['pgrep', 'ps'],
    'a restarted wrapper root must refresh classification',
  )
})

test('Unix CLI liveness skips the process tree when no excluded roots exist', async () => {
  const commands: string[] = []
  const alive = await isCliProcessAlive('kimi', {
    platform: 'darwin',
    runCommand: async (command, args) => {
      commands.push(command)
      assert.equal(command, 'pgrep')
      assert.deepEqual(args, ['-x', 'kimi'])
      return '92525\n'
    },
  })

  assert.equal(alive, true)
  assert.deepEqual(commands, ['pgrep'])
})

test('Unix CLI liveness distinguishes pgrep no-match from query failure', async () => {
  const noMatchError = Object.assign(new Error('no matching process'), {
    code: 1,
    stdout: '',
  })
  assert.equal(
    await isCliProcessAlive('codex', {
      platform: 'linux',
      runCommand: async () => {
        throw noMatchError
      },
    }),
    false,
    'pgrep exit code 1 must mean that no CLI is running',
  )

  const missingCommandError = Object.assign(new Error('pgrep missing'), { code: 'ENOENT' })
  assert.equal(
    await isCliProcessAlive('codex', {
      platform: 'linux',
      runCommand: async () => {
        throw missingCommandError
      },
    }),
    true,
    'a missing process query must preserve the outer fail-open behavior',
  )
})

test('SessionSyncService hydrates Grok only from live active_sessions', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-grok-')
  const liveId = '019f7002-aaaa-bbbb-cccc-ddddeeeeffff'
  const staleId = '019f7002-bbbb-bbbb-cccc-ddddeeeeffff'
  const liveCwd = 'E:\\work\\grok-open'
  const staleCwd = 'E:\\work\\grok-closed'
  const liveDir = join(home, 'sessions', encodeURIComponent(liveCwd), liveId)
  const staleDir = join(home, 'sessions', encodeURIComponent(staleCwd), staleId)
  const logs = join(home, 'logs')
  const grokTurnStartedAt = Date.now() - 5_000
  const grokTurnEndedAt = grokTurnStartedAt + 3_250

  await mkdir(liveDir, { recursive: true })
  await mkdir(staleDir, { recursive: true })
  await mkdir(logs, { recursive: true })

  // Only the live session is listed as active (with a living pid).
  await writeFile(
    join(home, 'active_sessions.json'),
    JSON.stringify([{ session_id: liveId, cwd: liveCwd, pid: 42_424 }]),
    'utf8',
  )

  for (const [dir, id, cwd, pct] of [
    [liveDir, liveId, liveCwd, 42],
    [staleDir, staleId, staleCwd, 90],
  ] as const) {
    await writeFile(
      join(dir, 'summary.json'),
      JSON.stringify({ info: { id, cwd }, current_model_id: 'grok-4.5' }),
      'utf8',
    )
    await writeFile(
      join(dir, 'signals.json'),
      JSON.stringify({
        contextWindowUsage: pct,
        contextTokensUsed: 100_000,
        contextWindowTokens: 500_000,
        primaryModelId: 'grok-4.5',
      }),
      'utf8',
    )
  }
  await writeFile(
    join(liveDir, 'events.jsonl'),
    [
      JSON.stringify({
        type: 'turn_started',
        ts: new Date(grokTurnStartedAt).toISOString(),
      }),
      JSON.stringify({
        type: 'turn_ended',
        ts: new Date(grokTurnEndedAt).toISOString(),
      }),
    ].join('\n'),
    'utf8',
  )

  const periodEnd = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString()
  await writeFile(
    join(logs, 'unified.jsonl'),
    JSON.stringify({
      msg: 'billing: fetched credits config',
      ctx: {
        subscriptionTier: 'SuperGrok',
        config: {
          creditUsagePercent: 18,
          billingPeriodEnd: periodEnd,
          currentPeriod: { type: 'week', end: periodEnd },
        },
      },
    }) + '\n',
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const notifications: Array<{ dedupeKey: string }> = []
  hub.on('notification', (notification) => notifications.push(notification))
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: home,
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    isPidAlive: (pid) => pid === 42_424,
  })

  try {
    await sync.syncNow()
    const grokAgents = hub.snapshot().agents.filter((a) => a.agentType === 'grok')
    // One live project (not the stale disk-only session).
    assert.equal(grokAgents.length, 1)
    assert.equal(grokAgents[0]?.workspacePath?.replace(/\\/g, '/'), liveCwd.replace(/\\/g, '/'))
    assert.equal(grokAgents[0]?.token?.contextUsedPercent, 42)
    assert.equal(grokAgents[0]?.token?.rateLimits?.sevenDay?.usedPercent, 18)
    assert.deepEqual(grokAgents[0]?.turnTiming, {
      state: 'completed',
      startedAt: grokTurnStartedAt,
      elapsedMs: 3_250,
      observedAt: grokTurnEndedAt,
    })

    const rootTurnId = 'grok-root-a'
    const nestedTurnId = 'grok-nested-b'
    const rootStartedAt = Date.now()
    hub.ingest({
      id: 'grok-root-prompt',
      source: 'grok',
      eventType: 'prompt_submit',
      externalSessionId: liveId,
      externalTurnId: rootTurnId,
      cwd: liveCwd,
      timestamp: rootStartedAt,
    })
    const eventsFile = join(liveDir, 'events.jsonl')
    const nestedStartedAt = rootStartedAt + 100
    const nestedEndedAt = nestedStartedAt + 500
    await writeFile(
      eventsFile,
      [
        JSON.stringify({
          type: 'turn_started',
          turn_id: nestedTurnId,
          ts: new Date(nestedStartedAt).toISOString(),
        }),
        JSON.stringify({
          type: 'turn_ended',
          turn_id: nestedTurnId,
          ts: new Date(nestedEndedAt).toISOString(),
        }),
      ]
        .map((line) => `\n${line}`)
        .join(''),
      { encoding: 'utf8', flag: 'a' },
    )
    await utimes(eventsFile, new Date(Date.now() + 1_000), new Date(Date.now() + 1_000))
    await sync.syncNow(['grok'])
    let grok = hub.snapshot().agents.find((agent) => agent.agentType === 'grok')
    assert.equal(grok?.state, TurnState.PROMPT_SUBMITTED)
    assert.equal(grok?.externalTurnId, rootTurnId)
    assert.equal(notifications.length, 0)

    const rootEndedAt = rootStartedAt + 1_000
    await writeFile(
      eventsFile,
      [
        JSON.stringify({
          type: 'turn_started',
          turn_id: rootTurnId,
          ts: new Date(rootStartedAt).toISOString(),
        }),
        JSON.stringify({
          type: 'turn_ended',
          turn_id: rootTurnId,
          ts: new Date(rootEndedAt).toISOString(),
        }),
      ]
        .map((line) => `\n${line}`)
        .join(''),
      { encoding: 'utf8', flag: 'a' },
    )
    await utimes(eventsFile, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000))
    await sync.syncNow(['grok'])
    grok = hub.snapshot().agents.find((agent) => agent.agentType === 'grok')
    assert.equal(grok?.state, TurnState.DONE)
    assert.equal(notifications.length, 1)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService skips Grok active_sessions with dead pid', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-grok-dead-')
  const sessionId = '019f7004-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:\\work\\grok-dead-pid'
  const sessionDir = join(home, 'sessions', encodeURIComponent(cwd), sessionId)

  await mkdir(sessionDir, { recursive: true })
  await writeFile(
    join(home, 'active_sessions.json'),
    JSON.stringify([{ session_id: sessionId, cwd, pid: 9_999_991 }]),
    'utf8',
  )
  await writeFile(
    join(sessionDir, 'summary.json'),
    JSON.stringify({ info: { id: sessionId, cwd }, current_model_id: 'grok-4.5' }),
    'utf8',
  )
  await writeFile(
    join(sessionDir, 'signals.json'),
    JSON.stringify({
      contextWindowUsage: 55,
      contextTokensUsed: 100_000,
      contextWindowTokens: 500_000,
      primaryModelId: 'grok-4.5',
    }),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: home,
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    isPidAlive: () => false,
  })

  try {
    await sync.syncNow()
    assert.equal(
      hub.snapshot().agents.filter((a) => a.agentType === 'grok').length,
      0,
      'dead pid must not hydrate a project card',
    )
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService hydrates Claude from live sessions pid + transcript', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-claude-')
  const sessionId = '0e5de746-68eb-49f7-a119-2a869bf38864'
  const cwd = 'E:\\work\\claude-open'
  const sessionsDir = join(home, 'sessions')
  const projectDir = join(home, 'projects', 'E-------work-claude-open')
  const transcript = join(projectDir, `${sessionId}.jsonl`)
  const promptAt = Date.now() - 6_000
  const completedAt = promptAt + 4_000

  await mkdir(sessionsDir, { recursive: true })
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(home, 'settings.json'), JSON.stringify({ effortLevel: 'high' }), 'utf8')
  await writeFile(
    join(sessionsDir, '424242.json'),
    JSON.stringify({
      pid: 424_242,
      sessionId,
      cwd,
      status: 'idle',
      updatedAt: Date.now(),
    }),
    'utf8',
  )
  await writeFile(
    transcript,
    [
      JSON.stringify({ type: 'mode', mode: 'normal', sessionId }),
      JSON.stringify({
        type: 'user',
        timestamp: new Date(promptAt).toISOString(),
        userType: 'external',
        message: { role: 'user' },
      }),
      JSON.stringify({
        type: 'assistant',
        cwd,
        sessionId,
        message: {
          model: 'claude-opus-4',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40_000,
            cache_creation_input_tokens: 500,
            output_tokens: 200,
          },
        },
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        timestamp: new Date(completedAt).toISOString(),
        durationMs: 4_000,
      }),
    ].join('\n'),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const notifications: Array<{ dedupeKey: string }> = []
  hub.on('notification', (notification) => notifications.push(notification))
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: home,
    disableWatch: true,
    isPidAlive: (pid) => pid === 424_242,
  })

  try {
    await sync.syncNow()
    const claude = hub.snapshot().agents.find((a) => a.agentType === 'claude_code')
    assert.ok(claude, 'expected claude_code agent after disk sync')
    assert.equal(claude?.workspacePath?.replace(/\\/g, '/'), cwd.replace(/\\/g, '/'))
    assert.equal(claude?.model, 'claude-opus-4')
    assert.equal(claude?.reasoningEffort, 'high')
    assert.deepEqual(claude?.turnTiming, {
      state: 'completed',
      startedAt: promptAt,
      elapsedMs: 4_000,
      observedAt: completedAt,
    })
    // contextInput = 100+40000+500 = 40600 / 200000 ≈ 20.3%
    assert.ok(
      (claude?.token?.contextUsedPercent ?? 0) > 15,
      `expected context % from transcript usage, got ${claude?.token?.contextUsedPercent}`,
    )

    // Claude has no common turn ID here. A later external user row that cannot
    // be reconciled with `turn_duration` must not be attached as this turn's
    // start, while the native completed duration remains displayable.
    const mismatchedCompletedAt = Date.now() - 500
    await writeFile(
      transcript,
      [
        JSON.stringify({
          type: 'user',
          timestamp: new Date(mismatchedCompletedAt - 855).toISOString(),
          userType: 'external',
          message: { role: 'user' },
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'turn_duration',
          timestamp: new Date(mismatchedCompletedAt).toISOString(),
          durationMs: 592_873,
        }),
      ]
        .map((line) => `\n${line}`)
        .join(''),
      { encoding: 'utf8', flag: 'a' },
    )
    await sync.syncNow(['claude_code'])
    const unpairedClaude = hub.snapshot().agents.find((agent) => agent.agentType === 'claude_code')
    assert.deepEqual(unpairedClaude?.turnTiming, {
      state: 'completed',
      canEndActiveTurn: false,
      elapsedMs: 592_873,
      observedAt: mismatchedCompletedAt,
    })

    const activePromptAt = Date.now()
    await writeFile(
      join(sessionsDir, '424242.json'),
      JSON.stringify({
        pid: 424_242,
        sessionId,
        cwd,
        status: 'busy',
        startedAt: promptAt - 60_000,
        updatedAt: activePromptAt,
      }),
      'utf8',
    )
    await writeFile(
      transcript,
      `\n${JSON.stringify({
        type: 'user',
        timestamp: new Date(activePromptAt).toISOString(),
        userType: 'external',
        message: { role: 'user' },
      })}`,
      { encoding: 'utf8', flag: 'a' },
    )
    await sync.syncNow(['claude_code'])
    const activeClaude = hub.snapshot().agents.find((agent) => agent.agentType === 'claude_code')
    assert.deepEqual(activeClaude?.turnTiming, {
      state: 'active',
      startedAt: activePromptAt,
      observedAt: activePromptAt,
    })

    const sidechainDurationAt = activePromptAt + 500
    await writeFile(
      transcript,
      `\n${JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        isSidechain: true,
        timestamp: new Date(sidechainDurationAt).toISOString(),
        durationMs: 500,
      })}`,
      { encoding: 'utf8', flag: 'a' },
    )
    await sync.syncNow(['claude_code'])
    const afterSidechainClaude = hub
      .snapshot()
      .agents.find((agent) => agent.agentType === 'claude_code')
    assert.equal(afterSidechainClaude?.state, TurnState.PROMPT_SUBMITTED)
    assert.deepEqual(afterSidechainClaude?.turnTiming, {
      state: 'active',
      startedAt: activePromptAt,
      observedAt: activePromptAt,
    })

    const unrelatedDurationAt = activePromptAt + 1_000
    await writeFile(
      transcript,
      `\n${JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        timestamp: new Date(unrelatedDurationAt).toISOString(),
        durationMs: 592_873,
      })}`,
      { encoding: 'utf8', flag: 'a' },
    )
    await sync.syncNow(['claude_code'])
    const stillActiveClaude = hub
      .snapshot()
      .agents.find((agent) => agent.agentType === 'claude_code')
    assert.equal(stillActiveClaude?.state, TurnState.PROMPT_SUBMITTED)
    assert.deepEqual(stillActiveClaude?.turnTiming, {
      state: 'active',
      startedAt: activePromptAt,
      observedAt: activePromptAt,
    })
    assert.equal(notifications.length, 0)

    // A parsed settings file that no longer defines effort is an authoritative
    // unknown value, rather than a reason to keep the previous level forever.
    await writeFile(join(home, 'settings.json'), JSON.stringify({ model: 'opus' }), 'utf8')
    await sync.syncNow(['claude_code'])
    const refreshed = hub.snapshot().agents.find((a) => a.agentType === 'claude_code')
    assert.equal(refreshed?.reasoningEffort, undefined)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService skips Claude sessions with dead pid', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-claude-dead-')
  const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const cwd = 'E:\\work\\claude-dead'
  await mkdir(join(home, 'sessions'), { recursive: true })
  await writeFile(
    join(home, 'sessions', '999991.json'),
    JSON.stringify({
      pid: 999_991,
      sessionId,
      cwd,
      status: 'idle',
      updatedAt: Date.now(),
    }),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: home,
    disableWatch: true,
    isPidAlive: () => false,
  })

  try {
    await sync.syncNow()
    assert.equal(
      hub.snapshot().agents.filter((a) => a.agentType === 'claude_code').length,
      0,
      'dead claude pid must not hydrate a project card',
    )
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService skips unchanged fingerprint on second scan', async (t) => {
  const home = await mkdtempJoin('codepulse-session-sync-fp-')
  const sessions = join(home, 'sessions', '2026', '07', '14')
  const sessionId = '019f7003-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/fp-dedupe'
  const rollout = join(sessions, `rollout-2026-07-14T12-00-00-${sessionId}.jsonl`)

  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: sessionId, cwd, model: 'gpt-5.3-codex' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 10000, output_tokens: 1, total_tokens: 10001 },
          },
          rate_limits: {
            limit_id: 'codex',
            primary: {
              used_percent: 5,
              window_minutes: 10080,
              resets_at: Math.floor(Date.now() / 1000) + 86_400,
            },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(rollout, new Date(), new Date())

  let eventCount = 0
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  hub.on('event', () => {
    eventCount += 1
  })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow()
    const afterFirst = eventCount
    assert.ok(afterFirst >= 2, 'first scan should emit session_start + token_snapshot')
    const snapshotCalls = t.mock.method(hub, 'snapshot')
    await sync.syncNow()
    assert.equal(eventCount, afterFirst, 'second scan with same mtime/token must not re-ingest')
    assert.equal(
      snapshotCalls.mock.callCount(),
      0,
      'unchanged scans must use indexed session lookups',
    )
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('rollout fallback keeps Reserve usage independent from ordinary account quota', async () => {
  const home = await mkdtempJoin('codepulse-reserve-fallback-')
  const dir = join(home, 'sessions')
  const reset = Math.floor(Date.now() / 1000) + 5 * 86_400
  await mkdir(dir, { recursive: true })
  for (const reserve of [false, true]) {
    const session = reserve ? 'reserve' : 'ordinary'
    await writeFile(
      join(dir, `rollout-${session}.jsonl`),
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: session, cwd: `E:/project/${session}` },
        }),
        JSON.stringify({
          type: 'turn_context',
          timestamp: new Date().toISOString(),
          payload: { model: reserve ? 'gpt-reserve' : 'gpt-5.6-sol' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { model_context_window: 258400, last_token_usage: { input_tokens: 100 } },
            rate_limits: {
              limit_id: reserve ? 'base_model_inference' : 'codex',
              limit_name: reserve ? 'gpt-reserve' : null,
              primary: {
                used_percent: reserve ? 0 : 24,
                window_minutes: 10080,
                resets_at: reserve ? reset + 86400 : reset,
              },
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
  }
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    disableWatch: true,
    codexProcessAlive: () => true,
  })
  try {
    await sync.syncNow(['codex'])
    const ordinary = hub.findSession('codex', 'ordinary')
    const reserve = hub.findSession('codex', 'reserve')
    assert.equal(ordinary?.token?.rateLimitId, 'codex')
    assert.equal(ordinary?.token?.rateLimitName, undefined)
    assert.equal(ordinary?.token?.rateLimits?.sevenDay?.usedPercent, 24)
    assert.equal(
      reserve?.token?.quotaBuckets?.base_model_inference?.rateLimits?.sevenDay?.usedPercent,
      0,
    )
    assert.equal(reserve?.token?.quotaBuckets?.codex?.rateLimits?.sevenDay?.usedPercent, 24)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService reparses a rollout after its partial session header is completed', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-partial-header-')
  const sessions = join(home, 'sessions', '2026', '08', '12')
  const sessionId = '019f7015-aaaa-bbbb-cccc-ddddeeeeffff'
  const cwd = 'E:/work/late-session-header'
  const rollout = join(sessions, `rollout-2026-08-12T12-00-00-${sessionId}.jsonl`)
  await mkdir(sessions, { recursive: true })
  await writeFile(rollout, '{"type":"session_meta","payload":', 'utf8')
  await utimes(rollout, new Date(), new Date())

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    assert.equal(
      hub.snapshot().agents.some((agent) => agent.agentType === 'codex'),
      false,
    )

    await appendFile(
      rollout,
      [
        `${JSON.stringify({ id: sessionId, cwd })}}`,
        JSON.stringify({
          timestamp: new Date().toISOString(),
          type: 'turn_context',
          payload: { model: 'gpt-5.6-terra', reasoning_effort: 'high' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 258_400,
              last_token_usage: { input_tokens: 25_840, total_tokens: 25_840 },
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    await utimes(rollout, new Date(), new Date())
    await sync.syncNow(['codex'])

    const codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.workspacePath?.replace(/\\/g, '/'), cwd)
    assert.equal(codex?.model, 'gpt-5.6-terra')
    assert.equal(codex?.token?.contextUsedPercent, 10)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService invalidates Codex rollout parses on rollout or model-cache changes', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-rollout-cache-')
  const sessions = join(home, 'sessions', '2026', '07', '20')
  const sessionId = '019fa003-aaaa-bbbb-cccc-ddddeeeeffff'
  const rollout = join(sessions, `rollout-2026-07-20-${sessionId}.jsonl`)
  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: 'E:/work/cached-rollout' },
    }),
    'utf8',
  )

  let parseCount = 0
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
    codexRolloutReader: async () => {
      parseCount += 1
      return {
        model: 'gpt-5.6-terra',
        modelObservedAt: Date.now(),
        token: {
          contextWindow: 256_000,
          contextUsedPercent: 10,
          accuracy: 'estimated',
        },
      }
    },
  })

  try {
    await sync.syncNow(['codex'])
    await sync.syncNow(['codex'])
    assert.equal(parseCount, 1, 'unchanged rollout should reuse its parsed snapshot')

    await writeFile(
      join(home, 'models_cache.json'),
      JSON.stringify({
        models: [
          {
            slug: 'gpt-5.6-terra',
            context_window: 272_000,
            effective_context_window_percent: 95,
          },
        ],
      }),
      'utf8',
    )
    await sync.syncNow(['codex'])
    assert.equal(
      parseCount,
      2,
      'models_cache revision change should invalidate an unchanged rollout snapshot',
    )

    const changedAt = new Date(Date.now() + 2_000)
    await utimes(rollout, changedAt, changedAt)
    await sync.syncNow(['codex'])
    assert.equal(parseCount, 3, 'rollout mtime change should invalidate the parsed snapshot')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService preserves roots and workspaces beyond eighty newer subagents', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-codex-fair-scan-')
  const sessions = join(home, 'sessions', '2026', '08', '12')
  const rootA = '019fa100-1111-4222-8333-444455556666'
  const rootB = '019fa100-7777-4888-9999-aaaabbbbcccc'
  const cwdA = 'E:/work/crowded-root'
  const cwdB = 'E:/work/second-root'
  const rootTime = new Date(Date.now() - 120_000)
  const childTime = new Date()
  await mkdir(sessions, { recursive: true })

  const rootFiles = [
    {
      path: join(sessions, `rollout-root-a-${rootA}.jsonl`),
      payload: { id: rootA, session_id: rootA, cwd: cwdA },
    },
    {
      path: join(sessions, `rollout-root-b-${rootB}.jsonl`),
      payload: { id: rootB, session_id: rootB, cwd: cwdB },
    },
  ]
  for (const root of rootFiles) {
    await writeFile(
      root.path,
      JSON.stringify({ type: 'session_meta', payload: root.payload }),
      'utf8',
    )
    await utimes(root.path, rootTime, rootTime)
  }

  for (let index = 0; index < 81; index += 1) {
    const childId = `10000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`
    const childPath = join(sessions, `rollout-child-${index.toString().padStart(3, '0')}.jsonl`)
    await writeFile(
      childPath,
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: childId,
          session_id: rootA,
          cwd: cwdA,
          thread_source: 'subagent',
          parent_thread_id: rootA,
        },
      }),
      'utf8',
    )
    await utimes(childPath, childTime, childTime)
  }

  let parseCount = 0
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
    codexRolloutReader: async () => {
      parseCount += 1
      return {
        model: 'gpt-5.6-terra',
        modelObservedAt: Date.now(),
        token: { accuracy: 'exact' },
      }
    },
  })

  try {
    await sync.syncNow(['codex'])
    const codex = hub.snapshot().agents.filter((agent) => agent.agentType === 'codex')
    assert.equal(parseCount, 80, 'deep rollout parsing must remain bounded')
    assert.deepEqual(
      new Set(codex.map((agent) => agent.workspacePath)),
      new Set([cwdA, cwdB]),
      'newer children must not crowd out another workspace',
    )
    assert.equal(
      codex.find((agent) => agent.workspacePath === cwdA)?.externalSessionId,
      rootA,
      'the root rollout must represent a subagent-heavy workspace',
    )
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('Codex rollout discovery bounds historical filesystem access and keeps newest files', async () => {
  const now = Date.now()
  const sessionsRoot = 'E:/synthetic-codex/sessions'
  const liveName = 'rollout-2026-08-12T23-59-59-live.jsonl'
  const quotaFallbackName = 'rollout-2026-08-12T23-59-58-quota.jsonl'
  let readdirCalls = 0
  let statCalls = 0
  const normalize = (path: string): string => path.replace(/\\/gu, '/')
  const directory = (name: string) => ({
    name,
    isDirectory: () => true,
    isFile: () => false,
  })
  const file = (name: string) => ({
    name,
    isDirectory: () => false,
    isFile: () => true,
  })
  const oldFiles = Array.from({ length: 5_000 }, (_, index) =>
    file(`rollout-2025-01-01T00-00-${index.toString().padStart(5, '0')}.jsonl`),
  )
  const discoveryFs: CodexRolloutDiscoveryFs = {
    readdir: async (dir) => {
      readdirCalls += 1
      const path = normalize(dir)
      if (path === sessionsRoot) {
        return Array.from({ length: 40 }, (_, index) => directory(String(2026 - index)))
      }
      if (path === `${sessionsRoot}/2026`) {
        return Array.from({ length: 12 }, (_, index) =>
          directory(String(12 - index).padStart(2, '0')),
        )
      }
      if (path === `${sessionsRoot}/2026/12`) {
        return Array.from({ length: 31 }, (_, index) =>
          directory(String(31 - index).padStart(2, '0')),
        )
      }
      if (path === `${sessionsRoot}/2026/12/31`) {
        return [file(liveName), file(quotaFallbackName), ...oldFiles]
      }
      return oldFiles
    },
    stat: async (path) => {
      statCalls += 1
      const normalized = normalize(path)
      if (normalized.endsWith(liveName)) {
        return {
          // Windows can retain the creation-era LastWriteTime while an open
          // rollout is actively appended; ChangeTime remains current.
          mtimeMs: now - 8 * 24 * 60 * 60_000,
          ctimeMs: now - 60_000,
          size: 100,
        }
      }
      if (normalized.endsWith(quotaFallbackName)) {
        return { mtimeMs: now - 24 * 60 * 60_000, size: 200 }
      }
      return { mtimeMs: now - 90 * 24 * 60 * 60_000, size: 300 }
    },
  }

  const live = await listLiveCodexRollouts(sessionsRoot, now, 5 * 60_000, 240, discoveryFs, 'win32')
  assert.deepEqual(
    live.map((entry) => normalize(entry.path)),
    [`${sessionsRoot}/2026/12/31/${liveName}`],
  )
  assert.ok(readdirCalls <= CODEX_ROLLOUT_DISCOVERY_LIMITS.directoryReads)
  assert.ok(statCalls <= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStats)
  assert.ok(statCalls <= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStatsPerDirectory)

  readdirCalls = 0
  statCalls = 0
  const posixLive = await listLiveCodexRollouts(
    sessionsRoot,
    now,
    5 * 60_000,
    240,
    discoveryFs,
    'linux',
  )
  assert.deepEqual(posixLive, [], 'POSIX discovery must not treat change time as content activity')

  readdirCalls = 0
  statCalls = 0
  const fallback = await listLiveCodexRollouts(
    sessionsRoot,
    now,
    48 * 60 * 60_000,
    80,
    discoveryFs,
    'win32',
  )
  assert.deepEqual(
    fallback.map((entry) => normalize(entry.path)),
    [`${sessionsRoot}/2026/12/31/${liveName}`, `${sessionsRoot}/2026/12/31/${quotaFallbackName}`],
  )
  assert.ok(readdirCalls <= CODEX_ROLLOUT_DISCOVERY_LIMITS.directoryReads)
  assert.ok(statCalls <= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStats)
  assert.ok(statCalls <= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStatsPerDirectory)

  readdirCalls = 0
  const wideDirectoryFs: CodexRolloutDiscoveryFs = {
    readdir: async (dir) => {
      readdirCalls += 1
      return normalize(dir) === sessionsRoot
        ? Array.from({ length: 1_000 }, (_, index) => directory(`archive-${index}`))
        : []
    },
    stat: async () => {
      throw new Error('directory-only fixture must not stat files')
    },
  }
  assert.deepEqual(
    await listLiveCodexRollouts(sessionsRoot, now, 5 * 60_000, 240, wideDirectoryFs),
    [],
  )
  assert.equal(
    readdirCalls,
    CODEX_ROLLOUT_DISCOVERY_LIMITS.directoryReads,
    'a wide historical tree must stop exactly at the directory-read budget',
  )
})

test('SessionSyncService keeps Codex context but strips rollout quota under App Server authority', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-app-server-authority-')
  const sessions = join(home, 'sessions', '2026', '08', '12')
  const sessionId = '019fa003-1111-2222-3333-444455556666'
  const rollout = join(sessions, `rollout-2026-08-12-${sessionId}.jsonl`)
  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: 'E:/work/app-server-authority' },
    }),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
    isCodexQuotaAuthoritative: () => true,
    codexRolloutReader: async () => ({
      model: 'gpt-5.6-terra',
      reasoningEffort: 'ultra',
      modelObservedAt: Date.now(),
      token: {
        contextWindow: 258_400,
        contextUsedPercent: 25,
        rateLimitId: 'codex',
        rateLimits: {
          sevenDay: { usedPercent: 99, resetsAt: 1_900_000_000, windowMinutes: 10_080 },
        },
        quotaBuckets: {
          codex: {
            rateLimitId: 'codex',
            rateLimits: {
              sevenDay: {
                usedPercent: 99,
                resetsAt: 1_900_000_000,
                windowMinutes: 10_080,
              },
            },
          },
        },
        accuracy: 'exact',
      },
    }),
  })

  try {
    await sync.syncNow(['codex'])
    const codex = hub.snapshot().agents.filter((agent) => agent.agentType === 'codex')
    assert.equal(codex.length, 1)
    assert.equal(codex[0]?.workspacePath, 'E:/work/app-server-authority')
    assert.equal(codex[0]?.model, 'gpt-5.6-terra')
    assert.equal(codex[0]?.reasoningEffort, 'ultra')
    assert.equal(codex[0]?.token?.contextUsedPercent, 25)
    assert.equal(codex[0]?.token?.contextWindow, 258_400)
    assert.equal(codex[0]?.token?.rateLimits, undefined)
    assert.equal(codex[0]?.token?.quotaBuckets, undefined)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService clears unknown context only after a verified Codex model change', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-model-context-')
  const sessions = join(home, 'sessions', '2026', '08', '12')
  const sessionId = '019fa003-1234-5678-90ab-cdef12345678'
  const rollout = join(sessions, `rollout-2026-08-12-${sessionId}.jsonl`)
  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: 'E:/work/model-context-change' },
    }),
    'utf8',
  )

  let revision = 0
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
    codexRolloutReader: async () => {
      revision += 1
      return revision === 1
        ? {
            model: 'gpt-5.6-terra',
            modelObservedAt: 1_000,
            token: { contextWindow: 258_400, contextUsedPercent: 30, accuracy: 'exact' },
          }
        : {
            model: revision === 2 ? 'gpt-5.6-terra' : 'gpt-5.6-unknown',
            modelObservedAt: revision * 1_000,
            token: { accuracy: 'exact' },
          }
    },
  })

  try {
    await sync.syncNow(['codex'])
    let codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.token?.contextUsedPercent, 30)

    let changedAt = new Date(Date.now() + 2_000)
    await utimes(rollout, changedAt, changedAt)
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.model, 'gpt-5.6-terra')
    assert.equal(codex?.token?.contextUsedPercent, 30, 'same-model window miss must be transient')

    changedAt = new Date(Date.now() + 4_000)
    await utimes(rollout, changedAt, changedAt)
    await sync.syncNow(['codex'])
    codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.model, 'gpt-5.6-unknown')
    assert.equal(codex?.token?.contextUsedPercent, undefined)
    assert.equal(codex?.token?.contextWindow, undefined)
    assert.equal(codex?.token?.clearContext, undefined)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService drops rollout quota when App Server wins during an in-flight scan', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-authority-race-')
  const sessions = join(home, 'sessions', '2026', '08', '12')
  const sessionId = '019fa003-7777-8888-9999-aaaabbbbcccc'
  const rollout = join(sessions, `rollout-2026-08-12-${sessionId}.jsonl`)
  await mkdir(sessions, { recursive: true })
  await writeFile(
    rollout,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: sessionId, cwd: 'E:/work/authority-race' },
    }),
    'utf8',
  )

  let authoritative = false
  let signalReadStarted!: () => void
  let finishRead!: (snapshot: CodexRolloutSnapshot) => void
  const readStarted = new Promise<void>((resolve) => {
    signalReadStarted = resolve
  })
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
    isCodexQuotaAuthoritative: () => authoritative,
    codexRolloutReader: async () => {
      signalReadStarted()
      return await new Promise<CodexRolloutSnapshot>((resolve) => {
        finishRead = resolve
      })
    },
  })

  try {
    const scan = sync.syncNow(['codex'])
    await readStarted
    authoritative = true
    finishRead({
      model: 'gpt-5.6-sol',
      modelObservedAt: Date.now(),
      token: {
        contextWindow: 258_400,
        contextUsedPercent: 40,
        rateLimitId: 'codex',
        rateLimits: {
          sevenDay: { usedPercent: 97, resetsAt: 1_900_000_000, windowMinutes: 10_080 },
        },
        accuracy: 'exact',
      },
    })
    await scan

    const codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.equal(codex?.token?.contextUsedPercent, 40)
    assert.equal(codex?.token?.rateLimits, undefined)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService throttles Claude account quota resolution across steady scans', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-claude-quota-cache-')
  let resolveCount = 0
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    claudeQuotaResolver: async () => {
      resolveCount += 1
      return {
        rateLimits: {
          sevenDay: {
            usedPercent: 12,
            resetsAt: Math.floor(Date.now() / 1000) + 86_400,
            windowMinutes: 10_080,
          },
        },
        updatedAt: Date.now(),
        source: 'oauth',
      }
    },
  })

  try {
    await sync.syncNow(['claude_code'])
    await sync.syncNow(['claude_code'])
    assert.equal(resolveCount, 1, 'quota endpoint should run at most once per cache interval')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService retains Claude quota when a later refresh is unavailable', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-claude-quota-expiry-')
  let now = Date.now()
  const observedAt = now
  let authenticated = true
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    now: () => now,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    claudeQuotaResolver: async () =>
      authenticated
        ? {
            rateLimits: {
              sevenDay: {
                usedPercent: 18,
                resetsAt: Math.floor(observedAt / 1000) + 7 * 86_400,
                windowMinutes: 10_080,
              },
            },
            updatedAt: observedAt,
            source: 'oauth',
          }
        : undefined,
  })

  try {
    await sync.syncNow(['claude_code'])
    let claude = hub.snapshot(now).agents.find((agent) => agent.agentType === 'claude_code')
    assert.equal(claude?.token?.rateLimits?.sevenDay?.usedPercent, 18)

    authenticated = false
    now += 11 * 60_000
    await sync.syncNow(['claude_code'])
    claude = hub.snapshot(now).agents.find((agent) => agent.agentType === 'claude_code')
    assert.equal(claude?.token?.rateLimits?.sevenDay?.usedPercent, 18)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService flushes continuous filesystem writes within one bounded window', async (t) => {
  const home = await mkdtempJoin('codepulse-bounded-watch-')
  const changes = new Map<string, () => void>()
  let processChecks = 0
  let closedWatchers = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sync = new SessionSyncService({
    hub: new StatusHub(),
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: join(home, 'no-kimi'),
    codexProcessAlive: () => {
      processChecks += 1
      return false
    },
    kimiProcessAlive: () => false,
    watchFactory: (root, onChange) => {
      changes.set(root, onChange)
      return Object.assign(new EventEmitter(), {
        close: () => {
          closedWatchers += 1
        },
      }) as FSWatcher
    },
  })
  try {
    await sync.start()
    const change = changes.get(join(home, 'sessions'))!
    assert.ok(change)
    assert.equal(processChecks, 1)
    change()
    t.mock.timers.tick(100)
    change()
    t.mock.timers.tick(99)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(processChecks, 1)
    t.mock.timers.tick(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(
      processChecks,
      2,
      'second write must not push the first deadline from 200 to 300 ms',
    )
    sync.stop()
    change()
    t.mock.timers.tick(300)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(processChecks, 2)
    assert.equal(closedWatchers, changes.size)
  } finally {
    sync.stop()
    t.mock.timers.reset()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService keeps scans serialized when one CLI fails before another finishes', async (t) => {
  const home = await mkdtempJoin('codepulse-scan-failure-')
  let release!: () => void
  let started!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  let kimiChecks = 0
  const errors = t.mock.method(console, 'error', () => undefined)
  const sync = new SessionSyncService({
    hub: new StatusHub(),
    userHome: home,
    disableWatch: true,
    codexProcessAlive: async () => {
      throw new Error('simulated process-list failure')
    },
    kimiProcessAlive: async () => {
      kimiChecks += 1
      if (kimiChecks === 1) {
        started()
        await gate
      }
      return false
    },
  })
  try {
    const first = sync.syncNow(['codex', 'kimi'])
    await firstStarted
    await new Promise<void>((resolve) => setImmediate(resolve))
    const second = sync.syncNow(['kimi'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(kimiChecks, 1, 'the failed source must not release a still-running scan')
    release()
    await Promise.all([first, second])
    assert.equal(kimiChecks, 2)
    assert.equal(errors.mock.callCount(), 1)
  } finally {
    release()
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService coalesces refreshes requested during an active scan', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-coalesced-')
  let releaseFirstScan!: () => void
  let releaseSecondScan!: () => void
  let markFirstScanStarted!: () => void
  let markSecondScanStarted!: () => void
  const firstScanGate = new Promise<void>((resolve) => {
    releaseFirstScan = resolve
  })
  const secondScanGate = new Promise<void>((resolve) => {
    releaseSecondScan = resolve
  })
  const firstScanStarted = new Promise<void>((resolve) => {
    markFirstScanStarted = resolve
  })
  const secondScanStarted = new Promise<void>((resolve) => {
    markSecondScanStarted = resolve
  })
  let processChecks = 0
  const sync = new SessionSyncService({
    hub: new StatusHub({ sessionThrottleMs: 0 }),
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: async () => {
      processChecks += 1
      if (processChecks === 1) {
        markFirstScanStarted()
        await firstScanGate
      } else if (processChecks === 2) {
        markSecondScanStarted()
        await secondScanGate
      }
      return false
    },
  })

  try {
    const first = sync.syncNow(['codex'])
    await firstScanStarted
    const second = sync.syncNow(['codex'])
    const third = sync.syncNow(['codex'])
    releaseFirstScan()
    await first
    await secondScanStarted
    let trailingResolved = false
    void second.then(() => {
      trailingResolved = true
    })
    await Promise.resolve()
    assert.equal(trailingResolved, false, 'trailing callers must await their own generation')
    releaseSecondScan()
    await Promise.all([second, third])
    assert.equal(processChecks, 2, 'overlapping requests should share one trailing scan')
  } finally {
    releaseFirstScan()
    releaseSecondScan()
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService stop releases active and trailing scan waiters', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-stop-waiters-')
  let releaseScan!: () => void
  let markScanStarted!: () => void
  const scanGate = new Promise<void>((resolve) => {
    releaseScan = resolve
  })
  const scanStarted = new Promise<void>((resolve) => {
    markScanStarted = resolve
  })
  let scanFinished = false
  const sync = new SessionSyncService({
    hub: new StatusHub({ sessionThrottleMs: 0 }),
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: async () => {
      markScanStarted()
      await scanGate
      scanFinished = true
      return false
    },
  })

  try {
    const active = sync.syncNow(['codex'])
    await scanStarted
    const trailing = sync.syncNow(['codex'])
    sync.stop()

    const outcome = await Promise.race([
      Promise.all([active, trailing]).then(() => 'resolved' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 250)),
    ])
    assert.equal(outcome, 'resolved', 'stop must release every caller waiting on scan work')
    assert.equal(scanFinished, false, 'shutdown must not wait for the blocked scan dependency')
  } finally {
    releaseScan()
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService can scan only the dirty source', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-source-')
  const codexHome = join(home, 'codex')
  const claudeHome = join(home, 'claude')
  const codexSessions = join(codexHome, 'sessions', '2026', '07', '16')
  const codexSessionId = '019f7004-aaaa-bbbb-cccc-ddddeeeeffff'
  const claudeSessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
  const rollout = join(codexSessions, `rollout-2026-07-16-${codexSessionId}.jsonl`)

  await mkdir(codexSessions, { recursive: true })
  await writeFile(
    rollout,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: codexSessionId, cwd: 'E:/work/dirty-codex' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } },
        },
      }),
    ].join('\n'),
    'utf8',
  )
  await utimes(rollout, new Date(), new Date())
  await mkdir(join(claudeHome, 'sessions'), { recursive: true })
  await writeFile(
    join(claudeHome, 'sessions', '515151.json'),
    JSON.stringify({
      pid: 515_151,
      sessionId: claudeSessionId,
      cwd: 'E:/work/clean-claude',
      updatedAt: Date.now(),
    }),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome,
    grokHome: join(home, 'no-grok'),
    claudeHome,
    disableWatch: true,
    codexProcessAlive: () => true,
    isPidAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    assert.deepEqual(
      hub.snapshot().agents.map((agent) => agent.agentType),
      ['codex'],
    )

    await sync.syncNow(['claude_code'])
    assert.deepEqual(
      hub
        .snapshot()
        .agents.map((agent) => agent.agentType)
        .sort(),
      ['claude_code', 'codex'],
    )
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService shares highest same-window weekly % across projects (not stale mtime)', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-quota-share-')
  const sessions = join(home, 'sessions', '2026', '07', '15')
  const futureSeconds = Math.floor(Date.now() / 1000) + 86_400
  // These resets straddle the old five-minute rounding boundary by two seconds.
  const resetBeforeBoundary = Math.floor(futureSeconds / 300) * 300 + 149
  const resetAfterBoundary = resetBeforeBoundary + 2
  const staleId = '019f8000-aaaa-bbbb-cccc-ddddeeeeff01'
  const freshId = '019f8000-aaaa-bbbb-cccc-ddddeeeeff02'
  const sparkId = '019f8000-aaaa-bbbb-cccc-ddddeeeeff03'
  const staleCwd = 'E:/work/stale-2pct'
  const freshCwd = 'E:/work/fresh-35pct'
  const sparkCwd = 'E:/work/spark-0pct'

  await mkdir(sessions, { recursive: true })

  async function writeRollout(
    sessionId: string,
    cwd: string,
    usedPercent: number,
    limitId: string,
    limitName: string | null,
    mtimeOffsetSec: number,
    resetsAt: number,
  ) {
    const file = join(sessions, `rollout-2026-07-15T12-00-00-${sessionId}.jsonl`)
    await writeFile(
      file,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: sessionId, cwd, model: 'gpt-5.3-codex' },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 256000,
              last_token_usage: { input_tokens: 1000, output_tokens: 1, total_tokens: 1001 },
            },
            rate_limits: {
              limit_id: limitId,
              ...(limitName ? { limit_name: limitName } : {}),
              primary: {
                used_percent: usedPercent,
                window_minutes: 10080,
                resets_at: resetsAt,
              },
            },
          },
        }),
      ].join('\n'),
      'utf8',
    )
    const t = new Date(Date.now() + mtimeOffsetSec * 1000)
    await utimes(file, t, t)
  }

  // Freshest mtime is Spark 0% — must NOT win over main weekly 35%.
  await writeRollout(staleId, staleCwd, 2, 'codex', null, -30, resetAfterBoundary)
  await writeRollout(freshId, freshCwd, 35, 'codex', null, -10, resetBeforeBoundary)
  await writeRollout(
    sparkId,
    sparkCwd,
    0,
    'codex_bengalfox',
    'GPT-5.3-Codex-Spark',
    0,
    resetAfterBoundary,
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow()
    const agents = hub.snapshot().agents.filter((a) => a.agentType === 'codex')
    assert.ok(agents.length >= 2, `expected multiple codex projects, got ${agents.length}`)
    for (const agent of agents) {
      // Shared main weekly — even the project whose own file only had 2%.
      assert.equal(
        agent.token?.rateLimits?.sevenDay?.usedPercent,
        35,
        `${agent.workspacePath} should show shared 35% weekly, not stale/spark`,
      )
    }
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService keeps same-window Codex quota stable as live rollouts rotate', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-quota-rotation-')
  const sessions = join(home, 'sessions', '2026', '07', '20')
  const highId = '019fa100-aaaa-bbbb-cccc-ddddeeeeff01'
  const lowId = '019fa100-aaaa-bbbb-cccc-ddddeeeeff02'
  const highPath = join(sessions, `rollout-2026-07-20-${highId}.jsonl`)
  const lowPath = join(sessions, `rollout-2026-07-20-${lowId}.jsonl`)
  const firstReset = Math.floor(Date.now() / 1000) + 86_400
  const nextReset = firstReset + 7 * 24 * 60 * 60
  await mkdir(sessions, { recursive: true })

  /** Writes one minimal Codex quota rollout for the requested account window. */
  async function writeQuotaRollout(
    path: string,
    sessionId: string,
    cwd: string,
    usedPercent: number,
    resetsAt: number,
  ): Promise<void> {
    await writeFile(
      path,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              model_context_window: 256000,
              last_token_usage: { input_tokens: 1_000, total_tokens: 1_000 },
            },
            rate_limits: {
              limit_id: 'codex',
              primary: { used_percent: usedPercent, window_minutes: 10080, resets_at: resetsAt },
            },
          },
        }),
      ].join('\n'),
      'utf8',
    )
  }

  await writeQuotaRollout(highPath, highId, 'E:/work/quota-high', 35, firstReset)
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])

    const staleAt = new Date(Date.now() - 10 * 60_000)
    await utimes(highPath, staleAt, staleAt)
    await writeQuotaRollout(lowPath, lowId, 'E:/work/quota-low', 2, firstReset)
    await sync.syncNow(['codex'])
    let low = hub.snapshot().agents.find((agent) => agent.workspacePath === 'E:/work/quota-low')
    assert.equal(low?.token?.rateLimits?.sevenDay?.usedPercent, 35)

    await writeQuotaRollout(lowPath, lowId, 'E:/work/quota-low', 2, nextReset)
    const changedAt = new Date(Date.now() + 2_000)
    await utimes(lowPath, changedAt, changedAt)
    await sync.syncNow(['codex'])
    low = hub.snapshot().agents.find((agent) => agent.workspacePath === 'E:/work/quota-low')
    assert.equal(low?.token?.rateLimits?.sevenDay?.usedPercent, 35)
    for (let confirmation = 0; confirmation < 4; confirmation += 1) {
      await sync.syncNow(['codex'])
    }
    low = hub.snapshot().agents.find((agent) => agent.workspacePath === 'E:/work/quota-low')
    assert.equal(
      low?.token?.rateLimits?.sevenDay?.usedPercent,
      35,
      'cached replays of one lower rollout row must not count as five physical observations',
    )

    // Each rewrite keeps the same byte size, so the rollout cache can only see it
    // through a new mtime. Back-to-back writes can share one filesystem timestamp
    // tick (~15.6 ms on Windows), which would replay the previous row and lose a
    // physical observation. Stamp every rewrite with its own future mtime instead.
    for (const [index, usedPercent] of [3, 4, 5, 6].entries()) {
      await writeQuotaRollout(lowPath, lowId, 'E:/work/quota-low', usedPercent, nextReset)
      const rewrittenAt = new Date(changedAt.getTime() + (index + 1) * 1_000)
      await utimes(lowPath, rewrittenAt, rewrittenAt)
      await sync.syncNow(['codex'])
    }
    low = hub.snapshot().agents.find((agent) => agent.workspacePath === 'E:/work/quota-low')
    assert.equal(low?.token?.rateLimits?.sevenDay?.usedPercent, 6)
    assert.equal(low?.token?.rateLimits?.sevenDay?.resetsAt, nextReset)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService rebinds an unchanged Codex quota to its newer rollout source', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-quota-rebind-')
  const sessions = join(home, 'sessions', '2026', '07', '20')
  const projectId = '019fa200-aaaa-bbbb-cccc-ddddeeeeff01'
  const firstQuotaId = '019fa200-aaaa-bbbb-cccc-ddddeeeeff02'
  const secondQuotaId = '019fa200-aaaa-bbbb-cccc-ddddeeeeff03'
  const projectPath = join(sessions, `rollout-2026-07-20-${projectId}.jsonl`)
  const firstQuotaPath = join(sessions, `rollout-2026-07-20-${firstQuotaId}.jsonl`)
  const secondQuotaPath = join(sessions, `rollout-2026-07-20-${secondQuotaId}.jsonl`)
  const resetAt = Math.floor(Date.now() / 1000) + 6 * 86_400
  await mkdir(sessions, { recursive: true })
  await writeFile(
    projectPath,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: projectId, cwd: 'E:/work/quota-rebind-project' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 2_000, total_tokens: 2_000 },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )

  /** Writes an account-quota rollout whose displayed values remain unchanged. */
  async function writeQuotaSource(path: string, sessionId: string): Promise<void> {
    await writeFile(
      path,
      [
        JSON.stringify({
          type: 'session_meta',
          payload: { id: sessionId, cwd: `E:/work/${sessionId}` },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { last_token_usage: { input_tokens: 1_000, total_tokens: 1_000 } },
            rate_limits: {
              limit_id: 'codex',
              primary: { used_percent: 24, window_minutes: 10080, resets_at: resetAt },
            },
          },
        }),
      ].join('\n'),
      'utf8',
    )
  }

  await writeQuotaSource(firstQuotaPath, firstQuotaId)
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const projectQuotaPaths: Array<string | undefined> = []
  hub.on('event', (event) => {
    if (event.eventType === 'token_snapshot' && event.externalSessionId === projectId) {
      projectQuotaPaths.push(event.tokenSourcePath)
    }
  })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    assert.equal(projectQuotaPaths.at(-1), firstQuotaPath)

    await writeQuotaSource(secondQuotaPath, secondQuotaId)
    const newer = new Date(Date.now() + 2_000)
    await utimes(secondQuotaPath, newer, newer)
    await sync.syncNow(['codex'])
    assert.equal(projectQuotaPaths.at(-1), secondQuotaPath)
    assert.equal(projectQuotaPaths.length, 2, 'source change should emit one quota-only rebind')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService keeps Codex weekly quota from a parallel same-workspace rollout', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-parallel-quota-')
  const sessions = join(home, 'sessions', '2026', '07', '17')
  const cwd = 'E:/work/parallel-codex'
  const quotaId = '019f9000-aaaa-bbbb-cccc-ddddeeeeff01'
  const modelId = '019f9000-aaaa-bbbb-cccc-ddddeeeeff02'
  const futureReset = Math.floor(Date.now() / 1000) + 5 * 24 * 60 * 60
  const olderModelAt = new Date(Date.now() - 60_000).toISOString()
  const newerModelAt = new Date().toISOString()
  await mkdir(sessions, { recursive: true })

  const quotaRollout = join(sessions, `rollout-2026-07-17T01-00-00-${quotaId}.jsonl`)
  await writeFile(
    quotaRollout,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: quotaId, cwd } }),
      JSON.stringify({
        timestamp: olderModelAt,
        type: 'turn_context',
        payload: { model: 'gpt-5.6-sol', effort: 'high' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 20_000, output_tokens: 10, total_tokens: 20_010 },
          },
          rate_limits: {
            limit_id: 'codex',
            primary: {
              used_percent: 42,
              window_minutes: 10080,
              resets_at: futureReset,
            },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )

  const modelRollout = join(sessions, `rollout-2026-07-17T01-01-00-${modelId}.jsonl`)
  await writeFile(
    modelRollout,
    [
      JSON.stringify({ type: 'session_meta', payload: { id: modelId, cwd } }),
      JSON.stringify({
        timestamp: newerModelAt,
        type: 'turn_context',
        payload: { model: 'gpt-5.6-terra', effort: 'max' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 256000,
            last_token_usage: { input_tokens: 30_000, output_tokens: 20, total_tokens: 30_020 },
          },
        },
      }),
    ].join('\n'),
    'utf8',
  )

  const now = new Date()
  await utimes(quotaRollout, now, now)
  await utimes(modelRollout, now, now)

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    const agents = hub.snapshot().agents.filter((agent) => agent.agentType === 'codex')
    assert.equal(agents.length, 2)
    const modelSession = agents.find((agent) => agent.externalSessionId === modelId)
    assert.equal(modelSession?.model, 'gpt-5.6-terra')
    assert.equal(modelSession?.token?.contextUsedPercent, (30_000 / 256_000) * 100)
    assert.ok(agents.every((agent) => agent.token?.rateLimits?.sevenDay?.usedPercent === 42))
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService quota fallback skips a newer rollout without rate limits', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-quota-fallback-')
  const sessions = join(home, 'sessions', '2026', '07', '17')
  const quotaId = '019f9100-aaaa-bbbb-cccc-ddddeeeeff01'
  const emptyId = '019f9100-aaaa-bbbb-cccc-ddddeeeeff02'
  const futureReset = Math.floor(Date.now() / 1000) + 4 * 24 * 60 * 60
  await mkdir(sessions, { recursive: true })

  const quotaRollout = join(sessions, `rollout-2026-07-17T00-00-00-${quotaId}.jsonl`)
  await writeFile(
    quotaRollout,
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 1_000, total_tokens: 1_010 } },
        rate_limits: {
          limit_id: 'codex',
          primary: {
            used_percent: 31,
            window_minutes: 10080,
            resets_at: futureReset,
          },
        },
      },
    }),
    'utf8',
  )

  const emptyRollout = join(sessions, `rollout-2026-07-17T00-01-00-${emptyId}.jsonl`)
  await writeFile(
    emptyRollout,
    JSON.stringify({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 2_000, total_tokens: 2_010 } },
      },
    }),
    'utf8',
  )

  const idleAt = Date.now() - 10 * 60_000
  await utimes(quotaRollout, new Date(idleAt - 1_000), new Date(idleAt - 1_000))
  await utimes(emptyRollout, new Date(idleAt), new Date(idleAt))

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: home,
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    codexProcessAlive: () => true,
  })

  try {
    await sync.syncNow(['codex'])
    const codex = hub.snapshot().agents.find((agent) => agent.agentType === 'codex')
    assert.ok(codex)
    assert.equal(codex?.workspacePath, undefined)
    assert.equal(codex?.token?.rateLimits?.sevenDay?.usedPercent, 31)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService hydrates Kimi model, effort, context, and native timing', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-kimi-')
  const sessionId = 'session_kimi_sync'
  const cwd = 'E:/work/kimi-open'
  const sessionDir = join(home, 'sessions', 'wd_kimi', sessionId)
  const agentDir = join(sessionDir, 'agents', 'main')
  const wirePath = join(agentDir, 'wire.jsonl')
  const promptAt = Date.now() - 4_000
  const stepAt = promptAt + 20
  await mkdir(agentDir, { recursive: true })
  await writeFile(
    join(home, 'session_index.jsonl'),
    `${JSON.stringify({ sessionId, sessionDir, workDir: cwd })}\n`,
    'utf8',
  )
  await writeFile(
    wirePath,
    [
      JSON.stringify({ type: 'turn.prompt', time: promptAt }),
      JSON.stringify({
        type: 'context.append_loop_event',
        event: { type: 'step.begin' },
        time: stepAt,
      }),
      JSON.stringify({
        type: 'llm.request',
        modelAlias: 'kimi-code/k3',
        thinkingEffort: 'max',
        maxTokens: 150_000,
        time: stepAt + 1,
      }),
      JSON.stringify({
        type: 'usage.record',
        model: 'kimi-code/k3',
        usage: { inputOther: 1_000, inputCacheRead: 49_000, inputCacheCreation: 0, output: 300 },
        time: stepAt + 2,
      }),
      JSON.stringify({
        type: 'context.append_loop_event',
        event: { type: 'step.end' },
        time: stepAt + 3,
      }),
      JSON.stringify({
        type: 'context.append_loop_event',
        event: { type: 'step.begin' },
        time: stepAt + 4,
      }),
      JSON.stringify({
        type: 'llm.request',
        modelAlias: 'kimi-code/k3',
        thinkingEffort: 'max',
        maxTokens: 149_700,
        time: stepAt + 5,
      }),
    ].join('\n'),
    'utf8',
  )

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: home,
    kimiProcessAlive: () => true,
    kimiQuotaResolver: async () => ({
      rateLimits: {
        fiveHour: { usedPercent: 100, resetsAt: 1_800_000_000, windowMinutes: 300 },
        sevenDay: { usedPercent: 20, resetsAt: 1_800_604_800, windowMinutes: 10_080 },
      },
      updatedAt: Date.now(),
      source: 'api',
    }),
    disableWatch: true,
  })
  try {
    await sync.syncNow(['kimi'])
    const kimi = hub.snapshot().agents.find((agent) => agent.agentType === 'kimi')
    assert.ok(kimi)
    assert.equal(kimi?.model, 'kimi-code/k3')
    assert.equal(kimi?.reasoningEffort, 'max')
    assert.equal(kimi?.token?.input, 50_000)
    assert.equal(kimi?.token?.contextWindow, 200_000)
    assert.equal(kimi?.token?.contextUsedPercent, 25.15)
    assert.equal(kimi?.token?.rateLimits?.fiveHour?.usedPercent, 100)
    assert.equal(kimi?.token?.rateLimits?.sevenDay?.usedPercent, 20)
    assert.deepEqual(kimi?.turnTiming, {
      state: 'active',
      startedAt: promptAt,
      observedAt: stepAt + 4,
    })
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService does not treat a Kimi step.end as whole-turn completion', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-kimi-step-')
  const sessionId = 'session_kimi_multi_step'
  const cwd = 'E:/work/kimi-multi-step'
  const sessionDir = join(home, 'sessions', 'wd_kimi', sessionId)
  const agentDir = join(sessionDir, 'agents', 'main')
  const wirePath = join(agentDir, 'wire.jsonl')
  const promptAt = Date.now() - 1_000
  const stepAt = promptAt + 20
  const activeRows = [
    JSON.stringify({ type: 'turn.prompt', time: promptAt }),
    JSON.stringify({
      type: 'context.append_loop_event',
      event: { type: 'step.begin' },
      time: stepAt,
    }),
  ]
  await mkdir(agentDir, { recursive: true })
  await writeFile(
    join(home, 'session_index.jsonl'),
    `${JSON.stringify({ sessionId, sessionDir, workDir: cwd })}\n`,
    'utf8',
  )
  await writeFile(wirePath, activeRows.join('\n'), 'utf8')

  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const notifications: Array<{ dedupeKey: string }> = []
  hub.on('notification', (notification) => notifications.push(notification))
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: home,
    kimiProcessAlive: () => true,
    kimiQuotaResolver: async () => undefined,
    disableWatch: true,
  })

  try {
    await sync.syncNow(['kimi'])
    let kimi = hub.snapshot().agents.find((agent) => agent.agentType === 'kimi')
    assert.equal(kimi?.state, TurnState.PROMPT_SUBMITTED)

    await writeFile(
      wirePath,
      [
        ...activeRows,
        JSON.stringify({
          type: 'context.append_loop_event',
          event: { type: 'step.end' },
          time: stepAt + 100,
        }),
      ].join('\n'),
      'utf8',
    )
    const changedAt = new Date(Date.now() + 1_000)
    await utimes(wirePath, changedAt, changedAt)
    await sync.syncNow(['kimi'])

    kimi = hub.snapshot().agents.find((agent) => agent.agentType === 'kimi')
    assert.equal(kimi?.state, TurnState.PROMPT_SUBMITTED)
    assert.equal(notifications.length, 0)

    hub.ingest({
      id: 'kimi-real-stop',
      source: 'kimi',
      eventType: 'turn_stop',
      externalSessionId: sessionId,
      cwd,
      timestamp: stepAt + 200,
    })
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0]?.dedupeKey.startsWith('done:'), true)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('StatusHub does not let same-window weekly % go backwards from stale snapshots', () => {
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const future = Math.floor(Date.now() / 1000) + 86_400

  hub.ingest({
    id: 'high',
    source: 'codex',
    eventType: 'token_snapshot',
    cwd: 'E:/work/a',
    timestamp: 100,
    token: {
      accuracy: 'estimated',
      rateLimitId: 'codex',
      rateLimits: {
        sevenDay: { usedPercent: 35, resetsAt: future, windowMinutes: 10_080 },
      },
    },
  })
  hub.ingest({
    id: 'stale-low',
    source: 'codex',
    eventType: 'token_snapshot',
    cwd: 'E:/work/a',
    timestamp: 200,
    token: {
      accuracy: 'estimated',
      rateLimitId: 'codex',
      rateLimits: {
        sevenDay: { usedPercent: 2, resetsAt: future, windowMinutes: 10_080 },
      },
    },
  })

  const codex = hub.snapshot().agents.find((a) => a.agentType === 'codex')
  assert.equal(codex?.token?.rateLimits?.sevenDay?.usedPercent, 35)
})

test('StatusHub accepts a higher official reading immediately after a zero sample', () => {
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const past = Math.floor(Date.now() / 1000) - 3_600

  hub.ingest({
    id: 'soft-zero',
    source: 'codex',
    eventType: 'token_snapshot',
    cwd: 'E:/work/reset',
    timestamp: 100,
    token: {
      accuracy: 'estimated',
      rateLimitId: 'codex',
      rateLimits: {
        sevenDay: { usedPercent: 0, resetsAt: past, windowMinutes: 10_080 },
      },
    },
  })
  hub.ingest({
    id: 'stale-pre-reset',
    source: 'codex',
    eventType: 'token_snapshot',
    cwd: 'E:/work/reset',
    timestamp: 200,
    token: {
      accuracy: 'estimated',
      rateLimitId: 'codex',
      rateLimits: {
        sevenDay: { usedPercent: 88, resetsAt: past, windowMinutes: 10_080 },
      },
    },
  })

  const codex = hub.snapshot().agents.find((a) => a.agentType === 'codex')
  assert.equal(codex?.token?.rateLimits?.sevenDay?.usedPercent, 88)
})

test('SessionSyncService hydrates OpenCode sessions from the local session database', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-opencode-')
  const cwd = 'E:/work/codepulse'
  const updatedAt = Date.now()
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: join(home, 'no-kimi'),
    opencodeHome: home,
    disableWatch: true,
    opencodeSessionReader: async () => [
      {
        sessionId: 'ses_opencode_test',
        cwd,
        mtimeMs: updatedAt,
        sourcePath: join(home, 'opencode.db'),
        model: 'xiaomi/mimo-v2.6-pro',
        modelObservedAt: updatedAt,
        token: {
          input: 12_000,
          cachedInput: 48_000,
          output: 3_200,
          reasoningOutput: 800,
          total: 63_200,
          accuracy: 'exact',
        },
      },
    ],
  })

  await sync.syncNow(['opencode'])

  const agent = hub.snapshot().agents.find((a) => a.agentType === 'opencode')
  assert.ok(agent, 'opencode agent should be present')
  assert.equal(agent.model, 'xiaomi/mimo-v2.6-pro')
  assert.equal(agent.token?.input, 12_000)
  assert.equal(agent.token?.cachedInput, 48_000)
  assert.equal(agent.token?.output, 3_200)
  assert.equal(agent.token?.reasoningOutput, 800)
  assert.equal(agent.token?.total, 63_200)
})

test('SessionSyncService publishes MiMo Token Plan quota for OpenCode without a live session', async () => {
  const home = await mkdtempJoin('codepulse-session-sync-mimo-')
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const resetsAt = Math.round(Date.now() / 1000) + 20 * 24 * 3600
  let resolves = 0
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: join(home, 'no-kimi'),
    opencodeHome: home,
    disableWatch: true,
    opencodeSessionReader: async () => [],
    mimoQuotaResolver: async () => {
      resolves += 1
      return {
        rateLimits: { sevenDay: { usedPercent: 25, resetsAt, windowMinutes: 31 * 24 * 60 } },
        planCode: 'standard',
        updatedAt: Date.now(),
      }
    },
  })

  await sync.syncNow(['opencode'])
  await sync.syncNow(['opencode'])

  const agent = hub.snapshot().agents.find((a) => a.agentType === 'opencode')
  assert.ok(agent, 'opencode quota row should be present')
  assert.equal(agent.token?.rateLimits?.sevenDay?.usedPercent, 25)
  // A 20-day monthly reset must survive the weekly far-future guard.
  assert.equal(agent.token?.rateLimits?.sevenDay?.resetsAt, resetsAt)
  assert.equal(agent.token?.rateLimitName, 'MiMo Token Plan standard')
  // The console is polled at a bounded cadence, not on every scan.
  assert.equal(resolves, 1)
})

async function mkdtempJoin(prefix: string): Promise<string> {
  const { mkdtemp } = await import('node:fs/promises')
  return mkdtemp(join(tmpdir(), prefix))
}

test('SessionSyncService ignores expired Grok billing logs without inventing a task', async () => {
  const home = await mkdtempJoin('codepulse-grok-billing-expired-')
  const now = Date.parse('2026-10-20T10:00:00Z')
  await mkdir(join(home, 'logs'), { recursive: true })
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    grokHome: home,
    codexHome: join(home, 'no-codex'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    now: () => now,
  })
  const logPath = join(home, 'logs', 'unified.jsonl')
  const billing = (end: number) =>
    JSON.stringify({
      msg: 'billing: fetched credits config',
      ctx: {
        subscriptionTier: 'SuperGrok',
        config: {
          creditUsagePercent: 18,
          billingPeriodEnd: new Date(end).toISOString(),
        },
      },
    })
  try {
    await writeFile(logPath, [billing(now + 86_400_000), billing(now - 1_000)].join('\n'))
    await sync.syncNow(['grok'])
    assert.equal(hub.snapshot().agents.filter((a) => a.agentType === 'grok').length, 0)
    await writeFile(logPath, billing(now + 86_400_000))
    await sync.syncNow(['grok'])
    const account = hub.snapshot().agents.find((a) => a.agentType === 'grok')
    assert.equal(account?.token?.rateLimits?.sevenDay?.usedPercent, 18)
    assert.equal(account?.state, TurnState.IDLE)
    assert.equal(account?.workspacePath, undefined)
    assert.equal(account?.lastEventAt, 0)
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService backs off steady rescans when idle and speeds up when a task becomes active', async (t) => {
  const home = await mkdtempJoin('codepulse-adaptive-steady-')
  let now = 100_000
  let codexScans = 0
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: join(home, 'no-kimi'),
    opencodeHome: join(home, 'no-opencode'),
    disableWatch: true,
    now: () => now,
    codexProcessAlive: () => {
      codexScans += 1
      return false
    },
    kimiProcessAlive: () => false,
    claudeQuotaResolver: async () => undefined,
    opencodeSessionReader: () => [],
  })

  try {
    await sync.start()
    await sync.whenIdle()
    // Drain boot rescans (500ms, then 2000ms) separately so each settles before the next tick.
    now += 500
    t.mock.timers.tick(500)
    await sync.whenIdle()
    now += 1_500
    t.mock.timers.tick(1_500)
    await sync.whenIdle()
    const afterBoot = codexScans

    // While idle, 15s (much longer than old 3.5s) triggers zero steady scans.
    now += 15_000
    t.mock.timers.tick(15_000)
    await sync.whenIdle()
    assert.equal(codexScans, afterBoot, 'idle steady interval must stay backed off until 30s')

    // Reaching IDLE_STEADY_INTERVAL_MS (30s total from start) runs one fallback scan.
    const remainingToIdle = IDLE_STEADY_INTERVAL_MS - 17_000
    now += remainingToIdle
    t.mock.timers.tick(remainingToIdle)
    await sync.whenIdle()
    assert.equal(codexScans, afterBoot + 1, 'idle fallback scan must run at 30s')

    // When a task starts, pending 30s idle timer shortens to ACTIVE_STEADY_INTERVAL_MS (5s).
    hub.ingest({
      id: 'active-start',
      source: 'codex',
      eventType: 'prompt_submit',
      externalSessionId: 'sess-active-1',
      workspacePath: 'E:/work/active',
      timestamp: now,
    })
    now += ACTIVE_STEADY_INTERVAL_MS
    t.mock.timers.tick(ACTIVE_STEADY_INTERVAL_MS)
    await sync.whenIdle()
    assert.equal(codexScans, afterBoot + 2, 'active work must keep fast steady fallback coverage')

    // Completing the task returns steady polling to the idle cadence.
    hub.ingest({
      id: 'active-done',
      source: 'codex',
      eventType: 'turn_stop',
      externalSessionId: 'sess-active-1',
      workspacePath: 'E:/work/active',
      timestamp: now,
    })
    now += ACTIVE_STEADY_INTERVAL_MS + 1_000
    t.mock.timers.tick(ACTIVE_STEADY_INTERVAL_MS + 1_000)
    await sync.whenIdle()
    assert.equal(
      codexScans,
      afterBoot + 2,
      'completing all active work must drop back to the idle cadence',
    )
  } finally {
    sync.stop()
    t.mock.timers.reset()
    await rm(home, { recursive: true, force: true })
  }
})

test('isCliProcessAlive caches results for CLI_ALIVE_CACHE_MS and supports negative invalidation', async () => {
  let clock = 500_000
  let commandCalls = 0
  let aliveNow = false
  const excludedPid = 91_234

  const check = () =>
    isCliProcessAlive('codex', {
      platform: 'win32',
      excludedProcessIds: [excludedPid],
      useCache: true,
      now: () => clock,
      runCommand: async (command) => {
        commandCalls += 1
        if (command === 'tasklist') {
          return aliveNow
            ? '"codex.exe","91235","Console","1","20,000 K"'
            : 'INFO: No tasks are running'
        }
        return [
          '"ProcessId","ParentProcessId","Name"',
          `"${excludedPid}","100","codex.exe"`,
          '"91235","200","codex.exe"',
        ].join('\r\n')
      },
    })

  assert.equal(await check(), false)
  assert.equal(commandCalls, 1)

  // Within CLI_ALIVE_CACHE_MS (15s), repeated calls hit the cache.
  clock += CLI_ALIVE_CACHE_MS - 1_000
  assert.equal(await check(), false)
  assert.equal(commandCalls, 1)

  // Negative invalidation lets a newly launched CLI be detected immediately.
  aliveNow = true
  invalidateCliAliveNegativeCache('codex')
  assert.equal(await check(), true)
  const callsAfterFreshDetect = commandCalls
  assert.ok(callsAfterFreshDetect >= 2)

  // Positive results stay cached even if negative invalidation runs.
  invalidateCliAliveNegativeCache('codex')
  clock += 5_000
  assert.equal(await check(), true)
  assert.equal(commandCalls, callsAfterFreshDetect)

  // After CLI_ALIVE_CACHE_MS expires, the process list is queried again (reusing classification cache).
  clock += CLI_ALIVE_CACHE_MS
  assert.equal(await check(), true)
  assert.equal(commandCalls, callsAfterFreshDetect + 1)
})

test('isCliToolInstalled and SessionSyncService skip liveness queries for uninstalled tools', async () => {
  const existing = new Set(['C:\\tools\\codex.cmd'])
  assert.equal(
    await isCliToolInstalled('kimi', {
      cliHome: 'C:\\Users\\demo\\.kimi-code',
      platform: 'win32',
      env: { PATH: 'C:\\tools;C:\\Windows\\System32' },
      pathExists: async (candidate) => existing.has(candidate),
    }),
    false,
  )
  assert.equal(
    await isCliToolInstalled('codex', {
      cliHome: 'C:\\Users\\demo\\.codex',
      platform: 'win32',
      env: { PATH: 'C:\\tools;C:\\Windows\\System32' },
      pathExists: async (candidate) => existing.has(candidate),
    }),
    true,
  )

  const home = await mkdtempJoin('codepulse-uninstalled-skip-')
  let codexAliveCalls = 0
  let kimiAliveCalls = 0
  const sync = new SessionSyncService({
    hub: new StatusHub({ sessionThrottleMs: 0 }),
    userHome: home,
    codexHome: join(home, 'no-codex'),
    kimiHome: join(home, 'no-kimi'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    isCliInstalled: (kind) => kind === 'codex',
    codexProcessAlive: () => {
      codexAliveCalls += 1
      return false
    },
    kimiProcessAlive: () => {
      kimiAliveCalls += 1
      return false
    },
  })

  try {
    await sync.syncNow(['codex', 'kimi'])
    assert.equal(codexAliveCalls, 1)
    assert.equal(kimiAliveCalls, 0, 'uninstalled Kimi must not trigger process liveness queries')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('manual rescans recheck an uninstalled CLI without full Hub snapshots', async (t) => {
  // CI runners have no Kimi CLI: every manual rescan drops the cached negative
  // install result, and the recheck must not rebuild a full Hub snapshot.
  const home = await mkdtempJoin('codepulse-uninstalled-recheck-')
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  let kimiAliveCalls = 0
  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    kimiHome: join(home, 'no-kimi'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    disableWatch: true,
    isCliInstalled: () => false,
    kimiProcessAlive: () => {
      kimiAliveCalls += 1
      return false
    },
  })

  try {
    await sync.syncNow(['kimi'])
    const snapshotCalls = t.mock.method(hub, 'snapshot')
    await sync.syncNow(['kimi'])
    assert.equal(snapshotCalls.mock.callCount(), 0, 'negative install recheck must not snapshot')
    assert.equal(kimiAliveCalls, 0)

    hub.ingest({
      id: 'kimi-hook-start',
      source: 'kimi',
      eventType: 'session_start',
      externalSessionId: 'kimi-recheck',
      cwd: 'E:/work/kimi-recheck',
      timestamp: Date.now(),
    })
    snapshotCalls.mock.resetCalls()
    await sync.syncNow(['kimi'])
    assert.equal(snapshotCalls.mock.callCount(), 0, 'hub-observed CLI must not need a snapshot')
    assert.equal(kimiAliveCalls, 1, 'a Kimi row in Hub must count as installed')
  } finally {
    sync.stop()
    await rm(home, { recursive: true, force: true })
  }
})

test('SessionSyncService ignores OpenCode SQLite sidecars and logs to prevent watch self-loops', async (t) => {
  assert.equal(shouldTriggerWatchSync('opencode', 'opencode.db'), true)
  assert.equal(shouldTriggerWatchSync('opencode', 'OPENCODE.DB'), true)
  assert.equal(shouldTriggerWatchSync('opencode', 'opencode.db-shm'), false)
  assert.equal(shouldTriggerWatchSync('opencode', 'opencode.db-wal'), false)
  assert.equal(shouldTriggerWatchSync('opencode', 'opencode.db-journal'), false)
  assert.equal(shouldTriggerWatchSync('opencode', 'opencode.log'), false)
  assert.equal(shouldTriggerWatchSync('opencode', 'log\\2026.log'), false)

  const home = await mkdtempJoin('codepulse-opencode-watch-loop-')
  const opencodeHome = join(home, 'opencode')
  await mkdir(opencodeHome, { recursive: true })
  let opencodeReads = 0
  let opencodeOnChange:
    | ((eventType?: string, filename?: string | Buffer | null) => void)
    | undefined
  let opencodeRecursive: boolean | undefined
  const hub = new StatusHub({ sessionThrottleMs: 0 })
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const sync = new SessionSyncService({
    hub,
    userHome: home,
    codexHome: join(home, 'no-codex'),
    grokHome: join(home, 'no-grok'),
    claudeHome: join(home, 'no-claude'),
    kimiHome: join(home, 'no-kimi'),
    opencodeHome,
    codexProcessAlive: () => false,
    kimiProcessAlive: () => false,
    claudeQuotaResolver: async () => undefined,
    opencodeSessionReader: () => {
      opencodeReads += 1
      // Reproduce SQLite WAL read-only open touching opencode.db-shm on Windows.
      opencodeOnChange?.('change', 'opencode.db-shm')
      return []
    },
    watchFactory: (root, onChange, options) => {
      if (root === opencodeHome) {
        opencodeOnChange = onChange
        opencodeRecursive = options?.recursive
      }
      return Object.assign(new EventEmitter(), { close: () => {} }) as FSWatcher
    },
  })

  try {
    await sync.start()
    await sync.whenIdle()
    assert.equal(opencodeRecursive, false, 'opencode watcher must not recurse into logs/storage')
    // Drain boot rescans (500ms, 2000ms) first.
    t.mock.timers.tick(500)
    await sync.whenIdle()
    t.mock.timers.tick(1_500)
    await sync.whenIdle()
    const afterBoot = opencodeReads

    // SQLite sidecars and log churn must never schedule a rescan or self-loop.
    opencodeOnChange?.('change', 'opencode.db-shm')
    opencodeOnChange?.('change', 'opencode.db-wal')
    opencodeOnChange?.('change', 'opencode.db-journal')
    opencodeOnChange?.('change', 'opencode.log')
    t.mock.timers.tick(5_000)
    await sync.whenIdle()
    assert.equal(
      opencodeReads,
      afterBoot,
      'SQLite sidecars and logs must not trigger watch rescans',
    )

    // A genuine main DB write triggers exactly one scan and does not self-loop via -shm.
    opencodeOnChange?.('change', 'opencode.db')
    t.mock.timers.tick(250)
    await sync.whenIdle()
    assert.equal(opencodeReads, afterBoot + 1)

    t.mock.timers.tick(2_000)
    await sync.whenIdle()
    assert.equal(
      opencodeReads,
      afterBoot + 1,
      'reading opencode.db must not loop via opencode.db-shm',
    )
  } finally {
    sync.stop()
    t.mock.timers.reset()
    await rm(home, { recursive: true, force: true })
  }
})
