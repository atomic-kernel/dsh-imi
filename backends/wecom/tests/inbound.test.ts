import assert from 'node:assert/strict'
import test from 'node:test'

import { buildQuote, extractText, parseInbound, sameTarget, stripBotMention } from '../src/inbound.js'

import { groupFrame, singleFrame } from './helpers.js'

/** The platform frame wrapping a message body. */
function frameOf(body: Record<string, unknown>): unknown {
  return { cmd: 'aibot_msg_callback', headers: { req_id: 'r' }, body }
}
const singleChat = (overrides: Record<string, unknown> = {}): unknown => frameOf(singleFrame(overrides))
const groupChat = (overrides: Record<string, unknown> = {}): unknown => frameOf(groupFrame(overrides))

const singleTarget = { chatId: 'user-1', chatType: 'single' } as const
const groupTarget = { chatId: 'chat-1', chatType: 'group' } as const

test('inbound: a single-chat text frame becomes input with its text unchanged', () => {
  const parsed = parseInbound(singleChat({ text: { content: '  @RobotA 你好  ' } }), [], null)
  assert.deepEqual(parsed, { kind: 'input', target: singleTarget, senderId: 'user-1', text: '@RobotA 你好' })
})

test('inbound: a group frame becomes input with the bot mention stripped', () => {
  const parsed = parseInbound(groupChat(), [], null)
  assert.deepEqual(parsed, { kind: 'input', target: groupTarget, senderId: 'user-1', text: 'hello' })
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
  ignored(groupChat({ msgtype: 'image', image: { url: 'x', aeskey: 'k' }, text: undefined }), 'unsupported')
  ignored(groupChat({ msgtype: 'file', file: { url: 'x' } }), 'unsupported')
  ignored(groupChat({ msgtype: 'video', video: { url: 'x' } }), 'unsupported')
  ignored(groupChat({ msgtype: 'voice', voice: { content: 'hi' } }), 'unsupported') // voice transcripts are not taken
  ignored(singleChat({ text: { content: ' \n ' } }), 'unsupported')
  ignored(singleChat({ text: {} }), 'unsupported')
  ignored(groupChat({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'image', image: { url: 'x' } }] }, text: undefined }), 'unsupported')
  ignored(groupChat({ text: { content: '@RobotA' } }), 'unsupported') // only the mention
  ignored(groupChat({ text: { content: '   ' } }), 'unsupported')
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

test('inbound: mixed messages take their text items in order', () => {
  const body = singleChat({
    msgtype: 'mixed',
    text: undefined,
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: 'first' } },
        { msgtype: 'image', image: { url: 'x' } },
        { msgtype: 'text', text: { content: 'second' } },
        { msgtype: 'text' },
      ],
    },
  })
  assert.deepEqual(parseInbound(body, [], null), { kind: 'input', target: singleTarget, senderId: 'user-1', text: 'first\nsecond' })
})

test('inbound: /set-window-here is a command only when it is the whole body', () => {
  assert.deepEqual(parseInbound(groupChat({ text: { content: '@RobotA /set-window-here' } }), [], null), { kind: 'command', target: groupTarget })
  assert.deepEqual(parseInbound(singleChat({ text: { content: '  /set-window-here\n' } }), [], null), { kind: 'command', target: singleTarget })
  assert.deepEqual(
    parseInbound(singleChat({ quote: { msgtype: 'text', text: { content: 'look here' } }, text: { content: '/set-window-here' } }), [], null),
    { kind: 'command', target: singleTarget },
  )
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

test('inbound: quote block', () => {
  const quote = (content: string): Record<string, unknown> => ({ msgtype: 'text', text: { content } })
  const textOf = (frame: unknown): string => (parseInbound(frame, [], null) as { text: string }).text
  assert.equal(textOf(singleChat({ quote: quote('first\r\nsecond\r\n\r\n'), text: { content: 'reply' } })), '> first\n> second\nreply')
  // Blank lines inside the quote become "> "; CRLF is normalised.
  assert.equal(buildQuote(quote('a\r\n\r\nb\n\n')), '> a\n> \n> b\n')
  // The mention is stripped from the body before the quote is attached; the quote keeps its own "@".
  const parsed = parseInbound(groupChat({ quote: quote('@RobotA said so'), text: { content: '@RobotA @RobotA ok' } }), [], 'RobotA')
  assert.equal((parsed as { text: string }).text, '> @RobotA said so\nok')
  // Quotes without text are omitted.
  assert.equal(buildQuote({ msgtype: 'image', image: { url: 'x' } }), '')
  assert.equal(buildQuote({ msgtype: 'text', text: { content: '  \n ' } }), '')
  assert.equal(buildQuote(undefined), '')
  assert.equal(textOf(singleChat({ quote: { msgtype: 'image', image: { url: 'x' } } })), 'hello')
})

test('inbound: a long quote is clipped without splitting a surrogate pair', () => {
  const text = `${'a'.repeat(1999)}😀tail`
  const block = buildQuote({ msgtype: 'text', text: { content: text } })
  const clipped = block.slice('> '.length, -2) // drop the prefix and the final "\n"
  assert.equal(clipped.length, 1999) // 1999 letters; the pair does not fit any more
  assert.ok(clipped.endsWith('a'))
  assert.equal(block.slice(-2), '…\n')
})

test('inbound: extractText', () => {
  assert.equal(extractText({ msgtype: 'text', text: { content: 'x' } }), 'x')
  assert.equal(extractText({ msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: 'a' } }, { msgtype: 'image' }] } }), 'a')
  assert.equal(extractText({ msgtype: 'mixed', mixed: {} }), null)
  assert.equal(extractText({ msgtype: 'image' }), null)
  assert.equal(extractText(null), null)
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
