import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decodeSlackText,
  normalizeInbound,
  stripBotMention,
} from '../src/inbound.mjs'

const BOT = 'UBOT'

function event(overrides = {}) {
  return {
    type: 'message',
    channel: 'D123',
    user: 'U123',
    ts: '100.001',
    text: 'hi',
    channel_type: 'im',
    ...overrides,
  }
}

function payload(eventOverrides = {}, payloadOverrides = {}) {
  return {
    type: 'event_callback',
    event_id: 'Ev123',
    event: event(eventOverrides),
    ...payloadOverrides,
  }
}

function normalize(p, options = {}) {
  return normalizeInbound(p, { botUserId: BOT, allowedUsers: [], ...options })
}

test('inbound: HTML entity decoder uses the safe order', () => {
  assert.equal(decodeSlackText('a &lt; b &gt; c &amp; d'), 'a < b > c & d')
  assert.equal(decodeSlackText('&amp;lt;'), '&lt;')
  assert.equal(decodeSlackText('&lt;@UBOT&gt;'), '<@UBOT>')
  assert.equal(decodeSlackText(undefined), '')
})

test('inbound: stripBotMention covers plain and named forms', () => {
  assert.equal(stripBotMention('<@UBOT> hi', BOT), ' hi')
  assert.equal(stripBotMention('<@UBOT|dsh> hi', BOT), ' hi')
  assert.equal(stripBotMention('<@ubot> hi', BOT), ' hi')
  assert.equal(stripBotMention('<@UOTHER> hi', BOT), '<@UOTHER> hi')
})

test('inbound: DM accepts and keeps bot mentions exactly', () => {
  const result = normalize(payload({ text: '<@UBOT> hi' }))
  assert.ok(result)
  assert.equal(result.direct, true)
  assert.equal(result.text, '<@UBOT> hi')
  assert.equal(result.threadTs, null)
  assert.equal(result.channelId, 'D123')
  assert.equal(result.senderId, 'U123')
  assert.equal(result.eventId, 'Ev123')
})

test('inbound: DM containing only a bot mention still enters core', () => {
  const result = normalize(payload({ text: '<@UBOT>' }))
  assert.ok(result)
  assert.equal(result.text, '<@UBOT>')
})

test('inbound: DM named mention and decoded mention are preserved', () => {
  assert.equal(normalize(payload({ text: '<@UBOT|dsh> hi' })).text, '<@UBOT|dsh> hi')
  assert.equal(normalize(payload({ text: '&lt;@UBOT&gt;' })).text, '<@UBOT>')
})

test('inbound: DM thread keeps thread_ts', () => {
  const result = normalize(payload({ thread_ts: '99.001' }))
  assert.equal(result.threadTs, '99.001')
})

test('inbound: app_mention strips bot mentions and roots at ts', () => {
  const root = normalize(payload({
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C123',
    text: '<@UBOT> hello',
  }))
  assert.ok(root)
  assert.equal(root.direct, false)
  assert.equal(root.text, 'hello')
  assert.equal(root.threadTs, '100.001')

  const threaded = normalize(payload({
    type: 'app_mention',
    channel_type: undefined,
    channel: 'C123',
    thread_ts: '99.001',
    text: '<@UBOT> hello',
  }))
  assert.equal(threaded.threadTs, '99.001')
})

test('inbound: app_mention only mention becomes empty and is dropped', () => {
  assert.equal(normalize(payload({
    type: 'app_mention',
    channel_type: undefined,
    text: '<@UBOT>',
  })), null)
})

test('inbound: app_mention without literal mention text is still accepted', () => {
  const result = normalize(payload({
    type: 'app_mention',
    channel_type: undefined,
    text: 'hello there',
  }))
  assert.ok(result)
  assert.equal(result.text, 'hello there')
})

test('inbound: other user mentions are preserved', () => {
  const result = normalize(payload({
    type: 'app_mention',
    channel_type: undefined,
    text: '<@UBOT> <@UOTHER> hi',
  }))
  assert.equal(result.text, '<@UOTHER> hi')
})

test('inbound: non-im messages and non-event_callback are dropped', () => {
  assert.equal(normalize(payload({ channel_type: 'channel' })), null)
  assert.equal(normalize({ ...payload(), type: 'other' }), null)
  assert.equal(normalize(null), null)
})

test('inbound: missing required fields are dropped', () => {
  assert.equal(normalize({ ...payload(), event_id: '' }), null)
  assert.equal(normalize(payload({ channel: '' })), null)
  assert.equal(normalize(payload({ user: '' })), null)
  assert.equal(normalize(payload({ ts: '' })), null)
})

test('inbound: bot, app and system subtypes are filtered', () => {
  assert.equal(normalize(payload({ bot_id: 'B1' })), null)
  assert.equal(normalize(payload({ app_id: 'A1' })), null)
  assert.equal(normalize(payload({ subtype: 'message_changed' })), null)
  assert.equal(normalize(payload({ subtype: 'channel_join' })), null)
  assert.equal(normalize(payload({ subtype: 'me_message' })), null)
})

test('inbound: file_share and thread_broadcast are real user messages', () => {
  assert.equal(normalize(payload({ subtype: 'file_share', text: 'caption' })).text, 'caption')
  assert.equal(normalize(payload({ subtype: 'thread_broadcast', text: 'broadcast' })).text,
    'broadcast')
})

test('inbound: self and allowedUsers filtering', () => {
  assert.equal(normalize(payload({ user: 'UBOT' })), null)
  assert.equal(normalize(payload({ user: 'ubot' })), null)
  assert.equal(normalize(payload({ user: 'U999' }), { allowedUsers: ['U123'] }), null)
  assert.equal(normalize(payload({ user: 'U123' }), { allowedUsers: ['U123'] }).senderId, 'U123')
})

test('inbound: empty and whitespace text are dropped', () => {
  assert.equal(normalize(payload({ text: '' })), null)
  assert.equal(normalize(payload({ text: '   \n ' })), null)
  assert.equal(normalize(payload({ text: undefined })), null)
})
