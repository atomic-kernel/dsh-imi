import test from 'node:test'
import assert from 'node:assert/strict'

import {
  BOT,
  botCommandEntity,
  createClock,
  groupUpdate,
  mentionEntity,
  privateUpdate,
  startFixture,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const SET_WINDOW = '/set-window-here'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function calls(fixture) {
  return fixture.api.state.sendCalls
}

function receiptCount(fixture) {
  return calls(fixture).filter((call) => call.text === REPLY).length
}

async function waitForReceipts(fixture, count) {
  await waitFor(() => receiptCount(fixture) === count)
}

async function seedPrivate(fixture, overrides = {}) {
  fixture.api.pushUpdates([privateUpdate({ updateId: 1, messageId: 10, ...overrides })])
  await waitFor(() => fixture.core.length >= 1)
}

function dmCommand({ updateId, messageId = 1, chatId = 500, fromId = 1001, message = {} } = {}) {
  return privateUpdate({ updateId, messageId, chatId, fromId, text: SET_WINDOW, message })
}

function groupCommand({ updateId, messageId = 1, chatId = -100500, threadId, text } = {}) {
  const commandText = text ?? `/set-window-here@${BOT.username}`
  return groupUpdate({
    updateId,
    messageId,
    chatId,
    text: commandText,
    entities: [botCommandEntity(commandText)],
    message: threadId === undefined ? {} : { message_thread_id: threadId },
  })
}

function groupMessage({
  updateId, messageId = 1, chatId = -100500, threadId, text, entities,
} = {}) {
  return groupUpdate({
    updateId,
    messageId,
    chatId,
    text,
    entities,
    message: threadId === undefined ? {} : { message_thread_id: threadId },
  })
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 100 } })

  // None of these are valid inputs: bot sender, attachment-only, unaddressed
  // group text, mention stripped to empty. None may pin the window.
  fixture.api.pushUpdates([
    privateUpdate({ updateId: 100, messageId: 1, message: { from: { id: BOT.id } } }),
    privateUpdate({ updateId: 101, messageId: 2, text: null, message: { photo: [{ file_id: 'p' }] } }),
    groupUpdate({ updateId: 102, messageId: 3, text: `@${BOT.username} plain`, entities: [] }),
    groupUpdate({ updateId: 103, messageId: 4, text: `@${BOT.username}   ` }),
  ])
  await sleep(10)
  assert.deepEqual(fixture.core, [])
  assert.equal(calls(fixture).length, 0)
  assert.equal(await fixture.runtime.send('before pin'), false) // bootstrap not reached

  // The first valid input pins chat 500; a different chat is then ignored.
  fixture.api.pushUpdates([privateUpdate({ updateId: 104, messageId: 5, text: 'first' })])
  await waitFor(() => fixture.core.length === 1)
  fixture.api.pushUpdates([
    privateUpdate({ updateId: 105, messageId: 6, chatId: 501, text: 'other window' }),
  ])
  await sleep(10)
  assert.deepEqual(fixture.core, ['first'])
  assert.equal(calls(fixture).length, 0) // silent ignore: nothing was sent

  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(calls(fixture)[0].chatId, 500)
})

test('window: command pins and replies without reaching input (group and DM)', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 200 } })

  const mentionText = `@${BOT.username} /set-window-here`
  fixture.api.pushUpdates([groupUpdate({
    updateId: 200,
    messageId: 1,
    chatId: -100500,
    text: mentionText,
    entities: [mentionEntity(mentionText)],
  })])
  await waitForReceipts(fixture, 1)
  assert.deepEqual(fixture.core, [])
  assert.equal(calls(fixture)[0].chatId, -100500)
  assert.equal(calls(fixture)[0].text, REPLY)
  assert.equal(Object.hasOwn(calls(fixture)[0], 'replyToMessageId'), false)

  // Any chat may re-pin, including a DM.
  fixture.api.pushUpdates([dmCommand({ updateId: 201, messageId: 2, chatId: 501 })])
  await waitForReceipts(fixture, 2)
  assert.equal(calls(fixture)[1].chatId, 501)
  assert.deepEqual(fixture.core, [])

  fixture.api.pushUpdates([privateUpdate({ updateId: 202, messageId: 3, chatId: 501, text: 'hello' })])
  await waitFor(() => fixture.core.length === 1)
  assert.deepEqual(fixture.core, ['hello'])
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.equal(calls(fixture).at(-1).chatId, 501)
})

test('window: same-window no-op re-pin still replies', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 300 } })
  await seedPrivate(fixture, { updateId: 300, messageId: 1, chatId: 500, text: 'seed' })

  fixture.api.pushUpdates([dmCommand({ updateId: 301, messageId: 2, chatId: 500 })])
  await waitForReceipts(fixture, 1)
  fixture.api.pushUpdates([dmCommand({ updateId: 302, messageId: 3, chatId: 500 })])
  await waitForReceipts(fixture, 2)

  assert.deepEqual(fixture.core, ['seed']) // the command never enters input
  assert.deepEqual(calls(fixture).map((call) => [call.chatId, call.text]), [
    [500, REPLY],
    [500, REPLY],
  ])
})

test('window: input from other windows is silently ignored', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 400 } })
  await seedPrivate(fixture, { updateId: 400, messageId: 1, chatId: 500, text: 'seed' })

  fixture.api.pushUpdates([
    privateUpdate({ updateId: 401, messageId: 2, chatId: 501, text: 'dm elsewhere' }),
    groupMessage({
      updateId: 402,
      messageId: 3,
      chatId: -100900,
      text: `@${BOT.username} elsewhere`,
    }),
  ])
  await sleep(20)
  assert.deepEqual(fixture.core, ['seed'])
  assert.equal(calls(fixture).length, 0) // no reply, no error bubble, no hint
  assert.equal(fixture.logger.entries.some(
    (entry) => entry.level === 'warn' && entry.args[0].includes('elsewhere'),
  ), false)
})

test('window: platform-quoted command body is recognized; hand-typed "> " lines are not', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 500 } })
  await seedPrivate(fixture, { updateId: 500, messageId: 1, chatId: 500, text: 'seed' })

  fixture.api.pushUpdates([dmCommand({
    updateId: 501,
    messageId: 2,
    chatId: 500,
    message: { reply_to_message: { message_id: 1, text: 'old message' } },
  })])
  await waitForReceipts(fixture, 1)
  assert.deepEqual(fixture.core, ['seed']) // the platform quote never hides the command

  fixture.api.pushUpdates([privateUpdate({
    updateId: 502,
    messageId: 3,
    chatId: 500,
    text: `> quoted\n${SET_WINDOW}`,
  })])
  await waitFor(() => fixture.core.length === 2)
  assert.equal(fixture.core[1], `> quoted\n${SET_WINDOW}`)
  assert.equal(receiptCount(fixture), 1) // hand-typed "> " is body, not a command

  fixture.api.pushUpdates([privateUpdate({
    updateId: 503,
    messageId: 4,
    chatId: 500,
    text: SET_WINDOW,
    message: { reply_to_message: { message_id: 2, text: 'old message' } },
  })])
  await waitForReceipts(fixture, 2)
  assert.deepEqual(fixture.core, ['seed', `> quoted\n${SET_WINDOW}`])
})

test('window: args, multiline, extra text and different case are not commands', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 600 } })
  await seedPrivate(fixture, { updateId: 600, messageId: 1, chatId: 500, text: 'seed' })

  fixture.api.pushUpdates([
    privateUpdate({ updateId: 601, messageId: 2, chatId: 500, text: `${SET_WINDOW} now` }),
    privateUpdate({ updateId: 602, messageId: 3, chatId: 500, text: `${SET_WINDOW}\nsecond line` }),
    privateUpdate({ updateId: 603, messageId: 4, chatId: 500, text: '/Set-Window-Here' }),
  ])
  await waitFor(() => fixture.core.length === 4)
  assert.deepEqual(fixture.core, [
    'seed',
    `${SET_WINDOW} now`,
    `${SET_WINDOW}\nsecond line`,
    '/Set-Window-Here',
  ])
  assert.equal(calls(fixture).length, 0) // no receipts for non-commands
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.equal(calls(fixture).at(-1).chatId, 500)
})

test('window: receipt waits for the in-flight send and is the new window first bubble', async (t) => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 1_000, sendLimitPerMinute: 30 },
    stateOptions: { cursor: 700 },
    apiOptions: {
      onSend({ text }) {
        if (text === 'slow') return gate.then(() => ({ message_id: 1 }))
        return Promise.resolve({ message_id: 2 })
      },
    },
  })
  await seedPrivate(fixture, { updateId: 700, messageId: 1, chatId: 500, text: 'seed' })

  const slow = fixture.runtime.send('slow') // in flight to the old window
  await waitFor(() => calls(fixture).length === 1)

  fixture.api.pushUpdates([dmCommand({ updateId: 701, messageId: 2, chatId: 501 })])
  await sleep(10)
  assert.equal(calls(fixture).length, 1) // the receipt is queued behind the send

  release()
  assert.equal(await slow, true)
  await waitForReceipts(fixture, 1)
  const receipt = calls(fixture)[1]
  assert.equal(receipt.chatId, 501) // new window, first physical bubble
  assert.equal(receipt.text, REPLY)
  assert.equal(calls(fixture)[0].chatId, 500) // the old target snapshot stayed

  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(calls(fixture).at(-1).chatId, 501)
})

test('window: a hung receipt is abandoned at its deadline; the chain keeps working', async (t) => {
  const fixture = await startFixture(t, {
    runtimeOptions: { replyTimeoutMs: 20 },
    stateOptions: { cursor: 800 },
    config: { sendTimeoutMs: 500, sendLimitPerMinute: 30 },
    apiOptions: {
      onSend({ text }) {
        if (text === REPLY) return new Promise(() => {}) // never settles
        return Promise.resolve({ message_id: 2 })
      },
    },
  })

  fixture.api.pushUpdates([dmCommand({ updateId: 800, messageId: 1, chatId: 500 })])
  await waitForReceipts(fixture, 1)
  await sleep(40) // the receipt deadline (20ms) passes and the op is abandoned
  assert.equal(await fixture.runtime.send('still works'), true)
  assert.equal(calls(fixture).at(-1).text, 'still works')
})

test('window: stop skips a send queued behind a hung receipt (settles false)', async (t) => {
  const fixture = await startFixture(t, {
    runtimeOptions: { replyTimeoutMs: 60_000 },
    stateOptions: { cursor: 900 },
    config: { sendTimeoutMs: 5_000, sendLimitPerMinute: 30 },
    apiOptions: {
      onSend({ text }) {
        if (text === REPLY) return new Promise(() => {}) // hung receipt
        return Promise.resolve({ message_id: 2 })
      },
    },
  })

  fixture.api.pushUpdates([dmCommand({ updateId: 900, messageId: 1, chatId: 500 })])
  await waitForReceipts(fixture, 1)

  const queued = fixture.runtime.send('queued') // queued behind the hung receipt
  await fixture.runtime.stop()
  assert.equal(await queued, false)
  assert.equal(calls(fixture).some((call) => call.text === 'queued'), false)
})

test('window: stop abandons a receipt queued behind an in-flight send', async (t) => {
  const fixture = await startFixture(t, {
    stateOptions: { cursor: 1_000 },
    config: { sendTimeoutMs: 5_000, sendLimitPerMinute: 30 },
    apiOptions: {
      onSend({ text, signal }) {
        if (text === 'slow') {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
            }, { once: true })
          })
        }
        return Promise.resolve({ message_id: 2 })
      },
    },
  })
  await seedPrivate(fixture, { updateId: 1_000, messageId: 1, chatId: 500, text: 'seed' })

  const slow = fixture.runtime.send('slow')
  await waitFor(() => calls(fixture).length === 1)
  fixture.api.pushUpdates([dmCommand({ updateId: 1_001, messageId: 2, chatId: 501 })])
  await sleep(10)

  await fixture.runtime.stop()
  assert.equal(await slow, false)
  assert.deepEqual(calls(fixture).map((call) => [call.chatId, call.text]), [[500, 'slow']])
})

test('window: multiple commands reply in chain order; the final pin is the last command', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 1_100 } })
  await seedPrivate(fixture, { updateId: 1_100, messageId: 1, chatId: 500, text: 'seed' })

  fixture.api.pushUpdates([
    groupCommand({ updateId: 1_101, messageId: 2, chatId: -100900, threadId: 7 }),
    dmCommand({ updateId: 1_102, messageId: 3, chatId: 501 }),
    groupCommand({ updateId: 1_103, messageId: 4, chatId: -100901 }),
  ])
  await waitForReceipts(fixture, 3)
  assert.deepEqual(calls(fixture).map((call) => [call.chatId, call.text]), [
    [-100900, REPLY],
    [501, REPLY],
    [-100901, REPLY],
  ])
  assert.deepEqual(fixture.core, ['seed'])

  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(calls(fixture).at(-1).chatId, -100901)
})

test('window: send deadline firing while queued skips dispatch and settles false', async (t) => {
  const fixture = await startFixture(t, {
    config: { sendTimeoutMs: 30, sendLimitPerMinute: 30 },
    runtimeOptions: { replyTimeoutMs: 5_000 },
    stateOptions: { cursor: 1_200 },
    apiOptions: {
      onSend({ text }) {
        if (text === REPLY) return sleep(80).then(() => ({ message_id: 1 }))
        return Promise.resolve({ message_id: 2 })
      },
    },
  })

  fixture.api.pushUpdates([dmCommand({ updateId: 1_200, messageId: 1, chatId: 500 })])
  await waitForReceipts(fixture, 1)

  const queued = fixture.runtime.send('late') // deadline 30ms; op starts after 80ms
  assert.equal(await queued, false)
  assert.equal(calls(fixture).some((call) => call.text === 'late'), false)

  await sleep(80) // let the receipt finish
  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(calls(fixture).at(-1).text, 'after')
})

test('window: allowedUsers rejects the command before interception', async (t) => {
  const fixture = await startFixture(t, {
    config: { allowedUsers: ['1001'] },
    stateOptions: { cursor: 1_300 },
  })

  fixture.api.pushUpdates([
    dmCommand({ updateId: 1_300, messageId: 1, chatId: 500, fromId: 1002 }),
    groupCommand({ updateId: 1_301, messageId: 2, chatId: -100900 }),
  ])
  await sleep(20)
  assert.deepEqual(fixture.core, [])
  assert.equal(calls(fixture).length, 0)
  assert.equal(await fixture.runtime.send('x'), false) // nobody hijacked the pin

  fixture.api.pushUpdates([dmCommand({ updateId: 1_302, messageId: 3, chatId: 502, fromId: 1001 })])
  await waitForReceipts(fixture, 1)
  assert.equal(calls(fixture)[0].chatId, 502)
  assert.equal(await fixture.runtime.send('x'), true)
})

test('window: a command after stop is ignored — no pin move, no receipt', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 1_400 } })
  await seedPrivate(fixture, { updateId: 1_400, messageId: 1, chatId: 500, text: 'seed' })
  await fixture.runtime.stop()

  fixture.api.pushUpdates([dmCommand({ updateId: 1_401, messageId: 2, chatId: 501 })])
  await sleep(10)
  assert.deepEqual(fixture.core, ['seed'])
  assert.equal(calls(fixture).length, 0)
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('window: forum topic is part of the window identity (General vs topic)', async (t) => {
  const fixture = await startFixture(t, { stateOptions: { cursor: 1_500 } })

  // First valid input pins the chat's General (no message_thread_id).
  fixture.api.pushUpdates([groupMessage({
    updateId: 1_500,
    messageId: 1,
    chatId: -100777,
    text: `@${BOT.username} general`,
  })])
  await waitFor(() => fixture.core.length === 1)
  assert.equal(await fixture.runtime.send('to general'), true)
  assert.equal(calls(fixture)[0].chatId, -100777)
  assert.equal(Object.hasOwn(calls(fixture)[0], 'messageThreadId'), false)

  // A command in topic 12 of the same group pins a different window.
  fixture.api.pushUpdates([groupCommand({
    updateId: 1_501,
    messageId: 2,
    chatId: -100777,
    threadId: 12,
  })])
  await waitForReceipts(fixture, 1)
  assert.equal(calls(fixture)[1].messageThreadId, 12)

  // General is now another window: silent ignore; topic 12 still works.
  fixture.api.pushUpdates([
    groupMessage({
      updateId: 1_502,
      messageId: 3,
      chatId: -100777,
      text: `@${BOT.username} general elsewhere`,
    }),
    groupMessage({
      updateId: 1_503,
      messageId: 4,
      chatId: -100777,
      threadId: 12,
      text: `@${BOT.username} topic hi`,
    }),
  ])
  await waitFor(() => fixture.core.length === 2)
  assert.deepEqual(fixture.core, ['general', 'topic hi'])
  assert.equal(await fixture.runtime.send('to topic'), true)
  assert.equal(calls(fixture).at(-1).messageThreadId, 12)

  // Re-pinning back to General moves the window again.
  fixture.api.pushUpdates([groupCommand({
    updateId: 1_504,
    messageId: 5,
    chatId: -100777,
  })])
  await waitForReceipts(fixture, 2)
  assert.equal(Object.hasOwn(calls(fixture).at(-1), 'messageThreadId'), false)
  assert.equal(await fixture.runtime.send('back to general'), true)
  assert.equal(Object.hasOwn(calls(fixture).at(-1), 'messageThreadId'), false)
})

test('window: stop aborts an in-flight receipt so it cannot land afterwards', async (t) => {
  let aborted = false
  const fixture = await startFixture(t, {
    stateOptions: { cursor: 1_700 },
    config: { sendTimeoutMs: 5_000, sendLimitPerMinute: 30 },
    apiOptions: {
      onSend({ text, signal }) {
        if (text === REPLY) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              aborted = true
              reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }))
            }, { once: true })
          })
        }
        return Promise.resolve({ message_id: 2 })
      },
    },
  })

  fixture.api.pushUpdates([dmCommand({ updateId: 1_700, messageId: 1, chatId: 500 })])
  await waitForReceipts(fixture, 1) // the receipt is in flight
  await fixture.runtime.stop()
  assert.equal(aborted, true) // stop aborted the platform call
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('window: the receipt counts against the per-chat send budget', async (t) => {
  const clock = createClock(0)
  const fixture = await startFixture(t, {
    clock,
    stateOptions: { cursor: 1_800 },
    config: { sendLimitPerMinute: 1, sendTimeoutMs: 120_000 },
  })

  fixture.api.pushUpdates([dmCommand({ updateId: 1_800, messageId: 1, chatId: 500 })])
  await waitForReceipts(fixture, 1)
  await sleep(5) // let the successful receipt record its budget stamp
  assert.deepEqual(clock.sleeps, []) // the receipt itself had a free slot

  // The single per-minute slot is now taken by the receipt, so the next send
  // waits for the budget window instead of exceeding the platform limit.
  assert.equal(await fixture.runtime.send('after receipt'), true)
  assert.deepEqual(clock.sleeps, [60_000])
  assert.deepEqual(calls(fixture).map((call) => call.text), [REPLY, 'after receipt'])
})

test('window: quote anchor follows only input messages (D5)', async (t) => {
  const fixture = await startFixture(t, {
    config: { outboundQuote: 'last-input', sendTimeoutMs: 1_000, sendLimitPerMinute: 30 },
    stateOptions: { cursor: 1_600 },
  })
  await seedPrivate(fixture, { updateId: 1_600, messageId: 100, chatId: 500, text: 'seed' })

  assert.equal(await fixture.runtime.send('from A'), true)
  assert.equal(calls(fixture).at(-1).replyToMessageId, 100) // A anchor

  // Re-pin to B: the receipt may quote the command message...
  fixture.api.pushUpdates([dmCommand({ updateId: 1_601, messageId: 200, chatId: 501 })])
  await waitForReceipts(fixture, 1)
  assert.equal(calls(fixture).at(-1).replyToMessageId, 200)

  // ...but the command never becomes the anchor for core sends, and A's old
  // anchor is never reused after the window moved.
  assert.equal(await fixture.runtime.send('from B unanchored'), true)
  assert.equal(Object.hasOwn(calls(fixture).at(-1), 'replyToMessageId'), false)

  // Same-window no-op re-pin: still no anchor.
  fixture.api.pushUpdates([dmCommand({ updateId: 1_602, messageId: 201, chatId: 501 })])
  await waitForReceipts(fixture, 2)
  assert.equal(calls(fixture).at(-1).replyToMessageId, 201)
  assert.equal(await fixture.runtime.send('from B still unanchored'), true)
  assert.equal(Object.hasOwn(calls(fixture).at(-1), 'replyToMessageId'), false)

  // Only an input in B refreshes the anchor.
  fixture.api.pushUpdates([privateUpdate({
    updateId: 1_603, messageId: 202, chatId: 501, text: 'B input',
  })])
  await waitFor(() => fixture.core.length === 2)
  assert.equal(await fixture.runtime.send('from B anchored'), true)
  assert.equal(calls(fixture).at(-1).replyToMessageId, 202)
})
