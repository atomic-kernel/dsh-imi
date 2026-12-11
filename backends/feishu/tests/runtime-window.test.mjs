import test from 'node:test'
import assert from 'node:assert/strict'

import {
  delay,
  emit,
  groupEvent,
  receiveEvent,
  startHarness,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const SET_WINDOW = '/set-window-here'

function createText(call) {
  return JSON.parse(call.data.content).text
}

function receiptCount(fake) {
  const calls = [...fake.state.creates, ...fake.state.replies]
  return calls.filter((call) => createText(call) === REPLY).length
}

async function waitForReceipts(fake, count) {
  await waitFor(() => receiptCount(fake) === count)
}

function dmCommand({ messageId = 'cmd', chatId = 'oc-dm', senderId = 'ou-user', parentId, text = SET_WINDOW } = {}) {
  return receiveEvent({ messageId, chatId, senderId, text, parentId })
}

function groupCommand({
  messageId = 'cmd',
  chatId = 'oc-group',
  senderId = 'ou-user',
  threadId,
  parentId,
  text = `@_user_1 ${SET_WINDOW}`,
} = {}) {
  return groupEvent({ messageId, chatId, senderId, threadId, parentId, text })
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async (t) => {
  const { runtime, fake, core } = await startHarness(t)

  // None of these are valid inputs — none may pin the window.
  emit(fake, receiveEvent({ messageId: 'self', senderId: 'bot-open', text: 'self' }))
  emit(fake, receiveEvent({ messageId: 'image', content: '{"image_key":"img"}' }))
  emit(fake, groupEvent({ messageId: 'no-mention', mentions: [], text: 'plain' }))
  emit(fake, groupEvent({ messageId: 'only-mention', content: JSON.stringify({ text: '@_user_1   ' }) }))
  assert.deepEqual(core, [])
  assert.equal(fake.state.gets.length, 0)
  assert.equal(await runtime.send('before pin'), false)

  // The first valid input pins chat A; chat B becomes "another window".
  emit(fake, receiveEvent({ messageId: 'first', chatId: 'oc-a', text: 'first' }))
  await waitFor(() => core.length === 1)
  emit(fake, receiveEvent({ messageId: 'other', chatId: 'oc-b', text: 'other' }))
  await delay(10)
  assert.deepEqual(core, ['first'])
  assert.equal(fake.state.creates.length + fake.state.replies.length, 0)
  assert.equal(await runtime.send('out'), true)
  assert.equal(fake.state.creates.at(-1).data.receive_id, 'oc-a')
})

test('window: command pins and replies without reaching input (group and DM)', async (t) => {
  const { runtime, fake, core } = await startHarness(t)

  emit(fake, groupCommand({ messageId: 'g-cmd', chatId: 'oc-group' }))
  await waitForReceipts(fake, 1)
  assert.deepEqual(core, [])
  assert.equal(fake.state.replies.length, 0)
  assert.deepEqual(
    fake.state.creates.map((call) => [call.data.receive_id, createText(call)]),
    [['oc-group', REPLY]],
  )

  // Any chat may re-pin, including a DM.
  emit(fake, dmCommand({ messageId: 'd-cmd', chatId: 'oc-dm' }))
  await waitForReceipts(fake, 2)
  assert.deepEqual(core, [])
  assert.equal(fake.state.creates[1].data.receive_id, 'oc-dm')

  emit(fake, receiveEvent({ messageId: 'd-in', chatId: 'oc-dm', text: 'hello' }))
  await waitFor(() => core.length === 1)
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('ok'), true)
  assert.equal(fake.state.creates.at(-1).data.receive_id, 'oc-dm')
})

test('window: same-window no-op re-pin still replies', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  await waitFor(() => core.length === 1)

  emit(fake, dmCommand({ messageId: 'cmd-1', chatId: 'oc-a' }))
  await waitForReceipts(fake, 1)
  emit(fake, dmCommand({ messageId: 'cmd-2', chatId: 'oc-a' }))
  await waitForReceipts(fake, 2)

  assert.deepEqual(core, ['seed']) // commands never enter input
  assert.deepEqual(
    fake.state.creates.map((call) => [call.data.receive_id, createText(call)]),
    [['oc-a', REPLY], ['oc-a', REPLY]],
  )
})

test('window: input from other windows is silently ignored', async (t) => {
  const { fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  await waitFor(() => core.length === 1)

  emit(fake, receiveEvent({ messageId: 'dm-elsewhere', chatId: 'oc-b', text: 'elsewhere' }))
  emit(fake, groupEvent({ messageId: 'group-elsewhere', chatId: 'oc-c', text: '@_user_1 elsewhere' }))
  await delay(10)
  assert.deepEqual(core, ['seed'])
  assert.equal(fake.state.creates.length + fake.state.replies.length, 0) // no reply, no hint
})

test('window: platform-quoted command is recognized without reading the quote; hand-typed "> " lines are body', async (t) => {
  const { fake, core } = await startHarness(t)

  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-a', parentId: 'om-parent' }))
  await waitForReceipts(fake, 1)
  assert.deepEqual(core, [])
  assert.equal(fake.state.gets.length, 0) // command matching happens before quote assembly

  emit(fake, receiveEvent({ messageId: 'manual', chatId: 'oc-a', text: `> quoted\n${SET_WINDOW}` }))
  await waitFor(() => core.length === 1)
  assert.deepEqual(core, [`> quoted\n${SET_WINDOW}`])
  assert.equal(receiptCount(fake), 1) // hand-typed "> " is body, not a command
})

test('window: args, multiline, extra text and different case are not commands', async (t) => {
  const { runtime, fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  await waitFor(() => core.length === 1)

  emit(fake, receiveEvent({ messageId: 'args', chatId: 'oc-a', text: `${SET_WINDOW} now` }))
  emit(fake, receiveEvent({ messageId: 'multi', chatId: 'oc-a', text: `${SET_WINDOW}\nsecond line` }))
  emit(fake, receiveEvent({ messageId: 'case', chatId: 'oc-a', text: '/Set-Window-Here' }))
  await waitFor(() => core.length === 4)
  assert.deepEqual(core, [
    'seed',
    `${SET_WINDOW} now`,
    `${SET_WINDOW}\nsecond line`,
    '/Set-Window-Here',
  ])
  assert.equal(fake.state.creates.length + fake.state.replies.length, 0) // no receipts
  assert.equal(await runtime.send('ok'), true)
  assert.equal(fake.state.creates.at(-1).data.receive_id, 'oc-a') // window unchanged
})

test('window: receipt waits for the in-flight send and is the new window first bubble', async (t) => {
  const gates = []
  const { runtime, fake } = await startHarness(t, {
    fakeOptions: {
      onCreate(args) {
        return new Promise((resolve) => gates.push({ args, resolve }))
      },
    },
  })
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  const slow = runtime.send('slow') // in flight to the old window
  await waitFor(() => fake.state.creates.length === 1)

  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-b' }))
  await delay(10)
  assert.equal(fake.state.creates.length, 1) // the receipt is queued behind the send

  gates[0].resolve({ code: 0, data: { message_id: 'om-slow' } })
  assert.equal(await slow, true)
  await waitForReceipts(fake, 1)
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-a') // old target snapshot stayed
  assert.equal(fake.state.creates[1].data.receive_id, 'oc-b') // receipt: new window first bubble
  assert.equal(createText(fake.state.creates[1]), REPLY)

  gates[1].resolve({ code: 0, data: { message_id: 'om-receipt' } })
  await waitFor(() => receiptCount(fake) === 1)
})

test('window: a hung receipt is abandoned at its deadline; the chain keeps working', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 5_000 },
    replyTimeoutMs: 20,
    fakeOptions: {
      onCreate(args) {
        if (createText(args) === REPLY) return new Promise(() => {}) // never settles
        return { code: 0, data: { message_id: 'om-ok' } }
      },
    },
  })
  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-a' }))
  await waitFor(() => fake.state.creates.length === 1)
  await delay(40) // the receipt deadline (20ms) passes

  assert.equal(await runtime.send('still works'), true)
  assert.equal(createText(fake.state.creates.at(-1)), 'still works')
})

test('window: stop skips a send queued behind a hung receipt (settles false)', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 5_000 },
    replyTimeoutMs: 60_000,
    fakeOptions: {
      onCreate(args) {
        if (createText(args) === REPLY) return new Promise(() => {}) // hung receipt
        return { code: 0, data: { message_id: 'om-ok' } }
      },
    },
  })
  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-a' }))
  await waitFor(() => fake.state.creates.length === 1)

  const queued = runtime.send('queued') // queued behind the hung receipt
  await runtime.stop()
  assert.equal(await queued, false)
  assert.equal(fake.state.creates.some((call) => createText(call) === 'queued'), false)
})

test('window: stop abandons a receipt queued behind an in-flight send', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 300 },
    fakeOptions: {
      onCreate() {
        return new Promise(() => {}) // the send never completes
      },
    },
  })
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  const slow = runtime.send('slow')
  await waitFor(() => fake.state.creates.length === 1)
  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-b' }))
  await delay(10)

  const started = Date.now()
  await runtime.stop()
  assert.equal(await slow, false)
  assert.ok(Date.now() - started < 1_000) // bounded drain, no receipt attempt
  assert.equal(fake.state.creates.length, 1)
})

test('window: multiple commands reply in chain order; the final pin is the last command', async (t) => {
  const { runtime, fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  await waitFor(() => core.length === 1)

  emit(fake, groupCommand({ messageId: 'c1', chatId: 'oc-g1' }))
  emit(fake, dmCommand({ messageId: 'c2', chatId: 'oc-d1' }))
  emit(fake, groupCommand({ messageId: 'c3', chatId: 'oc-g2' }))
  await waitForReceipts(fake, 3)
  assert.deepEqual(core, ['seed'])
  assert.deepEqual(
    fake.state.creates.map((call) => [call.data.receive_id, createText(call)]),
    [['oc-g1', REPLY], ['oc-d1', REPLY], ['oc-g2', REPLY]],
  )

  assert.equal(await runtime.send('out'), true)
  assert.equal(fake.state.creates.at(-1).data.receive_id, 'oc-g2')
})

test('window: send deadline firing while queued skips dispatch and settles false', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    config: { sendTimeoutMs: 30 },
    replyTimeoutMs: 5_000,
    fakeOptions: {
      onCreate(args) {
        if (createText(args) === REPLY) {
          return delay(80).then(() => ({ code: 0, data: { message_id: 'om-reply' } }))
        }
        return { code: 0, data: { message_id: 'om-ok' } }
      },
    },
  })
  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-a' }))
  await waitFor(() => fake.state.creates.length === 1)

  const queued = runtime.send('late') // deadline 30ms; its op starts after the 80ms receipt
  assert.equal(await queued, false)
  assert.equal(fake.state.creates.some((call) => createText(call) === 'late'), false)

  await delay(80) // let the receipt finish
  assert.equal(await runtime.send('after'), true)
  assert.equal(createText(fake.state.creates.at(-1)), 'after')
})

test('window: allowedUsers rejects the command before interception', async (t) => {
  const { runtime, fake, core } = await startHarness(t, {
    config: { allowedUsers: ['ou-ok'] },
  })

  emit(fake, dmCommand({ messageId: 'bad-dm', chatId: 'oc-bad', senderId: 'ou-bad' }))
  emit(fake, groupCommand({ messageId: 'bad-group', chatId: 'oc-bad-g', senderId: 'ou-bad' }))
  await delay(10)
  assert.deepEqual(core, [])
  assert.equal(fake.state.creates.length + fake.state.replies.length, 0)
  assert.equal(await runtime.send('x'), false) // nobody hijacked the pin

  emit(fake, dmCommand({ messageId: 'ok', chatId: 'oc-ok', senderId: 'ou-ok' }))
  await waitForReceipts(fake, 1)
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-ok')
  assert.equal(await runtime.send('x'), true)
})

test('window: a command after stop is ignored — no pin move, no receipt', async (t) => {
  const { runtime, fake, core } = await startHarness(t)
  emit(fake, receiveEvent({ messageId: 'seed', chatId: 'oc-a', text: 'seed' }))
  await waitFor(() => core.length === 1)
  await runtime.stop()

  emit(fake, dmCommand({ messageId: 'cmd', chatId: 'oc-b' }))
  emit(fake, groupCommand({ messageId: 'cmd-g', chatId: 'oc-c' }))
  await delay(10)
  assert.deepEqual(core, ['seed'])
  assert.equal(fake.state.creates.length + fake.state.replies.length, 0)
  assert.equal(await runtime.send('after stop'), false)
})

test('window: topic is part of the window identity (main timeline vs topic)', async (t) => {
  const { runtime, fake, core } = await startHarness(t)
  emit(fake, groupEvent({ messageId: 'main-in', chatId: 'oc-g', text: '@_user_1 general' }))
  await waitFor(() => core.length === 1)
  assert.equal(await runtime.send('to main'), true)
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-g')

  // A command in topic 12 of the same group pins a different window.
  emit(fake, groupCommand({ messageId: 'topic-cmd', chatId: 'oc-g', threadId: 'omt-12' }))
  await waitForReceipts(fake, 1)
  const receipt = fake.state.replies[0]
  assert.equal(receipt.path.message_id, 'topic-cmd')
  assert.equal(receipt.data.reply_in_thread, true)

  // Main timeline is now another window: silent ignore; topic 12 still works.
  emit(fake, groupEvent({ messageId: 'main-again', chatId: 'oc-g', text: '@_user_1 general again' }))
  emit(fake, groupEvent({ messageId: 'topic-in', chatId: 'oc-g', threadId: 'omt-12', text: '@_user_1 topic hi' }))
  await waitFor(() => core.length === 2)
  assert.deepEqual(core, ['general', 'topic hi'])
  assert.equal(await runtime.send('to topic'), true)
  const sent = fake.state.replies.at(-1)
  assert.equal(sent.path.message_id, 'topic-in')
  assert.equal(sent.data.reply_in_thread, true)

  // Re-pin back to the main timeline.
  emit(fake, groupCommand({ messageId: 'main-cmd', chatId: 'oc-g' }))
  await waitFor(() => fake.state.creates.length === 2)
  assert.equal(fake.state.creates[1].data.receive_id, 'oc-g')
  assert.equal(createText(fake.state.creates[1]), REPLY)
  assert.equal(await runtime.send('back to main'), true)
  assert.equal(fake.state.creates[2].data.receive_id, 'oc-g')
})

test('window: a topic re-pin routes the next send into the topic before any new input', async (t) => {
  const { runtime, fake, core } = await startHarness(t)
  emit(fake, groupEvent({ messageId: 'main', chatId: 'oc-g', text: '@_user_1 seed' }))
  await waitFor(() => core.length === 1)

  emit(fake, groupCommand({ messageId: 'topic-cmd', chatId: 'oc-g', threadId: 'omt-7' }))
  await waitForReceipts(fake, 1)

  assert.equal(await runtime.send('first bubble after pin'), true)
  const sent = fake.state.replies.at(-1)
  assert.equal(sent.path.message_id, 'topic-cmd') // routing anchor = command message
  assert.equal(sent.data.reply_in_thread, true)
  assert.equal(fake.state.creates.length, 0) // never routed to the group main timeline
})

test('window: a failed topic receipt is a single attempt — no retry, no create fallback, pin stays', async (t) => {
  const { runtime, fake } = await startHarness(t, {
    fakeOptions: {
      onReply(args) {
        if (createText(args) === REPLY) return { code: 230020, msg: 'rate limit' }
        return { code: 0, data: { message_id: 'om-ok' } }
      },
    },
  })
  emit(fake, groupCommand({ messageId: 'cmd', chatId: 'oc-g', threadId: 'omt-1' }))
  await waitFor(() => fake.state.replies.length === 1)
  await delay(10)
  assert.equal(fake.state.replies.length, 1) // even a rate-limit code is not retried
  assert.equal(fake.state.creates.length, 0) // no reply→create fallback
  assert.equal(await runtime.send('after'), true) // the pin held
  const sent = fake.state.replies.at(-1)
  assert.equal(sent.path.message_id, 'cmd')
  assert.equal(sent.data.reply_in_thread, true)
  assert.equal(fake.state.creates.length, 0)
})

test('window: quote anchor follows only input messages (D5)', async (t) => {
  const { runtime, fake, core } = await startHarness(t, {
    config: { outboundQuote: 'last-input' },
  })
  emit(fake, receiveEvent({ messageId: 'om-a', chatId: 'oc-a', text: 'seed' }))
  await waitFor(() => core.length === 1)
  assert.equal(await runtime.send('from A'), true)
  assert.equal(fake.state.replies[0].path.message_id, 'om-a')

  // Re-pin to B: the receipt may quote the command message...
  emit(fake, dmCommand({ messageId: 'om-cmd', chatId: 'oc-b' }))
  await waitForReceipts(fake, 1)
  assert.equal(fake.state.replies[1].path.message_id, 'om-cmd')

  // ...but the command never becomes the anchor for core sends, and A's old
  // anchor is never reused after the window moved.
  assert.equal(await runtime.send('from B unanchored'), true)
  assert.equal(fake.state.creates.length, 1)
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-b')

  // Same-window no-op re-pin: still no core anchor.
  emit(fake, dmCommand({ messageId: 'om-cmd2', chatId: 'oc-b' }))
  await waitForReceipts(fake, 2)
  assert.equal(fake.state.replies.at(-1).path.message_id, 'om-cmd2')
  assert.equal(await runtime.send('still unanchored'), true)
  assert.equal(fake.state.creates.length, 2)

  // Only an input in B refreshes the anchor.
  emit(fake, receiveEvent({ messageId: 'om-b', chatId: 'oc-b', text: 'B input' }))
  await waitFor(() => core.length === 2)
  assert.equal(await runtime.send('from B anchored'), true)
  assert.equal(fake.state.replies.at(-1).path.message_id, 'om-b')
})

test('window: pin decisions follow the ordered async inbound pipeline (D4)', async (t) => {
  let releaseQuote
  const gate = new Promise((resolve) => {
    releaseQuote = resolve
  })
  const { runtime, fake, core } = await startHarness(t, {
    fakeOptions: { onGet: () => gate },
  })

  // A quoted message starts an async quote read; the command arrives while the
  // pipeline is busy and must queue behind it (never jump ahead).
  emit(fake, receiveEvent({
    messageId: 'a-quoted',
    chatId: 'oc-a',
    text: 'first body',
    parentId: 'om-parent',
  }))
  await waitFor(() => fake.state.gets.length === 1)
  emit(fake, dmCommand({ messageId: 'b-cmd', chatId: 'oc-b' }))
  await delay(10)
  assert.deepEqual(core, [])
  assert.equal(receiptCount(fake), 0)

  releaseQuote({
    code: 0,
    data: { items: [{ body: { content: JSON.stringify({ text: 'quoted' }) } }] },
  })
  await waitFor(() => core.length === 1)
  assert.deepEqual(core, ['> quoted\nfirst body']) // bootstrap pins chat A first
  await waitForReceipts(fake, 1) // then the queued command re-pins to B
  assert.equal(fake.state.creates[0].data.receive_id, 'oc-b')
  assert.equal(await runtime.send('out'), true)
  assert.equal(fake.state.creates.at(-1).data.receive_id, 'oc-b')
})
