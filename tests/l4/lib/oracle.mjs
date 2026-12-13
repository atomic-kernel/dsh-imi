// User-side status oracle for L4 black-box tests.
//
// Executable version of requirements/status-flow.md §1.2 (the counting
// contract a user applies from the IM side):
//
//   +1  `h.say(...)` normal user message      (commands/answers use h.input)
//   +1  [状态变更] 模型自动唤醒
//   ·   K 压缩块（`[压缩]` 开头：开始/结束/中止）是实时输出、无 footer，不参与计数
//   -1  idle marker (D, or a non-compaction idle-footer aggregation bubble)
//   -1  a message terminal: [插话] 已进入当前回合 / [插话] 未送入：…
//       / [错误] 命令执行失败。 / [错误] skill 执行失败：…
//       (command/skill failures close without clamping: pure command errors
//        never opened a cell and do not affect counting)
//   -1  [INFO] 消息已丢弃。       core sends one prompt per discarded message;
//                            each prompt closes one cell ("as if never sent")
//   ·   [WARNING] 消息可能未送达。 no deduction; the count is no longer trusted
//                            (`unreliable` turns true and the verdict falls
//                            back to the last status bubble)
//   ·   turn-end notices (output-flow §3.3) are complete blocks with a footer; the
//       core-error notice [ERROR] dsh-imi内部异常 is a UB notice. Neither is a message terminal.
//
//   count > 0 ⇒ running; count = 0 ⇒ scan back to the last status bubble.
//
// Scope (mirrors the spec's own caveats): accurate on the steady-state
// single-agent paths. Anything the spec says is "不保证" (post-switch bubbles,
// send failures, anything after a [WARNING]) is likewise
// not promised here.

import {
  AUTO_WAKE,
  COMMAND_FAIL_TEXT,
  DISCARD_TEXT,
  SKILL_FAIL_PREFIX,
  STEER_OK,
  STEER_REJECT_PREFIX,
  WARN_TEXT,
  footerStatus,
  isCompactionBubble,
  isIdleMarker,
  isSteerOk,
} from './predicates.mjs'

export function createUserStatusOracle({ texts }) {
  if (typeof texts !== 'function') throw new TypeError('oracle: texts accessor is required')
  let count = 0
  let clamped = 0
  let unreliable = false

  return {
    /** A normal user message was sent (harness `say()` hook; opens one cell). */
    openUserCell() {
      count += 1
    },

    /** One observed bubble (harness hook; classify and adjust the ledger). */
    observe(text) {
      if (isCompactionBubble(text)) {
        // K blocks never open or close cells (status-flow §1.2); their footer
        // may legitimately read idle, so they are skipped before marker checks.
        return
      }
      if (text === AUTO_WAKE) {
        count += 1
        return
      }
      if (isIdleMarker(text) || isSteerOk(text) || text.startsWith(STEER_REJECT_PREFIX)) {
        if (count === 0) clamped += 1
        else count -= 1
        return
      }
      if (text === DISCARD_TEXT) {
        // One prompt per discarded message: each closes exactly one cell.
        if (count === 0) clamped += 1
        else count -= 1
        return
      }
      if (text === WARN_TEXT) {
        unreliable = true
        return
      }
      if (text === COMMAND_FAIL_TEXT || text.startsWith(SKILL_FAIL_PREFIX)) {
        // A message terminal for a skill invocation — but a pure command error
        // never opened a cell, so this close never clamps (status-flow §1.2:
        // command errors do not affect counting).
        if (count > 0) count -= 1
        return
      }
      // Everything else (interrupted/cancelled confirmations, turn errors,
      // prompts, receipts, …) is a no-op.
    },

    get count() {
      return count
    },

    /** Times a close arrived with no open cell (spec: cross-window anomaly). */
    get clamped() {
      return clamped
    },

    /** True once a [WARNING] made the count untrustworthy (status-flow §1.2). */
    get unreliable() {
      return unreliable
    },

    /** 'running' | 'idle' | 'unknown' per §1.2/§1.3. */
    get status() {
      if (count > 0 && !unreliable) return 'running'
      for (const text of [...texts()].reverse()) {
        if (isIdleMarker(text)) return 'idle'
        if (text === AUTO_WAKE || isSteerOk(text)) return 'running'
        const footer = footerStatus(text)
        if (footer !== null) return footer
      }
      return 'unknown'
    },

    snapshot() {
      return { count, clamped, unreliable, status: this.status }
    },
  }
}
