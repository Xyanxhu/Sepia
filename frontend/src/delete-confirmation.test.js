import assert from 'node:assert/strict'
import test from 'node:test'
import { act } from 'react'
import { ApiError } from './api.ts'
import { translations } from './i18n.ts'
import { mountView, submit } from './test-view.js'

const cases = [
  ['ModelGroupsDialog', 'default', 'model-groups/11', 'modelGroupDeleteWarning', 'Small'],
  ['AiPoolSection', 'AiPoolSection', 'ai/pool/12', 'aiServiceDeleteWarning', 'Local'],
  ['UserSecurity', 'PasskeySection', 'passkeys/13', 'passkeyDeleteWarning', 'Device'],
  ['ProxyPoolSection', 'ProxyPoolSection', 'proxy-pools/14', 'proxyPoolDeleteWarning', 'East'],
  ['ProxyPoolSection', 'ProxyPoolSection', 'proxy-pools/14/entries/15', 'proxyEntryDeleteWarning', 'node.example'],
  ['ProxyPoolSection', 'ProxyPoolSection', 'proxy-pools/14/subscriptions/16', 'proxySubscriptionDeleteWarning', 'feed.example'],
]

test('the model group warning identifies the client key policies that block deletion', () => {
  const [en, zh, ja] = translations.modelGroupDeleteWarning
  assert.match(en, /cannot be deleted.*client key polic/i)
  assert.match(zh, /客户端密钥策略.*无法删除/)
  assert.match(ja, /クライアントキーポリシー.*削除できません/)
})

for (const [file, component, path, warning, name] of cases) {
  test(path + ' requires confirmation, locks the target and allows retry', async t => {
    const rows = {
      'ai/pool': { services: [{ id: 12, name: 'Local' }] },
      passkeys: { passkeys: [{ id: 13, name: 'Device' }] },
      'proxy-pools': [{ id: 14, name: 'East' }, { id: 17, name: 'West' }],
      'proxy-pools/14/entries': [{ id: 15, scheme: 'http', host: 'node.example', port: 80 }],
      'proxy-pools/14/health': {},
      'proxy-pools/14/subscriptions': [{ id: 16, pool_id: 14, url_masked: 'feed.example' }],
    }
    let reads = 0
    const writes = []
    const notices = []
    const workspace = {
      modelGroups: [{ id: 11, name: 'Small', members: [] }, { id: 18, name: 'West', members: [] }], providers: [], routes: [],
      run: async operation => { await operation(); reads++ },
      notify: message => notices.push(message),
    }
    const api = (url, options) => {
      if (!options?.method) { reads++; return Promise.resolve(rows[url.slice(8)]) }
      const pending = Promise.withResolvers()
      writes.push({ url, method: options.method, ...pending })
      return pending.promise
    }
    const { all, render } = await mountView(t, './components/' + file + '.tsx', component, workspace, api)
    if (path.startsWith('proxy-pools/14/')) {
      await act(async () => all('button').find(b => b['aria-expanded'] === false).onClick())
    }
    const buttons = () => all('button').filter(b => b.className?.includes('danger-icon'))
    const button = () => buttons().find(b => b['aria-label'].includes(name))
    const modal = () => all('Modal').find(m => m.open && m.title.includes(name))
    const before = reads
    await act(() => { button().onClick() })
    assert.equal(writes.length, 0)
    assert.ok(modal().description.includes(translations[warning][0]))
    const oldForm = all('form', modal().children)[0]
    await act(() => modal().onClose()) // Headless UI Escape / outside click
    assert.equal(modal(), undefined)
    if (path.startsWith('proxy-pools/') || path === 'model-groups/11') {
      await act(() => { buttons().at(-1).onClick() })
      const other = all('Modal').find(m => m.open && m.title.includes('West'))
      await act(() => { submit(oldForm) })
      assert.equal(writes.length, 0)
      await act(() => other.onClose())
    }
    await act(() => { button().onClick() })
    await act(() => all('DialogActions', modal().children)[0].onClose())
    await act(() => { button().onClick() })
    await act(() => { submit(oldForm) })
    assert.equal(writes.length, 0)
    for (const [index, language] of ['简体中文', '日本語'].entries()) {
      workspace.language = language
      await render()
      assert.ok(modal().description.includes(translations[warning][index + 1]))
      const form = all('form', modal().children)[0]
      await act(() => { submit(form); submit(form) })
      assert.equal(writes.length, index + 1)
      assert.equal(writes[index].url, '/api/v1/' + path)
      assert.equal(writes[index].method, 'DELETE')
      assert.ok(buttons().every(b => b.disabled))
      assert.ok(all('DialogActions', modal().children)[0].disabled)
      await act(() => { modal().onClose(); buttons().at(-1).onClick() })
      assert.ok(modal())
      await act(async () => writes[index].reject(index ? new TypeError() : new ApiError('', 409)))
      assert.ok(all('p', modal().children).some(p => p.role === 'alert'))
      // A refused delete changes nothing. The AI pool re-reads after a lost
      // reply, in case the delete committed; the other sections do not.
      assert.equal(reads, before + (index && path === 'ai/pool/12' ? 1 : 0))
      assert.equal(notices.length, 0)
    }
    if (path === 'ai/pool/12') {
      // The re-read replaced the row, so the dialog held for the old one is retired;
      // deleting again starts from the row the list shows now.
      await act(() => { modal().onClose() })
      await act(() => { button().onClick() })
    }
    await act(() => { submit(all('form', modal().children)[0]) })
    await act(async () => writes[2].resolve())
    assert.equal(modal(), undefined)
    assert.ok(reads > before)
    assert.equal(notices.length, 1)
    assert.ok(buttons().every(b => !b.disabled))
  })
}
