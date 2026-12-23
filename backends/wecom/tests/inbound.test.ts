import assert from 'node:assert/strict'
import test from 'node:test'

import { contentDispositionName, extractText, mediaRefs, parseInbound, quotedText, quoteOf, sameTarget, stripBotMention } from '../src/inbound.js'

import { groupFrame, singleFrame } from './helpers.js'

/** The platform frame wrapping a message body. */
function frameOf(body: Record<string, unknown>): unknown {
  return { cmd: 'aibot_msg_callback', headers: { req_id: 'r' }, body }
}
const singleChat = (overrides: Record<string, unknown> = {}): unknown => frameOf(singleFrame(overrides))
const groupChat = (overrides: Record<string, unknown> = {}): unknown => frameOf(groupFrame(overrides))

const singleTarget = { chatId: 'user-1', chatType: 'single' } as const
const groupTarget = { chatId: 'chat-1', chatType: 'group' } as const

const textQuote = (content: string): Record<string, unknown> => ({ msgtype: 'text', text: { content } })
const imageBody = { url: 'https://cos.example.com/a?sign=x', aeskey: 'k' }

test('inbound: a single-chat text frame becomes input with its text unchanged', () => {
  const parsed = parseInbound(singleChat({ text: { content: '  @RobotA 你好  ' } }), [], null)
  assert.deepEqual(parsed, { kind: 'input', target: singleTarget, senderId: 'user-1', text: '@RobotA 你好', media: [], quote: null })
})

test('inbound: a group frame becomes input with the bot mention stripped', () => {
  const parsed = parseInbound(groupChat(), [], null)
  assert.deepEqual(parsed, { kind: 'input', target: groupTarget, senderId: 'user-1', text: 'hello', media: [], quote: null })
})

test('inbound: frames that are ignored', () => {
  const ignored = (frame: unknown, reason: string): void => {
    const parsed = parseInbound(frame, [], null)
    assert.equal(parsed.kind, 'ignore', JSON.stringify(frame))
    assert.equal((parsed as { reason: string }).reason, reason)
  }
  ignored({ cmd: 'aibot_event_callback', body: {} }, 'unsupported')
  ignored({ cmd: 'aibot_msg_callback', body: 'text' }, 'unsupported')
  ignored({ cmd: 'aibot_msg_callback' }, 'unsupported')
  ignored(null, 'unsupported')
  ignored(singleChat({ compat_info: { source: 'ai_assistant' } }), 'unsupported')
  assert.equal(parseInbound(singleChat({ compat_info: null }), [], null).kind, 'input') // a null compat_info is treated as absent
  ignored(singleChat({ chattype: 'channel' }), 'unsupported')
  ignored(singleChat({ from: { userid: 'bot-1' } }), 'bot') // the bot's own id
  ignored(singleChat({ from: {} }), 'missing-fields')
  ignored(groupChat({ chatid: undefined }), 'missing-fields')
  ignored(groupChat({ msgtype: 'video', video: { url: 'https://x', aeskey: 'k' } }), 'unsupported') // no text, no downloadable media
  ignored(groupChat({ msgtype: 'stream', stream: { content: 'partial' } }), 'unsupported')
  ignored(singleChat({ msgtype: 'text', text: { content: ' \n ' } }), 'unsupported')
  ignored(singleChat({ text: {} }), 'unsupported')
  ignored(groupChat({ msgtype: 'mixed', mixed: {} }), 'unsupported')
  ignored(groupChat({ text: { content: '@RobotA' } }), 'unsupported') // only the mention, no media
  ignored(groupChat({ text: { content: '   ' } }), 'unsupported')
})

test('inbound: a mixed image item without usable fields is still media (a placeholder later), not an ignore', () => {
  const parsed = parseInbound(groupChat({ msgtype: 'mixed', text: undefined, mixed: { msg_item: [{ msgtype: 'image' }] } }), [], null)
  assert.equal(parsed.kind, 'input')
  assert.deepEqual((parsed as { media: unknown }).media, [{ kind: 'image', url: null, aesKey: null }])
})

test('inbound: a group message with only the mention but a quote is input; a blank quote does not count, a quoted image does', () => {
  const quoted = parseInbound(groupChat({ text: { content: '@RobotA' }, quote: textQuote('q') }), [], 'RobotA')
  assert.equal(quoted.kind, 'input')
  assert.equal((quoted as { text: string }).text, '')
  assert.deepEqual((quoted as { quote: unknown }).quote, { text: 'q', media: [] })
  assert.deepEqual(parseInbound(groupChat({ text: { content: '@RobotA' }, quote: textQuote('   ') }), [], 'RobotA'), { kind: 'ignore', reason: 'unsupported', senderId: 'user-1' })
  const image = parseInbound(groupChat({ text: { content: '@RobotA' }, quote: { msgtype: 'image', image: imageBody } }), [], 'RobotA')
  assert.equal(image.kind, 'input')
  assert.equal((image as { quote: { media: readonly unknown[] } }).quote.media.length, 1)
})

test('inbound: images, files and voice transcripts are input; video is not', () => {
  const image = parseInbound(singleChat({ msgtype: 'image', text: undefined, image: imageBody }), [], null)
  assert.deepEqual(image, { kind: 'input', target: singleTarget, senderId: 'user-1', text: '', media: [{ kind: 'image', url: imageBody.url, aesKey: 'k' }], quote: null })
  const file = parseInbound(singleChat({ msgtype: 'file', text: undefined, file: imageBody }), [], null)
  assert.deepEqual((file as { media: unknown }).media, [{ kind: 'file', url: imageBody.url, aesKey: 'k' }])
  const voice = parseInbound(singleChat({ msgtype: 'voice', text: undefined, voice: { content: '  帮我看看  ' } }), [], null)
  assert.deepEqual(voice, { kind: 'input', target: singleTarget, senderId: 'user-1', text: '帮我看看', media: [], quote: null })
  assert.equal(extractText({ msgtype: 'voice', voice: { content: 'x' } }), 'x')
  assert.equal(extractText({ msgtype: 'voice' }), null)
})

test('inbound: a mixed message takes its text and its image items in order', () => {
  const body = singleChat({
    msgtype: 'mixed',
    text: undefined,
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: 'first' } },
        { msgtype: 'image', image: { url: 'https://x/1', aeskey: 'k1' } },
        { msgtype: 'text', text: { content: 'second' } },
        { msgtype: 'text' },
        { msgtype: 'image', image: { url: 'https://x/2', aeskey: 'k2' } },
      ],
    },
  })
  assert.deepEqual(parseInbound(body, [], null), {
    kind: 'input',
    target: singleTarget,
    senderId: 'user-1',
    text: 'first\nsecond',
    media: [
      { kind: 'image', url: 'https://x/1', aesKey: 'k1' },
      { kind: 'image', url: 'https://x/2', aesKey: 'k2' },
    ],
    quote: null,
  })
  // Only images: still input, with an empty text.
  const onlyImages = parseInbound(groupChat({ msgtype: 'mixed', text: undefined, mixed: { msg_item: [{ msgtype: 'image', image: { url: 'https://x/1', aeskey: 'k1' } }] } }), [], null)
  assert.equal(onlyImages.kind, 'input')
  assert.equal((onlyImages as { text: string }).text, '')
  // In a group the mention is stripped from the text; the image stays.
  const mentioned = parseInbound(groupChat({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'image', image: { url: 'https://x/1', aeskey: 'k1' } }] } }), [], 'RobotA')
  assert.equal(mentioned.kind, 'input')
  assert.equal((mentioned as { text: string }).text, '')
})

test('inbound: mediaRefs', () => {
  assert.deepEqual(mediaRefs({ msgtype: 'image', image: imageBody }), [{ kind: 'image', url: imageBody.url, aesKey: 'k' }])
  assert.deepEqual(mediaRefs({ msgtype: 'file', file: imageBody }), [{ kind: 'file', url: imageBody.url, aesKey: 'k' }])
  assert.deepEqual(mediaRefs({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: 'a' } }, { msgtype: 'image', image: { url: 'https://x/1', aeskey: 'k1' } }, { msgtype: 'image', image: { url: 'https://x/2', aeskey: 'k2' } }] } }), [
    { kind: 'image', url: 'https://x/1', aesKey: 'k1' },
    { kind: 'image', url: 'https://x/2', aesKey: 'k2' },
  ])
  assert.deepEqual(mediaRefs({ msgtype: 'text', text: { content: 'a' } }), [])
  assert.deepEqual(mediaRefs({ msgtype: 'voice', voice: { content: 'a' } }), [])
  assert.deepEqual(mediaRefs({ msgtype: 'video', video: imageBody }), [])
  assert.deepEqual(mediaRefs(null), [])
  // Not https / missing → null, so the runtime leaves a placeholder instead of fetching.
  assert.deepEqual(mediaRefs({ msgtype: 'image', image: { url: 'http://x/1', aeskey: 'k' } }), [{ kind: 'image', url: null, aesKey: 'k' }])
  assert.deepEqual(mediaRefs({ msgtype: 'image', image: { url: 'u', aeskey: 'k' } }), [{ kind: 'image', url: null, aesKey: 'k' }])
  assert.deepEqual(mediaRefs({ msgtype: 'file', file: { url: 'https://x/1' } }), [{ kind: 'file', url: 'https://x/1', aesKey: null }])
  assert.deepEqual(mediaRefs({ msgtype: 'file', file: { aeskey: 'k' } }), [{ kind: 'file', url: null, aesKey: 'k' }])
  assert.deepEqual(mediaRefs({ msgtype: 'image' }), [{ kind: 'image', url: null, aesKey: null }])
})

test('inbound: quoteOf keeps text and media of the quoted message; nothing usable → null', () => {
  assert.deepEqual(quoteOf({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: 'look' } }, { msgtype: 'image', image: imageBody }] } }), {
    text: 'look',
    media: [{ kind: 'image', url: imageBody.url, aesKey: 'k' }],
  })
  assert.deepEqual(quoteOf({ msgtype: 'image', image: imageBody }), { text: '', media: [{ kind: 'image', url: imageBody.url, aesKey: 'k' }] })
  assert.deepEqual(quoteOf({ msgtype: 'file', file: imageBody }), { text: '', media: [{ kind: 'file', url: imageBody.url, aesKey: 'k' }] })
  assert.deepEqual(quoteOf(textQuote('just words')), { text: 'just words', media: [] })
  assert.deepEqual(quoteOf({ msgtype: 'voice', voice: { content: 'said' } }), { text: 'said', media: [] })
  assert.equal(quoteOf({ msgtype: 'video', video: imageBody }), null)
  assert.equal(quoteOf({ msgtype: 'text', text: { content: ' \n ' } }), null)
  assert.deepEqual(quoteOf({ msgtype: 'image', image: { url: 'x' } }), { text: '', media: [{ kind: 'image', url: null, aesKey: null }] }) // unusable media still becomes a placeholder
  assert.equal(quoteOf(undefined), null)
  assert.equal(quoteOf('text'), null)
})

test('inbound: the bot check needs a real sender id, so a missing one is reported as missing fields', () => {
  const parsed = parseInbound(singleChat({ aibotid: undefined, from: {} }), [], null)
  assert.equal((parsed as { reason: string }).reason, 'missing-fields')
})

test('inbound: allowedUsers filters by sender userid', () => {
  const allowed = parseInbound(singleChat(), ['user-1'], null)
  assert.equal(allowed.kind, 'input')
  const denied = parseInbound(singleChat({ from: { userid: 'user-2' } }), ['user-1'], null)
  assert.deepEqual(denied, { kind: 'ignore', reason: 'not-allowed', senderId: 'user-2' })
  assert.equal(parseInbound(singleChat(), ['someone-else'], null).kind, 'ignore')
})

test('inbound: /set-window-here is a command only when it is the whole body; attached media is not an excuse', () => {
  assert.deepEqual(parseInbound(groupChat({ text: { content: '@RobotA /set-window-here' } }), [], null), { kind: 'command', target: groupTarget })
  assert.deepEqual(parseInbound(singleChat({ text: { content: '  /set-window-here\n' } }), [], null), { kind: 'command', target: singleTarget })
  assert.deepEqual(
    parseInbound(singleChat({ quote: textQuote('look here'), text: { content: '/set-window-here' } }), [], null),
    { kind: 'command', target: singleTarget },
  )
  // Text plus an image: the text is the command, so the image is never downloaded.
  assert.deepEqual(parseInbound(singleChat({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: '/set-window-here' } }, { msgtype: 'image', image: imageBody }] } }), [], null), {
    kind: 'command',
    target: singleTarget,
  })
  for (const content of ['/set-window-here now', 'now /set-window-here', '/set-window-here\nmore', '/SET-WINDOW-HERE', '/set-window-here/x']) {
    const parsed = parseInbound(singleChat({ text: { content } }), [], null)
    assert.equal(parsed.kind, 'input', content)
    assert.equal((parsed as { text: string }).text, content)
  }
})

test('inbound: user-typed "> " lines stay part of the body', () => {
  const parsed = parseInbound(singleChat({ text: { content: '> not a quote\n> still mine\nbody' } }), [], null)
  assert.equal((parsed as { text: string }).text, '> not a quote\n> still mine\nbody')
})

test('inbound: quote is the quoted text and media as its own field (raw, no "> "); the core quotes it', () => {
  const parsedOf = (frame: unknown) => parseInbound(frame, [], null) as { text: string; quote: { text: string } | null }
  const first = parsedOf(singleChat({ quote: textQuote('first\r\nsecond\r\n\r\n'), text: { content: 'reply' } }))
  assert.equal(first.text, 'reply')
  assert.equal(first.quote?.text, 'first\nsecond')
  // Blank lines inside the quote are kept; CRLF is normalised.
  assert.equal(quotedText(textQuote('a\r\n\r\nb\n\n')), 'a\n\nb')
  // The mention is stripped from the body; the quote keeps its own "@".
  const group = parseInbound(groupChat({ quote: textQuote('@RobotA said so'), text: { content: '@RobotA @RobotA ok' } }), [], 'RobotA') as { text: string; quote: { text: string } | null }
  assert.equal(group.text, 'ok')
  assert.equal(group.quote?.text, '@RobotA said so')
  // A quote with nothing usable is omitted (null → the runtime passes no quote bubble).
  assert.equal(parsedOf(singleChat({ quote: { msgtype: 'video', video: imageBody } })).quote, null)
  assert.equal(parsedOf(singleChat({ quote: { msgtype: 'text', text: { content: ' \n ' } } })).quote, null)
  assert.equal(parsedOf(singleChat({})).quote, null)
  // An image quote carries the image, not a text.
  assert.deepEqual(parsedOf(singleChat({ quote: { msgtype: 'image', image: imageBody } })).quote, { text: '', media: [{ kind: 'image', url: imageBody.url, aesKey: 'k' }] } as unknown)
})

test('inbound: a long quote is clipped without splitting a surrogate pair', () => {
  const text = `${'a'.repeat(1999)}😀tail`
  const clipped = quotedText(textQuote(text))
  assert.equal(clipped.length, 2000) // 1999 letters + the ellipsis; the pair does not fit any more
  assert.ok(clipped.endsWith('a…'))
})

test('inbound: extractText', () => {
  assert.equal(extractText({ msgtype: 'text', text: { content: 'x' } }), 'x')
  assert.equal(extractText({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: 'a' } }, { msgtype: 'image' }] } }), 'a')
  assert.equal(extractText({ msgtype: 'mixed', mixed: {} }), null)
  assert.equal(extractText({ msgtype: 'image' }), null)
  assert.equal(extractText(null), null)
})

test('inbound: contentDispositionName prefers filename* and decodes percent escapes', () => {
  assert.equal(contentDispositionName(`attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf`), '报告.pdf')
  assert.equal(contentDispositionName(`attachment; filename*=UTF-8''report%20v2.pdf; size=1`), 'report v2.pdf')
  assert.equal(contentDispositionName('attachment; filename="report v2.pdf"'), 'report v2.pdf')
  assert.equal(contentDispositionName('attachment; filename=report.pdf; size=1'), 'report.pdf')
  assert.equal(contentDispositionName('attachment; filename="%E5%B9%B4%E5%BA%A6.zip"'), '年度.zip')
  assert.equal(contentDispositionName('attachment; filename="100%.pdf"'), '100%.pdf') // a literal "%" is not an escape
  assert.equal(contentDispositionName('inline'), undefined)
  assert.equal(contentDispositionName(''), undefined)
  assert.equal(contentDispositionName(null), undefined)
})

test('inbound: sameTarget compares chat type and id', () => {
  assert.equal(sameTarget(singleTarget, { chatId: 'user-1', chatType: 'single' }), true)
  assert.equal(sameTarget(singleTarget, { chatId: 'user-1', chatType: 'group' }), false)
  assert.equal(sameTarget(groupTarget, { chatId: 'chat-2', chatType: 'group' }), false)
})

test('inbound: stripBotMention', () => {
  // Without a name: the leading "@word" goes, nothing else.
  assert.equal(stripBotMention('@RobotA 帮我看看日志', null), '帮我看看日志')
  assert.equal(stripBotMention('  @RobotA\u2005你好', null), '你好') // U+2005 counts as whitespace
  assert.equal(stripBotMention('@RobotA', null), '')
  assert.equal(stripBotMention('@DSH 助手 帮我看看日志', null), '助手 帮我看看日志')
  assert.equal(stripBotMention('@alice @RobotA 在吗', null), '@RobotA 在吗')
  assert.equal(stripBotMention('no mention here', null), 'no mention here')
  // With a name: every `@name` goes, other users' mentions stay.
  assert.equal(stripBotMention('@DSH 助手 帮我看看日志', 'DSH 助手'), ' 帮我看看日志')
  assert.equal(stripBotMention('@RobotA @RobotA 在吗', 'RobotA'), '  在吗')
  assert.equal(stripBotMention('@RobotA @alice 在吗', 'RobotA'), ' @alice 在吗')
  assert.equal(stripBotMention('@alice @RobotA 在吗', 'RobotA'), '@alice  在吗')
  assert.equal(stripBotMention('请 @RobotA 看看 @RobotA', 'RobotA'), '请  看看 ')
  // A letter or digit right after the name is not a hit, so a name that is a prefix of another does not match;
  // the call then falls back to removing the leading "@word".
  assert.equal(stripBotMention('@RobotA 你好', 'Robot'), '你好')
  assert.equal(stripBotMention('@Robot2 你好', 'Robot'), '你好')
  assert.equal(stripBotMention('@Robot-2 你好', 'Robot'), '-2 你好') // a symbol after the name still counts as a hit
  // A name with regex metacharacters is matched literally.
  assert.equal(stripBotMention('a @c++ b', 'c++'), 'a  b')
})
