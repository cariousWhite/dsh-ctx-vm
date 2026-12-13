// The Client half runs on a *restricted* Cordis context: `get`, `on`, `provide`
// and `effect`, plus the services the module declares in its own `inject` array.
// There is no `ctx.inject`.
//
// That restriction is silent: a bundle that calls `ctx.inject` throws inside
// `apply()`, the module still appears in the boot graph and in the client bundle
// list, and every registration below the throw simply never happens. That is
// exactly how the composer dock and the bundle-config page went missing while
// nothing failed loudly.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

/** React, cut down to what a registration path may touch. */
function fakeReact() {
  return {
    createElement: (...args) => ({ args }),
    Fragment: 'Fragment',
    useCallback: (fn) => fn,
    useEffect: () => {},
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
}

/** Load the bundle and hand back its module spec. */
function loadBundle() {
  let registered
  const window = { __ModuleLoader__: { load: (spec) => { registered = spec } } }
  // eslint-disable-next-line no-new-func
  new Function('window', readFileSync(join(root, 'client.js'), 'utf8'))(window)
  assert.equal(registered?.id, 'dsh-ctx-vm', 'the factory id must equal the package name')
  return registered.factory((name) => {
    if (name === 'react') return fakeReact()
    throw new Error(`unexpected client module: ${name}`)
  })
}

test('the client half registers through a restricted context', () => {
  const module = loadBundle()
  const registered = []
  const asked = []
  const ctx = {
    get: (name) => { asked.push(name); return undefined },
    on: () => () => {},
    provide: () => () => {},
    effect: (callback) => { callback(); return () => {} },
    slots: {
      inject: (key, callback) => { registered.push(`inject:${key}`); callback() },
      register: (spec) => {
        registered.push(`register:${spec.name}:${spec.id ?? spec.key}`)
        return () => {}
      },
    },
  }

  assert.equal(typeof module.apply, 'function')
  module.apply(ctx)

  assert.deepEqual(module.inject, ['slots'], 'slots is the only hard dependency')
  assert.deepEqual(registered, [
    'inject:plugins.bundle.config',
    'register:plugins.bundle.config:dsh-ctx-vm',
    'inject:conversation.composer.dock',
    'register:conversation.composer.dock:dsh-ctx-vm',
  ])
  // The optional service is asked for by name, not injected: `ctx.inject` does
  // not exist here, and reaching for it is what blanked every registration.
  assert.deepEqual(asked, ['configForms'])
})

test('the composer dock entry is a component, not a bare string', () => {
  const module = loadBundle()
  let component
  module.apply({
    get: () => undefined,
    on: () => () => {},
    provide: () => () => {},
    effect: () => () => {},
    slots: {
      inject: (_key, callback) => callback(),
      register: (spec, value) => { if (spec.name === 'conversation.composer.dock') component = value; return () => {} },
    },
  })
  assert.equal(typeof component, 'function')
})
