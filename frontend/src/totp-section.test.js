import assert from 'node:assert/strict'
import test from 'node:test'
import { act } from 'react'
import { apiClient } from './api.ts'
import { translations } from './i18n.ts'
import { mountView } from './test-view.js'

async function mountTotp(t, api) {
  const notices = []
  const workspace = {
    settings: { requireTotpForKeyCopy: false },
    run: operation => operation(),
    setSettings: update => { workspace.settings = update(workspace.settings) },
    notify: message => notices.push(message),
  }
  const { all } = await mountView(t, './components/UserSecurity.tsx', 'TotpSection', workspace, api)
  return {
    notices,
    alerts: () => all('p').filter(p => p.role === 'alert').map(p => p.children),
    enabled: () => all('strong').some(node => node.children === translations.totpEnabled[0]),
    toggle: () => act(async () => all('Toggle')[0].onChange()),
    submit: async value => {
      await act(() => all('input')[0].onChange({ target: { value } }))
      const button = all('button')[0]
      assert.equal(button.disabled, false)
      await act(async () => button.onClick())
    },
  }
}

test('changing the copy requirement does not erase an enrollment failure', async t => {
  let started = false
  const ui = await mountTotp(t, async path => {
    if (path === '/api/v1/auth/totp') return { enabled: false }
    if (path === '/api/v1/auth/totp/start') {
      if (!started) { started = true; throw new Error('start failed') }
      return { secret: 'fixture' }
    }
    if (path === '/api/v1/auth/totp/confirm') throw new Error('confirmation failed')
    if (path === '/api/v1/settings') return {}
    assert.fail(path)
  })
  await ui.submit('fixture')
  assert.deepEqual(ui.alerts(), ['start failed'])
  await ui.submit('fixture')
  assert.deepEqual(ui.alerts(), [])
  await ui.submit('000000')
  assert.deepEqual(ui.alerts(), ['confirmation failed'])
  assert.equal(ui.enabled(), false)
  await ui.toggle()
  assert.deepEqual(ui.alerts(), ['confirmation failed'])
  assert.deepEqual(ui.notices, [translations.settingsSaved[0]])
})

test('a failed status read stays visible after a copy setting change', async t => {
  const ui = await mountTotp(t, async path => {
    if (path === '/api/v1/settings') return {}
    throw new Error('status unavailable')
  })
  assert.deepEqual(ui.alerts(), ['status unavailable'])
  await ui.toggle()
  assert.deepEqual(ui.alerts(), ['status unavailable'])
  assert.equal(ui.enabled(), false)
})

test('a missing status does not silently hide the enrollment form', async t => {
  const ui = await mountTotp(t, async () => ({}))
  assert.deepEqual(ui.alerts(), [translations.totpStatusUnavailable[0]])
  assert.equal(ui.enabled(), false)
})

test('a missing setup key shows an error and leaves start available for retry', async t => {
  const starts = [{}, { secret: 'fixture' }]
  const ui = await mountTotp(t, async path => path === '/api/v1/auth/totp' ? { enabled: false } : starts.shift())
  await ui.submit('fixture')
  assert.deepEqual(ui.alerts(), [translations.totpStartFailed[0]])
  await ui.submit('fixture')
  assert.deepEqual(ui.alerts(), [])
  assert.equal(ui.enabled(), false)
})

test('only an explicit enrollment confirmation clears the form and announces success', async t => {
  const confirmations = [{ enabled: false }, {}, { enabled: true }]
  const ui = await mountTotp(t, async path => {
    if (path === '/api/v1/auth/totp') return { enabled: false }
    if (path === '/api/v1/auth/totp/start') return { secret: 'fixture' }
    if (path === '/api/v1/auth/totp/confirm') return confirmations.shift()
    assert.fail(path)
  })
  await ui.submit('fixture')
  for (const code of ['000000', '111111']) {
    await ui.submit(code)
    assert.deepEqual(ui.notices, [])
    assert.deepEqual(ui.alerts(), [translations.totpNotConfirmed[0]])
    assert.equal(ui.enabled(), false)
  }
  await ui.submit('222222')
  assert.deepEqual(ui.alerts(), [])
  assert.equal(ui.enabled(), true)
  assert.deepEqual(ui.notices, [translations.totpEnabled[0]])
})

test('an empty gateway error cannot leave enrollment failures invisible', async t => {
  let started = false
  const ui = await mountTotp(t, apiClient(async path => {
    if (path === '/api/v1/auth/totp') return Response.json({ enabled: false })
    if (path === '/api/v1/auth/totp/start') {
      if (started) return Response.json({ secret: 'fixture' })
      started = true
    }
    return Response.json({ error: { message: '   ' } }, { status: 502 })
  }))
  await ui.submit('fixture')
  assert.deepEqual(ui.alerts(), [translations.totpStartFailed[0]])
  await ui.submit('fixture')
  await ui.submit('000000')
  assert.deepEqual(ui.alerts(), [translations.totpNotConfirmed[0]])
  assert.equal(ui.enabled(), false)
  assert.deepEqual(ui.notices, [])
})

test('status and copy failures without a message have independent visible alerts', async t => {
  const ui = await mountTotp(t, async () => { throw new Error() })
  await ui.toggle()
  assert.deepEqual(ui.alerts(), [translations.totpCopyRequirementFailed[0], translations.totpStatusUnavailable[0]])
  assert.equal(ui.enabled(), false)
})

test('a copy requirement error is visible even when TOTP is already enabled', async t => {
  const ui = await mountTotp(t, async path => {
    if (path === '/api/v1/auth/totp') return { enabled: true }
    throw new Error('setting failed')
  })
  await ui.toggle()
  assert.deepEqual(ui.alerts(), ['setting failed'])
  assert.equal(ui.enabled(), true)
  assert.deepEqual(ui.notices, [])
})
