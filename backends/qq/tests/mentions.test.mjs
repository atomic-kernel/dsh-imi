import test from 'node:test'
import assert from 'node:assert/strict'

import {
  collectBotIds,
  collectOtherBotIds,
  collectReadyBotIds,
  isAddressed,
  stripBotMentions,
} from '../src/mentions.mjs'

const BOT = 'bot-1'

test('mentions: c2c is always addressed, literal @bot is not a group mention', () => {
  assert.equal(isAddressed({ kind: 'c2c', content: 'hi' }, [BOT]), true)
  assert.equal(isAddressed({ kind: 'group', content: '@bot hi', mentions: [] }, [BOT]), false)
  assert.equal(isAddressed({ kind: 'guild', content: `<@!${BOT}> hi` }, [BOT]), false)
})

test('mentions: three group addressed signals', () => {
  assert.equal(
    isAddressed({ kind: 'group', rawEventType: 'GROUP_AT_MESSAGE_CREATE', content: 'hi' }, [BOT]),
    true,
  )
  assert.equal(
    isAddressed(
      {
        kind: 'group',
        rawEventType: 'GROUP_MESSAGE_CREATE',
        content: 'hi',
        mentions: [{ id: BOT, is_you: true }],
      },
      [BOT],
    ),
    true,
  )
  assert.equal(
    isAddressed(
      { kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', content: `<@!${BOT}> hi`, mentions: [] },
      [BOT],
    ),
    true,
  )
  assert.equal(
    isAddressed(
      { kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', content: `<@!other> hi`, mentions: [] },
      [BOT],
    ),
    false,
  )
  assert.equal(
    isAddressed(
      { kind: 'group', rawEventType: 'GROUP_MESSAGE_CREATE', content: 'raw only', raw: { content: `<@!${BOT}> hi` } },
      [BOT],
    ),
    true,
  )
})

test('mentions: collect self and other-bot ids separately, plus ready payload', () => {
  const message = {
    mentions: [
      { id: 'bot-a', is_you: true },
      { user_openid: 'bot-b', bot: true },
      { id: 'user-c' },
      { member_openid: 'bot-d', is_you: true },
    ],
  }
  assert.deepEqual(collectBotIds(message), ['bot-a', 'bot-d'])
  assert.deepEqual(collectOtherBotIds(message), ['bot-b'])
  const ids = new Set()
  collectReadyBotIds({ user: { id: 'bot-ready' } }, ids)
  collectReadyBotIds({ user: { user_openid: 'bot-resumed' } }, ids)
  assert.deepEqual([...ids], ['bot-ready', 'bot-resumed'])
})

test('mentions: strip all bot tokens, keep other users and literal @text', () => {
  const content = `<@!bot-1> 你好 <@!user-9>，再看 <@bot-2> 和 @bot-1`
  const stripped = stripBotMentions(content, ['bot-1', 'bot-2'])
  assert.equal(stripped.includes('<@!bot-1>'), false)
  assert.equal(stripped.includes('<@bot-2>'), false)
  assert.ok(stripped.includes('<@!user-9>'))
  assert.ok(stripped.includes('@bot-1'))
  assert.ok(stripped.includes('你好'))
})

test('mentions: strip is a no-op without known bot ids or non-string content', () => {
  assert.equal(stripBotMentions('hello', []), 'hello')
  assert.equal(stripBotMentions('hello', new Set()), 'hello')
  assert.equal(stripBotMentions(123, ['bot']), '')
})

test('mentions: other user token boundary is not mistaken for the bot', () => {
  const stripped = stripBotMentions('<@!bot-10> <@!bot-1> x', ['bot-1'])
  assert.equal(stripped, '<@!bot-10>  x')
})

test('mentions: another bot mention never makes a group message addressed', () => {
  const message = {
    kind: 'group',
    rawEventType: 'GROUP_MESSAGE_CREATE',
    content: '<@!bot-2> hi',
    mentions: [{ id: 'bot-2', bot: true }],
  }
  assert.equal(isAddressed(message, ['bot-1']), false)
  assert.deepEqual(collectOtherBotIds(message), ['bot-2'])
})
