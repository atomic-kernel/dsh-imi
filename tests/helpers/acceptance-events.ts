// Builders for DSH-shaped session/agent events used by acceptance tests.
// Shapes follow docs/research/dsh-agent-event-sequence.md and design §2.
// Tests may override `time` to make ttft/tps/thinking deterministic.

import type { AssistantChunk } from '../../src/output/stream.js'
import type { ContentPart, ToolCallData, Usage, UserMessageData } from '../../src/output/blocks.js'
import type { Agent } from '../../src/host.js'

/** 构造的会话事件信封（append 前 seq 由 fake session 续编；time 可缺省）。 */
export interface FakeEvent<D = unknown> {
  type: string
  time?: number
  data: D
}

/** 原始流记录（一个 chunk；expandAssistantStream 的入口形状之一）。 */
export interface RawRecord {
  type: 'chunk'
  time: number
  chunk: AssistantChunk
}

/** 宿主打包的 text/reasoning-chunks 记录（dt[i] 为成员 i 与 i+1 的间隔）。 */
export interface PackedStreamRecord {
  type: 'text-chunks' | 'reasoning-chunks'
  index: number
  time0: number
  texts: string[]
  dt: number[]
}

export function sessionEvent<D = unknown>(type: string, data: D, time?: number): FakeEvent<D> {
  return { type, time, data }
}

export function textBlock(text: string): ContentPart {
  return { type: 'text', text }
}

export function reasoningBlock(text: string): ContentPart {
  return { type: 'reasoning', text }
}

/** Raw compact stream record (one chunk). */
export function rawRecord(time: number, chunk: AssistantChunk): RawRecord {
  return { type: 'chunk', time, chunk }
}

/** Raw text-delta stream from [{ at, text }] parts. */
export function textStream(parts: StreamPart[], { index = 0 }: { index?: number } = {}): RawRecord[] {
  return parts.map(part => rawRecord(
    part.at,
    { type: 'text-delta', index, text: part.text },
  ))
}

/** Raw reasoning-delta stream from [{ at, text }] parts. */
export function reasoningStream(parts: StreamPart[], { index = 0 }: { index?: number } = {}): RawRecord[] {
  return parts.map(part => rawRecord(
    part.at,
    { type: 'reasoning-delta', index, text: part.text },
  ))
}

interface StreamPart {
  at: number
  text: string
}

/**
 * DSH's packed text run: [{ type:'text-chunks', index, time0, texts, dt }].
 * `dt[i]` is the delay between member i and i+1.
 */
export function packedTextStream(
  texts: string[],
  { index = 0, time0 = 1000, dt }: { index?: number; time0?: number; dt?: number[] } = {},
): PackedStreamRecord[] {
  const gaps = dt ?? new Array(Math.max(0, texts.length - 1)).fill(10)
  return [{ type: 'text-chunks', index, time0, texts, dt: gaps }]
}

export function packedReasoningStream(
  texts: string[],
  { index = 0, time0 = 1000, dt }: { index?: number; time0?: number; dt?: number[] } = {},
): PackedStreamRecord[] {
  const gaps = dt ?? new Array(Math.max(0, texts.length - 1)).fill(10)
  return [{ type: 'reasoning-chunks', index, time0, texts, dt: gaps }]
}

export function toolCallDeltaStream(
  args: ToolCallDeltaPart[],
  { index = 1, time = 1000, id = 'call-1', name }: { index?: number; time?: number; id?: string; name?: string } = {},
): RawRecord[] {
  const prefix: RawRecord[] = name === undefined ? [] : [{ type: 'chunk', time, chunk: { type: 'tool-call-delta', index, id, name } }]
  return [
    ...prefix,
    ...args.map((part, i): RawRecord => {
      const chunk: AssistantChunk = { type: 'tool-call-delta', index, id, argumentsDelta: part.text }
      if (part.name !== undefined) chunk.name = part.name
      return { type: 'chunk', time: part.at ?? time + i, chunk }
    }),
  ]
}

interface ToolCallDeltaPart {
  text: string
  at?: number
  name?: string
}

/** assistant/message 载荷（DSH 事件形状；machine 侧消费视图见 blocks.ts AssistantMessageData）。 */
interface AssistantMessageEventData {
  turn: number
  step: number
  message: { role: 'assistant'; content: ContentPart[] }
  stream: unknown
  usage?: Usage
  interrupted?: boolean
}

export function assistantMessage({
  turn = 1, step = 1, reasoning, text, content, stream, usage,
  interrupted = false, time,
}: {
  turn?: number
  step?: number
  reasoning?: string
  text?: string
  content?: ContentPart[]
  stream?: unknown
  usage?: Usage
  interrupted?: boolean
  time?: number
} = {}): FakeEvent<AssistantMessageEventData> {
  const blocks = content ?? [
    ...(reasoning === undefined ? [] : [reasoningBlock(reasoning)]),
    ...(text === undefined ? [] : [textBlock(text)]),
  ]
  const data: AssistantMessageEventData = {
    turn,
    step,
    message: { role: 'assistant', content: blocks },
    stream: stream ?? [],
  }
  if (usage !== undefined) data.usage = usage
  if (interrupted) data.interrupted = true
  return sessionEvent('assistant/message', data, time)
}

export function assistantAttempt({ turn = 1, step = 1, stream = [], time }: { turn?: number; step?: number; stream?: unknown; time?: number } = {}): FakeEvent {
  return sessionEvent('assistant/attempt', { turn, step, stream }, time)
}

export function turnStart(turn = 1, time?: number): FakeEvent {
  return sessionEvent('turn/start', { turn }, time)
}

/** turn/end 的 reason 形状（kind + aborted 时的用户原因）。 */
export interface TurnEndReason {
  kind: string
  reason?: { kind?: string }
}

export function turnEnd(turn = 1, reason: TurnEndReason = { kind: 'completed' }, time?: number): FakeEvent {
  return sessionEvent('turn/end', { turn, reason }, time)
}

export function stepStart(turn = 1, step = 1, time?: number): FakeEvent {
  return sessionEvent('step/start', { turn, step }, time)
}

export function stepEnd(turn = 1, step = 1, time?: number): FakeEvent {
  return sessionEvent('step/end', { turn, step }, time)
}

export function toolCall({
  turn = 1, step = 1, callId = 'call-1', name = 'bash', args = '{}', time,
}: { turn?: number; step?: number; callId?: string; name?: string; args?: string; time?: number } = {}): FakeEvent<ToolCallData> {
  return sessionEvent('tool/call', {
    turn, step, callId, name, arguments: args,
  }, time)
}

/** tool/result 载荷（DSH 事件形状；machine 侧消费视图见 blocks.ts ToolResultData）。 */
interface ToolResultEventData {
  turn: number
  step: number
  message: {
    role: 'tool'
    content: ContentPart[]
    source: { kind: 'tool'; callId: string }
    isError: boolean
  }
  error?: unknown
  meta?: unknown
}

export function toolResult({
  turn = 1, step = 1, callId = 'call-1', text = 'out', isError = false,
  error, meta, time,
}: { turn?: number; step?: number; callId?: string; text?: string; isError?: boolean; error?: unknown; meta?: unknown; time?: number } = {}): FakeEvent<ToolResultEventData> {
  const data: ToolResultEventData = {
    turn,
    step,
    message: {
      role: 'tool',
      content: text === undefined ? [] : [textBlock(text)],
      source: { kind: 'tool', callId },
      isError,
    },
  }
  if (error !== undefined) data.error = error
  if (meta !== undefined) data.meta = meta
  return sessionEvent('tool/result', data, time)
}

export function userMessage({
  id = 'msg-1', source = 'user', text = 'hello', content, time,
}: { id?: string; source?: string; text?: string; content?: ContentPart[]; time?: number } = {}): FakeEvent<UserMessageData & { id: string; role: 'user' }> {
  return sessionEvent('user/message', {
    id,
    role: 'user',
    content: content ?? [textBlock(text)],
    source: { kind: source },
  }, time)
}

export function requestContext(contextWindow: number, time?: number): FakeEvent {
  return sessionEvent('request/context', {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    contextWindow,
  }, time)
}

export function compactionStart({ compactionId = 'comp-1', turn = 1, time }: { compactionId?: string; turn?: number | null; time?: number } = {}): FakeEvent {
  return sessionEvent('compaction/start', { compactionId, turn }, time)
}

export function compactionSummary({ compactionId = 'comp-1', text = 'summary', summary, time }: { compactionId?: string; text?: string; summary?: ContentPart[]; time?: number } = {}): FakeEvent {
  return sessionEvent('compaction/summary', {
    compactionId,
    summary: summary ?? [textBlock(text)],
    shadowedRange: { start: 0, end: 0 },
  }, time)
}

export function compactionEnd({ compactionId = 'comp-1', turn = 1, error, time }: { compactionId?: string; turn?: number | null; error?: unknown; time?: number } = {}): FakeEvent {
  const data: { compactionId: string; turn: number | null; error?: unknown } = { compactionId, turn }
  if (error !== undefined) data.error = error
  return sessionEvent('compaction/end', data, time)
}

export function agentErrorPayload(agent: Agent, { turn = 1, step = 1, error = new Error('boom') }: { turn?: number; step?: number; error?: Error } = {}): { agent: Agent; turn: number; step: number; error: Error } {
  return { agent, turn, step, error }
}
