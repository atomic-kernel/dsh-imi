import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatError } from '../src/protocol/index.js'
import { emitGroup, sentTo, setupRuntime, waitFor, type Harness, type HarnessOptions } from './helpers.js'

const MAX = 4000

/** A started runtime whose window is pinned to group g1 by a seed message. */
async function pinned(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await setupRuntime(options)
  emitGroup(harness.fake, { id: 'seed', text: '@dshbot seed' })
  harness.core.length = 0 // the seed only pins the window
  return harness
}

function texts(harness: Awaited<ReturnType<typeof setupRuntime>>): string[] {
  return harness.fake.state.requests.map((call) => (call.data as { text: string }).text)
}

test('send: false without a window, before login, after stop, or for a non-string', async () => {
  const harness = await setupRuntime({ login: false })
  assert.equal(await harness.runtime.send('x'), false)
  assert.equal(harness.fake.state.requests.length, 0) // rejected without reaching the server

  harness.fake.login()
  emitGroup(harness.fake) // pins the window
  assert.equal(await harness.runtime.send('   '), true) // nothing to send is not a failure
  assert.equal(await harness.runtime.send(''), true)
  assert.equal(await harness.runtime.send(123 as unknown as string), false)
  assert.equal(harness.fake.state.requests.length, 0)
  assert.equal(await harness.runtime.send('ok'), true)
  await harness.runtime.stop()
  assert.equal(await harness.runtime.send('after stop'), false)
  assert.deepEqual(texts(harness), ['ok'])
})

test('send: while the bot is not logged in it fails at once with NOT_READY and a warning', async () => {
  const harness = await setupRuntime()
  emitGroup(harness.fake) // pins the window
  harness.fake.login(null) // as after a disconnect
  assert.equal(await harness.runtime.send('x'), false)
  assert.equal(harness.fake.state.requests.length, 0)
  assert.ok(harness.logger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('NOT_READY')))
})

test('send: 4000 units go out as one bubble, 4001 as two lossless ones, and the footer stays whole', async () => {
  const harness = await pinned()
  assert.equal(await harness.runtime.send('a'.repeat(MAX)), true)
  assert.deepEqual(texts(harness), ['a'.repeat(MAX)])

  assert.equal(await harness.runtime.send('b'.repeat(MAX + 1)), true)
  const chunks = texts(harness).slice(1)
  assert.equal(chunks.length, 2)
  assert.equal(chunks.join(''), 'b'.repeat(MAX + 1))
  assert.ok(chunks.every((chunk) => chunk.length <= MAX))

  const footerText = `${'x'.repeat(3990)}\nctx 1k/64k (2%) · idle · 1 tps · ttft 0.1s`
  assert.equal(await harness.runtime.send(footerText), true)
  const footerChunks = texts(harness).slice(3)
  assert.equal(footerChunks.join(''), footerText)
  assert.ok(footerChunks.at(-1)?.endsWith('ttft 0.1s'))
})

test('send: segmentation edge vectors stay lossless and within the limit', async () => {
  const harness = await pinned()
  const vectors = [
    `${'a'.repeat(1999)}\n${'F'.repeat(3001)}`,
    `${'x'.repeat(3990)}\nfooter`,
    `${'a'.repeat(2000)}\n${'F'.repeat(4001)}`,
    'x'.repeat(9001),
    `\n${'F'.repeat(5000)}`,
    '😀'.repeat(2500),
  ]
  for (const text of vectors) {
    const before = texts(harness).length
    assert.equal(await harness.runtime.send(text), true)
    const chunks = texts(harness).slice(before)
    assert.equal(chunks.join(''), text)
    assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= MAX))
  }
})

test('send: one bubble goes out only after the previous one succeeded', async () => {
  const order: string[] = []
  const gate = { release: (): void => {} }
  let held = 0
  const harness = await pinned({
    script: (call) => {
      const text = (call.data as { text: string }).text
      order.push(`start ${text.slice(0, 1)}`)
      // Only the very first bubble waits; everything else settles at once.
      if (++held > 1) return {}
      return new Promise((resolve) => {
        gate.release = () => {
          order.push('end a')
          resolve({})
        }
      })
    },
  })
  const sending = harness.runtime.send('a'.repeat(MAX + 1)) // two bubbles
  await waitFor(() => order.includes('start a'))
  assert.equal(harness.fake.state.requests.length, 1) // the second bubble waits for the first
  gate.release()
  assert.equal(await sending, true)
  assert.equal(await harness.runtime.send('b'), true)
  assert.deepEqual(order, ['start a', 'end a', 'start a', 'start b'])
  assert.deepEqual(sentTo(harness.fake).map(([, text]) => text.length), [MAX, 1, 1])
})

test('send: a failed bubble stops the rest, returns false without throwing, and the next send works', async () => {
  let calls = 0
  const harness = await pinned({
    script: () => {
      calls += 1
      if (calls === 1) throw new ChatError('TEXT_INVALID', '消息不能为空')
      return {}
    },
  })
  assert.equal(await harness.runtime.send('x'.repeat(MAX + 1)), false)
  assert.equal(calls, 1) // the second bubble was never attempted
  assert.ok(harness.logger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('TEXT_INVALID')))
  assert.equal(await harness.runtime.send('next'), true)
  assert.equal(calls, 2)
})

test('send: a request that is not answered fails when the timeout runs out', async () => {
  const harness = await pinned({
    sendTimeoutMs: 30,
    script: (call) => ((call.data as { text: string }).text === 'hang' ? new Promise(() => {}) : {}),
  })
  assert.equal(await harness.runtime.send('hang'), false)
  assert.ok(harness.logger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('TIMEOUT')))
  // The next send gets a fresh budget.
  assert.equal(await harness.runtime.send('fine'), true)
})

test('send: a multi-bubble message shares one timeout budget', async () => {
  // The first bubble takes 300 ms of a 400 ms budget; the second needs 200 ms of what is left.
  // Margins are kept in the hundreds of ms so a loaded machine delaying the first timer does not
  // exhaust the budget before the second request is issued.
  const harness = await pinned({
    sendTimeoutMs: 400,
    script: (call) =>
      new Promise((resolve) => {
        setTimeout(resolve, (call.data as { text: string }).text.startsWith('x') ? 300 : 200)
      }),
  })
  assert.equal(await harness.runtime.send(`${'x'.repeat(MAX)}${'y'.repeat(5)}`), false)
  const [first, second] = harness.fake.state.requests.map((call) => call.timeoutMs ?? 0)
  assert.ok(first <= 400 && first > 0)
  assert.ok(second > 0 && second < first)
  assert.ok(harness.logger.entries.some((entry) => entry.level === 'warn' && entry.message.includes('TIMEOUT')))
})

test('stop: an in-flight send settles false at once and nothing more is sent', async () => {
  const harness = await setupRuntime({ script: () => new Promise(() => {}) })
  emitGroup(harness.fake) // pins the window
  const pending = harness.runtime.send('pending')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(harness.fake.state.requests.length, 1)
  await harness.runtime.stop()
  assert.equal(await pending, false)
  assert.equal(await harness.runtime.send('later'), false)
  assert.equal(harness.fake.state.requests.length, 1)
})

test('send never calls input, not even while a send is in flight', async () => {
  const gate = { release: (): void => {} }
  const harness = await setupRuntime({
    script: () =>
      new Promise((resolve) => {
        gate.release = () => resolve({})
      }),
  })
  emitGroup(harness.fake, { id: 'm1', text: '@dshbot first' })
  const sending = harness.runtime.send('reply') // hangs until released
  await new Promise<void>((resolve) => setImmediate(resolve))
  emitGroup(harness.fake, { id: 'm2', text: '@dshbot second' }) // arrives while the send is in flight
  assert.deepEqual(harness.core, ['first', 'second']) // delivered by the event callback, in order
  gate.release()
  assert.equal(await sending, true)
  assert.deepEqual(harness.core, ['first', 'second'])
  assert.equal(harness.fake.state.requests.length, 1)
})
