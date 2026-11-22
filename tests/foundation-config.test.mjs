import assert from 'node:assert/strict'
import test from 'node:test'

import { parseConfig } from '../src/config.mjs'

function expectInvalid(raw, pattern) {
  assert.throws(() => parseConfig(raw), (error) => {
    assert.match(error.message, pattern)
    return true
  })
}

test('parseConfig applies core defaults and keeps raw untouched', () => {
  const input = { backend: 'fake-tui', server: '127.0.0.1:1', allowedUsers: [] }
  const { raw, core } = parseConfig(input)

  assert.deepEqual(core, {
    backend: 'fake-tui',
    toolSettleDelayMs: 500,
    toolArgMaxChars: 100,
    outputIntervalSec: 0,
  })
  assert.equal(raw.server, '127.0.0.1:1')
  assert.deepEqual(raw.allowedUsers, [])
  assert.equal(Object.isFrozen(raw), true)
  assert.equal(Object.isFrozen(core), true)
  // The input object is not modified or frozen.
  assert.equal(Object.isFrozen(input), false)
  input.backend = 'mutated'
  assert.equal(raw.backend, 'fake-tui')
})

test('parseConfig accepts boundary values, decimals and unknown keys', () => {
  const { raw, core } = parseConfig({
    backend: 'fake-tui',
    toolSettleDelayMs: 0,
    toolArgMaxChars: 1.5,
    outputIntervalSec: 86400,
    somethingBackendSpecific: true,
  })
  assert.equal(core.toolSettleDelayMs, 0)
  assert.equal(core.toolArgMaxChars, 1.5)
  assert.equal(core.outputIntervalSec, 86400)
  assert.equal(raw.somethingBackendSpecific, true)
  assert.equal('somethingBackendSpecific' in core, false)
})

test('parseConfig optional strings: present non-empty kept, empty is absent', () => {
  const { core } = parseConfig({
    backend: 'fake-tui',
    provider: 'deepseek-official',
    model: 'deepseek-chat',
    reasoningEffort: 'high',
    permissionPreset: 'workspace-write',
  })
  assert.deepEqual(
    [core.provider, core.model, core.reasoningEffort, core.permissionPreset],
    ['deepseek-official', 'deepseek-chat', 'high', 'workspace-write'],
  )
  const { core: empty } = parseConfig({
    backend: 'fake-tui',
    provider: '',
    model: '',
    reasoningEffort: '',
    permissionPreset: '',
  })
  for (const key of ['provider', 'model', 'reasoningEffort', 'permissionPreset']) {
    assert.equal(key in empty, false)
  }
})

test('parseConfig rejects a missing/empty/non-string backend with the key name', () => {
  expectInvalid(undefined, /invalid config: expected an object/)
  expectInvalid(null, /invalid config: expected an object/)
  expectInvalid([], /invalid config: expected an object/)
  expectInvalid('fake-tui', /invalid config: expected an object/)
  expectInvalid({}, /invalid config "backend"/)
  expectInvalid({ backend: '' }, /invalid config "backend"/)
  expectInvalid({ backend: 7 }, /invalid config "backend"/)
})

test('parseConfig numeric validation reports the offending key', () => {
  for (const value of [-1, NaN, Infinity, '1', null, true]) {
    expectInvalid({ backend: 'fake-tui', toolSettleDelayMs: value }, /invalid config "toolSettleDelayMs"/)
  }
  for (const value of [0, -1, NaN, '1', null]) {
    expectInvalid({ backend: 'fake-tui', toolArgMaxChars: value }, /invalid config "toolArgMaxChars"/)
  }
  for (const value of [-0.1, 86400.1, NaN, Infinity, '0', null]) {
    expectInvalid({ backend: 'fake-tui', outputIntervalSec: value }, /invalid config "outputIntervalSec"/)
  }
})

test('parseConfig rejects non-string optional string keys', () => {
  expectInvalid({ backend: 'fake-tui', provider: 1 }, /invalid config "provider"/)
  expectInvalid({ backend: 'fake-tui', model: {} }, /invalid config "model"/)
  expectInvalid({ backend: 'fake-tui', reasoningEffort: false }, /invalid config "reasoningEffort"/)
  expectInvalid({ backend: 'fake-tui', permissionPreset: 1 }, /invalid config "permissionPreset"/)
})

test('parseConfig error messages do not dump the rest of the config', () => {
  try {
    parseConfig({ backend: 'fake-tui', passwordEnv: 'MY_SECRET_NAME', toolArgMaxChars: 0 })
    assert.fail('should throw')
  } catch (error) {
    assert.match(error.message, /toolArgMaxChars/)
    assert.doesNotMatch(error.message, /MY_SECRET_NAME/)
  }
})
