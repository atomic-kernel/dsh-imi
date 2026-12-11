import test from 'node:test'
import assert from 'node:assert/strict'
import {
  codedError,
  delay,
  msgBatch,
  startHarness,
  textMessage,
  waitFor,
} from './helpers.mjs'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'

function commandMessage(overrides = {}) {
  return textMessage({ text: COMMAND, ...overrides })
}

/**
 * A scripted getUpdates batch that stays pending until `release(msgs, buf)` is
 * called (or the poll signal aborts). Used to inject messages while an outbound
 * serial op is in flight.
 */
function gatedBatch() {
  const holder = { release: null }
  holder.batch = (args) => {
    if (args.signal?.aborted) return Promise.resolve({ ret: 0, msgs: [] })
    return new Promise((resolve) => {
      holder.release = (msgs, buf = '') => resolve(msgBatch(msgs, buf))
      args.signal?.addEventListener('abort', () => resolve({ ret: 0, msgs: [] }), { once: true })
    })
  }
  return holder
}

function waitForSave(state, buf) {
  return waitFor(() => state.saves.some((save) => save.getUpdatesBuf === buf))
}

test('window: bootstrap pins the first valid input; filtered messages never pin', async (t) => {
  const noFrom = textMessage({ message_id: 'f-nofrom', from_user_id: 'u-ok', text: 'x' })
  delete noFrom.from_user_id
  const filtered = [
    textMessage({ message_id: 'f-self', from_user_id: 'bot-1', text: 'self' }),
    textMessage({ message_id: 'f-type2', from_user_id: 'u-ok', message_type: 2, text: 'echo' }),
    noFrom,
    textMessage({
      message_id: 'f-image',
      from_user_id: 'u-ok',
      item_list: [{ type: 2, image_item: { media: {} } }],
    }),
    textMessage({ message_id: 'f-empty', from_user_id: 'u-ok', text: '   ' }),
    textMessage({ message_id: 'f-denied', from_user_id: 'u-bad', text: 'bad' }),
  ]
  const validGate = gatedBatch()
  const otherGate = gatedBatch()
  const { runtime, scripted, state, core } = await startHarness(t, {
    allowedUsers: ['u-ok'],
    batches: [
      msgBatch(filtered, 'b1'),
      validGate.batch,
      otherGate.batch,
    ],
  })

  await waitForSave(state, 'b1')
  assert.deepEqual(core, [])
  assert.equal(scripted.sendCalls.length, 0)
  assert.equal(await runtime.send('x'), false) // still unpinned

  await waitFor(() => typeof validGate.release === 'function')
  validGate.release([textMessage({ message_id: 'm1', from_user_id: 'u-ok', text: 'first' })], 'b2')
  await waitFor(() => core.length === 1)
  assert.deepEqual(core, ['first'])

  await waitFor(() => typeof otherGate.release === 'function')
  otherGate.release([textMessage({
    message_id: 'm2',
    from_user_id: 'u-other',
    text: 'other window',
  })], 'b3')
  await waitForSave(state, 'b3')
  assert.deepEqual(core, ['first']) // other window is silently ignored
  assert.equal(scripted.sendCalls.length, 0)
  assert.equal(await runtime.send('out'), true)
  assert.equal(scripted.sendCalls.at(-1).toUserId, 'u-ok')
})

test('window: command pins, replies and never reaches input', async (t) => {
  const gate = gatedBatch()
  const { runtime, scripted, core } = await startHarness(t, {
    batches: [
      msgBatch([commandMessage({
        message_id: 'c1',
        from_user_id: 'u-9',
        context_token: 'ctx-cmd',
      })], 'b1'),
      gate.batch,
    ],
  })

  await waitFor(() => scripted.sendCalls.length === 1)
  assert.deepEqual(core, [])
  const reply = scripted.sendCalls[0]
  assert.equal(reply.toUserId, 'u-9')
  assert.equal(reply.text, REPLY)
  assert.equal(reply.contextToken, 'ctx-cmd') // the command message supplies it
  assert.ok(reply.clientId.startsWith('dsh-imi-wechat-'))

  await waitFor(() => typeof gate.release === 'function')
  gate.release([textMessage({ message_id: 'm1', from_user_id: 'u-9', text: 'hello' })], 'b2')
  await waitFor(() => core.length === 1)
  assert.deepEqual(core, ['hello'])
  assert.equal(await runtime.send('ok'), true)
  assert.equal(scripted.sendCalls.at(-1).toUserId, 'u-9')
})

test('window: re-pin from another chat; same-chat no-op also replies; old window ignored', async (t) => {
  const { runtime, scripted, state, core } = await startHarness(t, {
    batches: [
      msgBatch([textMessage({ message_id: 'm1', from_user_id: 'u1', text: 'seed' })], 'b1'),
      msgBatch([commandMessage({ message_id: 'c2', from_user_id: 'u2' })], 'b2'),
      msgBatch([commandMessage({ message_id: 'c3', from_user_id: 'u2' })], 'b3'),
      msgBatch([textMessage({ message_id: 'm4', from_user_id: 'u1', text: 'old window' })], 'b4'),
      msgBatch([textMessage({ message_id: 'm5', from_user_id: 'u2', text: 'new window' })], 'b5'),
    ],
  })

  await waitForSave(state, 'b5')
  await waitFor(() => scripted.sendCalls.length === 2)
  assert.deepEqual(core, ['seed', 'new window'])
  assert.deepEqual(scripted.sendCalls.map((call) => [call.toUserId, call.text]), [
    ['u2', REPLY],
    ['u2', REPLY],
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(
    [scripted.sendCalls.at(-1).toUserId, scripted.sendCalls.at(-1).text],
    ['u2', 'out'],
  )
})

test('window: a quoted command body still matches; the body is trimmed before matching', async (t) => {
  const quoted = textMessage({
    message_id: 'c1',
    from_user_id: 'u1',
    item_list: [{
      type: 1,
      text_item: { text: COMMAND },
      ref_msg: { message_item: { text_item: { text: '旧消息' } } },
    }],
  })
  const { scripted, core } = await startHarness(t, {
    batches: [
      msgBatch([quoted], 'b1'),
      msgBatch([textMessage({ message_id: 'c2', from_user_id: 'u2', text: `  ${COMMAND}  ` })], 'b2'),
    ],
  })

  await waitFor(() => scripted.sendCalls.length === 2)
  assert.deepEqual(core, []) // neither command reaches input
  assert.deepEqual(scripted.sendCalls.map((call) => call.toUserId), ['u1', 'u2'])
  assert.ok(scripted.sendCalls.every((call) => call.text === REPLY))
})

test('window: hand-typed quote lines, args, multiline and case are not commands', async (t) => {
  const bodies = [
    '> quoted\n/set-window-here',
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
  ]
  const { runtime, scripted, state, core } = await startHarness(t, {
    batches: [
      msgBatch([textMessage({ message_id: 'm0', from_user_id: 'u1', text: 'seed' })], 'b1'),
      msgBatch(bodies.map((text, index) => textMessage({
        message_id: `m${index + 1}`,
        from_user_id: 'u1',
        text,
        seq: index + 2,
      })), 'b2'),
    ],
  })

  await waitForSave(state, 'b2')
  assert.deepEqual(core, ['seed', ...bodies])
  assert.equal(scripted.sendCalls.length, 0) // no reply for non-commands
  assert.equal(await runtime.send('ok'), true)
  assert.equal(scripted.sendCalls.at(-1).toUserId, 'u1') // window unchanged
})

test('window: reply waits for the in-flight send and is the new window first bubble', async (t) => {
  const deferred = []
  const gate = gatedBatch()
  const { runtime, state } = await startHarness(t, {
    sendTimeoutMs: 5_000,
    batches: [
      msgBatch([textMessage({ message_id: 'm1', from_user_id: 'u1', text: 'seed' })], 'b1'),
      gate.batch,
    ],
    sendHandler: (args) => new Promise((resolve) => {
      deferred.push({ args, resolve })
    }),
  })

  await waitForSave(state, 'b1')
  const slow = runtime.send('slow')
  await waitFor(() => deferred.length === 1)
  await waitFor(() => typeof gate.release === 'function')
  gate.release([commandMessage({ message_id: 'c1', from_user_id: 'u2' })], 'b2')
  await waitForSave(state, 'b2')
  assert.equal(deferred.length, 1) // the reply is queued behind the in-flight send

  deferred[0].resolve({ ret: 0 })
  assert.equal(await slow, true)
  await waitFor(() => deferred.length === 2)
  assert.equal(deferred[1].args.toUserId, 'u2')
  assert.equal(deferred[1].args.text, REPLY)
  deferred[1].resolve({ ret: 0 })

  const after = runtime.send('after')
  await waitFor(() => deferred.length === 3)
  assert.equal(deferred[2].args.toUserId, 'u2')
  deferred[2].resolve({ ret: 0 })
  assert.equal(await after, true)
})

test('window: a hung reply gives up at its deadline; the chain is not stalled', async (t) => {
  const { runtime, scripted, logger } = await startHarness(t, {
    sendTimeoutMs: 20,
    batches: [msgBatch([commandMessage({ message_id: 'c1', from_user_id: 'u1' })], 'b1')],
    sendHandler: (args) => (args.text === REPLY ? new Promise(() => {}) : Promise.resolve({ ret: 0 })),
  })

  await waitFor(() => logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('window reply failed')))
  assert.equal(await runtime.send('still works'), true)
  assert.deepEqual(
    [scripted.sendCalls.at(-1).toUserId, scripted.sendCalls.at(-1).text],
    ['u1', 'still works'],
  )
})

test('stop: a send queued behind a hung reply settles false and is never delivered', async (t) => {
  const { runtime, scripted } = await startHarness(t, {
    sendTimeoutMs: 5_000,
    batches: [msgBatch([commandMessage({ message_id: 'c1', from_user_id: 'u1' })], 'b1')],
    sendHandler: (args) => (args.text === REPLY ? new Promise(() => {}) : Promise.resolve({ ret: 0 })),
  })

  await waitFor(() => scripted.sendCalls.length === 1) // hung reply occupies the chain
  const queued = runtime.send('queued')
  await runtime.stop()

  assert.equal(await queued, false)
  assert.ok(!scripted.sendCalls.some((call) => call.text === 'queued'))
})

test('stop: a reply queued behind an in-flight send is never attempted', async (t) => {
  const deferred = []
  const gate = gatedBatch()
  const { runtime, scripted, state } = await startHarness(t, {
    batches: [
      msgBatch([textMessage({ message_id: 'm1', from_user_id: 'u1', text: 'seed' })], 'b1'),
      gate.batch,
    ],
    sendHandler: (args) => new Promise((resolve, reject) => {
      deferred.push({ args, resolve })
      args.signal?.addEventListener('abort', () => reject(codedError('ABORTED')), { once: true })
    }),
  })

  await waitForSave(state, 'b1')
  const slow = runtime.send('slow')
  await waitFor(() => deferred.length === 1)
  await waitFor(() => typeof gate.release === 'function')
  gate.release([commandMessage({ message_id: 'c1', from_user_id: 'u2' })], 'b2')
  await waitForSave(state, 'b2')

  await runtime.stop()
  assert.equal(await slow, false)
  assert.equal(deferred.length, 1) // the reply op skipped on `stopped`
  assert.ok(!scripted.sendCalls.some((call) => call.text === REPLY))
})

test('window: multiple commands reply in chain order; the final pin is the last command', async (t) => {
  const { runtime, scripted, core } = await startHarness(t, {
    batches: [
      msgBatch([textMessage({ message_id: 'm0', from_user_id: 'u1', text: 'seed' })], 'b1'),
      msgBatch([
        commandMessage({ message_id: 'c2', from_user_id: 'u2', seq: 2 }),
        commandMessage({ message_id: 'c3', from_user_id: 'u3', seq: 3 }),
        commandMessage({ message_id: 'c4', from_user_id: 'u1', seq: 4 }),
      ], 'b2'),
    ],
  })

  await waitFor(() => scripted.sendCalls.length === 3)
  assert.deepEqual(core, ['seed'])
  assert.deepEqual(scripted.sendCalls.map((call) => [call.toUserId, call.text]), [
    ['u2', REPLY],
    ['u3', REPLY],
    ['u1', REPLY],
  ])
  assert.equal(await runtime.send('out'), true)
  assert.deepEqual(
    [scripted.sendCalls.at(-1).toUserId, scripted.sendCalls.at(-1).text],
    ['u1', 'out'],
  )
})

test('window: allowedUsers rejects the command — outsiders cannot hijack the pin', async (t) => {
  const gate = gatedBatch()
  const { runtime, scripted, state, core } = await startHarness(t, {
    allowedUsers: ['u-ok'],
    batches: [
      msgBatch([commandMessage({ message_id: 'c-bad', from_user_id: 'u-bad' })], 'b1'),
      gate.batch,
    ],
  })

  await waitForSave(state, 'b1')
  assert.deepEqual(core, [])
  assert.equal(scripted.sendCalls.length, 0)
  assert.equal(await runtime.send('x'), false) // the rejected command never pinned

  await waitFor(() => typeof gate.release === 'function')
  gate.release([commandMessage({ message_id: 'c-ok', from_user_id: 'u-ok' })], 'b2')
  await waitFor(() => scripted.sendCalls.length === 1)
  assert.deepEqual(scripted.sendCalls.map((call) => call.toUserId), ['u-ok'])
  assert.equal(await runtime.send('x'), true)
})

test('stop: a command delivered during shutdown is ignored — no pin move, no reply', async (t) => {
  const gate = gatedBatch()
  const { runtime, scripted, core } = await startHarness(t, {
    batches: [
      msgBatch([textMessage({ message_id: 'm1', from_user_id: 'u1', text: 'seed' })], 'b1'),
      gate.batch,
    ],
  })

  await waitFor(() => typeof gate.release === 'function')
  const stopping = runtime.stop()
  gate.release([commandMessage({ message_id: 'c1', from_user_id: 'u2' })], 'b2')
  await stopping

  assert.deepEqual(core, ['seed'])
  assert.equal(scripted.sendCalls.length, 0)
  assert.equal(await runtime.send('after'), false)
})

test('send: a deadline firing during the queue wait skips dispatch and settles false', async (t) => {
  const { runtime, scripted, state } = await startHarness(t, {
    sendTimeoutMs: 20,
    batches: [msgBatch([textMessage({ message_id: 'm1', from_user_id: 'u1', text: 'seed' })], 'b1')],
    sendHandler: async (args) => {
      if (args.text === 'slow') {
        await delay(80) // ignores the abort signal on purpose
        return { ret: 0 }
      }
      return { ret: 0 }
    },
  })

  await waitForSave(state, 'b1')
  const slow = runtime.send('slow')
  const queued = runtime.send('late') // queued behind slow; its deadline fires first
  assert.equal(await queued, false)
  await delay(90)
  assert.ok(!scripted.sendCalls.some((call) => call.text === 'late'))
  assert.equal(await slow, false) // slow's own deadline fired too
  assert.equal(await runtime.send('after'), true)
  assert.deepEqual(
    [scripted.sendCalls.at(-1).toUserId, scripted.sendCalls.at(-1).text],
    ['u1', 'after'],
  )
})

test('window: reply failure only logs; the pin is not rolled back', async (t) => {
  const { runtime, scripted, logger, core } = await startHarness(t, {
    batches: [msgBatch([commandMessage({ message_id: 'c1', from_user_id: 'u1' })], 'b1')],
    sendHandler: async (args) => (args.text === REPLY ? { ret: -2 } : { ret: 0 }),
  })

  await waitFor(() => logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('window reply failed')))
  assert.deepEqual(core, [])
  assert.equal(scripted.sendCalls.length, 1)
  assert.equal(await runtime.send('after'), true)
  assert.equal(scripted.sendCalls.at(-1).toUserId, 'u1')
})
