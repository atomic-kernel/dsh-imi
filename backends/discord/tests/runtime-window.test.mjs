import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  CHANNEL,
  OTHER_USER,
  USER,
  createFakeApi,
  createFakeScheduler,
  dmMessage,
  guildMessage,
  makeRuntime,
  replyMessage,
  tick,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'
const CH_A = '111111111111111111'
const CH_B = '222222222222222222'
const CH_C = '333333333333333333'

async function started(options = {}) {
  const fixture = makeRuntime(options)
  await fixture.runtime.start()
  fixture.gateway.emitReady(BOT)
  return fixture
}

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function calls(api) {
  return api.state.createCalls
}

function contents(api) {
  return calls(api).map((call) => call.content)
}

function waitCalls(api, count) {
  return waitFor(() => calls(api).length >= count)
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async () => {
  const api = createFakeApi()
  const fixture = await started({ api, config: { allowedUsers: [USER] } })

  // Every message below is rejected by an existing inbound filter before the
  // window pipeline; none of them may pin the window.
  fixture.gateway.emitMessage(dmMessage({ id: 'f1', authorId: BOT.id })) // bot self
  fixture.gateway.emitMessage(dmMessage({ id: 'f2', content: '   ' })) // empty body
  fixture.gateway.emitMessage(guildMessage({ id: 'f3', mentions: [] })) // no real @bot
  fixture.gateway.emitMessage(dmMessage({ id: 'f4', authorId: OTHER_USER })) // denied
  assert.deepEqual(fixture.core, [])
  assert.equal(await fixture.runtime.send('early'), false)
  assert.equal(calls(api).length, 0)

  fixture.gateway.emitMessage(dmMessage({ id: 'f5', channelId: CH_A, content: 'first' }))
  assert.deepEqual(fixture.core, ['first'])
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(calls(api)[0].channelId, CH_A)
  await fixture.runtime.stop()
})

test('window: command pins, replies exactly once and never reaches input', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_A, content: COMMAND }))
  assert.equal(calls(api).length, 0)
  await waitCalls(api, 1)

  assert.equal(calls(api)[0].channelId, CH_A)
  assert.equal(calls(api)[0].content, REPLY)
  assert.equal(calls(api)[0].replyToMessageId, undefined)
  assert.deepEqual(fixture.core, [])
  await fixture.runtime.stop()
})

test('window: same-window no-op re-pin still replies', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_A, content: COMMAND }))
  await waitCalls(api, 1)
  fixture.gateway.emitMessage(dmMessage({ id: 'c2', channelId: CH_A, content: COMMAND }))
  await waitCalls(api, 2)

  assert.deepEqual(contents(api), [REPLY, REPLY])
  assert.deepEqual(calls(api).map((call) => call.channelId), [CH_A, CH_A])
  assert.deepEqual(fixture.core, [])
  await fixture.runtime.stop()
})

test('window: re-pin from another chat; the old window is silently ignored', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: 'old window' }))
  assert.deepEqual(fixture.core, ['old window'])

  fixture.gateway.emitMessage(guildMessage({
    id: 'c1',
    channelId: CH_B,
    content: `<@${BOT.id}> ${COMMAND}`,
  }))
  await waitCalls(api, 1)
  assert.equal(calls(api)[0].channelId, CH_B)
  assert.equal(calls(api)[0].content, REPLY)

  // Old window (A) is ignored: no input call, no reply.
  fixture.gateway.emitMessage(dmMessage({ id: 'm2', channelId: CH_A, content: 'stale' }))
  assert.deepEqual(fixture.core, ['old window'])
  assert.equal(calls(api).length, 1)

  // The new pinned window (B) still works.
  fixture.gateway.emitMessage(guildMessage({ id: 'm3', channelId: CH_B, content: 'fresh' }))
  assert.deepEqual(fixture.core, ['old window', 'fresh'])
  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(calls(api).at(-1).channelId, CH_B)
  await fixture.runtime.stop()
})

test('window: other-window DM and guild input stays silent after bootstrap', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })
  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: 'pinned' }))

  fixture.gateway.emitMessage(dmMessage({ id: 'm2', channelId: CH_B, content: 'other DM' }))
  fixture.gateway.emitMessage(guildMessage({ id: 'm3', channelId: CH_C, content: 'other guild' }))
  assert.deepEqual(fixture.core, ['pinned'])
  assert.equal(calls(api).length, 0)
  await fixture.runtime.stop()
})

test('window: a platform quote whose body is exactly the command is recognized', async () => {
  const api = createFakeApi()
  const fixture = await started({ api, config: { outboundQuote: 'last-input' } })

  fixture.gateway.emitMessage(replyMessage({
    id: 'q1',
    channelId: CH_A,
    content: COMMAND,
    referencedContent: 'quoted text',
  }))
  await waitCalls(api, 1)

  assert.equal(calls(api)[0].channelId, CH_A)
  assert.equal(calls(api)[0].content, REPLY)
  // D5: the command message is not an input anchor, but the receipt itself may
  // quote it.
  assert.equal(calls(api)[0].replyToMessageId, 'q1')
  assert.deepEqual(fixture.core, [])
  await fixture.runtime.stop()
})

test('window: a user-typed "> " line is body, not a command', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: `> ${COMMAND}` }))
  fixture.gateway.emitMessage(guildMessage({
    id: 'm2',
    channelId: CH_A,
    content: `<@${BOT.id}> > ${COMMAND}`,
  }))
  assert.deepEqual(fixture.core, [`> ${COMMAND}`, `> ${COMMAND}`])
  assert.equal(calls(api).length, 0)
  await fixture.runtime.stop()
})

test('window: parameters, extra text, newline and different case are not commands', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })
  const variants = [
    `${COMMAND} now`,
    `${COMMAND}\nexplain`,
    '/SET-WINDOW-HERE',
    `${COMMAND} extra`,
  ]
  for (const [index, content] of variants.entries()) {
    fixture.gateway.emitMessage(dmMessage({ id: `v${index}`, channelId: CH_A, content }))
  }
  assert.deepEqual(fixture.core, variants)
  assert.equal(calls(api).length, 0)
  await fixture.runtime.stop()
})

test('window: the receipt is delivered after the old-window in-flight send', async () => {
  const gate = deferred()
  const api = createFakeApi({
    onCreateMessage: (params, state) => {
      if (params.content === 'in-flight') return gate.promise
      return { id: `sent-${state.createCalls.length}`, channel_id: params.channelId }
    },
  })
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: 'question' }))
  const inflight = fixture.runtime.send('in-flight')
  await tick()
  assert.equal(calls(api).length, 1)
  assert.equal(calls(api)[0].channelId, CH_A)

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_B, content: COMMAND }))
  await tick()
  assert.equal(calls(api).length, 1) // receipt is queued behind the in-flight send

  gate.resolve({ id: 'sent-1', channel_id: CH_A })
  assert.equal(await inflight, true)
  await waitCalls(api, 2)
  assert.deepEqual(contents(api), ['in-flight', REPLY])
  assert.equal(calls(api)[1].channelId, CH_B)

  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(calls(api)[2].channelId, CH_B)
  await fixture.runtime.stop()
})

test('window: a timed-out receipt is abandoned, does not roll back the pin and does not block sends', async () => {
  const scheduler = createFakeScheduler()
  const api = createFakeApi({
    onCreateMessage: (params) => {
      if (params.content === REPLY) return new Promise(() => {})
      return { id: 'sent-ok', channel_id: params.channelId }
    },
  })
  const fixture = await started({ api, scheduler, config: { sendTimeoutMs: 100 } })

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_B, content: COMMAND }))
  await tick()
  assert.equal(calls(api).length, 1)
  assert.equal(scheduler.runNext(), true) // the receipt deadline timer
  await tick()

  assert.ok(fixture.logger.entries.some(
    (entry) => entry.level === 'warn' && String(entry.args[0]).includes('window reply abandoned'),
  ))
  // D9: the pin stays on the command channel and the serial chain is free.
  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(calls(api).at(-1).channelId, CH_B)
  assert.equal(calls(api).at(-1).content, 'after')
  await fixture.runtime.stop()
})

test('window: stop settles a queued send false and skips its dispatch (D2)', async () => {
  const api = createFakeApi({ onCreateMessage: () => new Promise(() => {}) })
  const fixture = await started({ api })
  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: 'q' }))

  const first = fixture.runtime.send('first')
  const second = fixture.runtime.send('second')
  await tick()
  assert.equal(calls(api).length, 1)

  await fixture.runtime.stop()
  assert.equal(await first, false)
  assert.equal(await second, false)
  assert.equal(calls(api).length, 1) // second never reached the platform
})

test('window: multiple window commands reply in chain order; the last one wins the pin', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_A, content: COMMAND }))
  fixture.gateway.emitMessage(dmMessage({ id: 'c2', channelId: CH_B, content: COMMAND }))
  fixture.gateway.emitMessage(dmMessage({ id: 'c3', channelId: CH_C, content: COMMAND }))
  await waitCalls(api, 3)

  assert.deepEqual(contents(api), [REPLY, REPLY, REPLY])
  assert.deepEqual(calls(api).map((call) => call.channelId), [CH_A, CH_B, CH_C])
  assert.deepEqual(fixture.core, [])
  assert.equal(await fixture.runtime.send('final'), true)
  assert.equal(calls(api).at(-1).channelId, CH_C)
  await fixture.runtime.stop()
})

test('window: a send whose deadline fires while queued is not dispatched (D8)', async () => {
  const gate = deferred()
  const scheduler = createFakeScheduler()
  const api = createFakeApi({
    onCreateMessage: (params, state) => {
      if (params.content === 'first') return gate.promise
      return { id: `sent-${state.createCalls.length}`, channel_id: params.channelId }
    },
  })
  const fixture = await started({ api, scheduler, config: { sendTimeoutMs: 100 } })
  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: 'q' }))

  const first = fixture.runtime.send('first')
  const second = fixture.runtime.send('second')
  await tick()
  assert.equal(calls(api).length, 1)

  // Timer order: first item, then the queued second item. Fire only the latter.
  assert.equal(scheduler.runLast(), true)
  assert.equal(await second, false)

  gate.resolve({ id: 'sent-1', channel_id: CH_A })
  assert.equal(await first, true)
  await tick()
  assert.deepEqual(contents(api), ['first'])
  await fixture.runtime.stop()
})

test('window: allowedUsers rejects the command before interception', async () => {
  const api = createFakeApi()
  const fixture = await started({ api, config: { allowedUsers: [USER] } })

  fixture.gateway.emitMessage(guildMessage({
    id: 'c0',
    channelId: CH_A,
    authorId: OTHER_USER,
    content: `<@${BOT.id}> ${COMMAND}`,
  }))
  await tick()
  assert.equal(calls(api).length, 0)
  assert.deepEqual(fixture.core, [])
  assert.equal(await fixture.runtime.send('x'), false) // not pinned

  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CH_A, content: 'hello' }))
  assert.deepEqual(fixture.core, ['hello'])
  await fixture.runtime.stop()
})

test('window: send before any pin returns false', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })
  assert.equal(await fixture.runtime.send('x'), false)
  assert.equal(calls(api).length, 0)
  await fixture.runtime.stop()
})

test('window: stop before the queued receipt runs skips it', async () => {
  const api = createFakeApi()
  const fixture = await started({ api })

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_A, content: COMMAND }))
  await fixture.runtime.stop()
  await tick()
  assert.equal(calls(api).length, 0)
})

test('window: the quote anchor follows input() only; old/command anchors are not reused (D5)', async () => {
  const api = createFakeApi()
  const fixture = await started({
    api,
    config: { outboundQuote: 'last-input', sendTimeoutMs: 500 },
  })

  fixture.gateway.emitMessage(dmMessage({ id: 'a1', channelId: CH_A, content: 'hello A' }))
  assert.deepEqual(fixture.core, ['hello A'])

  fixture.gateway.emitMessage(dmMessage({ id: 'c1', channelId: CH_B, content: COMMAND }))
  await waitCalls(api, 1)
  assert.equal(calls(api)[0].channelId, CH_B)
  assert.equal(calls(api)[0].replyToMessageId, 'c1')

  // B has no input yet: the old window's anchor (a1) must not be quoted.
  assert.equal(await fixture.runtime.send('out-1'), true)
  assert.equal(calls(api)[1].channelId, CH_B)
  assert.equal(calls(api)[1].replyToMessageId, undefined)

  // The first B input becomes the anchor; the command id is not reused.
  fixture.gateway.emitMessage(dmMessage({ id: 'b1', channelId: CH_B, content: 'hello B' }))
  assert.deepEqual(fixture.core, ['hello A', 'hello B'])
  assert.equal(await fixture.runtime.send('out-2'), true)
  assert.equal(calls(api)[2].channelId, CH_B)
  assert.equal(calls(api)[2].replyToMessageId, 'b1')
  await fixture.runtime.stop()
})

test('window: an ignored other-window message is not cached as an output target', async () => {
  const fixture = await started()
  fixture.gateway.emitMessage(dmMessage({ id: 'm1', channelId: CHANNEL, content: 'first' }))
  fixture.gateway.emitMessage(dmMessage({ id: 'm2', channelId: CH_B, content: 'ignored' }))
  assert.deepEqual(fixture.core, ['first'])
  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(fixture.api.state.createCalls.at(-1).channelId, CHANNEL)
  await fixture.runtime.stop()
})
