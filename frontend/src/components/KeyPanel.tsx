import { useCallback, useEffect, useState } from 'react'
import { KeyRound, LoaderCircle, LogOut, Moon, RefreshCw, Sun } from 'lucide-react'
import { ApiError } from '../api'
import { chartTimeLabel, formatRequestDateTime, overviewPeriodLabelKey } from '../analytics'
import { keyExpiry, limitProgress, type KeyTrendPeriod } from '../key-login'
import { analyticsTrendBuckets } from '../overview-heatmap'
import { statusMeta } from '../status'
import { resolveThemeMode, systemPrefersLight } from '../theme'
import { formatCostMicros, formatCount } from '../usage'
import { useLocale, useTranslation, useWorkspace } from '../workspace'
import { LanguagePicker } from './GatewayGate'
import { Sparkline } from './Sparkline'

/** How often the panel reads the key's usage again while the tab is shown. */
const REFRESH_MS = 60_000
/** Model names shown as chips; the rest are counted. */
const SHOWN_MODELS = 24

function Progress({ share }: { share: number | null }) {
  return <div className="key-panel-progress" aria-hidden="true">{share !== null && <i style={{ width: `${share}%` }} />}</div>
}

export function KeyPanel() {
  const { keySession, settings, setSettings, refreshKeySession, signOutKey } = useWorkspace()
  const t = useTranslation()
  const locale = useLocale()
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [period, setPeriod] = useState<KeyTrendPeriod>('24 hours')
  const isLight = resolveThemeMode(settings.themeMode, systemPrefersLight()) === 'light'

  const reload = useCallback(async () => {
    setRefreshing(true)
    try {
      await refreshKeySession()
      setError('')
    } catch (cause) {
      // A key that can no longer sign in ends this session. Anything else
      // keeps the figures already shown and says so.
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) await signOutKey()
      else setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRefreshing(false)
    }
  }, [refreshKeySession, signOutKey])

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void reload()
    }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [reload])

  if (!keySession) return null
  const { key: info, usage, quota, recent_requests: recent, model_quotas: limits, trends } = keySession
  const count = (value: number) => formatCount(value, locale)
  const rate = (used: number, limit: number) => `${count(used)} / ${limit > 0 ? count(limit) : t('keyPanelUnlimited')}`
  const trend = trends?.[period]
  const buckets = trend?.series.length ? analyticsTrendBuckets(period, trend.series, new Date(), trend.window) : []
  const successes = buckets.reduce((sum, row) => sum + row.successful, 0)
  const metrics = [
    { field: 'requests', label: t('requestCount'), format: count },
    { field: 'tokens', label: t('keyPanelTokens'), format: count },
    { field: 'cost_micros', label: t('cost'), format: formatCostMicros },
  ] as const
  const expiry = keyExpiry(info.expires_at, Date.now())
  const everyModel = info.models.includes('*')
  const models = everyModel ? [] : info.models
  const dailyShare = limitProgress(quota.amount_used_today_micros, info.max_amount_micros)
  const tokenShare = limitProgress(quota.token_limit_used, info.token_limit)
  const when = (value: string | null) => (value ? formatRequestDateTime(value, locale) : '—')
  // An expiry is read as a date, so it carries its year.
  const day = (value: Date) => value.toLocaleDateString(locale, { year: 'numeric', month: 'numeric', day: 'numeric' })
  const toggleTheme = () => setSettings({ ...settings, themeMode: isLight ? 'dark' : 'light' })

  return <main className="key-panel">
    <header className="key-panel-header">
      <span className="brand"><span className="brand-symbol" aria-hidden="true"><i /><i /><i /></span>Sepia<span className="brand-dot">.</span></span>
      <div className="key-panel-actions">
        <button
          type="button"
          className="icon-button"
          onClick={toggleTheme}
          disabled={settings.sharedThemeEnabled}
          aria-label={isLight ? t('darkTheme') : t('lightTheme')}
          title={settings.sharedThemeEnabled ? t('sharedThemeReadOnly') : (isLight ? t('darkTheme') : t('lightTheme'))}
        >
          {isLight ? <Moon size={16} /> : <Sun size={16} />}
        </button>
        <LanguagePicker />
        <button type="button" className="button secondary key-panel-sign-out" onClick={() => void signOutKey()}>
          <LogOut size={15} />
          {t('keyPanelSignOut')}
        </button>
      </div>
    </header>
    <div className="key-panel-body">
      <section className="glass-panel key-panel-hero">
        <div>
          <span className="key-panel-icon"><KeyRound size={22} /></span>
          <h1>{info.name}</h1>
          <p className="key-panel-fact">
            <span className="key-panel-label">{t('keyPanelExpiry')}</span>
            {expiry.at === null
              ? t('keyPanelNeverExpires')
              : `${day(expiry.at)}${expiry.expired
                ? ` · ${t('keyPanelExpired')}`
                : expiry.daysLeft !== null && expiry.daysLeft <= 30 ? ` · ${t('keyPanelDaysLeft', { days: expiry.daysLeft })}` : ''}`}
          </p>
        </div>
        <div>
          <span className="key-panel-label">{t('keyPanelTotalCost')}</span>
          <strong className="key-panel-total">{formatCostMicros(usage.cost_micros)}</strong>
          <p className="key-panel-limit">
            <span>{t('keyPanelTodayCost')}</span>
            <span>
              {formatCostMicros(quota.amount_used_today_micros)}
              {info.max_amount_micros > 0 && ` / ${formatCostMicros(info.max_amount_micros)}`}
            </span>
          </p>
          {info.max_amount_micros > 0 && <Progress share={dailyShare} />}
        </div>
      </section>
      <section className="key-panel-grid">
        <div className="glass-panel key-panel-stat">
          <h2>{t('keyPanelSuccess')}</h2>
          <p>{count(usage.successful)}</p>
        </div>
        <div className="glass-panel key-panel-stat">
          <h2>{t('keyPanelFailed')}</h2>
          <p>{count(Math.max(0, usage.requests - usage.successful))}</p>
        </div>
        <div className="glass-panel key-panel-stat">
          <h2>{t('keyPanelRequests')}</h2>
          <p>{count(usage.requests)}</p>
        </div>
        <div className="glass-panel key-panel-stat">
          <h2>{t('keyPanelFirstByte')}</h2>
          <p>{usage.avg_first_byte_ms === null ? '—' : `${count(Math.round(usage.avg_first_byte_ms))} ms`}</p>
        </div>
      </section>
      <section className="key-panel-pair">
        <div className="glass-panel key-panel-card">
          <h2>{t('keyPanelTokens')}</h2>
          <div className="key-panel-split">
            <div>
              <h3>{t('keyPanelInputTokens')}</h3>
              <p>{count(usage.input_tokens)}</p>
            </div>
            <div>
              <h3>{t('keyPanelOutputTokens')}</h3>
              <p>{count(usage.output_tokens)}</p>
            </div>
          </div>
          <p className="key-panel-limit">
            <span>{t('keyPanelTokenQuota')}</span>
            <span>
              {count(quota.token_limit_used)}
              {info.token_limit > 0 && ` / ${count(info.token_limit)}`}
            </span>
          </p>
          {info.token_limit > 0 && <Progress share={tokenShare} />}
        </div>
        <div className="glass-panel key-panel-card">
          <h2>{t('keyPanelLimits')}</h2>
          <p className="key-panel-limit">
            <span>{t('keyPanelRpm')}</span>
            <span>{rate(quota.rpm_used, info.rpm)}</span>
          </p>
          <p className="key-panel-limit">
            <span>{t('keyPanelTpm')}</span>
            <span>{rate(quota.tpm_used, info.tpm)}</span>
          </p>
          <p className="key-panel-limit">
            <span>{t('keyPanelLastActive')}</span>
            <span>{when(usage.last_active)}</span>
          </p>
        </div>
      </section>
      <section className="glass-panel key-panel-card">
        <h2>{t('keyPanelModels')}</h2>
        <div className="key-panel-models">
          {everyModel
            ? <code>{t('keyPanelAllModels')}</code>
            : <>
              {models.slice(0, SHOWN_MODELS).map((model) => <code key={model}>{model}</code>)}
              {models.length > SHOWN_MODELS && <code>+{models.length - SHOWN_MODELS}</code>}
            </>}
        </div>
      </section>
      {!!limits?.length && <section className="glass-panel key-panel-card">
        <h2 id="key-model-limits">{t('keyPanelModelLimits')}</h2>
        <div className="key-panel-scroll">
          <table aria-labelledby="key-model-limits">
            <thead><tr><th>{t('usageModel')}</th><th>{t('dashRpm')}</th><th>{t('dashTpm')}</th></tr></thead>
            <tbody>{limits.map(limit => <tr key={limit.model}>
              <th scope="row"><code>{limit.model}</code></th>
              <td>{rate(limit.rpm_used, limit.rpm)}</td>
              <td>{rate(limit.tpm_used, limit.tpm)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </section>}
      {trend && <section className="glass-panel key-panel-card">
        <div className="key-panel-trend-heading">
          <h2>{t('usageOverTime')}</h2>
          <div className="segmented" role="group" aria-label={t('usagePeriod')}>
            {(['24 hours', '7 days'] as const).map(option => <button key={option} type="button"
              className={option === period ? 'active' : ''} aria-pressed={option === period}
              onClick={() => setPeriod(option)}>{t(overviewPeriodLabelKey(option))}</button>)}
          </div>
        </div>
        {buckets.length ? <div className="key-panel-split key-panel-trends">
          {metrics.map(({ field, label, format }) => <div key={field}>
            <h3>{label}</h3>
            <p>
              {format(buckets.reduce((sum, row) => sum + row[field], 0))}
              {field === 'requests' && <span className="key-panel-label">{` · ${t('successful')}: ${count(successes)}`}</span>}
            </p>
            <Sparkline
              ariaLabel={`${label} · ${t(overviewPeriodLabelKey(period))}`}
              samples={buckets.map(row => ({ t: Date.parse(row.time), value: row[field] }))}
              format={format}
              label={ms => period === '24 hours' ? when(new Date(ms).toISOString()) : `${chartTimeLabel(new Date(ms).toISOString(), period, locale)} UTC`}
            />
          </div>)}
        </div> : <p className="key-panel-label">{t('usageEmpty')}</p>}
      </section>}
      {recent && <section className="glass-panel key-panel-card">
        <h2 id="key-recent-requests">{t('keyPanelRecent')}</h2>
        {recent.length ? <div className="key-panel-scroll">
          <table aria-labelledby="key-recent-requests">
            <thead><tr>
              <th>{t('time')}</th><th>{t('status')}</th><th>{t('latency')}</th><th>{t('keyPanelTokens')}</th><th>{t('cost')}</th>
            </tr></thead>
            <tbody>{recent.map((row, index) => <tr key={`${row.created_at}-${index}`}>
              <td>{when(row.created_at)}</td>
              <td>{t(statusMeta(row.status).labelKey)}</td>
              <td>{count(row.latency_ms)} ms</td>
              <td>{count(row.tokens)}</td>
              <td>{formatCostMicros(row.cost_micros)}</td>
            </tr>)}</tbody>
          </table>
        </div> : <p className="key-panel-label">{t('dashReceiptItemsEmpty')}</p>}
      </section>}
      <div className="key-panel-footer">
        <p className="key-panel-note">
          {usage.retention_days > 0
            ? t('keyPanelRetentionNote', { days: usage.retention_days })
            : t('keyPanelNote')}
        </p>
        <button type="button" className="button secondary key-panel-refresh" onClick={() => void reload()} disabled={refreshing}>
          {refreshing ? <LoaderCircle className="gateway-setup-spinner" size={15} /> : <RefreshCw size={15} />}
          {t('keyPanelRefresh')}
        </button>
      </div>
      {error && <p className="key-panel-error" role="alert">{error}</p>}
    </div>
  </main>
}
