import { useEffect, useState } from 'react'
import { UI_REFRESH_INTERVAL_MS } from './timing.js'

/**
 * Shared clock: one setInterval per intervalMs, many React subscribers.
 * All intervals pause while `document.hidden` is true and resume immediately
 * on return so hidden HUD windows do no timer work.
 */
const subscribers = new Map<number, Set<(now: number) => void>>()
const timers = new Map<number, number>()
let visibilityBound = false

function totalSubscribers(): number {
  let count = 0
  for (const set of subscribers.values()) count += set.size
  return count
}

function startTimer(intervalMs: number): void {
  if (timers.has(intervalMs) || document.hidden) return
  const id = window.setInterval(() => {
    if (document.hidden) return
    const now = Date.now()
    const set = subscribers.get(intervalMs)
    if (!set) return
    for (const cb of set) cb(now)
  }, intervalMs)
  timers.set(intervalMs, id)
}

function stopAllTimers(): void {
  for (const id of timers.values()) window.clearInterval(id)
  timers.clear()
}

function handleVisibilityChange(): void {
  if (document.hidden) {
    stopAllTimers()
    return
  }
  const now = Date.now()
  for (const [intervalMs, set] of subscribers) {
    for (const cb of set) cb(now)
    startTimer(intervalMs)
  }
}

function ensureVisibilityListener(): void {
  if (visibilityBound || typeof document === 'undefined') return
  visibilityBound = true
  document.addEventListener('visibilitychange', handleVisibilityChange)
}

function releaseVisibilityListener(): void {
  if (!visibilityBound || totalSubscribers() > 0 || typeof document === 'undefined') return
  visibilityBound = false
  document.removeEventListener('visibilitychange', handleVisibilityChange)
}

function subscribeClock(intervalMs: number, cb: (now: number) => void): () => void {
  let set = subscribers.get(intervalMs)
  if (!set) {
    set = new Set()
    subscribers.set(intervalMs, set)
  }
  set.add(cb)
  ensureVisibilityListener()
  startTimer(intervalMs)
  return () => {
    set!.delete(cb)
    if (set!.size === 0) {
      subscribers.delete(intervalMs)
      const id = timers.get(intervalMs)
      if (id !== undefined) {
        window.clearInterval(id)
        timers.delete(intervalMs)
      }
      releaseVisibilityListener()
    }
  }
}

export function useNow(intervalMs = UI_REFRESH_INTERVAL_MS, enabled = true): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!enabled) return
    setNow(Date.now())
    return subscribeClock(intervalMs, setNow)
  }, [intervalMs, enabled])

  return now
}
