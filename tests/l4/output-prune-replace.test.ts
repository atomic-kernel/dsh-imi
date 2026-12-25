// L4 black-box: tool-result replacements appended by the host's pressure pruner.
//
// When automatic pressure compaction qualifies, DSH's tool-result pruner
// appends a `compaction/prune` event and then a `tool/result` copy with
// `surfaceOp: { op: 'replace' }` + `sourceEventSeqs` for every oversized tool
// result. The copy keeps the original turn/step/callId: it is a model-side
// replacement of a result the user has already seen, not a new tool result.
//
// The test drives one real pruner pass and observes logical bubbles only.

import test from 'node:test'
import assert from 'node:assert/strict'

import { includes, includesText, isIdleMarker, startHarness, text, toolCall } from './lib/index.js'

/** output-flow §2.3: the realtime tag for a tool/result with no live call. */
const UNEXPECTED_RESULT_TAG = '[WARNING：非预期工具结果]'
/** The pruner's fixed marker for the removed middle span. */
const PRUNE_MARKER = 'tool result middle pruned'

const BIG_RESULTS = 3

/** One bash command printing `tag:` plus 9000 chars (above the pruner's 8192-char threshold). */
const bigOutput = (tag: string) => `printf '${tag}:%s' "$(head -c 9000 /dev/zero | tr '\\0' a)"`

test(
  'tool-result replacements appended by the pressure pruner are not rendered as unexpected tool results',
  { timeout: 90_000 },
  async () => {
    const h = await startHarness({ toolSettleDelayMs: 0, outputIntervalSec: 0 })
    try {
      // The fake usage rides on the tool-call response: the next step's pre-step
      // reads it as the pressure anchor (>= 80% of the 128k window) and runs the
      // pruner over the three oversized results before the follow-up request.
      h.model.chat(
        {
          parts: Array.from({ length: BIG_RESULTS }, (_, index) =>
            toolCall('bash', { command: bigOutput(`big${index + 1}`), description: `Big output ${index + 1}` }, { id: `c${index + 1}` })),
          usage: { inputTokens: 110_000, outputTokens: 10 },
        },
        { parts: [text('done')] },
      )

      await h.say('go')
      await h.bubbles.waitFor(includes('done'))
      await h.bubbles.waitFor(isIdleMarker)

      // Precondition: the pruner really ran (the follow-up request sees the pruned copies).
      assert.equal(includesText(h.model.chatAt(1), PRUNE_MARKER), true, 'the pruner did not rewrite any tool result')

      // Every result reached the user once, as its ordinary `[工具结果]` bubble.
      assert.equal(h.bubbles.countOf(includes('[工具结果]')), BIG_RESULTS)
      // The replacement copies are not new tool results: none of them is user-visible
      // (before the fix each one was rendered as `[WARNING：非预期工具结果]`).
      assert.deepEqual(h.bubbles.texts.filter(includes(UNEXPECTED_RESULT_TAG)), [])
    } finally {
      await h.close()
    }
  },
)
