/**
 * Guarantees the main BrowserWindow reveals even when Electron drops
 * `ready-to-show` under heavy startup contention, without ever revealing a
 * window that was deliberately hidden (e.g. start-to-tray / `hideStandard()`).
 */

export type WindowRevealReason = 'ready-to-show' | 'did-finish-load' | 'timeout' | 'already-visible'

export interface RevealableWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  show(): void
  on(event: 'ready-to-show' | 'closed' | 'show', listener: () => void): unknown
  webContents: {
    once(event: 'did-finish-load', listener: () => void): unknown
  }
}

export interface WindowRevealOptions {
  /** Checked immediately before showing so hidden-launch / tray state is respected. */
  shouldShow: () => boolean
  /** Runs once when the initial reveal window settles so deferred startup never stalls. */
  onSettled?: (reason: WindowRevealReason) => void
  onReadyToShow?: () => void
  onDidFinishLoad?: () => void
  /** Short grace period after `did-finish-load` so normal `ready-to-show` wins first. */
  postLoadFallbackMs?: number
  /** Hard ceiling from window creation if neither `ready-to-show` nor `did-finish-load` fires. */
  timeoutFallbackMs?: number
}

export const WINDOW_POST_LOAD_REVEAL_FALLBACK_MS = 150
export const WINDOW_TIMEOUT_REVEAL_FALLBACK_MS = 1_500

/**
 * Wires `ready-to-show` plus post-load and timeout fallbacks onto a BrowserWindow.
 *
 * @returns Cleanup function cancelling any pending reveal timers.
 */
export function attachWindowReveal(
  win: RevealableWindow,
  options: WindowRevealOptions,
): () => void {
  const postLoadFallbackMs = options.postLoadFallbackMs ?? WINDOW_POST_LOAD_REVEAL_FALLBACK_MS
  const timeoutFallbackMs = options.timeoutFallbackMs ?? WINDOW_TIMEOUT_REVEAL_FALLBACK_MS

  let settled = false
  let disposed = false
  let postLoadTimer: NodeJS.Timeout | null = null
  let timeoutTimer: NodeJS.Timeout | null = null

  const clearTimers = (): void => {
    if (postLoadTimer) {
      clearTimeout(postLoadTimer)
      postLoadTimer = null
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer)
      timeoutTimer = null
    }
  }

  const showIfWanted = (): void => {
    if (disposed || win.isDestroyed()) return
    if (!options.shouldShow()) return
    if (!win.isVisible()) win.show()
  }

  const settle = (reason: WindowRevealReason): void => {
    if (disposed || settled) return
    settled = true
    clearTimers()
    if (reason !== 'already-visible') showIfWanted()
    options.onSettled?.(reason)
  }

  win.on('ready-to-show', () => {
    if (disposed) return
    if (!settled) {
      options.onReadyToShow?.()
      settle('ready-to-show')
      return
    }
    showIfWanted()
  })

  win.webContents.once('did-finish-load', () => {
    if (disposed) return
    options.onDidFinishLoad?.()
    if (settled || postLoadTimer) return
    postLoadTimer = setTimeout(() => {
      postLoadTimer = null
      settle('did-finish-load')
    }, postLoadFallbackMs)
    postLoadTimer.unref?.()
  })

  win.on('show', () => {
    if (disposed || settled) return
    settle('already-visible')
  })

  win.on('closed', () => {
    disposed = true
    clearTimers()
  })

  timeoutTimer = setTimeout(() => {
    timeoutTimer = null
    settle('timeout')
  }, timeoutFallbackMs)
  timeoutTimer.unref?.()

  return () => {
    disposed = true
    clearTimers()
  }
}
