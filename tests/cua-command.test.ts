import test from 'node:test'
import assert from 'node:assert/strict'

import { createHost } from './input-helpers.js'
import type { HostOverrides } from './input-helpers.js'

const USAGE = '用法：/cua | /cua on|off | /cua system-input on|off | /cua danger-full-access on|off'
const UNAVAILABLE = 'cua 不可用。'
const STATUS = ['cua: on', 'system-input: off', 'danger-full-access: off'].join('\n')

function host(overrides: HostOverrides = {}) {
  return createHost(overrides)
}

test('/cua lists the three switches', async () => {
  const h = host()
  await h.controller.handleInput('/cua')
  assert.deepEqual(h.sends(), [STATUS])
  assert.equal(h.calls.filter(call => call.type === 'cuaStatus').length, 1)
  assert.equal(h.calls.some(call => call.type === 'cuaSet'), false)
})

test('/cua <switch> on|off sets the named switch and replies with its new value', async () => {
  const h = host()
  await h.controller.handleInput('/cua off')
  await h.controller.handleInput('/cua\u2005system-input\u2005on')
  await h.controller.handleInput('/cua danger-full-access on')
  assert.deepEqual(h.calls.filter(call => call.type === 'cuaSet'), [
    { type: 'cuaSet', name: 'enabled', value: false },
    { type: 'cuaSet', name: 'systemInput', value: true },
    { type: 'cuaSet', name: 'dangerFullAccess', value: true },
  ])
  assert.deepEqual(h.sends(), ['cua: off', 'system-input: on', 'danger-full-access: on'])
  await h.controller.handleInput('/cua')
  assert.equal(h.sends().at(-1), ['cua: off', 'system-input: on', 'danger-full-access: on'].join('\n'))
})

test('/cua reports a failed preference write after the value took effect', async () => {
  const h = host({ state: { cuaSaveFailed: true } })
  await h.controller.handleInput('/cua system-input on')
  assert.deepEqual(h.sends(), ['system-input: on（偏好写入失败）'])
})

test('/cua usage errors touch nothing', async () => {
  const h = host()
  for (const line of ['/cua status', '/cua system-input', '/cua danger-full-access', '/cua on off', '/cua foo on',
    '/cua on extra', '/cua system-input maybe', '/cua on,']) {
    await h.controller.handleInput(line)
  }
  assert.deepEqual(h.sends(), Array(8).fill(USAGE))
  assert.equal(h.calls.some(call => call.type === 'cuaStatus' || call.type === 'cuaSet'), false)
  assert.equal(h.calls.some(call => call.type === 'followup' || call.type === 'steer'), false)
})

test('/cua is unavailable when cua is not mounted: every form replies the same text', async () => {
  const h = host({ state: { cuaAvailable: false } })
  await h.controller.handleInput('/cua')
  await h.controller.handleInput('/cua on')
  await h.controller.handleInput('/cua system-input off')
  await h.controller.handleInput('/cua danger-full-access on')
  assert.deepEqual(h.sends(), Array(4).fill(UNAVAILABLE))
})

test('/cua replies the generic error when the host rejects the switch; nothing is delivered to the agent', async () => {
  const h = host({ state: { cuaSetThrows: true } })
  await h.controller.handleInput('/cua on')
  assert.deepEqual(h.sends(), ['[错误] 命令执行失败。'])
  assert.equal(h.warnings.length, 1)
  assert.match(String(h.warnings[0]![0]), /cua set failed/u)
  assert.equal(h.calls.some(call => call.type === 'followup' || call.type === 'steer'), false)
})
