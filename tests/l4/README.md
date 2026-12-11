# L4 core harness

L4 tests run the real DSH core and the real dsh-imi runtime in one Node process.
The test process is both sides of the boundary:

```text
test code
  ├─ h.input(text)        → imi_core_input(text)
  ├─ h.onBubble(handler)  ← imi_backend_send(text)
  └─ h.model.onRequest()  ← LlmAdapter.stream(options)
          request.respond({ parts })
```

There is no chat server, no account, no bot, no HTTP, and no OpenAI gateway.
`fake-tui` and `tools/fake-gateway` are not involved.

## Files

```text
tests/l4/
  harness.mjs          startHarness({ permissionPreset?, toolSettleDelayMs?, outputIntervalSec? })
  boot.mjs             in-process runProfile boot/shutdown
  profile.mjs          isolated DSH_HOME/HOME/profile + patch
  smoke.test.mjs       lead-owned end-to-end bootstrap smoke
  model/
    controller.mjs     shared request controller (singleton modelController)
    parts.mjs          semantic response DSL → StreamChunk
    plugin.mjs         DSH plugin registering the manual-model LlmAdapter
    *.test.mjs         offline controller/DSL tests
  output-flow.test.mjs
  status-flow.test.mjs
```

## Harness API

```js
const h = await startHarness({
  permissionPreset: 'danger-full-access',
  toolSettleDelayMs: 0,
  outputIntervalSec: 0,
})

h.input(text)              // Promise<void>, one user bubble per call
h.onBubble(handler)        // handler(text: string), async push; returns unsubscribe
h.setSendHandler(handler)  // control imi_backend_send(text) return; handler -> boolean/Promise<boolean>
h.model.onRequest(handler) // handler(request), async push; returns unsubscribe
h.model.requests           // read-only snapshot for debugging/assertions
await h.close()
```

Rules:

- `onBubble` and `onRequest` are push callbacks, not blocking reads.
- Register callbacks before `input()`.
- One harness per test file; Node's test runner isolates files in separate
  processes, and `runProfile` installs process-level shutdown handlers.
- `h.close()` is idempotent.

## Model request

```js
request = {
  id,
  options,      // full GenerateOptions
  messages,
  tools,
  purpose,      // undefined for ordinary chat; 'compaction' / 'session-title' for auxiliary calls
  model,
  sessionId,
  signal,
  respond({ parts, finish?, usage? }),  // at most once; returns a completion Promise
  abort(),
}
```

`respond` compiles `parts` through `parts.mjs`; it throws on a second call or
after `abort()`. Register a handler before sending input; otherwise the request
stays pending and is visible through `h.model.requests`.

Auxiliary calls (`session-title`, `compaction`) should be answered too, usually
with `{ parts: [] }`, unless the scenario is specifically about them. The L4
profile disables session-title generation by default.

## Response DSL

`parts` is an ordered list. Block indexes are assigned in part order.

| part | fields | behavior |
|---|---|---|
| `reasoning` | `text`, `chunkSize?`, `chunkDelayMs?`, `delayMs?` | reasoning block |
| `text` | `text`, `chunkSize?`, `chunkDelayMs?`, `delayMs?` | text block |
| `toolCall` | `name`, `input?` or `arguments?`, `id?`, `chunkSize?`, `chunkDelayMs?`, `delayMs?` | tool-call block |

- `input` is JSON-encoded; `arguments` must be a raw JSON string.
- `chunkSize` counts Unicode code points.
- `delayMs` runs before the part; `chunkDelayMs` runs between chunks.
- `usage` is emitted before the terminal finish.
- `finish` aliases: `stop` / `end-turn` / `end_turn`, `tool-calls` / `tool_calls`,
  `max-tokens` / `max_tokens`, `aborted`, `error`.
- Default finish is `tool-calls` when a tool call is present, otherwise `stop`.
- `error`/`aborted` can carry `{ error: { message, code } }` for the failure payload.
- Unknown part types or finish names throw.

The DSL is intentionally not a provider protocol: it never produces HTTP or SSE.
For wire-level provider tests, use a gateway layer instead of this harness.

## Run

```sh
# offline model tests: no dsh boot
node --test tests/l4/model/*.test.mjs

# L4 black-box tests: starts real dsh in-process
node --test tests/l4/status-flow.test.mjs tests/l4/output-flow.test.mjs
```

```sh
# full L4 suite (offline model tests + real in-process DSH)
npm run test:l4
```

Do not add the L4 tests to the default `npm test` glob: each scenario file
boots a real DSH profile.

## P1 scenario notes

- **tool call / result**: the first chat response must return a `toolCall` part.
  The bash tool requires both `command` and `description`; missing `description`
  yields `ToolArgsError: INVALID_ARGS`. The second model request carries a
  `role: 'tool'` message with the same `toolCallId`.
- **approval**: with `permissionPreset: 'workspace-write'`, a bash call outside
  the workspace must set `sandbox_permissions` to the wider mode and provide a
  `justification`; the approval prompt then appears and `h.input('允许')`
  continues the run. A plain outside-workspace command is simply denied by the
  sandbox and never produces an approval request.
- **`/esc`**: hold the model request (do not call `request.respond`), submit
  `/esc`, then wait for the interrupt bubble and idle evidence. The held
  request's `signal.aborted` becomes true; always close the harness in
  `finally` so a failed assertion cannot leave a pending request behind.

### What "concurrent" means here

A backend may call `imi_core_input()` again without waiting for the previous
call. dsh-imi serializes input handling in arrival order (its input FIFO), and a
single main agent keeps at most one active model request. The second input is
queued as steer/followup for the next step; it does **not** create a parallel
chat request. `concurrency.test.mjs` pins this production behavior.

This is not an L4 limitation: a real backend cannot make one agent issue two
parallel chat requests either. Out-of-order pending requests are covered at the
controller level (`model/controller.test.mjs`); true parallel model work would
need subagents or multiple agents, which is outside this single-window harness.

## Coverage boundary

Covered by this layer:

- real DSH turn/step/status/inbox events and timestamps;
- real dsh-imi output machine, FIFO, zero-interval causes, rendering, footer;
- text/reasoning/tool calls/errors/aborts from the model side;
- multiple pending model requests and late/out-of-order responses;
- send-chain backpressure by holding `imi_backend_send`.

Not covered:

- provider HTTP/SSE, retries, auth, timeouts;
- DeepSeek/OpenAI adapter wire behavior;
- chat platform filtering/@/quotes/rate limits;
- multi-process or OS-level parallel timing.

Keep existing unit, L1/L2, backend, and L3 tests for those concerns. No new
OpenAI gateway is needed for this layer.

## Test conventions

- Black-box tests import only `./harness.mjs` and Node test/assert modules.
- Do not import repository `src/` or DSH internals from scenario tests.
- `model/` modules may import `@deepseek-ai/dsh-llm` only inside `plugin.mjs`,
  resolved through `DSH_INSTALL_DIR` because this file is loaded from the repo.
- Use async callbacks and promises. Do not add blocking receive APIs.
- Real timers are in play; use generous timeouts and avoid exact millisecond
  assertions.
