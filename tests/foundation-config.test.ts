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
  const input = { backend: 'fake-tui', server: '127.0.0.1:1', allowedUsers: [] }
  const { raw, core } = parseConfig(input)

  assert.deepEqual(core, {
    backend: 'fake-tui',
    toolSettleDelayMs: 500,
    outputIntervalSec: 0,
    argsLineWidth: 150,
    toolResultsLineWidth: 500,
    textResultsLineWidth: 10000,
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎',
    markdown: false,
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

test('parseConfig accepts boundary values and unknown keys', () => {
  const { raw, core } = parseConfig({
    backend: 'fake-tui',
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
  const { raw, core } = parseConfig({ backend: 'fake-tui', toolArgMaxChars: 0 })
  assert.equal(raw.toolArgMaxChars, 0)
  assert.equal('toolArgMaxChars' in core, false)
  assert.equal(core.argsLineWidth, 150)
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
  for (const value of [-0.1, 86400.1, NaN, Infinity, '0', null]) {
    expectInvalid({ backend: 'fake-tui', outputIntervalSec: value }, /invalid config "outputIntervalSec"/)
  }
})

test('parseConfig width validation requires an integer >= 1', () => {
  for (const key of ['argsLineWidth', 'toolResultsLineWidth', 'textResultsLineWidth']) {
    for (const value of [0, -1, 1.5, NaN, Infinity, '10', null, true]) {
      expectInvalid({ backend: 'fake-tui', [key]: value }, new RegExp(`invalid config "${key}"`))
    }
  }
})

test('parseConfig separator must be a single-line string', () => {
  for (const value of [1, false, {}, null]) {
    expectInvalid({ backend: 'fake-tui', separator: value }, /invalid config "separator"/)
  }
  expectInvalid({ backend: 'fake-tui', separator: 'a\nb' }, /invalid config "separator"/)
  expectInvalid({ backend: 'fake-tui', separator: 'a\rb' }, /invalid config "separator"/)
})

test('parseConfig markdown must be a boolean', () => {
  for (const value of [1, 0, 'true', null]) {
    expectInvalid({ backend: 'fake-tui', markdown: value }, /invalid config "markdown"/)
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
    parseConfig({ backend: 'fake-tui', passwordEnv: 'MY_SECRET_NAME', argsLineWidth: 0 })
    assert.fail('should throw')
  } catch (error) {
    assert.ok(error instanceof Error) // parseConfig 抛的是 Error
    assert.match(error.message, /argsLineWidth/)
    assert.doesNotMatch(error.message, /MY_SECRET_NAME/)
  }
})
