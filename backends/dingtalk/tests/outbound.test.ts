import assert from 'node:assert/strict'
import test from 'node:test'

import { CHUNK_MAX, MARKDOWN_TITLE, classifyResponse, classifyRobotSend, describeResult, messageBody, normalizeWebhook, imageContentType, fileTypeOf, robotMessageBody, API_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS, MEDIA_BUDGET_MS, IMAGE_MAX_BYTES, FILE_MAX_BYTES } from '../src/outbound.js'

test('messageBody: text and markdown request bodies', () => {
  assert.deepEqual(messageBody('hi', false), { msgtype: 'text', text: { content: 'hi' } })
  assert.deepEqual(messageBody('hi', true), { msgtype: 'markdown', markdown: { title: MARKDOWN_TITLE, text: 'hi' } })
  assert.equal(CHUNK_MAX, 4000)
})

test('normalizeWebhook accepts trusted DingTalk https addresses, keeps the query and drops the hash', () => {
  assert.equal(
    normalizeWebhook('https://oapi.dingtalk.com/robot/sendBySession?session=abc#frag'),
    'https://oapi.dingtalk.com/robot/sendBySession?session=abc',
  )
  assert.equal(normalizeWebhook(' https://dingtalk.com/x '), 'https://dingtalk.com/x')
  assert.equal(normalizeWebhook('https://oapi.dingtalk.com:443/x'), 'https://oapi.dingtalk.com/x')
  assert.equal(normalizeWebhook('https://OAPI.DINGTALK.COM./x'), 'https://oapi.dingtalk.com/x')
})

test('normalizeWebhook rejects everything else, including look-alike hosts', () => {
  for (const url of [
    'https://evil-dingtalk.com/robot/sendBySession?session=abc',
    'https://dingtalk.com.evil.example/x',
    'https://evil.example/dingtalk.com/x',
    'http://oapi.dingtalk.com/x',
    'https://user:pw@oapi.dingtalk.com/x',
    'https://oapi.dingtalk.com:80/x',
    'https://oapi.dingtalk.com:8443/x',
    'not a url',
    '',
    '   ',
    undefined,
    null,
    42,
  ]) {
    assert.equal(normalizeWebhook(url), null, String(url))
  }
})

test('classifyResponse: 2xx is ok unless errcode / code is non-zero; non-2xx keeps the status', () => {
  assert.equal(classifyResponse(200, { errcode: 0, errmsg: 'ok' }), 'ok')
  assert.equal(classifyResponse(200, { code: 0 }), 'ok')
  assert.equal(classifyResponse(200, { errcode: '0' }), 'ok')
  assert.equal(classifyResponse(200, undefined), 'ok')
  assert.equal(classifyResponse(204, ''), 'ok')
  assert.equal(classifyResponse(200, { errcode: 400 }), 'rejected:400')
  assert.equal(classifyResponse(200, { code: 'send.too.fast' }), 'rejected:send.too.fast')
  assert.equal(classifyResponse(200, { code: { nested: true } }), 'rejected:unknown')
  assert.equal(classifyResponse(500, { errcode: 0 }), 'http:500')
  assert.equal(classifyResponse(302, null), 'http:302')
})

test('describeResult explains every result form', () => {
  assert.equal(describeResult('timeout', 1000), '超过 1000 毫秒仍未完成')
  assert.equal(describeResult('rejected:400', 1000), '平台拒绝（400）')
  assert.equal(describeResult('http:503', 1000), '平台返回 HTTP 503')
  assert.equal(describeResult('network:TypeError', 1000), '网络错误（TypeError）')
  assert.equal(describeResult('stopped', 1000), 'stopped')
})

test('media constants: 15 s API timeout, 60 s download timeout, 120 s per media part, 20 MiB upload limits', () => {
  assert.equal(API_TIMEOUT_MS, 15_000)
  assert.equal(DOWNLOAD_TIMEOUT_MS, 60_000)
  assert.equal(MEDIA_BUDGET_MS, 120_000)
  assert.equal(IMAGE_MAX_BYTES, 20 * 1024 * 1024)
  assert.equal(FILE_MAX_BYTES, 20 * 1024 * 1024)
})

test('imageContentType: the four formats DingTalk accepts, anything else as a byte stream', () => {
  assert.equal(imageContentType('a.JPG'), 'image/jpeg')
  assert.equal(imageContentType('photo.jpeg'), 'image/jpeg')
  assert.equal(imageContentType('photo.png'), 'image/png')
  assert.equal(imageContentType('photo.gif'), 'image/gif')
  assert.equal(imageContentType('photo.bmp'), 'image/bmp')
  assert.equal(imageContentType('photo.webp'), 'application/octet-stream')
  assert.equal(imageContentType('noext'), 'application/octet-stream')
})

test('fileTypeOf: the lower-cased extension, or file without one', () => {
  assert.equal(fileTypeOf('Report.PDF'), 'pdf')
  assert.equal(fileTypeOf('a.tar.gz'), 'gz')
  assert.equal(fileTypeOf('notes'), 'file')
  assert.equal(fileTypeOf('.bashrc'), 'file', 'a dotfile has no extension as far as path.extname is concerned')
})

test('robotMessageBody: group targets carry openConversationId, single-chat targets carry userIds; msgParam is a JSON string', () => {
  assert.deepEqual(robotMessageBody({ robotCode: 'dingx', group: true, openConversationId: 'cid_1' }, 'sampleImageMsg', { photoURL: 'm1' }),
    { robotCode: 'dingx', msgKey: 'sampleImageMsg', msgParam: '{"photoURL":"m1"}', openConversationId: 'cid_1' })
  assert.deepEqual(robotMessageBody({ robotCode: 'dingx', group: false, userId: 'staff_1' }, 'sampleFile', { mediaId: 'm2', fileName: 'x.pdf', fileType: 'pdf' }),
    { robotCode: 'dingx', msgKey: 'sampleFile', msgParam: '{"mediaId":"m2","fileName":"x.pdf","fileType":"pdf"}', userIds: ['staff_1'] })
})

test('classifyRobotSend: like classifyResponse, plus non-empty invalid / flow-controlled staff lists count as rejections', () => {
  assert.equal(classifyRobotSend(200, { processQueryKey: 'p' }), 'ok')
  assert.equal(classifyRobotSend(200, { processQueryKey: 'p', invalidStaffIdList: [], flowControlledStaffIdList: [] }), 'ok')
  assert.equal(classifyRobotSend(200, { processQueryKey: 'p', invalidStaffIdList: ['staff_1'] }), 'rejected:invalidStaffIdList')
  assert.equal(classifyRobotSend(200, { processQueryKey: 'p', flowControlledStaffIdList: ['staff_1'] }), 'rejected:flowControlledStaffIdList')
  assert.equal(classifyRobotSend(200, { code: 'Forbidden.AccessDenied' }), 'rejected:Forbidden.AccessDenied')
  assert.equal(classifyRobotSend(403, { code: 'Forbidden' }), 'http:403')
  assert.equal(classifyRobotSend(200, '"not json"'), 'ok')
})
