import assert from 'node:assert/strict'
import test from 'node:test'

import { MAX_QUOTE_LENGTH, mediaRefs, normalizeInbound, quoteOf, quotedText, stripBotMention } from '../src/inbound.js'
import { BOT_ID, CDN_URL, OTHER_USER_ID, USER_ID, attachment, dmMessage, guildMessage, replyMessage } from './helpers.js'

const MENTION = `<@${BOT_ID}>`
const isHighSurrogate = (char: string): boolean => {
  const code = char.charCodeAt(0)
  return code >= 0xd800 && code <= 0xdbff
}

test('a DM is addressed by default: its content is the body, untouched', () => {
  const inbound = normalizeInbound(dmMessage({ content: `  hi ${MENTION} there  ` }), BOT_ID)
  assert.deepEqual(inbound, {
    messageId: 'm1',
    channelId: 'dm-100000000000000002',
    senderId: USER_ID,
    direct: true,
    body: `hi ${MENTION} there`,
    media: [],
    quote: null,
  })
})

test('a guild message counts only when the mentions array contains the bot', () => {
  assert.equal(normalizeInbound(guildMessage(), BOT_ID)?.body, 'hello')
  // The mention text without the metadata is not a mention.
  const textOnly = guildMessage({ mentions: [{ id: OTHER_USER_ID }] })
  assert.equal(normalizeInbound(textOnly, BOT_ID), null)
  // Replying to the bot without @-ing it is not addressing it.
  const reply = guildMessage({ content: 'again', mentions: [], message: { type: 19, message_reference: { message_id: 'x' } } })
  assert.equal(normalizeInbound(reply, BOT_ID), null)
  // @everyone and role mentions do not count either.
  const everyone = guildMessage({ content: '@everyone hi', mentions: [], message: { mention_everyone: true, mention_roles: ['1'] } })
  assert.equal(normalizeInbound(everyone, BOT_ID), null)
  // A mention of the bot among others is enough.
  const mixed = guildMessage({ mentions: [{ id: OTHER_USER_ID }, { id: BOT_ID }] })
  assert.equal(normalizeInbound(mixed, BOT_ID)?.body, 'hello')
})

test('messages that are not user text are dropped', () => {
  assert.equal(normalizeInbound(null, BOT_ID), null)
  assert.equal(normalizeInbound('text', BOT_ID), null)
  assert.equal(normalizeInbound({ id: '1', channel_id: '2' }, BOT_ID), null) // no author
  // System messages, slash-command responses and context-menu responses.
  for (const type of [1, 7, 8, 20, 23, undefined]) {
    assert.equal(normalizeInbound(dmMessage({ message: { type } }), BOT_ID), null, `type ${String(type)}`)
  }
  // The bot itself, other bots (ephemeral interaction responses included: their
  // author is the bot) and webhooks are not user input.
  assert.equal(normalizeInbound(dmMessage({ userId: BOT_ID }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { author: { id: '5', bot: true } } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { webhook_id: '9' } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { webhook_id: null } }), BOT_ID)?.body, 'hello')
  // Nothing to say: stickers or embeds only, a bare @bot, or no content field.
  assert.equal(normalizeInbound(guildMessage({ content: MENTION }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ message: { content: undefined } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ content: '', message: { sticker_items: [{ id: 's', name: 'x', format_type: 1 }] } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ content: '', message: { embeds: [{ type: 'rich', title: 'link preview' }] } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ content: '', message: { attachments: [{ filename: 'x.png' }] } }), BOT_ID), null) // no url
})

test('thread starter messages (type 21) and replies (type 19) are accepted', () => {
  assert.equal(normalizeInbound(guildMessage({ message: { type: 21 } }), BOT_ID)?.body, 'hello')
  assert.equal(normalizeInbound(replyMessage(), BOT_ID)?.body, 'answer')
})

test('a bare @bot with a quote is input with an empty body; a blank quote does not count, quoted media does', () => {
  const quoted = normalizeInbound(guildMessage({ content: MENTION, message: { referenced_message: { content: 'q' } } }), BOT_ID)
  assert.equal(quoted?.body, '')
  assert.equal(quoted?.quote?.text, 'q')
  assert.equal(normalizeInbound(guildMessage({ content: MENTION, message: { referenced_message: { content: ' \n\u2005' } } }), BOT_ID), null)
  const media = normalizeInbound(guildMessage({ content: MENTION, message: { referenced_message: { content: '', attachments: [attachment()] } } }), BOT_ID)
  assert.equal(media?.body, '')
  assert.equal(media?.quote?.media.length, 1)
})

test('stripBotMention removes every bot mention and keeps other users and spacing', () => {
  assert.equal(stripBotMention(`${MENTION} hi`, BOT_ID), ' hi')
  assert.equal(stripBotMention(`hey ${MENTION} please`, BOT_ID), 'hey  please')
  assert.equal(stripBotMention(`<@!${BOT_ID}> hi`, BOT_ID), ' hi') // deprecated form
  assert.equal(stripBotMention(`${MENTION}a<@!${BOT_ID}>b${MENTION}`, BOT_ID), 'ab')
  assert.equal(stripBotMention(`hi ${MENTION} <@${OTHER_USER_ID}>`, BOT_ID), `hi  <@${OTHER_USER_ID}>`)
  assert.equal(stripBotMention(`<@${BOT_ID}0>`, BOT_ID), `<@${BOT_ID}0>`) // a different id sharing the prefix
})

test('quotedText is the quoted text raw (the core adds "> ")', () => {
  assert.equal(quotedText({ content: 'one\n two\r\nthree\r\n' }), 'one\n two\nthree')
  assert.equal(quotedText({ content: 'a\n\n\nb\n\n' }), 'a\n\n\nb') // inner blank lines stay, trailing ones go
  assert.equal(quotedText({ content: ' \n ' }), '')
  assert.equal(quotedText({ content: '' }), '')
  assert.equal(quotedText(null), '')
  assert.equal(quotedText({ content: 5 }), '')
  assert.equal(quotedText({}), '')
})

test('quotedText truncates long quotes without splitting a surrogate pair', () => {
  assert.equal(quotedText({ content: 'x'.repeat(MAX_QUOTE_LENGTH) }), 'x'.repeat(MAX_QUOTE_LENGTH))

  const text = quotedText({ content: '😀'.repeat(700) }) // 1400 code units
  assert.ok(text.endsWith('…'))
  assert.ok(text.length <= MAX_QUOTE_LENGTH)
  assert.equal(isHighSurrogate(text.at(-2)!), false, 'no lone surrogate before the ellipsis')

  const ascii = quotedText({ content: 'x'.repeat(MAX_QUOTE_LENGTH + 1) })
  assert.equal(ascii, `${'x'.repeat(MAX_QUOTE_LENGTH - 1)}…`)

  const exact = quotedText({ content: 'ab'.repeat(499) + '😀' }) // 1000 code units exactly
  assert.equal(exact, `${'ab'.repeat(499)}😀`)
})

test('a reply carries the quoted text as its own quote; the quote keeps its own mentions', () => {
  const inbound = normalizeInbound(replyMessage({ quoted: `${MENTION} earlier\nsecond line`, content: 'now' }), BOT_ID)
  assert.equal(inbound?.quote?.text, `${MENTION} earlier\nsecond line`)
  assert.equal(inbound?.body, 'now')
  // In a guild the body loses the bot mention, the quote does not.
  const guild = normalizeInbound(
    replyMessage({
      content: `${MENTION} now`,
      quoted: `${MENTION} earlier`,
      message: { guild_id: '600', mentions: [{ id: BOT_ID }] },
    }),
    BOT_ID,
  )
  assert.equal(guild?.body, 'now')
  assert.equal(guild?.quote?.text, `${MENTION} earlier`)
  assert.equal(guild?.direct, false)
})

test('a reply without usable quoted content has no quote', () => {
  assert.equal(normalizeInbound(replyMessage({ referenced: null }), BOT_ID)?.quote, null) // deleted
  assert.equal(normalizeInbound(replyMessage({ message: { referenced_message: undefined } }), BOT_ID)?.quote, null) // not fetched
  assert.equal(normalizeInbound(replyMessage({ referenced: { content: '', attachments: [{}] } }), BOT_ID)?.quote, null) // no text, no usable attachment
  assert.equal(normalizeInbound(replyMessage({ referenced: 'garbage' }), BOT_ID)?.quote, null)
})

test('mediaRefs maps attachments in order: image/* → image, audio/* and video/* → notices, the rest → file', () => {
  assert.deepEqual(
    mediaRefs([
      attachment(),
      attachment({ content_type: 'image/jpeg; charset=utf-8', filename: 'photo.JPG' }),
      attachment({ content_type: undefined, filename: 'no-mime.png' }),
      attachment({ content_type: 'application/pdf', filename: 'doc.pdf' }),
      attachment({ filename: undefined }),
      attachment({ filename: undefined, content_type: 'application/octet-stream' }),
      attachment({ content_type: 'video/mp4', filename: 'clip.mp4' }),
      attachment({ content_type: 'audio/ogg', filename: 'voice-message.ogg', duration_secs: 1.5 }),
      attachment({ content_type: 'IMAGE/WEBP', filename: 'upper' }),
    ]),
    [
      { kind: 'image', url: CDN_URL, name: 'x.png', mediaType: 'image/png' },
      { kind: 'image', url: CDN_URL, name: 'photo.JPG', mediaType: 'image/jpeg' },
      { kind: 'file', url: CDN_URL, name: 'no-mime.png' },
      { kind: 'file', url: CDN_URL, name: 'doc.pdf' },
      { kind: 'image', url: CDN_URL, mediaType: 'image/png' },
      { kind: 'file', url: CDN_URL, name: 'file' },
      { kind: 'video' },
      { kind: 'voice' },
      { kind: 'image', url: CDN_URL, name: 'upper', mediaType: 'image/webp' },
    ],
  )
})

test('mediaRefs skips entries without a usable url and treats a non-array as empty', () => {
  assert.deepEqual(mediaRefs([{ filename: 'x.png' }, { url: '' }, { url: 7 }, null, 'x', attachment()]), [
    { kind: 'image', url: CDN_URL, name: 'x.png', mediaType: 'image/png' },
  ])
  for (const value of [undefined, null, 'x', {}, 3]) assert.deepEqual(mediaRefs(value), [], String(value))
})

test('a message without text but with attachments is input; voice and video count too, stickers and embeds do not', () => {
  const image = normalizeInbound(dmMessage({ content: '', message: { attachments: [attachment()] } }), BOT_ID)
  assert.equal(image?.body, '')
  assert.deepEqual(image?.media, [{ kind: 'image', url: CDN_URL, name: 'x.png', mediaType: 'image/png' }])

  const voice = normalizeInbound(dmMessage({ content: '', message: { flags: 8192, attachments: [attachment({ content_type: 'audio/ogg' })] } }), BOT_ID)
  assert.deepEqual(voice?.media, [{ kind: 'voice' }])
  const video = normalizeInbound(dmMessage({ content: '', message: { attachments: [attachment({ content_type: 'video/mp4' })] } }), BOT_ID)
  assert.deepEqual(video?.media, [{ kind: 'video' }])

  // Stickers and embeds are not attachments: a message carrying only them is dropped.
  assert.equal(normalizeInbound(dmMessage({ content: '', message: { sticker_items: [{ id: 's' }], attachments: [] } }), BOT_ID), null)
  assert.equal(normalizeInbound(dmMessage({ content: '', message: { embeds: [{ url: 'https://x' }], attachments: [] } }), BOT_ID), null)
  // Text with a video attachment keeps the text and carries the notice after it.
  const mixed = normalizeInbound(dmMessage({ content: 'look', message: { attachments: [attachment({ content_type: 'video/mp4' })] } }), BOT_ID)
  assert.equal(mixed?.body, 'look')
  assert.deepEqual(mixed?.media, [{ kind: 'video' }])
})

test('the command is recognised by its body even when the message carries an attachment', () => {
  const inbound = normalizeInbound(guildMessage({ content: `${MENTION} /set-window-here`, message: { attachments: [attachment()] } }), BOT_ID)
  assert.equal(inbound?.body, '/set-window-here')
  assert.deepEqual(inbound?.media, [{ kind: 'image', url: CDN_URL, name: 'x.png', mediaType: 'image/png' }])
})

test('quoteOf: text and attachments both count, neither usable means no quote', () => {
  assert.deepEqual(quoteOf({ content: 'q', attachments: [attachment()] }), { text: 'q', media: [{ kind: 'image', url: CDN_URL, name: 'x.png', mediaType: 'image/png' }] })
  assert.deepEqual(quoteOf({ content: '', attachments: [attachment({ content_type: 'application/pdf', filename: 'd.pdf' })] }), {
    text: '',
    media: [{ kind: 'file', url: CDN_URL, name: 'd.pdf' }],
  })
  assert.deepEqual(quoteOf({ content: 'only text' }), { text: 'only text', media: [] })
  // Voice and video in a quote are notices too, like in the body.
  assert.deepEqual(quoteOf({ content: '', attachments: [attachment({ content_type: 'video/mp4' })] }), { text: '', media: [{ kind: 'video' }] })
  assert.equal(quoteOf({ content: '', attachments: [attachment({ content_type: 'video/mp4' })] })?.text, '')
  // Long quotes are capped; the attachments stay.
  const long = quoteOf({ content: 'q'.repeat(5000), attachments: [attachment()] })
  assert.equal(long?.text, `${'q'.repeat(MAX_QUOTE_LENGTH - 1)}…`)
  assert.equal(long?.media.length, 1)

  for (const value of [null, undefined, 'garbage', {}, { content: '', attachments: [{}] }, { content: ' \n ', attachments: [] }]) {
    assert.equal(quoteOf(value), null, String(value))
  }
  // normalizeInbound passes the snapshot through unchanged (no @bot stripping in the quote).
  const inbound = normalizeInbound(replyMessage({ quoted: `${MENTION} hi`, referenced: { content: `${MENTION} hi`, attachments: [attachment()] } }), BOT_ID)
  assert.deepEqual(inbound?.quote, { text: `${MENTION} hi`, media: [{ kind: 'image', url: CDN_URL, name: 'x.png', mediaType: 'image/png' }] })
})

test('snowflake ids may arrive as safe integers', () => {
  const inbound = normalizeInbound({ id: 1, channel_id: 2, author: { id: 3 }, content: 'hi', type: 0 }, BOT_ID)
  assert.deepEqual(
    inbound && { messageId: inbound.messageId, channelId: inbound.channelId, senderId: inbound.senderId },
    { messageId: '1', channelId: '2', senderId: '3' },
  )
})
