import assert from 'node:assert/strict'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SlackApiError } from '../src/api.js'
import { createRuntime, MEDIA_BUDGET_MS, MIN_POST_INTERVAL_MS, SEND_DEADLINE_MS, TEXT_MAX, UPLOAD_MAX_BYTES } from '../src/runtime.js'
import { textBubble } from '../../shared/src/bubble.js'
import type { Bubble } from '../../../src/backends.js'
import {
  BOT_USER_ID,
  UPLOAD_URL,
  apiError,
  baseConfig,
  createClock,
  createFakeApi,
  createFakeWebSocket,
  dm,
  envelope,
  type Fixture,
  hang,
  hangUntilAborted,
  mention,
  networkError,
  rateLimited,
  settle,
  silentLogger,
  startFixture,
  type CompleteUploadAction,
  type SendAction,
  type TestHooks,
  type UploadBytesAction,
  type UploadUrlAction,
} from './helpers.js'

/** Wait for real I/O (stat, reading the file) by giving the event loop turns until `condition` holds. */
async function waitFor(condition: () => boolean): Promise<void> {
  // Wall-clock bound, not a turn count: under a loaded machine the fs thread pool can take many turns.
  const deadline = Date.now() + 5_000
  for (; !condition(); ) {
    if (Date.now() > deadline) throw new Error('the condition did not become true')
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/**
 * Run a send to the end: its steps need event-loop turns for real I/O and
 * virtual time for the pacing and Retry-After waits. Each round gives it a few
 * turns, and one second of the clock only while a wait other than the deadline
 * timer is pending (the deadline timer itself is always one sleeper).
 */
async function runSend<T>(fixture: Fixture, pending: Promise<T>): Promise<T> {
  for (let round = 0; round < 5_000; round += 1) {
    const outcome = await Promise.race([
      pending.then((value) => ({ value }), (error: unknown) => ({ error })),
      new Promise<'again'>((resolve) => setTimeout(() => resolve('again'), 1)),
    ])
    if (outcome !== 'again') {
      if ('error' in outcome) throw outcome.error
      return outcome.value
    }
    if (fixture.clock.pending() > 1) {
      // Advance exactly to the nearest non-deadline timer (slot wait or Retry-After), never past it.
      const delay = fixture.clock.nextDelay()
      if (!Number.isFinite(delay)) throw new Error('runSend: pending sleeps but no due time')
      await fixture.clock.advance(Math.max(delay, 1))
      // Let the woken continuation (slot / Retry-After waiters) run before re-counting pending timers;
      // otherwise a loaded machine can advance the clock twice for one wait.
      await settle()
    }
  }
  throw new Error('the send did not settle')
}

/** A directory with a few files to upload; removed with the test. */
async function files(t: TestHooks): Promise<{ dir: string; png: string; pdf: string; noExt: string; empty: string; huge: string; bytes: Uint8Array }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-imi-slack-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bytes = new Uint8Array(300).map((_, index) => index % 251)
  const png = join(dir, 'x.png')
  const pdf = join(dir, 'y.pdf')
  const noExt = join(dir, 'image-without-extension')
  const empty = join(dir, 'empty.bin')
  const huge = join(dir, 'huge.bin')
  await writeFile(png, bytes)
  await writeFile(pdf, 'pdf bytes')
  await writeFile(noExt, bytes.subarray(0, 16))
  await writeFile(empty, '')
  await writeFile(huge, '')
  await truncate(huge, UPLOAD_MAX_BYTES + 1) // sparse: a 1 GiB + 1 file that occupies no disk
  return { dir, png, pdf, noExt, empty, huge, bytes }
}

/**
 * An upload that never answers until its timeout passes or its signal aborts,
 * like the real fetch. The timer is ref'd: it keeps the event loop alive while
 * the test waits (the runtime's own timeout signal is unref'd).
 */
const hangUpload: UploadBytesAction = (params) => new Promise<void>((_resolve, reject) => {
  const fail = (code: 'timeout' | 'aborted'): void => {
    reject(new SlackApiError(code, `slack upload request ${code === 'timeout' ? 'timed out' : 'aborted'}`))
  }
  const timer = setTimeout(() => fail('timeout'), params.timeoutMs ?? 10_000)
  params.signal?.addEventListener('abort', () => {
    clearTimeout(timer)
    fail('aborted')
  }, { once: true })
})

test('runtime send: two logical messages are posted in call order, one per second per channel', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const first = fixture.runtime.send(textBubble('one'))
  await first
  const second = fixture.runtime.send(textBubble('two'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(fixture.state.sends.map((send) => send.text), ['one'], 'the second waits for the pacing slot')
  await fixture.clock.advance(MIN_POST_INTERVAL_MS)
  assert.equal(await second, true)
  assert.deepEqual(fixture.state.sends.map((send) => send.text), ['one', 'two'])
})

test('runtime send: a long message is segmented losslessly and in order', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const text = 'x'.repeat(TEXT_MAX * 2 + 100)
  const pending = fixture.runtime.send(textBubble(text))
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
  await settle()
  const text = `${'line\n'.repeat(900)}--- footer ---`
  const pending = fixture.runtime.send(textBubble(text))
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
  await settle()
  assert.equal(await plain.runtime.send(textBubble('**bold**')), true)
  assert.equal(plain.state.sends[0]?.mrkdwn, false)
  const markdown = await startFixture(t, { config: { markdown: true } })
  markdown.sockets[0]?.frame(envelope(mention({ threadTs: '5', text: `<@${BOT_USER_ID}> hi` })))
  await settle()
  assert.equal(await markdown.runtime.send(textBubble('**bold**')), true)
  assert.equal(markdown.state.sends[0]?.mrkdwn, true)
  assert.equal(markdown.state.sends[0]?.threadTs, '5')
  assert.equal(markdown.state.sends[0]?.channel, 'C100CHAN')
})

test('runtime send: only real Slack control sequences are neutralized; HTML code is sent as is', async (t) => {
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const text = '<!DOCTYPE html>\n<!-- note -->\n<div class="a">x &amp; y</div>\nping <@U123ABC> <!channel> <!subteam^S1> <!here>'
  assert.equal(await fixture.runtime.send(textBubble(text)), true)
  assert.equal(
    fixture.state.sends[0]?.text,
    '<!DOCTYPE html>\n<!-- note -->\n<div class="a">x &amp; y</div>\nping ＜@U123ABC> ＜!channel> ＜!subteam^S1> ＜!here>',
  )
})

test('runtime send: different channels are not paced against each other', async (t) => {
  const fixture = await startFixture(t)
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ channel: 'D100DM' })))
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('to dm')), true)
  socket?.frame(envelope(dm({ channel: 'D200DM', text: '/set-window-here' })))
  assert.deepEqual(fixture.state.sends.map((send) => [send.channel, send.text]), [['D100DM', 'to dm'], ['D200DM', '[窗口] 已固定在此处。']])
})

test('runtime send: a receipt in the channel of an in-flight send waits for the pacing slot', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: (_params, index) => (index === 1 ? hang() : Promise.resolve()) } })
  const socket = fixture.sockets[0]
  socket?.frame(envelope(dm({ channel: 'D100DM' })))
  await settle()
  const pending = fixture.runtime.send(textBubble('a'.repeat(TEXT_MAX * 2)))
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

test('runtime send: without an output point, before start, after stop, or with a non-array the result is false', async (t) => {
  const fixture = await startFixture(t)
  assert.equal(await fixture.runtime.send(textBubble('nobody home')), false, 'no input yet: no output point')
  assert.equal(fixture.state.sends.length, 0)
  assert.equal(await fixture.runtime.send([]), false, 'no output point: even an empty bubble is false')
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  assert.equal(await fixture.runtime.send('x' as unknown as Bubble), false, 'a string is not a bubble')
  assert.equal(await fixture.runtime.send(7 as unknown as Bubble), false)
  assert.equal(await fixture.runtime.send(undefined as unknown as Bubble), false)
  assert.equal(await fixture.runtime.send([]), true, 'nothing to send is not a failure')
  assert.equal(await fixture.runtime.send([{ type: 'text', text: '' }]), true, 'an empty text part posts nothing')
  assert.equal(fixture.state.sends.length, 0)
  await fixture.runtime.stop()
  assert.equal(await fixture.runtime.send(textBubble('after stop')), false)
})

test('runtime send: a runtime that was never started does not send', async () => {
  const fakeApi = createFakeApi()
  const runtime = createRuntime({ config: baseConfig(), logger: silentLogger(), input: () => {}, stage: async () => '', api: fakeApi.api, createWebSocket: createFakeWebSocket().createWebSocket })
  assert.equal(await runtime.send(textBubble('x')), false)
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
    await settle()
    assert.equal(await fixture.runtime.send(textBubble('hi')), false)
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
  await settle()
  const pending = fixture.runtime.send(textBubble('hi'))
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
  await settle()
  assert.equal(await fixture.runtime.send(textBubble('hi')), false)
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
  assert.equal(await fixture.runtime.send(textBubble('next')), true)
  assert.equal(fixture.state.sends.at(-1)?.channel, 'C200CHAN', 'the window was pinned despite the failed receipt')
  assert.equal(fixture.state.sends.at(-1)?.text, 'next')
})

test('runtime send: continuous rate limits end at the deadline', async (t) => {
  const fixture = await startFixture(t, { apiOptions: { send: () => rateLimited(10_000) } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const pending = fixture.runtime.send(textBubble('hi'))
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
  await settle()
  const pending = fixture.runtime.send(textBubble('hi'))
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
  await settle()
  const pending = fixture.runtime.send(textBubble('a'.repeat(TEXT_MAX * 2)))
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
  await settle() // the input for the frame arrives on the inbound chain
  inSend = true
  await fixture.runtime.send(textBubble('a'))
  await settle()
  const long = fixture.runtime.send(textBubble('b'.repeat(TEXT_MAX * 2)))
  for (let step = 0; step < 2; step += 1) {
    await fixture.clock.advance(MIN_POST_INTERVAL_MS)
    await settle()
  }
  assert.equal(await long, true)
  inSend = false
  assert.equal(violations, 0)
})

// ---------------------------------------------------------------------------
// Outbound media (docs/design/slack.md §11.6)

test('runtime send media: a bubble goes out part by part, each medium through the three upload steps', async (t) => {
  const paths = await files(t)
  const order: string[] = []
  const received: Uint8Array[] = []
  const fixture = await startFixture(t, {
    config: { markdown: true },
    apiOptions: {
      send: async (params) => { order.push(`postMessage(${params.text})`) },
      uploadUrl: async (params) => { order.push(`getUploadUrl(${params.filename}, ${params.length})`); return { uploadUrl: UPLOAD_URL, fileId: 'F1' } },
      uploadBytes: async (params) => {
        order.push(`uploadBytes(${params.uploadUrl}, ${params.length})`)
        received.push(new Uint8Array(await new Response(params.body).arrayBuffer()))
      },
      complete: async (params) => { order.push(`completeUpload(${params.fileId}, ${params.title}, ${params.channel}, ${params.threadTs})`) },
    },
  })
  fixture.sockets[0]?.frame(envelope(mention({ threadTs: '1000.000009', text: `<@${BOT_USER_ID}> go` })))
  await settle()
  const bubble: Bubble = [
    { type: 'text', text: 'look' },
    { type: 'image', path: paths.png },
    { type: 'text', text: 'and the document' },
    { type: 'file', path: paths.pdf, name: 'renamed.pdf' },
    { type: 'text', text: '--- footer ---' },
  ]
  assert.equal(await runSend(fixture, fixture.runtime.send(bubble)), true)
  assert.deepEqual(order, [
    'postMessage(look)',
    `getUploadUrl(x.png, 300)`,
    `uploadBytes(${UPLOAD_URL}, 300)`,
    'completeUpload(F1, x.png, C100CHAN, 1000.000009)',
    'postMessage(and the document)',
    'getUploadUrl(renamed.pdf, 9)',
    `uploadBytes(${UPLOAD_URL}, 9)`,
    'completeUpload(F1, renamed.pdf, C100CHAN, 1000.000009)',
    'postMessage(--- footer ---)',
  ])
  assert.deepEqual(received[0], paths.bytes, 'the png was streamed byte for byte')
  assert.deepEqual(received[1], new TextEncoder().encode('pdf bytes'))
  assert.equal(fixture.state.sends[0]?.mrkdwn, true, 'text still follows the markdown setting')
  assert.equal(fixture.logger.warns().length, 0)
})

test('runtime send media: a root window shares without a thread, and the file message takes a pacing slot like any other', async (t) => {
  const paths = await files(t)
  const clock = createClock()
  const at: Array<[string, number]> = []
  const fixture = await startFixture(t, {
    clock,
    apiOptions: {
      send: async (params) => { at.push([params.text, clock.now()]) },
      complete: async () => { at.push(['completeUpload', clock.now()]) },
    },
  })
  fixture.sockets[0]?.frame(envelope(dm({ channel: 'D100DM' })))
  await settle()
  const pending = fixture.runtime.send([{ type: 'image', path: paths.png, name: 'pic.png' }, { type: 'text', text: 'after' }])
  await waitFor(() => at.length === 1)
  assert.deepEqual(at.map(([what]) => what), ['completeUpload'], 'the file message goes first, the text waits for the next slot')
  assert.equal(await runSend(fixture, pending), true)
  assert.deepEqual(at, [['completeUpload', 1_000_000], ['after', 1_001_000]])
  assert.equal(fixture.state.completes[0]?.threadTs, null, 'a root window shares without thread_ts')
  assert.equal(fixture.state.uploadUrls[0]?.filename, 'pic.png', 'the title and filename come from the part name')
})

test('runtime send media: an image part named without an extension is uploaded under the path basename', async (t) => {
  const paths = await files(t)
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  assert.equal(await runSend(fixture, fixture.runtime.send([{ type: 'image', path: paths.noExt, name: 'photo' }])), true)
  assert.equal(fixture.state.uploadUrls[0]?.filename, 'image-without-extension')
  assert.equal(fixture.state.completes[0]?.title, 'photo', 'the title keeps the name')
  // No name at all: both come from the path.
  assert.equal(await runSend(fixture, fixture.runtime.send([{ type: 'file', path: paths.pdf }])), true)
  assert.equal(fixture.state.uploadUrls[1]?.filename, 'y.pdf')
  assert.equal(fixture.state.completes[1]?.title, 'y.pdf')
})

test('runtime send media: a rate limit on step ③ is waited out, then the slot retaken and the request resent', async (t) => {
  const paths = await files(t)
  const limited = (): Promise<never> => Promise.reject(new SlackApiError('ratelimited', 'slack files.completeUploadExternal rate limited', { status: 429, retryAfterMs: 500 }))
  const complete: CompleteUploadAction = (_params, call) => (call === 1 ? limited() : Promise.resolve())
  const fixture = await startFixture(t, { apiOptions: { complete } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const pending = fixture.runtime.send([{ type: 'image', path: paths.png }])
  await waitFor(() => fixture.state.completes.length === 1)
  assert.equal(await runSend(fixture, pending), true)
  assert.equal(fixture.state.completes.length, 2, 'step ③ was resent after the wait')
  assert.equal(fixture.state.uploadUrls.length, 1, 'the upload itself was not repeated')
  assert.equal(fixture.state.uploads.length, 1)
  assert.ok(fixture.logger.warns().some((line) => /rate limited; retrying in 500ms/.test(line)))
})

test('runtime send media: a rate limit on step ① is waited out and the request resent, without taking a slot', async (t) => {
  const paths = await files(t)
  const limited = (): Promise<never> => Promise.reject(new SlackApiError('ratelimited', 'slack files.getUploadURLExternal rate limited', { status: 429, retryAfterMs: 500 }))
  const uploadUrl: UploadUrlAction = (params, call) => (call === 1 ? limited() : Promise.resolve({ uploadUrl: UPLOAD_URL, fileId: 'F1' }))
  const clock = createClock()
  const fixture = await startFixture(t, { clock, apiOptions: { uploadUrl } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const pending = fixture.runtime.send([{ type: 'file', path: paths.pdf }])
  await waitFor(() => fixture.state.uploadUrls.length === 1)
  assert.equal(fixture.state.completes.length, 0, 'step ③ waits for step ①')
  await fixture.clock.advance(500)
  await waitFor(() => fixture.state.completes.length === 1)
  assert.equal(await pending, true)
  assert.equal(fixture.state.uploadUrls.length, 2)
  assert.equal(clock.now(), 1_000_500, 'only the Retry-After was waited: step ① reserved no slot, so step ③ posted at once')
  assert.equal(fixture.state.completes.length, 1)
})

test('runtime send media: a refusal on any step becomes a placeholder in place and the send still succeeds', async (t) => {
  const paths = await files(t)
  const cases: Array<{ name: string; options: Parameters<typeof createFakeApi>[0]; hint: RegExp }> = [
    { name: 'step ① missing_scope', options: { uploadUrl: () => apiError(200, 'missing_scope') }, hint: /missing_scope/ },
    { name: 'step ① file_uploads_disabled', options: { uploadUrl: () => apiError(200, 'file_uploads_disabled') }, hint: /file_uploads_disabled/ },
    { name: 'step ② 413', options: { uploadBytes: () => Promise.reject(new SlackApiError('upload_failed', 'slack upload failed (HTTP 413: too large)', { status: 413 })) }, hint: /HTTP 413/ },
    { name: 'step ② 429', options: { uploadBytes: () => Promise.reject(new SlackApiError('ratelimited', 'slack upload rate limited', { status: 429, retryAfterMs: 1 })) }, hint: /ratelimited|rate limited/ },
    { name: 'step ② network', options: { uploadBytes: () => Promise.reject(new SlackApiError('network', 'slack upload network request failed')) }, hint: /network/ },
    { name: 'step ③ internal_error', options: { complete: () => apiError(200, 'internal_error') }, hint: /internal_error/ },
    { name: 'step ③ not_in_channel', options: { complete: () => apiError(200, 'not_in_channel') }, hint: /not_in_channel.*invite the bot/ },
  ]
  for (const { name, options, hint } of cases) {
    const fixture = await startFixture(t, { apiOptions: options })
    fixture.sockets[0]?.frame(envelope(dm()))
    await settle()
    const pending = fixture.runtime.send([{ type: 'text', text: 'see' }, { type: 'image', path: paths.png }, { type: 'text', text: 'end' }])
    assert.equal(await runSend(fixture, pending), true, name)
    assert.deepEqual(fixture.state.sends.map((send) => send.text), ['see', '[图片 未发送]', 'end'], name)
    assert.equal(fixture.state.completes.length, name.startsWith('step ③') ? 1 : 0, `${name}: completeUploadExternal is never retried on a refusal`)
    assert.ok(fixture.logger.warns().some((line) => hint.test(line)), `${name}: ${fixture.logger.warns().join(' | ')}`)
    assert.ok(fixture.logger.warns().some((line) => /sending a placeholder instead/.test(line)), name)
  }
})

test('runtime send media: a file that cannot be uploaded is never requested', async (t) => {
  const paths = await files(t)
  const fixture = await startFixture(t)
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const missing = join(paths.dir, 'missing.png')
  const bubble: Bubble = [
    { type: 'file', path: missing },
    { type: 'file', path: paths.empty, name: 'empty.bin' },
    { type: 'image', path: paths.huge },
    { type: 'text', text: 'still here' },
  ]
  assert.equal(await runSend(fixture, fixture.runtime.send(bubble)), true)
  assert.deepEqual(
    fixture.state.sends.map((send) => send.text),
    ['[文件 missing.png 未发送]', '[文件 empty.bin 未发送]', '[图片 未发送]', 'still here'],
  )
  assert.equal(fixture.state.uploadUrls.length, 0, 'stat refused before any request')
  assert.equal(fixture.state.uploads.length, 0)
  const warns = fixture.logger.warns().join('\n')
  assert.match(warns, /ENOENT/)
  assert.match(warns, /the file is empty/)
  assert.match(warns, new RegExp(`the file is ${UPLOAD_MAX_BYTES + 1} bytes, Slack accepts at most 1GB`))
})

test('runtime send media: an upload that exceeds its timeout is abandoned for a placeholder', async (t) => {
  const paths = await files(t)
  const fixture = await startFixture(t, { uploadTimeoutMs: 20, apiOptions: { uploadBytes: hangUpload } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  assert.equal(await runSend(fixture, fixture.runtime.send([{ type: 'file', path: paths.pdf }])), true)
  assert.deepEqual(fixture.state.sends.map((send) => send.text), ['[文件 y.pdf 未发送]'])
  assert.ok(fixture.logger.warns().some((line) => /send file .* failed \(slack upload request timed out\)/.test(line)), fixture.logger.warns().join('\n'))
})

test('runtime send media: each medium extends the deadline of the send', async (t) => {
  const paths = await files(t)
  const mediaBudgetMs = 30_000
  const fixture = await startFixture(t, { mediaBudgetMs, apiOptions: { uploadBytes: hangUpload } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const pending = fixture.runtime.send([{ type: 'image', path: paths.png }])
  await fixture.clock.advance(SEND_DEADLINE_MS - 1)
  assert.equal(await Promise.race([pending, 'pending']), 'pending', 'the text budget alone does not end a media send')
  await fixture.clock.advance(mediaBudgetMs + 1)
  assert.equal(await pending, false)
  assert.equal(fixture.state.sends.length, 0, 'gave up: no placeholder either')
  assert.equal(fixture.clock.pending(), 0, 'the deadline timer was cancelled')
  assert.equal(MEDIA_BUDGET_MS, 150_000)
})

test('runtime send media: when the placeholder itself fails the send fails', async (t) => {
  const paths = await files(t)
  const send: SendAction = (params) => (params.text === '[图片 未发送]' ? apiError(500, 'internal_error') : Promise.resolve())
  const fixture = await startFixture(t, { apiOptions: { send, uploadUrl: () => apiError(200, 'file_uploads_disabled') } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  assert.equal(await runSend(fixture, fixture.runtime.send([{ type: 'image', path: paths.png }, { type: 'text', text: 'never sent' }])), false)
  assert.deepEqual(fixture.state.sends.map((send) => send.text), ['[图片 未发送]'])
})

test('runtime send media: stop aborts an in-flight upload: false at once, no placeholder, no warning', async (t) => {
  const paths = await files(t)
  const signals: AbortSignal[] = []
  const fixture = await startFixture(t, { apiOptions: { uploadBytes: (params) => { signals.push(params.signal!); return hang() } } })
  fixture.sockets[0]?.frame(envelope(dm()))
  await settle()
  const pending = fixture.runtime.send([{ type: 'image', path: paths.png }])
  await waitFor(() => fixture.state.uploads.length === 1)
  await fixture.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(signals[0]?.aborted, true)
  assert.equal(fixture.state.sends.length, 0)
  assert.equal(fixture.logger.warns().length, 0)
})
