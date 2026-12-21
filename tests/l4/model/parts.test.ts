import test from 'node:test'
import assert from 'node:assert/strict'

import { compileResponse, type ChunkView, type ModelResponse } from './parts.js'

async function collect(response: ModelResponse, options?: { signal?: AbortSignal }): Promise<ChunkView[]> {
  const chunks: ChunkView[] = []
  for await (const chunk of compileResponse(response, options)) chunks.push(chunk)
  return chunks
}

function types(chunks: ChunkView[]) {
  return chunks.map(chunk => chunk.type)
}

test('text compiles to one text block followed by usage and stop', async () => {
  const chunks = await collect({
    parts: [{ type: 'text', text: 'hello', chunkSize: 2 }],
    usage: { inputTokens: 3, outputTokens: 2 },
  })

  assert.deepEqual(types(chunks), [
    'block-start', 'text-delta', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish',
  ])
  assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'text' })
  assert.deepEqual(chunks.slice(1, 4).map(chunk => chunk.text), ['he', 'll', 'o'])
  assert.deepEqual(chunks[4], { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } })
  assert.deepEqual(chunks[5], { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } })
  assert.deepEqual(chunks[6], { type: 'finish', reason: { kind: 'stop' } })
})

test('reasoning and text use separate block indexes', async () => {
  const chunks = await collect({
    parts: [
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'answer' },
    ],
  })

  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-start'), [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'block-start', index: 1, blockType: 'text' },
  ])
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
})

test('toolCall emits a tool-call block and defaults finish to tool-calls', async () => {
  const chunks = await collect({
    parts: [{
      type: 'toolCall',
      name: 'bash',
      arguments: '{"command":"echo hi"}',
      id: 'call-1',
      chunkSize: 4,
    }],
  })

  assert.equal(chunks[0].type, 'block-start')
  assert.equal(chunks[0].blockType, 'tool-call')
  const deltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
  assert.equal(deltas[0].name, 'bash')
  assert.equal(deltas[0].id, 'call-1')
  assert.equal(deltas.map(delta => delta.argumentsDelta).join(''), '{"command":"echo hi"}')
  assert.deepEqual(chunks.find(chunk => chunk.type === 'block-end')!.block, {
    type: 'tool-call',
    id: 'call-1',
    name: 'bash',
    arguments: '{"command":"echo hi"}',
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('toolCall input is JSON encoded and a generated id is stable', async () => {
  const chunks = await collect({
    parts: [{ type: 'toolCall', name: 'read', input: { file_path: 'a.txt' } }],
  })
  const block = chunks.find(chunk => chunk.type === 'block-end')!.block! // one part → exactly one block-end
  assert.equal(block.arguments, '{"file_path":"a.txt"}')
  assert.match(block.id!, /^manual-call-/u)
})

test('finish aliases and failure payloads are mapped', async () => {
  assert.deepEqual((await collect({ parts: [], finish: 'max_tokens' })).at(-1),
    { type: 'finish', reason: { kind: 'max-tokens' } })
  assert.deepEqual((await collect({ parts: [], finish: 'tool_calls' })).at(-1),
    { type: 'finish', reason: { kind: 'tool-calls' } })
  assert.deepEqual((await collect({ parts: [], finish: 'aborted' })).at(-1),
    { type: 'finish', reason: { kind: 'aborted', failure: { message: 'manual model aborted', code: 'ABORTED' } } })
  assert.deepEqual((await collect({
    parts: [],
    finish: 'error',
    error: { message: 'boom', code: 'SERVER' },
  })).at(-1), {
    type: 'finish',
    reason: { kind: 'error', failure: { message: 'boom', code: 'SERVER' } },
  })
})

test('unknown part or finish is rejected', async () => {
  // @ts-expect-error 'image' is not a DSL part type
  await assert.rejects(collect({ parts: [{ type: 'image' }] }), /unknown part type/u)
  // @ts-expect-error 'nope' is not a supported finish spelling
  await assert.rejects(collect({ parts: [], finish: 'nope' }), /unsupported finish/u)
})

test('chunk delays are applied and an aborted signal stops compilation', async () => {
  const chunks = await collect({
    parts: [
      { type: 'text', text: 'ab', chunkSize: 1, chunkDelayMs: 1 },
      { type: 'text', text: 'cd', chunkSize: 1, delayMs: 1 },
    ],
  })
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').length, 4)

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    collect({ parts: [{ type: 'text', text: 'x' }] }, { signal: controller.signal }),
    error => (error as NodeJS.ErrnoException | undefined)?.code === 'ABORTED',
  )
})

test('empty parts still emit exactly one finish', async () => {
  const chunks = await collect({ parts: [] })
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
})
