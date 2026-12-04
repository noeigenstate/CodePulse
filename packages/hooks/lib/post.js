/**
 * CodePulse hook 脚本的共享辅助函数。
 *
 * 零依赖且防御式：hook 绝不能阻塞或搞崩宿主 agent，
 * 因此这里的所有函数都吞掉错误并限定自身运行时长。
 *
 * @module hooks/lib/post

 */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 本地 CodePulse 服务器的默认基础 URL。 */
const DEFAULT_URL = 'http://127.0.0.1:17888'
const AUTH_HEADER = 'x-codepulse-token'
/** 等待 stdin 的最长时间：宿主总是一启动就写入，超时说明管道被遗弃。 */
export const STDIN_TIMEOUT_MS = 1_500
/** 已收到完整 JSON 但管道未关闭时，再等 EOF 的宽限期。 */
const STDIN_SETTLE_MS = 100
/** 检查启动方是否仍存在的间隔。 */
const PARENT_POLL_MS = 250
/** 每个 hook 进程的总时限兜底，到点强制以 0 退出。 */
export const HOOK_DEADLINE_MS = 5_000

/**
 * 读取 stdin 并解析为 JSON，且有时限。
 *
 * 正常情况下宿主写完即关闭管道，与以前一样在 EOF 时返回。宿主保持管道
 * 打开（或自身已退出却仍有人持有写端）时，收到完整 JSON 后短暂宽限即返回；
 * 什么都没收到则在超时或发现启动方已不存在时返回。返回后 stdin 不再
 * 阻止进程退出。
 *
 * @param {{ timeoutMs?: number, settleMs?: number }} [options] Total wait and
 *   post-JSON grace period in milliseconds.
 * @returns {Promise<object>} 解析后的对象；stdin 为空或超时为 `{}`；
 *   输入不是合法 JSON 时为 `{ _rawText }`。从不抛出。

 */
export function readStdinJson({ timeoutMs = STDIN_TIMEOUT_MS, settleMs = STDIN_SETTLE_MS } = {}) {
  const stdin = process.stdin
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = []
    const parentPid = process.ppid
    let finished = false
    /** @type {NodeJS.Timeout | undefined} */
    let settleTimer

    const finish = () => {
      if (finished) return
      finished = true
      clearTimeout(deadline)
      clearTimeout(settleTimer)
      clearInterval(parentWatch)
      stdin.off('data', onData)
      stdin.off('end', finish)
      stdin.off('close', finish)
      stdin.off('error', finish)
      // Keep the handle (no destroy: the writer may still be ending it) but stop
      // an abandoned pipe from holding the event loop open.
      try {
        stdin
          .pause()(/** @type {{ unref?: () => void }} */ /** @type {unknown} */ (stdin))
          .unref?.()
      } catch {
        // stdin already gone
      }
      resolve(parseStdinText(Buffer.concat(chunks).toString('utf8')))
    }

    /** @param {Buffer | string} chunk */
    const onData = (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      clearTimeout(settleTimer)
      if (isCompleteJson(chunks)) settleTimer = setTimeout(finish, settleMs)
    }

    const deadline = setTimeout(finish, timeoutMs)
    const parentWatch = setInterval(() => {
      if (!isParentAlive(parentPid)) finish()
    }, PARENT_POLL_MS)
    try {
      stdin.on('data', onData)
      stdin.once('end', finish)
      stdin.once('close', finish)
      stdin.once('error', finish)
      stdin.resume()
    } catch {
      finish()
    }
  })
}

/**
 * @param {string} raw Received stdin text.
 * @returns {object} Parsed payload, `{}` or `{ _rawText }`.
 */
function parseStdinText(raw) {
  const text = raw.trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { _rawText: text }
  }
}

/**
 * Whether the bytes received so far form one complete JSON object or array.
 * Only attempts a parse when the text ends like a JSON container.
 *
 * @param {Buffer[]} chunks Received stdin chunks.
 * @returns {boolean}
 */
function isCompleteJson(chunks) {
  const text = Buffer.concat(chunks).toString('utf8').trim()
  const last = text[text.length - 1]
  if (last !== '}' && last !== ']') return false
  try {
    const value = JSON.parse(text)
    return typeof value === 'object' && value !== null
  } catch {
    return false
  }
}

/**
 * Whether the process that launched this hook still exists.
 *
 * @param {number} parentPid Parent PID recorded at start.
 * @returns {boolean} `false` only when the parent is known to be gone.
 */
function isParentAlive(parentPid) {
  if (!parentPid || parentPid <= 1) return true
  // POSIX re-parents orphans, so a changed ppid means the launcher exited.
  if (process.platform !== 'win32' && process.ppid !== parentPid) return false
  try {
    process.kill(parentPid, 0)
    return true
  } catch (error) {
    return /** @type {{ code?: string }} */ (error)?.code === 'EPERM'
  }
}

/**
 * 为 hook 进程装上总时限兜底：计时器不阻止正常退出，到点调用 `fallback`
 * （例如补打状态栏一行）后强制以 0 退出。事件循环提前清空（例如某个 Promise
 * 永远不落定）时同样调用 `fallback` 并以 0 退出。
 *
 * @param {{ timeoutMs?: number, fallback?: () => void }} [options] Deadline and
 *   the output to emit when the normal path did not finish.
 * @returns {{ done: () => void }} Call `done()` right before the normal output.
 */
export function armHookDeadline({ timeoutMs = HOOK_DEADLINE_MS, fallback } = {}) {
  let settled = false
  const flush = () => {
    if (settled) return
    settled = true
    try {
      fallback?.()
    } catch {
      // never let the fallback keep the process alive
    }
  }
  const timer = setTimeout(() => {
    flush()
    process.exit(0)
  }, timeoutMs)
  timer.unref()
  process.once('exit', () => {
    flush()
    process.exitCode = 0
  })
  return {
    done() {
      settled = true
      clearTimeout(timer)
    },
  }
}

/**
 * 解析本地 CodePulse 服务器的基础 URL。
 *
 * @returns {string} `CODEPULSE_URL` 环境变量的值，或默认回环 URL。

 */
export function serverUrl() {
  return process.env.CODEPULSE_URL || DEFAULT_URL
}

/**
 * 向 `/api/events` 发起带硬超时的「发后即忘」POST。
 *
 * 调用方忽略结果并无条件以 0 退出，因此服务器停止或不可达
 * 绝不影响宿主 agent。
 *
 * `timeoutMs` covers all attempts and retry delays together, so hook latency
 * never multiplies when the local server is unavailable.
 *
 * @param {unknown} payload 要发送的 JSON 体。
 * @param {{ timeoutMs?: number, retries?: number, retryDelayMs?: number }} [options]
 *   Total deadline, retry count, and retry delay in milliseconds.
 * @returns {Promise<boolean>} 2xx 响应为 `true`，任何失败为 `false`。

 */
export async function postEvent(
  payload,
  { timeoutMs = 1500, retries = 1, retryDelayMs = 200 } = {},
) {
  const deliveryPayload = withDeliveryMetadata(payload)
  const attempts = Math.max(1, retries + 1)
  const deadline = Date.now() + Math.max(1, timeoutMs)
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break
    if (await postEventOnce(deliveryPayload, remainingMs)) return true
    if (attempt < attempts - 1 && retryDelayMs > 0) {
      const remainingAfterAttempt = deadline - Date.now()
      if (remainingAfterAttempt <= 0) break
      await delay(Math.min(retryDelayMs, remainingAfterAttempt))
    }
  }
  return false
}

/**
 * Attaches one stable delivery identity before any HTTP retry is attempted.
 *
 * @param {unknown} payload Hook payload or payload batch.
 * @returns {unknown} Payload whose individual events retain one retry-safe ID and timestamp.

 */
function withDeliveryMetadata(payload) {
  if (Array.isArray(payload)) return payload.map((item) => withDeliveryMetadata(item))
  if (typeof payload !== 'object' || payload === null) return payload
  const record = /** @type {Record<string, unknown>} */ (payload)
  return {
    ...record,
    _codepulse_event_id:
      typeof record._codepulse_event_id === 'string'
        ? record._codepulse_event_id
        : `hook:${randomUUID()}`,
    _codepulse_timestamp:
      typeof record._codepulse_timestamp === 'number' ? record._codepulse_timestamp : Date.now(),
  }
}

/**
 * Performs one abortable event delivery attempt.
 *
 * @param {unknown} payload Retry-stable event payload.
 * @param {number} timeoutMs Remaining total deadline in milliseconds.
 * @returns {Promise<boolean>} Whether the server returned a successful response.

 */
async function postEventOnce(payload, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${serverUrl()}/api/events`, {
      method: 'POST',
      headers: buildHeaders(),
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 认证头：优先 `CODEPULSE_TOKEN` 环境变量，否则读 `~/.codepulse/local-auth`。
 * 与桌面端 local-server 共用同一文件。
 *
 * @returns {string | undefined} Local API bearer token, when configured.

 */
export function resolveLocalAuthToken() {
  const fromEnv = process.env.CODEPULSE_TOKEN?.trim()
  if (fromEnv) return fromEnv
  try {
    const file = process.env.CODEPULSE_AUTH_FILE || join(homedir(), '.codepulse', 'local-auth')
    const value = readFileSync(file, 'utf8').trim()
    return value.length >= 16 ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Builds local API headers without exposing the authentication token in payloads.
 *
 * @returns {Record<string, string>} JSON and optional local-auth headers.

 */
function buildHeaders() {
  /** @type {Record<string, string>} */
  const headers = { 'content-type': 'application/json' }
  const token = resolveLocalAuthToken()
  if (token) headers[AUTH_HEADER] = token
  return headers
}

/**
 * Waits before an immediate-failure retry.
 *
 * @param {number} ms Delay in milliseconds.
 * @returns {Promise<void>} Promise resolved after the delay.

 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
