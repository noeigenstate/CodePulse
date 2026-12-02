import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_DEVICE_DISPLAY,
  DEFAULT_INK_PLAN,
  DISPLAY_AGENT_TYPES,
  type AmbientSnapshot,
  type DeviceDisplayConfig,
  type DeviceDisplaySnapshot,
  type InkDisplayPlan,
  type InkScreenStatus,
} from '@codepulse/shared'
import { ProductIcon, type ProductNavigation } from './ProductFrame.js'
import { DeviceScreenPreview } from './DeviceScreenPreview.js'
import { DeviceProvisioningPanel } from './DeviceProvisioningPanel.js'
import { createDeviceDensityPreview, type DevicePreviewSource } from './device-density-preview.js'
import type { DeviceProvisioningCopy, Locale } from '../lib/i18n.js'
import type { CliToolType } from '../lib/dashboardSettings.js'
import {
  inkPlanChoice,
  selectInkPlan,
  inkControlChanges,
  nextInkBaseline,
  type InkBaseline,
} from './product-control-state.js'
import './product-control.css'
import './device-display.css'

const INK_AGENT_NAMES = { codex: 'Codex', claude_code: 'Claude', grok: 'Grok' } as const

type CliVisibility = Record<CliToolType, boolean>
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

export interface InkControlWorkspaceProps {
  active: boolean
  locale: Locale
  product: ProductNavigation
  deviceCopy: DeviceProvisioningCopy
  ink?: InkScreenStatus
  cliVisibility?: CliVisibility
}

export function InkControlWorkspace({
  active,
  locale,
  product,
  deviceCopy,
  ink,
  cliVisibility,
}: InkControlWorkspaceProps): JSX.Element {
  const zh = locale === 'zh'
  const connected = ink?.connection === 'connected'
  const savedPlan = product.shell.inkPlan ?? DEFAULT_INK_PLAN
  const [plan, setPlan] = useState<InkDisplayPlan>(savedPlan)
  const [displaySnap, setDisplaySnap] = useState<DeviceDisplaySnapshot>()
  const [displayDraft, setDisplayDraft] = useState<DeviceDisplayConfig>({
    ...DEFAULT_DEVICE_DISPLAY,
    agents: [...DEFAULT_DEVICE_DISPLAY.agents],
  })
  const [ambient, setAmbient] = useState<AmbientSnapshot>()
  const [source, setSource] = useState<DevicePreviewSource>('live')
  const [connectOpen, setConnectOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [previewError, setPreviewError] = useState('')
  const [temporaryError, setTemporaryError] = useState('')
  const [endingTemporary, setEndingTemporary] = useState(false)
  const [todoCount, setTodoCount] = useState<number>()
  const savedDisplayRef = useRef<DeviceDisplayConfig>()
  const savedPlanRef = useRef(savedPlan)
  const draftRef = useRef(displayDraft)
  const planRef = useRef(plan)
  const busyRef = useRef(false)
  const failedRef = useRef('')
  const aliveRef = useRef(true)
  const scheduleRef = useRef<() => void>(() => {})
  draftRef.current = displayDraft
  planRef.current = plan
  const visibilityRef = useRef(cliVisibility)
  visibilityRef.current = cliVisibility
  const filterDisplay = useCallback(
    (display: DeviceDisplayConfig): DeviceDisplayConfig => ({
      ...display,
      agents: display.agents.filter((agent) => visibilityRef.current?.[agent] !== false),
    }),
    [],
  )

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])
  useEffect(() => {
    const previous = savedPlanRef.current
    setPlan((draft) => (equal(draft, previous) ? savedPlan : draft))
    savedPlanRef.current = savedPlan
  }, [savedPlan])
  useEffect(() => {
    setDisplayDraft((draft) => {
      const next = filterDisplay(draft)
      return equal(next, draft) ? draft : next
    })
  }, [cliVisibility, filterDisplay])
  const acceptDisplay = useCallback(
    (snapshot: DeviceDisplaySnapshot) => {
      const previous = savedDisplayRef.current
      const dirty = previous && !equal(draftRef.current, previous)
      savedDisplayRef.current = snapshot.config
      setDisplaySnap(snapshot)
      if (!dirty) setDisplayDraft(filterDisplay(snapshot.config))
    },
    [filterDisplay],
  )
  useEffect(
    () =>
      window.codepulse.onDeviceDisplay((snapshot) => {
        acceptDisplay(snapshot)
        scheduleRef.current()
      }),
    [acceptDisplay],
  )
  useEffect(() => {
    if (!active) return
    let alive = true,
      busy = false,
      pending = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      if (busy) {
        pending = true
        return
      }
      busy = true
      try {
        const snapshot = await window.codepulse.getDeviceDisplay()
        if (alive) {
          acceptDisplay(snapshot)
          setPreviewError('')
        }
      } catch {
        if (alive)
          setPreviewError(zh ? '读取画面失败，请重试' : 'Could not read the screen. Retry.')
      } finally {
        busy = false
        if (alive && pending) {
          pending = false
          schedule()
        }
      }
    }
    const schedule = () => {
      if (!alive || timer) return
      timer = setTimeout(() => {
        timer = undefined
        void read()
      }, 160)
    }
    scheduleRef.current = schedule
    const stop = window.codepulse.onStatus(schedule)
    schedule()
    return () => {
      alive = false
      stop()
      clearTimeout(timer)
      scheduleRef.current = () => {}
    }
  }, [active, acceptDisplay, zh])
  useEffect(() => {
    scheduleRef.current()
  }, [
    ink?.current,
    ink?.showing.kind,
    ink?.showing.kind === 'work' ? '' : ink?.showing.title,
    ink?.temporary?.until,
  ])
  useEffect(() => {
    if (!active) return
    let alive = true,
      received = false
    const stop = window.codepulse.onAmbient((snapshot) => {
      received = true
      if (alive) setAmbient(snapshot)
    })
    void window.codepulse
      .getAmbient()
      .then((snapshot) => {
        if (alive && !received) setAmbient(snapshot)
      })
      .catch(() => {})
    return () => {
      alive = false
      stop()
    }
  }, [active])

  useEffect(() => {
    if (!active) return
    let alive = true,
      received = false
    const accept = (snapshot: import('@codepulse/shared').AssistantSnapshot) => {
      if (alive) setTodoCount(snapshot.tasks.filter((task) => task.status === 'pending').length)
    }
    const stop = window.codepulse.onAssistant((snapshot) => {
      received = true
      accept(snapshot)
    })
    void window.codepulse
      .getAssistant()
      .then((snapshot) => {
        if (!received) accept(snapshot)
      })
      .catch(() => {})
    return () => {
      alive = false
      stop()
    }
  }, [active])
  useEffect(() => {
    setTemporaryError('')
  }, [ink?.temporary?.until])

  const display = filterDisplay(displayDraft)
  const pending = inkControlChanges(plan, display, savedPlan, displaySnap?.config)
  const count = pending.length
  // Offline changes auto-apply (the count above drops to zero), but they stay pending for the device.
  const baselineRef = useRef<InkBaseline>()
  baselineRef.current = nextInkBaseline(baselineRef.current, {
    connected,
    saving,
    plan: savedPlan,
    display: displaySnap?.config,
  })
  const offlineCount = baselineRef.current
    ? inkControlChanges(plan, display, baselineRef.current.plan, baselineRef.current.display).length
    : count
  const shownCount = connected ? count : offlineCount
  const signature = JSON.stringify([plan, display])
  const applyAll = useCallback(async () => {
    if (busyRef.current || !savedDisplayRef.current) return
    busyRef.current = true
    setSaving(true)
    setMessage('')
    const request = { plan: planRef.current, display: filterDisplay(draftRef.current) }
    try {
      const result = await window.codepulse.applyInk(request)
      if (!aliveRef.current) return
      failedRef.current = ''
      acceptDisplay(result.display)
      if (equal(planRef.current, request.plan)) setPlan(result.shell.inkPlan)
      if (equal(filterDisplay(draftRef.current), request.display))
        setDisplayDraft(filterDisplay(result.display.config))
    } catch {
      failedRef.current = JSON.stringify([request.plan, request.display])
      if (aliveRef.current) setMessage(zh ? '保存失败，请重试' : 'Save failed. Retry.')
    } finally {
      busyRef.current = false
      if (aliveRef.current) setSaving(false)
    }
  }, [acceptDisplay, filterDisplay, zh])
  useEffect(() => {
    if (
      !active ||
      !ink ||
      connected ||
      !product.ready ||
      !count ||
      saving ||
      !displaySnap ||
      failedRef.current === signature
    )
      return
    const timer = setTimeout(() => void applyAll(), 400)
    return () => clearTimeout(timer)
  }, [
    active,
    ink?.connection,
    connected,
    product.ready,
    count,
    signature,
    saving,
    displaySnap,
    applyAll,
  ])
  const changeDisplay = (patch: Partial<DeviceDisplayConfig>) => {
    setDisplayDraft((current) => filterDisplay({ ...current, ...patch }))
    setMessage('')
  }
  const toggleItem = (item: 'ambient' | 'todos') => {
    setPlan((current) => ({
      ...current,
      fixed: 'work',
      items: current.items.includes(item)
        ? current.items.filter((value) => value !== item)
        : [...current.items, item],
    }))
    setMessage('')
  }
  const endTemporary = async () => {
    setEndingTemporary(true)
    setTemporaryError('')
    try {
      await window.codepulse.endInkTemporary()
      scheduleRef.current()
    } catch {
      if (aliveRef.current)
        setTemporaryError(
          zh ? '未能回到工作画面，请重试' : 'Could not return to the work screen. Retry.',
        )
    } finally {
      if (aliveRef.current) setEndingTemporary(false)
    }
  }
  const sample = useMemo(
    () => (source === 'live' ? undefined : createDeviceDensityPreview(display, source)),
    [source, signature],
  )
  const status = sample ?? displaySnap?.status
  const tag = sample
    ? zh
      ? '样例'
      : 'Sample'
    : !connected
      ? zh
        ? '预览'
        : 'Preview'
      : ink?.temporary && ink.showing.kind !== 'work'
        ? zh
          ? '临时展示'
          : 'Temporary'
        : zh
          ? '当前画面'
          : 'Current screen'
  const headerActions = (
    <>
      {ink && !connected && (
        <button
          type="button"
          className={`product-button${connectOpen ? '' : ' primary'}`}
          aria-expanded={connectOpen}
          aria-controls="ink-provisioning"
          onClick={() => setConnectOpen((open) => !open)}
        >
          {connectOpen ? (zh ? '收起' : 'Collapse') : zh ? '连接设备' : 'Connect device'}
        </button>
      )}
      {ink?.temporary && (
        <button
          type="button"
          data-ink-temporary-end
          className="product-button"
          disabled={endingTemporary}
          onClick={() => void endTemporary()}
        >
          {endingTemporary ? (zh ? '返回中…' : 'Returning…') : zh ? '回到工作画面' : 'Back to work'}
        </button>
      )}
    </>
  )
  const previewOptions = (
    <div className="product-sample-options">
      <span>{zh ? '样例' : 'Samples'}</span>
      <div
        className="product-sample-buttons"
        role="group"
        aria-label={zh ? '预览内容' : 'Preview source'}
      >
        {(['live', 3, 6, 9] as DevicePreviewSource[]).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={source === value}
            onClick={() => setSource(value)}
          >
            {value === 'live' ? (zh ? '实时' : 'Live') : `${value} ${zh ? '任务' : 'tasks'}`}
          </button>
        ))}
      </div>
    </div>
  )
  const workOptions = (
    <details className="ink-work-options">
      <summary>{zh ? '画面细项' : 'Work-screen details'}</summary>
      <div className="ink-work-options-body">
        <div
          className="product-segments"
          role="group"
          aria-label={zh ? '工作画面内容' : 'Work-screen content'}
        >
          {(['hud', 'usage'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={display.mode === mode}
              onClick={() => changeDisplay({ mode })}
            >
              {mode === 'hud'
                ? zh
                  ? '工作状态'
                  : 'Work status'
                : zh
                  ? '开销看板'
                  : 'Spending board'}
            </button>
          ))}
        </div>
        <div className="hud-tools-grid">
          {DISPLAY_AGENT_TYPES.filter((agent) => cliVisibility?.[agent] !== false).map((agent) => (
            <label key={agent} className="hud-inline-check">
              <input
                type="checkbox"
                checked={display.agents.includes(agent)}
                onChange={(event) =>
                  changeDisplay({
                    agents: event.target.checked
                      ? [...display.agents, agent]
                      : display.agents.filter((value) => value !== agent),
                  })
                }
              />
              {INK_AGENT_NAMES[agent]}
            </label>
          ))}
        </div>
        <label className="hud-inline-check">
          <input
            type="checkbox"
            checked={display.showQuota}
            onChange={(event) => changeDisplay({ showQuota: event.target.checked })}
          />
          {zh ? '显示余量' : 'Show quota'}
        </label>
        <label className="hud-inline-check">
          <input
            type="checkbox"
            checked={display.showEnvironment}
            onChange={(event) => changeDisplay({ showEnvironment: event.target.checked })}
          />
          {zh ? '显示环境读数' : 'Show environment'}
        </label>
        <label className="hud-inline-check">
          <input
            type="checkbox"
            checked={Boolean(display.inverted)}
            onChange={(event) => changeDisplay({ inverted: event.target.checked })}
          />
          {zh ? '反色显示' : 'Invert screen'}
        </label>
        {display.mode === 'usage' && (
          <label className="product-cycle-row">
            <span>{zh ? '开销指标' : 'Spending metric'}</span>
            <select
              value={display.metric}
              onChange={(event) =>
                changeDisplay({ metric: event.target.value as DeviceDisplayConfig['metric'] })
              }
            >
              <option value="remaining">{zh ? '剩余' : 'Remaining'}</option>
              <option value="used">{zh ? '已用' : 'Used'}</option>
            </select>
          </label>
        )}
      </div>
    </details>
  )

  const openPage = (event: React.MouseEvent, page: 'ambient' | 'assistant') => {
    if ((event.target as Element).closest('[role="switch"]')) return
    void product.navigate(page)
  }
  return (
    <div className="ink-control-workspace">
      <div className="ink-preview-column">
        <section className="product-preview-stage ink-preview-card">
          {status ? (
            <DeviceScreenPreview
              status={status}
              active={active}
              sample={Boolean(sample)}
              live={!sample}
              fit
              compact
              heading={zh ? '画面预览' : 'Screen preview'}
              headerActions={headerActions}
              cornerTag={tag}
              options={previewOptions}
            />
          ) : (
            <>
              <div className="device-preview-header">
                <h2>{zh ? '画面预览' : 'Screen preview'}</h2>
                <div className="device-preview-header-actions">{headerActions}</div>
              </div>
              {!previewError && <p role="status">{zh ? '正在读取画面…' : 'Loading screen…'}</p>}
            </>
          )}
          {previewError && (
            <p className="ink-action-error" role="alert">
              {previewError}
              <button
                type="button"
                className="product-feature-link"
                onClick={() => scheduleRef.current()}
              >
                {zh ? '重试' : 'Retry'}
              </button>
            </p>
          )}
          {temporaryError && (
            <p className="ink-action-error" role="alert">
              {temporaryError}
            </p>
          )}
        </section>
        {connectOpen && !connected && active && (
          <section className="ink-connection-panel" id="ink-provisioning">
            <DeviceProvisioningPanel copy={deviceCopy} />
          </section>
        )}
      </div>
      <section className="product-config ink-config" aria-label={zh ? '节目单' : 'Playlist'}>
        <div className="product-config-heading">
          <h2>{zh ? '节目单' : 'Playlist'}</h2>
        </div>
        <div className="ink-playlist-row ink-work-row">
          <ProductIcon name="work" />
          <strong>{zh ? '工作画面' : 'Work screen'}</strong>
          <svg
            className="ink-work-lock"
            role="img"
            aria-label={zh ? '始终显示工作画面' : 'Work screen always included'}
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <rect x="6" y="11" width="12" height="9" rx="2" />
            <path d="M9 11V8a3 3 0 0 1 6 0v3" />
          </svg>
        </div>
        {workOptions}
        <div className="ink-playlist-row is-linked" onClick={(event) => openPage(event, 'ambient')}>
          <button
            type="button"
            className="ink-row-main"
            aria-label={zh ? '桌边内容' : 'Desk content'}
          >
            <ProductIcon name="ambient" />
            <span className="ink-playlist-text">
              <strong>{zh ? '桌边内容' : 'Desk content'}</strong>
              {ambient && (
                <span>
                  {zh
                    ? `今日 ${ambient.shownToday}/${ambient.config.dailyLimit}`
                    : `Today ${ambient.shownToday}/${ambient.config.dailyLimit}`}
                </span>
              )}
            </span>
          </button>
          <button
            type="button"
            className="ink-switch"
            role="switch"
            aria-label={zh ? '桌边内容加入节目单' : 'Include desk content'}
            aria-checked={plan.items.includes('ambient')}
            disabled={plan.mode === 'single'}
            onClick={(event) => {
              event.stopPropagation()
              toggleItem('ambient')
            }}
          />
          <span className="ink-row-chevron" aria-hidden="true">
            ›
          </span>
        </div>
        <div
          className="ink-playlist-row is-linked"
          onClick={(event) => openPage(event, 'assistant')}
        >
          <button
            type="button"
            className="ink-row-main"
            aria-label={zh ? '待办与提醒' : 'Tasks & reminders'}
          >
            <ProductIcon name="tasks" />
            <span className="ink-playlist-text">
              <strong>{zh ? '待办与提醒' : 'Tasks & reminders'}</strong>
              {todoCount !== undefined && (
                <span>{zh ? `${todoCount} 项待完成` : `${todoCount} pending tasks`}</span>
              )}
            </span>
          </button>
          <button
            type="button"
            className="ink-switch"
            role="switch"
            aria-label={zh ? '待办与提醒加入节目单' : 'Include tasks & reminders'}
            aria-checked={plan.items.includes('todos')}
            disabled={plan.mode === 'single'}
            onClick={(event) => {
              event.stopPropagation()
              toggleItem('todos')
            }}
          />
          <span className="ink-row-chevron" aria-hidden="true">
            ›
          </span>
        </div>
        <select
          className="ink-playback-select"
          aria-label={zh ? '显示方式' : 'Display mode'}
          value={inkPlanChoice(plan)}
          onChange={(event) => {
            setPlan((current) => selectInkPlan(current, event.target.value))
            setMessage('')
          }}
        >
          {[5, 10, 15, 30].map((minutes) => (
            <option key={minutes} value={String(minutes)}>
              {zh ? `轮播 · 每 ${minutes} 分钟` : `Cycle · every ${minutes} min`}
            </option>
          ))}
          <option value="fixed">{zh ? '只显示工作画面' : 'Work screen only'}</option>
        </select>
        {shownCount > 0 && (
          <footer className="product-config-actions" aria-live="polite">
            <strong>
              {connected
                ? zh
                  ? `${count} 项未应用`
                  : `${count} pending changes`
                : zh
                  ? `${shownCount} 项改动，连接后自动应用`
                  : `${shownCount} changes · applied on connection`}
            </strong>
            {connected && (
              <button
                type="button"
                className="product-button primary"
                disabled={saving || !displaySnap || !product.ready}
                onClick={() => void applyAll()}
              >
                {saving ? (zh ? '应用中…' : 'Applying…') : zh ? '应用' : 'Apply'}
              </button>
            )}
          </footer>
        )}
        {message && (
          <p className="ink-action-error" role="alert">
            {message}
            <button
              type="button"
              className="product-feature-link"
              disabled={saving}
              onClick={() => void applyAll()}
            >
              {zh ? '重试' : 'Retry'}
            </button>
          </p>
        )}
      </section>
    </div>
  )
}
