// interactions 单测共享 harness（不是测试文件本身）：fake ctx/machine/logger/main。
// 不依赖真实 DSH、网络或 ~/.dsh。
//
// M4 事件化：fake machine 的 sendRealtimeSeq 投递时取序号；每个 send settle
// 后经 sentSink 回发 (seq, ok)——由 harness 接到 interactions.onSent，模拟
// 「send actor 完成结果以 Sent 事件回队」的通路。sendPlan 语义不变
// （true | false | 'throw' | 'undefined' | deferred()），但 'throw'/'undefined'
// 与 deferred 的 reject 都按 send actor 合同转为 ok=false 的事件。

import assert from 'node:assert/strict'
import { inspect } from 'node:util'
import { createInteractions } from '../dist/src/interactions/index.js'
import type { Interactions } from '../src/interactions/index.js'
import type { AskUserQuestionItem } from '../src/interactions/parse.js'
import type { Agent, HostContext, Logger } from '../src/host.js'
import type { CoreEvent } from '../src/events/queue.js'
import type { Core, InteractionToken } from '../src/output/machine.js'

/** fake ctx.on 注册的 handler（interactions 的 waterfall answerer；返回 settle 值）。 */
export type FakeHandler = (...args: unknown[]) => unknown

/** fake ctx：只实现 on（wire 消费面），缺其余宿主服务，注入时按 HostContext 视图收窄。 */
export interface FakeCtxHarness {
  ctx: { on(name: string, handler: FakeHandler): () => void }
  handlers: Map<string, FakeHandler>
  unregistered: string[]
  onCalls(): number
}

/** sendPlan 每项：true | false | 'throw' | 'undefined' | deferred()。 */
export type SendStep = boolean | 'throw' | 'undefined' | { promise: Promise<unknown> }

/** sendLog 记录（投递时点计数 + host promise 是否仍 pending）。 */
export interface SendLogEntry {
  text: string
  starts: number
  ends: number
  hostPending: boolean | null
}

/** fake machine 的事件序（start/end/sent/send）。 */
export type MachineEvent =
  | { type: 'start'; token: InteractionToken }
  | { type: 'end'; token: InteractionToken }
  | { type: 'sent'; seq: number; ok: boolean }
  | { type: 'send'; text: string; hostPending: boolean | null; seq: number }

type MachineView = Pick<Core, 'onInteractionStart' | 'isInteractionActive' | 'onInteractionEnd' | 'sendRealtimeSeq'>

/** fake output machine：token 集合 + 投递计划 + Sent 事件回发 + 侦察记录。 */
export interface FakeMachine extends MachineView {
  tokens: Set<InteractionToken>
  startLog: InteractionToken[]
  endLog: InteractionToken[]
  sendTexts: string[]
  sendLog: SendLogEntry[]
  sendPlan: SendStep[]
  sentEvents: Array<{ seq: number; ok: boolean }>
  events: MachineEvent[]
  sendRealtime(text: string): Promise<boolean>
  setSentSink(sink: ((seq: number, ok: boolean) => void) | null): void
  clearTokens(): void
  /** 测试 settle 时点：记录下一次 sendRealtimeSeq 时该 promise 是否仍 pending。 */
  trackHostPromise(promise: Promise<unknown>): void
  /** 覆盖 onInteractionStart 抛错一次（F1）。 */
  failStartOnce(): void
}

/** fake logger：Logger 使用面 + lines spy。 */
export interface FakeLogger extends Logger {
  lines: unknown[][]
}

/** 手动 settle 的 promise（sendPlan 的 deferred 项）。 */
export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error?: unknown): void
}

/** 审批 resolve 值（interactions 合同）。 */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled'

/** 问卷 resolve 值视图：answers 项形状；其它键留给 next() 透传结果。 */
export interface QuestionOutcome {
  answers: Array<{ id?: unknown; selected: string[]; custom?: string }>
  [key: string]: unknown
}

/** 宿主 approval request 的测试视图。 */
export interface ApprovalRequestView {
  agent?: unknown
  toolName?: string
  reason?: string
  signal?: AbortSignal
  [key: string]: unknown
}

/** 宿主 user-questions request 的测试视图。 */
export interface QuestionRequestView {
  agent?: unknown
  /** 条目可带 id（DSH AskUserQuestionItem 的 id；parse.ts 的视图未声明它）。 */
  questions?: Array<AskUserQuestionItem & { id?: unknown }>
  signal?: AbortSignal
  [key: string]: unknown
}

/** createHarness 选项：main = 主 agent 身份对象（任意形状）；getMainAgent 可替换判定；
 *  getDangerFullAccess = `/cua danger-full-access` 的开关（缺省关）。 */
export interface HarnessOptions {
  main?: unknown
  getMainAgent?: () => Agent | null
  getDangerFullAccess?: () => boolean
}

/** wire 后的 interactions + fakes（Sent 事件回发已接线）。 */
export interface InteractionsHarness extends FakeCtxHarness {
  machine: FakeMachine
  logger: FakeLogger
  main: unknown
  interactions: Interactions
  /** 经 approval/request answerer 发起审批；返回 settle 值的 promise。 */
  approval(request: ApprovalRequestView): Promise<ApprovalOutcome>
  /** 经 user-questions/request answerer 发起问卷；next 为非主/agentless 时的下游。 */
  question(request: QuestionRequestView, next?: (request: unknown) => Promise<unknown>): Promise<QuestionOutcome>
}

export function makeFakeCtx(): FakeCtxHarness {
  const handlers = new Map<string, FakeHandler>()
  const unregistered: string[] = []
  let onCalls = 0
  const ctx: FakeCtxHarness['ctx'] = {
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
export function makeFakeMachine(): FakeMachine {
  const tokens = new Set<InteractionToken>()
  const startLog: InteractionToken[] = []
  const endLog: InteractionToken[] = []
  const sendTexts: string[] = []
  const sendLog: SendLogEntry[] = []
  const sendPlan: SendStep[] = []
  const sentEvents: Array<{ seq: number; ok: boolean }> = []
  const events: MachineEvent[] = []
  let tokenSeq = 0
  let sendSeq = 0
  let sentSink: ((seq: number, ok: boolean) => void) | null = null
  let trackedPromise: Promise<unknown> | null = null

  function onInteractionStart(): InteractionToken {
    const token = { id: ++tokenSeq }
    tokens.add(token)
    startLog.push(token)
    events.push({ type: 'start', token })
    return token
  }

  function isInteractionActive(token: InteractionToken): boolean {
    return tokens.has(token)
  }

  function onInteractionEnd(token: InteractionToken): boolean {
    endLog.push(token)
    events.push({ type: 'end', token })
    return tokens.delete(token)
  }

  function emitSent(seq: number, ok: boolean): void {
    sentEvents.push({ seq, ok })
    events.push({ type: 'sent', seq, ok })
    if (sentSink !== null) sentSink(seq, ok)
  }

  function sendRealtimeSeq(text: string): { seq: number; promise: Promise<boolean> } {
    sendSeq += 1
    const seq = sendSeq
    sendTexts.push(text)
    const hostPending = trackedPromise === null ? null : inspect(trackedPromise).includes('<pending>')
    const record: SendLogEntry = { text, starts: startLog.length, ends: endLog.length, hostPending }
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

  function sendRealtime(text: string): Promise<boolean> {
    return sendRealtimeSeq(text).promise
  }

  const machine: FakeMachine = {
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
  return machine
}

export function makeLogger(): FakeLogger {
  const lines: unknown[][] = []
  return {
    lines,
    warn(...args) { lines.push(args) },
    info(...args) { lines.push(args) },
  }
}

export function deferred<T = boolean>(): Deferred<T> {
  // Promise executor 同步执行：初值只为类型，随即被覆盖。
  let resolve: (value: T) => void = () => {}
  let reject: (error?: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

export function abortableRequest(base: Record<string, unknown> = {}): {
  request: Record<string, unknown> & { signal: AbortSignal }
  controller: AbortController
} {
  const controller = new AbortController()
  return { request: { ...base, signal: controller.signal }, controller }
}

/** 等 pump/发送链的 microtask 走完。 */
export function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export function hostErrorShape(error: unknown): { name: unknown; message: unknown; code: unknown } {
  const view = error as { name?: unknown; message?: unknown; code?: unknown } | null | undefined
  return { name: view?.name, message: view?.message, code: view?.code }
}

/** 构造 wire 后的 interactions + fakes（Sent 事件回发已接线）。 */
export function createHarness({ main = {}, getMainAgent, getDangerFullAccess }: HarnessOptions = {}): InteractionsHarness {
  const fake = makeFakeCtx()
  const machine = makeFakeMachine()
  const logger = makeLogger()
  const mainAgent = main
  let interactions: Interactions
  interactions = createInteractions({
    // 假宿主：ctx 只有 on、主 agent 是任意身份对象（interactions 只做身份比较）。
    ctx: fake.ctx as unknown as HostContext,
    machine,
    getMainAgent: getMainAgent ?? (() => mainAgent as Agent | null),
    logger,
    getDangerFullAccess,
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
      const handler = fake.handlers.get('approval/request')
      assert.ok(handler, 'createHarness 已 wire：approval/request handler 已注册')
      return handler(request, async () => 'unavailable') as Promise<ApprovalOutcome>
    },
    question(request, next = async () => ({ answers: [] })) {
      const handler = fake.handlers.get('user-questions/request')
      assert.ok(handler, 'createHarness 已 wire：user-questions/request handler 已注册')
      return handler(request, next) as Promise<QuestionOutcome>
    },
  }
}
