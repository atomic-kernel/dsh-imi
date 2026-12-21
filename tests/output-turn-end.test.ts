import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TURN_ABORTED_TEXT, TURN_MAX_TOKENS_TEXT, TURN_UNKNOWN_TEXT, turnEndNotice,
} from '../dist/src/output/texts.js'

// 回合结束提示的选词（output-flow §3.3）：只看 turn/end 的 reason，不解析错误内容。

test('completed sends nothing', () => {
  assert.equal(turnEndNotice({ kind: 'completed' }), null)
})

test('a user cancellation is the INFO notice without raw data', () => {
  assert.equal(turnEndNotice({ kind: 'aborted', reason: { kind: 'user' } }), TURN_ABORTED_TEXT)
})

test('max-tokens is its own WARNING without raw data', () => {
  assert.equal(turnEndNotice({ kind: 'max-tokens' }), TURN_MAX_TOKENS_TEXT)
})

test('every other reason is the unknown WARNING plus the raw JSON', () => {
  const error = { kind: 'error', error: { message: 'boom', code: 'AUTH', status: 403 } }
  assert.equal(turnEndNotice(error), `${TURN_UNKNOWN_TEXT} {"kind":"error","error":{"message":"boom","code":"AUTH","status":403}}`)
  assert.equal(
    turnEndNotice({ kind: 'aborted', reason: { kind: 'hook', reason: 'signed-out' } }),
    `${TURN_UNKNOWN_TEXT} {"kind":"aborted","reason":{"kind":"hook","reason":"signed-out"}}`,
  )
  assert.equal(turnEndNotice({ kind: 'blocked' }), `${TURN_UNKNOWN_TEXT} {"kind":"blocked"}`)
  // 之后新增的原因同样可见，不会静默。
  assert.equal(turnEndNotice({ kind: 'something-new' }), `${TURN_UNKNOWN_TEXT} {"kind":"something-new"}`)
  assert.equal(turnEndNotice(undefined), `${TURN_UNKNOWN_TEXT} undefined`)
})
