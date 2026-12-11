// Window pinning (/set-window-here) for the manual (test-only) backend:
// command interception inside the injected input wrapper, the single implicit
// window, the backend-originated receipt on the shared serial chain, deadlines
// and stop draining. Contract §15 + impl §2-§4.
//
// The module keeps process-level singleton state, so tests in this file must
// stay serial (node:test's default for top-level tests). Every test starts a
// fresh runtime and stops it in t.after; stop also resets the pin.
//
// N/A in manual (it has no platform concepts; not simulated here):
// other-window silent ignore, allowedUsers, @bot/DM addressing, quote
// assembly/recognition, attachments. The harness is trusted to submit valid
// bubbles, so the first submitted string is the only bootstrap condition.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  bindSink,
  getInput,
  imi_backend_send,
  imi_backend_start,
  imi_backend_stop,
  isStarted,
} from '../src/index.mjs'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('manual-window test: waitFor timed out')
    await delay(2)
  }
}

function createLogger() {
  const entries = []
  return {
    entries,
    info(message) {
      entries.push(['info', message])
    },
    warn(message) {
      entries.push(['warn', message])
    },
    error(message) {
      entries.push(['error', message])
    },
  }
}

async function setup(t, { config = {}, onSink, bind = true } = {}) {
  const core = []
  const sinkCalls = []
  const logger = createLogger()
  if (!bind) bindSink(null)
  const unbind = bind
    ? bindSink((text) => {
        sinkCalls.push(text)
        return onSink ? onSink(text) : true
      })
    : () => {}
  t.after(async () => {
    await imi_backend_stop()
    unbind()
  })
  await imi_backend_start(config, {
    logger,
    input(text) {
      core.push(text)
    },
  })
  return { core, sinkCalls, logger }
}

test('getInput: null before start/after stop; a cached wrapper is inert after stop', async (t) => {
  assert.equal(getInput(), null)
  assert.equal(isStarted(), false)

  const h = await setup(t)
  assert.equal(typeof getInput(), 'function')
  assert.equal(isStarted(), true)
  const cached = getInput()

  await imi_backend_stop()
  assert.equal(getInput(), null)
  assert.equal(isStarted(), false)

  cached('hello')
  cached(COMMAND)
  await delay(10)
  assert.deepEqual(h.core, [])
  assert.deepEqual(h.sinkCalls, [])
})

test('bootstrap: the first submitted input pins silently and reaches core', async (t) => {
  const h = await setup(t)
  assert.equal(await imi_backend_send('before pin'), false) // no output point yet

  getInput()('hello')
  assert.deepEqual(h.core, ['hello'])
  assert.deepEqual(h.sinkCalls, []) // bootstrap has no receipt

  getInput()('again')
  assert.deepEqual(h.core, ['hello', 'again'])

  assert.equal(await imi_backend_send('out'), true)
  assert.deepEqual(h.sinkCalls, ['out'])
})

test('command: consumed before input, replies via sink; trim and same-window no-op reply', async (t) => {
  const h = await setup(t)

  getInput()(COMMAND)
  await waitFor(() => h.sinkCalls.length === 1)
  assert.deepEqual(h.core, [])
  assert.deepEqual(h.sinkCalls, [REPLY])

  // Surrounding whitespace still matches (trim), and a no-op re-pin acknowledges.
  getInput()('  /set-window-here  ')
  await waitFor(() => h.sinkCalls.length === 2)
  assert.deepEqual(h.core, [])
  assert.deepEqual(h.sinkCalls, [REPLY, REPLY])

  // The command pinned the (only) window: normal input and sends work.
  getInput()('hello')
  assert.deepEqual(h.core, ['hello'])
  assert.equal(await imi_backend_send('out'), true)
  assert.deepEqual(h.sinkCalls, [REPLY, REPLY, 'out'])
})

test('non-commands: args, multiline, case and hand-typed "> " lines reach core', async (t) => {
  const h = await setup(t)
  const texts = [
    '/set-window-here now',
    '/set-window-here\nsecond line',
    '/Set-Window-Here',
    '> /set-window-here',
    '> quoted\n/set-window-here',
  ]
  for (const text of texts) getInput()(text)
  await delay(10)

  assert.deepEqual(h.core, texts)
  assert.deepEqual(h.sinkCalls, [])
  assert.equal(await imi_backend_send('out'), true) // the first text bootstrapped
  assert.deepEqual(h.sinkCalls, ['out'])
})

test('single window (D10): no other-window dimension; every input and send uses the one window', async (t) => {
  const h = await setup(t)
  getInput()('seed')
  getInput()('more input from the same and only window')
  assert.deepEqual(h.core, ['seed', 'more input from the same and only window'])
  // "other window: silently ignore" is unreachable: manual has no chat/topic
  // identity, so there is no second window to filter.
  assert.equal(await imi_backend_send('one'), true)
  assert.equal(await imi_backend_send('two'), true)
  assert.deepEqual(h.sinkCalls, ['one', 'two'])
})

test('reply waits for the in-flight send and is the next bubble after it', async (t) => {
  let release
  const h = await setup(t, {
    onSink(text) {
      if (text === 'slow') {
        return new Promise((resolve) => {
          release = () => resolve(true)
        })
      }
      return true
    },
  })
  getInput()('seed')
  const slow = imi_backend_send('slow')
  await waitFor(() => h.sinkCalls.length === 1)

  getInput()(COMMAND)
  await delay(10)
  assert.deepEqual(h.sinkCalls, ['slow']) // receipt is queued behind the send

  release()
  assert.equal(await slow, true)
  await waitFor(() => h.sinkCalls.length === 2)
  assert.deepEqual(h.sinkCalls, ['slow', REPLY])
})

test('reply: a hung sink gives up at the reply deadline; the chain keeps working', async (t) => {
  const h = await setup(t, {
    config: { replyTimeoutMs: 20 },
    onSink(text) {
      return text === REPLY ? new Promise(() => {}) : true
    },
  })
  getInput()(COMMAND)
  await delay(60)

  assert.equal(await imi_backend_send('still works'), true)
  assert.deepEqual(h.sinkCalls, [REPLY, 'still works'])
  assert.ok(
    h.logger.entries.some(
      ([level, message]) => level === 'warn' && message.includes('window reply failed: timeout'),
    ),
  )
})

test('stop: a send queued behind a hung reply settles false and is never delivered', async (t) => {
  const h = await setup(t, {
    config: { replyTimeoutMs: 60_000 },
    onSink(text) {
      return text === REPLY ? new Promise(() => {}) : true
    },
  })
  getInput()(COMMAND)
  await waitFor(() => h.sinkCalls.length === 1)

  const queued = imi_backend_send('queued')
  await imi_backend_stop()
  assert.equal(await queued, false)
  assert.deepEqual(h.sinkCalls, [REPLY])
  assert.equal(getInput(), null)
})

test('stop: an in-flight send whose sink never settles does not block shutdown', async (t) => {
  const h = await setup(t, {
    onSink() {
      return new Promise(() => {})
    },
  })
  getInput()('seed')
  const inflight = imi_backend_send('hung')
  await waitFor(() => h.sinkCalls.length === 1)

  const startedAt = Date.now()
  await imi_backend_stop()
  assert.ok(Date.now() - startedAt < 1000)
  assert.equal(await inflight, false)
  assert.deepEqual(h.sinkCalls, ['hung'])
})

test('stop: a reply queued behind an in-flight send is never attempted', async (t) => {
  const h = await setup(t, {
    onSink(text) {
      return text === 'slow' ? new Promise(() => {}) : true
    },
  })
  getInput()('seed')
  const slow = imi_backend_send('slow')
  await waitFor(() => h.sinkCalls.length === 1)

  getInput()(COMMAND) // receipt is queued behind the in-flight send
  await imi_backend_stop()
  assert.equal(await slow, false)
  assert.deepEqual(h.sinkCalls, ['slow']) // the receipt was skipped, not delivered
})

test('stop: commands after stop are ignored, even through a cached wrapper', async (t) => {
  const h = await setup(t)
  const cached = getInput()
  getInput()('seed')
  await imi_backend_stop()

  cached(COMMAND)
  cached('hello')
  await delay(10)
  assert.deepEqual(h.core, ['seed'])
  assert.deepEqual(h.sinkCalls, [])
  assert.equal(getInput(), null)
  assert.equal(await imi_backend_send('out'), false)
})

test('multiple commands: receipts/sends are serialized in chain order', async (t) => {
  let inFlight = 0
  let maxInFlight = 0
  const h = await setup(t, {
    onSink(text) {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const wait = text === REPLY ? 5 : 0
      return delay(wait).then(() => {
        inFlight -= 1
        return true
      })
    },
  })
  getInput()(COMMAND)
  const mid = imi_backend_send('mid')
  getInput()(COMMAND)
  getInput()(COMMAND)

  assert.equal(await mid, true)
  await waitFor(() => h.sinkCalls.length === 4)
  assert.deepEqual(h.sinkCalls, [REPLY, 'mid', REPLY, REPLY])
  assert.deepEqual(h.core, [])
  assert.equal(maxInFlight, 1)

  assert.equal(await imi_backend_send('out'), true)
  assert.deepEqual(h.sinkCalls, [REPLY, 'mid', REPLY, REPLY, 'out'])
})

test('send: a deadline firing while queued skips dispatch and settles false', async (t) => {
  let releaseReply
  const h = await setup(t, {
    config: { sendTimeoutMs: 40, replyTimeoutMs: 5000 },
    onSink(text) {
      if (text === REPLY) {
        return new Promise((resolve) => {
          releaseReply = () => resolve(true)
        })
      }
      return true
    },
  })
  getInput()(COMMAND)
  await waitFor(() => typeof releaseReply === 'function')

  const late = imi_backend_send('late') // queued behind the reply; deadline 40ms
  assert.equal(await late, false)
  assert.equal(h.sinkCalls.includes('late'), false)

  releaseReply()
  await delay(10) // the queued dispatch observes `settled` and skips
  assert.equal(await imi_backend_send('after'), true)
  assert.deepEqual(h.sinkCalls, [REPLY, 'after'])
})

test('send: a hung in-flight sink settles false at its deadline and unblocks the chain', async (t) => {
  const h = await setup(t, {
    config: { sendTimeoutMs: 20 },
    onSink(text) {
      return text === 'hung' ? new Promise(() => {}) : true
    },
  })
  getInput()('seed')

  assert.equal(await imi_backend_send('hung'), false)
  assert.ok(
    h.logger.entries.some(
      ([level, message]) => level === 'warn' && message.includes('send timed out'),
    ),
  )
  assert.equal(await imi_backend_send('after'), true)
  assert.deepEqual(h.sinkCalls, ['hung', 'after'])
})

test('reply: an unbound/failed sink only logs; the pin is not rolled back', async (t) => {
  const h = await setup(t, { bind: false })
  getInput()(COMMAND) // pin is written even though no sink is bound
  await delay(10)
  assert.ok(
    h.logger.entries.some(
      ([level, message]) => level === 'warn' && message.includes('window reply failed'),
    ),
  )
  assert.equal(await imi_backend_send('no sink'), false)

  bindSink((text) => {
    h.sinkCalls.push(text)
    return true
  })
  t.after(() => bindSink(null))
  assert.equal(await imi_backend_send('out'), true)
  assert.deepEqual(h.sinkCalls, ['out'])
})

test('reply: a false/throwing sink only logs; the pin is retained', async (t) => {
  let replies = 0
  const h = await setup(t, {
    onSink(text) {
      if (text !== REPLY) return true
      replies += 1
      if (replies === 1) return false
      if (replies === 2) throw new Error('boom')
      return true
    },
  })

  getInput()(COMMAND)
  await waitFor(() => replies === 1)
  getInput()(COMMAND) // same-window no-op re-pin still replies
  await waitFor(() => replies === 2)
  await delay(10)

  const warnings = h.logger.entries.filter(
    ([level, message]) => level === 'warn' && message.includes('window reply failed'),
  )
  assert.equal(warnings.length, 2)
  assert.equal(await imi_backend_send('out'), true) // failures never roll back the pin
  assert.deepEqual(h.sinkCalls, [REPLY, REPLY, 'out'])
})

test('lifecycle: stop then start comes back unpinned (no persistence)', async (t) => {
  const h = await setup(t)
  getInput()(COMMAND)
  await waitFor(() => h.sinkCalls.length === 1)

  await imi_backend_stop()
  await imi_backend_start(
    {},
    {
      logger: h.logger,
      input(text) {
        h.core.push(text)
      },
    },
  )
  assert.equal(await imi_backend_send('before new pin'), false)

  getInput()('hello')
  assert.equal(await imi_backend_send('after new pin'), true)
  assert.deepEqual(h.core, ['hello'])
  assert.deepEqual(h.sinkCalls, [REPLY, 'after new pin'])
})
