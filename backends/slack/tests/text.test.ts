import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeSlackText, fileRefsOf, neutralizeMentions, normalizeInbound, stripBotMention } from '../src/text.js'
import { BOT_USER_ID, dm, mention } from './helpers.js'

test('text: a DM becomes inbound text with no thread', () => {
  const inbound = normalizeInbound(dm({ text: ' hello ', channel: 'D1', user: 'U1', ts: '1.1' }), BOT_USER_ID)
  assert.deepEqual(inbound, {
    eventId: inbound?.eventId,
    senderId: 'U1',
    channel: 'D1',
    threadTs: null,
    direct: true,
    body: 'hello',
    files: [],
  })
  assert.match(inbound?.eventId ?? '', /^Ev\d+$/)
})

const PNG = 'https://files.slack.com/files-pri/T1-F1/a.png'
const PNG_DOWNLOAD = 'https://files.slack.com/files-pri/T1-F1/download/a.png'

test('text: fileRefsOf classifies by mimetype prefix and picks the download url', () => {
  const png = { id: 'F1', name: 'a.png', mimetype: 'image/png', url_private: PNG, url_private_download: PNG_DOWNLOAD }
  assert.deepEqual(fileRefsOf([png]), [{ kind: 'image', mimetype: 'image/png', url: PNG_DOWNLOAD, name: 'a.png' }])
  // Without url_private_download the plain url is used; with neither there is nothing to download.
  assert.equal(fileRefsOf([{ ...png, url_private_download: undefined }])[0]?.url, PNG)
  assert.equal(fileRefsOf([{ ...png, url_private: undefined, url_private_download: undefined }])[0]?.url, null)
  // The mimetype case does not matter; everything that is not image/audio/video is a file.
  assert.equal(fileRefsOf([{ ...png, mimetype: 'IMAGE/JPEG' }])[0]?.kind, 'image')
  for (const mimetype of ['application/pdf', '', 'text/plain']) {
    assert.equal(fileRefsOf([{ ...png, mimetype, mode: 'snippet' }])[0]?.kind, 'file', mimetype)
  }
  assert.equal(fileRefsOf([{ ...png, mimetype: 'audio/ogg' }])[0]?.kind, 'voice')
  assert.equal(fileRefsOf([{ ...png, mimetype: 'video/mp4' }])[0]?.kind, 'video')
})

test('text: external files keep no url, whatever their url_private says', () => {
  for (const overrides of [{ mode: 'external' }, { is_external: true }, { filetype: 'remote' }]) {
    assert.equal(fileRefsOf([{ id: 'F1', mimetype: 'application/pdf', url_private: 'https://evil.com/x.pdf', ...overrides }])[0]?.url, null, JSON.stringify(overrides))
  }
})

test('text: a file is named by name, else title, else id, else "file"; junk is skipped', () => {
  const base = { mimetype: 'application/pdf', url_private: 'https://files.slack.com/files-pri/T1/x.pdf' }
  assert.deepEqual(
    [fileRefsOf([{ ...base, name: 'a.pdf', title: 't', id: 'F1' }])[0]?.name,
      fileRefsOf([{ ...base, title: 't', id: 'F1' }])[0]?.name,
      fileRefsOf([{ ...base, name: '', id: 'F1' }])[0]?.name,
      fileRefsOf([{ ...base, name: null, title: 7 }])[0]?.name],
    ['a.pdf', 't', 'F1', 'file'],
  )
  assert.deepEqual(fileRefsOf(undefined), [])
  assert.deepEqual(fileRefsOf('files'), [])
  assert.deepEqual(fileRefsOf([null, 'x', 7, { id: 'F1' }]).map((file) => file.name), ['F1'])
})

test('text: an app_mention loses every bot mention and keeps other users', () => {
  assert.equal(normalizeInbound(mention({ text: `<@${BOT_USER_ID}> hi <@U200BOB>` }), BOT_USER_ID)?.body, 'hi <@U200BOB>')
  assert.equal(normalizeInbound(mention({ text: `a <@${BOT_USER_ID.toLowerCase()}> b <@${BOT_USER_ID}|bot> c` }), BOT_USER_ID)?.body, 'a  b  c')
  assert.equal(normalizeInbound(mention({ text: `hey <@${BOT_USER_ID}> please` }), BOT_USER_ID)?.body, 'hey  please')
  // A mention that is not the bot's is text, not a mention of the bot.
  assert.equal(normalizeInbound(mention({ text: '<@U999> hi' }), BOT_USER_ID)?.body, '<@U999> hi')
})

test('text: a thread reply carries the thread root as threadTs', () => {
  assert.equal(normalizeInbound(dm({ threadTs: '1000.000001' }), BOT_USER_ID)?.threadTs, '1000.000001')
  assert.equal(normalizeInbound(mention({ threadTs: '1000.000001' }), BOT_USER_ID)?.threadTs, '1000.000001')
})

test('text: stripBotMention only removes the given id', () => {
  assert.equal(stripBotMention(`<@${BOT_USER_ID}>x<@U1|n>`, BOT_USER_ID), 'x<@U1|n>')
  assert.equal(stripBotMention('plain', BOT_USER_ID), 'plain')
})

test('text: entities are decoded in a single pass', () => {
  assert.equal(decodeSlackText('a &lt; b &gt; c &amp; d'), 'a < b > c & d')
  assert.equal(decodeSlackText('&amp;lt; &amp;amp;'), '&lt; &amp;')
})

test('text: the bot mention is removed before decoding, so a typed &lt;@bot&gt; stays text', () => {
  assert.equal(normalizeInbound(mention({ text: `&lt;@${BOT_USER_ID}&gt; hi &amp;lt;` }), BOT_USER_ID)?.body, `<@${BOT_USER_ID}> hi &lt;`)
  assert.equal(normalizeInbound(dm({ text: '&lt;@U1&gt; &amp;lt;' }), BOT_USER_ID)?.body, '<@U1> &lt;')
})

test('text: a DM keeps its mention text', () => {
  assert.equal(normalizeInbound(dm({ text: `<@${BOT_USER_ID}> hi` }), BOT_USER_ID)?.body, `<@${BOT_USER_ID}> hi`)
})

test('text: events that are not user input are dropped', () => {
  const dropped: unknown[] = [
    null,
    'x',
    {},
    { type: 'url_verification', event: {} },
    dm({ eventId: '' }),
    { type: 'event_callback', event_id: 'Ev1', event: 'x' },
    { type: 'event_callback', event_id: 'Ev1', event: { type: 'reaction_added', user: 'U1', channel: 'D1', ts: '1' } },
    // Channel messages that are not app_mention would be ignored even if subscribed by mistake.
    dm({ event: { type: 'message', channel_type: 'channel' } }),
    dm({ event: { channel_type: 'group' } }),
    dm({ channel: '' }),
    dm({ user: '' }),
    dm({ ts: '' }),
    // Subtypes: edits, joins and thread broadcasts are not input; file_share with a caption is.
    dm({ event: { subtype: 'message_changed' } }),
    dm({ event: { subtype: 'channel_join' } }),
    mention({ event: { subtype: 'thread_broadcast', thread_ts: '1' } }),
    // A file_share without files and without text is nothing (the old shape of a bare attachment).
    dm({ event: { subtype: 'file_share' }, text: null }),
    // Bots (others and this one) are not users.
    dm({ event: { bot_id: 'B1' } }),
    dm({ event: { app_id: 'A1' } }),
    dm({ user: BOT_USER_ID }),
    // No text and no files, or nothing left after trimming.
    dm({ text: null }),
    dm({ text: '   ' }),
    mention({ text: `<@${BOT_USER_ID}>` }),
    mention({ text: `<@${BOT_USER_ID}>\n` }),
  ]
  for (const payload of dropped) {
    assert.equal(normalizeInbound(payload, BOT_USER_ID), null, JSON.stringify(payload))
  }
  const shared = normalizeInbound(dm({ event: { subtype: 'file_share', files: [{ id: 'F1' }] }, text: 'see attached' }), BOT_USER_ID)
  // file_share carries user text among the non-plain subtypes; both shapes (with and without subtype) are input.
  assert.equal(shared?.body, 'see attached')
  assert.equal(shared?.files.length, 1)
})

test('text: a message with files is input even without text; the files keep their order and the text stays in front', () => {
  const image = { id: 'F1', name: 'a.png', mimetype: 'image/png', url_private: PNG }
  const pdf = { id: 'F2', name: 'a.pdf', mimetype: 'application/pdf', url_private: 'https://files.slack.com/files-pri/T1-F2/a.pdf' }
  const clip = { id: 'F3', name: 'clip.ogg', mimetype: 'audio/ogg', url_private: 'https://files.slack.com/files-pri/T1-F3/clip.ogg' }
  // Both shapes Slack sends for a file share: subtype file_share, or a plain message without subtype.
  for (const event of [{ subtype: 'file_share', files: [image] }, { files: [image], upload: true }]) {
    const pure = normalizeInbound(dm({ text: null, event }), BOT_USER_ID)
    assert.deepEqual(pure, { eventId: pure?.eventId, senderId: 'U100ALICE', channel: 'D100DM', threadTs: null, direct: true, body: '', files: [{ kind: 'image', mimetype: 'image/png', url: PNG, name: 'a.png' }] }, JSON.stringify(event))
  }
  const mixed = normalizeInbound(dm({ text: 'look', event: { subtype: 'file_share', files: [image, pdf, clip] } }), BOT_USER_ID)
  assert.equal(mixed?.body, 'look')
  assert.deepEqual(mixed?.files.map((file) => [file.kind, file.name]), [['image', 'a.png'], ['file', 'a.pdf'], ['voice', 'clip.ogg']])
  // A pure voice message is input too (the runtime leaves a line for it).
  assert.deepEqual(normalizeInbound(dm({ text: null, event: { files: [clip] } }), BOT_USER_ID)?.files.map((file) => file.kind), ['voice'])
  // A command with a file is still the command: the runtime intercepts it before downloading.
  assert.equal(normalizeInbound(dm({ text: '/set-window-here', event: { files: [image] } }), BOT_USER_ID)?.body, '/set-window-here')
  assert.equal(normalizeInbound(mention({ text: `<@${BOT_USER_ID}> see`, event: { files: [image] } }), BOT_USER_ID)?.body, 'see')
  // Files that are not usable at all still count: the message is input and the runtime leaves placeholders.
  assert.deepEqual(normalizeInbound(dm({ text: null, event: { files: [{ mode: 'external', mimetype: 'application/pdf' }, 'junk'] } }), BOT_USER_ID)?.files, [{ kind: 'file', mimetype: 'application/pdf', url: null, name: 'file' }])
})

test('text: a message without a text field is treated as empty, not an error', () => {
  const payload = dm({ text: null })
  delete (payload.event as Record<string, unknown>).text
  assert.equal(normalizeInbound(payload, BOT_USER_ID), null)
})

test('text: neutralizeMentions only rewrites real Slack control sequences', () => {
  const cases: Record<string, string> = {
    '<@U123ABC>': '＜@U123ABC>',
    '<@W123ABC>': '＜@W123ABC>',
    '<@U123ABC|name>': '＜@U123ABC|name>',
    '<!channel>': '＜!channel>',
    '<!here>': '＜!here>',
    '<!everyone>': '＜!everyone>',
    '<!subteam^S123>': '＜!subteam^S123>',
    '<!date^1392734382^{date_num}|fallback>': '＜!date^1392734382^{date_num}|fallback>',
    'ping <@U123ABC> and <!channel> now': 'ping ＜@U123ABC> and ＜!channel> now',
  }
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(neutralizeMentions(input), expected, input)
  }
})

test('text: neutralizeMentions leaves HTML, XML and look-alikes unchanged', () => {
  const unchanged = [
    '<!DOCTYPE html>',
    '<!-- a comment -->',
    '<div class="a">',
    '<a href="#">x</a>',
    '<!doctype html>',
    '<!Channel>',
    '<@u123abc>',
    '<@X123>',
    '<@>',
    '<!>',
    '<! channel>',
    'a < b && c > d',
    'Array<string>',
    '<#C123>',
    '<https://example.com|link>',
    '',
  ]
  for (const input of unchanged) {
    assert.equal(neutralizeMentions(input), input, input)
  }
  const html = '<!DOCTYPE html>\n<!-- note -->\n<ul><li>a &lt; b</li></ul>'
  assert.equal(neutralizeMentions(html), html)
})
