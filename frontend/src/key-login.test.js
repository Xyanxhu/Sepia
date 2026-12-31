import test from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import * as jsx from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import * as icons from 'lucide-react'
import { ApiError } from './api.ts'
import * as analytics from './analytics.ts'
import { translations } from './i18n.ts'
import * as keyLogin from './key-login.ts'
import * as heatmap from './overview-heatmap.ts'
import * as sparkline from './overview-sparkline.ts'
import { label, loadModule, mountProbe, nodes } from './react-probe.js'
import * as status from './status.ts'
import { resolveThemeMode } from './theme.ts'
import { translate } from './translation.ts'
import * as usage from './usage.ts'

const { keyExpiry, keyPanelRequest, limitProgress, readStoredKey, storeKey, clearStoredKey, handleKeyRestoreError } = keyLogin

const DAY = 86_400_000

function fakeStorage() {
  const rows = new Map()
  return {
    getItem: (name) => rows.get(name) ?? null,
    setItem: (name, value) => { rows.set(name, String(value)) },
    removeItem: (name) => { rows.delete(name) },
  }
}

test('a tab keeps the key it signed in with until the tab closes', () => {
  assert.equal(readStoredKey(undefined), '')
  const storage = fakeStorage()
  assert.equal(readStoredKey(storage), '')
  storeKey('sk-tab-key', storage)
  assert.equal(readStoredKey(storage), 'sk-tab-key')
  clearStoredKey(storage)
  assert.equal(readStoredKey(storage), '')
  // Storage that cannot be read or written never breaks signing in.
  const broken = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() { throw new Error('blocked') } }
  assert.equal(readStoredKey(broken), '')
  assert.doesNotThrow(() => storeKey('sk-key', broken))
  assert.doesNotThrow(() => clearStoredKey(broken))
})

test('a rejected key is forgotten instead of offering to retry it', () => {
  for (const status of [401, 403]) {
    const storage = fakeStorage()
    storeKey('sk-tab-key', storage)
    assert.equal(handleKeyRestoreError(new ApiError('rejected', status), storage), null)
    assert.equal(readStoredKey(storage), '')
  }
})

test('a rate-limited restore keeps the key and names the limit even without a gateway code', () => {
  for (const code of ['key_login_blocked', undefined]) {
    const storage = fakeStorage()
    storeKey('sk-tab-key', storage)
    assert.equal(handleKeyRestoreError(new ApiError('blocked', 429, code), storage), 'keyLoginBlocked')
    assert.equal(readStoredKey(storage), 'sk-tab-key')
  }
})

test('a failed panel read keeps the key for retry and never displays the exception', () => {
  for (const cause of [new ApiError('private gateway detail', 500), new TypeError('network detail')]) {
    const storage = fakeStorage()
    storeKey('sk-tab-key', storage)
    assert.equal(handleKeyRestoreError(cause, storage), 'keyPanelRestoreFailed')
    assert.equal(readStoredKey(storage), 'sk-tab-key')
  }
})

test('the key panel request carries the key as its credential', () => {
  const request = keyPanelRequest('  sk-panel-key  ')
  assert.deepEqual(request.headers, { authorization: 'Bearer sk-panel-key' })
})

test('a key expiry counts whole days and knows when it has passed', () => {
  const now = Date.parse('2026-12-29T10:00:00Z')
  assert.deepEqual(keyExpiry(null, now), { at: null, daysLeft: null, expired: false })
  assert.deepEqual(keyExpiry('not a date', now), { at: null, daysLeft: null, expired: false })
  const soon = keyExpiry('2026-12-29T14:00:00Z', now)
  assert.equal(soon.expired, false)
  assert.equal(soon.daysLeft, 1)
  assert.equal(soon.at?.toISOString(), '2026-12-29T14:00:00.000Z')
  assert.equal(keyExpiry('2026-12-31T10:00:01Z', now).daysLeft, 3)
  const passed = keyExpiry('2026-12-28T10:00:00Z', now)
  assert.equal(passed.expired, true)
  assert.equal(passed.daysLeft, -1)
})

test('a limit shows how much of it is used and none of it while it is off', () => {
  assert.equal(limitProgress(50, 0), null)
  assert.equal(limitProgress(0, 200), 0)
  assert.equal(limitProgress(50, 200), 25)
  assert.equal(limitProgress(500, 200), 100)
  assert.equal(limitProgress(-5, 200), 0)
})

async function panelView(t, details) {
  const keySession = {
    key: { name: 'Sample', models: ['*'], expires_at: null, token_limit: 0, max_amount_micros: 0, rpm: 0, tpm: 0 },
    usage: { requests: 0, successful: 0, input_tokens: 0, output_tokens: 0, cost_micros: 0, avg_first_byte_ms: null, last_active: null, retention_days: 0 },
    quota: { token_limit_used: 0, amount_used_today_micros: 0, rpm_used: 0, tpm_used: 0 },
    ...details,
  }
  const workspace = {
    useWorkspace: () => ({ keySession, settings: { themeMode: 'dark' } }),
    useLocale: () => 'en-US',
    useTranslation: () => (key, args) => translate(translations, 'English', key, args),
  }
  const common = { 'react/jsx-runtime': jsx, '../workspace': workspace }
  const charts = loadModule('./components/Sparkline.tsx', {
    ...common, '../overview-sparkline': sparkline, './ChartReadout': loadModule('./components/ChartReadout.tsx', common),
  })
  const { KeyPanel } = loadModule('./components/KeyPanel.tsx', {
    ...common, 'lucide-react': icons, '../api': { ApiError }, '../analytics': analytics, '../key-login': keyLogin,
    '../overview-heatmap': heatmap, '../status': status, '../theme': { resolveThemeMode, systemPrefersLight: () => false },
    '../usage': usage, './GatewayGate': { LanguagePicker: () => null }, './Sparkline': charts,
  }, { setInterval, clearInterval })
  const view = await mountProbe(t, KeyPanel)
  return {
    html: () => renderToStaticMarkup(view.current()),
    text: () => label(view.current()),
    charts: () => nodes(view.current()).filter(n => n.type === charts.Sparkline).map(n => n.props),
    period: label => nodes(view.current()).find(n => n.type === 'button' && n.props.children === label)?.props,
  }
}

test('the read-only panel shows request measures and current model counters, never extra fields', async t => {
  const when = '2026-07-04T15:23:44Z'
  const view = await panelView(t, {
    recent_requests: [{ created_at: when, status: 'quota_denied', latency_ms: 72, tokens: 3421, cost_micros: 250000, request_body: 'private-input', model: 'private-model', id: 'private-id' }],
    model_quotas: [{ model: 'sample-a', rpm: 2, rpm_used: 2, tpm: 0, tpm_used: 1234, provider: 'private-provider' }],
  })
  const html = view.html()
  assert.ok(html.includes('Recent requests'))
  assert.match(view.text(), /latest 10 in the last 7 days/)
  assert.ok(html.includes(analytics.formatRequestDateTime(when, 'en-US')))
  assert.match(html, /Quota exceeded/)
  assert.match(html, /72 ms/)
  assert.match(html, /3,421/)
  assert.match(html, /\$0\.2500/)
  assert.match(html, /sample-a/)
  assert.match(html, /2 \/ 2/)
  assert.match(html, /1,234 \/ Unlimited/)
  assert.doesNotMatch(html, /private-|href=|<form|<input/)
})

test('switching key trends uses server windows, filling quiet buckets without a second request', async t => {
  const to = '2026-07-08T00:00:00Z'
  const view = await panelView(t, { trends: {
    '24 hours': {
      window: { from: '2026-07-07T00:00:00Z', to, bucket_seconds: 3600 },
      series: [{ time: '2026-07-07T02:00:00Z', requests: 3, successful: 2, tokens: 12, cost_micros: 2000 }],
    },
    '7 days': {
      window: { from: '2026-07-01T00:00:00Z', to, bucket_seconds: 86400 },
      series: [{ time: '2026-07-01T00:00:00Z', requests: 8, successful: 7, tokens: 214, cost_micros: 4500 }],
    },
  } })
  assert.match(view.text(), /Usage over time/)
  assert.match(view.text(), /Successful: 2/)
  assert.equal(view.period('Last 24 hours')['aria-pressed'], true)
  const charts = view.charts()
  assert.equal(charts.length, 3)
  assert.equal(charts[0].samples.length, 24)
  assert.equal(charts[0].samples[1].value, 0)
  assert.deepEqual(charts.map(chart => chart.samples[2].value), [3, 12, 2000])
  await act(async () => view.period('Last 7 days').onClick())
  assert.equal(view.period('Last 7 days')['aria-pressed'], true)
  assert.equal(view.charts()[0].samples.length, 7)
  assert.deepEqual(view.charts().map(chart => chart.samples[0].value), [8, 214, 4500])
  assert.match(view.text(), /Successful: 7/)
  assert.match(view.text(), /\$0\.0045/)
})

test('empty key history states its time range without suggesting the key has never been used', async t => {
  const view = await panelView(t, { recent_requests: [], model_quotas: [], trends: {
    '24 hours': { window: { from: '2026-07-07T00:00:00Z', to: '2026-07-08T00:00:00Z', bucket_seconds: 3600 }, series: [] },
  } })
  assert.match(view.text(), /No requests in this period/)
  assert.match(view.html(), /No usage in this period/)
  assert.equal(view.charts().length, 0)
  assert.doesNotMatch(view.html(), /Per-model limits|NaN/)
})

test('a summary-only gateway still shows the key without inventing history or limits', async t => {
  const view = await panelView(t, {})
  assert.match(view.text(), /Sample/)
  assert.doesNotMatch(view.text(), /Recent requests|Per-model limits|Usage over time|NaN/)
})
