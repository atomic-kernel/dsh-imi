import assert from 'node:assert/strict'
import test from 'node:test'

import { multipartBody } from '../src/multipart.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A file whose open() logs its lifecycle: opened, every chunk pulled, closed. */
function fakeFile(chunks: Uint8Array[], name = 'report.pdf', log: string[] = []) {
  return {
    field: 'document',
    name,
    contentType: 'application/pdf',
    size: chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
    open() {
      log.push('open')
      return (async function* () {
        try {
          for (const chunk of chunks) {
            log.push('chunk')
            yield chunk
          }
        } finally {
          log.push('closed')
        }
      })()
    },
  }
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const bytes = await new Response(body).arrayBuffer()
  return new Uint8Array(bytes)
}

test('multipart: the length is the exact byte count and every part parses back', async () => {
  const file = fakeFile([encoder.encode('%PDF-1.4 '), encoder.encode('...eof')])
  const { body, contentType, length } = multipartBody([
    ['chat_id', '5'],
    ['caption', 'look'],
    ['reply_parameters', '{"message_id":7}'],
  ], file)
  assert.match(contentType, /^multipart\/form-data; boundary=----dshimi[0-9a-f]{24}$/)
  const bytes = await readAll(body)
  assert.equal(bytes.byteLength, length)

  const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
  assert.equal(form.get('chat_id'), '5')
  assert.equal(form.get('caption'), 'look')
  assert.equal(form.get('reply_parameters'), '{"message_id":7}')
  const uploaded = form.get('document') as File
  assert.equal(uploaded.name, 'report.pdf')
  assert.equal(uploaded.type, 'application/pdf')
  assert.equal((await uploaded.arrayBuffer()).byteLength, file.size)
})

test('multipart: a body with no text fields (the DingTalk upload shape) has one file part and an exact length', async () => {
  const file = { ...fakeFile([encoder.encode('GIF89a'), encoder.encode('\x00\x01')], 'a.gif'), field: 'media', contentType: 'image/gif' }
  const { body, contentType, length } = multipartBody([], file)
  const bytes = await readAll(body)
  assert.equal(bytes.byteLength, length)
  const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()
  assert.deepEqual([...form.keys()], ['media'])
  const uploaded = form.get('media') as File
  assert.equal(uploaded.name, 'a.gif')
  assert.equal(uploaded.type, 'image/gif')
  assert.equal(decoder.decode(await uploaded.arrayBuffer()), 'GIF89a\x00\x01')
})

test('multipart: open() waits for the first pull and chunks are handed over one by one', async () => {
  const log: string[] = []
  const { body, contentType, length } = multipartBody([], fakeFile([encoder.encode('aa'), encoder.encode('bb')], 'report.pdf', log))
  const boundary = contentType.slice('multipart/form-data; boundary='.length)
  const reader = body.getReader()
  assert.deepEqual(log, []) // nothing pulled yet: the file is not opened
  const head = await reader.read()
  assert.equal(head.done, false)
  assert.match(decoder.decode(head.value), /filename="report\.pdf"\r\nContent-Type: application\/pdf\r\n\r\n$/)
  assert.deepEqual(log, ['open'])
  const first = await reader.read()
  const second = await reader.read()
  assert.equal(decoder.decode(first.value), 'aa')
  assert.equal(decoder.decode(second.value), 'bb')
  const tail = await reader.read()
  assert.equal(tail.done, false)
  assert.equal(decoder.decode(tail.value), `\r\n--${boundary}--\r\n`)
  assert.equal(head.value!.byteLength + first.value!.byteLength + second.value!.byteLength + tail.value!.byteLength, length)
  assert.equal((await reader.read()).done, true)
  assert.deepEqual(log, ['open', 'chunk', 'chunk', 'closed'])
})

test('multipart: cancel() closes the file iterator', async () => {
  const log: string[] = []
  const { body } = multipartBody([], fakeFile([encoder.encode('aa'), encoder.encode('bb')], 'report.pdf', log))
  const reader = body.getReader()
  await reader.read()
  await reader.read()
  await reader.cancel()
  assert.deepEqual(log, ['open', 'chunk', 'closed'])
})

test('multipart: the filename is UTF-8 with only quotes and line breaks escaped', async () => {
  const { body } = multipartBody([], fakeFile([encoder.encode('x')], '报告"v2"\r\n.pdf'))
  const text = decoder.decode(await readAll(body))
  assert.match(text, /filename="报告%22v2%22%0D%0A\.pdf"/)
})

test('multipart: a field value with line breaks stays intact', async () => {
  const { body, contentType } = multipartBody([['caption', 'line1\r\nline2\r\n']], fakeFile([encoder.encode('x')]))
  const form = await new Response(body, { headers: { 'content-type': contentType } }).formData()
  assert.equal(form.get('caption'), 'line1\r\nline2\r\n')
})
