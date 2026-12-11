# manual backend

Test-only dsh-imi backend. The test process itself is the backend: it has no
platform connection, accounts, or message protocol.

```js
import { bindSink, getInput } from '../../backends/manual/src/index.mjs'

const bubbles = []
bindSink(text => {
  bubbles.push(text)
  return true
})

// The core injects the input callback via imi_backend_start(config, { logger,
// input }); the harness reads it back with getInput() and submits user
// bubbles the way a platform backend would.
await getInput()('hello')
```

- `bindSink(handler)` receives every `imi_backend_send(text)` logical message
  and the window-fixed receipt. The handler may return `true`/`false` or a
  Promise of one; only an explicit `false` counts as failure (`undefined` is
  success), and `false` on a core send makes the core emit its fixed
  send-failure bubble.
- `getInput()` returns the `input` callback the core injected through
  `imi_backend_start(config, { logger, input })`, or null before start/after
  stop. It is still callable; the harness submits user bubbles through it
  instead of importing the core port module.
- `imi_backend_start` fail-fasts on a missing `logger` or `input`, per the
  contract; `imi_backend_start/stop` are otherwise plain lifecycle toggles and
  are loaded from a profile with `backend: manual`.

## Window pinning (`/set-window-here`)

manual implements the backend-owned window command (backend contract §15).
Because the harness is the platform, the command is intercepted inside the
`getInput()` callback wrapper, before the core is called.

- **One implicit window.** manual has no chats, topics, senders, mentions,
  quotes or attachments, so `windowKey` is the single constant `manual`. The
  first submitted bubble silently pins it (bootstrap); after that the command
  is the only explicit pin write. Since no other window can exist, the
  contract's "other window: silently ignore" filter is unreachable here, as
  are `allowedUsers`, `@bot`/DM addressing, quote assembly and attachment
  filtering. The harness is trusted to submit valid bubbles; empty strings are
  forwarded and count as a submitted (valid) input.
- `/set-window-here` in the submitted text, after trimming, is consumed with
  no core input call and the receipt `[窗口] 已固定在此处。` is written to the
  sink. A same-window re-pin is a no-op for the pin but still replies. Text
  with arguments, extra lines or different case is not a command; a hand-typed
  `> ` line is part of the message and prevents matching.
- The receipt and `imi_backend_send` share one outbound serial chain: the
  receipt is delivered after an in-flight send and before later sends. Both are
  finite-time (deadline + stop signal); a failed/timed-out receipt only logs
  and never rolls back the pin.
- The pin is not persisted: `stop` returns it to the unpinned state and
  `start` begins fresh. `stop` also makes queued/active sends settle `false`,
  skips pending receipts, and waits for the chain to drain.
- Optional test-only timing knobs: `sendTimeoutMs` (default 30000) and
  `replyTimeoutMs` (default: `sendTimeoutMs`). Invalid values fall back to the
  defaults; the L4 profile sets neither.

This backend exists for the L4 core harness (`tests/l4`). It is not a chat
platform simulator and is not used by production profiles.
