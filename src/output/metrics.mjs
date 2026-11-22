/**
 * Pure metric calculations for block footers.
 *
 * The output machine owns `MetricsState` (`ctxWindow`, `lastUsage`, `latest`,
 * `stepStartAt`, `firstStreamRecordAt`) and the currentCtx read chain.  This
 * module only computes values from already-read inputs; it never mutates state
 * and never touches the host context.
 */

import { firstTokenTime, isTokenDelta } from './stream.mjs';

/**
 * Step-level time to first token.
 *
 * @param {number | undefined} stepStartAt start of the current step (ms)
 * @param {number | undefined} firstStreamRecordAt earliest stream record (ms)
 * @returns {number | undefined} ttft in ms, or undefined when uncomputable
 */
export function computeTtft(stepStartAt, firstStreamRecordAt) {
  if (!Number.isFinite(stepStartAt) || !Number.isFinite(firstStreamRecordAt)) return undefined;
  if (firstStreamRecordAt < stepStartAt) return undefined;
  return firstStreamRecordAt - stepStartAt;
}

/**
 * Step-level output tokens per second.
 *
 * @param {readonly { time: number, chunk: object }[]} records expanded records
 * @param {number | undefined} settledAt assistant/message settlement time (ms)
 * @param {number | undefined} outputTokens usage.outputTokens
 * @returns {number | undefined} tps, or undefined when uncomputable
 */
export function computeTps(records, settledAt, outputTokens) {
  if (!Number.isFinite(settledAt)) return undefined;
  if (!Number.isFinite(outputTokens) || outputTokens < 0) return undefined;

  const start = firstTokenTime(records);
  if (!Number.isFinite(start)) return undefined;

  const decodeMs = settledAt - start;
  if (!(decodeMs > 0)) return undefined;
  return outputTokens / (decodeMs / 1000);
}

/**
 * Thinking duration using dsh-tui's active-interval semantics.
 *
 * A reasoning interval starts at the first non-empty reasoning delta and ends
 * at the next non-reasoning token (text or tool-call).  Empty reasoning deltas,
 * block/usage/finish records do not close it.  The final interval ends at the
 * message settlement time; when that is unavailable, the last record time is
 * used as a defensive fallback.
 *
 * @param {readonly { time: number, chunk: object }[]} records expanded records
 * @param {number | undefined} settledAt assistant/message settlement time (ms)
 * @returns {number | undefined} total active ms, or undefined when <= 0
 */
export function computeThinkingMs(records, settledAt) {
  let total = 0;
  let activeStart;
  let lastTime;
  const list = Array.isArray(records) ? records : [];

  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    if (Number.isFinite(record.time)) lastTime = record.time;

    const chunk = record.chunk;
    if (!chunk || typeof chunk !== 'object') continue;

    // The reasoning branch must win: a later non-empty reasoning delta keeps
    // the current interval open instead of closing it.
    if (chunk.type === 'reasoning-delta' && chunk.text !== '') {
      if (activeStart === undefined) activeStart = record.time;
      continue;
    }
    if (!isTokenDelta(chunk)) continue;
    if (activeStart === undefined) continue;

    if (Number.isFinite(record.time)) {
      total += Math.max(0, record.time - activeStart);
      activeStart = undefined;
    }
  }

  if (activeStart !== undefined) {
    const end = Number.isFinite(settledAt) ? settledAt : lastTime;
    if (Number.isFinite(end)) total += Math.max(0, end - activeStart);
  }
  return total > 0 ? total : undefined;
}
