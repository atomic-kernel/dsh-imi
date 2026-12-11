/**
 * Local readers for durable assistant streams.
 *
 * DSH stores compact `AssistantStreamRecord[]` on `assistant/message` and
 * `assistant/attempt`.  This module expands those records without importing
 * any host package: packed runs keep their original delta boundaries and
 * timestamps, and raw chunks keep their own time.
 */

/** 展开后的流 chunk（宿主面只读视图；成员可选，消费点各自防御）。 */
export interface AssistantChunk {
  type?: string
  text?: string
  index?: number
  id?: string
  name?: string
  argumentsDelta?: string
}

/**
 * 宿主的紧凑流记录视图。一次 `as` 边界（expandAssistantStream 入口）：
 * 代码信任宿主形状（运行时只做数组级校验），类型据此声明必选成员。
 */
export interface RawStreamRecord {
  type: string
  time: number
  time0: number
  dt?: number[]
  index: number
  id: string
  name?: string
  chunk: AssistantChunk
  args?: string[]
  texts?: string[]
}

/** 展开后的记录：时间 + chunk。 */
export interface ExpandedRecord {
  time: number
  chunk: AssistantChunk
}

/**
 * Expand compact records into `{ time, chunk }` entries, preserving order.
 *
 * @param stream compact assistant stream records（宿主任意形状，入口一次收窄）
 * @returns expanded records
 */
export function expandAssistantStream(stream: unknown): ExpandedRecord[] {
  const out: ExpandedRecord[] = [];
  if (!Array.isArray(stream)) return out;

  // 宿主边界收窄：与 .mjs 版同信任级别（成员缺省时行为由消费端防御决定）。
  const records = stream as readonly RawStreamRecord[];

  for (const record of records) {
    if (!record || typeof record !== 'object') continue;

    if (record.type === 'chunk') {
      out.push({ time: record.time, chunk: record.chunk });
      continue;
    }

    const members = record.type === 'tool-call-chunks' ? record.args : record.texts;
    if (!Array.isArray(members)) continue;

    let time = record.time0;
    for (let index = 0; index < members.length; index += 1) {
      if (index > 0) {
        const gap = Array.isArray(record.dt) ? record.dt[index - 1] : undefined;
        time += gap !== undefined && Number.isFinite(gap) ? gap : 0;
      }

      let chunk;
      if (record.type === 'text-chunks') {
        chunk = { type: 'text-delta', index: record.index, text: members[index] };
      } else if (record.type === 'reasoning-chunks') {
        chunk = { type: 'reasoning-delta', index: record.index, text: members[index] };
      } else if (record.type === 'tool-call-chunks') {
        chunk = {
          type: 'tool-call-delta',
          index: record.index,
          id: record.id,
          ...(record.name === undefined ? {} : { name: record.name }),
          argumentsDelta: members[index],
        };
      } else {
        continue;
      }
      out.push({ time, chunk });
    }
  }
  return out;
}

/**
 * DSH's first-token predicate: non-empty text/reasoning delta, non-empty
 * tool-call arguments, or a name-bearing tool-call delta.
 *
 * @param chunk stream chunk
 */
export function isTokenDelta(chunk: unknown): boolean {
  if (!chunk || typeof chunk !== 'object') return false;
  const view = chunk as AssistantChunk;
  switch (view.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return view.text !== '';
    case 'tool-call-delta':
      return view.argumentsDelta !== '' || view.name !== undefined;
    default:
      return false;
  }
}

/**
 * Earliest record time. Used for step-level ttft (first-wins across retries).
 *
 * @param records expanded records
 */
export function firstRecordTime(records: readonly ExpandedRecord[]): number | undefined {
  if (!Array.isArray(records) || records.length === 0) return undefined;
  let min;
  for (const record of records) {
    if (!record || !Number.isFinite(record.time)) continue;
    if (min === undefined || record.time < min) min = record.time;
  }
  return min;
}

/**
 * First token time in record order. Used as the tps decode start.
 *
 * @param records expanded records
 */
export function firstTokenTime(records: readonly ExpandedRecord[]): number | undefined {
  if (!Array.isArray(records)) return undefined;
  for (const record of records) {
    if (record && isTokenDelta(record.chunk)) return record.time;
  }
  return undefined;
}
