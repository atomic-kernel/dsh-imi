import assert from 'node:assert/strict'
import test from 'node:test'

import { bindCoreInput, imi_core_input } from '../src/port.mjs'

function makeLogger() {
  const warnings = []
  return {
    warnings,
    logger: { warn: (message) => warnings.push(String(message)) },
  }
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}

test('bound handler receives text once; unbind stops dispatch with a warning', async () => {
  const { warnings, logger } = makeLogger()
  const seen = []
  const unbind = bindCoreInput((text) => { seen.push(text) }, logger)

  const result = imi_core_input('hello')
  assert.equal(typeof result?.then, 'function')
  await result
  assert.deepEqual(seen, ['hello'])

  unbind()
  await imi_core_input('after')
  assert.deepEqual(seen, ['hello'])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /before bind\/after unbind/)
})

test('non-string input warns and is not delivered', async () => {
  const { warnings, logger } = makeLogger()
  const seen = []
  const unbind = bindCoreInput((text) => { seen.push(text) }, logger)
  try {
    for (const value of [undefined, null, 7, {}, ['x'], true]) {
      await imi_core_input(value)
    }
    assert.deepEqual(seen, [])
    assert.equal(warnings.length, 6)
    assert.match(warnings[0], /expects a string/)
  } finally {
    unbind()
  }
})

test('sync handler throws are logged, never rethrown', async () => {
  const { warnings, logger } = makeLogger()
  const unbind = bindCoreInput(() => { throw new Error('sync boom') }, logger)
  try {
    await imi_core_input('x')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /core input failed: sync boom/)
  } finally {
    unbind()
  }
})

test('async handler rejection is logged, never unhandled', async () => {
  const { warnings, logger } = makeLogger()
  const unbind = bindCoreInput(async () => { throw new Error('async boom') }, logger)
  try {
    await imi_core_input('x')
    await tick()
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /core input failed: async boom/)
  } finally {
    unbind()
  }
})

test('resolved handler promises do not warn', async () => {
  const { warnings, logger } = makeLogger()
  const unbind = bindCoreInput(async () => 'ok', logger)
  try {
    await imi_core_input('x')
    await tick()
    assert.equal(warnings.length, 0)
  } finally {
    unbind()
  }
})

test('bind is single-shot; unbind is idempotent and re-bindable', () => {
  const { logger } = makeLogger()
  const unbind = bindCoreInput(() => {}, logger)
  try {
    assert.throws(() => bindCoreInput(() => {}, logger), /core input already bound/)
  } finally {
    unbind()
  }
  unbind()
  unbind()
  const unbindAgain = bindCoreInput(() => {}, logger)
  unbindAgain()
})

test('a throwing logger never reaches the backend', async () => {
  const unbind = bindCoreInput(() => {}, { warn: () => { throw new Error('logger broke') } })
  try {
    await assert.doesNotReject(() => imi_core_input(42))
  } finally {
    unbind()
  }
  await assert.doesNotReject(() => imi_core_input('after unbind'))
})
