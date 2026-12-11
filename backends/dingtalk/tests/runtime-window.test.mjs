// Window pinning (/set-window-here) for the DingTalk backend: command
// interception before quote assembly, pinned-window filtering, the
// backend-originated receipt on the shared serial chain, and stop draining.
// Contract §15 + impl §2-§4.
//
// DingTalk-specific: the pinned target is the pinned window's latest
// per-message sessionWebhook (it expires), while the window identity is the
// group conversationId / the DM peer user id.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  SESSION_WEBHOOK,
  createFakeApi,
  createRuntimeFixture,
  deferred,
  delay,
  entriesFor,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'
const BOT = 'bot-1'

function webhook(ticket) {
  return `https://oapi.dingtalk.com/robot/send?session=${ticket}`
}

function payload(overrides = {}) {
  return {
    msgId: 'msg-1',
    conversationType: '1',
    msgtype: 'text',
    senderStaffId: 'staff-1',
    senderId: 'user-1',
    chatbotUserId: BOT,
    sessionWebhook: SESSION_WEBHOOK,
    sessionWebhookExpiredTime: Date.now() + 60_000,
    text: { content: 'hello' },
    ...overrides,
  }
}

function dm({ sender = 'user-1', hook = SESSION_WEBHOOK, text = 'hello', ...overrides } = {}) {
  return payload({
    conversationType: '1',
    senderStaffId: sender,
    senderId: sender,
    sessionWebhook: hook,
    text: { content: text },
    ...overrides,
  })
}

function group({
  conversationId = 'group-1',
  sender = 'user-1',
  hook = SESSION_WEBHOOK,
  text = '@bot hello',
  ...overrides
} = {}) {
  return payload({
    conversationType: '2',
    conversationId,
    isInAtList: true,
    senderStaffId: sender,
    senderId: sender,
    sessionWebhook: hook,
    text: { content: text },
    ...overrides,
  })
}

async function startedFixture(options = {}) {
  const fixture = createRuntimeFixture(options)
  await fixture.runtime.start()
  await waitFor(
    () => fixture.logger.entries.some(([level, line]) => level === 'info' && line.includes('stream connected')),
    { label: 'stream connected' },
  )
  return fixture
}

function calls(fixture) {
  return fixture.api.calls.map((call) => [call.sessionWebhook, call.text])
}

function texts(fixture) {
  return fixture.api.calls.map((call) => call.text)
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async () => {
  const fixture = await startedFixture()
  const filtered = [
    payload({ msgId: 'f-self', senderStaffId: BOT, senderId: BOT, chatbotUserId: BOT }),
    payload({ msgId: 'f-image', msgtype: 'picture', text: undefined }),
    payload({ msgId: 'f-empty', text: { content: '   ' } }),
    group({ msgId: 'f-not-at', isInAtList: false, text: '@bot hi' }),
    payload({ msgId: 'f-bad-hook', sessionWebhook: 'http://evil.example/x' }),
    payload({ msgId: 'f-expired', sessionWebhookExpiredTime: Date.now() - 1 }),
  ]
  for (const item of filtered) fixture.client.emit(item)

  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.api.calls.length, 0)
  assert.equal(await fixture.runtime.send('unpinned'), false)

  // The first valid input pins its window; another chat is then ignored.
  fixture.client.emit(dm({ msgId: 'first', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  assert.deepEqual(fixture.inputs, ['seed'])
  fixture.client.emit(dm({ msgId: 'other', sender: 'u2', hook: webhook('t2'), text: 'other window' }))
  assert.deepEqual(fixture.inputs, ['seed'])
  assert.equal(fixture.api.calls.length, 0) // bootstrap is not a command: no receipt

  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture), [[webhook('t1'), 'out']])
  await fixture.runtime.stop()
})

test('window: command pins, replies and never reaches input; no-op re-pin also replies', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'cmd-1', sender: 'u9', hook: webhook('t9'), text: COMMAND }))
  await waitFor(() => fixture.api.calls.length === 1)
  assert.deepEqual(fixture.inputs, [])
  assert.deepEqual(calls(fixture), [[webhook('t9'), REPLY]])

  // The same-window (no-op) re-pin still replies, now to the newer webhook.
  fixture.client.emit(dm({ msgId: 'cmd-2', sender: 'u9', hook: webhook('t9b'), text: COMMAND }))
  await waitFor(() => fixture.api.calls.length === 2)
  assert.deepEqual(calls(fixture)[1], [webhook('t9b'), REPLY])

  // Normal input in the pinned window refreshes the send target.
  fixture.client.emit(dm({ msgId: 'm-1', sender: 'u9', hook: webhook('t9c'), text: 'hello' }))
  assert.deepEqual(fixture.inputs, ['hello'])
  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture).at(-1), [webhook('t9c'), 'out'])
  await fixture.runtime.stop()
})

test('window: group command strips the leading mention; DM whitespace still matches', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(group({
    msgId: 'g-cmd',
    conversationId: 'group-1',
    sender: 'u1',
    hook: webhook('tg'),
    text: '@bot   /set-window-here',
  }))
  await waitFor(() => fixture.api.calls.length === 1)
  assert.deepEqual(calls(fixture), [[webhook('tg'), REPLY]])
  assert.deepEqual(fixture.inputs, [])

  // DM normalization trims the body, so surrounding whitespace still matches.
  fixture.client.emit(dm({ msgId: 'd-cmd', sender: 'u2', hook: webhook('td'), text: '  /set-window-here  ' }))
  await waitFor(() => fixture.api.calls.length === 2)
  assert.deepEqual(calls(fixture)[1], [webhook('td'), REPLY])
  await fixture.runtime.stop()
})

test('window: input from other windows is silently ignored and does not refresh the target', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  assert.deepEqual(fixture.inputs, ['seed'])

  fixture.client.emit(group({
    msgId: 'g-other', conversationId: 'group-9', sender: 'u2', hook: webhook('t2'), text: '@bot hijack',
  }))
  fixture.client.emit(dm({ msgId: 'd-other', sender: 'u2', hook: webhook('t2'), text: 'hijack' }))
  assert.deepEqual(fixture.inputs, ['seed']) // no input()
  assert.equal(fixture.api.calls.length, 0) // no reply, no hint

  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture), [[webhook('t1'), 'out']]) // target not refreshed
  await fixture.runtime.stop()
})

test('window: a platform-quoted command body matches; hand-typed "> " lines are ordinary input', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))

  fixture.client.emit(payload({
    msgId: 'q-cmd',
    conversationType: '1',
    senderStaffId: 'u1',
    senderId: 'u1',
    chatbotUserId: BOT,
    sessionWebhook: webhook('t1'),
    sessionWebhookExpiredTime: Date.now() + 60_000,
    text: {
      content: COMMAND,
      isReplyMsg: true,
      repliedMsg: { msgType: 'text', content: { text: '旧消息' } },
    },
  }))
  await waitFor(() => fixture.api.calls.length === 1)
  assert.equal(texts(fixture)[0], REPLY)

  // A user-typed "> " line is part of the body, not a platform quote: it must
  // not be stripped (D3) and therefore is not a command.
  const variants = ['> /set-window-here', '> quoted\n/set-window-here']
  variants.forEach((text, index) => {
    fixture.client.emit(dm({ msgId: `hand-${index}`, sender: 'u1', hook: webhook('t1'), text }))
  })
  assert.deepEqual(fixture.inputs, ['seed', ...variants])
  assert.equal(fixture.api.calls.length, 1)
  await fixture.runtime.stop()
})

test('window: args, multiline, extra text and different case are ordinary input', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  const variants = [
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
    'please /set-window-here',
  ]
  variants.forEach((text, index) => {
    fixture.client.emit(dm({ msgId: `v${index}`, sender: 'u1', hook: webhook('t1'), text }))
  })

  assert.deepEqual(fixture.inputs, ['seed', ...variants])
  assert.equal(fixture.api.calls.length, 0) // no receipt for non-commands
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.equal(calls(fixture).at(-1)[0], webhook('t1')) // window unchanged
  await fixture.runtime.stop()
})

test('window: the reply waits for the in-flight send and is the new window first bubble', async () => {
  const gate = deferred()
  const api = createFakeApi({
    sendImpl: (options) => (options.text === 'slow' ? gate.promise : true),
  })
  const fixture = await startedFixture({ api, sendTimeoutMs: 5_000 })

  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  const slow = fixture.runtime.send('slow')
  await waitFor(() => api.calls.length === 1)

  fixture.client.emit(dm({ msgId: 'cmd', sender: 'u2', hook: webhook('t2'), text: COMMAND }))
  await delay(5)
  assert.equal(api.calls.length, 1) // the receipt is queued behind the send

  gate.resolve(true)
  assert.equal(await slow, true)
  await waitFor(() => api.calls.length === 2)
  assert.deepEqual(
    [api.calls[1].sessionWebhook, api.calls[1].text],
    [webhook('t2'), REPLY],
  )

  assert.equal(await fixture.runtime.send('after'), true)
  assert.deepEqual(
    [api.calls[2].sessionWebhook, api.calls[2].text],
    [webhook('t2'), 'after'],
  )
  await fixture.runtime.stop()
})

test('window: a hung reply gives up at its deadline, aborts the request and keeps the chain working', async () => {
  let replySignal = null
  const api = createFakeApi({
    sendImpl: (options) => {
      if (options.text === REPLY) {
        replySignal = options.signal
        return new Promise(() => {})
      }
      return true
    },
  })
  const fixture = await startedFixture({ api, replyTimeoutMs: 20, sendTimeoutMs: 5_000 })

  fixture.client.emit(dm({ msgId: 'cmd', sender: 'u1', hook: webhook('t1'), text: COMMAND }))
  await waitFor(() => entriesFor(fixture.logger, 'warn').some((line) => line.includes('window reply timed out')))
  assert.equal(replySignal?.aborted, true) // the held request was aborted

  assert.equal(await fixture.runtime.send('still works'), true)
  assert.equal(texts(fixture).at(-1), 'still works')
  await fixture.runtime.stop()
})

test('window: a failed reply only logs; the pin is not rolled back', async () => {
  const api = createFakeApi({
    sendImpl: (options) => {
      if (options.text === REPLY) throw new Error('boom')
      return true
    },
  })
  const fixture = await startedFixture({ api })

  fixture.client.emit(dm({ msgId: 'cmd', sender: 'u1', hook: webhook('t1'), text: COMMAND }))
  await waitFor(() => entriesFor(fixture.logger, 'warn').some((line) => line.includes('window reply failed')))
  assert.deepEqual(fixture.inputs, [])
  assert.equal(await fixture.runtime.send('after'), true)
  assert.deepEqual(calls(fixture).at(-1), [webhook('t1'), 'after'])
  await fixture.runtime.stop()
})

test('stop: a send queued behind a hung reply settles false and is never delivered', async () => {
  const api = createFakeApi({ sendImpl: (options) => (options.text === REPLY ? new Promise(() => {}) : true) })
  const fixture = await startedFixture({ api, replyTimeoutMs: 5_000, sendTimeoutMs: 5_000 })

  fixture.client.emit(dm({ msgId: 'cmd', sender: 'u1', hook: webhook('t1'), text: COMMAND }))
  await waitFor(() => fixture.api.calls.length === 1) // the hung reply holds the chain
  const queued = fixture.runtime.send('queued')

  await fixture.runtime.stop()
  assert.equal(await queued, false)
  assert.equal(texts(fixture).includes('queued'), false)
})

test('stop: a reply queued behind an in-flight send is never attempted', async () => {
  const gate = deferred()
  const api = createFakeApi({ sendImpl: () => gate.promise })
  const fixture = await startedFixture({ api, sendTimeoutMs: 5_000 })

  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  const slow = fixture.runtime.send('slow')
  await waitFor(() => fixture.api.calls.length === 1)
  fixture.client.emit(dm({ msgId: 'cmd', sender: 'u2', hook: webhook('t2'), text: COMMAND }))
  assert.equal(fixture.api.calls.length, 1)

  await fixture.runtime.stop()
  assert.equal(await slow, false)
  assert.equal(fixture.api.calls.length, 1) // the receipt op skipped on `stopped`

  gate.resolve(true)
  await delay(5)
  assert.equal(fixture.api.calls.length, 1)
  assert.equal(fixture.client.disconnectCalls, 1)
})

test('stop: a hanging platform send that ignores abort still drains the chain promptly', async () => {
  const api = createFakeApi({ sendImpl: () => new Promise(() => {}) })
  const fixture = await startedFixture({ api, sendTimeoutMs: 50_000, stopWaitMs: 20 })

  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  const hanging = fixture.runtime.send('hanging')
  await waitFor(() => fixture.api.calls.length === 1)

  const started = Date.now()
  await fixture.runtime.stop()
  assert.ok(Date.now() - started < 1_000, 'stop must not wait for the hanging send')
  assert.equal(await hanging, false)
})

test('window: multiple commands reply in chain order; the final pin is the last command', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  fixture.client.emit(dm({ msgId: 'c1', sender: 'u2', hook: webhook('t2'), text: COMMAND }))
  fixture.client.emit(group({
    msgId: 'c2', conversationId: 'group-2', sender: 'u3', hook: webhook('t3'), text: '@bot /set-window-here',
  }))
  fixture.client.emit(dm({ msgId: 'c3', sender: 'u1', hook: webhook('t4'), text: COMMAND }))

  await waitFor(() => fixture.api.calls.length === 3)
  assert.deepEqual(fixture.inputs, ['seed'])
  assert.deepEqual(calls(fixture), [
    [webhook('t2'), REPLY],
    [webhook('t3'), REPLY],
    [webhook('t4'), REPLY],
  ])

  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture).at(-1), [webhook('t4'), 'out'])
  await fixture.runtime.stop()
})

test('window: a deadline that fires while queued skips dispatch and settles false (D8)', async () => {
  const replyGate = deferred()
  const api = createFakeApi({ sendImpl: (options) => (options.text === REPLY ? replyGate.promise : true) })
  const fixture = await startedFixture({ api, sendTimeoutMs: 60, replyTimeoutMs: 5_000 })

  fixture.client.emit(dm({ msgId: 'cmd', sender: 'u1', hook: webhook('t1'), text: COMMAND }))
  await waitFor(() => fixture.api.calls.length === 1) // the hung reply holds the chain
  const queued = fixture.runtime.send('late') // its deadline starts at the call site
  assert.equal(await queued, false)

  // Release the receipt without stop so the queued send op actually runs; its
  // deadline already settled the item, so dispatch must skip it (D8).
  replyGate.resolve(true)
  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(texts(fixture).includes('late'), false)
  assert.deepEqual(texts(fixture), [REPLY, 'after'])
  await fixture.runtime.stop()
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async () => {
  const fixture = await startedFixture({ allowedUsers: ['staff-ok'] })

  fixture.client.emit(dm({ msgId: 'bad-dm', sender: 'staff-bad', hook: webhook('tb'), text: COMMAND }))
  fixture.client.emit(group({
    msgId: 'bad-group', conversationId: 'group-2', sender: 'staff-bad', hook: webhook('tb'), text: '@bot /set-window-here',
  }))
  await delay(5)
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.api.calls.length, 0)
  assert.equal(await fixture.runtime.send('x'), false) // rejected commands never pinned

  fixture.client.emit(dm({ msgId: 'ok-cmd', sender: 'staff-ok', hook: webhook('tok'), text: COMMAND }))
  await waitFor(() => fixture.api.calls.length === 1)
  assert.deepEqual(calls(fixture), [[webhook('tok'), REPLY]])
  assert.equal(await fixture.runtime.send('x'), true)
  await fixture.runtime.stop()
})

test('stop: a command delivered during shutdown is ignored — no pin move, no receipt', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  assert.deepEqual(fixture.inputs, ['seed'])

  await fixture.runtime.stop()
  fixture.client.emit(dm({ msgId: 'late-cmd', sender: 'u2', hook: webhook('t2'), text: COMMAND }))

  assert.deepEqual(fixture.inputs, ['seed'])
  assert.equal(fixture.api.calls.length, 0)
  assert.equal(await fixture.runtime.send('after'), false)
})

test('window: group identity is conversationId (chat-level, not sender-level)', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(group({
    msgId: 'seed', conversationId: 'group-1', sender: 'staff-a', hook: webhook('t1'), text: '@bot seed',
  }))
  assert.deepEqual(fixture.inputs, ['seed'])

  // Another member of the pinned group is still the same window and refreshes
  // the per-message sessionWebhook used by sends.
  fixture.client.emit(group({
    msgId: 'm2', conversationId: 'group-1', sender: 'staff-b', hook: webhook('t2'), text: '@bot hello',
  }))
  assert.deepEqual(fixture.inputs, ['seed', 'hello'])
  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture).at(-1), [webhook('t2'), 'out'])

  // Another group and a DM are other windows.
  fixture.client.emit(group({
    msgId: 'g2', conversationId: 'group-2', sender: 'staff-a', hook: webhook('t3'), text: '@bot nope',
  }))
  fixture.client.emit(dm({ msgId: 'd1', sender: 'staff-a', hook: webhook('t3'), text: 'nope' }))
  assert.deepEqual(fixture.inputs, ['seed', 'hello'])
  await fixture.runtime.stop()
})

test('window: DM identity is the peer user id', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))
  fixture.client.emit(dm({ msgId: 'other-user', sender: 'u2', hook: webhook('t2'), text: 'other' }))
  fixture.client.emit(dm({ msgId: 'same-user', sender: 'u1', hook: webhook('t1b'), text: 'same' }))

  assert.deepEqual(fixture.inputs, ['seed', 'same'])
  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture).at(-1), [webhook('t1b'), 'out'])
  await fixture.runtime.stop()
})

test('window: a group message without conversationId is dropped before pinning', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(payload({
    msgId: 'g-no-id-cmd',
    conversationType: '2',
    isInAtList: true,
    senderStaffId: 'u1',
    senderId: 'u1',
    text: { content: '@bot /set-window-here' },
  }))
  fixture.client.emit(payload({
    msgId: 'g-no-id',
    conversationType: '2',
    isInAtList: true,
    senderStaffId: 'u1',
    senderId: 'u1',
    text: { content: '@bot hello' },
  }))

  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.api.calls.length, 0)
  assert.ok(entriesFor(fixture.logger, 'warn').some((line) => line.includes('without conversationId')))
  assert.equal(await fixture.runtime.send('x'), false) // never pinned

  // A well-formed DM still bootstraps normally.
  fixture.client.emit(dm({ msgId: 'd1', sender: 'u1', hook: webhook('t1'), text: 'hello' }))
  assert.deepEqual(fixture.inputs, ['hello'])
  assert.equal(await fixture.runtime.send('x'), true)
  await fixture.runtime.stop()
})

test('window: an invalid/expired sessionWebhook drops the command before interception', async () => {
  const fixture = await startedFixture()
  fixture.client.emit(dm({ msgId: 'seed', sender: 'u1', hook: webhook('t1'), text: 'seed' }))

  fixture.client.emit(dm({
    msgId: 'cmd-bad-hook', sender: 'u1', hook: 'http://evil.example/x', text: COMMAND,
  }))
  fixture.client.emit(dm({
    msgId: 'cmd-expired', sender: 'u1', sessionWebhookExpiredTime: Date.now() - 1, text: COMMAND,
  }))
  await delay(5)
  assert.equal(fixture.api.calls.length, 0) // no receipt
  assert.deepEqual(fixture.inputs, ['seed']) // no input either

  // The pin/target did not move: sends still use the last accepted webhook.
  assert.equal(await fixture.runtime.send('out'), true)
  assert.deepEqual(calls(fixture), [[webhook('t1'), 'out']])
  await fixture.runtime.stop()
})
