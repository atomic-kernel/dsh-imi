import assert from 'node:assert/strict'
import test from 'node:test'

import { assertBackendModule, knownBackends, loadBackend } from '../dist/src/backends.js'
import type { BackendModule } from '../src/backends.js'

const backend: BackendModule = {
  imi_backend_start: async () => {},
  imi_backend_stop: async () => {},
  imi_backend_send: async () => true,
}

test('knownBackends contains the built-in backend short names', () => {
  assert.deepEqual(knownBackends(), [
    'fake-tui', 'qq', 'wechat', 'telegram', 'feishu',
    'wecom', 'dingtalk', 'discord', 'slack', 'whatsapp', 'manual',
  ])
})

test('loadBackend uses the static map and injected importer', async () => {
  const imported: string[] = []
  const module = await loadBackend('fake-tui', async (url) => {
    imported.push(url)
    return backend
  })
  assert.equal(module, backend)
  assert.equal(imported.length, 1)
  assert.match(imported[0], /backends\/fake-tui\/src\/index\.js$/)
})

test('unknown short names fail without importing anything', async () => {
  let imported = false
  for (const name of ['nope', '__proto__', 'constructor', 'hasOwnProperty', '', 7, undefined, null]) {
    await assert.rejects(
      // @ts-expect-error 故意传非法名称（类型是 string），验证 unknown backend 的 fail-fast
      loadBackend(name, async () => { imported = true; return backend }),
      /unknown backend/,
    )
  }
  assert.equal(imported, false)
  await assert.rejects(
    loadBackend('nope', async () => backend),
    /known: fake-tui, qq, wechat, telegram, feishu, wecom, dingtalk, discord, slack, whatsapp, manual/,
  )
})

test('import failure is wrapped with the backend name and cause', async () => {
  const cause = new Error('boom')
  await assert.rejects(
    loadBackend('fake-tui', async () => { throw cause }),
    (error) => {
      assert.ok(error instanceof Error) // 包装错误必是 Error
      assert.match(error.message, /cannot load backend "fake-tui"/)
      assert.equal(error.cause, cause)
      return true
    },
  )
})

test('missing contract exports are rejected', async () => {
  const partial = { imi_backend_start: async () => {}, imi_backend_stop: async () => {} }
  // @ts-expect-error 故意传缺 imi_backend_send 的模块，验证合同校验 fail-fast
  await assert.rejects(loadBackend('fake-tui', async () => partial), /missing export imi_backend_send/)
  // @ts-expect-error 故意传空对象，验证合同校验 fail-fast
  assert.throws(() => assertBackendModule({}, 'fake-tui'), /missing export imi_backend_start/)
  // @ts-expect-error 故意传 null，验证合同校验 fail-fast
  assert.throws(() => assertBackendModule(null, 'fake-tui'), /missing export imi_backend_start/)
})

test('assertBackendModule returns the module unchanged', () => {
  assert.equal(assertBackendModule(backend, 'fake-tui'), backend)
})

test('qq and wechat backends load with the contract exports', async () => {
  for (const name of ['qq', 'wechat']) {
    const module = await loadBackend(name)
    assert.equal(typeof module.imi_backend_start, 'function', `${name} start`)
    assert.equal(typeof module.imi_backend_stop, 'function', `${name} stop`)
    assert.equal(typeof module.imi_backend_send, 'function', `${name} send`)
  }
})

test('backends load without their runtime SDKs installed', async () => {
  for (const name of ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'slack', 'whatsapp']) {
    const module = await loadBackend(name)
    assert.equal(typeof module.imi_backend_start, 'function', `${name} start`)
    assert.equal(typeof module.imi_backend_stop, 'function', `${name} stop`)
    assert.equal(typeof module.imi_backend_send, 'function', `${name} send`)
  }
})
