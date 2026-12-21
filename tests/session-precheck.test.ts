import test from 'node:test'
import assert from 'node:assert/strict'

import { precheckResumable } from '../dist/src/session/precheck.js'
import type { PersistenceLike } from '../src/session/precheck.js'

function persistenceWith(open: PersistenceLike['open']): PersistenceLike {
  return { open }
}

test('precheck opens write and immediately closes on success', async () => {
  const calls: unknown[][] = []
  const result = await precheckResumable(persistenceWith(async (id, access) => {
    calls.push(['open', id, access])
    return { close: async () => { calls.push(['close']) } } // 块体：close 合同是 Promise<void>
  }), 's1')
  assert.deepEqual(result, { code: 'ok' })
  assert.deepEqual(calls, [['open', 's1', 'write'], ['close']])
})

test('precheck maps NotFound/AlreadyOwned by error name without stat/agents.get', async () => {
  const notFound = Object.assign(new Error('missing'), { name: 'SessionPersistenceNotFoundError' })
  const owned = Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError' })
  assert.deepEqual(await precheckResumable(persistenceWith(async () => { throw notFound }), 's1'), {
    code: 'not-found', arg: 's1',
  })
  assert.deepEqual(await precheckResumable(persistenceWith(async () => { throw owned }), 's1'), {
    code: 'occupied', id: 's1',
  })
})

test('precheck maps other open/close errors to precheck-failed and logs', async () => {
  const warnings: string[] = []
  const logger = { warn: (message: string) => warnings.push(message) }
  const broken = Object.assign(new Error('corrupt'), { name: 'SessionPersistenceCorruptionError' })
  assert.deepEqual(await precheckResumable(
    persistenceWith(async () => { throw broken }), 's1', { logger },
  ), { code: 'precheck-failed', reason: 'corrupt' })
  assert.equal(warnings.length, 1)

  const closeBroken = await precheckResumable(persistenceWith(async () => ({
    close: async () => { throw new Error('close failed') },
  })), 's2', { logger })
  assert.deepEqual(closeBroken, { code: 'precheck-failed', reason: 'close failed' })
  assert.equal(warnings.length, 2)
})
