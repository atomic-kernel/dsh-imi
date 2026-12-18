import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_QUOTE_LENGTH } from '../src/inbound.js'
import {
  dmMessage,
  fail,
  guildMessage,
  hang,
  hangUntilAborted,
  makeFixture,
  networkError,
  ok,
  rateLimited,
  settle,
  startFixture,
} from './helpers.js'

const CHANNEL = 'dm-100000000000000002'

test('send returns false before start, after stop, and without an output point', async () => {
  const fixture = makeFixture()
  assert.equal(await fixture.runtime.send('x'), false) // not started
  await fixture.runtime.start()
  fixture.gateway.ready()
  assert.equal(await fixture.runtime.send('x'), false) // nothing pinned yet
  fixture.gateway.message(dmMessage({ id: '1' }))
  assert.equal(await fixture.runtime.send('x'), true)
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send('x'), false)
})

test('non-string and blank texts: false for non-strings, true without sending for blanks', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  for (const text of [42, undefined, null, {}]) {
    assert.equal(await fixture.runtime.send(text as unknown as string), false, String(text))
  }
  assert.equal(await fixture.runtime.send(''), true)
  assert.equal(await fixture.runtime.send('   \n\t'), true)
  assert.equal(fixture.api.state.sendCalls.length, 0, 'blank texts never reach the platform')
})

test('logical messages are sent in call order, one request per message', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  assert.equal(await fixture.runtime.send('first'), true)
  assert.equal(await fixture.runtime.send('second'), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => [call.channelId, call.content]), [[CHANNEL, 'first'], [CHANNEL, 'second']])
  assert.equal(fixture.api.state.sendCalls[0]?.timeoutMs, 15_000)
})

test('a long message is segmented losslessly and in order, footer in the last chunk', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  const text = `${'a'.repeat(1500)}\n${'b'.repeat(1500)}\n${'c'.repeat(1500)}\n${'d'.repeat(1500)}\n${'e'.repeat(1500)}\nfooter line`
  assert.equal(await fixture.runtime.send(text), true)
  const contents = fixture.api.state.sendCalls.map((call) => call.content)
  assert.equal(contents.join(''), text)
  assert.ok(contents.length >= 4)
  assert.ok(contents.every((chunk) => chunk.length <= 1900))
  assert.ok(contents.at(-1)!.endsWith('\nfooter line'))
})

test('a 9000-character message becomes five ordered chunks that join back to the original', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  const text = 'x'.repeat(9000)
  assert.equal(await fixture.runtime.send(text), true)
  const contents = fixture.api.state.sendCalls.map((call) => call.content)
  assert.equal(contents.length, 5)
  assert.equal(contents.join(''), text)
})

test('emoji are never split across chunks', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  const text = '😀'.repeat(1500) // 3000 code units
  assert.equal(await fixture.runtime.send(text), true)
  const contents = fixture.api.state.sendCalls.map((call) => call.content)
  assert.equal(contents.join(''), text)
  for (const chunk of contents) {
    const last = chunk.charCodeAt(chunk.length - 1)
    assert.ok(!(last >= 0xd800 && last <= 0xdbff), 'no chunk ends inside a surrogate pair')
  }
})

test('platform failures return false without throwing and are logged', async (t) => {
  const cases = [
    { send: () => fail(500), expected: /send failed \(discord createMessage failed \(HTTP 500\)/ },
    { send: () => fail(403, { code: 50013 }), expected: /forbidden \(403, code 50013\); check the bot's permissions/ },
    { send: () => fail(401), expected: /token was rejected \(401\)/ },
    { send: () => networkError(), expected: /network request failed/ },
  ]
  for (const { send, expected } of cases) {
    const fixture = await startFixture(t, { apiOptions: { send } })
    fixture.gateway.message(dmMessage({ id: '1' }))
    assert.equal(await fixture.runtime.send('x'), false)
    assert.equal(fixture.api.state.sendCalls.length, 1, 'failures other than 429 are not retried')
    assert.match(fixture.logger.warns().join('\n'), expected)
  }
})

test('a 429 waits for retry_after and resends the same chunk', async (t) => {
  let calls = 0
  const fixture = await startFixture(t, {
    apiOptions: { send: () => (++calls === 1 ? rateLimited(2000) : ok()) },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const pending = fixture.runtime.send('x')
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 1, 'waiting before the retry')
  assert.equal(fixture.clock.pending(), 2, 'the 429 wait and the deadline timer are pending')
  await fixture.clock.advance(2000)
  assert.equal(await pending, true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['x', 'x'])
  assert.match(fixture.logger.warns().join('\n'), /rate limited; retrying in 2000ms/)
})

test('a 429 without retry_after waits one second; small values are raised to 500 ms', async (t) => {
  let calls = 0
  const fixture = await startFixture(t, {
    apiOptions: {
      send: () => {
        calls += 1
        if (calls === 1) return fail(429)
        if (calls === 2) return rateLimited(10)
        return ok()
      },
    },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const pending = fixture.runtime.send('x')
  await settle()
  await fixture.clock.advance(999)
  assert.equal(fixture.api.state.sendCalls.length, 1)
  await fixture.clock.advance(1)
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 2)
  await fixture.clock.advance(500)
  assert.equal(await pending, true)
  assert.equal(fixture.api.state.sendCalls.length, 3)
})

test('a 429 whose wait would exceed the deadline gives up', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => rateLimited(70_000) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  assert.equal(await fixture.runtime.send('x'), false)
  assert.equal(fixture.api.state.sendCalls.length, 1)
  assert.match(fixture.logger.warns().join('\n'), /wait would exceed the send deadline/)
})

test('repeated 429s stop at the deadline', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => rateLimited(10_000) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const pending = fixture.runtime.send('x')
  await settle()
  for (let round = 0; round < 7; round += 1) await fixture.clock.advance(10_000)
  assert.equal(await pending, false)
  // 60 s deadline: five waits of 10 s fit, and the sixth 429 would wait past it.
  assert.equal(fixture.api.state.sendCalls.length, 6)
})

test('a chunk that is not delivered in time fails the whole logical message', async (t) => {
  const fixture = await startFixture(t, {
    apiOptions: { send: (call) => (call.content.startsWith('chunk1') ? ok() : hang()) },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const text = `chunk1${'a'.repeat(1890)}\nchunk2${'b'.repeat(1890)}`
  const pending = fixture.runtime.send(text)
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 2, 'the second chunk is in flight')
  assert.equal(fixture.clock.pending() >= 1, true)
  await fixture.clock.advance(60_000)
  assert.equal(await pending, false)
  assert.equal(fixture.api.state.sendCalls[1]?.signal?.aborted, true, 'the in-flight request was aborted')
})

test('nothing is sent after the deadline has passed, not even later chunks', async (t) => {
  const fixture = await startFixture(t, {
    apiOptions: { send: (call) => (call.content.includes('slow') ? hangUntilAborted(call.signal) : ok()) },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const text = `slow${'a'.repeat(1950)}\nfast` // two chunks; the first one is held
  const pending = fixture.runtime.send(text)
  await settle()
  await fixture.clock.advance(60_000)
  assert.equal(await pending, false)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content.endsWith('fast')), [false])
})

test('stop settles an in-flight send with false at once and aborts its request', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (call) => hangUntilAborted(call.signal) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const pending = fixture.runtime.send('x')
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 1)
  await fixture.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(fixture.api.state.sendCalls[0]?.signal?.aborted, true)
  assert.equal(fixture.clock.pending(), 0, 'the deadline timer is gone')
  assert.equal(fixture.gateway.state.stopped, 1)
})

test('after a finished send no timer is left behind', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  assert.equal(await fixture.runtime.send('x'), true)
  assert.equal(fixture.clock.pending(), 0)
})

test('stop abandons an in-flight receipt: its request is aborted and nothing more is sent', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (call) => hangUntilAborted(call.signal) } })
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-a', content: '/set-window-here' }))
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 1)
  assert.equal(fixture.api.state.sendCalls[0]?.signal?.aborted, false)

  await fixture.runtime.stop()
  assert.equal(fixture.api.state.sendCalls[0]?.signal?.aborted, true, 'the receipt request is aborted')
  await settle()
  assert.equal(fixture.api.state.sendCalls.length, 1, 'no retry after stop')
  assert.equal(fixture.clock.pending(), 0, 'its deadline timer is gone')
  assert.equal(fixture.logger.warns().filter((line) => /receipt was not sent/.test(line)).length, 0, 'stopping is not a failure')
})

test('a send that never gets a reply still returns within the deadline', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => hang() } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  const pending = fixture.runtime.send('x')
  await settle()
  assert.equal(fixture.clock.pending(), 1)
  await fixture.clock.advance(60_000)
  assert.equal(await pending, false)
})

test('the output point is read when send starts: a re-pin only affects later sends', async (t) => {
  let releaseSlow: (() => void) | null = null
  const fixture = await startFixture(t, {
    apiOptions: {
      // The first chunk is held back until the test releases it.
      send: (call) => (call.content.startsWith('slow') ? new Promise<void>((resolve) => { releaseSlow = resolve }) : ok()),
    },
  })
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-old', userId: 'u1', content: 'first' }))
  const text = `slow${'a'.repeat(1890)}\nsecond chunk of the old target`
  const pending = fixture.runtime.send(text)
  await settle()
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-new', userId: 'u2', content: '/set-window-here' }))
  await settle()
  assert.equal(await fixture.runtime.send('to the new window'), true)
  releaseSlow!()
  assert.equal(await pending, true, 'the rest of the old send still goes to the old channel')
  assert.deepEqual(
    fixture.api.state.sendCalls.map((call) => [call.channelId, call.content.slice(0, 6)]),
    [
      ['dm-old', 'slowaa'],
      ['dm-new', '[窗口] 已'],
      ['dm-new', 'to the'],
      ['dm-old', 'second'],
    ],
  )
})

test('send never calls input', async (t) => {
  let inSend = false
  let calls = 0
  const fixture = await startFixture(t, {
    input: () => {
      calls += inSend ? 1 : 0
    },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  inSend = true
  assert.equal(await fixture.runtime.send('x'), true)
  inSend = false
  assert.equal(calls, 0)
})

test('a guild message pins its channel and replies go there', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', channelId: 'guild-42' }))
  assert.equal(await fixture.runtime.send('ok'), true)
  assert.equal(fixture.api.state.sendCalls[0]?.channelId, 'guild-42')
})

test('quotes are bounded so a huge quote cannot dominate the input', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', message: { type: 19, referenced_message: { content: 'q'.repeat(5000) } } }))
  assert.equal(fixture.inputs[0]?.startsWith(`> ${'q'.repeat(MAX_QUOTE_LENGTH - 1)}…\nhello`), true)
})
