import type { Agent } from '@codepulse/shared'

export interface AgentRefreshOptions {
  /** Coalesced refresh implementation receiving whether the local server owns its port. */
  run: (localServerReady: boolean) => Promise<Agent[]>
  /** Reuse a recent result for matching readiness so boot/focus/renderer bursts collapse into one probe. */
  ttlMs?: number
  now?: () => number
}

const DEFAULT_AGENT_REFRESH_TTL_MS = 15_000

/**
 * Coalesces overlapping CLI hook configuration and `--version` probes.
 *
 * Startup, `showWindow()`, and the renderer's `detectAgents()` IPC all fire
 * within milliseconds of each other. Sharing one in-flight promise plus a short
 * TTL avoids spawning duplicate CLI subprocess trees while always re-running
 * immediately if `localServerReady` transitions from false to true.
 */
export class AgentRefreshCoordinator {
  private readonly ttlMs: number
  private readonly now: () => number
  private inFlight?: { localServerReady: boolean; promise: Promise<Agent[]> }
  private cached?: { localServerReady: boolean; at: number; agents: Agent[] }

  constructor(private readonly options: AgentRefreshOptions) {
    this.ttlMs = options.ttlMs ?? DEFAULT_AGENT_REFRESH_TTL_MS
    this.now = options.now ?? Date.now
  }

  refresh(localServerReady: boolean, force = false): Promise<Agent[]> {
    const now = this.now()
    if (
      !force &&
      this.cached &&
      (!localServerReady || this.cached.localServerReady) &&
      now - this.cached.at < this.ttlMs
    ) {
      return Promise.resolve(this.cached.agents)
    }
    if (this.inFlight && (!localServerReady || this.inFlight.localServerReady)) {
      return this.inFlight.promise
    }
    const previous = this.inFlight?.promise
    const execute = async (): Promise<Agent[]> => {
      if (previous) {
        await previous.catch(() => undefined)
      }
      const agents = await this.options.run(localServerReady)
      this.cached = { localServerReady, at: this.now(), agents }
      return agents
    }
    const promise = execute().finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = undefined
    })
    this.inFlight = { localServerReady, promise }
    return promise
  }

  invalidate(): void {
    this.cached = undefined
  }
}
