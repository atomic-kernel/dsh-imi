import assert from 'node:assert/strict'
import test from 'node:test'

import { contentSegments, joinText, parseInbound, quoteSegments, stripMentions } from '../src/inbound.js'
import type { Inbound, Seg } from '../src/inbound.js'
import { fileEvent, groupEvent, imageEvent, mention, postEvent, receiveEvent } from './helpers.js'
import type { PostNode } from './helpers.js'

const BOT = 'ou_bot'

function segmentsOf(result: ReturnType<typeof parseInbound>): Seg[] {
  assert.ok(result.ok, `expected an accepted message, got ${JSON.stringify(result)}`)
  return [...result.inbound.segments]
}

/** 段列表里的第一个文字段。 */
function firstText(segments: Seg[]): string {
  const first = segments[0]
  assert.ok(first?.kind === 'text', `expected a text segment, got ${JSON.stringify(first)}`)
  return first.text
}

test('parseInbound: a private text message is accepted with its routing fields', () => {
  const result = parseInbound(receiveEvent({ text: '  hello  ' }), BOT, [])
  assert.ok(result.ok)
  const inbound: Inbound = result.inbound
  assert.deepEqual(inbound, {
    chatId: 'oc_chat',
    threadId: null,
    messageId: 'om_1',
    rootId: null,
    text: 'hello',
    segments: [{ kind: 'text', text: 'hello' }],
    quoteId: null,
  })
})

test('parseInbound: thread, root and quote ids are read from the event', () => {
  const inTopic = parseInbound(
    receiveEvent({ chatType: 'group', mentions: [mention()], text: '@_user_1 hi', threadId: 'omt_1', rootId: 'om_root', parentId: 'om_root' }),
    BOT,
    [],
  )
  assert.ok(inTopic.ok)
  assert.equal(inTopic.inbound.threadId, 'omt_1')
  assert.equal(inTopic.inbound.rootId, 'om_root')
  assert.equal(inTopic.inbound.quoteId, 'om_root')

  const reply = parseInbound(receiveEvent({ parentId: 'om_parent' }), BOT, [])
  assert.ok(reply.ok)
  assert.equal(reply.inbound.quoteId, 'om_parent')

  const rootOnly = parseInbound(receiveEvent({ rootId: 'om_1' }), BOT, [])
  assert.ok(rootOnly.ok)
  assert.equal(rootOnly.inbound.quoteId, null, 'root_id equal to the message itself is not a quote')
})

test('parseInbound: group messages need a mention of the bot', () => {
  assert.equal(parseInbound(groupEvent(), BOT, []).ok, true)
  assert.deepEqual(parseInbound(groupEvent({ mentions: [] }), BOT, []), { ok: false, reason: 'not-addressed', senderId: 'ou_user' })
  assert.equal(parseInbound(groupEvent({ mentions: [mention('ou_other', '@_user_1', 'Other')] }), BOT, []).ok, false)
  const all = { key: '@_all', name: '', id: {} }
  assert.equal(parseInbound(groupEvent({ text: '@_all hi', mentions: [all] }), BOT, []).ok, false)
})

test('parseInbound: unknown chat_type values are treated like a group (mention required)', () => {
  const topic = (mentions: unknown[]): ReturnType<typeof parseInbound> =>
    parseInbound(receiveEvent({ chatType: 'topic', mentions, text: 'hi' }), BOT, [])
  assert.equal(topic([]).ok, false)
  assert.equal(topic([mention()]).ok, true)
})

test('parseInbound: bots, unsupported message types and malformed events are rejected', () => {
  assert.deepEqual(parseInbound(groupEvent({ senderType: 'bot' }), BOT, []), { ok: false, reason: 'not-user', senderId: null })
  // 卡片整条忽略；语音、视频、表情、名片、合并转发、系统消息同理（拍板点 3）。
  for (const messageType of ['interactive', 'audio', 'media', 'sticker', 'share_chat', 'share_user', 'merge_forward', 'system']) {
    assert.deepEqual(parseInbound(receiveEvent({ messageType }), BOT, []), { ok: false, reason: 'unsupported', senderId: null }, messageType)
  }
  assert.deepEqual(parseInbound(null, BOT, []), { ok: false, reason: 'malformed', senderId: null })
  assert.deepEqual(parseInbound({ sender: { sender_type: 'user' } }, BOT, []), { ok: false, reason: 'malformed', senderId: null })
  const noChat = receiveEvent()
  delete (noChat.message as Record<string, unknown>).chat_id
  assert.deepEqual(parseInbound(noChat, BOT, []), { ok: false, reason: 'missing-ids', senderId: 'ou_user' })
})

test('parseInbound: allowedUsers filters by sender open_id and reports it', () => {
  const allowed = parseInbound(receiveEvent(), BOT, ['ou_user'])
  assert.ok(allowed.ok)
  const rejected = parseInbound(receiveEvent({ text: '/set-window-here' }), BOT, ['ou_admin'])
  assert.deepEqual(rejected, { ok: false, reason: 'not-allowed', senderId: 'ou_user' })
})

test('parseInbound: empty or unparseable bodies are rejected', () => {
  for (const text of ['', '   ', '\n']) {
    assert.deepEqual(parseInbound(receiveEvent({ text }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
  }
  assert.deepEqual(parseInbound(groupEvent({ text: '@_user_1' }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
  assert.deepEqual(parseInbound(groupEvent({ text: '@_user_1   ' }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
  const broken = receiveEvent()
  ;(broken.message as Record<string, unknown>).content = '{not json'
  assert.deepEqual(parseInbound(broken, BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
})

test('parseInbound: image and file messages are valid input on their own', () => {
  const image = parseInbound(imageEvent(), BOT, [])
  assert.deepEqual(segmentsOf(image), [{ kind: 'image', key: 'img_1' }])
  assert.equal(image.ok && image.inbound.text, '', 'a pure image has no text')

  const file = parseInbound(fileEvent({ fileKey: 'file_9', fileName: 'spec v2.pdf' }), BOT, [])
  assert.deepEqual(segmentsOf(file), [{ kind: 'file', key: 'file_9', name: 'spec v2.pdf' }])
  assert.deepEqual(segmentsOf(parseInbound(receiveEvent({ messageType: 'file', content: { file_key: 'file_1' } }), BOT, [])), [{ kind: 'file', key: 'file_1', name: 'file' }], 'file_name defaults to file')

  assert.deepEqual(parseInbound(imageEvent({ imageKey: '' }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
  assert.deepEqual(parseInbound(fileEvent({ fileKey: '' }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
  assert.deepEqual(parseInbound(receiveEvent({ messageType: 'image', content: '{bad' }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
})

test('parseInbound: only @bot plus a reply is accepted with empty segments and the quote id; without a quote it stays empty', () => {
  const quoted = parseInbound(groupEvent({ mentions: [mention()], text: '@_user_1', parentId: 'om_q' }), BOT, [])
  assert.ok(quoted.ok)
  assert.deepEqual(quoted.inbound.segments, [])
  assert.equal(quoted.inbound.text, '')
  assert.equal(quoted.inbound.quoteId, 'om_q')
  assert.deepEqual(parseInbound(groupEvent({ mentions: [mention()], text: '@_user_1' }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
})

test('parseInbound: image and file messages in a group never count as addressed (they carry no mentions)', () => {
  assert.deepEqual(parseInbound(imageEvent({ chatType: 'group' }), BOT, []), { ok: false, reason: 'not-addressed', senderId: 'ou_user' })
  assert.deepEqual(parseInbound(fileEvent({ chatType: 'group' }), BOT, []), { ok: false, reason: 'not-addressed', senderId: 'ou_user' })
})

test('post: nodes become segments in reading order, text before and after an image stays separate', () => {
  const t = (text: string) => ({ tag: 'text', text })
  const img = { tag: 'img', image_key: 'img_a' }
  assert.deepEqual(segmentsOf(parseInbound(postEvent({ paragraphs: [[t('看这个')], [img]] }), BOT, [])), [{ kind: 'text', text: '看这个' }, { kind: 'image', key: 'img_a' }])
  assert.deepEqual(segmentsOf(parseInbound(postEvent({ paragraphs: [[img], [t('是什么')]] }), BOT, [])), [{ kind: 'image', key: 'img_a' }, { kind: 'text', text: '是什么' }])
  assert.deepEqual(segmentsOf(parseInbound(postEvent({ paragraphs: [[t('a'), img, t('b')]] }), BOT, [])), [
    { kind: 'text', text: 'a' },
    { kind: 'image', key: 'img_a' },
    { kind: 'text', text: 'b' },
  ])
  assert.deepEqual(segmentsOf(parseInbound(postEvent({ paragraphs: [[img], [{ tag: 'img', image_key: 'img_b' }]] }), BOT, [])), [
    { kind: 'image', key: 'img_a' },
    { kind: 'image', key: 'img_b' },
  ])
  assert.deepEqual(segmentsOf(parseInbound(postEvent({ paragraphs: [[{ tag: 'img', image_key: '' }, t('x')]] }), BOT, [])), [{ kind: 'text', text: 'x' }], 'an img without key is skipped')
})

test('post: the title is the first text segment and adjacent paragraphs are joined with newlines in text', () => {
  const result = parseInbound(postEvent({ title: '标题', paragraphs: [[{ tag: 'text', text: '第一段' }], [{ tag: 'text', text: '第二段' }]] }), BOT, [])
  assert.deepEqual(segmentsOf(result), [{ kind: 'text', text: '标题' }, { kind: 'text', text: '第一段' }, { kind: 'text', text: '第二段' }])
  assert.equal(result.ok && result.inbound.text, '标题\n第一段\n第二段')
  assert.equal(joinText([{ kind: 'image', key: 'i' }]), '')
})

test('post: top-level and language-wrapped shapes parse the same (event vs message.get)', () => {
  const paragraphs = [[{ tag: 'text', text: '看这个' }, { tag: 'img', image_key: 'img_a' }]]
  const plain = parseInbound(postEvent({ title: 'T', paragraphs }), BOT, [])
  const wrapped = parseInbound(receiveEvent({ messageType: 'post', content: { title: 'T', zh_cn: { title: 'T', content: paragraphs }, en_us: { title: 'T', content: [] } } }), BOT, [])
  assert.deepEqual(segmentsOf(wrapped), segmentsOf(plain))
  const otherLang = parseInbound(receiveEvent({ messageType: 'post', content: { fr_fr: { content: paragraphs } } }), BOT, [])
  assert.deepEqual(segmentsOf(otherLang), [{ kind: 'text', text: '看这个' }, { kind: 'image', key: 'img_a' }], 'any other language key with a content array is accepted')
  assert.deepEqual(parseInbound(receiveEvent({ messageType: 'post', content: { title: 'only title' } }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
  assert.deepEqual(parseInbound(postEvent({ paragraphs: 'nope' as unknown as PostNode[][] }), BOT, []), { ok: false, reason: 'empty', senderId: 'ou_user' })
})

test('post: links keep their href, at placeholders go through stripMentions, other nodes are skipped or take their text', () => {
  const paragraphs = [[
    { tag: 'text', text: 'a ' },
    { tag: 'a', text: 'link', href: 'https://example.com/x' },
    { tag: 'a', text: 'bare' },
    { tag: 'a', text: 'empty-href', href: '' },
    { tag: 'md', text: '**md**' },
    { tag: 'code_block', text: 'const x = 1' },
    { tag: 'media', file_key: 'v_1' },
    { tag: 'emotion', emoji_type: 'SMILE' },
    { tag: 'hr' },
    { tag: 'future', text: 'unknown text' },
    { tag: 'future2' },
  ]]
  assert.equal(
    firstText(segmentsOf(parseInbound(postEvent({ paragraphs }), BOT, []))),
    'a [link](https://example.com/x)bareempty-href**md**const x = 1unknown text',
  )
  assert.equal(segmentsOf(parseInbound(postEvent({ paragraphs }), BOT, [])).length, 1, 'media / emotion / hr / textless unknown nodes add nothing')

  const at = [{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' and ' }, { tag: 'at', user_id: '@_user_2' }, { tag: 'text', text: ' look' }]
  assert.equal(firstText(segmentsOf(parseInbound(postEvent({ chatType: 'group', mentions: [mention(), mention('ou_other', '@_user_2', 'Other')], paragraphs: [at] }), BOT, []))), 'and @Other look')
  assert.deepEqual(segmentsOf(parseInbound(postEvent({ chatType: 'group', mentions: [mention()], paragraphs: [[{ tag: 'at', user_id: '@_user_1' }], [{ tag: 'img', image_key: 'img_a' }]] }), BOT, [])), [
    { kind: 'image', key: 'img_a' },
  ], 'a paragraph that only @bots is dropped, the image stays')
})

test('stripMentions: the bot is removed, others keep a readable @', () => {
  const bot = mention()
  const other = mention('ou_other', '@_user_2', 'Other')
  assert.equal(stripMentions('@_user_1 hello', [bot], BOT), ' hello')
  assert.equal(stripMentions('@_user_1 hello @_user_2', [bot, other], BOT), ' hello @Other')
  assert.equal(stripMentions('@_user_2 hi', [mention('ou_other', '@_user_2', '')], BOT), '@_user_2 hi', 'no name keeps the key')
  assert.equal(stripMentions('plain text', [], BOT), 'plain text')
})

test('stripMentions: @所有人 is restored and longer keys are replaced first', () => {
  assert.equal(stripMentions('@_all look', [{ key: '@_all', name: '', id: {} }], BOT), '@所有人 look')
  assert.equal(
    stripMentions('@_user_9 look', [{ key: '@_user_9', mentioned_type: 'all', name: '', id: {} }], BOT),
    '@所有人 look',
  )
  const one = mention('ou_bot', '@_user_1', 'Bot')
  const ten = mention('ou_other', '@_user_10', 'Ten')
  assert.equal(stripMentions('@_user_1 @_user_10', [one, ten], BOT), ' @Ten')
})

test('quoteSegments: quoted text with line breaks kept, no "> " prefix, mentions untouched', () => {
  const item = { msg_type: 'text', body: { content: JSON.stringify({ text: 'first\r\nsecond\n\n' }) } }
  assert.deepEqual(quoteSegments(item), [{ kind: 'text', text: 'first\nsecond' }])
  assert.deepEqual(quoteSegments({ msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 quoted' }) } }), [{ kind: 'text', text: '@_user_1 quoted' }])
  assert.deepEqual(quoteSegments({ msg_type: 'text', body: { content: { text: 'object' } } }), [{ kind: 'text', text: 'object' }], 'content may already be an object')
})

test('quoteSegments: deleted, unsupported or empty items give no quote', () => {
  assert.equal(quoteSegments(undefined), null)
  assert.equal(quoteSegments({ msg_type: 'text', deleted: true }), null)
  assert.equal(quoteSegments({ msg_type: 'text', body: { content: '{bad' } }), null)
  assert.equal(quoteSegments({ msg_type: 'text', body: { content: JSON.stringify({ text: '  \n ' }) } }), null)
  assert.equal(quoteSegments({ body: { content: JSON.stringify({ text: 'no msg_type' }) } }), null)
  for (const msg_type of ['interactive', 'merge_forward', 'audio', 'sticker']) {
    assert.equal(quoteSegments({ msg_type, body: { content: JSON.stringify({ title: 'card', text: 'x' }) } }), null, msg_type)
  }
})

test('quoteSegments: quoted media follows the text; a pure image is just the image', () => {
  assert.deepEqual(quoteSegments({ msg_type: 'image', body: { content: JSON.stringify({ image_key: 'img_q' }) } }), [{ kind: 'image', key: 'img_q' }])
  assert.deepEqual(quoteSegments({ msg_type: 'file', body: { content: JSON.stringify({ file_key: 'file_q', file_name: 'a.pdf' }) } }), [{ kind: 'file', key: 'file_q', name: 'a.pdf' }])
  const post = { msg_type: 'post', body: { content: JSON.stringify({ zh_cn: { title: '看这个', content: [[{ tag: 'img', image_key: 'img_q' }]] } }) } }
  assert.deepEqual(quoteSegments(post), [{ kind: 'text', text: '看这个' }, { kind: 'image', key: 'img_q' }])
  assert.deepEqual(
    quoteSegments({ msg_type: 'post', body: { content: JSON.stringify({ content: [[{ tag: 'text', text: 'after' }], [{ tag: 'img', image_key: 'img_q' }]] }) } }),
    [{ kind: 'text', text: 'after' }, { kind: 'image', key: 'img_q' }],
    'text comes first even when the image precedes it in the post',
  )
})

test('quoteSegments: long quotes are cut at 2000 characters and end with an ellipsis', () => {
  const quote = quoteSegments({ msg_type: 'text', body: { content: JSON.stringify({ text: 'ab'.repeat(3000) }) } })
  assert.ok(quote?.[0]?.kind === 'text')
  const block = quote[0].text
  assert.ok(block.length <= 2000, `length ${block.length}`)
  assert.ok(block.endsWith('…'))
  assert.equal(block.split('\n').length, 1)
})

test('contentSegments: unsupported types and broken content give no segments', () => {
  assert.deepEqual(contentSegments('interactive', '{}', [], ''), [])
  assert.deepEqual(contentSegments('text', '{bad', [], ''), [])
  assert.deepEqual(contentSegments('image', 'null', [], ''), [])
})
