import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createSeenStore,
  isAllowedSender,
  msgidOf,
  normalizeInbound,
  stripLeadingMention,
} from '../src/inbound.mjs'

function body(overrides = {}) {
  return {
    msgid: 'm1',
    chattype: 'single',
    from: { userid: 'user-1' },
    msgtype: 'text',
    text: { content: 'hello' },
    ...overrides,
  }
}

function frame(overrides = {}) {
  return { cmd: 'aibot_msg_callback', body: body(overrides) }
}

test('inbound: single text normalizes fields and output target', () => {
  const result = normalizeInbound(frame())
  assert.deepEqual(result, {
    msgid: 'm1',
    senderId: 'user-1',
    chatId: 'user-1',
    chatType: 'single',
    body: 'hello',
    text: 'hello',
  })
})

test('inbound: group text strips one leading mention and uses chatid', () => {
  const result = normalizeInbound(frame({
    chattype: 'group',
    chatid: 'group-1',
    text: { content: '  @机器人 \t hello @alice  ' },
  }))
  assert.equal(result.chatId, 'group-1')
  assert.equal(result.body, 'hello @alice')
  assert.equal(result.text, 'hello @alice')
})

test('inbound: malformed or unsupported frames return null', () => {
  const cases = [
    null,
    [],
    { cmd: 'aibot_event_callback', body: body() },
    frame({ chattype: 'other' }),
    frame({ from: {} }),
    frame({ msgid: '   ' }),
    frame({ msgtype: 'image', text: undefined, image: { url: 'x' } }),
    frame({ text: { content: '   ' } }),
    frame({ chattype: 'group', chatid: undefined }),
    frame({ chattype: 'group', text: { content: '@机器人' } }),
  ]
  for (const value of cases) assert.equal(normalizeInbound(value), null)
})

test('inbound: mixed text joins text items and ignores images', () => {
  const result = normalizeInbound(frame({
    msgtype: 'mixed',
    text: undefined,
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: 'first' } },
        { msgtype: 'image', image: { url: 'x' } },
        { msgtype: 'text', text: { content: 'second' } },
      ],
    },
  }))
  assert.equal(result.text, 'first\nsecond')

  const imageOnly = normalizeInbound(frame({
    msgtype: 'mixed',
    text: undefined,
    mixed: { msg_item: [{ msgtype: 'image', image: { url: 'x' } }] },
  }))
  assert.equal(imageOnly, null)
})

test('inbound: group mention heuristic keeps a mid-body @ and records first-token limitation', () => {
  assert.equal(normalizeInbound(frame({
    chattype: 'group',
    chatid: 'g1',
    text: { content: '@机器人 hello @alice' },
  })).text, 'hello @alice')

  // Known heuristic limitation: the first token is treated as the bot mention.
  assert.equal(normalizeInbound(frame({
    chattype: 'group',
    chatid: 'g1',
    text: { content: '@alice @机器人 hello' },
  })).text, '@机器人 hello')
})

test('inbound: quote text/mixed becomes a > block before the body', () => {
  const result = normalizeInbound(frame({
    text: { content: 'body' },
    quote: {
      msgtype: 'text',
      text: { content: 'quoted line 1\r\nquoted line 2\n\n' },
    },
  }))
  assert.equal(result.text, '> quoted line 1\n> quoted line 2\nbody')
  // The command-matching body never contains the assembled quote block.
  assert.equal(result.body, 'body')

  const mixed = normalizeInbound(frame({
    text: { content: 'body' },
    quote: {
      msgtype: 'mixed',
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: 'a' } },
          { msgtype: 'image', image: { url: 'x' } },
          { msgtype: 'text', text: { content: 'b' } },
        ],
      },
    },
  }))
  assert.equal(mixed.text, '> a\n> b\nbody')
})

test('inbound: media/voice quotes are omitted', () => {
  for (const quote of [
    { msgtype: 'image', image: { url: 'x' } },
    { msgtype: 'file', file: { url: 'x' } },
    { msgtype: 'voice', voice: { content: 'ignored' } },
  ]) {
    const result = normalizeInbound(frame({ text: { content: 'body' }, quote }))
    assert.equal(result.text, 'body')
  }
})

test('inbound: body @ is stripped before quote, quote @ is preserved', () => {
  const result = normalizeInbound(frame({
    chattype: 'group',
    chatid: 'g1',
    text: { content: '@机器人 回答这个问题' },
    quote: { msgtype: 'text', text: { content: '@alice 引用内容' } },
  }))
  assert.equal(result.text, '> @alice 引用内容\n回答这个问题')
  assert.equal(result.body, '回答这个问题')
})

test('inbound: quote-only message is dropped', () => {
  const result = normalizeInbound(frame({
    chattype: 'group',
    chatid: 'g1',
    text: { content: '@机器人' },
    quote: { msgtype: 'text', text: { content: 'quoted' } },
  }))
  assert.equal(result, null)
})

test('inbound: allowlist and msgid helpers', () => {
  assert.equal(isAllowedSender('u1', []), true)
  assert.equal(isAllowedSender('u1', ['u1']), true)
  assert.equal(isAllowedSender('u1', ['u2']), false)
  assert.equal(isAllowedSender('U1', ['u1']), false)
  assert.equal(msgidOf(frame()), 'm1')
  assert.equal(msgidOf(frame({ msgid: '  ' })), null)
})

test('inbound: seen store LRU and duplicate behavior', () => {
  const seen = createSeenStore(2)
  assert.equal(seen.remember('a'), true)
  assert.equal(seen.remember('a'), false)
  assert.equal(seen.remember('b'), true)
  assert.equal(seen.size, 2)
  assert.equal(seen.remember('c'), true)
  assert.equal(seen.size, 2)
  assert.equal(seen.has('a'), false)
  assert.equal(seen.remember('a'), true)
  seen.clear()
  assert.equal(seen.size, 0)
  assert.throws(() => createSeenStore(0), TypeError)
  assert.throws(() => createSeenStore(1.5), TypeError)
})

test('inbound: stripLeadingMention boundaries', () => {
  assert.equal(stripLeadingMention('@bot hello'), 'hello')
  assert.equal(stripLeadingMention('  @bot\thello  '), 'hello')
  assert.equal(stripLeadingMention('@bot'), '')
  assert.equal(stripLeadingMention('hello @bot'), 'hello @bot')
  assert.equal(stripLeadingMention('@alice @bot hi'), '@bot hi')
})
