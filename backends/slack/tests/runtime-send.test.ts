import assert from 'node:assert/strict'
import test from 'node:test'

import { createRuntime, MIN_POST_INTERVAL_MS, SEND_DEADLINE_MS, TEXT_MAX } from '../src/runtime.js'
import {
  BOT_USER_ID,
  apiError,
  baseConfig,
  createFakeApi,
  createFakeWebSocket,
  dm,
  envelope,
  hang,
  hangUntilAborted,
  mention,
  networkError,
  rateLimited,
  settle,
  silentLogger,
  startFixture,
} from './helpers.js'

test('runtime send: two logical messages are posted in call order, one per second per channel', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  const first = fixture.runtime.send('one')
  await first
  const second = fixture.runtime.send('two')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(fixture.state.sends.map((send) => send.text), ['one'], 'the second waits for the pacing slot')
  await fixture.clock.advance(MIN_POST_INTERVAL_MS)
  assert.equal(await second, true)
  assert.deepEqual(fixture.state.sends.map((send) => send.text), ['one', 'two'])
})

test('runtime send: a long message is segmented losslessly and in order', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  const text = 'x'.repeat(TEXT_MAX * 2 + 100)
  const pending = fixture.runtime.send(text)
  for (let posted = 1; posted < 3; posted += 1) {
    await fixture.clock.advance(MIN_POST_INTERVAL_MS)
  }
  assert.equal(await pending, true)
  assert.equal(fixture.state.sends.length, 3)
  assert.deepEqual(fixture.state.sends.map((send) => send.text.length), [TEXT_MAX, TEXT_MAX, 100])
  assert.equal(fixture.state.sends.map((send) => send.text).join(''), text)
})

test('runtime send: the footer stays whole in the last chunk', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  const text = `${'line\n'.repeat(900)}--- footer ---`
  const pending = fixture.runtime.send(text)
  await fixture.clock.advance(MIN_POST_INTERVAL_MS * 4)
  assert.equal(await pending, true)
  const chunks = fixture.state.sends.map((send) => send.text)
  assert.equal(chunks.join(''), text)
  assert.ok(chunks.at(-1)?.endsWith('--- footer ---'))
  assert.ok(!chunks.at(-2)?.includes('--- footer ---'))
})

test('runtime send: request fields follow the window and the markdown setting', async (t) => {
  const plain = await startFixture(t)
  plain.sockets[0]?.frame(envelope(dm()))
  assert.equal(await plain.runtime.send('**bold**'), true)
  assert.equal(plain.state.sends[0]?.mrkdwn, false)
  const markdown = await startFixture(t, { config: { markdown: true } })
  markdown.sockets[0]?.frame(envelope(mention({ threadTs: '5', text: `<@${BOT_USER_ID}> hi` })))
  assert.equal(await markdown.runtime.send('**bold**'), true)
  assert.equal(markdown.state.sends[0]?.mrkdwn, true)
  assert.equal(markdown.state.sends[0]?.threadTs, '5')
  assert.equal(markdown.state.sends[0]?.channel, 'C100CHAN')
})

test('runtime send: only real Slack control sequences are neutralized; HTML code is sent as is', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  const text = '<!DOCTYPE html>\n<!-- note -->\n<div class="a">x &amp; y</div>\nping <@U123ABC> <!channel> <!subteam^S1> <!here>'
  assert.equal(await fixture.runtime.send(text), true)
  assert.equal(
    fixture.state.sends[0]?.text,
    '<!DOCTYPE html>\n<!-- note -->\n<div class="a">x &amp; y</div>\nping ＜@U123ABC> ＜!channel> ＜!subteam^S1> ＜!here>',
  )
})

test('runtime send: different channels are not paced against each other', async (t) => {
  const fixture = await startFixture(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ channel: 'D100DM' })))
  assert.equal(await fixture.runtime.send('to dm'), true)
  socket?.frame(envelope(dm({ channel: 'D200DM', text: '/set-window-here' })))
  assert.deepEqual(fixture.state.sends.map((send) => [send.channel, send.text]), [['D100DM', 'to dm'], ['D200DM', '[窗口] 已固定在此处。']])
})

test('runtime send: a receipt in the channel of an in-flight send waits for the pacing slot', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (_params, index) => (index === 1 ? hang() : Promise.resolve()) } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ channel: 'D100DM' })))
  const pending = fixture.runtime.send('a'.repeat(TEXT_MAX * 2))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(fixture.state.sends.length, 1)
  socket?.frame(envelope(dm({ channel: 'D100DM', text: '/set-window-here' })))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(fixture.state.sends.length, 1, 'the receipt reserved the next slot (1 second later) instead of posting at once')
  await fixture.clock.advance(MIN_POST_INTERVAL_MS)
  assert.equal(fixture.state.sends.length, 2)
  assert.equal(fixture.state.sends[1]?.text, '[窗口] 已固定在此处。')
  await fixture.runtime.stop()
  assert.equal(await pending, false)
})

test('runtime send: without an output point, before start, after stop, or with a non-string the result is false', async (t) => {
  const fixture = await startFixture(t)
  assert.equal(await fixture.runtime.send('nobody home'), false, 'no input yet: no output point')
  assert.equal(fixture.state.sends.length, 0)
  fixture.sockets[0]?.frame(envelope(dm()))
  assert.equal(await fixture.runtime.send(42 as unknown as string), false)
  assert.equal(await fixture.runtime.send(undefined as unknown as string), false)
  assert.equal(await fixture.runtime.send('  '), true, 'nothing to send is not a failure')
  assert.equal(fixture.state.sends.length, 0)
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('after stop'), false)
})

test('runtime send: a runtime that was never started does not send', async () => {
  const fakeApi = createFakeApi()
  const runtime = createRuntime({ config: baseConfig(), logger: silentLogger(), input: () => {}, api: fakeApi.api, createWebSocket: createFakeWebSocket().createWebSocket })
  assert.equal(await runtime.send('x'), false)
  assert.equal(fakeApi.state.sends.length, 0)
})

test('runtime send: platform failures return false once, with a warning, and are not retried', async (t) => {
  const failures = [
    { script: () => apiError(500, 'internal_error'), hint: /HTTP 500/ },
    { script: () => apiError(200, 'not_in_channel'), hint: /not_in_channel.*invite the bot/ },
    { script: () => apiError(200, 'invalid_auth'), hint: /invalid_auth.*check the bot token/ },
    { script: () => networkError(), hint: /network/ },
  ]
  for (const { script, hint } of failures) {
    const fixture = await startFixture(t, { apiOptions: { send: () => script() } })
    fixture.sockets[0]?.frame(envelope(dm()))
    assert.equal(await fixture.runtime.send('hi'), false)
    assert.equal(fixture.state.sends.length, 1)
    assert.ok(fixture.logger.warns().some((line) => hint.test(line)), `${hint} in ${fixture.logger.warns().join(' | ')}`)
  }
})

test('runtime send: a rate limit is retried after Retry-After within the deadline', async (t) => {
  let calls = 0
  const fixture = await startFixture(t, {
    apiOptions: { send: () => { calls += 1; return calls === 1 ? rateLimited(2_000) : Promise.resolve() } },
  })
  fixture.sockets[0]?.frame(envelope(dm()))
  const pending = fixture.runtime.send('hi')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(fixture.state.sends.length, 1)
  await fixture.clock.advance(2_000)
  assert.equal(await pending, true)
  assert.equal(fixture.state.sends.length, 2)
  assert.equal(fixture.state.sends[1]?.text, 'hi', 'the same chunk is resent')
  assert.ok(fixture.logger.warns().some((line) => /rate limited; retrying in 2000ms/.test(line)))
})

test('runtime send: a Retry-After beyond the deadline gives up without waiting', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => rateLimited(70_000) } })
  fixture.sockets[0]?.frame(envelope(dm()))
  assert.equal(await fixture.runtime.send('hi'), false)
  assert.equal(fixture.state.sends.length, 1)
  assert.equal(fixture.clock.pending(), 0, 'nothing is scheduled')
})

test('runtime send: a receipt is resent at most once on a rate limit', async (t) => {
  let calls = 0
  const fixture = await startFixture(t, { apiOptions: { send: () => { calls += 1; return rateLimited(500) } } })
  fixture.sockets[0]?.frame(envelope(dm({ text: '/set-window-here' })))
  await settle()
  await fixture.clock.advance(MIN_POST_INTERVAL_MS)
  assert.equal(calls, 2)
  assert.ok(fixture.logger.warns().some((line) => line.includes('window receipt was not delivered')))
})

test('runtime send: a receipt that fails for another reason only warns, and the pin still holds', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (_params, index) => (index === 1 ? apiError(200, 'not_in_channel') : Promise.resolve()) } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ text: 'first', channel: 'D100DM' })))
  socket?.frame(envelope(mention({ text: `<@${BOT_USER_ID}> /set-window-here`, channel: 'C200CHAN' })))
  await settle()
  assert.equal(fixture.state.sends.length, 1, 'the receipt was attempted once and not retried')
  assert.ok(fixture.logger.warns().some((line) => line.includes('window receipt was not delivered')))
  await fixture.clock.advance(MIN_POST_INTERVAL_MS)
  assert.equal(await fixture.runtime.send('next'), true)
  assert.equal(fixture.state.sends.at(-1)?.channel, 'C200CHAN', 'the window was pinned despite the failed receipt')
  assert.equal(fixture.state.sends.at(-1)?.text, 'next')
})

test('runtime send: continuous rate limits end at the deadline', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => rateLimited(10_000) } })
  fixture.sockets[0]?.frame(envelope(dm()))
  const pending = fixture.runtime.send('hi')
  for (let step = 0; step < SEND_DEADLINE_MS / 10_000; step += 1) {
    await fixture.clock.advance(10_000)
    await settle()
  }
  assert.equal(await pending, false)
  assert.ok(fixture.state.sends.length > 1 && fixture.state.sends.length <= 7, `retries within the deadline: ${fixture.state.sends.length}`)
})

test('runtime send: a request that ignores the abort signal is abandoned at the deadline', async (t) => {
  const signals: AbortSignal[] = []
  const fixture = await startFixture(t, {
    apiOptions: { send: (params) => { signals.push(params.signal!); return hang() } },
  })
  fixture.sockets[0]?.frame(envelope(dm()))
  const pending = fixture.runtime.send('hi')
  await fixture.clock.advance(SEND_DEADLINE_MS - 1)
  assert.equal(await Promise.race([pending, 'pending']), 'pending')
  await fixture.clock.advance(1)
  assert.equal(await pending, false)
  assert.equal(signals[0]?.aborted, true)
  assert.equal(fixture.clock.pending(), 0, 'the deadline timer was cancelled')
})

test('runtime send: stop settles an in-flight send with false and no further chunk is posted', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (params) => hangUntilAborted(params.signal) } })
  fixture.sockets[0]?.frame(envelope(dm()))
  const pending = fixture.runtime.send('a'.repeat(TEXT_MAX * 2))
  await new Promise<void>((resolve) => setImmediate(resolve))
  await fixture.runtime.stop()
  assert.equal(await pending, false)
  await fixture.clock.advance(SEND_DEADLINE_MS)
  assert.equal(fixture.state.sends.length, 1)
  assert.equal(fixture.logger.warns().length, 0, 'a send abandoned by stop is not a failure')
})

test('runtime send: send never calls input', async (t) => {
  let inSend = false
  let violations = 0
  const fixture = await startFixture(t, {
    input: () => {
      if (inSend) violations += 1
    },
  })
  fixture.sockets[0]?.frame(envelope(dm()))
  inSend = true
  await fixture.runtime.send('a')
  await settle()
  const long = fixture.runtime.send('b'.repeat(TEXT_MAX * 2))
  for (let step = 0; step < 2; step += 1) {
    await fixture.clock.advance(MIN_POST_INTERVAL_MS)
    await settle()
  }
  assert.equal(await long, true)
  inSend = false
  assert.equal(violations, 0)
})
