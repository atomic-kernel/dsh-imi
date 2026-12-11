// A/B/C/E/N/K 统一构造、join、attemptTexts、finalize。构造/join 是纯函数；
// finalize 只读取注入的 render/prefsSnapshot，不读 machine、不 emit。
// id/metrics/thinkingMs 由 machine 传入。
//
// 本文件同时是「宿主事件载荷视图」的家：machine 消费的 session/event、
// tool/call、user/message、tool/result payload 形状在此声明（成员可选，
// machine 侧一次收窄后按视图使用——与 .mjs 版同信任级别）。

import type { ExpandedRecord } from './stream.js'
import type { RenderPrefs } from './render.js'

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
  deadline: number
  timer: unknown
  closed: boolean
}

export interface ToolBlock {
  id: number
  kind: 'tool'
  name: string
  argsRaw: string
  result: ToolResult | undefined
  metrics: BlockMetrics
  deadline: number
  timer: unknown
  closed: boolean
}

export interface ResultBlock {
  id: number
  kind: 'result'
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

export interface CompactBlock {
  id: number
  kind: 'compact'
  phase: 'start' | 'summary'
  summaryText?: string
  metrics: BlockMetrics
}

export type Block =
  | AssistantBlock
  | ToolBlock
  | ResultBlock
  | AttemptBlock
  | AsyncBlock
  | CompactBlock

/** FIFO 条目（finalize 产物）。 */
export interface FifoItem {
  id: number
  text: string
  metrics: BlockMetrics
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
    deadline: 0,
    timer: null,
    closed: false,
  }
}

export function makeTool(id: number, call: ToolCallData, metrics: BlockMetrics): ToolBlock {
  return {
    id,
    kind: 'tool',
    name: call.name,
    argsRaw: call.arguments,
    result: undefined,
    metrics: { ...metrics },
    deadline: 0,
    timer: null,
    closed: false,
  }
}

export function makeResult(
  id: number,
  record: { name: string; ownerId: number },
  result: ToolResult,
  metrics: BlockMetrics,
): ResultBlock {
  return { id, kind: 'result', name: record.name, result, metrics: { ...metrics } }
}

export function makeAttempt(id: number, records: readonly ExpandedRecord[], metrics: BlockMetrics): AttemptBlock {
  const { reasoningText, text } = attemptTexts(records)
  return { id, kind: 'attempt', reasoningText, text, metrics: { ...metrics } }
}

export function makeAsync(id: number, message: UserMessageData, source: string, metrics: BlockMetrics): AsyncBlock {
  return { id, kind: 'async', source, text: joinContent(message.content, 'text'), metrics: { ...metrics } }
}

export function makeCompactStart(id: number, metrics: BlockMetrics): CompactBlock {
  return { id, kind: 'compact', phase: 'start', metrics: { ...metrics } }
}

export function makeCompactSummary(id: number, blocks: readonly ContentPart[], metrics: BlockMetrics): CompactBlock {
  return {
    id,
    kind: 'compact',
    phase: 'summary',
    summaryText: joinContent(blocks, 'text'),
    metrics: { ...metrics },
  }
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

/** finalize 注入面：render 纯函数 + 当前展示偏好快照。 */
export interface FinalizeDeps {
  render: (block: Block, prefs: RenderPrefs) => string | null | undefined
  prefsSnapshot: () => RenderPrefs
}

/** 唯一 FIFO 入口；render 为空 = 隐藏块。 */
export function finalize(block: Block, deps: FinalizeDeps): FifoItem | null {
  const text = deps.render(block, deps.prefsSnapshot())
  if (text === undefined || text === null) return null
  if (String(text).trim() === '') return null
  return { id: block.id, text, metrics: { ...block.metrics } }
}
