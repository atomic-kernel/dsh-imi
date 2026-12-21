// Public API for L4 black-box tests.
//
// Test files import ONLY from here (plus node:test / node:assert):
//
//   import { startHarness, say, text, toolCall, hold, includes, isIdleMarker } from './lib/index.js'
//
// The lib layer sits on top of the frozen harness API and never imports the
// repository `src/` tree or DSH internals.

export { startHarness, type Harness, type HarnessOptions } from '../harness.js'

export { waitFor, type WaitOptions } from './wait.js'

export type { TextPredicate, FooterStatus } from './predicates.js'

export {
  AUTO_WAKE,
  APPROVAL_PREFIX,
  COMMAND_FAIL_TEXT,
  COMPACT_ABORT_TEXT,
  COMPACT_END_PREFIX,
  COMPACT_START_PREFIX,
  D_IDLE,
  DISCARD_TEXT,
  FOLLOWUP_OK,
  ATTEMPT_HEADER,
  CORE_ERROR_TEXT,
  TURN_ABORTED_TEXT,
  TURN_MAX_TOKENS_TEXT,
  TURN_UNKNOWN_PREFIX,
  QUESTION_PREFIX,
  SEND_FAIL_TEXT,
  STEER_OK,
  STEER_REJECT_PREFIX,
  WARN_TEXT,
  WINDOW_REPLY_TEXT,
  FOOTER_RE,
  exact,
  footerStatus,
  hasAll,
  includes,
  isAutoWake,
  isCompactionBubble,
  isFooter,
  isIdleMarker,
  isRunningBubble,
  isSuccessBubble,
  matches,
  startsWith,
} from './predicates.js'

export { createBubbleLog, type BubbleLog, type BubbleSpec } from './bubbles.js'

export { HOLD, hold, reasoning, text, toolCall } from './parts.js'
export type { Held, PacingOptions, ScriptEntry, ToolCallOptions } from './parts.js'

export {
  hasToolResult,
  includesText,
  lastUserText,
  toolResultTexts,
  userTexts,
} from './request-view.js'

export { createUserStatusOracle, type UserStatusOracle, type UserStatus } from './oracle.js'

// Request shapes for tests that inspect `h.model.chatAt(n)` directly.
export type { ModelRequest, ModelRequestOptions, RequestMessage, RequestTextBlock } from '../model/controller.js'
