import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BOT_USER_ID,
  OTHER_USER_ID,
  USER_ID,
  dm,
  envelope,
  mention,
  startFixture,
  type SendAction,
  type TestHooks,
} from './helpers.js'

async function ready(t: TestHooks, options: Parameters<typeof startFixture>[1] = {}): Promise<ReturnType<typeof startFixture>> {
  const fixture = await startFixture(t, options)
  fixture.logger.entries.length = 0
  return fixture
}

test('runtime: start verifies the bot token, opens the socket and logs ready after hello', async (t) => {
  const fixture = await startFixture(t)
  assert.equal(fixture.state.authCalls, 1, 'auth.test runs once on the normal path')
  assert.equal(fixture.state.openCalls, 1)
  assert.equal(fixture.sockets[0]?.url.startsWith('wss://'), true)
  assert.ok(fixture.logger.infos().some((line) => new RegExp(`ready as ${BOT_USER_ID} \\(team `).test(line)), fixture.logger.infos().join('\n'))
})

test('runtime: event envelopes are acked by the connection', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  assert.equal(fixture.sockets[0]?.sent.length, 1)
  assert.match(fixture.sockets[0]?.sent[0] ?? '', /^\{"envelope_id":"env-\d+"\}$/)
})

test('runtime: a DM becomes input and pins the window to that DM', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: 'hello', channel: 'D100DM' })))
  assert.deepEqual(fixture.inputs, ['hello'])
  assert.ok(fixture.logger.infos().some((line) => line.includes(`accepted DM message from user ${USER_ID}`)))
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.state.sends[0]?.channel, 'D100DM')
  assert.equal(fixture.state.sends[0]?.threadTs, null)
})

test('runtime: an app_mention in a channel becomes input without the bot mention', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> please do it <@${OTHER_USER_ID}>` })))
  assert.deepEqual(fixture.inputs, ['please do it <@U200BOB>'])
  assert.ok(fixture.logger.infos().some((line) => line.includes(`accepted channel message from user ${USER_ID}`)))
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.state.sends[0]?.channel, 'C100CHAN')
  assert.equal(fixture.state.sends[0]?.threadTs, null)
})

test('runtime: events that are not user input never reach input', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  const dropped = [
    dm({ event: { type: 'message', channel_type: 'channel' } }),
    { type: 'event_callback', event_id: 'EvR', event: { type: 'reaction_added', user: USER_ID, channel: 'D100DM', ts: '1' } },
    dm({ event: { bot_id: 'B1' } }),
    dm({ event: { app_id: 'A1' } }),
    dm({ user: BOT_USER_ID }),
    dm({ event: { subtype: 'message_changed' } }),
    dm({ event: { subtype: 'channel_join' } }),
    mention({ event: { subtype: 'thread_broadcast' } }),
    dm({ event: { subtype: 'file_share' }, text: null }),
    dm({ text: null }),
    mention({ text: `<@${BOT_USER_ID}>` }),
    dm({ text: '   ' }),
  ]
  for (const payload of dropped) socket?.frame(envelope(payload))
  // A file_share with a caption is user text.
  socket?.frame(envelope(dm({ event: { subtype: 'file_share' }, text: 'see attached' })))
  assert.deepEqual(fixture.inputs, ['see attached'])
})

test('runtime: when auth.test fails transiently in start, the loop retries it before connecting', async (t) => {
  let authCalls = 0
  const fixture = await startFixture(t, {
    apiOptions: {
      auth: () => {
        authCalls += 1
        return authCalls === 1
          ? Promise.reject(new Error('network down'))
          : Promise.resolve({ userId: BOT_USER_ID, teamId: 'T1', scopes: [] })
      },
    },
  })
  assert.equal(authCalls, 2)
  assert.ok(fixture.logger.warns().some((line) => line.includes('could not verify the bot token')))
  fixture.sockets[0]?.frame(envelope(dm()))
  assert.deepEqual(fixture.inputs, ['hello'])
})

test('runtime: users outside allowedUsers are ignored with a warning', async (t) => {
  const fixture = await ready(t, { config: { allowedUsers: [USER_ID] } })
  fixture.sockets[0]?.frame(envelope(dm({ user: OTHER_USER_ID, text: 'let me in' })))
  assert.deepEqual(fixture.inputs, [])
  assert.ok(fixture.logger.warns().some((line) => line.includes(`ignored message from user ${OTHER_USER_ID}: not in allowedUsers`)))
  fixture.sockets[0]?.frame(envelope(dm({ text: 'hi' })))
  assert.deepEqual(fixture.inputs, ['hi'])
})

test('runtime: a thread reply carries no quote block; typed > lines stay in the body', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: '> quoted by hand\nanswer', threadTs: '1000.000001' })))
  assert.deepEqual(fixture.inputs, ['> quoted by hand\nanswer'])
  assert.equal(await fixture.runtime.send('reply'), true)
  assert.equal(fixture.state.sends[0]?.threadTs, '1000.000001', 'the reply goes into the same thread')
})

test('runtime: input order follows arrival order', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first' })))
  socket?.frame(envelope(dm({ text: 'second' })))
  socket?.frame(envelope(dm({ text: 'third' })))
  assert.deepEqual(fixture.inputs, ['first', 'second', 'third'])
})

test('runtime: once pinned, messages from other windows are ignored', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  socket?.frame(envelope(dm({ text: 'other dm', channel: 'D200DM' })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> channel root` })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> in a thread`, threadTs: '1' })))
  socket?.frame(envelope(dm({ text: 'dm thread', threadTs: '2' })))
  assert.deepEqual(fixture.inputs, ['first'])
})

test('runtime: the channel top level and each of its threads are separate windows', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> root`, ts: '100' })))
  // A second root mention belongs to the same window (the channel top level).
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> root again`, ts: '200' })))
  // A mention inside a thread is another window.
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> thread`, threadTs: '100', ts: '101' })))
  assert.deepEqual(fixture.inputs, ['root', 'root again'])
})

test('runtime: /set-window-here re-pins from any window and sends the receipt there', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> /set-window-here`, channel: 'C200CHAN', ts: '200' })))
  assert.deepEqual(fixture.inputs, ['first'], 'the command never reaches input')
  assert.deepEqual(
    fixture.state.sends.map((send) => [send.channel, send.threadTs, send.text]),
    [['C200CHAN', null, '[窗口] 已固定在此处。']],
  )
  await fixture.clock.advance(1_000)
  assert.equal(await fixture.runtime.send('next'), true)
  assert.equal(fixture.state.sends.at(-1)?.channel, 'C200CHAN', 'later output goes to the new window')
})

test('runtime: the receipt for a thread window is posted into the thread', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> /set-window-here`, threadTs: '300', ts: '301' })))
  assert.equal(fixture.state.sends[0]?.channel, 'C100CHAN')
  assert.equal(fixture.state.sends[0]?.threadTs, '300')
})

test('runtime: command recognition', async (t) => {
  const cases = [
    { payload: mention({ text: `<@${BOT_USER_ID}> /set-window-here now` }), input: '/set-window-here now' },
    { payload: mention({ text: `<@${BOT_USER_ID}> /set-window-here\nextra` }), input: '/set-window-here\nextra' },
    // A DM keeps its mention text, so this is not the bare command.
    { payload: dm({ text: `<@${BOT_USER_ID}> /set-window-here` }), input: `<@${BOT_USER_ID}> /set-window-here` },
  ]
  for (const { payload, input } of cases) {
    const fixture = await ready(t)
    fixture.sockets[0]?.frame(envelope(payload))
    assert.deepEqual(fixture.inputs, [input])
    assert.equal(fixture.state.sends.length, 0, 'not the command: no receipt')
  }
  const bare = await ready(t)
  bare.sockets[0]?.frame(envelope(dm({ text: '  /set-window-here  ', channel: 'D400DM' })))
  assert.deepEqual(bare.inputs, [])
  assert.equal(bare.state.sends.length, 1, 'a bare DM command is the command')
  assert.equal(bare.state.sends[0]?.channel, 'D400DM')
})

test('runtime: a mention directly followed by the command is still the command', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(mention({ text: `<@${BOT_USER_ID}>/set-window-here` })))
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.state.sends.length, 1)
})

test('runtime: a command from a user outside allowedUsers is ignored', async (t) => {
  const fixture = await ready(t, { config: { allowedUsers: [USER_ID] } })
  fixture.sockets[0]?.frame(envelope(dm({ user: OTHER_USER_ID, text: '/set-window-here', channel: 'D300DM' })))
  assert.deepEqual(fixture.inputs, [])
  assert.equal(fixture.state.sends.length, 0)
  assert.equal(await fixture.runtime.send('x'), false, 'the window was not pinned')
})

test('runtime: running the command again in the pinned window pins again and sends another receipt', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first' })))
  assert.equal(await fixture.runtime.send('reply'), true)
  socket?.frame(envelope(dm({ text: '/set-window-here' })))
  assert.equal(fixture.state.sends.length, 1, 'the receipt waits for the channel pacing slot')
  await fixture.clock.advance(1_000)
  assert.equal(fixture.state.sends.length, 2)
  assert.equal(fixture.state.sends[1]?.text, '[窗口] 已固定在此处。')
  assert.equal(fixture.state.sends[1]?.channel, 'D100DM')
})

test('runtime: a duplicate event_id is processed once', async (t) => {
  const fixture = await ready(t)
  const socket = fixture.sockets[0]
  const payload = dm({ eventId: 'EvSame', text: 'once' })
  socket?.frame(envelope(payload, 'env-a'))
  socket?.frame(envelope(payload, 'env-b'))
  assert.deepEqual(fixture.inputs, ['once'])
})

test('runtime: an in-flight send finishes in the old window while later sends go to the new one', async (t) => {
  const releases: Array<() => void> = []
  const send: SendAction = (_params, index) => (index === 1 ? new Promise<void>((resolve) => releases.push(resolve)) : Promise.resolve())
  const fixture = await startFixture(t, { apiOptions: { send } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  const pending = fixture.runtime.send('a'.repeat(3900) + 'b')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(fixture.state.sends.map((send) => send.channel), ['D100DM'])
  socket?.frame(envelope(dm({ text: '/set-window-here', channel: 'D200DM' })))
  assert.deepEqual(fixture.state.sends.map((send) => send.channel), ['D100DM', 'D200DM'], 'the receipt went to the new window')
  releases[0]?.()
  await fixture.clock.advance(1_000)
  assert.equal(await pending, true)
  assert.deepEqual(
    fixture.state.sends.map((send) => [send.channel, send.text.length]),
    [['D100DM', 3900], ['D200DM', 12], ['D100DM', 1]],
    'the remaining chunk still went to the old window'
  )
  assert.equal(await fixture.runtime.send('after'), true)
  assert.equal(fixture.state.sends.at(-1)?.channel, 'D200DM')
})

test('runtime: the receipt never calls input', async (t) => {
  const fixture = await ready(t)
  fixture.sockets[0]?.frame(envelope(dm({ text: '/set-window-here' })))
  assert.equal(fixture.state.sends.length, 1)
  assert.deepEqual(fixture.inputs, [])
})
