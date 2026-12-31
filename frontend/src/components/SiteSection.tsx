import { useEffect, useRef, useState } from 'react'
import { Copy, LoaderCircle, RefreshCw } from 'lucide-react'
import { api, ApiError } from '../api'
import { createPoll } from '../polling'
import { formatRequestDateTime } from '../analytics'
import { useLocale, useWorkspace, useTranslation } from '../workspace'
import {
  comparisonRows,
  normalizePairingName,
  normalizePairingToken,
  normalizePrimaryUrl,
  isSiteSyncJob,
  siteErrorKey,
  siteHttpStatus,
  siteSyncPhaseKey,
  type PairResult,
  type SitePairing,
  type SiteState,
  type SiteSyncJob,
  type SiteSyncPhase,
} from '../site'
import { DialogActions, Field, InfoTip, Modal, StatusText } from './UI'

/**
 * Settings → Site role: a primary issues pairing tokens for its replicas and
 * may itself be turned into a replica; a replica shows its primary, its last
 * sync and the way back to being a primary. Pairings and the site role are
 * administrator-only; every role sees the status.
 */
export function SiteSection({ isAdmin }: { isAdmin: boolean }) {
  const { notify, recheckSession, refresh } = useWorkspace()
  const t = useTranslation()
  const locale = useLocale()
  const [state, setState] = useState<SiteState | null>(null)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pairingName, setPairingName] = useState('')
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null)
  const [revoking, setRevoking] = useState<SitePairing | null>(null)
  const [primaryUrl, setPrimaryUrl] = useState('')
  const [token, setToken] = useState('')
  const [confirming, setConfirming] = useState<PairResult | null>(null)
  const [promoteOpen, setPromoteOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  // The stage of the manual sync job the console is following, if any.
  const [syncPhase, setSyncPhase] = useState<SiteSyncPhase | null>(null)
  const mounted = useRef(true)
  const [site] = useState(() => createPoll<SiteState>(
    (options) => api('/api/v1/site', options),
    (next) => {
      setState(next)
      setLoadError('')
    },
    (cause) => setLoadError(cause instanceof Error ? cause.message : String(cause)),
  ))

  useEffect(() => {
    mounted.current = true
    void site.poll()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void site.poll()
    }, 5000)
    return () => {
      mounted.current = false
      site.invalidate()
      window.clearInterval(timer)
    }
  }, [site])

  // Gateway status codes become the console language; anything else is shown
  // as the gateway wrote it.
  const describe = (cause: unknown) => {
    if (cause instanceof ApiError) {
      // A blocked status poll tells us nothing about the job's outcome.
      if (cause.status === 503 && cause.code === 'maintenance_busy') return t('siteSyncMaintenance')
      const key = siteErrorKey(cause.code)
      if (key) return t(key, { status: siteHttpStatus(cause.code ?? '') })
    }
    return cause instanceof Error ? cause.message : String(cause)
  }
  const syncErrorText = (code: string) => {
    const key = siteErrorKey(code)
    return key ? t(key, { status: siteHttpStatus(code) }) : code
  }

  const createPairing = async () => {
    const name = normalizePairingName(pairingName)
    if (!name) {
      notify(t('sitePairingName'))
      return
    }
    setBusy(true)
    try {
      const created = await api<{ id: number; name: string; token: string }>('/api/v1/site/pairings', {
        method: 'POST',
        body: JSON.stringify({ name }),
      })
      if (!mounted.current) return
      setIssued({ name: created.name, token: created.token })
      setPairingName('')
      setCopied(false)
      notify(t('sitePairingCreatedNotice'))
      await site.refresh()
    } catch (cause) {
      if (mounted.current) notify(describe(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const revoke = async () => {
    if (!revoking) return
    setBusy(true)
    try {
      await api(`/api/v1/site/pairings/${revoking.id}`, { method: 'DELETE' })
      if (!mounted.current) return
      notify(t('sitePairingRevoked'))
      setRevoking(null)
      await site.refresh()
    } catch (cause) {
      if (mounted.current) notify(describe(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const refreshRole = async () => {
    // The session carries the new role even after leaving the site tab.
    await Promise.all([mounted.current && site.refresh(), recheckSession()])
  }

  const pair = async (confirm: boolean) => {
    const address = normalizePrimaryUrl(primaryUrl)
    const pairing = normalizePairingToken(token)
    if (!address) {
      notify(t('replicaErrorInvalidUrl'))
      return
    }
    if (!pairing) {
      notify(t('replicaErrorInvalidToken'))
      return
    }
    setBusy(true)
    try {
      const result = await api<PairResult>('/api/v1/site/pair', {
        method: 'POST',
        body: JSON.stringify({ primary_url: address, token: pairing, confirm }),
      })
      if (result.status !== 'paired') {
        if (mounted.current && result.status === 'confirm') setConfirming(result)
        return
      }
      if (mounted.current) {
        setConfirming(null)
        setToken('')
        if (result.sync_error) notify(`${t('sitePairedSyncFailed')} ${syncErrorText(result.sync_error)}`)
        else notify(t('sitePaired'))
      }
      await refreshRole()
    } catch (cause) {
      if (mounted.current) notify(describe(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const syncNow = async () => {
    setBusy(true)
    try {
      // The sync runs as a job; the console follows its stage until it ended.
      // (An older gateway answers the site value directly.)
      let answer = await api<SiteState | SiteSyncJob>('/api/v1/site/sync', { method: 'POST', body: '{}' })
      if (!mounted.current) return
      while (isSiteSyncJob(answer) && answer.phase !== 'done' && answer.phase !== 'failed') {
        setSyncPhase(answer.phase)
        await new Promise<void>((resolve) => window.setTimeout(resolve, 1500))
        if (!mounted.current) return
        answer = await api<SiteSyncJob>('/api/v1/site/sync')
        if (!mounted.current) return
      }
      setSyncPhase(null)
      // Retire even snapshots taken mid-job. While the fresh GET runs, show
      // the result only for an unchanged site or a newer version of the same link.
      void site.refresh()
      const next = isSiteSyncJob(answer) ? answer.result : answer
      if (next) {
        setState((current) => {
          if (current === state) return next
          if (current?.role !== 'replica' || !current.link || !next.link) return current
          return current.link.pairing_id === next.link.pairing_id &&
            next.link.last_sync_version > current.link.last_sync_version ? next : current
        })
      }
      if (next?.ok) {
        notify(t('siteSyncDone'))
        // The mirrored configuration may have changed: every panel re-reads it.
        await refresh()
      } else {
        const error = next?.link?.last_sync_error ?? (isSiteSyncJob(answer) ? answer.error : null)
        notify(`${t('siteSyncFailed')} ${syncErrorText(error ?? '')}`.trim())
      }
    } catch (cause) {
      if (!mounted.current) return
      setSyncPhase(null)
      notify(describe(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const promote = async () => {
    setBusy(true)
    try {
      await api('/api/v1/site', { method: 'PUT', body: '{}' })
      if (mounted.current) {
        setPromoteOpen(false)
        notify(t('sitePromoted'))
      }
      await refreshRole()
    } catch (cause) {
      if (mounted.current) notify(describe(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const copyToken = async () => {
    if (!issued) return
    try {
      await navigator.clipboard.writeText(issued.token)
      if (!mounted.current) return
      setCopied(true)
      notify(t('siteTokenCopied'))
    } catch {
      if (mounted.current) notify(t('clipboardUnavailable'))
    }
  }

  const link = state?.link ?? null
  // Pairing form: a primary converts itself, an unpaired replica (chosen at
  // creation) connects to its primary for the first time.
  const pairing = isAdmin && (state?.role === 'primary' || (state?.role === 'replica' && !link))
  const pairingTitle = state?.role === 'replica' ? t('sitePairPrimary') : t('siteBecomeReplica')
  const pairingHint = state?.role === 'replica' ? t('sitePairPrimaryHint') : t('siteBecomeReplicaHint')

  return (
    <div className="site-section">
      {loadError && <p className="setting-note" role="alert">{loadError}</p>}
      <section className="settings-card glass-panel">
        <h3>{t('siteTab')}</h3>
        <div className="site-role-head">
          {state === null ? (
            <StatusText tone="neutral">{loadError ? t('statusUnknown') : t('loading')}</StatusText>
          ) : (
            <>
              <StatusText tone={state.role === 'replica' ? 'warning' : 'positive'}>
                {state.role === 'replica' ? t('siteRoleReplica') : t('siteRolePrimary')}
              </StatusText>
              <p className="site-role-hint">
                {state.role === 'replica' ? t('siteRoleReplicaHint') : t('siteRolePrimaryHint')}
              </p>
            </>
          )}
        </div>
        {!isAdmin && <p className="setting-note">{t('siteAdminOnly')}</p>}
      </section>

      {state?.role === 'replica' && link && (
        <section className="settings-card glass-panel">
          <h3>{t('sitePrimaryHeading')}</h3>
          <dl className="system-facts">
            <div><dt>{t('sitePrimaryAddressLabel')}</dt><dd><code>{link.primary_url}</code></dd></div>
            <div><dt>{t('sitePrimaryName')}</dt><dd>{link.primary_name || '—'}</dd></div>
            <div><dt>{t('siteLastSync')}</dt><dd>{link.last_sync_at ? formatRequestDateTime(link.last_sync_at, locale) : t('siteNeverSynced')}</dd></div>
            <div><dt>{t('siteSyncedVersion')}</dt><dd>{link.last_sync_version}</dd></div>
            <div><dt>{t('siteSyncCount')}</dt><dd>{link.sync_count}</dd></div>
            <div><dt>{t('siteSyncProblem')}</dt><dd>{link.last_sync_error ? syncErrorText(link.last_sync_error) : '—'}</dd></div>
            <div><dt>{t('siteBackfillCount')}</dt><dd>{link.backfill_count}</dd></div>
            <div><dt>{t('siteBackfillThrough')}</dt><dd>{link.backfill_through ? formatRequestDateTime(link.backfill_through, locale) : '—'}</dd></div>
          </dl>
          <p className="setting-note">{t('siteBackfillHint')}</p>
          {isAdmin && (
            <button type="button" className="button secondary site-action" onClick={() => void syncNow()} disabled={busy}>
              {busy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
              {t('siteSyncNow')}
            </button>
          )}
          {syncPhase && siteSyncPhaseKey(syncPhase) && (
            <p className="setting-note" role="status">
              {t(siteSyncPhaseKey(syncPhase) ?? 'siteSyncPhaseBackfill')}
            </p>
          )}
        </section>
      )}

      {state?.role === 'primary' && isAdmin && (
        <>
          <section className="settings-card glass-panel">
            <h3>{t('sitePairings')}<InfoTip text={t('sitePairingsHint')} /></h3>
            {issued && (
              <div className="site-token" role="status">
                <div className="site-token-head">
                  <strong>{t('sitePairingTokenTitle', { name: issued.name })}</strong>
                  <button type="button" className="button secondary" onClick={() => void copyToken()} disabled={copied}>
                    <Copy size={15} />{copied ? t('copied') : t('siteCopyToken')}
                  </button>
                </div>
                <code>{issued.token}</code>
                <p className="setting-note">{t('sitePairingTokenHint')}</p>
              </div>
            )}
            <ul className="site-pairing-list">
              {(state.pairings ?? []).map((pairing) => (
                <li key={pairing.id} className="site-pairing-row">
                  <div>
                    <strong>{pairing.name}</strong>
                    <span className="site-pairing-meta">
                      {t('sitePairingCreated')} {formatRequestDateTime(pairing.created_at, locale)}
                      {' · '}{t('sitePairingLastSeen')} {pairing.last_seen_at ? `${formatRequestDateTime(pairing.last_seen_at, locale)}${pairing.last_ip ? ` (${pairing.last_ip})` : ''}` : t('siteNeverSeen')}
                    </span>
                  </div>
                  <button type="button" className="button secondary danger-icon" onClick={() => setRevoking(pairing)}>
                    {t('siteRevokePairing')}
                  </button>
                </li>
              ))}
              {(state.pairings ?? []).length === 0 && <li className="site-pairing-empty">{t('siteNoPairings')}</li>}
            </ul>
            <div className="site-pairing-form">
              <Field
                label={t('sitePairingName')}
                value={pairingName}
                onChange={setPairingName}
                placeholder={t('sitePairingNamePlaceholder')}
              />
              <button type="button" className="button primary" onClick={() => void createPairing()} disabled={busy || !pairingName.trim()}>
                {busy ? <LoaderCircle className="spin" size={16} /> : null}
                {t('siteCreatePairing')}
              </button>
            </div>
          </section>
        </>
      )}

      {pairing && (
        <section className="settings-card glass-panel">
          <h3>{pairingTitle}<InfoTip text={pairingHint} /></h3>
          <div className="site-pair-form">
            <Field label={t('sitePrimaryAddress')} value={primaryUrl} onChange={setPrimaryUrl} placeholder="https://sepia.example.com" autoComplete="off" />
            <Field label={t('sitePairingToken')} value={token} onChange={setToken} placeholder="sepia_replica_…" autoComplete="off" />
            <button type="button" className="button primary" onClick={() => void pair(false)} disabled={busy || !primaryUrl.trim() || !token.trim()}>
              {busy ? <LoaderCircle className="spin" size={16} /> : null}
              {t('siteConnectPrimary')}
            </button>
          </div>
        </section>
      )}

      {state?.role === 'replica' && isAdmin && link && (
        <section className="settings-card glass-panel">
          <h3>{t('sitePromote')}<InfoTip text={t('sitePromoteHint')} /></h3>
          <button type="button" className="button secondary danger-icon site-action" onClick={() => setPromoteOpen(true)} disabled={busy}>
            {t('sitePromoteConfirm')}
          </button>
        </section>
      )}

      {confirming && (
        <Modal
          open
          onClose={() => setConfirming(null)}
          title={t('sitePairConfirmTitle')}
          description={t('sitePairConfirmDescription', {
            local: confirming.comparison.local_providers,
            primary: confirming.comparison.primary_providers,
          })}
        >
          <table className="site-comparison">
            <caption>{t('siteComparison')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('siteComparison')}</th>
                <th scope="col">{t('siteThisGateway')}</th>
                <th scope="col">{t('siteRolePrimary')}</th>
              </tr>
            </thead>
            <tbody>
              {comparisonRows(confirming.comparison).map((row) => (
                <tr key={row.key}>
                  <th scope="row">{t(row.key)}</th>
                  <td>{row.local}</td>
                  <td>{row.primary}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="setting-note">{t('sitePairConfirmHint')}</p>
          <form onSubmit={(event) => { event.preventDefault(); void pair(true) }}>
            <DialogActions onClose={() => setConfirming(null)} label={t('sitePairConfirmContinue')} disabled={busy} />
          </form>
        </Modal>
      )}

      {revoking && (
        <Modal
          open
          onClose={() => setRevoking(null)}
          title={t('siteRevokePairingTitle', { name: revoking.name })}
          description={t('siteRevokePairingDescription')}
        >
          <form onSubmit={(event) => { event.preventDefault(); void revoke() }}>
            <DialogActions onClose={() => setRevoking(null)} label={t('siteRevokePairingConfirm')} danger disabled={busy} />
          </form>
        </Modal>
      )}

      {promoteOpen && link && (
        <Modal
          open
          onClose={() => setPromoteOpen(false)}
          title={t('sitePromoteTitle')}
          description={t('sitePromoteDescription', { primary: link.primary_url })}
        >
          <form onSubmit={(event) => { event.preventDefault(); void promote() }}>
            <DialogActions onClose={() => setPromoteOpen(false)} label={t('sitePromoteConfirm')} danger disabled={busy} />
          </form>
        </Modal>
      )}
    </div>
  )
}
