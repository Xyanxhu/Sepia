import { ApiError } from './api.ts'
import type { WindowEcho } from './analytics.ts'
import type { AnalyticsTrendBucket } from './overview-heatmap.ts'

export type KeyTrendPeriod = '24 hours' | '7 days'

/** The key-login panel of one client key (`GET /api/v1/auth/key`): that key's own limits, its all-time usage and the quota counters its limits are checked against. */
export type KeyPanelData = {
  key: {
    id: number
    name: string
    expires_at: string | null
    models: string[]
    token_limit: number
    max_amount_micros: number
    rpm: number
    tpm: number
  }
  usage: {
    requests: number
    successful: number
    input_tokens: number
    output_tokens: number
    cost_micros: number
    avg_first_byte_ms: number | null
    last_active: string | null
    /** Days of request history the gateway keeps; 0 keeps it forever. The figures above cover that history. */
    retention_days: number
  }
  quota: { token_limit_used: number; amount_used_today_micros: number; rpm_used: number; tpm_used: number }
  // Gateways predating the read-only history projection only send the summary.
  recent_requests?: { created_at: string; status: string; latency_ms: number; tokens: number; cost_micros: number }[]
  trends?: Record<KeyTrendPeriod, { window: WindowEcho; series: AnalyticsTrendBucket[] }>
  model_quotas?: { model: string; rpm: number; tpm: number; rpm_used: number; tpm_used: number }[]
}

export const KEY_PANEL_PATH = '/api/v1/auth/key'

/** Where the tab keeps the client key it signed in with: session storage, so the key leaves when the tab closes. */
const STORAGE_KEY = 'sepia.key-login.v1'

type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function sessionStore(): KeyStorage | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

export function readStoredKey(storage: KeyStorage | undefined = sessionStore()): string {
  try {
    return storage?.getItem(STORAGE_KEY) ?? ''
  } catch {
    return ''
  }
}

export function storeKey(key: string, storage: KeyStorage | undefined = sessionStore()): void {
  try {
    storage?.setItem(STORAGE_KEY, key)
  } catch {}
}

export function clearStoredKey(storage: KeyStorage | undefined = sessionStore()): void {
  try {
    storage?.removeItem(STORAGE_KEY)
  } catch {}
}

export type KeyRestoreNotice = 'keyLoginBlocked' | 'keyPanelRestoreFailed'

/** Only a rejected key is forgotten. Other failures offer a retry without exposing the response. */
export function handleKeyRestoreError(cause: unknown, storage?: KeyStorage): KeyRestoreNotice | null {
  if (cause instanceof ApiError) {
    if (cause.status === 401 || cause.status === 403) {
      clearStoredKey(storage)
      return null
    }
    if (cause.status === 429) return 'keyLoginBlocked'
  }
  return 'keyPanelRestoreFailed'
}

/** The request that reads the panel of `key`: the key itself is the credential, as in an inference call. */
export function keyPanelRequest(key: string): RequestInit {
  return { headers: { authorization: `Bearer ${key.trim()}` } }
}

export type KeyExpiry = { at: Date | null; daysLeft: number | null; expired: boolean }

/** When a key expires, counted in whole days from `now`; a key without an expiry has neither a date nor days left. */
export function keyExpiry(expiresAt: string | null, now: number): KeyExpiry {
  const at = expiresAt ? new Date(expiresAt) : null
  if (!at || Number.isNaN(at.getTime())) return { at: null, daysLeft: null, expired: false }
  return {
    at,
    expired: at.getTime() <= now,
    daysLeft: Math.ceil((at.getTime() - now) / 86_400_000),
  }
}

/** Share of a limit that is used, 0–100; `null` while the limit is off (0). */
export function limitProgress(used: number, limit: number): number | null {
  if (!(limit > 0)) return null
  return Math.min(100, Math.max(0, (used / limit) * 100))
}
