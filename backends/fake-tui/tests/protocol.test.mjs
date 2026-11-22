import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ERR,
  LIMITS,
  createLineDecoder,
  encode,
  evt,
  fail,
  isValidUsername,
  ok,
  parseAddress,
  parseMentionNames,
  previewText,
  req,
  resolveMentions,
} from '../src/protocol/index.mjs'

test('frame builders and encode', () => {
  assert.deepEqual(req('r1', 'x', { a: 1 }), { t: 'req', rid: 'r1', type: 'x', data: { a: 1 } })
  assert.deepEqual(req('r1', 'x'), { t: 'req', rid: 'r1', type: 'x' })
  assert.deepEqual(ok('r1', { a: 1 }), { t: 'res', rid: 'r1', ok: true, data: { a: 1 } })
  assert.deepEqual(fail('r1', ERR.BAD_REQUEST, 'bad'), {
    t: 'res', rid: 'r1', ok: false, err: { code: ERR.BAD_REQUEST, message: 'bad' },
  })
  assert.deepEqual(evt('e', { a: 1 }), { t: 'evt', e: 'e', data: { a: 1 } })
  assert.equal(encode({ t: 'res', rid: 'r1', ok: true }), '{"t":"res","rid":"r1","ok":true}\n')
})

test('decoder handles split chunks, multiple frames, blank lines and CRLF', () => {
  const frames = []
  const decoder = createLineDecoder((frame) => frames.push(frame))
  decoder.push('{"t":"r')
  assert.equal(frames.length, 0)
  decoder.push('eq","rid":"1","type":"a"}\r\n\n{"t":"evt","e":"x","data":{}}\n')
  assert.equal(frames.length, 2)
  assert.equal(frames[0].rid, '1')
  assert.equal(frames[1].e, 'x')
})

test('decoder rejects bad JSON and oversized frames', () => {
  assert.throws(() => createLineDecoder(() => {}).push('not json\n'), (error) => error.code === ERR.BAD_FRAME)
  assert.throws(
    () => createLineDecoder(() => {}, 8).push('x'.repeat(20)),
    (error) => error.code === ERR.BAD_FRAME,
  )
  assert.throws(
    () => createLineDecoder(() => {}, 8).push('123456789\n'),
    (error) => error.code === ERR.BAD_FRAME,
  )
})

test('mention parsing, resolution and limits', () => {
  assert.deepEqual(parseMentionNames('hi @alice and @bob, @alice'), ['alice', 'bob'])
  assert.deepEqual(parseMentionNames('x@alice @alice2 @@alice'), ['alice2'])
  const many = Array.from({ length: 25 }, (_, i) => `@u${String(i).padStart(2, '0')}`).join(' ')
  assert.equal(parseMentionNames(many).length, LIMITS.mentionsMax)
  assert.deepEqual(
    resolveMentions('@alice @nobody', [{ id: '1', username: 'alice' }]),
    ['1'],
  )
  assert.equal(isValidUsername('alice'), true)
  assert.equal(isValidUsername('Al'), false)
  assert.equal(isValidUsername('Alice'), false)
})

test('previewText flattens and truncates', () => {
  assert.equal(previewText(' a\n b\t c '), 'a b c')
  const text = 'x'.repeat(80)
  const preview = previewText(text, 10)
  assert.equal(preview.length, 10)
  assert.ok(preview.endsWith('…'))
})

test('parseAddress', () => {
  assert.deepEqual(parseAddress('127.0.0.1:7474'), { host: '127.0.0.1', port: 7474 })
  assert.deepEqual(parseAddress(' localhost:80 '), { host: 'localhost', port: 80 })
  assert.throws(() => parseAddress(''))
  assert.throws(() => parseAddress('127.0.0.1'))
  assert.throws(() => parseAddress(':7474'))
  assert.throws(() => parseAddress('host:0'))
  assert.throws(() => parseAddress('host:70000'))
})
