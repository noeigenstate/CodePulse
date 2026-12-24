import type { PluginCard, PluginKind, PluginSetting } from '@codepulse/shared'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { dateTime } from '../format'
import { api, type Developer as DeveloperInfo, type DevPlugin, type DevVersion } from '../api'
import { EpdPreview } from '../EpdPreview'
import { useAction, useAsync } from '../hooks'
import { devSession } from '../session'
import { CardStudio } from '../studio/CardStudio'
import { SettingsBuilder } from '../studio/SettingsBuilder'
import {
  createCardDraft,
  previewCardFromDraft,
  protocolCardFromDraft,
  type VisualCardDraft,
} from '../studio/card-templates'
import { EMBEDDED } from '../store'
import { Button, ErrorLine, Icon, State, type StateTone } from '../ui'
import { GuideLink } from './Guide'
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
        <GuideLink inline />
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
      <div className="meta">
        接口签名密钥，只有选择「由我的服务器生成」的插件才用得到。请立即保存，之后无法再查看。
      </div>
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

function CreateForm({
  onCreated,
  onCancel,
}: {
  onCreated: (id: string, secret: string) => void
  onCancel: () => void
}) {
  const { busy, error, run } = useAction()
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const field = (name: string) => String(data.get(name) ?? '')
    run(async () => {
      const { plugin, webhookSecret } = await api.createPlugin({
        id: field('id'),
        name: field('name'),
        summary: field('summary'),
      })
      onCreated(plugin.id, webhookSecret)
    })
  }
  return (
    <form onSubmit={submit} className="panel dev-create">
      <div>
        <h2>新建插件</h2>
        <p className="hint">先起个名字，内容下一步再做。</p>
      </div>
      <Field label="名称（最多 24 字）">
        {(id) => <input id={id} name="name" required maxLength={24} placeholder="例如：我的画廊" />}
      </Field>
      <Field label="插件 ID（创建后不能改）">
        {(id) => (
          <input
            id={id}
            name="id"
            required
            placeholder="dev.gallery"
            pattern="[a-z0-9]+([.\-][a-z0-9]+)*"
            title="3–40 位小写字母和数字，可以用 . 或 - 分隔"
            minLength={3}
            maxLength={40}
          />
        )}
      </Field>
      <Field label="一句话简介（最多 60 字）">
        {(id) => <input id={id} name="summary" required maxLength={60} />}
      </Field>
      <ErrorLine reason={error} />
      <div className="form-foot">
        <Button onClick={onCancel}>取消</Button>
        <Button primary busy={busy} type="submit">
          创建并开始制作
        </Button>
      </div>
    </form>
  )
}

/** What a plugin's card and header say about where its newest version stands. */
function pluginState(plugin: DevPlugin): [string, StateTone] {
  const latest = plugin.versions[0]
  if (!latest) return ['尚未提交版本', '']
  const [label, tone] = versionState(latest, plugin.liveVersion)
  return [`v${latest.version} ${label}`, tone]
}

function PluginHome({
  developer,
  plugins,
  reviews,
  onOpen,
  onCreate,
}: {
  developer: DeveloperInfo
  plugins: DevPlugin[]
  reviews: number | undefined
  onOpen: (id: string) => void
  onCreate: () => void
}) {
  const logout = useAction()
  return (
    <>
      <div className="dev-top">
        <div>
          <h2 className="dev-title">开发者中心</h2>
          <p className="meta">{`已登录 ${developer.email}`}</p>
        </div>
        <div className="actions">
          {reviews !== undefined && (
            <a className="link" href="#/review">
              {`审核 ${reviews}`}
            </a>
          )}
          <GuideLink />
          <button
            type="button"
            className="link"
            disabled={logout.busy}
            onClick={() => logout.run(() => api.devLogout().finally(devSession.clear))}
          >
            {logout.busy ? '…' : '退出'}
          </button>
          <Button primary onClick={onCreate}>
            新建插件
          </Button>
        </div>
      </div>
      <div className="dev-plugins">
        {plugins.map((plugin) => {
          const [label, tone] = pluginState(plugin)
          const latest = plugin.versions[0]
          return (
            <button
              key={plugin.id}
              type="button"
              className="dev-plugin"
              onClick={() => onOpen(plugin.id)}
            >
              <span className="dev-plugin-head">
                <Icon name={plugin.name} logoUrl={plugin.logoUrl} />
                <span>
                  <strong>{plugin.name}</strong>
                  <code>{plugin.id}</code>
                </span>
              </span>
              <span className="hint">{plugin.summary}</span>
              <span className="dev-plugin-foot">
                <State tone={tone}>{label}</State>
                <span className="meta">
                  {latest?.state === 'rejected' && latest.note
                    ? `原因：${latest.note}`
                    : plugin.liveVersion
                      ? `线上 v${plugin.liveVersion}`
                      : '尚未上架'}
                </span>
              </span>
            </button>
          )
        })}
        <button type="button" className="dev-plugin-new" onClick={onCreate}>
          <span aria-hidden="true">+</span>
          新建插件
        </button>
      </div>
    </>
  )
}

function parseJson(label: string, text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (e) {
    throw new Error(`${label}不是有效的 JSON：${(e as Error).message}`)
  }
}

/** Everything a developer has filled in for a plugin's next version. */
interface VersionWork {
  kind: Exclude<PluginKind, 'builtin'>
  version: string
  refreshMinutes: number
  description: string
  cards: VisualCardDraft[]
  cardMode: 'visual' | 'json'
  rawCardsJson: string
  endpoint: string
  settings: PluginSetting[]
}

/** A fresh version starts one patch above the newest submitted one, with the same kind. */
function newWork(plugin: DevPlugin): VersionWork {
  const latest = plugin.versions[0]
  const [major = 1, minor = 0, patch = -1] = (latest?.version ?? '').split('.').map(Number)
  return {
    kind: latest?.kind === 'webhook' ? 'webhook' : 'pack',
    version: latest ? `${major}.${minor}.${patch + 1}` : '1.0.0',
    refreshMinutes: 60,
    description: '',
    cards: [createCardDraft('canvas', 0)],
    cardMode: 'visual',
    rawCardsJson: '',
    endpoint: '',
    settings: [],
  }
}

const STEPS = [
  ['cards', '卡片内容'],
  ['version', '版本信息'],
  ['settings', '用户设置项'],
  ['records', '图标与记录'],
] as const
type Step = (typeof STEPS)[number][0]

function Workspace({
  plugin,
  work,
  onWork,
  secret,
  onSecretSaved,
  onBack,
  reload,
  onSubmitted,
  notify,
}: {
  plugin: DevPlugin
  work: VersionWork
  onWork: (next: VersionWork) => void
  secret: string
  onSecretSaved: () => void
  onBack: () => void
  reload: () => void
  onSubmitted?: () => void
  notify: (message: string) => void
}) {
  const [step, setStep] = useState<Step>('cards')
  const test = useAction()
  const submit = useAction()
  const [result, setResult] = useState<{
    cards: PluginCard[]
    error: string
    packCardCount?: number
  } | null>(null)
  const resultRef = useRef<HTMLDivElement>(null)
  const [modeSlot, setModeSlot] = useState<HTMLSpanElement | null>(null)

  useEffect(() => {
    if (!result && !test.error && !submit.error) return
    resultRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [result, test.error, submit.error])
  // Builds on the latest change, not on this render's `work`, so two changes made in one event
  // (before React re-renders) both survive.
  const latest = useRef(work)
  latest.current = work
  const set = (change: Partial<VersionWork>) => {
    latest.current = { ...latest.current, ...change }
    onWork(latest.current)
  }
  const [stateLabel, stateTone] = pluginState(plugin)

  const draft = () => ({
    manifest: {
      id: plugin.id,
      version: work.version.trim(),
      name: plugin.name,
      summary: plugin.summary,
      description: work.description,
      kind: work.kind,
      refreshMinutes: work.refreshMinutes,
      settings: work.settings,
    },
    ...(work.kind === 'webhook'
      ? { endpoint: work.endpoint.trim() }
      : {
          cards:
            work.cardMode === 'json'
              ? (parseJson('卡片 JSON', work.rawCardsJson) as unknown[])
              : work.cards.map(protocolCardFromDraft),
        }),
  })

  const sampleWebhookBody = JSON.stringify(
    {
      v: 1,
      pluginId: plugin.id,
      version: work.version.trim() || '1.0.0',
      settings: Object.fromEntries(work.settings.map((s) => [s.key, s.default])),
      locale: 'zh-CN',
      now: 1795935600000,
    },
    null,
    2,
  )

  const unfinished =
    work.kind === 'pack' && work.cardMode === 'visual'
      ? work.cards.filter((card) => !previewCardFromDraft(card).valid).length
      : 0
  const summary = [
    work.kind === 'webhook'
      ? '由我的服务器生成'
      : work.cardMode === 'json'
        ? '卡片 JSON'
        : `${work.cards.length} 张卡片`,
    `版本 ${work.version.trim() || '未填'}`,
    ...(work.kind === 'pack' && work.cardMode === 'visual'
      ? [unfinished ? `${unfinished} 张待完善` : '全部符合协议']
      : []),
  ].join(' · ')

  return (
    <>
      {/* One compact row, so the card preview is reached within the first screen. */}
      <div className="dev-work-head">
        <button type="button" className="link dev-back" onClick={onBack}>
          ← 我的插件
        </button>
        {/* Icon and name wrap as one, so a narrow window never parts them. */}
        <div className="dev-work-id">
          <Icon name={plugin.name} logoUrl={plugin.logoUrl} />
          <div className="dev-work-name">
            <h2 className="dev-title">{plugin.name}</h2>
            <div className="dev-work-meta">
              <code>{plugin.id}</code>
              <State tone={stateTone}>{stateLabel}</State>
            </div>
          </div>
        </div>
      </div>
      {secret && <SecretNotice secret={secret} onDone={onSecretSaved} />}
      <div className="dev-steps" role="tablist" aria-label="制作步骤">
        {STEPS.map(([id, label], index) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={step === id}
            onClick={() => setStep(id)}
          >
            {index < 3 && <b>{index + 1}</b>}
            {label}
          </button>
        ))}
      </div>

      {/* Every step stays mounted, so the card editor keeps its selection and undo history. */}
      <div className="panel dev-step" hidden={step !== 'cards'}>
        <div className="panel-head">
          <div>
            <h2>卡片内容</h2>
            <p className="hint">
              {work.kind === 'pack'
                ? '直接在这里做卡片，设备每天轮换显示一张。'
                : '平台按刷新间隔调用你的服务器，由它返回卡片。'}
            </p>
          </div>
          <div className="dev-head-tools">
            {/* The card editor puts its 可视化/JSON switch here, one row instead of two. */}
            <span ref={setModeSlot} className="dev-mode-slot" />
            <select
              className="dev-kind"
              aria-label="内容来源"
              value={work.kind}
              onChange={(e) => set({ kind: e.target.value as VersionWork['kind'] })}
            >
              <option value="pack">直接做卡片（内容包）</option>
              <option value="webhook">由我的服务器生成（接口）</option>
            </select>
          </div>
        </div>
        {work.kind === 'pack' ? (
          <CardStudio
            drafts={work.cards}
            onDraftsChange={(cards) => set({ cards })}
            mode={work.cardMode}
            onModeSwitch={set}
            rawJson={work.rawCardsJson}
            onRawJsonChange={(rawCardsJson) => set({ rawCardsJson })}
            modeSlot={modeSlot}
          />
        ) : (
          <>
            <Field label="接口地址（HTTPS）">
              {(id) => (
                <input
                  id={id}
                  type="url"
                  value={work.endpoint}
                  onChange={(e) => set({ endpoint: e.target.value })}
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
          </>
        )}
      </div>

      <div className="panel dev-step" hidden={step !== 'version'}>
        <div>
          <h2>版本信息</h2>
          <p className="hint">每次提交都是一个新版本，版本号要比上一次提交的高。</p>
        </div>
        <div className="studio-three">
          <Field label="版本号">
            {(id) => (
              <input
                id={id}
                value={work.version}
                onChange={(e) => set({ version: e.target.value })}
                placeholder="1.0.0"
              />
            )}
          </Field>
          <Field label="刷新间隔（15–1440 分钟）">
            {(id) => (
              <input
                id={id}
                type="number"
                min={15}
                max={1440}
                value={work.refreshMinutes}
                onChange={(e) => set({ refreshMinutes: e.target.valueAsNumber })}
              />
            )}
          </Field>
          <Field label="上一次提交">
            {(id) => <input id={id} value={stateLabel} disabled readOnly />}
          </Field>
        </div>
        <Field label="详细说明（最多 600 字，显示在商店详情页）">
          {(id) => (
            <textarea
              id={id}
              className="studio-desc"
              maxLength={600}
              value={work.description}
              onChange={(e) => set({ description: e.target.value })}
              placeholder="介绍内容来源、更新节奏和适合的场景…"
            />
          )}
        </Field>
      </div>

      <div className="panel dev-step" hidden={step !== 'settings'}>
        <div>
          <h2>用户设置项</h2>
          <p className="hint">
            用户安装后可以改的选项，例如城市或主题。直接做卡片的插件通常不需要。
          </p>
        </div>
        <SettingsBuilder settings={work.settings} onChange={(settings) => set({ settings })} />
      </div>

      <div className="panel dev-step" hidden={step !== 'records'}>
        <div>
          <h2>图标</h2>
          <p className="hint">
            PNG、JPEG 或 WebP，正方形，64–1024 像素，不超过 200 KB。上传后立即生效。
          </p>
        </div>
        <LogoRow plugin={plugin} onChanged={reload} />
        <h2>版本记录</h2>
        {plugin.versions.length === 0 ? (
          <p className="hint">还没有提交过版本。</p>
        ) : (
          <div className="dev-versions">
            {plugin.versions.map((v) => {
              const [label, tone] = versionState(v, plugin.liveVersion)
              return (
                <div key={v.id} className="dev-version">
                  <span className="num">{`v${v.version}`}</span>
                  <span>
                    <State tone={tone}>{label}</State>
                    {v.note && <span className="meta">{v.note}</span>}
                  </span>
                  <span className="meta">{dateTime(v.submittedAt)}</span>
                </div>
              )
            })}
          </div>
        )}
        <h2>接口签名密钥</h2>
        <p className="hint">
          只有「由我的服务器生成」的插件需要，用来确认请求来自平台。密钥只在创建插件时显示一次，丢失请联系平台管理员。
        </p>
      </div>

      <div ref={resultRef} className="studio-feedback">
        <ErrorLine reason={test.error || submit.error} />
        {result && (
          <div className="notice studio-result" role="status">
            {result.error ? (
              <>
                <State tone="bad">测试生成失败</State>
                <div className="meta">{result.error}</div>
              </>
            ) : (
              <>
                <State tone="ok">
                  {result.packCardCount && result.packCardCount > 1 && result.cards.length === 1
                    ? `平台校验通过，已按当日轮换返回 1 张卡片（共 ${result.packCardCount} 张卡片均通过校验）`
                    : `平台校验通过，共返回 ${result.cards.length} 张卡片`}
                </State>
                <EpdPreview
                  cards={result.cards}
                  error=""
                  label={plugin.name}
                  caption="以上是平台实际校验并返回的卡片。"
                />
              </>
            )}
          </div>
        )}
      </div>
      <div className="dev-bar">
        <span className="hint">{summary}</span>
        <div className="actions">
          <Button
            busy={test.busy}
            onClick={() =>
              test.run(async () => {
                setResult(null)
                const body = draft()
                const generated = await api.testPlugin(plugin.id, body)
                setResult({
                  ...generated,
                  packCardCount:
                    'cards' in body && Array.isArray(body.cards) ? body.cards.length : undefined,
                })
              })
            }
          >
            测试生成
          </Button>
          <Button
            primary
            busy={submit.busy}
            onClick={() =>
              submit.run(async () => {
                await api.submitVersion(plugin.id, draft())
                setResult(null)
                notify('已提交，等待审核')
                reload()
                onSubmitted?.()
              })
            }
          >
            提交审核
          </Button>
        </div>
      </div>
    </>
  )
}

type View = { page: 'home' } | { page: 'create' } | { page: 'plugin'; id: string }

export function Developer({
  developer,
  reviews,
  onSubmitted,
  notify,
}: {
  /** `undefined` while a stored session is still being checked. */
  developer: DeveloperInfo | null | undefined
  /** Versions waiting for this administrator; `undefined` for everyone else. */
  reviews?: number
  onSubmitted?: () => void
  notify: (message: string) => void
}) {
  const mine = useAsync(() => (developer ? api.devPlugins() : Promise.resolve([])), [developer])
  const [view, setView] = useState<View>({ page: 'home' })
  // Unsubmitted work is kept per plugin, so going back to the list does not throw it away.
  const [works, setWorks] = useState<Record<string, VersionWork>>({})
  const [secret, setSecret] = useState<{ id: string; value: string } | null>(null)
  if (developer === undefined) return null
  if (!developer) return <AuthPanel />
  const plugins = mine.data ?? []
  const plugin = view.page === 'plugin' ? plugins.find((p) => p.id === view.id) : undefined
  return (
    <div className="stack">
      <ErrorLine title="加载失败" reason={mine.error} />
      {view.page === 'create' ? (
        <>
          <div>
            <button type="button" className="link" onClick={() => setView({ page: 'home' })}>
              ← 我的插件
            </button>
          </div>
          <CreateForm
            onCancel={() => setView({ page: 'home' })}
            onCreated={async (id, value) => {
              setSecret({ id, value })
              await mine.reload()
              setView({ page: 'plugin', id })
            }}
          />
        </>
      ) : plugin ? (
        <Workspace
          key={plugin.id}
          plugin={plugin}
          work={works[plugin.id] ?? newWork(plugin)}
          onWork={(next) => setWorks((all) => ({ ...all, [plugin.id]: next }))}
          secret={secret?.id === plugin.id ? secret.value : ''}
          onSecretSaved={() => setSecret(null)}
          onBack={() => setView({ page: 'home' })}
          reload={mine.reload}
          onSubmitted={onSubmitted}
          notify={notify}
        />
      ) : (
        <PluginHome
          developer={developer}
          plugins={plugins}
          // Embedded there are no page tabs, so this is the administrator's way to the review page.
          reviews={EMBEDDED ? reviews : undefined}
          onOpen={(id) => setView({ page: 'plugin', id })}
          onCreate={() => setView({ page: 'create' })}
        />
      )}
    </div>
  )
}
