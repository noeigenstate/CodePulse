import { useEffect, useState } from 'react'
import {
  DEFAULT_HUD_SETTINGS,
  type HudAppearanceSettings,
  type HudSurfaceStyle,
  type HudToolKey,
  type StatusSnapshot,
} from '@codepulse/shared'
import { HudPreview } from '@hud/components/HudPreview'
import type { ProductNavigation } from './ProductFrame.js'
import type { Locale } from '../lib/i18n.js'
import type { CliToolType } from '../lib/dashboardSettings.js'
import './product-control.css'

const HUD_TOOLS: { key: HudToolKey; label: string }[] = [
  { key: 'codex', label: 'Codex' },
  { key: 'claude_code', label: 'Claude Code' },
  { key: 'grok', label: 'Grok' },
  { key: 'kimi', label: 'Kimi' },
  { key: 'antigravity', label: 'Antigravity' },
]

const HUD_STYLE_OPTIONS: { value: HudSurfaceStyle; zh: string; en: string }[] = [
  { value: 'panel', zh: '面板', en: 'Panel' },
  { value: 'island', zh: '灵动岛', en: 'Island' },
  { value: 'pills', zh: '胶囊流', en: 'Pills' },
  { value: 'edge', zh: '边缘抽屉', en: 'Edge drawer' },
  { value: 'orb', zh: '悬浮球', en: 'Orb' },
]

const RETENTION_OPTIONS: {
  value: HudAppearanceSettings['resultRetentionMinutes']
  zh: string
  en: string
}[] = [
  { value: 10, zh: '10 分钟', en: '10m' },
  { value: 30, zh: '30 分钟', en: '30m' },
  { value: 60, zh: '1 小时', en: '1h' },
  { value: 120, zh: '2 小时', en: '2h' },
  { value: 240, zh: '4 小时', en: '4h' },
]

export interface HudWorkspaceProps {
  active: boolean
  locale: Locale
  product: ProductNavigation
  cliVisibility?: Record<CliToolType, boolean>
}

export function HudWorkspace({
  active,
  locale,
  product,
  cliVisibility,
}: HudWorkspaceProps): JSX.Element {
  const [snapshot, setSnapshot] = useState<StatusSnapshot | null>()
  const [error, setError] = useState('')
  const settings = product.shell.hudSettings ?? DEFAULT_HUD_SETTINGS
  useEffect(() => {
    if (!active || !product.shell.hudAvailable) return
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
        const s = await window.codepulse.getHudPreview()
        if (alive) {
          setSnapshot(s)
          setError('')
        }
      } catch {
        if (alive)
          setError(locale === 'zh' ? '悬浮窗预览暂不可用。' : 'Overlay preview unavailable.')
      } finally {
        busy = false
        if (alive && pending) {
          pending = false
          schedule()
        }
      }
    }
    const schedule = () => {
      if (!timer)
        timer = setTimeout(() => {
          timer = undefined
          void read()
        }, 180)
    }
    const stop = window.codepulse.onStatus(schedule)
    void read()
    return () => {
      alive = false
      stop()
      clearTimeout(timer)
    }
  }, [active, product.shell.hudAvailable, locale])

  const zh = locale === 'zh'
  const update = (patch: Partial<HudAppearanceSettings>) => {
    void product.setHudSettings(patch)
  }

  return (
    <div className="hud-control-workspace">
      <header className="hud-workspace-header">
        <button
          type="button"
          className={`product-button hud-toggle-btn${product.shell.hudVisible ? '' : ' primary'}`}
          disabled={!product.shell.hudAvailable}
          onClick={() => void product.setHudVisible(!product.shell.hudVisible)}
        >
          {product.shell.hudVisible
            ? zh
              ? '收起悬浮窗'
              : 'Hide overlay'
            : zh
              ? '开启悬浮窗'
              : 'Open overlay'}
        </button>
      </header>
      <div className="product-config-grid">
        <section className="product-preview-stage hud-preview-stage">
          {snapshot ? (
            <HudPreview snapshot={snapshot} locale={locale} settings={settings} />
          ) : (
            <p className="product-empty">
              {error ||
                (product.shell.hudAvailable
                  ? zh
                    ? '正在读取悬浮窗…'
                    : 'Loading overlay…'
                  : zh
                    ? '当前安装未提供悬浮窗。'
                    : 'Overlay is not installed.')}
            </p>
          )}
        </section>
        <aside className="product-config hud-inline-config">
          <h3>{zh ? '悬浮窗样式' : 'Overlay style'}</h3>
          <div className="product-segments is-grid">
            {HUD_STYLE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={settings.hudStyle === option.value}
                onClick={() => update({ hudStyle: option.value })}
              >
                {zh ? option.zh : option.en}
              </button>
            ))}
          </div>

          {settings.hudStyle === 'panel' && (
            <>
              <h3>{zh ? '项目布局' : 'Project Layout'}</h3>
              <div className="product-segments">
                <button
                  type="button"
                  aria-pressed={settings.projectLayout === 'list'}
                  onClick={() => update({ projectLayout: 'list' })}
                >
                  {zh ? '单列排序' : 'List'}
                </button>
                <button
                  type="button"
                  aria-pressed={settings.projectLayout === 'grid'}
                  onClick={() => update({ projectLayout: 'grid' })}
                >
                  {zh ? '紧凑矩阵' : 'Compact Grid'}
                </button>
              </div>
            </>
          )}

          <h3>{zh ? '外观主题' : 'Theme'}</h3>
          <div className="product-segments">
            <button
              type="button"
              aria-pressed={settings.theme === 'light'}
              onClick={() => update({ theme: 'light' })}
            >
              {zh ? '浅色' : 'Light'}
            </button>
            <button
              type="button"
              aria-pressed={settings.theme === 'dark'}
              onClick={() => update({ theme: 'dark' })}
            >
              {zh ? '深色' : 'Dark'}
            </button>
            <button
              type="button"
              aria-pressed={settings.theme === 'auto'}
              onClick={() => update({ theme: 'auto' })}
            >
              {zh ? '自动' : 'Auto'}
            </button>
          </div>

          <div className="hud-setting-row">
            <div className="hud-setting-label">
              <span>{zh ? '面板背景不透明度' : 'Background Opacity'}</span>
              <strong>{settings.hudOpacity}%</strong>
            </div>
            <input
              type="range"
              min={20}
              max={100}
              step={1}
              value={settings.hudOpacity}
              onChange={(e) => update({ hudOpacity: Number(e.target.value) })}
              className="hud-opacity-slider"
            />
          </div>

          <h3>{zh ? '提示动效' : 'Attention Effect'}</h3>
          <div className="product-segments">
            <button
              type="button"
              aria-pressed={settings.attentionEffect === 'steady'}
              onClick={() => update({ attentionEffect: 'steady' })}
            >
              {zh ? '常亮' : 'Steady'}
            </button>
            <button
              type="button"
              aria-pressed={settings.attentionEffect === 'breathe'}
              onClick={() => update({ attentionEffect: 'breathe' })}
            >
              {zh ? '呼吸' : 'Breathe'}
            </button>
            <button
              type="button"
              aria-pressed={settings.attentionEffect === 'pulse'}
              onClick={() => update({ attentionEffect: 'pulse' })}
            >
              {zh ? '脉冲' : 'Pulse'}
            </button>
          </div>

          <label className="hud-inline-check">
            <input
              type="checkbox"
              checked={settings.autoReveal}
              onChange={(e) => update({ autoReveal: e.target.checked })}
            />
            <span>{zh ? '有提醒时自动显示悬浮窗' : 'Show the overlay when an alert arrives'}</span>
          </label>

          <label className="product-cycle-row">
            <span>{zh ? '卡片停留时长' : 'Card Retention'}</span>
            <select
              value={settings.resultRetentionMinutes}
              onChange={(e) =>
                update({
                  resultRetentionMinutes: Number(
                    e.target.value,
                  ) as HudAppearanceSettings['resultRetentionMinutes'],
                })
              }
            >
              {RETENTION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {zh ? opt.zh : opt.en}
                </option>
              ))}
            </select>
          </label>

          <label className="hud-inline-check">
            <input
              type="checkbox"
              checked={settings.showUsageStrip}
              onChange={(e) => update({ showUsageStrip: e.target.checked })}
            />
            <span>{zh ? '显示底部用量行' : 'Show bottom usage strip'}</span>
          </label>

          <h3>{zh ? '显示的 CLI 工具' : 'Visible CLI Tools'}</h3>
          <div className="hud-tools-grid">
            {HUD_TOOLS.filter((tool) => cliVisibility?.[tool.key] !== false).map((tool) => (
              <label key={tool.key} className="hud-inline-check">
                <input
                  type="checkbox"
                  checked={settings.visibleTools[tool.key] !== false}
                  onChange={(e) =>
                    update({
                      visibleTools: {
                        ...settings.visibleTools,
                        [tool.key]: e.target.checked,
                      },
                    })
                  }
                />
                <span>{tool.label}</span>
              </label>
            ))}
          </div>

          {error && (
            <p role="status" className="product-caption">
              {error}
            </p>
          )}
        </aside>
      </div>
    </div>
  )
}
