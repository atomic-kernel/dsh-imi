import assert from 'node:assert/strict'
import test from 'node:test'

import { CHUNK_MAX_BYTES, classifyFailure, describeFailure, fileTypeFor, hintFor, mediaBody, messageBody } from '../src/outbound.js'

test('messageBody: text mode sends a plain text message', () => {
  assert.deepEqual(messageBody('a "b"\n', false), { msg_type: 'text', content: JSON.stringify({ text: 'a "b"\n' }) })
})

test('messageBody: markdown mode sends a post with a single md node', () => {
  const body = messageBody('# hi', true)
  assert.equal(body.msg_type, 'post')
  assert.deepEqual(JSON.parse(body.content), { zh_cn: { content: [[{ tag: 'md', text: '# hi' }]] } })
})

test('mediaBody: an uploaded image / file becomes a key-only message (no caption on Feishu)', () => {
  assert.deepEqual(mediaBody('image', 'img_x'), { msg_type: 'image', content: JSON.stringify({ image_key: 'img_x' }) })
  assert.deepEqual(mediaBody('file', 'file_x'), { msg_type: 'file', content: JSON.stringify({ file_key: 'file_x' }) })
})

test('fileTypeFor: only the four office types upload by type, everything else is a stream', () => {
  assert.equal(fileTypeFor('a.pdf'), 'pdf')
  assert.equal(fileTypeFor('A.DOC'), 'doc')
  assert.equal(fileTypeFor('x.xls'), 'xls')
  assert.equal(fileTypeFor('x.ppt'), 'ppt')
  for (const name of ['x.docx', 'x.xlsx', 'x.mp4', 'x.opus', 'x.PNG', 'noext', '.pdf', 'a.tar.gz']) assert.equal(fileTypeFor(name), 'stream', name)
})

test('chunk limit leaves room for JSON escaping under the 30 KB post limit', () => {
  const dense = '"'.repeat(CHUNK_MAX_BYTES)
  assert.ok(Buffer.byteLength(messageBody(dense, true).content) < 30_000)
  assert.ok(Buffer.byteLength(messageBody(dense, false).content) < 150_000)
})

test('classifyFailure: a 2xx body with a non-zero code', () => {
  assert.deepEqual(classifyFailure({ code: 230020, msg: 'This operation triggers the frequency limit' }), {
    code: 230020,
    message: 'This operation triggers the frequency limit',
    rateLimited: true,
  })
  assert.deepEqual(classifyFailure({ code: 230006, msg: 'Bot ability is not activated' }), {
    code: 230006,
    message: 'Bot ability is not activated',
    rateLimited: false,
  })
  assert.equal(classifyFailure({ code: 99991400, msg: 'request trigger frequency limit' }).rateLimited, true)
})

test('classifyFailure: HTTP errors thrown by the SDK (AxiosError shape)', () => {
  const rateLimit = Object.assign(new Error('Request failed with status code 429'), {
    response: { status: 429, data: { code: 99991400, msg: 'request trigger frequency limit' } },
  })
  assert.deepEqual(classifyFailure(rateLimit), { code: 99991400, message: 'request trigger frequency limit', rateLimited: true })
  const business = Object.assign(new Error('Request failed with status code 400'), {
    code: 'ERR_BAD_REQUEST',
    response: { status: 400, data: { code: 230001, msg: 'bot not in chat' } },
  })
  assert.deepEqual(classifyFailure(business), { code: 230001, message: 'bot not in chat', rateLimited: false })
  const bodyless = Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } })
  assert.deepEqual(classifyFailure(bodyless), { code: null, message: 'Request failed with status code 502', rateLimited: false })
})

test('classifyFailure: network errors and empty responses', () => {
  assert.deepEqual(classifyFailure(new Error('read ECONNRESET')), { code: null, message: 'read ECONNRESET', rateLimited: false })
  assert.deepEqual(classifyFailure(undefined), { code: null, message: 'undefined', rateLimited: false })
  assert.equal(classifyFailure({ code: 5, msg: 'x'.repeat(300) }).message.length, 161)
})

test('describeFailure and hintFor', () => {
  assert.equal(describeFailure({ code: 230020, message: 'limited', rateLimited: true }), 'code 230020 limited')
  assert.equal(describeFailure({ code: null, message: '', rateLimited: false }), 'code unknown')
  assert.match(hintFor({ code: 230006, message: '', rateLimited: false }), /机器人能力/)
  assert.match(hintFor({ code: 230025, message: '', rateLimited: false }), /上限/)
  assert.equal(hintFor({ code: 230020, message: '', rateLimited: true }), '')
})
