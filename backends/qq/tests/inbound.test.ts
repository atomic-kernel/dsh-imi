import assert from 'node:assert/strict'
import test from 'node:test'

import { parseInbound, sameChat, type QqMessage } from '../src/inbound.js'

import { c2c, group } from './helpers.js'

function quoted(content: string): QqMessage['msgElements'] {
  return [{ message_type: 103, content }]
}

/** The text an input message carries; fails the test if the message is not input. */
function textOf(msg: QqMessage): string {
  const parsed = parseInbound(msg, [])
  assert.equal(parsed.action, 'input')
  return parsed.text
}

test('inbound: a private message is input, addressed by its sender', () => {
  const parsed = parseInbound(c2c({ content: '  帮我看看\n这段代码  ' }), [])
  assert.deepEqual(parsed, {
    action: 'input',
    chat: { scope: 'c2c', targetId: 'user-1' },
    msgId: 'm-1',
    sender: 'user-1',
    text: '帮我看看\n这段代码',
  })
})

test('inbound: a group @-message is input, addressed by the group; other mentions stay', () => {
  const parsed = parseInbound(group({ content: ' <@other-user> 帮我看看 ' }), [])
  assert.equal(parsed.action, 'input')
  assert.deepEqual(parsed.chat, { scope: 'group', targetId: 'group-1' })
  assert.equal(parsed.sender, 'user-1')
  assert.equal(parsed.text, '<@other-user> 帮我看看')
})

test('inbound: messages from a bot, non-target events and incomplete messages are ignored', () => {
  assert.deepEqual(parseInbound(c2c({ author: { id: 'bot-9', isBot: true } }), []), { action: 'ignore', reason: 'bot' })
  assert.deepEqual(parseInbound(c2c({ kind: 'guild' }), []), { action: 'ignore', reason: 'unsupported' })
  assert.deepEqual(parseInbound(group({ rawEventType: 'GROUP_MESSAGE_CREATE' }), []), { action: 'ignore', reason: 'full-mode' })
  assert.deepEqual(parseInbound(c2c({ messageId: '' }), []), { action: 'ignore', reason: 'missing-fields' })
  assert.deepEqual(parseInbound(c2c({ author: undefined }), []), { action: 'ignore', reason: 'missing-fields' })
  assert.deepEqual(parseInbound(group({ groupOpenid: undefined }), []), { action: 'ignore', reason: 'missing-fields' })
})

test('inbound: senders outside allowedUsers are ignored and reported', () => {
  const parsed = parseInbound(c2c({ author: { id: 'user-2', isBot: false } }), ['user-1'])
  assert.deepEqual(parsed, { action: 'ignore', reason: 'not-allowed', sender: 'user-2' })
  assert.equal(parseInbound(c2c(), ['user-1']).action, 'input')
  assert.equal(parseInbound(c2c(), []).action, 'input')
})

test('inbound: messages without text are ignored (attachments only, whitespace only)', () => {
  assert.deepEqual(parseInbound(c2c({ content: '' }), []), { action: 'ignore', reason: 'empty' })
  assert.deepEqual(parseInbound(c2c({ content: ' \n ' }), []), { action: 'ignore', reason: 'empty' })
  assert.deepEqual(parseInbound(c2c({ content: undefined }), []), { action: 'ignore', reason: 'empty' })
})

test('inbound: only the exact /set-window-here body is the command', () => {
  const command = parseInbound(c2c({ content: '  /set-window-here\n' }), [])
  assert.deepEqual(command, { action: 'command', chat: { scope: 'c2c', targetId: 'user-1' }, msgId: 'm-1' })
  const groupCommand = parseInbound(group({ content: ' /set-window-here ' }), [])
  assert.deepEqual(groupCommand, { action: 'command', chat: { scope: 'group', targetId: 'group-1' }, msgId: 'gm-1' })

  for (const body of ['/set-window-here now', '/set-window-here\nsecond line', '/SET-WINDOW-HERE', 'please /set-window-here']) {
    const parsed = parseInbound(c2c({ content: body }), [])
    assert.equal(parsed.action, 'input', body)
    if (parsed.action === 'input') assert.equal(parsed.text, body)
  }
})

test('inbound: a quoted reply becomes a "> " block in front of the body', () => {
  const parsed = parseInbound(c2c({ content: '这个建议很有帮助', refMsgIdx: 'REF-a', msgElements: quoted('每天坚持阅读半小时\n一个月后你会发现自己的变化') }), [])
  assert.equal(parsed.action, 'input')
  if (parsed.action !== 'input') return
  assert.equal(parsed.text, '> 每天坚持阅读半小时\n> 一个月后你会发现自己的变化\n这个建议很有帮助')
})

test('inbound: the quote block keeps every line prefixed and leaves mentions in the quote alone', () => {
  const parsed = parseInbound(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: quoted('first\n\n<@bot-1> third\r\nfourth') }), [])
  if (parsed.action !== 'input') throw new Error(`expected input, got ${parsed.action}`)
  assert.equal(parsed.text, '> first\n> \n> <@bot-1> third\n> fourth\nok')
  assert.ok(parsed.text.split('\n').every((line, index) => index === parsed.text.split('\n').length - 1 || line.startsWith('> ')))
})

test('inbound: the quoted text is the message_type 103 element, else the first element', () => {
  const elements = [
    { message_type: 1, content: 'not the quote' },
    { message_type: 103, content: 'the quote' },
    { message_type: 103, content: 'another quote' },
  ]
  assert.equal(textOf(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: elements })), '> the quote\nok')
  assert.equal(textOf(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: [{ message_type: 102, content: 'forward dump' }] })), '> forward dump\nok')
})

test('inbound: a missing or text-less quote leaves just the body', () => {
  const bodies: Partial<QqMessage>[] = [
    { msgElements: quoted('should not be used without refMsgIdx') },
    { refMsgIdx: 'REF-a' },
    { refMsgIdx: 'REF-a', msgElements: [] },
    { refMsgIdx: 'REF-a', msgElements: [{ message_type: 103 }] },
    { refMsgIdx: 'REF-a', msgElements: [{ message_type: 103, content: '   ' }] },
  ]
  for (const body of bodies) {
    assert.equal(textOf(c2c({ content: 'ok', ...body })), 'ok', JSON.stringify(body))
  }
})

test('inbound: a long quote is cut to 2000 code units without splitting a surrogate pair', () => {
  // The 2000-unit cut would fall between the surrogate pair of the emoji.
  const long = `${'字'.repeat(1998)}😀tail`
  const parsed = parseInbound(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: quoted(long) }), [])
  if (parsed.action !== 'input') throw new Error(`expected input, got ${parsed.action}`)
  const [quotedLine, body] = parsed.text.split('\n')
  assert.equal(body, 'ok')
  assert.equal(quotedLine, `> ${'字'.repeat(1998)}…`)
  assert.equal(quotedLine!.length, 2 + 1999)
})

test('inbound: sameChat compares scope and target', () => {
  assert.equal(sameChat({ scope: 'c2c', targetId: 'a' }, { scope: 'c2c', targetId: 'a' }), true)
  assert.equal(sameChat({ scope: 'c2c', targetId: 'a' }, { scope: 'group', targetId: 'a' }), false)
  assert.equal(sameChat({ scope: 'c2c', targetId: 'a' }, { scope: 'c2c', targetId: 'b' }), false)
})
