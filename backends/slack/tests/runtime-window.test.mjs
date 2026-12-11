// Window pinning (/set-window-here) for the Slack backend: command interception
// on the normalized body, pinned-window filtering (channel + thread), the
// backend-originated receipt on the shared serial chain, and stop draining.
// Contract §15 + impl §2-§4.
//
// Slack events carry no quoted-message snapshot and this backend assembles no
// quote block, so D3's "strip '> ' lines after assembly" surface is N/A here:
// the command is matched directly on the mention-stripped, trimmed body before
// input(), and a user-typed "> " line stays ordinary body text.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createFakeApi,
  deferred,
  eventEnvelope,
  startReadyRuntime,
  tick,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'

let sequence = 0

async function emit(socket, event = {}, eventId) {
  sequence += 1
  socket.emitMessage(eventEnvelope({ eventId: eventId ?? `Ev-window-${sequence}`, event }))
  await tick()
}

function posted(calls) {
  return calls.post.map(({ channelId, text, threadTs }) => ({ channelId, text, threadTs }))
}

function postTexts(calls) {
  return calls.post.map((call) => call.text)
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  // None of these is a valid input: none pins the window.
  await emit(socket, { bot_id: 'B1', text: 'bot' })
  await emit(socket, { user: 'UBOT', text: 'self' })
  await emit(socket, { text: '   ' })
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C111',
    text: '<@UBOT>',
  })
  await emit(socket, {
    type: 'message',
    channel_type: 'channel',
    channel: 'C222',
    text: 'not mentioned',
  })
  assert.deepEqual(callsToCore, [])
  assert.equal(calls.post.length, 0)
  assert.equal(await runtime.send('unpinned'), false)

  // First valid input pins D111; the bootstrap never replies.
  await emit(socket, { channel: 'D111', text: 'seed' })
  assert.deepEqual(callsToCore, ['seed'])
  assert.equal(calls.post.length, 0)

  // A valid input from another window is silently ignored.
  await emit(socket, { channel: 'D222', text: 'other window' })
  assert.deepEqual(callsToCore, ['seed'])
  assert.equal(calls.post.length, 0)

  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(posted(calls), [{ channelId: 'D111', text: 'out', threadTs: null }])
  await runtime.stop()
})

test('window: command pins, replies and never reaches input; no-op re-pin also replies', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  // DM bodies are trimmed by normalization, so surrounding spaces still match.
  await emit(socket, { text: `  ${COMMAND}  ` })
  await waitFor(() => calls.post.length === 1)
  assert.deepEqual(callsToCore, [])
  assert.deepEqual(posted(calls), [{ channelId: 'D123', text: REPLY, threadTs: null }])

  // Same-window (no-op) re-pin still replies.
  await emit(socket, { text: COMMAND })
  await waitFor(() => calls.post.length === 2)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'D123', text: REPLY, threadTs: null })

  // The pinned window now accepts normal input.
  await emit(socket, { text: 'hello' })
  assert.deepEqual(callsToCore, ['hello'])
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'D123', text: 'ok', threadTs: null })
  await runtime.stop()
})

test('window: mention-stripped command pins; receipt targets the command thread', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  // app_mention: the bot mention is stripped before matching. A channel root
  // mention roots its output thread at the mention ts (existing output point).
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C123',
    ts: '111.001',
    text: '<@UBOT> /set-window-here',
  })
  await waitFor(() => calls.post.length === 1)
  assert.deepEqual(callsToCore, [])
  assert.deepEqual(posted(calls)[0], { channelId: 'C123', text: REPLY, threadTs: '111.001' })

  // A command inside a channel thread replies in that thread.
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C999',
    ts: '222.002',
    thread_ts: '200.001',
    text: '<@UBOT> /set-window-here',
  })
  await waitFor(() => calls.post.length === 2)
  assert.deepEqual(posted(calls)[1], { channelId: 'C999', text: REPLY, threadTs: '200.001' })

  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'C999', text: 'out', threadTs: '200.001' })
  await runtime.stop()
})

test('window: thread is part of the window key (DM and channel)', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  // Pin the DM top level: a DM thread is another window.
  await emit(socket, { text: 'seed' })
  await emit(socket, { text: 'dm thread', thread_ts: '99.001' })
  assert.deepEqual(callsToCore, ['seed'])

  // A command inside the DM thread re-pins to that thread.
  await emit(socket, { text: COMMAND, thread_ts: '99.001' })
  await waitFor(() => calls.post.length === 1)
  assert.deepEqual(posted(calls)[0], { channelId: 'D123', text: REPLY, threadTs: '99.001' })

  await emit(socket, { text: 'thread msg', thread_ts: '99.001' })
  await emit(socket, { text: 'top level again' }) // silently ignored now
  assert.deepEqual(callsToCore, ['seed', 'thread msg'])

  // Channel root mention roots a thread at its ts: a reply in that thread is
  // the same window, a second root mention in the same channel is not.
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C1',
    ts: '300.001',
    text: '<@UBOT> /set-window-here',
  })
  await waitFor(() => calls.post.length === 2)
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C1',
    ts: '301.001',
    thread_ts: '300.001',
    text: '<@UBOT> in thread',
  })
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C1',
    ts: '302.001',
    text: '<@UBOT> second root',
  })
  assert.deepEqual(callsToCore, ['seed', 'thread msg', 'in thread'])

  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'C1', text: 'out', threadTs: '300.001' })
  await runtime.stop()
})

test('window: hand-typed "> ", args, multiline, case and DM mention are not commands', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  await emit(socket, { text: 'seed' }) // pins D123 top level
  const variants = [
    '> quoted\n/set-window-here', // user-typed quote line: part of the body
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
    '<@UBOT> /set-window-here', // DM does not strip bot mentions
  ]
  for (const text of variants) await emit(socket, { text })

  assert.deepEqual(callsToCore, ['seed', ...variants])
  assert.equal(calls.post.length, 0) // no receipt for non-commands
  assert.equal(await runtime.send('ok'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'D123', text: 'ok', threadTs: null })
  await runtime.stop()
})

test('window: receipt is queued behind the in-flight send and is the new window first bubble', async () => {
  const gate = deferred()
  const fakeApi = createFakeApi({
    postImpl: (options) => (
      options.text === 'slow' ? gate.promise : Promise.resolve({ ok: true })
    ),
  })
  const { runtime, socket, calls } = await startReadyRuntime({ fakeApi })
  await emit(socket, { channel: 'D111', text: 'seed' })
  const slow = runtime.send('slow') // in flight to D111
  await waitFor(() => calls.post.length === 1)

  await emit(socket, { channel: 'D222', text: COMMAND })
  assert.equal(calls.post.length, 1) // the receipt waits on the serial chain

  gate.resolve({ ok: true })
  assert.equal(await slow, true)
  await waitFor(() => calls.post.length === 2)
  assert.deepEqual(posted(calls)[1], { channelId: 'D222', text: REPLY, threadTs: null })

  assert.equal(await runtime.send('after'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'D222', text: 'after', threadTs: null })
  await runtime.stop()
})

test('window: a hung receipt gives up at its deadline; the chain keeps working', async () => {
  const fakeApi = createFakeApi({
    postImpl: (options) => (
      options.text === REPLY ? new Promise(() => {}) : Promise.resolve({ ok: true })
    ),
  })
  const { runtime, socket, calls, timers, logger } = await startReadyRuntime({
    fakeApi,
    replyTimeoutMs: 50,
  })
  await emit(socket, { text: COMMAND })
  await waitFor(() => calls.post.length === 1) // receipt in flight and hung
  assert.ok(timers.size() >= 1)
  timers.fireAll()
  await waitFor(() => logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('window reply abandoned')))

  assert.equal(await runtime.send('still works'), true)
  assert.deepEqual(posted(calls).at(-1), {
    channelId: 'D123', text: 'still works', threadTs: null,
  })
  await runtime.stop()
})

test('window: a failed receipt only logs; the pin is not rolled back', async () => {
  const fakeApi = createFakeApi({
    postImpl: (options) => (options.text === REPLY
      ? Promise.reject(Object.assign(new Error('rejected'), { code: 'API_ERROR' }))
      : Promise.resolve({ ok: true })),
  })
  const { runtime, socket, calls, logger } = await startReadyRuntime({ fakeApi })
  await emit(socket, { text: COMMAND })
  await waitFor(() => logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('window reply abandoned')))

  assert.equal(await runtime.send('after'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'D123', text: 'after', threadTs: null })
  await runtime.stop()
})

test('stop: a send queued behind a hung receipt settles false and is never delivered', async () => {
  const fakeApi = createFakeApi({
    postImpl: (options) => (
      options.text === REPLY ? new Promise(() => {}) : Promise.resolve({ ok: true })
    ),
  })
  const { runtime, socket, calls } = await startReadyRuntime({
    fakeApi,
    replyTimeoutMs: 5_000,
  })
  await emit(socket, { text: COMMAND })
  await waitFor(() => calls.post.length === 1) // the hung receipt holds the chain

  const queued = runtime.send('queued')
  await runtime.stop()
  assert.equal(await queued, false)
  assert.equal(postTexts(calls).includes('queued'), false)
})

test('stop: a receipt queued behind an in-flight send is never attempted', async () => {
  const gate = deferred()
  const fakeApi = createFakeApi({ postImpl: () => gate.promise })
  const { runtime, socket, calls } = await startReadyRuntime({ fakeApi })
  await emit(socket, { channel: 'D111', text: 'seed' })
  const slow = runtime.send('slow') // in flight
  await waitFor(() => calls.post.length === 1)
  await emit(socket, { channel: 'D222', text: COMMAND })
  assert.equal(calls.post.length, 1)

  await runtime.stop()
  assert.equal(await slow, false)
  assert.equal(calls.post.length, 1) // the receipt op skipped on `stopped`

  gate.resolve({ ok: true })
  await tick()
  assert.equal(calls.post.length, 1)
})

test('window: multiple commands reply in chain order; the final pin is the last command', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  await emit(socket, { text: 'seed' }) // pins D123 top level
  await emit(socket, { channel: 'D2', text: COMMAND })
  await emit(socket, { channel: 'D2', thread_ts: '88.001', text: COMMAND })
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C3',
    ts: '77.001',
    thread_ts: '70.001',
    text: '<@UBOT> /set-window-here',
  })
  await waitFor(() => calls.post.length === 3)

  assert.deepEqual(callsToCore, ['seed'])
  assert.deepEqual(posted(calls), [
    { channelId: 'D2', text: REPLY, threadTs: null },
    { channelId: 'D2', text: REPLY, threadTs: '88.001' },
    { channelId: 'C3', text: REPLY, threadTs: '70.001' },
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(posted(calls).at(-1), { channelId: 'C3', text: 'out', threadTs: '70.001' })
  await runtime.stop()
})

test('window: a deadline that fires while queued skips dispatch and settles false', async () => {
  const gate = deferred()
  const fakeApi = createFakeApi({
    postImpl: (options) => (options.text === REPLY ? gate.promise : Promise.resolve({ ok: true })),
  })
  const { runtime, socket, calls, timers } = await startReadyRuntime({
    fakeApi,
    config: { sendTimeoutMs: 40 },
    replyTimeoutMs: 5_000,
  })
  await emit(socket, { text: COMMAND })
  await waitFor(() => calls.post.length === 1) // the hung receipt holds the chain

  const queued = runtime.send('late') // deadline starts at the call site
  assert.equal(timers.fireByMs(40), true) // only the queued send deadline fires
  assert.equal(await queued, false)

  // Release the receipt so the queued op actually runs; the deadline already
  // settled the item, so dispatch must skip it (D8).
  gate.resolve({ ok: true })
  assert.equal(await runtime.send('after'), true)
  assert.equal(postTexts(calls).includes('late'), false)
  assert.deepEqual(postTexts(calls), [REPLY, 'after'])
  await runtime.stop()
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async () => {
  const { runtime, socket, calls } = await startReadyRuntime({
    config: { allowedUsers: ['UALLOWED'] },
  })
  await emit(socket, { text: COMMAND }) // U123 is not allowed
  await emit(socket, {
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C1',
    text: '<@UBOT> /set-window-here',
  })
  await tick()
  assert.equal(calls.post.length, 0)
  assert.equal(await runtime.send('x'), false) // rejected commands never pinned

  await emit(socket, { user: 'UALLOWED', channel: 'D9', text: COMMAND })
  await waitFor(() => calls.post.length === 1)
  assert.deepEqual(posted(calls)[0], { channelId: 'D9', text: REPLY, threadTs: null })
  assert.equal(await runtime.send('x'), true)
  await runtime.stop()
})

test('stop: a command delivered during shutdown is ignored — no pin move, no receipt', async () => {
  const { runtime, socket, calls, callsToCore } = await startReadyRuntime()
  await emit(socket, { text: 'seed' })

  await runtime.stop()
  await emit(socket, { channel: 'D2', text: COMMAND })

  assert.deepEqual(callsToCore, ['seed'])
  assert.equal(calls.post.length, 0)
  assert.equal(await runtime.send('after'), false)
})
