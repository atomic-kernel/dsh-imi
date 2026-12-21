import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { textBubble } from '../../shared/src/bubble.js'
import type { Bubble, BubblePart } from '../../../src/backends.js'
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
  waitFor,
  type TestHooks,
} from './helpers.js'

const CHANNEL = 'dm-100000000000000002'
const MIB = 1024 * 1024
/** This test file: a real, readable file of a known size (nothing is written for it). */
const SELF = fileURLToPath(new URL(import.meta.url))
const MISSING = join(tmpdir(), 'dsh-imi-discord-does-not-exist', 'x.png')

/** A file in a fresh temp dir: empty, or a sparse file of `size` bytes (no data is written). */
async function tempFile(t: TestHooks, name: string, size: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-discord-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, name)
  await writeFile(path, '')
  await truncate(path, size)
  return path
}

/** Drain an upload like a real request would: returns the byte count and the chunk count. */
async function drain(call: { file: { open(): AsyncIterable<Uint8Array> } }): Promise<{ bytes: number; chunks: number }> {
  let bytes = 0
  let chunks = 0
  for await (const chunk of call.file.open()) {
    bytes += chunk.byteLength
    chunks += 1
  }
  return { bytes, chunks }
}

test('send returns false before start, after stop, and without an output point', async () => {
  const fixture = makeFixture()
  assert.equal(await fixture.runtime.send(textBubble('x')), false) // not started
  await fixture.runtime.start()
  fixture.gateway.ready()
  assert.equal(await fixture.runtime.send(textBubble('x')), false) // nothing pinned yet
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('x')), true)
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send(textBubble('x')), false)
})

test('non-bubbles are false; an empty bubble is true without sending; a blank text part is sent as given', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  for (const value of [42, undefined, null, {}, 'x']) {
    assert.equal(await fixture.runtime.send(value as unknown as Bubble), false, String(value))
  }
  assert.equal(await fixture.runtime.send([]), true)
  assert.equal(fixture.api.state.sendCalls.length, 0, 'an empty bubble never reaches the platform')
  // The core never produces a blank text part (media.md §5.3); the backend does not drop parts (contract §1).
  assert.equal(await fixture.runtime.send(textBubble('   \n\t')), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['   \n\t'])
})

test('logical messages are sent in call order, one request per message', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('first')), true)
  assert.equal(await fixture.runtime.send(textBubble('second')), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => [call.channelId, call.content]), [[CHANNEL, 'first'], [CHANNEL, 'second']])
  assert.equal(fixture.api.state.sendCalls[0]?.timeoutMs, 15_000)
})

test('a long message is segmented losslessly and in order, footer in the last chunk', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const text = `${'a'.repeat(1500)}\n${'b'.repeat(1500)}\n${'c'.repeat(1500)}\n${'d'.repeat(1500)}\n${'e'.repeat(1500)}\nfooter line`
  assert.equal(await fixture.runtime.send(textBubble(text)), true)
  const contents = fixture.api.state.sendCalls.map((call) => call.content)
  assert.equal(contents.join(''), text)
  assert.ok(contents.length >= 4)
  assert.ok(contents.every((chunk) => chunk.length <= 1900))
  assert.ok(contents.at(-1)!.endsWith('\nfooter line'))
})

test('a 9000-character message becomes five ordered chunks that join back to the original', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const text = 'x'.repeat(9000)
  assert.equal(await fixture.runtime.send(textBubble(text)), true)
  const contents = fixture.api.state.sendCalls.map((call) => call.content)
  assert.equal(contents.length, 5)
  assert.equal(contents.join(''), text)
})

test('emoji are never split across chunks', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const text = '😀'.repeat(1500) // 3000 code units
  assert.equal(await fixture.runtime.send(textBubble(text)), true)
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
    await settle()
    assert.equal(await fixture.runtime.send(textBubble('x')), false)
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
  await settle()
  const pending = fixture.runtime.send(textBubble('x'))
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
  await settle()
  const pending = fixture.runtime.send(textBubble('x'))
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
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('x')), false)
  assert.equal(fixture.api.state.sendCalls.length, 1)
  assert.match(fixture.logger.warns().join('\n'), /wait would exceed the send deadline/)
})

test('repeated 429s stop at the deadline', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => rateLimited(10_000) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const pending = fixture.runtime.send(textBubble('x'))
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
  await settle()
  const text = `chunk1${'a'.repeat(1890)}\nchunk2${'b'.repeat(1890)}`
  const pending = fixture.runtime.send(textBubble(text))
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
  await settle()
  const text = `slow${'a'.repeat(1950)}\nfast` // two chunks; the first one is held
  const pending = fixture.runtime.send(textBubble(text))
  await settle()
  await fixture.clock.advance(60_000)
  assert.equal(await pending, false)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content.endsWith('fast')), [false])
})

test('stop settles an in-flight send with false at once and aborts its request', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (call) => hangUntilAborted(call.signal) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const pending = fixture.runtime.send(textBubble('x'))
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
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('x')), true)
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
  await settle()
  const pending = fixture.runtime.send(textBubble('x'))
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
  await settle()
  const text = `slow${'a'.repeat(1890)}\nsecond chunk of the old target`
  const pending = fixture.runtime.send(textBubble(text))
  await settle()
  fixture.gateway.message(dmMessage({ id: '2', channelId: 'dm-new', userId: 'u2', content: '/set-window-here' }))
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('to the new window')), true)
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
  await settle()
  inSend = true
  assert.equal(await fixture.runtime.send(textBubble('x')), true)
  inSend = false
  assert.equal(calls, 0)
})

test('a guild message pins its channel and replies go there', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(guildMessage({ id: '1', channelId: 'guild-42' }))
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('ok')), true)
  assert.equal(fixture.api.state.sendCalls[0]?.channelId, 'guild-42')
})

test('quotes are bounded so a huge quote cannot dominate the input', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', message: { type: 19, referenced_message: { content: 'q'.repeat(5000) } } }))
  await settle()
  assert.deepEqual(fixture.inputs, ['hello'])
  assert.deepEqual(fixture.quotes, [`${'q'.repeat(MAX_QUOTE_LENGTH - 1)}…`]) // 引用是独立气泡，限长不变
})

// ---- outbound media (design §11.6) ----

test('[text, image, text, file] goes out as four messages in order; the file is streamed from disk', async (t) => {
  const opened: number[] = []
  const fixture = await startFixture(t, {
    apiOptions: {
      media: async (call) => {
        opened.push(call.file.size)
        const drained = await drain(call)
        assert.equal(drained.bytes, call.file.size, 'the whole file')
        assert.ok(drained.chunks >= 1)
      },
    },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const size = (await stat(SELF)).size
  const bubble: Bubble = [
    { type: 'text', text: 'look' },
    { type: 'image', path: SELF, name: 'shot.png' },
    { type: 'text', text: 'and this' },
    { type: 'file', path: SELF },
  ]
  assert.equal(await fixture.runtime.send(bubble), true)

  const texts = fixture.api.state.sendCalls.map((call) => call.content)
  const media = fixture.api.state.mediaCalls
  assert.deepEqual(texts, ['look', 'and this'])
  assert.equal(media.length, 2)
  assert.equal(media[0]?.channelId, CHANNEL)
  assert.equal(media[0]?.file.size, size, 'size comes from stat')
  assert.equal(media[0]?.file.name, 'shot.png', 'the part name wins')
  assert.equal(media[0]?.file.contentType, 'image/png', 'by extension')
  assert.equal(media[1]?.file.name, 'runtime-send.test.ts', 'basename when the part has no name')
  assert.equal(media[1]?.file.contentType, 'application/octet-stream')
  assert.equal(media[0]?.timeoutMs, 120_000, 'the upload timeout, bounded by the time left')
  assert.deepEqual(opened, [size, size])
})

test('the four requests interleave in bubble order', async (t) => {
  const order: string[] = []
  const fixture = await startFixture(t, {
    apiOptions: {
      send: (call) => {
        order.push(`text:${call.content}`)
        return ok()
      },
      media: (call) => {
        order.push(`media:${call.file.name}`)
        return ok()
      },
    },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.equal(await fixture.runtime.send([
    { type: 'text', text: 'a' },
    { type: 'image', path: SELF, name: 'a.png' },
    { type: 'text', text: 'footer' },
    { type: 'file', path: SELF, name: 'b.bin' },
  ]), true)
  assert.deepEqual(order, ['text:a', 'media:a.png', 'text:footer', 'media:b.bin'])
})

test('an upload the platform refuses is replaced in place by its placeholder; send is still true', async (t) => {
 const cases = [
    { name: '413 too large', media: () => fail(413, { code: 50045 }), expected: /send failed \(discord createMessage failed \(HTTP 413\), code 50045\)/ },
    { name: '400 bad file', media: () => fail(400), expected: /HTTP 400/ },
    { name: '403 no ATTACH_FILES', media: () => fail(403, { code: 50013 }), expected: /forbidden \(403, code 50013\)/ },
    { name: 'network error', media: () => networkError(), expected: /network request failed/ },
    { name: 'upload timed out', media: () => Promise.reject(Object.assign(new Error('discord createMessageWithFile timed out'), { name: 'DiscordApiError' })), expected: /timed out/ },
  ]
  for (const { name, media, expected } of cases) {
    const fixture = await startFixture(t, { apiOptions: { media } })
    fixture.gateway.message(dmMessage({ id: '1' }))
    await settle()
    const ok = await fixture.runtime.send([{ type: 'text', text: 'before' }, { type: 'image', path: SELF, name: 'x.png' }, { type: 'file', path: SELF, name: 'y.bin' }, { type: 'text', text: 'after' }])
    assert.equal(ok, true, name)
    assert.deepEqual(
      fixture.api.state.sendCalls.map((call) => call.content),
      ['before', '[图片 未发送]', '[文件 y.bin 未发送]', 'after'],
      name,
    )
    assert.equal(fixture.api.state.mediaCalls.length, 2, 'every media part was tried')
    assert.match(fixture.logger.warns().join('\n'), expected)
  }
})

test('an unreadable, empty or oversized file becomes a placeholder without a request; 20 MiB exactly is uploaded', async (t) => {
  const empty = await tempFile(t, 'empty.png', 0)
  const tooBig = await tempFile(t, 'big.bin', 20 * MIB + 1)
  const limit = await tempFile(t, 'limit.bin', 20 * MIB)
  let opened = 0
  const fixture = await startFixture(t, {
    apiOptions: { media: (call) => { opened += call.file.size; return ok() } },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.equal(await fixture.runtime.send([
    { type: 'image', path: MISSING, name: 'gone.png' },
    { type: 'image', path: empty },
    { type: 'file', path: tooBig, name: 'big.bin' },
    { type: 'file', path: limit, name: 'limit.bin' },
  ]), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), [
    '[图片 未发送]',
    '[图片 未发送]',
    '[文件 big.bin 未发送]',
  ])
  assert.deepEqual(fixture.api.state.mediaCalls.map((call) => [call.file.name, call.file.size]), [['limit.bin', 20 * MIB]])
  assert.equal(opened, 20 * MIB, 'the oversized file was never opened; the 20 MiB file was')
  const warns = fixture.logger.warns().join('\n')
  assert.match(warns, /send image .*does-not-exist.*failed \(ENOENT/)
  assert.match(warns, /the file is empty/)
  assert.match(warns, /the file is 20971521 bytes, Discord accepts at most 20971520/)
})

test('a media 429 waits and then reopens the file; a wait past the deadline gives up', async (t) => {
  let calls = 0
  let opens = 0
  const fixture = await startFixture(t, {
    apiOptions: {
      media: async (call) => {
        calls += 1
        await drain({ file: { open: () => { opens += 1; return call.file.open() } } })
        if (calls === 1) return rateLimited(3000)
        return ok()
      },
    },
  })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const pending = fixture.runtime.send([{ type: 'file', path: SELF, name: 'x.ts' }])
  // The script drains a real file first (real I/O); the 429 wait is on the fake clock.
  await waitFor(() => fixture.clock.pending() === 2)
  assert.equal(fixture.api.state.mediaCalls.length, 1, 'waiting before the retry')
  await fixture.clock.advance(3000)
  assert.equal(await pending, true)
  assert.equal(fixture.api.state.mediaCalls.length, 2)
  assert.equal(opens, 2, 'the body is rebuilt and the file reopened for the retry')
  assert.match(fixture.logger.warns().join('\n'), /rate limited; retrying in 3000ms/)

  const late = await startFixture(t, { apiOptions: { media: () => rateLimited(200_000) } })
  late.gateway.message(dmMessage({ id: '2' }))
  await settle()
  assert.equal(await late.runtime.send([{ type: 'file', path: SELF }]), false)
  assert.deepEqual(late.api.state.sendCalls, [], 'no placeholder after giving up')
  assert.match(late.logger.warns().join('\n'), /wait would exceed the send deadline/)
})

test('an upload that never answers ends at the media deadline; the deadline grows with the media count', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { media: (call) => hangUntilAborted(call.signal) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  await waitFor(() => fixture.clock.pending() === 0) // the pin receipt's deadline timer is gone before the send books its own
  const pending = fixture.runtime.send([{ type: 'image', path: SELF }])
  // stat/readFile are real I/O before the (hanging) upload is issued: wait for the call, not a fixed turn count.
  await waitFor(() => fixture.api.state.mediaCalls.length === 1)
  await fixture.clock.advance(60_000)
  assert.equal(fixture.clock.pending(), 1, 'the send is still pending after the text budget')
  await fixture.clock.advance(119_999)
  assert.equal(fixture.clock.pending(), 1)
  await fixture.clock.advance(1)
  assert.equal(await pending, false)
  assert.equal(fixture.api.state.mediaCalls[0]?.signal?.aborted, true)
  assert.deepEqual(fixture.api.state.sendCalls, [], 'giving up sends no placeholder')
})

test('a placeholder that cannot be sent fails the logical message', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { media: () => fail(413), send: () => fail(500) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  assert.equal(await fixture.runtime.send([{ type: 'image', path: SELF }]), false)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['[图片 未发送]'])
})

test('stop aborts an in-flight upload: false at once, no placeholder, no warning', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { media: (call) => hangUntilAborted(call.signal) } })
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  await waitFor(() => fixture.clock.pending() === 0) // the pin receipt's deadline timer is gone before the send books its own
  const pending = fixture.runtime.send([{ type: 'text', text: 'x' }, { type: 'file', path: SELF }, { type: 'text', text: 'y' }])
  await waitFor(() => fixture.api.state.mediaCalls.length === 1)
  await fixture.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(fixture.api.state.mediaCalls[0]?.signal?.aborted, true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['x'], 'nothing after the aborted upload')
  assert.equal(fixture.logger.warns().length, 0)
  assert.equal(fixture.clock.pending(), 0)
})

test('the receipt is a plain text message, never a media upload', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1', channelId: 'dm-a', content: '/set-window-here' }))
  await settle()
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['[窗口] 已固定在此处。'])
  assert.equal(fixture.api.state.mediaCalls.length, 0)
})

test('an image part with inbound bytes instead of a path (a malformed bubble) degrades to a placeholder', async (t) => {
  const fixture = await startFixture(t)
  fixture.gateway.message(dmMessage({ id: '1' }))
  await settle()
  const bogus = { type: 'image', data: new Uint8Array([1]) } as unknown as BubblePart
  assert.equal(await fixture.runtime.send([bogus]), true)
  assert.deepEqual(fixture.api.state.sendCalls.map((call) => call.content), ['[图片 未发送]'])
  assert.equal(fixture.api.state.mediaCalls.length, 0)
})
