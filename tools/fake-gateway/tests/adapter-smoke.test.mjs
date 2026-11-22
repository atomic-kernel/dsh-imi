/**
 * Optional compatibility smoke against the real installed DSH adapter.
 *
 * The gateway is meant to stand in for the `deepseek-official` upstream, so
 * the strongest cheap check is to feed its SSE to the exact adapter code from
 * the local DSH installation. This does not start dsh, need a profile, or
 * touch the network; the whole suite skips when the package is not installed.
 */

import { existsSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createFakeGateway } from '../src/index.mjs'

const DEFAULT_ADAPTER_PATH = '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js'

function findAdapterPath() {
  const candidate = process.env.DSH_LLM_DEEPSEEK_PATH ?? DEFAULT_ADAPTER_PATH
  return existsSync(candidate) ? candidate : undefined
}

const adapterPath = findAdapterPath()
const skip = adapterPath === undefined
  ? `dsh-llm-deepseek not found (set DSH_LLM_DEEPSEEK_PATH to test against it)`
  : false

async function importAdapter(t) {
  try {
    return await import(adapterPath)
  } catch (error) {
    t.skip(`cannot import ${adapterPath}: ${String(error?.message ?? error)}`)
    return undefined
  }
}

function createAdapter(module, gateway, model = 'fake-model') {
  const resolved = module.resolveAdapterOptions({
    baseURL: gateway.url,
    reasoningEffort: 'high',
    models: [{ id: model }],
  })
  return new module.DeepSeekAdapter({
    options: () => resolved,
    resolveAuth: async () => ({ headers: { 'x-api-key': 'sk-fake-gateway' } }),
    resolveUserId: () => 'anonymous-test',
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  })
}

async function collect(adapter, model = 'fake-model') {
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'deepseek-official',
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
    system: 'system prompt',
  })) {
    chunks.push(chunk)
  }
  return chunks
}

test('real adapter translates text, reasoning, tool call, usage, and tool finish', { skip }, async t => {
  const module = await importAdapter(t)
  if (module === undefined) return
  const gateway = await createFakeGateway({
    scenario: {
      name: 'adapter-smoke',
      rules: [{
        respond: {
          kind: 'stream',
          parts: [
            { type: 'reasoning', text: 'think', signature: 'sig-1' },
            { type: 'text', text: 'hello' },
            { type: 'toolCall', name: 'bash', input: { command: 'echo hi' } },
          ],
          usage: { inputTokens: 11, outputTokens: 7 },
        },
      }],
    },
  })
  t.after(() => gateway.close())

  const chunks = await collect(createAdapter(module, gateway))
  assert.deepEqual(chunks.map(chunk => chunk.type), [
    'block-start',
    'reasoning-delta',
    'block-end',
    'block-start',
    'text-delta',
    'block-end',
    'block-start',
    'tool-call-delta',
    'tool-call-delta',
    'block-end',
    'usage',
    'finish',
  ])
  assert.deepEqual(chunks[1], { type: 'reasoning-delta', index: 0, text: 'think' })
  assert.deepEqual(chunks[5].block, { type: 'text', text: 'hello' })
  assert.deepEqual(chunks[9].block, {
    type: 'tool-call',
    id: 'toolu_0_2',
    name: 'bash',
    arguments: JSON.stringify({ command: 'echo hi' }),
  })
  assert.deepEqual(chunks[10].usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18 })
  assert.deepEqual(chunks[11].reason, { kind: 'tool-calls' })
  assert.equal(gateway.requests[0].body.model, 'fake-model')
  assert.equal(gateway.requests[0].body.thinking.type, 'enabled')
  assert.equal(gateway.requests[0].body.output_config.effort, 'high')
})

test('real adapter reports EMPTY_RESPONSE for an empty end_turn stream', { skip }, async t => {
  const module = await importAdapter(t)
  if (module === undefined) return
  const gateway = await createFakeGateway({
    scenario: {
      name: 'adapter-empty',
      rules: [{ respond: { kind: 'stream', parts: [], finish: 'end_turn' } }],
    },
  })
  t.after(() => gateway.close())

  await assert.rejects(
    collect(createAdapter(module, gateway)),
    error => error.code === 'EMPTY_RESPONSE',
  )
})

test('real adapter classifies HTTP 429 and carries retry-after', { skip }, async t => {
  const module = await importAdapter(t)
  if (module === undefined) return
  const gateway = await createFakeGateway({
    scenario: {
      name: 'adapter-429',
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

  await assert.rejects(
    collect(createAdapter(module, gateway)),
    error => error.code === 'RATE_LIMIT' && error.failure?.providerRetryAfterMs === 1500,
  )
})

test('real adapter classifies an in-band invalid_request error', { skip }, async t => {
  const module = await importAdapter(t)
  if (module === undefined) return
  const gateway = await createFakeGateway({
    scenario: {
      name: 'adapter-inband',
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

  const chunks = []
  await assert.rejects(
    (async () => {
      for await (const chunk of createAdapter(module, gateway).stream({
        provider: 'deepseek-official',
        model: 'fake-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      })) {
        chunks.push(chunk)
      }
    })(),
    error => error.code === 'INVALID_REQUEST' && /fake boom/.test(error.message),
  )
  assert.equal(chunks.length, 3)
})
