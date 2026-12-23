import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isAllowed,
  isConversation,
  isDirectMessage,
  isGroupMessage,
  quotedText,
  stripMention,
} from '../src/inbound.js'
import { directEvent, groupMessage } from './helpers.js'

test('stripMention removes every real @bot token and nothing else', () => {
  assert.equal(stripMention('@dshbot /help', 'dshbot'), ' /help')
  assert.equal(stripMention('@dshbot 你好 @alice，再看下 @dshbot', 'dshbot'), ' 你好 @alice，再看下 ')
  // Token boundaries follow the server's mention rule.
  assert.equal(stripMention('@dshbot2 foo@dshbot @dshbot ok', 'dshbot'), '@dshbot2 foo@dshbot  ok')
  assert.equal(stripMention('plain text', 'dshbot'), 'plain text')
})

test('quotedText normalises newlines and is empty without a quote (the core adds "> ")', () => {
  assert.equal(quotedText('one'), 'one')
  assert.equal(quotedText('line 1\nline 2\n'), 'line 1\nline 2\n')
  assert.equal(quotedText('a\r\nb'), 'a\nb')
  // Blank is '' too (judged like the body); real text keeps its surrounding whitespace.
  assert.equal(quotedText('  \n'), '')
  assert.equal(quotedText(' q '), ' q ')
  assert.equal(quotedText(''), '')
  assert.equal(quotedText(null), '')
  assert.equal(quotedText(undefined), '')
})

test('isAllowed: an empty list allows everyone', () => {
  assert.equal(isAllowed([], 'anyone'), true)
  assert.equal(isAllowed(['alice'], 'alice'), true)
  assert.equal(isAllowed(['alice'], 'bob'), false)
  assert.equal(isAllowed(['alice'], undefined), false)
})

test('validators tell group messages, direct messages and conversations apart', () => {
  assert.equal(isGroupMessage(groupMessage()), true)
  assert.equal(isGroupMessage(groupMessage({ mentions: 'bot-1' as unknown as string[] })), false)
  assert.equal(isGroupMessage(groupMessage({ mentions: [7] as unknown as string[] })), false)
  assert.equal(isGroupMessage(directEvent().message), false) // a DM has no groupId / mentions
  assert.equal(isDirectMessage(directEvent().message), true)
  assert.equal(isDirectMessage(groupMessage()), false) // a group message has no conversationId
  assert.equal(isDirectMessage({ ...directEvent().message, text: 5 }), false)
  assert.equal(isConversation(directEvent().conversation), true)
  assert.equal(isConversation({ peer: {} }), false)
  assert.equal(isGroupMessage(null), false)
  assert.equal(isDirectMessage('x'), false)
})
