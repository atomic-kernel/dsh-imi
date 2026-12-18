import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ChatError,
  createLineDecoder,
  encode,
  ERR,
  errorReason,
  isValidUsername,
  LIMITS,
  mentionNames,
  parseAddress,
  req,
} from '../src/protocol/index.js'

function decode(...chunks: string[]): unknown[] {
  const frames: unknown[] = []
  const decoder = createLineDecoder((frame) => frames.push(frame))
  for (const chunk of chunks) decoder.push(chunk)
  return frames
}

test('req and encode produce the documented frame shapes', () => {
  assert.deepEqual(req('r1', 'x', { a: 1 }), { t: 'req', rid: 'r1', type: 'x', data: { a: 1 } })
  assert.deepEqual(req('r1', 'x'), { t: 'req', rid: 'r1', type: 'x' })
  assert.equal(encode({ t: 'res', rid: 'r1', ok: true }), '{"t":"res","rid":"r1","ok":true}\n')
})

test('decoder: split chunks, several frames, blank lines and CRLF', () => {
  const frames = decode('{"t":"r', 'eq","rid":"1","type":"a"}\r\n\n{"t":"evt","e":"x","data":{}}\n')
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[0], { t: 'req', rid: '1', type: 'a' })
  assert.deepEqual(frames[1], { t: 'evt', e: 'x', data: {} })
})

test('decoder: bad JSON and oversized frames are BAD_FRAME', () => {
  const bad = (error: unknown): boolean => error instanceof ChatError && error.code === ERR.BAD_FRAME
  assert.throws(() => decode('not json\n'), bad)
  assert.throws(() => createLineDecoder(() => {}, 8).push('x'.repeat(20)), bad)
  assert.throws(() => createLineDecoder(() => {}, 8).push('123456789\n'), bad)
})

test('mentionNames: unique, boundary-aware, capped', () => {
  assert.deepEqual(mentionNames('hi @alice and @bob, @alice'), ['alice', 'bob'])
  assert.deepEqual(mentionNames('x@alice @alice2 @@alice @ALICE'), ['alice2'])
  assert.deepEqual(mentionNames('@u01 (@u02!)'), ['u01', 'u02'])
  const many = Array.from({ length: 25 }, (_, i) => `@u${String(i).padStart(2, '0')}`).join(' ')
  assert.equal(mentionNames(many).length, LIMITS.mentionsMax)
})

test('parseAddress', () => {
  assert.deepEqual(parseAddress('127.0.0.1:7474'), { host: '127.0.0.1', port: 7474 })
  assert.deepEqual(parseAddress(' localhost:80 '), { host: 'localhost', port: 80 })
  assert.throws(() => parseAddress(''))
  assert.throws(() => parseAddress('127.0.0.1'))
  assert.throws(() => parseAddress(':7474'))
  assert.throws(() => parseAddress('host:0'))
  assert.throws(() => parseAddress('host:70000'))
  assert.throws(() => parseAddress(undefined))
})

test('isValidUsername', () => {
  assert.equal(isValidUsername('alice'), true)
  assert.equal(isValidUsername('a-b_2'), true)
  assert.equal(isValidUsername('Al'), false)
  assert.equal(isValidUsername('Alice'), false)
  assert.equal(isValidUsername(42), false)
})

test('ChatError carries its code and errorReason formats it', () => {
  assert.equal(errorReason(new ChatError(ERR.CREDENTIALS, '用户名或密码错误')), 'CREDENTIALS 用户名或密码错误')
  assert.equal(errorReason(new Error('plain')), 'plain')
})
