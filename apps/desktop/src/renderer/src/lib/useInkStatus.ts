import { useEffect, useState } from 'react'
import type { InkScreenStatus } from '@codepulse/shared'

export const INK_STATUS_HEARTBEAT_MS = 30_000

const listeners = new Set<(status: InkScreenStatus) => void>()
let currentStatus: InkScreenStatus | undefined
let stopIpc: (() => void) | undefined
let heartbeat: ReturnType<typeof setInterval> | undefined
let inFlight = false
let visibilityBound = false

function publish(next: InkScreenStatus): void {
  currentStatus = next
  for (const listener of listeners) listener(next)
}

function readFromHost(): void {
  if (inFlight || listeners.size === 0) return
  inFlight = true
  void window.codepulse
    .getInkStatus()
    .then((next) => {
      if (listeners.size > 0) publish(next)
    })
    .catch(() => {})
    .finally(() => {
      inFlight = false
    })
}

function startHeartbeat(): void {
  if (heartbeat || (typeof document !== 'undefined' && document.hidden)) return
  heartbeat = setInterval(readFromHost, INK_STATUS_HEARTBEAT_MS)
}

function stopHeartbeat(): void {
  if (!heartbeat) return
  clearInterval(heartbeat)
  heartbeat = undefined
}

function onVisibilityChange(): void {
  if (document.hidden) {
    stopHeartbeat()
    return
  }
  readFromHost()
  startHeartbeat()
}

function attachShared(): void {
  if (!stopIpc) {
    stopIpc = window.codepulse.onInkStatus((next) => publish(next))
  }
  if (!visibilityBound && typeof document !== 'undefined') {
    visibilityBound = true
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  if (!currentStatus) readFromHost()
  startHeartbeat()
}

function detachShared(): void {
  if (listeners.size > 0) return
  stopHeartbeat()
  stopIpc?.()
  stopIpc = undefined
  if (visibilityBound && typeof document !== 'undefined') {
    visibilityBound = false
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}

/**
 * The one reader of "what is on the e-ink screen" for every page. Shares a
 * single IPC listener and visibility-aware heartbeat across all callers so
 * mounting multiple views never creates duplicate 30s polling timers.
 */
export function useInkStatus(active = true): InkScreenStatus | undefined {
  const [status, setStatus] = useState<InkScreenStatus | undefined>(() =>
    active ? currentStatus : undefined,
  )
  useEffect(() => {
    if (!active) return
    if (currentStatus) setStatus(currentStatus)
    listeners.add(setStatus)
    attachShared()
    return () => {
      listeners.delete(setStatus)
      detachShared()
    }
  }, [active])
  return status
}

/** Minutes left, rounded up, for a countdown label; 0 when already past. */
export function minutesUntil(at: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((at - now) / 60000))
}
