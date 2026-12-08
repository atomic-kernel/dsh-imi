import test from 'node:test'
import assert from 'node:assert/strict'

import { loadSdk, sdkDomain } from '../src/sdk.mjs'

test('sdk: lazy loader reports the package and install hint when missing', async () => {
  await assert.rejects(
    loadSdk(async () => {
      throw new Error('MODULE_NOT_FOUND')
    }),
    (error) => {
      assert.match(error.message, /@larksuiteoapi\/node-sdk/)
      assert.match(error.message, /npm install/)
      return true
    },
  )
})

test('sdk: lazy loader returns the injected module without importing the real one', async () => {
  const fake = { Client: class {}, Domain: { Feishu: 'feishu', Lark: 'lark' } }
  const seen = []
  const loaded = await loadSdk(async (specifier) => {
    seen.push(specifier)
    return fake
  })
  assert.equal(loaded, fake)
  assert.deepEqual(seen, ['@larksuiteoapi/node-sdk'])
})

test('sdk: domain mapping supports feishu and lark and fails clearly', () => {
  const sdk = { Domain: { Feishu: 'feishu-domain', Lark: 'lark-domain' } }
  assert.equal(sdkDomain(sdk, 'feishu'), 'feishu-domain')
  assert.equal(sdkDomain(sdk, 'lark'), 'lark-domain')
  assert.throws(() => sdkDomain({}, 'feishu'), /Domain\.Feishu/)
  assert.throws(() => sdkDomain({}, 'lark'), /Domain\.Lark/)
})
