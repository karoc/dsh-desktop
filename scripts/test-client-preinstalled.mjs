// Contract test: @dsh-desktop/client-preinstalled (plugins.item card).
//
// The client plugin runs inside dsh's browser module loader, so this test
// executes its classic-script bundle with a fake window/require and asserts:
//   - the module registers a `plugins.item` card (id/order/label/locale),
//   - its inject face exposes listBundles(),
//   - listBundles() unwraps the remote result envelope ({ ok, value }) and
//     degrades to [] on a missing service or a failed call.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SRC = new URL('../plugins/dsh-client-preinstalled/client.js', import.meta.url)
let loaded
const fakeWindow = { __ModuleLoader__: { load: (m) => { loaded = m } } }
const fakeRequire = (id) => {
  if (id !== 'react') throw new Error(`unexpected require(${id})`)
  return {
    createElement: () => null,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
  }
}
const run = (source) => new Function('window', 'require', source)(fakeWindow, fakeRequire)
run(readFileSync(SRC, 'utf8'))
assert.equal(loaded.id, '@dsh-desktop/client-preinstalled')
const mod = loaded.factory(fakeRequire)
assert.equal(mod.name, 'desktop-preinstalled')
assert.deepEqual(mod.inject, ['slots', 'locale', 'remote', 'remote.pluginManager'])

const registered = []
const locales = []
const effects = []
const t = (key) => `t:${key}`
const makeCtx = (remote) => ({
  locale: { bind: () => t, register: (ns, dict) => { locales.push({ ns, dict }) } },
  slots: {
    inject: (name, fn) => fn(),
    register: (options, component) => { registered.push({ options, component }); return () => {} },
  },
  effect: (fn) => { effects.push(fn()); return () => {} },
  remote,
  get: (name) => (name === 'remote' ? remote : undefined),
})

const calls = []
const remote = {
  pluginManager: {
    listBundles: () => { calls.push('listBundles'); return Promise.resolve({ ok: true, value: [{ name: 'dsh-kanban', version: '0.2.15' }] }) },
  },
}
mod.apply(makeCtx(remote))
assert.equal(registered.length, 1)
const { options } = registered[0]
assert.equal(options.name, 'plugins.item')
assert.equal(options.id, 'desktop-preinstalled')
assert.equal(options.order, 5)
assert.equal(options.locale, 'desktop.preinstalled')
assert.equal(options.label(), 't:title')
assert.equal(locales.length, 1)
assert.equal(locales[0].ns, 'desktop.preinstalled')
assert.ok(locales[0].dict.zh && locales[0].dict.en)

const face = options.inject()
assert.equal(typeof face.listBundles, 'function')
assert.deepEqual(await face.listBundles(), [{ name: 'dsh-kanban', version: '0.2.15' }])
assert.equal(calls.length, 1)

// Failed envelope and missing service must both degrade to [] (the card then
// renders the static labels without versions instead of crashing the slot).
const failed = makeCtx({ pluginManager: { listBundles: () => Promise.resolve({ ok: false }) } })
registered.length = 0
mod.apply(failed)
assert.deepEqual(await registered[0].options.inject().listBundles(), [])
const missing = makeCtx(undefined)
registered.length = 0
mod.apply(missing)
assert.deepEqual(await registered[0].options.inject().listBundles(), [])

console.log('PASS: client-preinstalled（plugins.item 契约 + listBundles 降级）')