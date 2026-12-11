import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ackEnvelopes,
  eventEnvelope,
  startReadyRuntime,
  tick,
} from './helpers.mjs'

async function accept(socket, envelope) {
  socket.emitMessage(envelope)
  await tick()
}

test('runtime inbound: envelope is acked before core and DM body is preserved', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  const envelope = eventEnvelope({
    eventId: 'Ev1',
    event: { text: '<@UBOT> hi' },
  })
  await accept(socket, envelope)

  assert.deepEqual(ackEnvelopes(socket), [{ envelope_id: 'Env-Ev1' }])
  assert.deepEqual(callsToCore, ['<@UBOT> hi'])
  await runtime.stop()
})

test('runtime inbound: DM with only a bot mention still calls core once', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  await accept(socket, eventEnvelope({ eventId: 'Ev2', event: { text: '<@UBOT>' } }))
  assert.deepEqual(callsToCore, ['<@UBOT>'])
  await runtime.stop()
})

test('runtime inbound: app_mention strips the bot mention', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  await accept(socket, eventEnvelope({
    eventId: 'Ev3',
    event: {
      type: 'app_mention',
      channel_type: undefined,
      channel: 'C123',
      text: '<@UBOT> hello',
    },
  }))
  assert.deepEqual(callsToCore, ['hello'])
  await runtime.stop()
})

test('runtime inbound: app_mention containing only the bot mention is dropped', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  await accept(socket, eventEnvelope({
    eventId: 'Ev4',
    event: {
      type: 'app_mention',
      channel_type: undefined,
      channel: 'C123',
      text: '<@UBOT>',
    },
  }))
  assert.deepEqual(callsToCore, [])
  assert.deepEqual(ackEnvelopes(socket), [{ envelope_id: 'Env-Ev4' }])
  await runtime.stop()
})

test('runtime inbound: duplicate event_id is acked but processed once', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })
  const envelope = eventEnvelope({ eventId: 'Ev5', event: { text: 'once' } })

  await accept(socket, envelope)
  await accept(socket, envelope)

  assert.deepEqual(callsToCore, ['once'])
  assert.equal(ackEnvelopes(socket).length, 2)
  await runtime.stop()
})

test('runtime inbound: interactive payload is acked and ignored', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  await accept(socket, {
    envelope_id: 'Env-int',
    type: 'interactive',
    payload: { type: 'block_actions' },
  })
  assert.deepEqual(ackEnvelopes(socket), [{ envelope_id: 'Env-int' }])
  assert.deepEqual(callsToCore, [])
  await runtime.stop()
})

test('runtime inbound: malformed JSON is ignored without breaking later events', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  socket.emitMessage('{not json')
  await tick()
  await accept(socket, eventEnvelope({ eventId: 'Ev6', event: { text: 'after' } }))

  assert.deepEqual(callsToCore, ['after'])
  await runtime.stop()
})

test('runtime inbound: bot, self, allowedUsers and empty bodies are filtered', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({
    sendInputCalls: callsToCore,
    config: { allowedUsers: ['UALLOWED'] },
  })

  await accept(socket, eventEnvelope({ eventId: 'Ev7', event: { bot_id: 'B1' } }))
  await accept(socket, eventEnvelope({ eventId: 'Ev8', event: { user: 'UBOT' } }))
  await accept(socket, eventEnvelope({ eventId: 'Ev9', event: { user: 'U123' } }))
  await accept(socket, eventEnvelope({ eventId: 'Ev10', event: { text: ' ' } }))
  await accept(socket, eventEnvelope({
    eventId: 'Ev11',
    event: { user: 'UALLOWED', text: 'allowed' },
  }))

  assert.deepEqual(callsToCore, ['allowed'])
  await runtime.stop()
})

test('runtime inbound: thread_broadcast real text is accepted', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  await accept(socket, eventEnvelope({
    eventId: 'Ev12',
    event: { subtype: 'thread_broadcast', text: 'broadcast reply' },
  }))
  assert.deepEqual(callsToCore, ['broadcast reply'])
  await runtime.stop()
})

test('runtime inbound: output point carries channel and thread_ts to sends', async () => {
  const { runtime, socket, calls } = await startReadyRuntime()

  await accept(socket, eventEnvelope({
    eventId: 'Ev13',
    event: { channel: 'D999', thread_ts: '99.001', text: 'question' },
  }))
  assert.equal(await runtime.send('answer'), true)
  assert.equal(calls.post.length, 1)
  assert.equal(calls.post[0].channelId, 'D999')
  assert.equal(calls.post[0].text, 'answer')
  assert.equal(calls.post[0].threadTs, '99.001')
  assert.ok(calls.post[0].signal)
  await runtime.stop()
})

test('runtime inbound: stop prevents later envelope from reaching core', async () => {
  const callsToCore = []
  const { runtime, socket } = await startReadyRuntime({ sendInputCalls: callsToCore })

  await runtime.stop()
  socket.emitMessage(eventEnvelope({ eventId: 'Ev14', event: { text: 'after stop' } }))
  await tick()

  assert.deepEqual(callsToCore, [])
  assert.equal(await runtime.send('x'), false)
})

test('runtime inbound: synchronous sendInput throw is contained and logged', async () => {
  const { runtime, socket, logger } = await startReadyRuntime({
    sendInput: () => {
      throw new Error('sync core failure')
    },
  })

  await accept(socket, eventEnvelope({
    eventId: 'Ev-core-throw',
    event: { text: 'throw' },
  }))

  assert.deepEqual(ackEnvelopes(socket), [{ envelope_id: 'Env-Ev-core-throw' }])
  assert.equal(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('core input threw')), true)
  assert.equal(await runtime.send('after'), true)
  await runtime.stop()
})

test('runtime inbound: rejected sendInput promise is contained and logged', async () => {
  const { runtime, socket, logger } = await startReadyRuntime({
    sendInput: async () => {
      throw new Error('async core failure')
    },
  })

  await accept(socket, eventEnvelope({
    eventId: 'Ev-core-reject',
    event: { text: 'reject' },
  }))

  assert.equal(logger.entries.some((entry) => entry.level === 'warn'
    && entry.args.join(' ').includes('core input failed')), true)
  await runtime.stop()
})

test('runtime inbound: throwing logger does not break socket or send', async () => {
  const throwingLogger = {
    info() { throw new Error('logger info') },
    warn() { throw new Error('logger warn') },
    error() { throw new Error('logger error') },
    debug() { throw new Error('logger debug') },
  }
  const { runtime, socket } = await startReadyRuntime({ logger: throwingLogger })

  await accept(socket, eventEnvelope({
    eventId: 'Ev-logger-throw',
    event: { text: 'logger' },
  }))

  assert.deepEqual(ackEnvelopes(socket), [{ envelope_id: 'Env-Ev-logger-throw' }])
  assert.equal(await runtime.send('after'), true)
  await runtime.stop()
})
