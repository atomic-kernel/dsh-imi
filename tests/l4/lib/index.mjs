// Public API for L4 black-box tests.
//
// Test files import ONLY from here (plus node:test / node:assert):
//
//   import { startHarness, say, text, toolCall, hold, includes, isIdleMarker } from './lib/index.mjs'
//
// The lib layer sits on top of the frozen harness API and never imports the
// repository `src/` tree or DSH internals.

export { startHarness } from '../harness.mjs'

export { waitFor } from './wait.mjs'

export {
  AUTO_WAKE,
  APPROVAL_PREFIX,
  COMMAND_FAIL_TEXT,
  COMPACT_ABORT_TEXT,
  COMPACT_END_PREFIX,
  COMPACT_START_PREFIX,
  D_IDLE,
  DISCARD_TEXT,
  ATTEMPT_HEADER,
  CORE_ERROR_TEXT,
  TURN_ABORTED_TEXT,
  TURN_MAX_TOKENS_TEXT,
  TURN_UNKNOWN_PREFIX,
  QUESTION_PREFIX,
  SEND_FAIL_TEXT,
  SKILL_FAIL_PREFIX,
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
  isSteerOk,
  matches,
  startsWith,
} from './predicates.mjs'

export { createBubbleLog } from './bubbles.mjs'

export { HOLD, hold, reasoning, text, toolCall } from './parts.mjs'

export {
  hasToolResult,
  includesText,
  lastUserText,
  toolResultTexts,
  userTexts,
} from './request-view.mjs'

export { createUserStatusOracle } from './oracle.mjs'
