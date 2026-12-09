/** A bearer token kept in a browser storage; storage may be blocked, so every access is guarded. */
export interface TokenSlot {
  get(): string
  set(token: string): void
  clear(): void
  subscribe(listener: () => void): () => void
}

function tokenSlot(storage: () => Storage, key: string): TokenSlot {
  const listeners = new Set<() => void>()
  const write = (token: string) => {
    try {
      if (token) storage().setItem(key, token)
      else storage().removeItem(key)
    } catch {
      // Storage unavailable: the token only lives until the page closes.
    }
    listeners.forEach((listener) => listener())
  }
  return {
    get() {
      try {
        return storage().getItem(key) ?? ''
      } catch {
        return ''
      }
    },
    set: write,
    clear: () => write(''),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** Store session: bound to one desktop client, gone when the embedding tab closes. */
export const storeSession = tokenSlot(() => sessionStorage, 'codepulse.store')
/** Developer session: kept across visits. */
export const devSession = tokenSlot(() => localStorage, 'codepulse.dev')

/**
 * Exchanges a one-time desktop connect code for a store session token.
 * Always clears any prior device session before/on failure so a failed bind
 * never silently leaves an older device's session active for installs or edits.
 */
export async function exchangeStoreCode(
  code: string,
  session: Pick<TokenSlot, 'set' | 'clear'>,
  exchange: (code: string) => Promise<{ token: string }>,
): Promise<boolean> {
  session.clear()
  try {
    const { token } = await exchange(code)
    session.set(token)
    return true
  } catch {
    session.clear()
    return false
  }
}
