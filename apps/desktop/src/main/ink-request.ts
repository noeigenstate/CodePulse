import { createHash } from 'node:crypto'
import type { IpcMain } from 'electron'
import type { DeviceStatusV1 } from '@codepulse/shared'

/** Actions with which the user chooses what the ink screen shows, or how it looks. */
export const INK_USER_CHANNELS: ReadonlySet<string> = new Set([
  'codepulse:ink-apply',
  'codepulse:ink-temporary-end',
  'codepulse:shell-ink-plan',
  'codepulse:set-device-display',
  'codepulse:ambient-set',
  'codepulse:ambient-show',
  'codepulse:ambient-dismiss',
  'codepulse:assistant-show-ink',
  'codepulse:assistant-hide-ink',
])

/**
 * The device paces automatic refreshes but must follow a user's choice at once. It cannot tell the
 * two apart from the content (a pinned pet also changes by itself), so the status carries the time
 * of the latest choice.
 */
export class InkUserRequest {
  private requestedAt = 0
  constructor(private readonly now: () => number = Date.now) {}
  /** Strictly increasing, because the device only reacts to a newer time. */
  record(): void {
    this.requestedAt = Math.max(this.now(), this.requestedAt + 1)
  }
  /** Recorded before the handler runs, so the status it publishes already carries the time. */
  track(ipc: Pick<IpcMain, 'handle'>): Pick<IpcMain, 'handle'> {
    return {
      handle: (channel, listener) =>
        ipc.handle(
          channel,
          INK_USER_CHANNELS.has(channel)
            ? (event, ...args) => {
                this.record()
                return listener(event, ...args)
              }
            : listener,
        ),
    }
  }
  stamp(status: DeviceStatusV1): DeviceStatusV1 {
    if (!this.requestedAt) return status
    return {
      ...status,
      displayRequestedAt: this.requestedAt,
      revision: createHash('sha256')
        .update(`${status.revision}:${this.requestedAt}`)
        .digest('hex')
        .slice(0, 24),
    }
  }
}
