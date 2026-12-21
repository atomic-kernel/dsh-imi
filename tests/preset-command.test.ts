import test from 'node:test'
import assert from 'node:assert/strict'

import { createHost } from './input-helpers.js'
import type { HostOverrides } from './input-helpers.js'
import type { PresetSelectResult } from '../src/presets/index.js'

function host(overrides: HostOverrides = {}) {
  return createHost(overrides)
}

test('/preset lists the roster and marks the current preset', async () => {
  const h = host()
  await h.controller.handleInput('/preset')
  assert.deepEqual(h.sends(), [
    [
      'preset: standard',
      '可用 presets：',
      '* standard',
      '  minimal',
    ].join('\n'),
  ])
})

test('/preset status matches the bare form', async () => {
  const h = host()
  await h.controller.handleInput('/preset status')
  assert.match(h.sends().at(-1)!, /^preset: standard\n可用 presets：/u) // 上一行 /preset status 已回复
})

test('/preset <id> maps every controller outcome to fixed text', async () => {
  const cases: Array<[PresetSelectResult, string]> = [
    [{ code: 'same', id: 'standard', saved: true }, '当前已经是 preset：standard。'],
    [{ code: 'same', id: 'standard', saved: false }, '当前已经是 preset：standard，但默认偏好写入失败。'],
    [{ code: 'switched', id: 'minimal', saved: true }, '已切换 preset：minimal。'],
    [{ code: 'switched', id: 'minimal', saved: false }, '已切换 preset：minimal，但默认偏好写入失败。'],
    [{ code: 'saved', id: 'minimal', saved: true }, '已保存 preset：minimal，下一次新会话生效。'],
    [{ code: 'saved', id: 'minimal', saved: false }, 'preset 未保存：minimal（偏好写入失败）。'],
    [{ code: 'locked', id: 'minimal', current: 'standard', saved: true },
      '当前会话已开始，preset 已锁定（当前：standard）；已保存为下一次新会话默认：minimal。'],
    [{ code: 'locked', id: 'minimal', current: 'standard', saved: false },
      '当前会话已开始，preset 已锁定（当前：standard）；默认偏好写入失败。'],
    // @ts-expect-error 故意省略 id（类型要求 not-found 带 id），验证文案用请求的 id
    [{ code: 'not-found' }, '没有找到 preset：minimal。'],
    [{ code: 'broken', id: 'minimal', reason: 'boom' }, 'preset 不可用：minimal。\nboom'],
    // @ts-expect-error 故意省略 id（类型要求 failed 带 id），验证文案用请求的 id
    [{ code: 'failed', reason: 'boom' }, 'preset 切换失败：boom。'],
    [{ code: 'unavailable' }, 'agent presets 不可用。'],
  ]
  for (const [result, expected] of cases) {
    const h = host({ results: { setPreset: result } })
    await h.controller.handleInput('/preset minimal')
    assert.equal(h.sends().at(-1), expected, result.code)
  }
})

test('/preset is gated while the agent is running', async () => {
  const h = host()
  h.setRunning(true)
  await h.controller.handleInput('/preset minimal')
  assert.deepEqual(h.sends(), ['当前回合运行中，先 /esc 中断后再 /preset。'])
  assert.equal(h.calls.some(call => call.type === 'setPreset'), false)
})

test('/preset is unavailable when the roster is unmounted', async () => {
  const h = host({ state: { presetAvailable: false } })
  await h.controller.handleInput('/preset')
  assert.deepEqual(h.sends(), ['agent presets 不可用。'])
})
