// Window pinning (/set-window-here) for the WeCom backend: command
// interception before quote assembly, pinned-window filtering, the
// backend-originated receipt on the shared serial chain, and stop draining.
// Contract §15 + impl §2-§4.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createFixture,
  deferred,
  groupFrame,
  singleFrame,
  startReady,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'
const REPLY_BODY = { msgtype: 'markdown', markdown: { content: REPLY } }
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sentTexts(client) {
  return client.sent.map((call) => call.body.markdown.content)
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async () => {
  const fixture = await startReady(createFixture())
  const filtered = [
    { cmd: 'aibot_event_callback', body: {} },
    singleFrame({ msgid: 'f-empty', text: '   ' }),
    singleFrame({ msgid: 'f-image', text: undefined, body: { msgtype: 'image' } }),
    groupFrame({ msgid: 'f-group-empty', text: '@机器人   ' }),
  ]
  for (const frame of filtered) fixture.client.emit('message', frame)
  assert.deepEqual(fixture.core, [])
  assert.equal(await fixture.runtime.send('unpinned'), false) // no output point yet

  fixture.client.emit('message', singleFrame({ msgid: 'first', userid: 'u1', text: 'seed' }))
  assert.deepEqual(fixture.core, ['seed'])
  assert.equal(fixture.client.sent.length, 0) // bootstrap is not a command: no receipt

  // A valid input from another chat is silently ignored (no input, no reply).
  fixture.client.emit('message', singleFrame({ msgid: 'other', userid: 'u2', text: 'other window' }))
  assert.deepEqual(fixture.core, ['seed'])
  assert.equal(fixture.client.sent.length, 0)

  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u1')
  await fixture.runtime.stop()
})

test('window: command pins, replies and never reaches input; no-op re-pin also replies', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({ msgid: 'cmd-1', userid: 'u9', text: COMMAND }))
  await waitFor(() => fixture.client.sent.length === 1)
  assert.deepEqual(fixture.core, [])
  assert.deepEqual(fixture.client.sent[0], { chatId: 'u9', body: REPLY_BODY })

  // The same-window (no-op) re-pin still replies.
  fixture.client.emit('message', singleFrame({ msgid: 'cmd-2', userid: 'u9', text: COMMAND }))
  await waitFor(() => fixture.client.sent.length === 2)
  assert.deepEqual(fixture.client.sent[1], { chatId: 'u9', body: REPLY_BODY })

  assert.equal(await fixture.runtime.send('hello'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u9')
  await fixture.runtime.stop()
})

test('window: group command strips the leading mention; DM whitespace still matches', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', groupFrame({
    msgid: 'g1',
    chatid: 'group-1',
    text: '@机器人 /set-window-here',
  }))
  await waitFor(() => fixture.client.sent.length === 1)
  assert.deepEqual(fixture.core, [])
  assert.deepEqual(fixture.client.sent[0], { chatId: 'group-1', body: REPLY_BODY })

  // DM body is trimmed by normalization; matching uses the trimmed body.
  fixture.client.emit('message', singleFrame({
    msgid: 'd1',
    userid: 'u5',
    text: '  /set-window-here  ',
  }))
  await waitFor(() => fixture.client.sent.length === 2)
  assert.equal(fixture.client.sent[1].chatId, 'u5')
  assert.equal(sentTexts(fixture.client)[1], REPLY)

  fixture.client.emit('message', singleFrame({ msgid: 'd2', userid: 'u5', text: 'hello' }))
  assert.deepEqual(fixture.core, ['hello'])
  await fixture.runtime.stop()
})

test('window: input from another window is silently ignored', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({ msgid: 'seed', userid: 'u1', text: 'seed' }))
  assert.deepEqual(fixture.core, ['seed'])

  fixture.client.emit('message', groupFrame({
    msgid: 'g-other',
    userid: 'u2',
    chatid: 'group-9',
    text: '@机器人 hijack',
  }))
  assert.deepEqual(fixture.core, ['seed']) // no input()
  assert.equal(fixture.client.sent.length, 0) // no reply, no hint

  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u1')
  await fixture.runtime.stop()
})

test('window: a quoted command body matches; hand-typed "> " lines are ordinary input', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({
    msgid: 'q-cmd',
    userid: 'u1',
    text: COMMAND,
    body: { quote: { msgtype: 'text', text: { content: '旧消息' } } },
  }))
  await waitFor(() => fixture.client.sent.length === 1)
  assert.deepEqual(fixture.core, []) // the platform quote never hides the command
  assert.equal(sentTexts(fixture.client)[0], REPLY)

  // A user-typed "> " line is part of the body: not a command.
  fixture.client.emit('message', singleFrame({
    msgid: 'm-hand',
    userid: 'u1',
    text: '> quoted\n/set-window-here',
  }))
  assert.deepEqual(fixture.core, ['> quoted\n/set-window-here'])
  assert.equal(fixture.client.sent.length, 1)
  await fixture.runtime.stop()
})

test('window: args, multiline and case variants are ordinary input in the pinned window', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({ msgid: 'seed', userid: 'u1', text: 'seed' }))
  const variants = [
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
  ]
  variants.forEach((text, index) => {
    fixture.client.emit('message', singleFrame({ msgid: `v${index}`, userid: 'u1', text }))
  })

  assert.deepEqual(fixture.core, ['seed', ...variants])
  assert.equal(fixture.client.sent.length, 0) // no receipt for non-commands
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u1') // window unchanged
  await fixture.runtime.stop()
})

test('window: the reply waits for the in-flight send and is the new window first bubble', async () => {
  const fixture = await startReady(createFixture({ config: { sendTimeoutMs: 5_000 } }))
  const gate = deferred()
  fixture.client.sendHandler = (chatId, body) => (
    body.markdown.content === 'slow' ? gate.promise : Promise.resolve({ errcode: 0 })
  )

  fixture.client.emit('message', singleFrame({ msgid: 'seed', userid: 'u1', text: 'seed' }))
  const slow = fixture.runtime.send('slow')
  await waitFor(() => fixture.client.sent.length === 1)

  fixture.client.emit('message', singleFrame({ msgid: 'cmd', userid: 'u2', text: COMMAND }))
  await delay(5)
  assert.equal(fixture.client.sent.length, 1) // the receipt is queued behind the send

  gate.resolve({ errcode: 0 })
  assert.equal(await slow, true)
  await waitFor(() => fixture.client.sent.length === 2)
  assert.deepEqual(fixture.client.sent[1], { chatId: 'u2', body: REPLY_BODY })

  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u2')
  await fixture.runtime.stop()
})

test('window: a hung reply gives up at its deadline; the chain keeps working', async () => {
  const fixture = await startReady(createFixture({ replyTimeoutMs: 20 }))
  fixture.client.sendHandler = (chatId, body) => (
    body.markdown.content === REPLY ? new Promise(() => {}) : Promise.resolve({ errcode: 0 })
  )

  fixture.client.emit('message', singleFrame({ msgid: 'cmd', userid: 'u1', text: COMMAND }))
  await waitFor(() => fixture.logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('window reply failed')))
  assert.equal(await fixture.runtime.send('still works'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u1')
  await fixture.runtime.stop()
})

test('window: a failed reply only logs; the pin is not rolled back', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.sendHandler = (chatId, body) => (
    body.markdown.content === REPLY
      ? Promise.resolve({ errcode: 45009 })
      : Promise.resolve({ errcode: 0 })
  )

  fixture.client.emit('message', singleFrame({ msgid: 'cmd', userid: 'u1', text: COMMAND }))
  await waitFor(() => fixture.logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('window reply failed')))
  assert.deepEqual(fixture.core, [])
  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u1')
  await fixture.runtime.stop()
})

test('stop: a send queued behind a hung reply settles false and is never delivered', async () => {
  const fixture = await startReady(createFixture({ replyTimeoutMs: 5_000 }))
  fixture.client.sendHandler = (chatId, body) => (
    body.markdown.content === REPLY ? new Promise(() => {}) : Promise.resolve({ errcode: 0 })
  )

  fixture.client.emit('message', singleFrame({ msgid: 'cmd', userid: 'u1', text: COMMAND }))
  await waitFor(() => fixture.client.sent.length === 1) // the hung reply holds the chain
  const queued = fixture.runtime.send('queued')
  await fixture.runtime.stop()
  assert.equal(await queued, false)
  assert.equal(sentTexts(fixture.client).includes('queued'), false)
})

test('stop: a reply queued behind an in-flight send is never attempted', async () => {
  const fixture = await startReady(createFixture({ config: { sendTimeoutMs: 5_000 } }))
  const gate = deferred()
  fixture.client.sendHandler = () => gate.promise

  fixture.client.emit('message', singleFrame({ msgid: 'seed', userid: 'u1', text: 'seed' }))
  const slow = fixture.runtime.send('slow')
  await waitFor(() => fixture.client.sent.length === 1)
  fixture.client.emit('message', singleFrame({ msgid: 'cmd', userid: 'u2', text: COMMAND }))
  assert.equal(fixture.client.sent.length, 1)

  await fixture.runtime.stop()
  assert.equal(await slow, false)
  assert.equal(fixture.client.sent.length, 1) // the receipt op skipped on `stopped`

  gate.resolve({ errcode: 0 })
  await delay(5)
  assert.equal(fixture.client.sent.length, 1)
  assert.equal(fixture.client.disconnectCalls, 1)
})

test('window: multiple commands reply in chain order; the final pin is the last command', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({ msgid: 'seed', userid: 'u1', text: 'seed' }))
  fixture.client.emit('message', singleFrame({ msgid: 'c1', userid: 'u2', text: COMMAND }))
  fixture.client.emit('message', groupFrame({
    msgid: 'c2',
    chatid: 'group-2',
    text: '@机器人 /set-window-here',
  }))
  fixture.client.emit('message', singleFrame({ msgid: 'c3', userid: 'u1', text: COMMAND }))

  await waitFor(() => fixture.client.sent.length === 3)
  assert.deepEqual(fixture.core, ['seed'])
  assert.deepEqual(fixture.client.sent.map((call) => call.chatId), ['u2', 'group-2', 'u1'])
  assert.ok(fixture.client.sent.every((call) => call.body.markdown.content === REPLY))

  assert.equal(await fixture.runtime.send('out'), true)
  assert.equal(fixture.client.sent.at(-1).chatId, 'u1')
  await fixture.runtime.stop()
})

test('window: a deadline that fires while queued skips dispatch and settles false', async () => {
  const fixture = await startReady(createFixture({
    config: { sendTimeoutMs: 40 },
    replyTimeoutMs: 5_000,
  }))
  const replyGate = deferred()
  fixture.client.sendHandler = (chatId, body) => (
    body.markdown.content === REPLY ? replyGate.promise : Promise.resolve({ errcode: 0 })
  )

  fixture.client.emit('message', singleFrame({ msgid: 'cmd', userid: 'u1', text: COMMAND }))
  await waitFor(() => fixture.client.sent.length === 1) // the hung reply holds the chain
  const queued = fixture.runtime.send('late') // its deadline starts at the call site
  assert.equal(await queued, false)

  // Release the receipt without stop so the queued send op actually runs; its
  // deadline already settled the item, so dispatch must skip it (D8).
  replyGate.resolve({ errcode: 0 })
  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(sentTexts(fixture.client).includes('late'), false)
  assert.deepEqual(sentTexts(fixture.client), [REPLY, 'after'])
  await fixture.runtime.stop()
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async () => {
  const fixture = await startReady(createFixture({ config: { allowedUsers: ['u-ok'] } }))

  fixture.client.emit('message', singleFrame({ msgid: 'bad-dm', userid: 'u-bad', text: COMMAND }))
  fixture.client.emit('message', groupFrame({
    msgid: 'bad-group',
    userid: 'u-bad',
    chatid: 'group-2',
    text: '@机器人 /set-window-here',
  }))
  await delay(5)
  assert.deepEqual(fixture.core, [])
  assert.equal(fixture.client.sent.length, 0)
  assert.equal(await fixture.runtime.send('x'), false) // rejected commands never pinned

  fixture.client.emit('message', singleFrame({ msgid: 'ok-cmd', userid: 'u-ok', text: COMMAND }))
  await waitFor(() => fixture.client.sent.length === 1)
  assert.equal(fixture.client.sent[0].chatId, 'u-ok')
  assert.equal(await fixture.runtime.send('x'), true)
  await fixture.runtime.stop()
})

test('stop: a command delivered during shutdown is ignored — no pin move, no receipt', async () => {
  const fixture = await startReady(createFixture())
  fixture.client.emit('message', singleFrame({ msgid: 'seed', userid: 'u1', text: 'seed' }))
  const handler = fixture.client.listeners('message')[0]

  await fixture.runtime.stop()
  handler(singleFrame({ msgid: 'late-cmd', userid: 'u2', text: COMMAND }))

  assert.deepEqual(fixture.core, ['seed'])
  assert.equal(fixture.client.sent.length, 0)
  assert.equal(await fixture.runtime.send('after'), false)
})
