// A/B/C/E/N/回合结束提示 完整块与 K（压缩）实时块的构造、join、attemptTexts、finalize。构造/join 是纯函数；
// finalize 只读取注入的 render/prefsSnapshot，不读 machine、不 emit。
// id/metrics/thinkingMs 由 machine 传入（K 是实时输出，不带 id/指标）。
//
// 本文件同时是「宿主事件载荷视图」的家：machine 消费的 session/event、
// tool/call、user/message、tool/result payload 形状在此声明（成员可选，
// machine 侧一次收窄后按视图使用——与 .mjs 版同信任级别）。

import type { Bubble } from '../backends.js'
import { hasVisibleParts } from './format.js'
import type { ExpandedRecord } from './stream.js'
import type { ReadableFn, RenderPrefs } from './render.js'

/** message.content 的分段（text/reasoning）。 */
export interface ContentPart {
  type?: string
  text?: string
}

/** 块级指标快照（machine.metrics.latest 的展开形态）。 */
export interface BlockMetrics {
  ttft?: number
  tps?: number
}

/** 工具结果的 error 形状（整形后只保留 name/code/reason）。 */
export interface ToolResultError {
  name?: string
  code?: string
  reason?: string
}

/** 工具结果整形产物（makeToolResult 输出，B 段/segment 消费）。 */
export interface ToolResult {
  text: string
  isError: boolean
  error?: ToolResultError
  meta?: unknown
}

/** A 段内嵌工具调用分段。 */
export interface AssistantSegment {
  callId: string
  name: string
  argsRaw: string
  result?: ToolResult
  /** step/end 时仍无结果（tool-renderers §4.6 ②）：renderAssistant 用未结束警告行替换这一段。 */
  unfinished?: boolean
}

export interface AssistantBlock {
  id: number
  kind: 'assistant'
  turn: number
  step: number
  reasoningText: string
  text: string
  thinkingMs: number | undefined
  segments: AssistantSegment[]
  metrics: BlockMetrics
  timer: unknown
  /** 定稿标志（fifo-restructure §2.1）：window/queued 阶段 false，flush 或 reset 置 true；A 段 result 回填资格判据（call 并入资格 = window 成员资格）。 */
  done: boolean
}

export interface ToolBlock {
  id: number
  kind: 'tool'
   callId: string
  name: string
  argsRaw: string
  result: ToolResult | undefined
  /** step/end 时仍未收到结果（output-flow §2.2 异常）：render 为固定提示行。 */
  unfinished?: boolean
  /** 所属 turn/step（宿主缺省时 undefined）：step/end 对 FIFO 居留 B 的扫描按此过滤。 */
  turn?: number
  step?: number
  metrics: BlockMetrics
  timer: unknown
  /** 定稿标志（fifo-restructure §2.1）：window/queued 阶段 false，flush 或 reset 置 true；result 并入资格判据。 */
  done: boolean
}

/** 可吸收块（A/B）：window/queued/done 三段生命周期；写入点：A 的 segments（仅 window 期）、A 段/B 的 result、B 的 unfinished。 */
export type LiveBlock = AssistantBlock | ToolBlock

export interface ResultBlock {
  id: number
  kind: 'result'
  /** 对应调用的 callId；结果头据此标注，和分开的调用卡对上。 */
  callId?: string
  /** 对应调用的参数原文（tool-renderers §4.6）：供需要参数的 section 使用（如 apply_patch 的文件行顺序）。 */
  argsRaw?: string
  name: string
  result: ToolResult
  metrics: BlockMetrics
}

export interface AttemptBlock {
  id: number
  kind: 'attempt'
  reasoningText: string
  text: string
  metrics: BlockMetrics
}

export interface AsyncBlock {
  id: number
  kind: 'async'
  source: string
  text: string
  metrics: BlockMetrics
}

/** 回合结束提示（output-flow §3.3）：turn/end 不是 completed 时的普通完整块；文本已定，render 原样输出。 */
export interface TurnEndBlock {
  id: number
  kind: 'turn-end'
  text: string
  metrics: BlockMetrics
}

/**
 * 压缩开始/结束/中止（output-flow §2.6）：实时输出，不入 FIFO、无 footer。
 * ctx 是事件时刻的上下文占用（machine 给出，口径同 footer）；start、abort 总是可见，
 * end 的摘要按 `/show-compact-summary` 的行数截断。
 */
export interface CompactBlock {
  kind: 'compact'
  phase: 'start' | 'end' | 'abort'
  ctx?: { used?: number; window?: number }
  summaryText?: string
}

/**
 * 非预期工具事件（output-flow §2.3）：所属 step/turn 结束后才到达的调用/结果，
 * 或没有对应调用的结果。不入 FIFO、无 footer，render 后立即实时输出。
 */
export interface UnexpectedBlock {
  kind: 'unexpected'
  variant: 'call' | 'result'
   callId?: string
  /** call：工具名；result：工具名，查不到调用记录时为 `callId <id>`。 */
  name: string
  argsRaw?: string
  result?: ToolResult
}

/** 完整块：进入 FIFO 的六种（都带 id 与指标快照）。 */
export type CompleteBlock =
  | AssistantBlock
  | ToolBlock
  | ResultBlock
  | AttemptBlock
  | AsyncBlock
  | TurnEndBlock

/** render 的输入：完整块，或实时输出（压缩块 K、非预期工具事件；不入 FIFO、无 footer）。 */
export type Block = CompleteBlock | CompactBlock | UnexpectedBlock

/** FIFO 条目（finalize 产物：C/E/N/回合结束提示，创建时定稿的 sealed 项；parts 是创建时的渲染结果，不可变）。 */
export interface FifoItem {
  id: number
  parts: Bubble
  metrics: BlockMetrics
}

/** FIFO live 项（fifo-restructure §2.2）：A/B 块引用，flush 时渲染；metrics 用块上创建时快照。 */
export interface LiveItem {
  block: LiveBlock
}

/** FIFO 项：sealed（C/E/N/回合结束提示）或 live（A/B 块引用）。判别用 block 字段存在性。 */
export type FifoEntry = FifoItem | LiveItem

/** live 项判别（防 `'text' in item` 陷阱：AsyncBlock/TurnEndBlock 也有 text 字段）。 */
export function isLiveItem(item: FifoEntry): item is LiveItem {
  return (item as LiveItem).block !== undefined
}

/** assistant/message 事件载荷视图（makeAssistant/machine 消费面）。 */
export interface AssistantMessageData {
  message: { content: ContentPart[] }
  turn: number
  step: number
  stream?: unknown
  usage?: Usage
  interrupted?: boolean
  contextWindow?: number
}

export interface AssistantMessageEvent {
  data: AssistantMessageData
  time?: number
}

/** usage 视图（machine metrics 消费面）。 */
export interface Usage {
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
}

/** tool/call 事件载荷视图。 */
export interface ToolCallData {
  callId: string
  name: string
  arguments: string
  turn?: number
  step?: number
}

/** user/message（含 N 源 async message）载荷视图。 */
export interface UserMessageData {
  id?: string
  content: ContentPart[]
  source?: { kind?: string }
}

/** tool/result 事件载荷视图。 */
export interface ToolResultData {
  turn?: number
  step?: number
  message: { content: ContentPart[]; isError?: boolean; source?: { callId?: string } }
  error?: ToolResultError | null
  meta?: unknown
}

export function joinContent(content: readonly ContentPart[], wantedType: string): string {
  return content.filter(block => block.type === wantedType).map(block => block.text).join('\n')
}

export function makeAssistant(
  id: number,
  event: AssistantMessageEvent,
  thinkingMs: number | undefined,
  blockMetrics: BlockMetrics,
): AssistantBlock {
  const data = event.data
  const content = data.message.content
  return {
    id,
    kind: 'assistant',
    turn: data.turn,
    step: data.step,
    reasoningText: joinContent(content, 'reasoning'),
    text: joinContent(content, 'text'),
    thinkingMs,
    segments: [],
    metrics: { ...blockMetrics },
    timer: null,
    done: false,
  }
}

export function makeTool(id: number, call: ToolCallData, metrics: BlockMetrics): ToolBlock {
  return {
    id,
    kind: 'tool',
    callId: call.callId,
    name: call.name,
    argsRaw: call.arguments,
    result: undefined,
    turn: call.turn,
    step: call.step,
    metrics: { ...metrics },
    timer: null,
    done: false,
  }
}

export function makeResult(
  id: number,
  record: { name: string; argsRaw?: string },
  result: ToolResult,
  metrics: BlockMetrics,
  callId?: string,
): ResultBlock {
  return {
    id,
    kind: 'result',
    name: record.name,
    result,
    metrics: { ...metrics },
    ...callId === undefined ? {} : { callId },
    ...record.argsRaw === undefined ? {} : { argsRaw: record.argsRaw },
  }
}

export function makeAttempt(id: number, records: readonly ExpandedRecord[], metrics: BlockMetrics): AttemptBlock {
  const { reasoningText, text } = attemptTexts(records)
  return { id, kind: 'attempt', reasoningText, text, metrics: { ...metrics } }
}

export function makeAsync(id: number, message: UserMessageData, source: string, metrics: BlockMetrics): AsyncBlock {
  return { id, kind: 'async', source, text: joinContent(message.content, 'text'), metrics: { ...metrics } }
}

export function makeTurnEnd(id: number, text: string, metrics: BlockMetrics): TurnEndBlock {
  return { id, kind: 'turn-end', text, metrics: { ...metrics } }
}

export function makeCompactStart(ctx: CompactBlock['ctx']): CompactBlock {
  return { kind: 'compact', phase: 'start', ctx }
}

export function makeCompactEnd(summary: readonly ContentPart[] | undefined, ctx: CompactBlock['ctx']): CompactBlock {
  return { kind: 'compact', phase: 'end', ctx, summaryText: joinContent(summary ?? [], 'text') }
}

export function makeCompactAbort(): CompactBlock {
  return { kind: 'compact', phase: 'abort' }
}

/**
 * attempt stream 分组：chunk.index 首次出现顺序；组内 concat、组间 '\n'；
 * 忽略 tool-call delta 与空文本；无 block-end fallback。
 */
export function attemptTexts(records: readonly ExpandedRecord[]): { reasoningText: string; text: string } {
  const reasoning = new Map<number | undefined, string>()
  const text = new Map<number | undefined, string>()
  for (const record of records) {
    const chunk = record.chunk
    if (chunk.type === 'reasoning-delta' && chunk.text !== '') {
      reasoning.set(chunk.index, (reasoning.get(chunk.index) ?? '') + chunk.text)
    } else if (chunk.type === 'text-delta' && chunk.text !== '') {
      text.set(chunk.index, (text.get(chunk.index) ?? '') + chunk.text)
    }
  }
  return { reasoningText: joinGroups(reasoning), text: joinGroups(text) }
}

function joinGroups(groups: Map<number | undefined, string>): string {
  return [...groups.values()].filter(value => value !== '').join('\n')
}

/** 工具结果整形：error 只保留 name/code/reason；meta 原样。 */
export function makeToolResult(data: ToolResultData): ToolResult {
  const error = data.error == null
    ? undefined
    : {
        name: data.error.name,
        code: data.error.code,
        ...data.error.reason === undefined ? {} : { reason: data.error.reason },
      }
  return {
    text: joinContent(data.message.content, 'text'),
    isError: data.error != null || data.message.isError === true,
    error,
    meta: data.meta,
  }
}

/** finalize 注入面：render 纯函数 + 当前展示偏好快照 + 宿主路径可读判定（出文件部件用，可缺省）。 */
export interface FinalizeDeps {
  render: (block: Block, prefs: RenderPrefs, readable?: ReadableFn) => Bubble
  prefsSnapshot: () => RenderPrefs
  readable?: ReadableFn
}

/**
 * sealed 块（C/E/N/回合结束提示）进入 FIFO 的出口（fifo-restructure §3.2 规则 2）：
 * 创建时渲染定稿，无可见部件（只有空白文字）= 隐藏块（早退，不触发保序迁移）。
 * A/B 不经此处——以 LiveItem 块引用入 FIFO，flush 时才渲染。
 */
export function finalize(block: CompleteBlock, deps: FinalizeDeps): FifoItem | null {
  const parts = deps.render(block, deps.prefsSnapshot(), deps.readable)
  if (!hasVisibleParts(parts)) return null
  return { id: block.id, parts, metrics: { ...block.metrics } }
}
