import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAccount,
  contextInfoOf,
  extractText,
  isWindowCommand,
  mentionsAccount,
  normalizeChatJid,
  normalizeInbound,
  normalizeJid,
  QUOTE_MAX,
  quoteBlock,
  stripAccountMentions,
  unwrapContent,
} from '../src/inbound.js'
import { OWNER, OWNER_LID, OWNER_JID, GROUP, STRANGER, CONTACT, groupMessage, selfMessage, directMessage, message } from './helpers.js'

function inbound(raw: unknown, allowedUsers: string[] = [], recentIds: ReadonlySet<string> = new Set()) {
  return normalizeInbound(raw, { account: OWNER, allowedUsers, recentIds })
}

test('inbound: normalizeJid 去掉设备后缀、转小写，c.us 当作 s.whatsapp.net', () => {
  assert.equal(normalizeJid('8613800138000:2@s.whatsapp.net'), '8613800138000@s.whatsapp.net')
  assert.equal(normalizeJid('8613800138000@S.WHATSAPP.NET'), '8613800138000@s.whatsapp.net')
  assert.equal(normalizeJid('15551234567@c.us'), '15551234567@s.whatsapp.net')
  assert.equal(normalizeJid('123456789012@lid'), '123456789012@lid')
  for (const invalid of ['', 'abc', '@s.whatsapp.net', '12345', '12345@g.us', 'status@broadcast', 'x@y', 12, null, undefined]) {
    assert.equal(normalizeJid(invalid), null, String(invalid))
  }
})

test('inbound: normalizeChatJid 接受群和用户，拒绝状态与频道', () => {
  assert.equal(normalizeChatJid('120363000000000000@g.us'), '120363000000000000@g.us')
  assert.equal(normalizeChatJid(' 15551234567@S.WhatsApp.Net '), '15551234567@s.whatsapp.net')
  assert.equal(normalizeChatJid('status@broadcast'), null)
  assert.equal(normalizeChatJid('123@newsletter'), null)
  assert.equal(normalizeChatJid('@g.us'), null)
  assert.equal(normalizeChatJid('a b@g.us'), null)
})

test('inbound: buildAccount 收集 id、lid、phoneNumber 三种别名', () => {
  const account = buildAccount({ id: '8613800138000:2@s.whatsapp.net', lid: '123456789012@lid', phoneNumber: '8613800138000@s.whatsapp.net' })!
  assert.deepEqual([...account.jids].sort(), ['123456789012@lid', '8613800138000@s.whatsapp.net'])
  assert.deepEqual([...account.userParts].sort(), ['123456789012', '8613800138000'])
  assert.ok(Object.isFrozen(account))
  // phoneNumber 也可能是纯数字
  assert.equal(buildAccount({ id: '1', phoneNumber: '15551234567' })?.jids.has('15551234567@s.whatsapp.net'), true)
  assert.equal(buildAccount(undefined), null)
  assert.equal(buildAccount({ id: 'not-a-jid' }), null)
})

test('inbound: unwrapContent 拆掉五种类包装', () => {
  const inner = { conversation: 'hi' }
  for (const key of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'documentWithCaptionMessage']) {
    assert.deepEqual(unwrapContent({ [key]: { message: inner } }), inner, key)
    assert.deepEqual(unwrapContent({ ephemeralMessage: { message: { [key]: { message: inner } } } }), inner, `nested ${key}`)
  }
  // 编辑不是新的输入：不拆
  assert.deepEqual(unwrapContent({ editedMessage: { message: inner } }), { editedMessage: { message: inner } })
  assert.equal(unwrapContent(undefined), undefined)
})

test('inbound: extractText 依次取 conversation、extendedTextMessage.text、图片/视频/文档的说明文字', () => {
  assert.equal(extractText({ conversation: 'plain' }), 'plain')
  assert.equal(extractText({ conversation: '  ', extendedTextMessage: { text: 'extended' } }), 'extended')
  assert.equal(extractText({ imageMessage: { caption: 'photo' } }), 'photo')
  assert.equal(extractText({ videoMessage: { caption: 'video' } }), 'video')
  assert.equal(extractText({ documentMessage: { caption: 'doc' } }), 'doc')
  assert.equal(extractText({ imageMessage: {} }), '')
  assert.equal(extractText({ reactionMessage: { text: '👍' } }), '')
  assert.equal(extractText({ protocolMessage: { type: 1 } }), '')
  assert.equal(extractText(null), '')
})

test('inbound: contextInfoOf 在四种消息上找 contextInfo', () => {
  for (const key of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage']) {
    assert.deepEqual(contextInfoOf({ [key]: { contextInfo: { mentionedJid: [] } } }), { mentionedJid: [] }, key)
  }
  assert.equal(contextInfoOf({ conversation: 'x' }), null)
  assert.equal(contextInfoOf({ extendedTextMessage: { text: 'x' } }), null)
})

test('inbound: mentionsAccount 只看平台 @ 名单，接受账号的任何别名', () => {
  assert.equal(mentionsAccount({ mentionedJid: [CONTACT, OWNER_JID] }, OWNER), true)
  assert.equal(mentionsAccount({ mentionedJid: [`${OWNER_LID}`] }, OWNER), true)
  assert.equal(mentionsAccount({ mentionedJid: ['8613800138000:5@s.whatsapp.net'] }, OWNER), true)
  assert.equal(mentionsAccount({ mentionedJid: [CONTACT] }, OWNER), false)
  assert.equal(mentionsAccount({ mentionedJid: 'not-an-array' }, OWNER), false)
  assert.equal(mentionsAccount(null, OWNER), false)
})

test('inbound: stripAccountMentions 删除所有 @登录账号，保留其他人的 @', () => {
  assert.equal(stripAccountMentions('@8613800138000 hello', OWNER), ' hello')
  assert.equal(stripAccountMentions('hello @8613800138000, @123456789012 again @8613800138000', OWNER), 'hello ,  again ')
  assert.equal(stripAccountMentions('@15551234567 keep @123456789012', OWNER), '@15551234567 keep ')
  assert.equal(stripAccountMentions('foo@1234567890.com mail@8613800138000 x_@8613800138000', OWNER), 'foo@1234567890.com mail@8613800138000 x_@8613800138000')
  assert.equal(stripAccountMentions('@@8613800138000', OWNER), '@@8613800138000')
})

test('inbound: quoteBlock 每行以 > 开头并以换行结束', () => {
  assert.equal(quoteBlock({ quotedMessage: { conversation: 'first\nsecond' } }), '> first\n> second\n')
  assert.equal(quoteBlock({ quotedMessage: { conversation: 'a\r\nb\rc\n\n\n' } }), '> a\n> b\n> c\n')
  assert.equal(quoteBlock({ quotedMessage: { extendedTextMessage: { text: 'quoted' } } }), '> quoted\n')
  assert.equal(quoteBlock({ quotedMessage: { ephemeralMessage: { message: { conversation: 'wrapped' } } } }), '> wrapped\n')
  // 中间的空行也要有 > 前缀
  assert.equal(quoteBlock({ quotedMessage: { conversation: 'a\n\nb' } }), '> a\n> \n> b\n')
})

test('inbound: quoteBlock 取不到文字时省略；超长时截断且不切开代理对', () => {
  assert.equal(quoteBlock({ quotedMessage: { imageMessage: {} } }), '')
  assert.equal(quoteBlock({}), '')
  assert.equal(quoteBlock(null), '')
  const long = 'ab'.repeat(QUOTE_MAX) + '😀' + 'tail'
  const block = quoteBlock({ quotedMessage: { conversation: long } })
  const quoted = block.slice(2, -1)
  assert.equal(quoted.endsWith('…'), true)
  assert.equal(quoted.includes('tail'), false)
  assert.ok(quoted.length <= QUOTE_MAX)
  // 截断点不落在代理对中间：省略号之前不是孤立的高位代理
  assert.equal(/[\uD800-\uDBFF]$/.test(quoted.slice(0, -1)), false)
})

test('inbound: isWindowCommand 只认去掉首尾空白后恰好相等的正文', () => {
  assert.equal(isWindowCommand('/set-window-here'), true)
  assert.equal(isWindowCommand('  /set-window-here\n'), true)
  for (const no of ['/set-window-here now', '/set-window-here\nmore', '/SET-WINDOW-HERE', 'please /set-window-here', '> /set-window-here', '', 42]) {
    assert.equal(isWindowCommand(no), false, String(no))
  }
})

test('inbound: 自聊的消息被接受，kind 为 self', () => {
  const result = inbound(selfMessage('hello'))
  assert.deepEqual(result, { action: 'accept', chat: OWNER_JID, id: (result as { id: string }).id, kind: 'self', body: 'hello', quote: '' })
  assert.equal(inbound(message({ remoteJid: OWNER_LID, fromMe: true }, { conversation: 'lid' })).action, 'accept')
  assert.equal(inbound(message({ remoteJid: '999999999@s.whatsapp.net', remoteJidAlt: OWNER_LID, fromMe: true }, { conversation: 'alt' })).action, 'accept')
})

test('inbound: 没有正文、系统事件、非法聊天、已登记的 id 都被忽略', () => {
  assert.equal(inbound(selfMessage('   ')).action, 'ignore')
  assert.equal(inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { imageMessage: {} })).action, 'ignore')
  assert.equal(inbound(selfMessage('x', { messageStubType: 32 })).action, 'ignore')
  assert.equal(inbound(selfMessage('x', { messageStubType: 0 })).action, 'accept')
  assert.equal(inbound(message({ remoteJid: 'status@broadcast', fromMe: false }, { conversation: 'x' })).action, 'ignore')
  assert.equal(inbound(message({ remoteJid: '123@newsletter', fromMe: false }, { conversation: 'x' })).action, 'ignore')
  const recent = new Set(['MSG-SEEN'])
  assert.equal(inbound(message({ remoteJid: OWNER_JID, fromMe: true, id: 'MSG-SEEN' }, { conversation: 'x' }), [], recent).action, 'ignore')
  assert.equal(inbound(null).action, 'ignore')
  assert.equal(inbound({ message: { conversation: 'no key' } }).action, 'ignore')
})

test('inbound: 所有者在手机上发给别人、以及本 backend 发到别的对话的消息被忽略', () => {
  assert.equal(inbound(message({ remoteJid: CONTACT, fromMe: true }, { conversation: 'x' }), [CONTACT]).action, 'ignore')
})

test('inbound: 私聊按名单放行；不在名单里返回 reject 并带发送者的 JID', () => {
  const allowed = inbound(directMessage(CONTACT, 'hi'), [CONTACT])
  assert.equal(allowed.action, 'accept')
  assert.equal((allowed as { kind: string }).kind, 'direct')
  // 备用地址命中名单也算
  assert.equal(inbound(directMessage(OWNER_LID, 'hi'), ['8613800138000@s.whatsapp.net']).action, 'accept')
  const rejected = inbound(directMessage(STRANGER, 'hi'), [CONTACT])
  assert.deepEqual(rejected, { action: 'reject', chat: STRANGER, senderJids: [STRANGER] })
})

test('inbound: 群消息必须 @ 登录账号，正文里的 @ 被剔除', () => {
  const result = inbound(groupMessage(CONTACT, '@8613800138000 please help @15551234567'), [CONTACT])
  assert.equal(result.action, 'accept')
  assert.deepEqual(
    { kind: (result as { kind: string }).kind, chat: (result as { chat: string }).chat, body: (result as { body: string }).body },
    { kind: 'group', chat: GROUP, body: 'please help @15551234567' },
  )
  // 没有 @：即使引用了登录账号也不算
  assert.equal(inbound(groupMessage(CONTACT, 'help', { mention: false }), [CONTACT]).action, 'ignore')
  // 只 @ 登录账号
  assert.equal(inbound(groupMessage(CONTACT, '@8613800138000'), [CONTACT]).action, 'ignore')
  // 不在名单里的成员
  const rejected = inbound(groupMessage(STRANGER, '@8613800138000 hi'), [CONTACT])
  assert.equal(rejected.action, 'reject')
  // 所有者本人在群里 @：始终允许
  assert.equal(inbound(groupMessage(OWNER_JID, '@8613800138000 hi', { fromMe: true })).action, 'accept')
  // 发送者信息缺失
  assert.equal(inbound(message({ remoteJid: GROUP, fromMe: false }, { extendedTextMessage: { text: 'x', contextInfo: { mentionedJid: [OWNER_JID] } } })).action, 'ignore')
})

test('inbound: 引用块拼在正文前；引用里的 @ 不剔除', () => {
  const result = inbound(groupMessage(CONTACT, '@8613800138000 and yours?', { quoted: '@8613800138000 earlier' }), [CONTACT])
  assert.equal((result as { quote: string }).quote + (result as { body: string }).body, '> @8613800138000 earlier\nand yours?')
  const quoted = message(
    { remoteJid: OWNER_JID, fromMe: true },
    { extendedTextMessage: { text: 'see this', contextInfo: { quotedMessage: { conversation: 'earlier note' } } } },
  )
  assert.equal((inbound(quoted) as { quote: string }).quote, '> earlier note\n')
})
