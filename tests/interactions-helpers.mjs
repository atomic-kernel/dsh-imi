// interactions 单测共享 harness（不是测试文件本身）：fake ctx/machine/logger/main。
// 不依赖真实 DSH、网络或 ~/.dsh。

import { inspect } from 'node:util'
import { createInteractions } from '../src/interactions/index.mjs'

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
 * fake output machine：token 集合 + 发送计划。
 * sendPlan 每项：true | false | 'throw' | 'undefined' | deferred()
 * sendLog 记录发送时 start/end 计数，便于断言 end→confirm→next start 顺序。
 */
export function makeFakeMachine() {
  const tokens = new Set()
  const startLog = []
  const endLog = []
  const sendTexts = []
  const sendLog = []
  const sendPlan = []
  const events = []
  let tokenSeq = 0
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

  function sendRealtime(text) {
    sendTexts.push(text)
    const hostPending = trackedPromise === null ? null : inspect(trackedPromise).includes('<pending>')
    const record = { text, starts: startLog.length, ends: endLog.length, hostPending }
    sendLog.push(record)
    events.push({ type: 'send', text, hostPending })
    const step = sendPlan.shift()
    if (step === 'throw') return Promise.reject(new Error('send failed'))
    if (step === 'undefined') return Promise.resolve(undefined)
    if (step === undefined) return Promise.resolve(true)
    if (step !== null && typeof step === 'object' && 'promise' in step) return step.promise
    return Promise.resolve(step)
  }

  return {
    tokens,
    startLog,
    endLog,
    sendTexts,
    sendLog,
    sendPlan,
    events,
    onInteractionStart,
    isInteractionActive,
    onInteractionEnd,
    sendRealtime,
    clearTokens() { tokens.clear() },
    /** 测试 settle 时点：记录下一次 sendRealtime 时该 promise 是否仍 pending。 */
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

/** 构造 wire 后的 interactions + fakes。 */
export function createHarness({ main = {}, getMainAgent } = {}) {
  const fake = makeFakeCtx()
  const machine = makeFakeMachine()
  const logger = makeLogger()
  const mainAgent = main
  const interactions = createInteractions({
    ctx: fake.ctx,
    machine,
    getMainAgent: getMainAgent ?? (() => mainAgent),
    logger,
  })
  interactions.wire()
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
