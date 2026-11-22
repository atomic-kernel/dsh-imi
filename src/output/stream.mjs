/**
 * Local readers for durable assistant streams.
 *
 * DSH stores compact `AssistantStreamRecord[]` on `assistant/message` and
 * `assistant/attempt`.  This module expands those records without importing
 * any host package: packed runs keep their original delta boundaries and
 * timestamps, and raw chunks keep their own time.
 */

/**
 * Expand compact records into `{ time, chunk }` entries, preserving order.
 *
 * @param {readonly object[]} stream compact assistant stream records
 * @returns {{ time: number, chunk: object }[]}
 */
export function expandAssistantStream(stream) {
  const out = [];
  if (!Array.isArray(stream)) return out;

  for (const record of stream) {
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
        time += Number.isFinite(gap) ? gap : 0;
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
 * @param {object} chunk stream chunk
 * @returns {boolean}
 */
export function isTokenDelta(chunk) {
  if (!chunk || typeof chunk !== 'object') return false;
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text !== '';
    case 'tool-call-delta':
      return chunk.argumentsDelta !== '' || chunk.name !== undefined;
    default:
      return false;
  }
}

/**
 * Earliest record time. Used for step-level ttft (first-wins across retries).
 *
 * @param {readonly { time: number }[]} records expanded records
 * @returns {number | undefined}
 */
export function firstRecordTime(records) {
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
 * @param {readonly { time: number, chunk: object }[]} records expanded records
 * @returns {number | undefined}
 */
export function firstTokenTime(records) {
  if (!Array.isArray(records)) return undefined;
  for (const record of records) {
    if (record && isTokenDelta(record.chunk)) return record.time;
  }
  return undefined;
}
