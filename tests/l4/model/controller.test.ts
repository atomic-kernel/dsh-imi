import test from 'node:test'
import assert from 'node:assert/strict'

import { createModelController, modelController, type ModelRequest, type ModelRequestOptions } from './controller.js'
import type { ChunkView, StreamChunk } from './parts.js'

function options(overrides: Partial<ModelRequestOptions> = {}): ModelRequestOptions {
  return {
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'bash' }],
    purpose: 'chat',
    model: 'manual-model',
    sessionId: 'session-1',
    ...overrides,
  }
}

async function drain(chunks: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of chunks) out.push(chunk)
  return out
}

test('enqueue exposes the request fields and pushes to the listener', async () => {
  const controller = createModelController()
  const seen: ModelRequest[] = []
  const off = controller.onRequest(request => seen.push(request))
  const request = controller.enqueue(options())

  assert.equal(seen.length, 1)
  assert.equal(seen[0], request)
  assert.equal(request.messages.length, 1)
  assert.equal(request.tools![0].name, 'bash')
  assert.equal(request.purpose, 'chat')
  assert.equal(request.model, 'manual-model')
  assert.equal(request.sessionId, 'session-1')
  assert.equal(typeof request.respond, 'function')
  assert.equal(typeof request.abort, 'function')
  assert.equal(request.signal.aborted, false)
  assert.equal(controller.requests.length, 1)
  assert.equal(controller.requests[0], request)

  const done = request.respond({ parts: [{ type: 'text', text: 'hi' }] })
  const chunks = await drain(request.chunks!) // compiled by respond() just above
  request.finish()
  await done

  assert.equal(chunks.at(-1)?.type, 'finish')
  off()
})

test('respond can only be called once and a second call throws', async () => {
  const controller = createModelController()
  const request = controller.enqueue(options())
  const done = request.respond({ parts: [] })
  assert.throws(() => request.respond({ parts: [] }), /already settled/u)
  request.finish()
  await done
})

test('controller respond/abort accept a request id and unknown ids throw', async () => {
  const controller = createModelController()
  const request = controller.enqueue(options())
  const done = controller.respond(request.id, { parts: [{ type: 'text', text: 'ok' }] })
  await drain(request.chunks!) // compiled by respond() just above
  request.finish()
  await done

  assert.throws(() => controller.respond('missing', { parts: [] }), /unknown request/u)
  assert.throws(() => controller.abort('missing'), /unknown request/u)
})

test('abort settles ready and done, and respond afterwards throws', async () => {
  const controller = createModelController()
  const request = controller.enqueue(options())
  const done = request.abort()

  assert.deepEqual(await request.ready, { aborted: true })
  await done
  assert.equal(request.signal.aborted, true)
  assert.throws(() => request.respond({ parts: [] }), /already settled/u)
})

test('external abort propagates to the request', async () => {
  const controller = createModelController()
  const external = new AbortController()
  const request = controller.enqueue(options({ signal: external.signal }))
  external.abort()

  assert.deepEqual(await request.ready, { aborted: true })
  await request.abort()
  assert.equal(request.signal.aborted, true)
})

test('an already-aborted external signal settles the request immediately', async () => {
  const controller = createModelController()
  const external = new AbortController()
  external.abort()
  const request = controller.enqueue(options({ signal: external.signal }))

  assert.deepEqual(await request.ready, { aborted: true })
  await request.abort()
  assert.equal(request.signal.aborted, true)
})

test('multiple requests can be responded to out of order', async () => {
  const controller = createModelController()
  const first = controller.enqueue(options())
  const second = controller.enqueue(options())
  const order: ChunkView[][] = []

  const secondDone = second.respond({ parts: [{ type: 'text', text: 'second' }] })
  order.push(await drain(second.chunks!)) // compiled by respond() just above
  second.finish()
  await secondDone

  const firstDone = first.respond({ parts: [{ type: 'text', text: 'first' }] })
  order.push(await drain(first.chunks!)) // compiled by respond() just above
  first.finish()
  await firstDone

  assert.equal(order[0][1].text, 'second')
  assert.equal(order[1][1].text, 'first')
  assert.equal(controller.requests.length, 2)
})

test('requests is a frozen snapshot and unsubscribe stops delivery', () => {
  const controller = createModelController()
  const seen: ModelRequest[] = []
  const off = controller.onRequest(request => seen.push(request))
  off()
  controller.enqueue(options())
  assert.equal(seen.length, 0)
  assert.equal(Object.isFrozen(controller.requests), true)
  assert.equal(controller.requests.length, 1)
})

test('dispose clears listeners and entries (sequential harness cycles start clean)', () => {
  const controller = createModelController()
  const seen: ModelRequest[] = []
  controller.onRequest(request => seen.push(request))
  controller.enqueue(options())
  assert.equal(seen.length, 1)
  assert.equal(controller.requests.length, 1)

  controller.dispose()
  assert.equal(controller.requests.length, 0)

  controller.enqueue(options())
  assert.equal(seen.length, 1) // no listener notified
  assert.equal(controller.requests.length, 1)
})

test('the exported singleton is a controller', () => {
  assert.notEqual(modelController, undefined)
  assert.equal(typeof modelController.onRequest, 'function')
  assert.equal(typeof modelController.enqueue, 'function')
  assert.equal(typeof modelController.respond, 'function')
  assert.equal(typeof modelController.abort, 'function')
  assert.equal(Array.isArray(modelController.requests), true)
})
