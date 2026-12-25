import assert from 'node:assert/strict'
import test from 'node:test'

import { parseConfig } from '../dist/src/config.js'

function expectInvalid(raw: unknown, pattern: RegExp) {
  assert.throws(() => parseConfig(raw), (error) => {
    assert.ok(error instanceof Error) // parseConfig 抛的是 Error
    assert.match(error.message, pattern)
    return true
  })
}

test('parseConfig applies core defaults and keeps raw untouched', () => {
  const input = { backend: 'telegram', platformOption: 'kept', allowedUsers: [] }
  const { raw, core } = parseConfig(input)

  assert.deepEqual(core, {
    backend: 'telegram',
    toolSettleDelayMs: 500,
    outputIntervalSec: 0,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
    markdown: false,
  })
  assert.equal(raw.platformOption, 'kept')
  assert.deepEqual(raw.allowedUsers, [])
  assert.equal(Object.isFrozen(raw), true)
  assert.equal(Object.isFrozen(core), true)
  // The input object is not modified or frozen.
  assert.equal(Object.isFrozen(input), false)
  input.backend = 'mutated'
  assert.equal(raw.backend, 'telegram')
})

test('parseConfig accepts boundary values and unknown keys', () => {
  const { raw, core } = parseConfig({
    backend: 'telegram',
    toolSettleDelayMs: 0,
    outputIntervalSec: 86400,
    argsLineWidth: 1,
    toolResultsLineWidth: 1,
    textResultsLineWidth: 1,
    separator: '',
    markdown: true,
    somethingBackendSpecific: true,
  })
  assert.equal(core.toolSettleDelayMs, 0)
  assert.equal(core.outputIntervalSec, 86400)
  assert.equal(core.argsLineWidth, 1)
  assert.equal(core.toolResultsLineWidth, 1)
  assert.equal(core.textResultsLineWidth, 1)
  assert.equal(core.separator, '')
  assert.equal(core.markdown, true)
  assert.equal(raw.somethingBackendSpecific, true)
  assert.equal('somethingBackendSpecific' in core, false)
})

test('the removed toolArgMaxChars key is ignored, not validated', () => {
  const { raw, core } = parseConfig({ backend: 'telegram', toolArgMaxChars: 0 })
  assert.equal(raw.toolArgMaxChars, 0)
  assert.equal('toolArgMaxChars' in core, false)
  assert.equal(core.argsLineWidth, 150)
})

test('parseConfig optional strings: present non-empty kept, empty is absent', () => {
  const { core } = parseConfig({
    backend: 'telegram',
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
    backend: 'telegram',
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
  expectInvalid('telegram', /invalid config: expected an object/)
  expectInvalid({}, /invalid config "backend"/)
  expectInvalid({ backend: '' }, /invalid config "backend"/)
  expectInvalid({ backend: 7 }, /invalid config "backend"/)
})

test('parseConfig numeric validation reports the offending key', () => {
  for (const value of [-1, NaN, Infinity, '1', null, true]) {
    expectInvalid({ backend: 'telegram', toolSettleDelayMs: value }, /invalid config "toolSettleDelayMs"/)
  }
  for (const value of [-0.1, 86400.1, NaN, Infinity, '0', null]) {
    expectInvalid({ backend: 'telegram', outputIntervalSec: value }, /invalid config "outputIntervalSec"/)
  }
})

test('parseConfig width validation requires an integer >= 1', () => {
  for (const key of ['argsLineWidth', 'toolResultsLineWidth', 'textResultsLineWidth']) {
    for (const value of [0, -1, 1.5, NaN, Infinity, '10', null, true]) {
      expectInvalid({ backend: 'telegram', [key]: value }, new RegExp(`invalid config "${key}"`))
    }
  }
})

test('parseConfig separator must be a single-line string', () => {
  for (const value of [1, false, {}, null]) {
    expectInvalid({ backend: 'telegram', separator: value }, /invalid config "separator"/)
  }
  expectInvalid({ backend: 'telegram', separator: 'a\nb' }, /invalid config "separator"/)
  expectInvalid({ backend: 'telegram', separator: 'a\rb' }, /invalid config "separator"/)
})

test('parseConfig markdown must be a boolean', () => {
  for (const value of [1, 0, 'true', null]) {
    expectInvalid({ backend: 'telegram', markdown: value }, /invalid config "markdown"/)
  }
})

test('parseConfig rejects non-string optional string keys', () => {
  expectInvalid({ backend: 'telegram', provider: 1 }, /invalid config "provider"/)
  expectInvalid({ backend: 'telegram', model: {} }, /invalid config "model"/)
  expectInvalid({ backend: 'telegram', reasoningEffort: false }, /invalid config "reasoningEffort"/)
  expectInvalid({ backend: 'telegram', permissionPreset: 1 }, /invalid config "permissionPreset"/)
})

test('parseConfig error messages do not dump the rest of the config', () => {
  try {
    parseConfig({ backend: 'telegram', botTokenEnv: 'MY_SECRET_NAME', argsLineWidth: 0 })
    assert.fail('should throw')
  } catch (error) {
    assert.ok(error instanceof Error) // parseConfig 抛的是 Error
    assert.match(error.message, /argsLineWidth/)
    assert.doesNotMatch(error.message, /MY_SECRET_NAME/)
  }
})
