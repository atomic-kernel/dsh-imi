// interactions 单测共享 harness（不是测试文件本身）：fake ctx/machine/logger/main。
// 不依赖真实 DSH、网络或 ~/.dsh。
//
// M4 事件化：fake machine 的 sendRealtimeSeq 投递时取序号；每个 send settle
// 后经 sentSink 回发 (seq, ok)——由 harness 接到 interactions.onSent，模拟
// 「send actor 完成结果以 Sent 事件回队」的通路。sendPlan 语义不变
// （true | false | 'throw' | 'undefined' | deferred()），但 'throw'/'undefined'
// 与 deferred 的 reject 都按 send actor 合同转为 ok=false 的事件。

import { inspect } from 'node:util'
import { createInteractions } from '../dist/interactions/index.js'

export function makeFakeCtx() {
  const handlers = new Map()
  const unregistered = []
  let onCalls = 0
  const ctx = {
    on(name, handler) {
      onCalls += 1
      handlers.set(name, handler)
      return () => {
        if (handlers.get(name) === handler) handlers.delete(name)
        unregistered.push(name)
      }
    },
  }
  return {
    ctx,
    handlers,
    unregistered,
    onCalls: () => onCalls,
  }
}

/**
 * fake output machine：token 集合 + 投递计划 + Sent 事件回发。
 * sendPlan 每项：true | false | 'throw' | 'undefined' | deferred()
 *   （'throw'/'undefined'/deferred-reject 均按 send actor 合同转 ok=false）。
 * sendLog 记录投递时点计数（starts/ends/hostPending），供顺序断言。
 * sentSink：send settle 后回发 (seq, ok)，harness 接 interactions.onSent。
 */
export function makeFakeMachine() {
  const tokens = new Set()
  const startLog = []
  const endLog = []
  const sendTexts = []
  const sendLog = []
  const sendPlan = []
  const sentEvents = []
  const events = []
  let tokenSeq = 0
  let sendSeq = 0
  let sentSink = null
  let trackedPromise = null

  function onInteractionStart() {
    const token = { id: ++tokenSeq }
    tokens.add(token)
    startLog.push(token)
    events.push({ type: 'start', token })
    return token
  }

  function isInteractionActive(token) {
    return tokens.has(token)
  }

  function onInteractionEnd(token) {
    endLog.push(token)
    events.push({ type: 'end', token })
    return tokens.delete(token)
  }

  function emitSent(seq, ok) {
    sentEvents.push({ seq, ok })
    events.push({ type: 'sent', seq, ok })
    if (sentSink !== null) sentSink(seq, ok)
  }

  function sendRealtimeSeq(text) {
    sendSeq += 1
    const seq = sendSeq
    sendTexts.push(text)
    const hostPending = trackedPromise === null ? null : inspect(trackedPromise).includes('<pending>')
    const record = { text, starts: startLog.length, ends: endLog.length, hostPending }
    sendLog.push(record)
    events.push({ type: 'send', text, hostPending, seq })
    const step = sendPlan.shift()
    if (step !== null && typeof step === 'object' && 'promise' in step) {
      // deferred：测试手动 settle；settle 后回发 Sent 事件（模拟 actor 完成回调）。
      const promise = step.promise.then(
        ok => { emitSent(seq, ok === true); return ok === true },
        () => { emitSent(seq, false); return false },
      )
      return { seq, promise }
    }
    // 立即 settle：Sent 事件在微任务回发（对齐真实 actor 的 await 边界）。
    const ok = step === 'throw' || step === 'undefined' ? false : step === undefined ? true : Boolean(step)
    Promise.resolve().then(() => emitSent(seq, ok))
    return { seq, promise: Promise.resolve(ok) }
  }

  function sendRealtime(text) {
    return sendRealtimeSeq(text).promise
  }

  return {
    tokens,
    startLog,
    endLog,
    sendTexts,
    sendLog,
    sendPlan,
    sentEvents,
    events,
    onInteractionStart,
    isInteractionActive,
    onInteractionEnd,
    sendRealtime,
    sendRealtimeSeq,
    setSentSink(sink) { sentSink = sink },
    clearTokens() { tokens.clear() },
    /** 测试 settle 时点：记录下一次 sendRealtimeSeq 时该 promise 是否仍 pending。 */
    trackHostPromise(promise) { trackedPromise = promise },
    /** 覆盖 onInteractionStart 抛错一次（F1）。 */
    failStartOnce() {
      const original = this.onInteractionStart
      let failed = false
      this.onInteractionStart = () => {
        if (failed) return original.call(this)
        failed = true
        throw new Error('onInteractionStart failed')
      }
    },
  }
}

export function makeLogger() {
  const lines = []
  return {
    lines,
    warn(...args) { lines.push(args) },
    info(...args) { lines.push(args) },
  }
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

export function abortableRequest(base = {}) {
  const controller = new AbortController()
  return { request: { ...base, signal: controller.signal }, controller }
}

/** 等 pump/发送链的 microtask 走完。 */
export function flush() {
  return new Promise(resolve => setImmediate(resolve))
}

export function hostErrorShape(error) {
  return { name: error?.name, message: error?.message, code: error?.code }
}

/** 构造 wire 后的 interactions + fakes（Sent 事件回发已接线）。 */
export function createHarness({ main = {}, getMainAgent } = {}) {
  const fake = makeFakeCtx()
  const machine = makeFakeMachine()
  const logger = makeLogger()
  const mainAgent = main
  let interactions
  interactions = createInteractions({
    ctx: fake.ctx,
    machine,
    getMainAgent: getMainAgent ?? (() => mainAgent),
    logger,
    // 单测无事件循环：PromoteInteraction 标记同步消费（等价 machine-event-pump 的
    // drain-on-push）；真实 loop 的顺序语义由 interactions-events 的队列用例覆盖。
    pushEvent(event) {
      if (event?.type === 'marker' && event.marker === 'PromoteInteraction') {
        interactions.pump()
      }
    },
  })
  interactions.wire()
  machine.setSentSink((seq, ok) => interactions.onSent(seq, ok))
  return {
    ...fake,
    machine,
    logger,
    main: mainAgent,
    interactions,
    approval(request) {
      return fake.handlers.get('approval/request')(request, async () => 'unavailable')
    },
    question(request, next = async () => ({ answers: [] })) {
      return fake.handlers.get('user-questions/request')(request, next)
    },
  }
}
