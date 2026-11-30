import type { PluginSetting } from '@codepulse/shared'
import { useState } from 'react'
import { Button } from '../ui'

const MAX_SETTINGS = 8

function defaultSetting(type: PluginSetting['type'], index: number): PluginSetting {
  const key = `opt_${index + 1}`
  switch (type) {
    case 'text':
      return { key, label: '自定义文本', type: 'text', default: '', maxLength: 40 }
    case 'number':
      return { key, label: '数值选项', type: 'number', default: 10, min: 1, max: 100 }
    case 'boolean':
      return { key, label: '开关选项', type: 'boolean', default: true }
    case 'select':
      return {
        key,
        label: '下拉选项',
        type: 'select',
        default: 'a',
        options: [
          { value: 'a', label: '选项 A' },
          { value: 'b', label: '选项 B' },
        ],
      }
  }
}

function changeType(item: PluginSetting, nextType: PluginSetting['type']): PluginSetting {
  if (item.type === nextType) return item
  const base = defaultSetting(nextType, 0)
  return { ...base, key: item.key, label: item.label }
}

export function SettingsBuilder({
  settings,
  onChange,
}: {
  settings: PluginSetting[]
  onChange: (next: PluginSetting[]) => void
}) {
  const [rawMode, setRawMode] = useState(false)
  const [rawText, setRawText] = useState(() => JSON.stringify(settings, null, 2))
  const [rawError, setRawError] = useState('')

  const switchMode = (toRaw: boolean) => {
    if (toRaw) {
      setRawText(JSON.stringify(settings, null, 2))
      setRawError('')
      setRawMode(true)
      return
    }
    try {
      const parsed = JSON.parse(rawText)
      if (!Array.isArray(parsed)) throw new Error('设置项必须是数组')
      onChange(parsed as PluginSetting[])
      setRawError('')
      setRawMode(false)
    } catch (e) {
      setRawError((e as Error).message)
    }
  }

  const update = (idx: number, nextItem: PluginSetting) =>
    onChange(settings.map((s, i) => (i === idx ? nextItem : s)))

  const remove = (idx: number) => onChange(settings.filter((_, i) => i !== idx))

  return (
    <div className="studio-section">
      <div className="studio-section-head">
        <div>
          <strong>用户可调设置项</strong>
          <span className="meta">{`（${settings.length} / ${MAX_SETTINGS}，用户安装后可在插件详情里修改）`}</span>
        </div>
        <div className="seg" role="tablist" aria-label="设置项编辑模式">
          <button
            type="button"
            role="tab"
            aria-selected={!rawMode}
            onClick={() => rawMode && switchMode(false)}
          >
            可视化
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rawMode}
            onClick={() => !rawMode && switchMode(true)}
          >
            JSON
          </button>
        </div>
      </div>

      {rawMode ? (
        <div className="field">
          <textarea
            value={rawText}
            onChange={(e) => {
              const v = e.target.value
              setRawText(v)
              try {
                const parsed = JSON.parse(v)
                if (!Array.isArray(parsed)) throw new Error('设置项必须是 JSON 数组')
                onChange(parsed as PluginSetting[])
                setRawError('')
              } catch (err) {
                setRawError((err as Error).message)
              }
            }}
          />
          {rawError && <span className="meta studio-err">{rawError}</span>}
        </div>
      ) : (
        <div className="settings-list">
          {settings.length === 0 && (
            <p className="meta">
              暂无用户设置项。适合纯内容包；如需让用户填城市、主题或数量，点下方添加。
            </p>
          )}
          {settings.map((item, idx) => (
            <div key={idx} className="setting-card">
              <div className="setting-row">
                <label className="mini-field">
                  <span>键名（key）</span>
                  <input
                    value={item.key}
                    onChange={(e) => update(idx, { ...item, key: e.target.value })}
                    placeholder="topic"
                  />
                </label>
                <label className="mini-field">
                  <span>显示名称</span>
                  <input
                    value={item.label}
                    maxLength={24}
                    onChange={(e) => update(idx, { ...item, label: e.target.value })}
                    placeholder="主题"
                  />
                </label>
                <label className="mini-field">
                  <span>类型</span>
                  <select
                    value={item.type}
                    onChange={(e) =>
                      update(idx, changeType(item, e.target.value as PluginSetting['type']))
                    }
                  >
                    <option value="text">文本</option>
                    <option value="number">数字</option>
                    <option value="boolean">开关</option>
                    <option value="select">单选下拉</option>
                  </select>
                </label>
                <Button compact onClick={() => remove(idx)}>
                  删除
                </Button>
              </div>

              {item.type === 'text' && (
                <div className="setting-row">
                  <label className="mini-field">
                    <span>默认值</span>
                    <input
                      value={item.default}
                      onChange={(e) => update(idx, { ...item, default: e.target.value })}
                    />
                  </label>
                  <label className="mini-field">
                    <span>最大字数（1–400）</span>
                    <input
                      type="number"
                      min={1}
                      max={400}
                      value={item.maxLength}
                      onChange={(e) =>
                        update(idx, { ...item, maxLength: Number(e.target.value) || 40 })
                      }
                    />
                  </label>
                </div>
              )}

              {item.type === 'number' && (
                <div className="setting-row">
                  <label className="mini-field">
                    <span>默认值</span>
                    <input
                      type="number"
                      value={item.default}
                      onChange={(e) =>
                        update(idx, { ...item, default: Number(e.target.value) || 0 })
                      }
                    />
                  </label>
                  <label className="mini-field">
                    <span>最小值</span>
                    <input
                      type="number"
                      value={item.min}
                      onChange={(e) => update(idx, { ...item, min: Number(e.target.value) || 0 })}
                    />
                  </label>
                  <label className="mini-field">
                    <span>最大值</span>
                    <input
                      type="number"
                      value={item.max}
                      onChange={(e) => update(idx, { ...item, max: Number(e.target.value) || 100 })}
                    />
                  </label>
                </div>
              )}

              {item.type === 'boolean' && (
                <label className="studio-check">
                  <input
                    type="checkbox"
                    checked={item.default}
                    onChange={(e) => update(idx, { ...item, default: e.target.checked })}
                  />
                  <span>默认开启</span>
                </label>
              )}

              {item.type === 'select' && (
                <div className="select-opts">
                  <div className="setting-row">
                    <label className="mini-field">
                      <span>默认值（须匹配下方选项值）</span>
                      <select
                        value={item.default}
                        onChange={(e) => update(idx, { ...item, default: e.target.value })}
                      >
                        {item.options.map((opt, oi) => (
                          <option key={oi} value={opt.value}>
                            {`${opt.label}（${opt.value}）`}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {item.options.map((opt, oi) => (
                    <div key={oi} className="setting-row">
                      <input
                        value={opt.value}
                        placeholder="值（如 cet4）"
                        onChange={(e) => {
                          const nextVal = e.target.value
                          const options = item.options.map((o, j) =>
                            j === oi ? { ...o, value: nextVal } : o,
                          )
                          const def = item.default === opt.value ? nextVal : item.default
                          update(idx, { ...item, default: def, options })
                        }}
                      />
                      <input
                        value={opt.label}
                        placeholder="展示名（如 四级）"
                        onChange={(e) => {
                          const options = item.options.map((o, j) =>
                            j === oi ? { ...o, label: e.target.value } : o,
                          )
                          update(idx, { ...item, options })
                        }}
                      />
                      <Button
                        compact
                        disabled={item.options.length <= 1}
                        onClick={() => {
                          const options = item.options.filter((_, j) => j !== oi)
                          const def = options.some((o) => o.value === item.default)
                            ? item.default
                            : (options[0]?.value ?? '')
                          update(idx, { ...item, default: def, options })
                        }}
                      >
                        移除
                      </Button>
                    </div>
                  ))}
                  {item.options.length < 20 && (
                    <Button
                      compact
                      onClick={() => {
                        const n = item.options.length + 1
                        update(idx, {
                          ...item,
                          options: [...item.options, { value: `v${n}`, label: `选项 ${n}` }],
                        })
                      }}
                    >
                      + 添加选项
                    </Button>
                  )}
                </div>
              )}
            </div>
          ))}

          {settings.length < MAX_SETTINGS && (
            <div className="actions">
              <Button
                compact
                onClick={() => onChange([...settings, defaultSetting('text', settings.length)])}
              >
                + 添加设置项
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
