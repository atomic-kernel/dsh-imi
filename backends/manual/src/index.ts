// Test-only backend: the test process itself is the backend (docs/design/manual.md).
// It has no platform connection, accounts or message protocol.
//
// The core loads this module by short name (`backend: manual`) and injects the
// inbound `input` callback through the start context. The L4 harness plays the
// platform on both sides: it submits user bubbles through `getInput()` and
// receives every `imi_backend_send(text)` plus the window-fixed receipt
// through the handler bound with `bindSink()`.
//
// Besides the three contract exports this module therefore exports
// `bindSink`, `getInput` and `isStarted`. Their signatures and behaviour are
// part of the L4 harness contract (design §0.4) and must not change.

const TAG = '[dsh-imi:backend:manual]'
const SEND_TIMEOUT_MS = 30_000
/** The largest delay Node's timers accept; a larger one overflows to 1 ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1
const SET_WINDOW_HERE = '/set-window-here'
const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'

/** Receives every outbound text. Only an explicit `false` counts as failure. */
type SinkHandler = (text: string) => boolean | void | Promise<boolean | void>

/** Host logger as passed by the core in the start context (contract §1). */
interface BackendLogger {
  warn(message: string): void
}

/** Runtime dependencies the core injects through `imi_backend_start`. */
interface BackendContext {
  logger: BackendLogger
  input: (text: unknown) => unknown
}

/** The flat plugin config; manual reads two optional test-only timing knobs. */
interface ManualConfig {
  sendTimeoutMs?: unknown
  replyTimeoutMs?: unknown
}

/** One `imi_backend_start` … `imi_backend_stop` cycle; nothing survives a stop. */
interface Runtime {
  logger: BackendLogger
  /** Inbound wrapper returned by `getInput()`; any submitted value passes through. */
  input: (text: unknown) => unknown
  /** Output point: whether the one implicit window is pinned. */
  pinned: boolean
  sendTimeoutMs: number
  replyTimeoutMs: number
  /** Settles when this runtime is stopped; it ends in-flight deliveries. */
  stoppedSignal: Promise<void>
  stop: () => void
}

type Outcome = 'ok' | 'stopped' | 'timeout' | `failed (${string})`

let sink: SinkHandler | null = null
let runtime: Runtime | null = null

/**
 * A printable reason for a thrown or rejected value. Reporting must never
 * throw, so a value that cannot be converted to a string (for example
 * `Object.create(null)`) degrades to a fixed text.
 */
function reasonOf(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error)
  } catch {
    return 'unknown error'
  }
}

/** Logging must never break the backend. */
function warn(rt: Runtime, message: string): void {
  try {
    rt.logger.warn(`${TAG} ${message}`)
  } catch {
    // ignore a broken logger
  }
}

function positiveInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_TIMEOUT_MS
    ? value
    : fallback
}

/** Bind the handler that receives every outbound text. Returns an idempotent unbind. */
export function bindSink(handler: SinkHandler | null): () => void {
  if (handler !== null && typeof handler !== 'function') {
    throw new TypeError('manual backend: sink must be a function or null')
  }
  sink = handler
  return () => {
    // A stale unbind must not clear a newer binding.
    if (sink === handler) sink = null
  }
}

/** True between a successful `imi_backend_start` and `imi_backend_stop`. */
export function isStarted(): boolean {
  return runtime !== null
}

/**
 * The `input` callback the core injected, wrapped so `/set-window-here` is
 * intercepted. Null before start and after stop; otherwise still callable.
 */
export function getInput(): ((text: unknown) => unknown) | null {
  return runtime?.input ?? null
}

/**
 * Hand one text to the sink and settle within a finite time; never rejects.
 * Shared by `send` and the window reply.
 */
async function deliver(rt: Runtime, label: string, text: string, timeoutMs: number): Promise<boolean> {
  // The sink reference is saved here and used below, so an unbind after this
  // point does not affect a delivery that has already begun. `send` checks
  // that a sink is bound immediately before calling, in this same synchronous
  // stack, so no unbind can slip in between those two reads; the window reply
  // has no such check and treats an unbound sink as a failure.
  const handler = sink
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<Outcome>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race<Outcome>([
      handler === null
        ? Promise.resolve<Outcome>('failed (sink is not bound)')
        : // The sink runs in a microtask, off the caller's synchronous stack.
          // Its rejection handler is attached with the call, so a sink that
          // rejects after the race is lost (timeout, stop) is still observed.
          Promise.resolve()
            .then(() => handler(text))
            .then(
              (result): Outcome => (result === false ? 'failed (sink returned false)' : 'ok'),
              (error: unknown): Outcome => `failed (${reasonOf(error)})`,
            ),
      rt.stoppedSignal.then((): Outcome => 'stopped'),
      deadline,
    ])
    if (outcome === 'ok') return true
    // Being interrupted by stop is not a failure and is not logged.
    if (outcome !== 'stopped') warn(rt, `${label} ${outcome}`)
    return false
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The inbound pipeline; the harness plays the platform, so this wrapper is
 * where a platform event enters. Everything is synchronous, so core arrival
 * order equals submission order.
 */
function onInput(rt: Runtime, coreInput: (text: unknown) => unknown, text: unknown): unknown {
  // Stop guard: a cached wrapper is inert once its runtime is gone.
  if (runtime !== rt) return undefined
  if (typeof text === 'string' && text.trim() === SET_WINDOW_HERE) {
    // The command is consumed here: the core never sees it. A same-window
    // re-pin is a no-op for the pin but still acknowledges.
    rt.pinned = true
    void deliver(rt, 'window reply', WINDOW_REPLY_TEXT, rt.replyTimeoutMs)
    return undefined
  }
  // Bootstrap: the first string input pins silently. '' counts as an input.
  if (typeof text === 'string') rt.pinned = true
  try {
    return coreInput(text)
  } catch (error) {
    warn(rt, `core input threw: ${reasonOf(error)}`)
    return undefined
  }
}

function createRuntime(
  logger: BackendLogger,
  coreInput: (text: unknown) => unknown,
  config: ManualConfig | null | undefined,
): Runtime {
  let stop!: () => void
  const stoppedSignal = new Promise<void>((resolve) => {
    stop = resolve
  })
  const sendTimeoutMs = positiveInteger(config?.sendTimeoutMs, SEND_TIMEOUT_MS)
  const rt: Runtime = {
    logger,
    // Created here so the core input is captured by the closure, not stored.
    input: (text) => onInput(rt, coreInput, text),
    pinned: false,
    sendTimeoutMs,
    replyTimeoutMs: positiveInteger(config?.replyTimeoutMs, sendTimeoutMs),
    stoppedSignal,
    stop,
  }
  return rt
}

export async function imi_backend_start(
  config: ManualConfig | null | undefined,
  context: BackendContext | undefined,
): Promise<void> {
  const logger = context?.logger
  const coreInput = context?.input
  // Fail fast (contract §1): no silent fallback, and no state is touched.
  if (!logger || typeof logger.warn !== 'function') {
    throw new Error('imi_backend_start: missing context.logger')
  }
  if (typeof coreInput !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime !== null) throw new Error('imi_backend_start: backend already started')
  // A start is a fresh runtime: nothing persists across stop/start.
  runtime = createRuntime(logger, coreInput, config)
}

export async function imi_backend_stop(): Promise<void> {
  // In-flight deliveries settle on their own: the stop signal wins their race
  // and they end false, so there is nothing to wait for here.
  const closing = runtime
  runtime = null
  closing?.stop()
}

export async function imi_backend_send(text: string): Promise<boolean> {
  // Snapshot: the output point is read when the send begins (backends/README §4).
  const rt = runtime
  // Not started, stopped, no output point, or no sink bound: a silent false.
  if (rt === null || !rt.pinned || sink === null) return false
  if (typeof text !== 'string' || text.trim() === '') return false
  // One logical message is one physical bubble: manual has no length limit.
  return deliver(rt, 'send', text, rt.sendTimeoutMs)
}
