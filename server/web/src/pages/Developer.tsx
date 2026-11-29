import type { PluginCard, PluginKind, PluginSetting } from '@codepulse/shared'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { api, type Developer as DeveloperInfo, type DevPlugin, type DevVersion } from '../api'
import { EpdPreview } from '../EpdPreview'
import { useAction, useAsync } from '../hooks'
import { devSession } from '../session'
import { CardStudio } from '../studio/CardStudio'
import { SettingsBuilder } from '../studio/SettingsBuilder'
import {
  createCardDraft,
  protocolCardFromDraft,
  type VisualCardDraft,
} from '../studio/card-templates'
import { Button, ErrorLine, Icon, State, type StateTone } from '../ui'
import { LogoRow } from './LogoUpload'

const versionState = (v: DevVersion, liveVersion: string | null): [string, StateTone] => {
  switch (v.state) {
    case 'approved':
      return v.version === liveVersion ? ['已上架', 'ok'] : ['旧版本', '']
    case 'pending':
      return ['待审核', 'wait']
    case 'rejected':
      return ['未通过', 'bad']
    default:
      return ['草稿', '']
  }
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  )
}

function AuthPanel() {
  const [registering, setRegistering] = useState(false)
  const { busy, error, run } = useAction()
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const field = (name: string) => String(form.get(name) ?? '')
    run(async () => {
      const { token } = registering
        ? await api.devRegister({
            email: field('email'),
            name: field('name'),
            password: field('password'),
            invite: field('invite'),
          })
        : await api.devLogin({ email: field('email'), password: field('password') })
      devSession.set(token)
    })
  }
  return (
    <form className="panel auth" onSubmit={submit}>
      <div className="panel-head">
        <h2>{registering ? '注册开发者账号' : '登录开发者账号'}</h2>
        <button type="button" className="link" onClick={() => setRegistering(!registering)}>
          {registering ? '已有账号，去登录' : '没有账号，去注册'}
        </button>
      </div>
      <p className="hint">
        {registering
          ? '开发者账号采用邀请制：向平台管理员索取邀请码，一个邀请码只能注册一个账号。'
          : '开发者可以提交插件，通过审核后上架。'}{' '}
        <a href="#/guide">开发指南</a>
      </p>
      {registering && (
        <Field label="邀请码">
          {(id) => (
            <input
              id={id}
              name="invite"
              autoComplete="off"
              spellCheck={false}
              required
              maxLength={64}
              placeholder="CP-XXXX-XXXX-XXXX"
            />
          )}
        </Field>
      )}
      <Field label="邮箱">
        {(id) => <input id={id} name="email" type="email" autoComplete="email" required />}
      </Field>
      {registering && (
        <Field label="名称">
          {(id) => <input id={id} name="name" autoComplete="nickname" required maxLength={32} />}
        </Field>
      )}
      <Field label="密码">
        {(id) => (
          <input
            id={id}
            name="password"
            type="password"
            autoComplete={registering ? 'new-password' : 'current-password'}
            required
            minLength={registering ? 8 : undefined}
            placeholder={registering ? '至少 8 位' : undefined}
          />
        )}
      </Field>
      <ErrorLine reason={error} />
      <div className="form-foot">
        <Button primary busy={busy} type="submit">
          {registering ? '注册' : '登录'}
        </Button>
      </div>
    </form>
  )
}

function SecretNotice({ secret, onDone }: { secret: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  const copy = () =>
    navigator.clipboard.writeText(secret).then(
      () => setCopied(true),
      () => setCopied(false),
    )
  return (
    <div className="notice secret" role="status">
      <State tone="wait">只显示这一次</State>
      <div className="meta">Webhook 签名密钥，请立即保存；之后无法再查看。</div>
      <code>{secret}</code>
      <div className="actions">
        <Button compact onClick={copy}>
          {copied ? '已复制' : '复制'}
        </Button>
        <Button compact onClick={onDone}>
          我已保存
        </Button>
      </div>
    </div>
  )
}

function CreateForm({ onCreated }: { onCreated: (secret: string) => void }) {
  const { busy, error, run } = useAction()
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    const data = new FormData(form)
    const field = (name: string) => String(data.get(name) ?? '')
    run(async () => {
      const { webhookSecret } = await api.createPlugin({
        id: field('id'),
        name: field('name'),
        summary: field('summary'),
      })
      form.reset()
      onCreated(webhookSecret)
    })
  }
  return (
    <form onSubmit={submit} className="inline-form">
      <div className="studio-three">
        <Field label="插件 ID">
          {(id) => (
            <input
              id={id}
              name="id"
              required
              placeholder="dev.wordaday"
              pattern="[a-z0-9]+([.\-][a-z0-9]+)*"
              minLength={3}
              maxLength={40}
            />
          )}
        </Field>
        <Field label="名称">{(id) => <input id={id} name="name" required maxLength={24} />}</Field>
        <Field label="简介">
          {(id) => (
            <input id={id} name="summary" required maxLength={60} placeholder="一行，最多 60 字" />
          )}
        </Field>
      </div>
      <ErrorLine reason={error} />
      <div className="form-foot">
        <Button primary busy={busy} type="submit">
          创建插件
        </Button>
      </div>
    </form>
  )
}

const PluginName = ({ plugin }: { plugin: DevPlugin }) => (
  <div className="who c-who">
    <Icon name={plugin.name} logoUrl={plugin.logoUrl} />
    <span>{plugin.name}</span>
  </div>
)

function MyPlugins({
  developer,
  plugins,
  reload,
}: {
  developer: DeveloperInfo
  plugins: DevPlugin[]
  reload: () => void
}) {
  const [creating, setCreating] = useState(plugins.length === 0)
  const [secret, setSecret] = useState('')
  const logout = useAction()
  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2>我的插件</h2>
          <p className="meta">{`已登录 ${developer.email}`}</p>
        </div>
        <div className="actions">
          <button
            type="button"
            className="link"
            disabled={logout.busy}
            onClick={() => logout.run(() => api.devLogout().finally(devSession.clear))}
          >
            {logout.busy ? '…' : '退出'}
          </button>
          <Button compact onClick={() => setCreating(!creating)}>
            {creating ? '收起新建' : '新建插件'}
          </Button>
        </div>
      </div>
      {secret && <SecretNotice secret={secret} onDone={() => setSecret('')} />}
      {creating && (
        <CreateForm
          onCreated={(s) => {
            setSecret(s)
            setCreating(false)
            reload()
          }}
        />
      )}
      {plugins.length > 0 && (
        <details className="field">
          <summary>{`插件图标与历史版本（${plugins.length} 个插件）`}</summary>
          <div className="dev-manage-grid">
            <section aria-label="插件图标">
              <h3 className="panel-sub">插件图标</h3>
              <p className="hint">
                PNG、JPEG 或 WebP，正方形，64–1024 像素，不超过 200 KB。上传后立即生效。
              </p>
              {plugins.map((p) => (
                <LogoRow key={p.id} plugin={p} onChanged={reload} />
              ))}
            </section>
            <section aria-label="已提交版本">
              <h3 className="panel-sub">版本记录</h3>
              <div className="list dev" role="table" aria-label="我的插件">
                <div className="list-head meta" role="row">
                  <span className="c-who">插件</span>
                  <span className="c-time">版本</span>
                  <span className="c-state">审核</span>
                </div>
                {plugins.flatMap((p) =>
                  p.versions.length === 0
                    ? [
                        <div key={p.id} className="list-row" role="row">
                          <PluginName plugin={p} />
                          <span className="meta c-time">—</span>
                          <div className="c-state meta">尚未提交版本</div>
                        </div>,
                      ]
                    : p.versions.map((v) => {
                        const [label, tone] = versionState(v, p.liveVersion)
                        return (
                          <div key={v.id} className="list-row" role="row">
                            <PluginName plugin={p} />
                            <span className="meta c-time">{v.version}</span>
                            <div className="c-state">
                              <State tone={tone}>{label}</State>
                              {v.note && <div className="meta">{v.note}</div>}
                            </div>
                          </div>
                        )
                      }),
                )}
              </div>
            </section>
          </div>
        </details>
      )}
    </div>
  )
}

function parseJson(label: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`${label}不是有效的 JSON：${(e as Error).message}`)
  }
}

function SubmitStudio({
  plugins,
  onSubmitted,
}: {
  plugins: DevPlugin[]
  onSubmitted: () => void
}) {
  const [pluginId, setPluginId] = useState('')
  const [kind, setKind] = useState<Exclude<PluginKind, 'builtin'>>('pack')
  const [version, setVersion] = useState('1.0.0')
  const [refreshMinutes, setRefreshMinutes] = useState(60)
  const [description, setDescription] = useState('')
  const [drafts, setDrafts] = useState<VisualCardDraft[]>(() => [createCardDraft('text', 0)])
  const [cardMode, setCardMode] = useState<'visual' | 'json'>('visual')
  const [rawCardsJson, setRawCardsJson] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [settings, setSettings] = useState<PluginSetting[]>([])
  const test = useAction()
  const submit = useAction()
  const [result, setResult] = useState<{ cards: PluginCard[]; error: string } | null>(null)

  const plugin = plugins.find((p) => p.id === pluginId) ?? plugins[0]
  const draft = () => {
    if (!plugin) throw new Error('请先在上方新建一个插件')
    const cardsPayload =
      cardMode === 'json'
        ? (parseJson('卡片 JSON', rawCardsJson) as unknown[])
        : drafts.map(protocolCardFromDraft)
    return {
      manifest: {
        id: plugin.id,
        version: version.trim(),
        name: plugin.name,
        summary: plugin.summary,
        description,
        kind,
        refreshMinutes,
        settings,
      },
      ...(kind === 'pack' ? { cards: cardsPayload } : { endpoint: endpoint.trim() }),
    }
  }

  const sampleWebhookBody = JSON.stringify(
    {
      v: 1,
      pluginId: plugin?.id ?? 'dev.example',
      version: version.trim() || '1.0.0',
      settings: Object.fromEntries(settings.map((s) => [s.key, s.default])),
      locale: 'zh-CN',
      now: 1795935600000,
    },
    null,
    2,
  )

  return (
    <div className="panel studio-panel">
      <div className="panel-head">
        <div>
          <h2>可视化版本工坊</h2>
          <p className="meta">
            支持文字、清单、概念、提问、头条、三色海报画板与图片转三色位图，随时可切换 JSON 源码。
          </p>
        </div>
      </div>

      <div className="studio-meta-grid">
        <Field label="目标插件">
          {(id) => (
            <select id={id} value={plugin?.id ?? ''} onChange={(e) => setPluginId(e.target.value)}>
              {plugins.length === 0 && <option value="">请先在上方新建插件</option>}
              {plugins.map((p) => (
                <option key={p.id} value={p.id}>
                  {`${p.name}（${p.id}）`}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="版本号">
          {(id) => (
            <input
              id={id}
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              placeholder="1.0.0"
            />
          )}
        </Field>
        <Field label="插件类型">
          {(id) => (
            <select id={id} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="pack">内容包：可视化卡片工坊</option>
              <option value="webhook">Webhook：实时 HTTPS 接口</option>
            </select>
          )}
        </Field>
        <Field label="刷新间隔（15–1440 分钟）">
          {(id) => (
            <input
              id={id}
              type="number"
              min={15}
              max={1440}
              value={refreshMinutes}
              onChange={(e) => setRefreshMinutes(e.target.valueAsNumber)}
            />
          )}
        </Field>
      </div>

      <Field label="插件详细说明（最多 600 字，展示在商店详情页）">
        {(id) => (
          <textarea
            id={id}
            className="studio-desc"
            maxLength={600}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="介绍插件的内容来源、更新节奏和适合的场景…"
          />
        )}
      </Field>

      {kind === 'pack' ? (
        <CardStudio
          drafts={drafts}
          onDraftsChange={setDrafts}
          mode={cardMode}
          onModeChange={setCardMode}
          rawJson={rawCardsJson}
          onRawJsonChange={setRawCardsJson}
        />
      ) : (
        <div className="studio-section">
          <Field label="Webhook 接口地址（HTTPS）">
            {(id) => (
              <input
                id={id}
                type="url"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="https://example.com/codepulse/cards"
              />
            )}
          </Field>
          <details className="field">
            <summary>查看平台请求体示例（含当前默认设置项）</summary>
            <pre className="guide-code">
              <code>{sampleWebhookBody}</code>
            </pre>
          </details>
        </div>
      )}

      <details className="field" open={kind === 'webhook' || settings.length > 0}>
        <summary>{`用户可调设置项（${settings.length} 项）`}</summary>
        <SettingsBuilder settings={settings} onChange={setSettings} />
      </details>

      <ErrorLine reason={test.error || submit.error} />
      {result && (
        <div className="notice studio-result" role="status">
          {result.error ? (
            <>
              <State tone="bad">服务端试生成失败</State>
              <div className="meta">{result.error}</div>
            </>
          ) : (
            <>
              <State tone="ok">{`服务端校验通过，共返回 ${result.cards.length} 张有效卡片`}</State>
              <EpdPreview
                cards={result.cards}
                error=""
                label={plugin?.name ?? '测试结果'}
                caption="以上为服务端实际校验并返回的卡片结果。"
              />
            </>
          )}
        </div>
      )}

      <div className="form-foot">
        <Button
          busy={test.busy}
          onClick={() =>
            test.run(async () => {
              setResult(null)
              const body = draft()
              const { cards, error } = await api.testPlugin(body.manifest.id, body)
              setResult({ cards, error })
            })
          }
        >
          服务端测试生成
        </Button>
        <Button
          primary
          busy={submit.busy}
          onClick={() =>
            submit.run(async () => {
              const body = draft()
              await api.submitVersion(body.manifest.id, body)
              setResult(null)
              onSubmitted()
            })
          }
        >
          提交审核
        </Button>
      </div>
    </div>
  )
}

export function Developer({
  developer,
  notify,
}: {
  /** `undefined` while a stored session is still being checked. */
  developer: DeveloperInfo | null | undefined
  notify: (message: string) => void
}) {
  const mine = useAsync(() => (developer ? api.devPlugins() : Promise.resolve([])), [developer])
  if (developer === undefined) return null
  if (!developer) return <AuthPanel />
  const plugins = mine.data ?? []
  return (
    <div className="stack">
      <ErrorLine title="加载失败" reason={mine.error} />
      <MyPlugins developer={developer} plugins={plugins} reload={mine.reload} />
      <SubmitStudio
        plugins={plugins}
        onSubmitted={() => {
          notify('已提交，等待审核')
          mine.reload()
        }}
      />
    </div>
  )
}
