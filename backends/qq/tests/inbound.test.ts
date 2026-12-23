import assert from 'node:assert/strict'
import test from 'node:test'

import { mediaRefs, parseInbound, sameChat, type QqAttachment, type QqMessage } from '../src/inbound.js'

import { c2c, group } from './helpers.js'

function quoted(content: string, attachments?: QqAttachment[]): QqMessage['msgElements'] {
  return attachments === undefined ? [{ message_type: 103, content }] : [{ message_type: 103, content, attachments }]
}

/** The text an input message carries; fails the test if the message is not input. */
function textOf(msg: QqMessage): string {
  const parsed = parseInbound(msg, [])
  assert.equal(parsed.action, 'input')
  return parsed.text
}

/** The attachments an input message carries; fails the test if the message is not input. */
function attachmentsOf(msg: QqMessage) {
  const parsed = parseInbound(msg, [])
  assert.equal(parsed.action, 'input')
  if (parsed.action !== 'input') throw new Error('not input')
  return parsed.attachments
}

/** The quote an input message carries; fails the test if the message is not input. */
function quoteOf(msg: QqMessage) {
  const parsed = parseInbound(msg, [])
  assert.equal(parsed.action, 'input')
  if (parsed.action !== 'input') throw new Error('not input')
  return parsed.quote
}

test('inbound: a private message is input, addressed by its sender', () => {
  const parsed = parseInbound(c2c({ content: '  帮我看看\n这段代码  ' }), [])
  assert.deepEqual(parsed, {
    action: 'input',
    chat: { scope: 'c2c', targetId: 'user-1' },
    msgId: 'm-1',
    sender: 'user-1',
    text: '帮我看看\n这段代码',
    attachments: [],
    quote: null,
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

test('inbound: a message with neither text nor attachments is ignored; attachments alone are input', () => {
  assert.deepEqual(parseInbound(c2c({ content: '' }), []), { action: 'ignore', reason: 'empty' })
  assert.deepEqual(parseInbound(c2c({ content: ' \n ' }), []), { action: 'ignore', reason: 'empty' })
  assert.deepEqual(parseInbound(c2c({ content: undefined }), []), { action: 'ignore', reason: 'empty' })
  assert.deepEqual(parseInbound(c2c({ content: '', attachments: [] }), []), { action: 'ignore', reason: 'empty' })
  assert.deepEqual(parseInbound(c2c({ content: '', attachments: null }), []), { action: 'ignore', reason: 'empty' })

  const image = { content_type: 'image/png', url: 'https://example.test/a.png' }
  assert.equal(textOf(c2c({ content: '', attachments: [image] })), '')
  assert.equal(attachmentsOf(c2c({ content: '', attachments: [image] })).length, 1)
  // A voice message counts as an attachment too: it becomes one line of text, so it is a valid input.
  assert.equal(parseInbound(c2c({ content: '', attachments: [{ content_type: 'voice', url: 'https://example.test/v.silk' }] }), []).action, 'input')
})

test('inbound: only the exact /set-window-here body is the command; its attachments are never parsed', () => {
  const command = parseInbound(c2c({ content: '  /set-window-here\n' }), [])
  assert.deepEqual(command, { action: 'command', chat: { scope: 'c2c', targetId: 'user-1' }, msgId: 'm-1' })
  const groupCommand = parseInbound(group({ content: ' /set-window-here ' }), [])
  assert.deepEqual(groupCommand, { action: 'command', chat: { scope: 'group', targetId: 'group-1' }, msgId: 'gm-1' })
  assert.deepEqual(
    parseInbound(c2c({ content: '/set-window-here', attachments: [{ content_type: 'image/png', url: 'https://example.test/a.png' }] }), []),
    { action: 'command', chat: { scope: 'c2c', targetId: 'user-1' }, msgId: 'm-1' },
  )

  for (const body of ['/set-window-here now', '/set-window-here\nsecond line', '/SET-WINDOW-HERE', 'please /set-window-here']) {
    const parsed = parseInbound(c2c({ content: body }), [])
    assert.equal(parsed.action, 'input', body)
    if (parsed.action === 'input') assert.equal(parsed.text, body)
  }
})

test('inbound: a group @-message with an empty body but a quote is input; a blank quote does not count', () => {
  const parsed = parseInbound(group({ content: '', refMsgIdx: 'REF-a', msgElements: quoted('q') }), [])
  assert.equal(parsed.action, 'input')
  if (parsed.action !== 'input') return
  assert.equal(parsed.text, '')
  assert.equal(parsed.chat.scope, 'group')
  assert.deepEqual(parsed.quote, { text: 'q', attachments: [] })
  assert.deepEqual(parseInbound(group({ content: '', refMsgIdx: 'REF-a', msgElements: quoted('  ') }), []), { action: 'ignore', reason: 'empty' })
})

test('inbound: mediaRefs maps attachments in order: image/* → image, file / unknown → file, video/* → video, voice → voice', () => {
  const url = 'https://example.test/dl'
  assert.deepEqual(mediaRefs([{ content_type: 'image/jpeg', url, filename: 'photo.jpg' }]), [
    { kind: 'image', url, mediaType: 'image/jpeg', name: 'photo.jpg' },
  ])
  assert.deepEqual(mediaRefs([{ content_type: 'image/png', url }]), [{ kind: 'image', url, mediaType: 'image/png' }])
  for (const content_type of ['file', undefined, 'application/x-unknown']) {
    assert.deepEqual(mediaRefs([{ content_type, url, filename: 'report.pdf' }]), [{ kind: 'file', url, name: 'report.pdf' }], String(content_type))
    assert.deepEqual(mediaRefs([{ content_type, url }]), [{ kind: 'file', url, name: 'file' }], String(content_type))
  }
  assert.deepEqual(mediaRefs([{ content_type: 'voice', url: `${url}/v.silk` }]), [{ kind: 'voice', url: null }])
  assert.deepEqual(mediaRefs([{ content_type: 'voice', url: `${url}/v.silk`, asr_refer_text: '  今天天气不错 ' }]), [
    { kind: 'voice', url: null, text: '今天天气不错' },
  ])
  assert.deepEqual(mediaRefs([{ content_type: 'voice', asr_refer_text: '   ' }]), [{ kind: 'voice', url: null }])
  // Video is never downloaded (拍板点 1): it only leaves a line of text, whatever its file name.
  for (const content_type of ['video/mp4', 'video/quicktime']) {
    assert.deepEqual(mediaRefs([{ content_type, url: `${url}/v.mp4`, filename: 'clip.mp4' }]), [{ kind: 'video', url: null }], content_type)
  }
  // A missing or empty URL keeps the kind and leaves the failure to the download stage.
  assert.deepEqual(mediaRefs([{ content_type: 'image/png' }]), [{ kind: 'image', url: null, mediaType: 'image/png' }])
  assert.deepEqual(mediaRefs([{ content_type: 'image/png', url: '' }]), [{ kind: 'image', url: null, mediaType: 'image/png' }])
  assert.deepEqual(mediaRefs([{ content_type: 'file', url: '' }]), [{ kind: 'file', url: null, name: 'file' }])
  // Order is the platform's.
  const mixed = mediaRefs([
    { content_type: 'image/png', url: `${url}/1` },
    { content_type: 'file', url: `${url}/2`, filename: 'b.pdf' },
    { content_type: 'video/mp4', url: `${url}/3` },
    { content_type: 'voice', url: `${url}/4` },
    { content_type: 'image/gif', url: `${url}/5` },
  ])
  assert.deepEqual(mixed.map((ref) => ref.kind), ['image', 'file', 'video', 'voice', 'image'])
  assert.deepEqual(mediaRefs(undefined), [])
  assert.deepEqual(mediaRefs(null), [])
})

test('inbound: a quoted reply carries the quoted text as a separate quote (raw, no "> ") next to the body', () => {
  const parsed = parseInbound(c2c({ content: '这个建议很有帮助', refMsgIdx: 'REF-a', msgElements: quoted('每天坚持阅读半小时\n一个月后你会发现自己的变化') }), [])
  assert.equal(parsed.action, 'input')
  if (parsed.action !== 'input') return
  assert.equal(parsed.text, '这个建议很有帮助')
  assert.deepEqual(parsed.quote, { text: '每天坚持阅读半小时\n一个月后你会发现自己的变化', attachments: [] })
})

test('inbound: the quote keeps every line (blank ones too) with newlines normalised and mentions untouched', () => {
  const msg = c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: quoted('first\n\n<@bot-1> third\r\nfourth') })
  assert.equal(quoteOf(msg)?.text, 'first\n\n<@bot-1> third\nfourth')
  assert.equal(textOf(msg), 'ok')
})

test('inbound: the quoted element is the message_type 103 one, else the first element', () => {
  const elements = [
    { message_type: 1, content: 'not the quote' },
    { message_type: 103, content: 'the quote' },
    { message_type: 103, content: 'another quote' },
  ]
  assert.equal(quoteOf(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: elements }))?.text, 'the quote')
  assert.equal(quoteOf(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: [{ message_type: 102, content: 'forward dump' }] }))?.text, 'forward dump')
})

test('inbound: a quoted image / file / voice is attached to the quote with the same mapping as the body', () => {
  const url = 'https://example.test/q'
  assert.deepEqual(quoteOf(c2c({ content: '这是什么', refMsgIdx: 'REF-a', msgElements: quoted('', [{ content_type: 'image/jpeg', url, filename: 'q.jpg' }]) })), {
    text: '',
    attachments: [{ kind: 'image', url, mediaType: 'image/jpeg', name: 'q.jpg' }],
  })
  assert.deepEqual(quoteOf(c2c({ content: '看看', refMsgIdx: 'REF-a', msgElements: quoted('见附件', [{ content_type: 'file', url, filename: 'a.pdf' }]) })), {
    text: '见附件',
    attachments: [{ kind: 'file', url, name: 'a.pdf' }],
  })
  assert.deepEqual(quoteOf(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: quoted('', [{ content_type: 'voice', url, asr_refer_text: '嗯' }]) })), {
    text: '',
    attachments: [{ kind: 'voice', url: null, text: '嗯' }],
  })
  // An element without attachments (a plain-text quoted message) quotes text only.
  assert.deepEqual(quoteOf(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: quoted('plain', []) })), { text: 'plain', attachments: [] })
})

test('inbound: a missing or text-less quote leaves just the body', () => {
  const bodies: Partial<QqMessage>[] = [
    { msgElements: quoted('should not be used without refMsgIdx') },
    { msgElements: quoted('', [{ content_type: 'image/png', url: 'https://example.test/x.png' }]) },
    { refMsgIdx: 'REF-a' },
    { refMsgIdx: 'REF-a', msgElements: [] },
    { refMsgIdx: 'REF-a', msgElements: [{ message_type: 103 }] },
    { refMsgIdx: 'REF-a', msgElements: [{ message_type: 103, content: '   ' }] },
  ]
  for (const body of bodies) {
    assert.equal(textOf(c2c({ content: 'ok', ...body })), 'ok', JSON.stringify(body))
    assert.equal(quoteOf(c2c({ content: 'ok', ...body })), null, JSON.stringify(body))
  }
})

test('inbound: a long quote is cut to 2000 code units without splitting a surrogate pair', () => {
  // The 2000-unit cut would fall between the surrogate pair of the emoji.
  const long = `${'字'.repeat(1998)}😀tail`
  const parsed = parseInbound(c2c({ content: 'ok', refMsgIdx: 'REF-a', msgElements: quoted(long) }), [])
  if (parsed.action !== 'input') throw new Error(`expected input, got ${parsed.action}`)
  assert.equal(parsed.text, 'ok')
  assert.equal(parsed.quote?.text, `${'字'.repeat(1998)}…`)
  assert.equal(parsed.quote?.text.length, 1999)
})

test('inbound: sameChat compares scope and target', () => {
  assert.equal(sameChat({ scope: 'c2c', targetId: 'a' }, { scope: 'c2c', targetId: 'a' }), true)
  assert.equal(sameChat({ scope: 'c2c', targetId: 'a' }, { scope: 'group', targetId: 'a' }), false)
  assert.equal(sameChat({ scope: 'c2c', targetId: 'a' }, { scope: 'c2c', targetId: 'b' }), false)
})
