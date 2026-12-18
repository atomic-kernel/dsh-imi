import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'

import { NOTICE_TEXT } from '../src/runtime.js'
import { createTestRuntime, errors, hangs, OWNER, OTHER, settle, userMessage } from './helpers.js'
import type { TestRuntime } from './helpers.js'

async function pinned(t: TestContext, options: Parameters<typeof createTestRuntime>[1] = {}): Promise<TestRuntime> {
  const harness = await createTestRuntime(t, options)
  await harness.runtime.start()
  harness.fake.push([userMessage({ text: 'hello', contextToken: 'ctx-1' })])
  await settle()
  assert.deepEqual(harness.inputs, ['hello'])
  return harness
}

test('send: logical messages go out in call order, each segment carrying the user\'s context_token', async (t) => {
  const h = await pinned(t, )
  assert.equal(await h.runtime.send('first'), true)
  assert.equal(await h.runtime.send('second'), true)
  assert.deepEqual(h.fake.sent.map((call) => [call.text, call.contextToken, call.timeoutMs]), [
    ['first', 'ctx-1', 15_000],
    ['second', 'ctx-1', 15_000],
  ])
})

test('send: a long message is segmented losslessly, in order, with the footer whole in the last bubble', async (t) => {
  const h = await pinned(t, )
  const text = `${'a'.repeat(1799)}\n${'b'.repeat(3600)}\n${'c'.repeat(2000)}\nfooter line`
  assert.equal(await h.runtime.send(text), true)
  const chunks = h.fake.sent.map((call) => call.text)
  assert.ok(chunks.length >= 4, `expected several chunks, got ${chunks.length}`)
  assert.equal(chunks.join(''), text)
  for (const chunk of chunks) assert.ok(chunk.length <= 1800 && chunk.length > 0)
  assert.ok(chunks.at(-1)!.endsWith('\nfooter line'))
  assert.equal(h.fake.sent.length, chunks.length)
})

test('send: half-width "<" is rewritten to the full-width "＜" in every segment', async (t) => {
  const h = await pinned(t, )
  assert.equal(await h.runtime.send('a < b <c\n<80%'), true)
  assert.equal(h.fake.sent[0]!.text, 'a ＜ b ＜c\n＜80%')
})

test('send: no output point, not started, stopped, or a non-string yields false; an empty string is true', async (t) => {
  const fresh = await createTestRuntime(t)
  assert.equal(await fresh.runtime.send('too early'), false)

  const h = await pinned(t, )
  assert.equal(await h.runtime.send(''), true)
  assert.equal(await h.runtime.send(42 as unknown as string), false)
  assert.equal(await h.runtime.send(undefined as unknown as string), false)
  assert.equal(h.fake.sent.length, 0)

  const unpinned = await createTestRuntime(t)
  await unpinned.runtime.start()
  assert.equal(await unpinned.runtime.send('nobody pinned'), false)

  await h.runtime.stop()
  assert.equal(await h.runtime.send('after stop'), false)
})

test('send: a platform rejection, HTTP error, network error or timeout returns false without throwing', async (t) => {
  const h = await pinned(t, )
  for (const error of [errors.rejected('1'), errors.http(500), errors.network(), errors.timeout()]) {
    h.fake.setSend(async () => {
      throw error
    })
    assert.equal(await h.runtime.send(`x ${error.code}`), false, error.code)
    h.fake.setSend(async () => ({}))
    assert.equal(await h.runtime.send('still works after a non-gating failure'), true, 'a retry on the next logical message')
  }
  assert.equal(h.warn.length, 4)
})

test('send: a request that ignores its abort ends as false at the 60-second deadline', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(hangs)
  const result = h.runtime.send('slow')
  await settle(2)
  assert.equal(h.fake.sent.length, 1)
  await h.clock.advance(60_000)
  assert.equal(await result, false)
  assert.equal(h.fake.sent[0]!.signal.aborted, true)
})

test('send: a multi-segment message stops at the first failed segment and reports false', async (t) => {
  const h = await pinned(t, )
  let calls = 0
  h.fake.setSend(async () => {
    calls += 1
    if (calls === 2) throw errors.network()
    return {}
  })
  assert.equal(await h.runtime.send('x'.repeat(4000)), false)
  assert.equal(calls, 2)
  assert.equal(h.fake.sent.length, 2)
})

test('budget: after ten requests the gate closes; the next send returns false without touching the platform', async (t) => {
  const h = await pinned(t, )
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(await h.runtime.send(`m${i}`), true, `message ${i}`)
  }
  assert.equal(h.fake.sent.length, 10)
  assert.equal(await h.runtime.send('m11'), false)
  assert.equal(h.fake.sent.length, 10)
  assert.ok(h.warn.some((line) => line.includes('回复名额已用完')))
})

test('budget: a segmented message is cut after the tenth segment', async (t) => {
  const h = await pinned(t, )
  assert.equal(await h.runtime.send('x'.repeat(1800 * 12)), false)
  assert.equal(h.fake.sent.length, 10)
  assert.equal(await h.runtime.send('more'), false)
  assert.equal(h.fake.sent.length, 10)
})

test('budget: the user\'s next message opens the gate and first delivers the budget notice', async (t) => {
  const h = await pinned(t, )
  for (let i = 0; i < 10; i += 1) await h.runtime.send(`m${i}`)
  assert.equal(await h.runtime.send('dropped'), false)
  h.fake.push([userMessage({ text: '继续', contextToken: 'ctx-2' })])
  await settle()
  assert.deepEqual(h.inputs, ['hello', '继续'])
  assert.deepEqual(h.fake.sent.slice(10).map((call) => [call.text, call.contextToken]), [[NOTICE_TEXT.budget, 'ctx-2']])
  assert.equal(await h.runtime.send('answer'), true)
  assert.equal(h.fake.sent.at(-1)!.text, 'answer')
})

test('budget: a ret=-2 rejection closes the gate until the next message, which first gets the rejection notice', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(async () => {
    throw errors.rejected('-2')
  })
  assert.equal(await h.runtime.send('rejected'), false)
  assert.equal(await h.runtime.send('no platform call'), false)
  assert.equal(h.fake.sent.length, 1)
  h.fake.setSend(async () => ({}))
  h.fake.push([userMessage({ text: 'again', contextToken: 'ctx-3' })])
  await settle()
  assert.deepEqual(h.fake.sent.slice(1).map((call) => [call.text, call.contextToken]), [[NOTICE_TEXT.rejected, 'ctx-3']])
  assert.equal(await h.runtime.send('works'), true)
})

test('budget: the fixed-window receipt uses one of the ten slots', async (t) => {
  const h = await pinned(t, )
  h.fake.push([userMessage({ text: '/set-window-here', contextToken: 'ctx-r' })])
  await settle()
  assert.equal(h.fake.sent.length, 1)
  for (let i = 0; i < 9; i += 1) assert.equal(await h.runtime.send(`m${i}`), true)
  assert.equal(await h.runtime.send('tenth content'), false)
  assert.equal(h.fake.sent.length, 10)
})

test('send: ret=-14 while sending closes the gate as stale and logs the recovery hint', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(async () => {
    throw errors.stale()
  })
  assert.equal(await h.runtime.send('x'), false)
  h.fake.setSend(async () => ({}))
  assert.equal(await h.runtime.send('y'), false)
  assert.equal(h.fake.sent.length, 1)
  assert.ok(h.warn.some((line) => line.includes('-14') && line.includes('login.js')))
})

test('send: an in-flight send settles false immediately when the runtime stops', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(hangs)
  const result = h.runtime.send('in flight')
  await settle(2)
  await h.runtime.stop()
  assert.equal(await result, false)
  assert.equal(h.fake.sent[0]!.signal.aborted, true)
})

test('send: re-pinning during an in-flight send keeps the old target and the old token for the remaining segments', async (t) => {
  const h = await pinned(t, { allowedUsers: [OWNER, OTHER] })
  let release: (() => void) | undefined
  let calls = 0
  h.fake.setSend(async (call) => {
    calls += 1
    if (calls === 1) {
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    return {}
  })
  const result = h.runtime.send(`${'a'.repeat(1800)}${'b'.repeat(10)}`)
  await settle(2)
  h.fake.push([userMessage({ text: '/set-window-here', from: OTHER, contextToken: 'ctx-other' })])
  await settle()
  assert.equal(typeof release, 'function')
  release!()
  assert.equal(await result, true)
  const texts = h.fake.sent.map((call) => [call.toUserId, call.contextToken])
  assert.deepEqual(texts.filter(([, token]) => token === 'ctx-1'), [[OWNER, 'ctx-1'], [OWNER, 'ctx-1']], 'both segments go to the old user with the old token')
  assert.deepEqual(texts.filter(([user]) => user === OTHER), [[OTHER, 'ctx-other']], 'the receipt goes to the new window')
  assert.equal(await h.runtime.send('next'), true)
  assert.deepEqual([h.fake.sent.at(-1)!.toUserId, h.fake.sent.at(-1)!.contextToken], [OTHER, 'ctx-other'])
})

test('send: send never calls input', async (t) => {
  const h = await pinned(t, )
  const before = h.inputs.length
  assert.equal(await h.runtime.send('x'.repeat(4000)), true)
  assert.equal(h.inputs.length, before)
})

test('send: a failed receipt only logs; the window stays pinned to the new chat', async (t) => {
  const h = await pinned(t, { allowedUsers: [OWNER, OTHER] })
  let fail = true
  h.fake.setSend(async () => {
    if (fail) throw errors.network()
    return {}
  })
  h.fake.push([userMessage({ text: '/set-window-here', from: OTHER, contextToken: 'ctx-other' })])
  await settle()
  assert.deepEqual(h.fake.sent.map((call) => call.text), ['[窗口] 已固定在此处。'])
  assert.ok(h.warn.some((line) => line.includes('sendmessage')))
  fail = false
  assert.equal(await h.runtime.send('goes to the new window'), true)
  assert.deepEqual([h.fake.sent.at(-1)!.toUserId, h.fake.sent.at(-1)!.contextToken], [OTHER, 'ctx-other'])
})

test('send: the stale gate stays closed when the user writes again or re-pins', async (t) => {
  const h = await pinned(t, )
  h.fake.setSend(async () => {
    throw errors.stale()
  })
  assert.equal(await h.runtime.send('x'), false)
  h.fake.setSend(async () => ({}))
  h.fake.push([userMessage({ text: 'still there?', contextToken: 'ctx-2' }), userMessage({ text: '/set-window-here' })])
  await settle()
  assert.deepEqual(h.inputs, ['hello', 'still there?'], 'inbound messages still reach the core')
  assert.equal(h.fake.sent.length, 1, 'no notice, no receipt and no reply while stale')
  assert.equal(await h.runtime.send('y'), false)
  assert.equal(h.fake.sent.length, 1)
})
