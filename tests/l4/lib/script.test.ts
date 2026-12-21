// Offline lib tests: the model script engine against a real controller.
//
// `request.chunks` is the compiled StreamChunk async generator (not the
// response object), so these tests drain it and inspect the block-end chunks.

import test from 'node:test'
import assert from 'node:assert/strict'

import { createModelController, type ModelController, type ModelRequest, type ModelRequestOptions } from '../model/controller.js'
import type { ChunkView, TokenUsage } from '../model/parts.js'
import { createModelScript } from './script.js'
import { hold, text, toolCall } from './parts.js'

function setup() {
  const warnings: string[] = []
  const script = createModelScript({ warn: message => warnings.push(message) })
  const controller = createModelController()
  controller.onRequest(script.handler)
  return { script, controller, warnings }
}

function chatOptions(overrides: Partial<ModelRequestOptions> = {}): ModelRequestOptions {
  return { messages: [], purpose: undefined, ...overrides }
}

function isHeld(controller: ModelController, request: ModelRequest) {
  return request.chunks === undefined && !request.signal.aborted
}

/** Drain the response stream: [{ block, usage? }] per block-end plus usage. */
async function drained(request: ModelRequest): Promise<{ blocks: ChunkView[]; usage: TokenUsage | undefined }> {
  const blocks: ChunkView[] = []
  let usage: TokenUsage | undefined
  // Compiled by respond() before the request is inspected here.
  for await (const chunk of request.chunks!) {
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'usage') usage = chunk.usage
  }
  return { blocks, usage }
}

test('chat entries are consumed in order; hold() leaves the request pending', async () => {
  const { script, controller } = setup()
  script.chat(text('first'), hold(), text('third'))

  const one = controller.enqueue(chatOptions())
  const two = controller.enqueue(chatOptions())
  const three = controller.enqueue(chatOptions())

  assert.equal((await drained(one)).blocks[0].text, 'first')
  assert.equal(isHeld(controller, two), true)
  assert.equal((await drained(three)).blocks[0].text, 'third')
})

test('part entries, arrays, and full response objects all work', async () => {
  const { script, controller } = setup()
  script.chat(
    toolCall('bash', { command: 'echo hi' }),
    [text('a'), text('b')],
    { parts: [text('c')], usage: { inputTokens: 2, outputTokens: 1 } },
  )

  const [one, two, three] = [0, 1, 2].map(() => controller.enqueue(chatOptions()))
  assert.equal((await drained(one)).blocks[0].type, 'tool-call')
  assert.equal((await drained(two)).blocks.length, 2)
  assert.deepEqual((await drained(three)).usage, { inputTokens: 2, outputTokens: 1 })
})

test('exhausted chat queue holds and warns; chatDefault covers it instead', async () => {
  const { script, controller, warnings } = setup()
  const request = controller.enqueue(chatOptions())

  assert.equal(isHeld(controller, request), true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /script exhausted: chat request #1/u)
  assert.match(warnings[0], /h\.model\.chat/u)

  script.chatDefault(text('fallback'))
  const next = controller.enqueue(chatOptions())
  assert.equal((await drained(next)).blocks[0].text, 'fallback')
  assert.equal(warnings.length, 1)
})

test('chatDefault(hold()) stays silent', () => {
  const { script, controller, warnings } = setup()
  script.chatDefault(hold())
  const request = controller.enqueue(chatOptions())

  assert.equal(isHeld(controller, request), true)
  assert.equal(warnings.length, 0)
})

test('compaction gets a default summary; purposes never mix', async () => {
  const { script, controller, warnings } = setup()
  script.chat(text('chat reply'))
  script.compaction(text('my summary'))

  const compaction = controller.enqueue(chatOptions({ purpose: 'compaction' }))
  const chat = controller.enqueue(chatOptions())

  assert.equal((await drained(compaction)).blocks[0].text, 'my summary')
  assert.equal((await drained(chat)).blocks[0].text, 'chat reply')

  // A second compaction with an empty queue falls back to the built-in summary.
  const auto = controller.enqueue(chatOptions({ purpose: 'compaction' }))
  assert.equal((await drained(auto)).blocks[0].text, '（自动压缩摘要）')
  assert.equal(warnings.length, 0)
})

test('unknown purposes get an empty response; already-settled requests are skipped', async () => {
  const { script, controller, warnings } = setup()
  const titled = controller.enqueue(chatOptions({ purpose: 'session-title' }))
  assert.equal((await drained(titled)).blocks.length, 0)

  // A raw handler that responds first wins; the script must not double-respond
  // (the controller turns listener throws into aborts).
  const raw = createModelController()
  raw.onRequest(request => request.respond({ parts: [text('raw')] }))
  const silent = createModelScript({ warn: () => {} })
  raw.onRequest(silent.handler)
  const request = raw.enqueue(chatOptions())
  assert.equal((await drained(request)).blocks[0].text, 'raw')
  assert.equal(request.signal.aborted, false)
  assert.equal(warnings.length, 0)
})

test('stats reports remaining/fallback/seen per purpose', () => {
  const { script, controller } = setup()
  script.chat(text('one'), text('two'))
  controller.enqueue(chatOptions())

  assert.deepEqual(script.stats.chat, { remaining: 1, fallback: false, seen: 1 })
})
