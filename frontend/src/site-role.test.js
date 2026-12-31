import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { apiClient, ApiError } from './api.ts'
import { translations } from './i18n.ts'
import { createPoll } from './polling.ts'
import * as site from './site.ts'
import { translate } from './translation.ts'

// Expose the actual handlers before rendering JSX so we can await the writes
// and run the component's effect cleanup without a browser.
const source = readFileSync(new URL('./components/SiteSection.tsx', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source.replace('  const link = state?.link ?? null', '  return { pair, promote, syncNow }'), {
  fileName: 'SiteSection.tsx',
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
})

function mount(syncApi) {
  const write = Promise.withResolvers()
  const calls = { checks: 0, reads: 0, notices: 0, updates: 0 }
  const notices = []
  let unmount
  const checkGateway = async () => { calls.checks++ }
  const modules = {
    react: {
      useRef: current => ({ current }),
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => { calls.updates++ }],
      useEffect: effect => { unmount = effect() },
    },
    '../workspace': {
      useWorkspace: () => ({ recheckSession: checkGateway, notify: text => { calls.notices++; notices.push(text) } }),
      useTranslation: () => (key, values) => translate(translations, '简体中文', key, values),
      useLocale: () => 'en',
    },
    '../site': { ...site, normalizePrimaryUrl: () => true, normalizePairingToken: () => true },
    '../polling': { createPoll },
    '../api': {
      ApiError,
      api: (url, options) => {
        if (url === '/api/v1/site/sync') return syncApi(url, options)
        if (options.method) return write.promise
        calls.reads++
        return Promise.resolve({})
      },
    },
  }
  const exports = {}
  const window = { setInterval() {}, clearInterval() {}, setTimeout: callback => callback() }
  runInNewContext(outputText, { exports, require: id => modules[id] ?? {}, window, Error })
  const actions = exports.SiteSection({ isAdmin: true })
  return { actions, calls, write, unmount, notices }
}

for (const blocked of ['POST', 'GET']) {
  test(`manual sync translates a maintenance refusal on ${blocked}`, async () => {
    const methods = []
    const { actions, notices } = mount(apiClient(async (_url, { method = 'GET' }) => {
      methods.push(method)
      if (method !== blocked) return Response.json({ phase: 'backfill' }, { status: 202 })
      return Response.json({ error: { message: 'database maintenance in progress', code: 'maintenance_busy' } }, { status: 503 })
    }))
    await actions.syncNow()
    assert.deepEqual(methods, blocked === 'POST' ? ['POST'] : ['POST', 'GET'])
    assert.deepEqual(notices, ['数据库维护中，请稍后重试。'])
  })
}

test('manual sync does not treat unrelated 503s as maintenance', async () => {
  const { actions, notices } = mount(apiClient(async () => Response.json({ error: { message: 'offline' } }, { status: 503 })))
  await actions.syncNow()
  assert.deepEqual(notices, ['offline'])
})

test('manual sync still reports a job skipped during maintenance', async () => {
  const { actions, notices } = mount(apiClient(async () => Response.json({ phase: 'failed', result: null, error: 'maintenance_busy' })))
  await actions.syncNow()
  assert.deepEqual(notices, ['同步未完成。 数据库维护期间已跳过同步，请稍后重试。'])
})

for (const action of ['pair', 'promote']) {
  const outcomes = action === 'pair' ? ['paired', 'confirm', 'failed'] : ['promoted', 'failed']
  for (const outcome of outcomes) {
    test(`${action} resolving after leaving the site tab (${outcome})`, async () => {
      const { actions, calls, write, unmount } = mount()
      const done = actions[action](true)
      unmount()
      const before = { ...calls }
      if (outcome === 'failed') write.reject(new Error('write failed'))
      else write.resolve({ status: outcome })
      await done
      const checks = outcome === 'paired' || outcome === 'promoted' ? 1 : 0
      assert.deepEqual(before, { checks: 0, reads: 1, notices: 0, updates: 1 })
      assert.deepEqual(calls, { ...before, checks })
    })
  }
}
