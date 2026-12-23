// manual (test-only) backend: unit tests against the injected stand-ins.
//
// The direction is the reverse of a platform backend: there is no fake
// platform under the backend. The stand-ins are what the harness injects:
// the sink handler bound with `bindSink` (the fake platform sender), the
// `input` passed to `imi_backend_start` (the fake core) and a recording
// logger. See docs/design/manual.md §9.
//
// The module keeps process-level state, so the tests here must stay serial
// (node:test's default for top-level tests). Every test stops the backend and
// unbinds the sink in t.after.

import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'

import * as backend from '../src/index.js'
import { bubbleToText, textBubble } from '../../shared/src/bubble.js'
import type { Bubble } from '../../../src/backends.js'
import {
  bindSink,
  getInput,
  imi_backend_send,
  imi_backend_start,
  imi_backend_stop,
  isStarted,
} from '../src/index.js'

const REPLY = '[窗口] 已固定在此处。'
const COMMAND = '/set-window-here'
const TAG = '[dsh-imi:backend:manual]'

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('manual backend test: waitFor timed out')
    await delay(2)
  }
}

type Level = 'info' | 'warn'

interface Logger {
  entries: Array<[level: Level, message: string]>
  info(message: string): void
  warn(message: string): void
}

function createLogger(): Logger {
  const entries: Array<[Level, string]> = []
  return {
    entries,
    info(message) {
      entries.push(['info', message])
    },
    warn(message) {
      entries.push(['warn', message])
    },
  }
}

interface SetupOptions {
  config?: Record<string, unknown>
  /** Scripted sink behaviour; defaults to accepting every text. */
  onSink?: (text: string) => boolean | void | Promise<boolean | void>
  /** Bind a sink at all (default true). */
  bind?: boolean
  /** Scripted core input behaviour; the default only records the text. */
  coreInput?: (bubble: Bubble) => unknown
  /** Replace the recording logger. */
  logger?: Logger
}

async function setup(t: TestContext, options: SetupOptions = {}) {
  const core: unknown[] = []
  const sinkCalls: string[] = []
  const logger = options.logger ?? createLogger()
  const bind = options.bind ?? true
  if (!bind) bindSink(null)
  const unbind = bind
    ? bindSink((text) => {
        sinkCalls.push(text)
        return options.onSink ? options.onSink(text) : true
      })
    : () => {}
  t.after(async () => {
    await imi_backend_stop()
    unbind()
    bindSink(null) // tests may have bound their own sink after setup
  })
  const coreInput = options.coreInput
  await imi_backend_start(options.config ?? {}, {
    logger,
    stage: async () => '',
    input(bubble: unknown) {
      core.push(bubbleToText(bubble as Bubble))
      return coreInput ? coreInput(bubble as Bubble) : undefined
    },
  })
  const warns = (): string[] => logger.entries.filter(([level]) => level === 'warn').map(([, message]) => message)
  return { core, sinkCalls, logger, warns }
}

test('exports: exactly the three contract functions plus the three harness accessors', () => {
  const functions = Object.keys(backend).filter((key) => typeof backend[key as keyof typeof backend] === 'function')
  assert.deepEqual(functions.sort(), [
    'bindSink',
    'getInput',
    'imi_backend_send',
    'imi_backend_start',
    'imi_backend_stop',
    'isStarted',
  ])
})

test('lifecycle: getInput() is null before start and after stop; isStarted() tracks the runtime', async (t) => {
  assert.equal(getInput(), null)
  assert.equal(isStarted(), false)

  const h = await setup(t)
  assert.equal(typeof getInput(), 'function')
  assert.equal(isStarted(), true)
  const cached = getInput()
  assert.ok(cached)

  await imi_backend_stop()
  assert.equal(getInput(), null)
  assert.equal(isStarted(), false)

  // A cached wrapper is inert after stop: no core call, no receipt.
  cached(textBubble('hello'), [])
  cached(textBubble(COMMAND), [])
  await delay(10)
  assert.deepEqual(h.core, [])
  assert.deepEqual(h.sinkCalls, [])
  await imi_backend_stop() // idempotent
  assert.equal(isStarted(), false)
})

test('lifecycle: stop before the first start is a no-op', async (t) => {
  await imi_backend_stop()
  assert.equal(isStarted(), false)
  assert.equal(getInput(), null)
  assert.equal(await imi_backend_send(textBubble('nobody started me')), false)

  const h = await setup(t)
  assert.equal(isStarted(), true)
  getInput()?.(textBubble('hello'), [])
  assert.deepEqual(h.core, ['hello'])
})

test('start: fails fast on a missing logger or input and on a second start; state is untouched', async (t) => {
  await assert.rejects(imi_backend_start({}, undefined), /imi_backend_start: missing context\.logger/)
  await assert.rejects(imi_backend_start({}, { input() {}, stage: async () => '' } as never), /imi_backend_start: missing context\.logger/)
  await assert.rejects(
    imi_backend_start({}, { logger: { info() {} } } as never),
    /imi_backend_start: missing context\.logger/,
  )
  await assert.rejects(
    imi_backend_start({}, { logger: createLogger() } as never),
    /imi_backend_start: missing context\.input/,
  )
  await assert.rejects(
    imi_backend_start({}, { logger: createLogger(), input() {} } as never),
    /imi_backend_start: missing context\.stage/,
  )
  assert.equal(isStarted(), false, 'a failed start must not leave a runtime behind')

  const h = await setup(t)
  await assert.rejects(
    imi_backend_start({}, { logger: h.logger, input() {}, stage: async () => '' }),
    /imi_backend_start: backend already started/,
  )
  // The first runtime is still the current one.
  getInput()?.(textBubble('still-first'), [])
  assert.deepEqual(h.core, ['still-first'])
})

test('bindSink: rejects a non-function handler; unbind is idempotent and a stale unbind keeps newer bindings', async (t) => {
  for (const bad of [42, undefined, 'sink']) {
    assert.throws(() => bindSink(bad as never), TypeError)
  }

  await setup(t)
  const calls: string[] = []
  const unbindA = bindSink((text) => {
    calls.push(`A:${text}`)
    return true
  })
  const unbindB = bindSink((text) => {
    calls.push(`B:${text}`)
    return true
  })
  unbindA() // stale: must not clear the binding made after it
  unbindA() // idempotent

  getInput()?.(textBubble('seed'), [])
  assert.equal(await imi_backend_send(textBubble('x')), true)
  assert.deepEqual(calls, ['B:x'])
  unbindB() // clears the current binding
  unbindB() // idempotent
  assert.equal(await imi_backend_send(textBubble('y')), false)
  assert.deepEqual(calls, ['B:x'], 'nothing is delivered to an unbound sink')
})

test('inbound: every submission reaches the core once, verbatim, in order and before the call returns', async (t) => {
  const seen: unknown[] = []
  const h = await setup(t, {
    coreInput(bubble) {
      seen.push(bubble)
      return Promise.resolve()
    },
  })
  const texts = ['a\nb', '  spaced  ', '> quoted', '', COMMAND + ' extra', '/Set-Window-Here', `> ${COMMAND}`]
  const submit = getInput()
  assert.ok(submit)
  for (const text of texts) submit(textBubble(text), [])
  // Enqueued in the synchronous segment: all there before any await.
  assert.deepEqual(seen, texts.map(textBubble))
  assert.deepEqual(h.core, texts)
  assert.deepEqual(h.sinkCalls, [], 'ordinary input produces no receipt')
  assert.deepEqual(h.warns(), [])
})

test('inbound: the wrapper returns exactly what the core input returns; a command returns undefined', async (t) => {
  const token = { settled: true }
  const pending = Promise.resolve()
  const h = await setup(t, {
    coreInput(bubble) {
      return bubbleToText(bubble) === 'token' ? token : pending
    },
  })
  const submit = getInput()
  assert.ok(submit)
  assert.equal(submit(textBubble('token'), []), token, 'returned as-is, not awaited or wrapped')
  assert.equal(submit(textBubble('anything'), []), pending)
  assert.equal(submit(textBubble(COMMAND), []), undefined, 'a command never reaches the core')
  assert.deepEqual(h.core, ['token', 'anything'])
})

test('window: the first input pins silently; send is false before and true after; text is verbatim', async (t) => {
  const h = await setup(t)
  assert.equal(await imi_backend_send(textBubble('before pin')), false)
  assert.deepEqual(h.warns(), [], 'no output point is a silent false')

  const big = `${'x'.repeat(200_000)}\n〰︎ last line 〰︎`
  getInput()?.(textBubble('hello'), [])
  assert.deepEqual(h.core, ['hello'])
  assert.deepEqual(h.sinkCalls, [], 'bootstrap has no receipt')
  assert.equal(await imi_backend_send(textBubble(big)), true)
  assert.deepEqual(h.sinkCalls, [big], 'one physical bubble, zero transform, no segmentation')
  assert.deepEqual(h.warns(), [])

  for (const blank of ['', '   ', '\n\t']) {
    assert.equal(await imi_backend_send(textBubble(blank)), false)
  }
  // 核心保证传入的是 Bubble（合同 §1）；这里只验证空气泡不是一条消息。
  for (const empty of [[], [{ type: 'text' as const, text: ' ' }]]) {
    assert.equal(await imi_backend_send(empty), false)
  }
  assert.deepEqual(h.sinkCalls, [big])
  assert.deepEqual(h.warns(), [])
})

test('window: an empty first input pins the window too', async (t) => {
  const h = await setup(t)
  assert.equal(await imi_backend_send(textBubble('before')), false)
  getInput()?.(textBubble(''), [])
  assert.deepEqual(h.core, [''])
  assert.deepEqual(h.sinkCalls, [], 'still no receipt')
  assert.equal(await imi_backend_send(textBubble('after')), true)
  assert.deepEqual(h.sinkCalls, ['after'])
})

test('command: consumed before the core, pins, and replies through the sink; trim and re-pin', async (t) => {
  const h = await setup(t)
  const submit = getInput()
  assert.ok(submit)

  assert.equal(submit(textBubble(COMMAND), []), undefined)
  assert.equal(await imi_backend_send(textBubble('pinned by the command')), true)
  await waitFor(() => h.sinkCalls.includes(REPLY))
  assert.deepEqual(h.core, [], 'the command never reaches the core')

  // Surrounding whitespace still matches, and a same-window re-pin still replies.
  submit(textBubble(`  ${COMMAND}  `), [])
  await waitFor(() => h.sinkCalls.filter((text) => text === REPLY).length === 2)
  assert.deepEqual(h.sinkCalls, [REPLY, 'pinned by the command', REPLY])
  assert.deepEqual(h.core, [])
  assert.deepEqual(h.warns(), [])

  submit(textBubble('hello'), [])
  assert.deepEqual(h.core, ['hello'])
  assert.equal(await imi_backend_send(textBubble('out')), true)
  assert.deepEqual(h.sinkCalls, [REPLY, 'pinned by the command', REPLY, 'out'])
})

test('non-commands reach the core verbatim without a receipt', async (t) => {
  const h = await setup(t)
  const texts = [`${COMMAND} now`, `${COMMAND}\nsecond line`, '/Set-Window-Here', `> ${COMMAND}`, `> quoted\n${COMMAND}`]
  const submit = getInput()
  assert.ok(submit)
  for (const text of texts) submit(textBubble(text), [])
  await delay(10)
  assert.deepEqual(h.core, texts)
  assert.deepEqual(h.sinkCalls, [], 'no receipt for look-alikes')
  // The first of them bootstrapped the pin.
  assert.equal(await imi_backend_send(textBubble('out')), true)
  assert.deepEqual(h.sinkCalls, ['out'])
})

test('receipt: not serialized with an in-flight send', async (t) => {
  let release: (() => void) | undefined
  const h = await setup(t, {
    onSink(text) {
      if (text !== 'slow') return true
      return new Promise((resolve) => {
        release = () => resolve(true)
      })
    },
  })
  getInput()?.(textBubble('seed'), [])
  const slow = imi_backend_send(textBubble('slow'))
  await waitFor(() => h.sinkCalls.length === 1)

  getInput()?.(textBubble(COMMAND), [])
  // The receipt goes out while the send is still in flight.
  await waitFor(() => h.sinkCalls.length === 2)
  assert.deepEqual(h.sinkCalls, ['slow', REPLY])

  release?.()
  assert.equal(await slow, true)
  assert.deepEqual(h.warns(), [])
})

test('receipt: an unbound, false, throwing or timing-out sink only logs; the pin is kept', async (t) => {
  const h = await setup(t, { bind: false, config: { replyTimeoutMs: 20 } })
  getInput()?.(textBubble(COMMAND), []) // the pin is written even though no sink is bound
  await waitFor(() => h.warns().length === 1)
  assert.deepEqual(h.warns(), [`${TAG} window reply failed (sink is not bound)`])

  let replies = 0
  bindSink((text) => {
    if (text !== REPLY) return true
    replies += 1
    if (replies === 1) return false
    if (replies === 2) throw new Error('boom')
    return new Promise(() => {}) // the third never settles: hits the deadline
  })
  for (let index = 0; index < 3; index += 1) getInput()?.(textBubble(COMMAND), [])
  await waitFor(() => h.warns().length >= 4)
  await delay(40)

  assert.deepEqual(h.warns(), [
    `${TAG} window reply failed (sink is not bound)`,
    `${TAG} window reply failed (sink returned false)`,
    `${TAG} window reply failed (boom)`,
    `${TAG} window reply timeout`,
  ])
  assert.equal(h.sinkCalls.includes(REPLY), false, 'the recording sink is not bound any more')
  // Failures never roll back the pin.
  bindSink((text) => {
    h.sinkCalls.push(text)
    return true
  })
  assert.equal(await imi_backend_send(textBubble('out')), true)
  assert.deepEqual(h.sinkCalls, ['out'])
})

test('send: sink false, throw and timeout return false with one warn each; later sends keep working', async (t) => {
  const h = await setup(t, { config: { sendTimeoutMs: 20 } })
  getInput()?.(textBubble('seed'), [])
  let calls = 0
  bindSink((text) => {
    calls += 1
    if (text === 'no') return false
    if (text === 'boom') throw new Error('boom')
    if (text === 'hang') return new Promise(() => {})
    return undefined // undefined is a success
  })

  const startedAt = Date.now()
  assert.equal(await imi_backend_send(textBubble('no')), false)
  assert.equal(await imi_backend_send(textBubble('boom')), false)
  assert.equal(await imi_backend_send(textBubble('hang')), false)
  assert.ok(Date.now() - startedAt < 1000, 'a hung sink settles at its deadline')
  assert.equal(await imi_backend_send(textBubble('void-ok')), true)
  assert.equal(await imi_backend_send(textBubble('true-ok')), true)
  assert.equal(calls, 5)
  assert.deepEqual(h.warns(), [
    `${TAG} send failed (sink returned false)`,
    `${TAG} send failed (boom)`,
    `${TAG} send timeout`,
  ])
})

test('send: deliveries reach the sink in call order, one bubble per call', async (t) => {
  const h = await setup(t)
  getInput()?.(textBubble('seed'), [])
  assert.equal(await imi_backend_send(textBubble('one')), true)
  assert.equal(await imi_backend_send(textBubble('two\nlines')), true)
  assert.equal(await imi_backend_send(textBubble('three')), true)
  assert.deepEqual(h.sinkCalls, ['one', 'two\nlines', 'three'])
  assert.deepEqual(h.warns(), [])
})

test('send: any sink value other than an explicit false is a success', async (t) => {
  const h = await setup(t)
  getInput()?.(textBubble('seed'), [])
  const values: unknown[] = [
    0,
    null,
    '',
    'false',
    { ok: false },
    Number.NaN,
    undefined,
    Promise.resolve(0),
    Promise.resolve(null),
  ]
  let index = 0
  bindSink(() => {
    const value = values[index]
    index += 1
    return value as boolean | void | Promise<boolean | void> // the sink is plain JavaScript at runtime
  })
  for (const _ of values) {
    assert.equal(await imi_backend_send(textBubble('x')), true, `sink value #${index}`)
  }
  assert.deepEqual(h.warns(), [])

  // Only an explicit false, synchronous or promised, is a failure.
  bindSink(() => false)
  assert.equal(await imi_backend_send(textBubble('x')), false)
  bindSink(() => Promise.resolve(false))
  assert.equal(await imi_backend_send(textBubble('x')), false)
  assert.equal(h.warns().length, 2)
})

test('errors: a value that cannot be stringified never breaks send, the receipt or the wrapper', async (t) => {
  const unhandled: unknown[] = []
  const listener = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', listener)
  t.after(() => {
    process.off('unhandledRejection', listener)
  })

  const unprintable = Object.create(null) as object // no prototype: String() throws on it
  const h = await setup(t, {
    coreInput(bubble) {
      if (bubbleToText(bubble) === 'boom') throw unprintable
      return undefined
    },
    onSink(text) {
      if (text === 'nope') throw unprintable
      if (text === REPLY) return Promise.reject(unprintable)
      return true
    },
  })

  // send: resolves false instead of rejecting.
  getInput()?.(textBubble('seed'), []) // pin the window first; otherwise send would be a silent false
  assert.equal(await imi_backend_send(textBubble('nope')), false)
  // receipt: the failure is logged and the rejection is observed.
  getInput()?.(textBubble(COMMAND), [])
  await waitFor(() => h.warns().some((message) => message.startsWith(`${TAG} window reply failed`)))
  // wrapper: the core input throwing the same value is logged and swallowed.
  assert.equal(getInput()?.(textBubble('boom'), []), undefined)
  await delay(20)
  assert.deepEqual(h.warns(), [
    `${TAG} send failed (unknown error)`,
    `${TAG} window reply failed (unknown error)`,
    `${TAG} core input threw: unknown error`,
  ])
  assert.deepEqual(unhandled, [])
})

test('send: returns false without a log when not started, stopped, unpinned or unbound', async (t) => {
  assert.equal(await imi_backend_send(textBubble('not started')), false)

  const h = await setup(t, { bind: false })
  getInput()?.(textBubble('seed'), [])
  assert.equal(await imi_backend_send(textBubble('no sink')), false, 'pinned but no sink bound')

  bindSink((text) => {
    h.sinkCalls.push(text)
    return true
  })
  assert.equal(await imi_backend_send(textBubble('bound')), true)
  await imi_backend_stop()
  assert.equal(await imi_backend_send(textBubble('stopped')), false)
  assert.deepEqual(h.sinkCalls, ['bound'])
  assert.deepEqual(h.warns(), [], 'these are normal transient states')
})

test('send: the sink is read once at entry; unbinding right after does not cancel the delivery', async (t) => {
  const calls: string[] = []
  bindSink((text) => {
    calls.push(text)
    return true
  })
  t.after(async () => {
    await imi_backend_stop()
    bindSink(null)
  })
  await imi_backend_start({}, { logger: createLogger(), input() {}, stage: async () => '' })
  getInput()?.(textBubble('seed'), [])

  const pending = imi_backend_send(textBubble('x')) // entry check and sink snapshot happen synchronously
  bindSink(null) // before the microtask that invokes the sink
  assert.equal(await pending, true)
  assert.deepEqual(calls, ['x'])

  // Later sends see the unbound sink.
  assert.equal(await imi_backend_send(textBubble('y')), false)
  assert.deepEqual(calls, ['x'])
})

test('send: a sink that rejects after losing the race does not raise an unhandled rejection', async (t) => {
  const unhandled: unknown[] = []
  const listener = (reason: unknown): void => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', listener)
  t.after(() => {
    process.off('unhandledRejection', listener)
  })

  const late = (): Promise<boolean> =>
    delay(60).then(() => {
      throw new Error('late boom')
    })
  const h = await setup(t, {
    config: { sendTimeoutMs: 20 },
    onSink(text) {
      return text === 'late-send' || text === REPLY ? late() : true
    },
  })
  // Lost to the deadline …
  assert.equal(await imi_backend_send(textBubble('late-send')), false)
  // ... and lost to stop.
  getInput()?.(textBubble(COMMAND), [])
  await waitFor(() => h.sinkCalls.includes(REPLY))
  await imi_backend_stop()
  await delay(150) // both rejections happen here
  assert.deepEqual(unhandled, [])
})

test('send: never calls the core input, and runs the sink off the synchronous stack', async (t) => {
  const h = await setup(t)
  let inSyncStack = false
  let sinkInsideSyncStack = false
  bindSink((text) => {
    h.sinkCalls.push(text)
    sinkInsideSyncStack ||= inSyncStack
    return true
  })
  getInput()?.(textBubble('seed'), [])

  inSyncStack = true
  const pending = imi_backend_send(textBubble('x'))
  inSyncStack = false
  assert.equal(await pending, true)
  assert.equal(sinkInsideSyncStack, false)
  assert.deepEqual(h.core, ['seed'], 'the send path never reaches the core input')
})

test('stop: an in-flight send whose sink never settles ends false promptly; nothing is delivered afterwards', async (t) => {
  const h = await setup(t, { onSink: () => new Promise(() => {}) })
  getInput()?.(textBubble('seed'), [])
  const inflight = imi_backend_send(textBubble('hung'))
  await waitFor(() => h.sinkCalls.length === 1)

  const startedAt = Date.now()
  await imi_backend_stop()
  assert.ok(Date.now() - startedAt < 1000, 'stop does not wait for the hung sink')
  assert.equal(await inflight, false)
  assert.equal(await imi_backend_send(textBubble('after')), false)
  assert.equal(h.sinkCalls.includes('after'), false)
  assert.equal(getInput(), null)
  assert.deepEqual(h.warns(), [], 'being interrupted by stop is not a failure')
})

test('stop: an in-flight receipt is abandoned without a log', async (t) => {
  const h = await setup(t, {
    config: { replyTimeoutMs: 60_000 },
    onSink: () => new Promise(() => {}),
  })
  getInput()?.(textBubble(COMMAND), [])
  await waitFor(() => h.sinkCalls.length === 1)

  const startedAt = Date.now()
  await imi_backend_stop()
  assert.ok(Date.now() - startedAt < 1000)
  await delay(10)
  assert.deepEqual(h.sinkCalls, [REPLY], 'nothing was queued behind the receipt')
  assert.deepEqual(h.warns(), [])
})

test('lifecycle: stop then start is fresh (unpinned); the old wrapper stays inert', async (t) => {
  const h = await setup(t)
  const cached = getInput()
  assert.ok(cached)
  cached(textBubble(COMMAND), [])
  await waitFor(() => h.sinkCalls.length === 1)

  await imi_backend_stop()
  await imi_backend_start({}, { logger: h.logger, stage: async () => '', input: (bubble) => { h.core.push(bubbleToText(bubble)) } })
  assert.equal(isStarted(), true)
  assert.equal(await imi_backend_send(textBubble('before new pin')), false)

  cached(textBubble('hello'), [])
  cached(textBubble(COMMAND), [])
  await delay(10)
  assert.deepEqual(h.core, [], 'the wrapper of the stopped runtime does nothing')
  assert.deepEqual(h.sinkCalls, [REPLY])

  getInput()?.(textBubble('hello'), [])
  assert.equal(await imi_backend_send(textBubble('after new pin')), true)
  assert.deepEqual(h.core, ['hello'])
  assert.deepEqual(h.sinkCalls, [REPLY, 'after new pin'])
})

test('config: invalid timing knobs fall back to the defaults', async (t) => {
  // replyTimeoutMs invalid -> equals sendTimeoutMs (20 ms), observed through a timed-out receipt.
  const h = await setup(t, {
    config: { sendTimeoutMs: 20, replyTimeoutMs: 'soon' },
    onSink: (text) => (text === REPLY ? new Promise(() => {}) : true),
  })
  getInput()?.(textBubble(COMMAND), [])
  await waitFor(() => h.warns().includes(`${TAG} window reply timeout`), 1000)

  // sendTimeoutMs invalid (not a positive integer, or above what Node's timers can hold, which
  // would overflow to a 1 ms deadline) -> the 30 s default, i.e. a hung send is still pending
  // shortly after.
  for (const sendTimeoutMs of [0, 3e9]) {
    await imi_backend_stop()
    bindSink(() => new Promise(() => {}))
    await imi_backend_start({ sendTimeoutMs }, { logger: h.logger, input() {}, stage: async () => '' })
    getInput()?.(textBubble('seed'), [])
    let settled = false
    const hung = imi_backend_send(textBubble('hung')).then((ok) => {
      settled = true
      return ok
    })
    await delay(60)
    assert.equal(settled, false, `sendTimeoutMs ${sendTimeoutMs} must not produce a tiny deadline`)
    await imi_backend_stop()
    assert.equal(await hung, false)
  }
})

test('logging: a throwing logger.warn breaks neither send nor the pin', async (t) => {
  const logger: Logger = {
    entries: [],
    info() {},
    warn() {
      throw new Error('logger boom')
    },
  }
  const h = await setup(t, { logger, onSink: (text) => (text === 'no' ? false : true) })
  getInput()?.(textBubble('seed'), [])
  assert.equal(await imi_backend_send(textBubble('no')), false)

  // The receipt path only logs on failure, and the pin survives either way.
  getInput()?.(textBubble(COMMAND), [])
  await waitFor(() => h.sinkCalls.includes(REPLY))
  assert.equal(await imi_backend_send(textBubble('still pinned')), true)
  assert.deepEqual(h.sinkCalls, ['no', REPLY, 'still pinned'])
})

test('inbound: a throwing core input is logged and does not break the wrapper', async (t) => {
  const h = await setup(t, {
    coreInput() {
      throw new Error('core boom')
    },
  })
  assert.equal(getInput()?.(textBubble('x'), []), undefined)
  assert.deepEqual(h.warns(), [`${TAG} core input threw: core boom`])
  // The pin was written before the core was called.
  assert.equal(await imi_backend_send(textBubble('out')), true)
})
