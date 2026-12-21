import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SCENARIO_DIR, createFakeGateway, loadScenarios, type FakeGateway } from '../src/index.js'
import { TITLE_SYSTEM_PREFIX, type MessagesBody } from '../src/scenario.js'

const messageBody = (overrides: Partial<MessagesBody> = {}): MessagesBody => ({
  model: 'fake-model',
  stream: true,
  system: 'system prompt',
  tools: [{ name: 'bash', description: 'run', input_schema: {} }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  max_tokens: 1000,
  ...overrides,
})

/** The `data` JSON of one SSE frame, typed by the fields the tests read. */
interface SseData {
  message?: { usage?: Record<string, number> }
  delta?: { type?: string; text?: string; stop_reason?: string }
  error?: { type?: string; message?: string }
}

/** One parsed SSE frame. */
interface SseFrame {
  event: string | undefined
  data: SseData
}

function parseSse(text: string): SseFrame[] {
  return text
    .split('\n\n')
    .filter(block => block.trim().length > 0)
    .map(block => {
      const lines = block.split('\n')
      const event = lines.find(line => line.startsWith('event: '))?.slice(7)
      const data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n')
      return { event, data: JSON.parse(data) as SseData }
    })
}

function streamText(frames: SseFrame[]): string {
  return frames
    .filter(frame => frame.event === 'content_block_delta' && frame.data.delta?.type === 'text_delta')
    .map(frame => frame.data.delta?.text)
    .join('')
}

async function postMessages(gateway: FakeGateway, body: string | MessagesBody = messageBody(), headers: Record<string, string> = {}, options: { signal?: AbortSignal } = {}): Promise<Response> {
  return fetch(`${gateway.url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'sk-fake-gateway', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...options,
  })
}

async function control(gateway: FakeGateway, path: string, body?: unknown, method = 'POST'): Promise<Response> {
  return fetch(`${gateway.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

test('text scenario streams a complete Messages response and logs the request', async t => {
  const gateway = await createFakeGateway({ scenario: 'text' })
  t.after(() => gateway.close())

  const response = await postMessages(gateway)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/)
  const frames = parseSse(await response.text())
  assert.equal(frames[0].event, 'message_start')
  assert.equal(frames[0].data.message?.usage?.input_tokens, 100)
  assert.equal(frames.at(-1)?.event, 'message_stop')
  assert.ok(streamText(frames).length > 0)
  assert.equal(frames.at(-2)?.data.delta?.stop_reason, 'end_turn')

  await gateway.waitFor(requests => requests[0]?.outcome === 'completed')
  const request = gateway.requests[0]
  assert.equal(request.purpose, 'chat')
  assert.equal(request.purposeIndex, 0)
  assert.equal(request.model, 'fake-model')
  assert.equal(request.matchedRule, 0)
  assert.equal(request.defaultReply, null)
  assert.equal(request.outcome, 'completed')
  assert.equal(request.apiKeyPresent, true)
  assert.equal(request.headers['x-api-key'], undefined)
  assert.equal(request.body.messages?.[0].content?.[0].text, 'hi')
})

test('session-title requests use the built-in reply and do not consume chat rules', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'chat-only',
      rules: [{ times: 1, respond: { kind: 'stream', parts: [{ type: 'text', text: 'chat reply' }] } }],
    },
    defaultTitleReply: '内置标题',
  })
  t.after(() => gateway.close())

  const titleResponse = await postMessages(
    gateway,
    messageBody({ system: `${TITLE_SYSTEM_PREFIX} from messages.`, tools: undefined }),
  )
  assert.equal(titleResponse.status, 200)
  assert.equal(streamText(parseSse(await titleResponse.text())), '内置标题')

  const titleRequest = gateway.requests[0]
  assert.equal(titleRequest.purpose, 'session-title')
  assert.equal(titleRequest.defaultReply, 'title')
  assert.equal(titleRequest.matchedRule, null)
  assert.equal(titleRequest.outcome, 'completed')

  const chatResponse = await postMessages(gateway)
  assert.equal(streamText(parseSse(await chatResponse.text())), 'chat reply')
  assert.equal(gateway.requests[1].matchedRule, 0)
})

test('an explicit session-title rule overrides the built-in reply and honors times', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'title-rule',
      rules: [
        {
          match: { purpose: 'session-title' },
          times: 1,
          respond: { kind: 'stream', parts: [{ type: 'text', text: '规则标题' }] },
        },
      ],
    },
  })
  t.after(() => gateway.close())

  const first = await postMessages(gateway, messageBody({ system: `${TITLE_SYSTEM_PREFIX} x`, tools: undefined }))
  assert.equal(streamText(parseSse(await first.text())), '规则标题')
  assert.equal(gateway.requests[0].matchedRule, 0)

  const second = await postMessages(gateway, messageBody({ system: `${TITLE_SYSTEM_PREFIX} x`, tools: undefined }))
  assert.equal(streamText(parseSse(await second.text())), '测试会话')
  assert.equal(gateway.requests[1].defaultReply, 'title')
})

test('compaction requests use the built-in reply and explicit rules win', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'compaction-rule',
      rules: [
        {
          match: { purpose: 'compaction' },
          times: 1,
          respond: { kind: 'stream', parts: [{ type: 'text', text: '规则摘要' }] },
        },
      ],
    },
    defaultCompactionReply: '内置摘要',
  })
  t.after(() => gateway.close())

  const first = await postMessages(gateway, messageBody(), { 'x-deepseek-harness-compact': '1' })
  assert.equal(streamText(parseSse(await first.text())), '规则摘要')
  assert.equal(gateway.requests[0].purpose, 'compaction')

  const second = await postMessages(gateway, messageBody(), { 'x-deepseek-harness-compact': '1' })
  assert.equal(streamText(parseSse(await second.text())), '内置摘要')
  assert.equal(gateway.requests[1].defaultReply, 'compaction')
})

test('an unmatched chat request fails loud with HTTP 400', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'compaction-only',
      rules: [{ match: { purpose: 'compaction' }, respond: { kind: 'stream', parts: [] } }],
    },
  })
  t.after(() => gateway.close())

  const response = await postMessages(gateway)
  assert.equal(response.status, 400)
  const payload = await response.json() as { error: { type: string; message: string } }
  assert.equal(payload.error.type, 'invalid_request_error')
  assert.match(payload.error.message, /no scenario rule matched/)
  assert.equal(gateway.requests[0].outcome, 'http-error')
  assert.equal(gateway.requests[0].status, 400)
})

test('http-error responses carry status, JSON error, and retry-after', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'rate-limited',
      rules: [{
        respond: {
          kind: 'http-error',
          status: 429,
          errorType: 'rate_limit_error',
          message: 'slow down',
          retryAfterMs: 1500,
        },
      }],
    },
  })
  t.after(() => gateway.close())

  const response = await postMessages(gateway)
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '1.5')
  assert.deepEqual(await response.json(), { error: { type: 'rate_limit_error', message: 'slow down' } })
  assert.equal(gateway.requests[0].outcome, 'http-error')
  assert.equal(gateway.requests[0].status, 429)
})

test('an in-band error part ends the stream after the partial text', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'partial-failure',
      rules: [{
        respond: {
          kind: 'stream',
          parts: [
            { type: 'text', text: 'partial' },
            { type: 'error', errorType: 'invalid_request_error', message: 'fake boom' },
          ],
        },
      }],
    },
  })
  t.after(() => gateway.close())

  const response = await postMessages(gateway)
  assert.equal(response.status, 200)
  const frames = parseSse(await response.text())
  assert.equal(streamText(frames), 'partial')
  assert.equal(frames.at(-1)?.event, 'error')
  assert.deepEqual(frames.at(-1)?.data.error, { type: 'invalid_request_error', message: 'fake boom' })
  await gateway.waitFor(requests => requests[0]?.outcome === 'stream-error')
  assert.equal(gateway.requests[0].error?.type, 'invalid_request_error')
})

test('an aborted response is recorded as aborted', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'stall',
      rules: [{
        respond: {
          kind: 'stream',
          parts: [{ type: 'text', text: 'before stall' }, { type: 'delay', ms: null }],
        },
      }],
    },
  })
  t.after(() => gateway.close())

  const controller = new AbortController()
  const response = await postMessages(gateway, messageBody(), {}, { signal: controller.signal })
  const reader = response.body!.getReader() // an SSE response always has a body
  await reader.read()
  controller.abort()
  await gateway.waitFor(requests => requests[0]?.outcome === 'aborted', { timeoutMs: 2000 })
  assert.equal(gateway.requests[0].error?.code, 'ABORTED')
  await reader.cancel().catch(() => {})
})

test('a gate holds the response until released', async t => {
  const gateway = await createFakeGateway({
    scenario: {
      name: 'gated',
      rules: [{
        respond: {
          kind: 'stream',
          parts: [{ type: 'gate', name: 'step-1' }, { type: 'text', text: 'after gate' }],
        },
      }],
    },
  })
  t.after(() => gateway.close())

  const pending = postMessages(gateway)
  await gateway.waitForRequests(1)
  gateway.release('step-1')
  const response = await pending
  assert.equal(streamText(parseSse(await response.text())), 'after gate')
  await gateway.waitFor(requests => requests[0]?.outcome === 'completed')
})

test('setScenario swaps rules without clearing the request log; reset clears it and rule usage', async t => {
  const gateway = await createFakeGateway({ scenario: 'text' })
  t.after(() => gateway.close())

  await postMessages(gateway)
  assert.equal(gateway.scenario, 'text')

  gateway.setScenario({
    name: 'inline-b',
    rules: [{ times: 1, respond: { kind: 'stream', parts: [{ type: 'text', text: 'B' }] } }],
  })
  assert.equal(gateway.scenario, 'inline-b')
  assert.equal(gateway.requests.length, 1)
  const first = await postMessages(gateway)
  assert.equal(streamText(parseSse(await first.text())), 'B')
  const second = await postMessages(gateway)
  assert.equal(second.status, 400)

  gateway.reset()
  assert.equal(gateway.requests.length, 0)
  const third = await postMessages(gateway)
  assert.equal(streamText(parseSse(await third.text())), 'B')
  assert.throws(() => gateway.setScenario('does-not-exist'), /unknown scenario/)
})

test('loopback control endpoints report and mutate state', async t => {
  const gateway = await createFakeGateway({ scenario: 'text' })
  t.after(() => gateway.close())

  const health = await (await control(gateway, '/__health', undefined, 'GET')).json() as { ok: boolean; scenario: string }
  assert.equal(health.ok, true)
  assert.equal(health.scenario, 'text')

  const switched = await (await control(gateway, '/__scenario', { name: 'reasoning-text' })).json() as { ok: boolean; scenario: string }
  assert.deepEqual(switched, { ok: true, scenario: 'reasoning-text' })

  const inline = await (await control(gateway, '/__scenario', {
    scenario: { name: 'inline-control', rules: [{ respond: { kind: 'stream', parts: [{ type: 'text', text: 'inline' }] } }] },
  })).json() as { ok: boolean; scenario: string }
  assert.deepEqual(inline, { ok: true, scenario: 'inline-control' })

  await postMessages(gateway)
  const requests = await (await control(gateway, '/__requests', undefined, 'GET')).json() as Array<{ purpose: string }>
  assert.equal(requests.length, 1)
  assert.equal(requests[0].purpose, 'chat')

  assert.deepEqual(await (await control(gateway, '/__release', { all: true })).json(), { ok: true })
  await control(gateway, '/__reset')
  const afterReset = await (await control(gateway, '/__requests', undefined, 'GET')).json() as unknown[]
  assert.equal(afterReset.length, 0)

  const missing = await control(gateway, '/__nope', undefined, 'GET')
  assert.equal(missing.status, 404)
})

test('invalid JSON bodies and request bodies over the limit are rejected', async t => {
  const gateway = await createFakeGateway({ scenario: 'text', maxBodyBytes: 64 })
  t.after(() => gateway.close())

  const invalid = await postMessages(gateway, 'not-json')
  assert.equal(invalid.status, 400)
  assert.equal((await invalid.json() as { error: { type: string } }).error.type, 'invalid_request_error')

  const oversized = await postMessages(gateway, JSON.stringify({ model: 'x', messages: [], padding: 'x'.repeat(200) }))
  assert.equal(oversized.status, 413)
})

test('purposeIndex counts requests of the same purpose', async t => {
  const gateway = await createFakeGateway({ scenario: 'text' })
  t.after(() => gateway.close())
  await postMessages(gateway)
  await postMessages(gateway)
  assert.deepEqual(gateway.requests.map(request => request.purposeIndex), [0, 1])
})

test('close is idempotent and rejects new connections', async () => {
  const gateway = await createFakeGateway({ scenario: 'text' })
  await gateway.close()
  await gateway.close()
  await assert.rejects(fetch(`${gateway.url}/__health`))
})

test('every shipped scenario loads', () => {
  const scenarios = loadScenarios(DEFAULT_SCENARIO_DIR)
  assert.deepEqual([...scenarios.keys()].sort(), [
    'abort-stall',
    'approval-bash',
    'ask-user',
    'compaction-summary',
    'empty-then-success',
    'error-after-text',
    'http-error-retry',
    'max-tokens',
    'reasoning-text',
    'slow-stream',
    'subagent-then-text',
    'text',
    'tool-bash-then-text',
    'tool-parallel',
    'tool-two-steps',
    'two-text-blocks',
  ])
})

test('a pre-stream close response rejects the fetch and records closed', async t => {
  const gateway = await createFakeGateway({
    scenario: { name: 'close', rules: [{ respond: { kind: 'close' } }] },
  })
  t.after(() => gateway.close())
  await assert.rejects(postMessages(gateway))
  await gateway.waitFor(requests => requests[0]?.outcome === 'closed')
  assert.equal(gateway.requests[0].error?.code, 'CLOSED')
})

test('waitForRequests times out with a useful message', async t => {
  const gateway = await createFakeGateway({ scenario: 'text' })
  t.after(() => gateway.close())
  await assert.rejects(gateway.waitForRequests(1, { timeoutMs: 30 }), /waitFor timed out/)
})
