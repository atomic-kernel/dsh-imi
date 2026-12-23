import assert from 'node:assert/strict'
import test from 'node:test'

import { downloadCodeOf, mediaOf, parseContent, parseInbound, quoteOf, QUOTE_MAX, stripBotMention, VOICE_TRANSCRIPT_PREFIX } from '../src/inbound.js'
import { asGroup, audioPayload, filePayload, groupPayload, OTHER_WEBHOOK, payload, picturePayload, richTextPayload } from './helpers.js'

test('a private text message becomes one inbound with the raw webhook and expiry', () => {
  const inbound = parseInbound(payload({ content: '  你好  ', sessionWebhook: OTHER_WEBHOOK, expiresAt: 1_700_000_000_000 }))
  assert.ok(inbound !== null)
  assert.equal(inbound.conversationId, 'cid_dm')
  assert.equal(inbound.senderId, 'staff_1')
  assert.equal(inbound.body, '你好')
  assert.equal(inbound.quote, null)
  assert.equal(inbound.webhook, OTHER_WEBHOOK)
  assert.equal(inbound.expiresAt, 1_700_000_000_000)
})

test('group messages need isInAtList === true; conversationType may be a string or a number', () => {
  assert.ok(parseInbound(payload({ conversationType: '2', isInAtList: true })) !== null)
  assert.ok(parseInbound(payload({ conversationType: 2, isInAtList: true })) !== null)
  assert.equal(parseInbound(payload({ conversationType: '2', isInAtList: false })), null)
  assert.equal(parseInbound(payload({ conversationType: '2', isInAtList: undefined })), null)
  assert.equal(parseInbound(payload({ conversationType: '2', isInAtList: 'true' as unknown as boolean })), null)
  assert.ok(parseInbound(payload({ conversationType: 1 })) !== null)
  assert.equal(parseInbound(payload({ conversationType: '3' })), null)
  const missing = payload()
  delete missing.conversationType
  assert.equal(parseInbound(missing), null)
})

test('text, picture, richText, file and transcribed audio enter; video, untranscribed audio and unknown types are ignored', () => {
  assert.ok(parseInbound(picturePayload({ downloadCode: 'img_1' })) !== null)
  assert.ok(parseInbound(richTextPayload([{ text: '看这个' }, { type: 'picture', downloadCode: 'img_1' }])) !== null)
  assert.ok(parseInbound(filePayload({ downloadCode: 'f_1', fileName: 'x.pdf' })) !== null)
  assert.ok(parseInbound(audioPayload({ recognition: '帮我查一下' })) !== null)
  for (const msgtype of ['video', 'unknownType']) {
    assert.equal(parseInbound(payload({ msgtype, content: undefined, content_downloadCode: 'x' })), null, msgtype)
  }
  assert.equal(parseInbound(audioPayload()), null, 'audio without recognition')
  assert.equal(parseInbound(payload({ text: {} })), null, 'text without a string body')
  assert.equal(parseInbound(payload({ content: '   \n\t ' })), null)
})

test('a private picture is one image reference; a missing download code still yields the reference', () => {
  const inbound = parseInbound(picturePayload({ downloadCode: 'img_1' }))
  assert.ok(inbound !== null)
  assert.equal(inbound.body, '')
  assert.deepEqual(inbound.media, [{ kind: 'image', downloadCode: 'img_1' }])
  const missing = parseInbound(picturePayload())
  assert.ok(missing !== null)
  assert.deepEqual(missing.media, [{ kind: 'image', downloadCode: null }])
})

test('a group message with only @bot but a reply is input with an empty body; a blank replied text does not count', () => {
  const inbound = parseInbound(groupPayload({ text: { content: '@bot', isReplyMsg: true, repliedMsg: { msgType: 'text', content: { text: 'q' } } } }), 'bot')
  assert.ok(inbound !== null)
  assert.equal(inbound.body, '')
  assert.equal(inbound.quote?.text, 'q')
  assert.equal(parseInbound(groupPayload({ text: { content: '@bot', isReplyMsg: true, repliedMsg: { msgType: 'text', content: { text: '   ' } } } }), 'bot'), null)
})

test('richText: text entries join in order, picture entries keep the array order and both type spellings', () => {
  const inbound = parseInbound(richTextPayload([
    { type: 'picture', downloadCode: 'img_1' },
    { text: '第一段' },
    { msgType: 'PICTURE', pictureDownloadCode: 'img_2' },
    { text: { content: '第二段' } },
    { msgType: 'text', content: '第三段' },
  ]))
  assert.ok(inbound !== null)
  assert.equal(inbound.body, '第一段\n第二段\n第三段')
  assert.deepEqual(inbound.media, [{ kind: 'image', downloadCode: 'img_1' }, { kind: 'image', downloadCode: 'img_2' }])
  const picturesOnly = parseInbound(richTextPayload([{ type: 'picture', downloadCode: 'img_1' }]))
  assert.equal(picturesOnly?.body, '')
  assert.deepEqual(picturesOnly?.media, [{ kind: 'image', downloadCode: 'img_1' }])
  assert.equal(parseInbound(richTextPayload([{ foo: 'bar' }])), null, 'a richText with no text and no picture is dropped')
})

test('a file becomes one file reference with fileName as its name; content may be a JSON string', () => {
  for (const record of [filePayload({ downloadCode: 'f_1', fileName: 'x.pdf' }), filePayload({ downloadCode: 'f_1', fileName: 'x.pdf', asJsonString: true })]) {
    const inbound = parseInbound(record)
    assert.ok(inbound !== null)
    assert.equal(inbound.body, '')
    assert.deepEqual(inbound.media, [{ kind: 'file', downloadCode: 'f_1', name: 'x.pdf' }])
  }
  const unnamed = parseInbound(filePayload({ downloadCode: 'f_1' }))
  assert.deepEqual(unnamed?.media, [{ kind: 'file', downloadCode: 'f_1' }])
  assert.deepEqual(parseInbound(filePayload({ fileName: 'x.pdf' }))?.media, [{ kind: 'file', downloadCode: null, name: 'x.pdf' }])
})

test('audio: the recognition text is the body behind a transcript prefix; without it the message is dropped', () => {
  const inbound = parseInbound(audioPayload({ recognition: '  帮我查一下  ' }))
  assert.ok(inbound !== null)
  assert.equal(inbound.body, `${VOICE_TRANSCRIPT_PREFIX}帮我查一下`)
  assert.deepEqual(inbound.media, [], 'voice itself is never downloaded')
  assert.equal(parseInbound(audioPayload()), null)
  assert.equal(parseInbound(audioPayload({ recognition: '   ' })), null)
})

test('the target fields come straight from the callback: group flag, userId (senderStaffId only), robotCode', () => {
  const dm = parseInbound(picturePayload())
  assert.equal(dm?.group, false)
  assert.equal(dm?.userId, 'staff_1')
  assert.equal(dm?.robotCode, 'dingtest1234')
  const group = parseInbound(asGroup(richTextPayload([{ text: '看' }, { type: 'picture', downloadCode: 'img_1' }])))
  assert.equal(group?.group, true)
  // userId never falls back to the encrypted senderId; robotCode may be absent (custom bots).
  const unpublished = parseInbound(picturePayload({ senderStaffId: undefined, robotCode: undefined }))
  assert.equal(unpublished?.senderId, 'u_1')
  assert.equal(unpublished?.userId, null)
  assert.equal(unpublished?.robotCode, null)
})

test('"/set-window-here" with a picture (richText) is still the command body; the runtime decides not to download', () => {
  const inbound = parseInbound(asGroup(richTextPayload([{ text: '@bot /set-window-here' }, { type: 'picture', downloadCode: 'img_1' }])), 'bot')
  assert.equal(inbound?.body, '/set-window-here')
  assert.deepEqual(inbound?.media, [{ kind: 'image', downloadCode: 'img_1' }])
  const quoted = parseInbound(payload({
    text: { content: '/set-window-here', isReplyMsg: true, repliedMsg: { msgType: 'picture', content: { downloadCode: 'img_1' } } },
  }))
  assert.equal(quoted?.body, '/set-window-here')
  assert.equal(quoted?.quote?.media.length, 1)
})

test('the bot\'s own messages are dropped; senderStaffId is preferred, senderId is the fallback', () => {
  assert.equal(parseInbound(payload({ senderId: 'bot_1' })), null)
  assert.equal(parseInbound(payload({ senderStaffId: '', senderId: 'u_9' }))?.senderId, 'u_9')
  assert.equal(parseInbound(payload({ senderStaffId: undefined, senderId: undefined }))?.senderId, null)
})

test('a message without conversationId is dropped; a missing webhook is an empty string', () => {
  assert.equal(parseInbound(payload({ conversationId: '' })), null)
  assert.equal(parseInbound(picturePayload({ conversationId: '' })), null)
  const inbound = parseInbound(payload({ sessionWebhook: undefined }))
  assert.equal(inbound?.webhook, '')
  assert.equal(parseInbound(payload({ sessionWebhook: 'https://evil.example/x' }))?.webhook, 'https://evil.example/x')
})

test('expiry is read from numbers and numeric strings, otherwise unknown', () => {
  assert.equal(parseInbound(payload({ expiresAt: '1700000000000' }))?.expiresAt, 1_700_000_000_000)
  assert.equal(parseInbound(payload({ expiresAt: 'soon' }))?.expiresAt, null)
  assert.equal(parseInbound(payload({ expiresAt: null }))?.expiresAt, null)
})

test('non-objects are dropped', () => {
  for (const message of [null, undefined, 'x', [], 42]) assert.equal(parseInbound(message), null)
})

// ---- parseContent / downloadCodeOf / mediaOf ----

test('parseContent: an object passes through, a JSON string is parsed, anything else is null', () => {
  const object = { downloadCode: 'x' }
  assert.equal(parseContent(object), object)
  assert.deepEqual(parseContent('{"downloadCode":"x"}'), { downloadCode: 'x' })
  assert.equal(parseContent('{bad json'), null)
  assert.equal(parseContent('plain text'), null)
  assert.equal(parseContent('[1,2]'), null)
  assert.equal(parseContent(undefined), null)
  assert.equal(parseContent(42), null)
})

test('downloadCodeOf: downloadCode wins over pictureDownloadCode; blank values are null', () => {
  assert.equal(downloadCodeOf({ downloadCode: 'a', pictureDownloadCode: 'b' }), 'a')
  assert.equal(downloadCodeOf({ pictureDownloadCode: 'b' }), 'b')
  assert.equal(downloadCodeOf({ downloadCode: '  ' }), null)
  assert.equal(downloadCodeOf({}), null)
  assert.equal(downloadCodeOf(null), null)
})

test('mediaOf: only picture, richText and file produce references; a missing code is kept as null', () => {
  assert.deepEqual(mediaOf('picture', { downloadCode: 'a' }), [{ kind: 'image', downloadCode: 'a' }])
  assert.deepEqual(mediaOf('picture', null), [{ kind: 'image', downloadCode: null }])
  assert.deepEqual(mediaOf('file', { downloadCode: 'f', fileName: 'n.txt' }), [{ kind: 'file', downloadCode: 'f', name: 'n.txt' }])
  assert.deepEqual(mediaOf('file', null), [{ kind: 'file', downloadCode: null }])
  assert.deepEqual(mediaOf('richtext', { richText: [{ text: 'a' }, { type: 'picture', downloadCode: 'p' }] }), [{ kind: 'image', downloadCode: 'p' }])
  assert.deepEqual(mediaOf('richtext', { richText: 'not an array' }), [])
  assert.deepEqual(mediaOf('richtext', null), [])
  assert.deepEqual(mediaOf('text', { downloadCode: 'x' }), [])
  assert.deepEqual(mediaOf('audio', { downloadCode: 'x' }), [])
  assert.deepEqual(mediaOf('video', { downloadCode: 'x' }), [])
  assert.deepEqual(mediaOf('', { downloadCode: 'x' }), [])
})

// ---- 引用快照 ----

test('quote: repliedMsg.content as an object, a JSON string, a plain string and richText', () => {
  const cases: Record<string, unknown>[] = [
    { text: '被引用的说明' },
    { richText: ['第一段', { text: '第二段' }, { text: { content: '第三段' } }, { type: 'text', content: '第四段' }, { type: 'picture', downloadCode: 'x' }] },
    { summary: '卡片摘要' },
    { foo: 'bar' },
  ]
  const expected = ['被引用的说明', '第一段\n第二段\n第三段\n第四段', null, null]
  for (const [index, content] of cases.entries()) {
    for (const form of [content, JSON.stringify(content)]) {
      const inbound = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { msgType: 'text', content: form } } }))
      const quote = inbound?.quote ?? null
      assert.equal(quote === null ? null : quote.text, expected[index], JSON.stringify(form))
      if (quote !== null) assert.equal(quote.media.length, 0, 'a msgType text quote never carries media')
      assert.equal(inbound?.body, '正文')
    }
  }
  const plain = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: '普通字符串' } } }))
  assert.deepEqual(plain?.quote, { text: '普通字符串', media: [] })
})

test('quote: no quote without isReplyMsg === true, without repliedMsg, or without text and media', () => {
  assert.equal(parseInbound(payload({ text: { content: '正文', repliedMsg: { content: { text: 'x' } } } }))?.quote, null)
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: false, repliedMsg: { content: { text: 'x' } } } }))?.quote, null)
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: true } }))?.quote, null)
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: 'not an object' } }))?.quote, null)
  // A downloadCode without a msgType says nothing about the media: not guessed.
  assert.equal(parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: { downloadCode: 'x' } } } }))?.quote, null)
})

test('quote: CRLF is normalised, trailing blank lines go, bad JSON is plain text', () => {
  const inbound = parseInbound(payload({
    text: { content: '正文', isReplyMsg: true, repliedMsg: { content: { text: 'a\r\nb\n\n\n' } } },
  }))
  assert.equal(inbound?.quote?.text, 'a\nb')
  const bad = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: '{bad json' } } }))
  assert.equal(bad?.quote?.text, '{bad json')
  // 合法 JSON 但没有已知字段（例如卡片摘要）：没有引用块，不猜测。
  const literal = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: '{"foo":"bar"}' } } }))
  assert.equal(literal?.quote, null)
})

test('quote: long quotes are truncated to QUOTE_MAX units without splitting a surrogate pair', () => {
  const inbound = parseInbound(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { content: { text: '😀'.repeat(1500) } } } }))
  assert.ok(inbound !== null && inbound.quote !== null)
  const quoted = inbound.quote.text.slice(0, -1) // 去掉末尾的省略号
  assert.ok(inbound.quote.text.length <= QUOTE_MAX + 1)
  assert.ok(quoted.length <= QUOTE_MAX - 1)
  assert.ok(quoted.length % 2 === 0, '代理对不能被拆开')
  assert.ok(inbound.quote.text.endsWith('…'))
})

test('quote media: a quoted picture / file / richText becomes image / file references; voice, video and cards are not downloaded', () => {
  const quoted = (msgType: string, content: unknown) => quoteOf(payload({ text: { content: '正文', isReplyMsg: true, repliedMsg: { msgType, content } } }))
  assert.deepEqual(quoted('picture', { downloadCode: 'img_1' }), { text: '', media: [{ kind: 'image', downloadCode: 'img_1' }] })
  assert.deepEqual(quoted('picture', JSON.stringify({ downloadCode: 'img_1' })), { text: '', media: [{ kind: 'image', downloadCode: 'img_1' }] })
  assert.deepEqual(quoted('file', { downloadCode: 'f_1', fileName: 'x.pdf' }), { text: '', media: [{ kind: 'file', downloadCode: 'f_1', name: 'x.pdf' }] })
  assert.deepEqual(quoted('richText', { richText: [{ msgType: 'picture', downloadCode: 'img_1' }, { msgType: 'text', content: '这是啥' }] }),
    { text: '这是啥', media: [{ kind: 'image', downloadCode: 'img_1' }] })
  assert.deepEqual(quoted('voice', { downloadCode: 'v_1', recognition: 'hi' }), null)
  assert.deepEqual(quoted('audio', { downloadCode: 'a_1' }), null)
  assert.deepEqual(quoted('video', { downloadCode: 'v_1' }), null)
  assert.deepEqual(quoted('interactivecard', { text: '卡片里的字', downloadCode: 'c_1' }), { text: '卡片里的字', media: [] })
  assert.deepEqual(quoted('chatrecord', { downloadCode: 'r_1' }), null)
})

// ---- 群聊里剔除 @机器人（设置了机器人显示名时；设计 dingtalk-env-credentials.md §3）----

const BOT = 'bot'

/** 群聊正文在剔除 @名字 并去掉首尾空白后的结果；消息被丢弃时为 null。 */
function groupBody(content: string, botName: string | null = BOT): string | null {
  const inbound = parseInbound(groupPayload({ content }), botName)
  return inbound === null ? null : inbound.body
}

test('with a bot name, every hit in a group message is removed and the body is trimmed', () => {
  assert.equal(groupBody(' @bot 你好 @张三 '), '你好 @张三')
  assert.equal(groupBody('@bot a @bot'), 'a')
  assert.equal(groupBody('@bot 你好 @bot @张三'), '你好  @张三')
  assert.equal(groupBody('foo@bot @bot'), 'foo@bot')
  assert.equal(groupBody('看 @bot 这个'), '看  这个')
  assert.equal(groupBody('@bot'), null)
})

test('a hit must be followed by the end of the text or whitespace, including Unicode whitespace', () => {
  for (const content of ['@bot\u3000你好', '@bot\u00a0你好', '@bot\u202f你好', '@bot\n你好', '@bot\r\n你好']) {
    assert.equal(groupBody(content), '你好', JSON.stringify(content))
  }
  for (const content of ['@bot2 你好', '@botX 你好', '@bot_x 你好', '@bot你好', '@bot，你好']) {
    assert.equal(groupBody(content), content, content)
  }
})

test('stripBotMention only deletes hits: it does not trim, keeps other mentions, and returns the text unchanged without a name', () => {
  assert.equal(stripBotMention(' @bot 你好 @张三 ', null), ' @bot 你好 @张三 ')
  assert.equal(stripBotMention(' @bot 你好 @张三 ', BOT), '  你好 @张三 ')
  assert.equal(stripBotMention('@bot\u3000你好', BOT), '\u3000你好')
  assert.equal(stripBotMention('foo@bot a@bot.com', BOT), 'foo@bot a@bot.com')
})

test('a hit must not be preceded by a letter, digit, CJK character or underscore', () => {
  for (const content of ['foo@bot', 'a@bot.com', '请@bot 看这个', '1@bot 你好', '_@bot 你好']) {
    assert.equal(groupBody(content), content, JSON.stringify(content))
  }
  assert.equal(groupBody('(@bot 你好'), '( 你好') // 命中片段后面的空白留在正文里，中间的空白不折叠
  assert.equal(groupBody('\u3000@bot\u3000你好'), '你好')
})

test('the bot name is matched literally and case-sensitively', () => {
  assert.equal(groupBody('@Bot 你好'), '@Bot 你好')
  assert.equal(groupBody('@a.b+c 你好', 'a.b+c'), '你好')
  assert.equal(groupBody('@axb+c 你好', 'a.b+c'), '@axb+c 你好')
  assert.equal(groupBody('x@a.b+c 你好', 'a.b+c'), 'x@a.b+c 你好')
})

test('the bot name is only stripped in group messages', () => {
  assert.equal(parseInbound(payload({ content: '@bot 你好' }), BOT)?.body, '@bot 你好')
})

test('without a bot name nothing is stripped, not even a message that says nothing but @bot', () => {
  assert.equal(groupBody('@bot 你好 @张三', null), '@bot 你好 @张三')
  assert.equal(groupBody('@bot', null), '@bot')
  assert.equal(parseInbound(groupPayload({ content: '@bot 你好' }))?.body, '@bot 你好')
})

test('quote assembly: the bot name is stripped from the body but not from the quoted text', () => {
  const inbound = parseInbound(
    groupPayload({ text: { content: '@bot 继续', isReplyMsg: true, repliedMsg: { content: { text: '@bot 被引用的话' } } } }),
    BOT,
  )
  assert.equal(inbound?.quote?.text, '@bot 被引用的话')
  assert.equal(inbound?.body, '继续')
})
