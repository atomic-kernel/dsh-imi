import assert from 'node:assert/strict'
import test from 'node:test'

import { CHUNK_MAX, MARKDOWN_TITLE, classifyResponse, describeResult, messageBody, normalizeWebhook } from '../src/outbound.js'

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
