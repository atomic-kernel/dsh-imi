// Bubble predicates for L4 black-box tests.
//
// Every string here is a frozen user-visible contract copied from the
// requirements docs (status-flow, output-flow, input-turn-control). This
// module deliberately does NOT import `src/`: black-box tests assert against
// the spec'd texts, not against core internals.

/** A predicate over one bubble text. A string arg in lib APIs means "includes". */
export type TextPredicate = (text: string) => boolean

/** Footer status of a bubble: `running` or `idle`. */
export type FooterStatus = 'running' | 'idle'

const FOOTER_LINE = /^ctx .+ · (running|idle) · .+ tps · ttft .+$/mu

// Fixed bubble texts (requirements/status-flow.md §1.1 and friends).
export const D_IDLE = '[状态变更] idle'
export const AUTO_WAKE = '[状态变更] 模型自动唤醒'
/** 成功气泡（input-turn-control §3.3）：按来源二选一（/pending 排队 → [排队消息]，其余 → [插话]），同一类 running-only 状态气泡、消息终态。 */
export const STEER_OK = '[插话] 已进入当前回合'
export const FOLLOWUP_OK = '[排队消息] 已拉起新回合'
export const STEER_REJECT_PREFIX = '[插话] 未送入：'
export const DISCARD_TEXT = '[INFO] 消息已丢弃。'
export const WARN_TEXT = '[WARNING] 消息可能未送达。'
export const SEND_FAIL_TEXT = '[发送失败] 消息未送达。'
/** core 事件处理未捕获异常的提示（UB）；回合错误不再产生它。 */
export const CORE_ERROR_TEXT = '[ERROR] dsh-imi内部异常'
export const COMMAND_FAIL_TEXT = '[错误] 命令执行失败。'
// 回合结束提示（output-flow §3.3）与尝试块首行（output-flow §2.4）：完整块，带 footer。
export const TURN_ABORTED_TEXT = '[INFO: 回合已中断]'
export const TURN_MAX_TOKENS_TEXT = '[WARNING: maxTokens超限，回合已中断]'
export const TURN_UNKNOWN_PREFIX = '[WARNING: 未知错误，回合已中断]'
export const ATTEMPT_HEADER = '[WARNING: 非完整块] assistant/attempt'
export const APPROVAL_PREFIX = '[审批] '
export const QUESTION_PREFIX = '[问卷] '
export const WINDOW_REPLY_TEXT = '[窗口] 已固定在此处。'
// K bubbles (output-flow §2.6): realtime output, no footer; start/end carry
// the live ctx value, so tests match them by prefix.
export const COMPACT_PREFIX = '[压缩]'
export const COMPACT_START_PREFIX = '[压缩] 已开始压缩，当前ctx '
export const COMPACT_END_PREFIX = '[压缩] 压缩已结束，当前ctx '
export const COMPACT_ABORT_TEXT = '[压缩] 压缩已中止。'

/** Footer status of a bubble text: 'running' | 'idle' | null (no footer; also null for a non-string). */
export function footerStatus(text: unknown): FooterStatus | null {
  if (typeof text !== 'string') return null
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = /^ctx .+ · (running|idle) · .+ tps · ttft .+$/.exec(lines[i])
    // The alternation in the pattern guarantees one of the two statuses.
    if (match) return match[1] as FooterStatus
  }
  return null
}

/** The bubble carries a metrics footer (either status). */
export function isFooter(text: unknown): boolean {
  return footerStatus(text) !== null
}

/**
 * A compaction K bubble: first line starts with `[压缩]` (start / end / abort).
 * K is realtime output with no footer: it is not a status bubble, never an
 * idle marker, and never closes cells.
 */
export function isCompactionBubble(text: unknown): boolean {
  if (typeof text !== 'string') return false
  return text.split('\n', 1)[0].startsWith(COMPACT_PREFIX)
}

/** An idle marker: the D bubble, or a bubble with an idle footer. */
export function isIdleMarker(text: unknown): boolean {
  if (text === D_IDLE) return true
  return footerStatus(text) === 'idle'
}

/** A running status bubble: footer `running`, the auto-wake marker, or a success bubble. */
export function isRunningBubble(text: unknown): boolean {
  return footerStatus(text) === 'running' || text === AUTO_WAKE || isSuccessBubble(text)
}

/** The non-user auto-wake marker. */
export function isAutoWake(text: unknown): boolean {
  return text === AUTO_WAKE
}

/** 成功气泡（`[插话] 已进入当前回合` / `[排队消息] 已拉起新回合`）：running-only 状态气泡，关闭一条消息的格。 */
export function isSuccessBubble(text: unknown): boolean {
  return text === STEER_OK || text === FOLLOWUP_OK
}

// — Generic text predicates. A string arg in lib APIs means "includes". —

export function includes(needle: string): TextPredicate {
  return text => text.includes(needle)
}

export function startsWith(prefix: string): TextPredicate {
  return text => text.startsWith(prefix)
}

export function exact(expected: string): TextPredicate {
  return text => text === expected
}

export function matches(pattern: RegExp): TextPredicate {
  return text => pattern.test(text)
}

/** Text contains every given substring. */
export function hasAll(...needles: string[]): TextPredicate {
  return text => needles.every(needle => text.includes(needle))
}

export const FOOTER_RE = FOOTER_LINE
