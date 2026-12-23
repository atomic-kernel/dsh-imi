import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAccount,
  contextInfoOf,
  extractText,
  isWindowCommand,
  mediaKind,
  mentionsAccount,
  normalizeChatJid,
  normalizeInbound,
  normalizeJid,
  QUOTE_MAX,
  quoteOf,
  quotedText,
  stripAccountMentions,
  unwrapContent,
} from '../src/inbound.js'
import { OWNER, OWNER_LID, OWNER_JID, GROUP, STRANGER, CONTACT, groupMessage, selfMessage, directMessage, message } from './helpers.js'

function inbound(raw: unknown, allowedUsers: string[] = [], recentIds: ReadonlySet<string> = new Set()) {
  return normalizeInbound(raw, { account: OWNER, allowedUsers, recentIds })
}

/** 被接受的结果里关心的几个字段。 */
function pick(result: ReturnType<typeof normalizeInbound>, keys: readonly string[]) {
  assert.equal(result.action, 'accept')
  return Object.fromEntries(keys.map((key) => [key, (result as Record<string, unknown>)[key]]))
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

test('inbound: mediaKind 把图片、文档、不下载的类型分别认成 image / file / notice', () => {
  assert.deepEqual(mediaKind({ imageMessage: {} }), [{ kind: 'image', mediaType: 'image/jpeg' }])
  assert.deepEqual(mediaKind({ imageMessage: { mimetype: 'IMAGE/WEBP; charset=utf-8' } }), [{ kind: 'image', mediaType: 'image/webp' }])
  // 以文档形式发送的图片当图片
  assert.deepEqual(mediaKind({ documentMessage: { mimetype: 'image/png', fileName: 'shot.png' } }), [{ kind: 'image', mediaType: 'image/png', name: 'shot.png' }])
  assert.deepEqual(mediaKind({ documentMessage: { mimetype: 'application/pdf', fileName: 'x.pdf' } }), [{ kind: 'file', mediaType: 'application/pdf', name: 'x.pdf' }])
  // fileName 缺省 'file'，mimetype 缺失为 undefined；没有 mimetype 的图片文档按文件处理
  assert.deepEqual(mediaKind({ documentMessage: { mimetype: 'application/zip' } }), [{ kind: 'file', mediaType: 'application/zip', name: 'file' }])
  assert.deepEqual(mediaKind({ documentMessage: { fileName: 'x.bin' } }), [{ kind: 'file', mediaType: undefined, name: 'x.bin' }])
  assert.deepEqual(mediaKind({ documentMessage: { mimetype: ';', fileName: '' } }), [{ kind: 'file', mediaType: undefined, name: 'file' }])
  for (const [key, text] of [
    ['videoMessage', '[视频]'],
    ['ptvMessage', '[视频]'],
    ['audioMessage', '[语音]'],
    ['stickerMessage', '[贴纸]'],
    ['locationMessage', '[位置]'],
    ['liveLocationMessage', '[位置]'],
    ['contactMessage', '[联系人]'],
    ['contactsArrayMessage', '[联系人]'],
  ]) {
    assert.deepEqual(mediaKind({ [key]: {} }), [{ kind: 'notice', text }], key)
  }
  // 没有媒体：文字、协议消息、表情回应、投票、模板、按钮、相册预告
  for (const content of [
    { conversation: 'hi' },
    { extendedTextMessage: { text: 'hi' } },
    { protocolMessage: { type: 1 } },
    { reactionMessage: { text: '👍' } },
    { pollCreationMessage: { name: '?' } },
    { templateMessage: { hydratedTemplate: {} } },
    { buttonsMessage: { contentText: 'hi' } },
    { interactiveMessage: {} },
    { albumMessage: {} },
    null,
    undefined,
  ]) {
    assert.deepEqual(mediaKind(content), [], JSON.stringify(content))
  }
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

test('inbound: quotedText 是被引用的原文字（不加 >，核心来加），换行归一、尾部空行去掉', () => {
  assert.equal(quotedText({ quotedMessage: { conversation: 'first\nsecond' } }), 'first\nsecond')
  assert.equal(quotedText({ quotedMessage: { conversation: 'a\r\nb\rc\n\n\n' } }), 'a\nb\nc')
  assert.equal(quotedText({ quotedMessage: { extendedTextMessage: { text: 'quoted' } } }), 'quoted')
  assert.equal(quotedText({ quotedMessage: { ephemeralMessage: { message: { conversation: 'wrapped' } } } }), 'wrapped')
  // 中间的空行也要有 > 前缀
  assert.equal(quotedText({ quotedMessage: { conversation: 'a\n\nb' } }), 'a\n\nb') // 中间空行保留
})

test('inbound: quotedText 取不到文字时省略；超长时截断且不切开代理对', () => {
  assert.equal(quotedText({ quotedMessage: { imageMessage: {} } }), '')
  assert.equal(quotedText({}), '')
  assert.equal(quotedText(null), '')
  const long = 'ab'.repeat(QUOTE_MAX) + '😀' + 'tail'
  const quoted = quotedText({ quotedMessage: { conversation: long } })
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

test('inbound: quoteOf 给出被引用消息的文字、媒体和拼 key 用的材料；没有内容时为 null', () => {
  const quoted = quoteOf({ stanzaId: 'Q1', participant: CONTACT, quotedMessage: { conversation: 'see this', imageMessage: { mimetype: 'image/jpeg' } } })
  assert.deepEqual(quoted, {
    text: 'see this',
    media: [{ kind: 'image', mediaType: 'image/jpeg' }],
    stanzaId: 'Q1',
    participant: CONTACT,
    content: { conversation: 'see this', imageMessage: { mimetype: 'image/jpeg' } },
  })
  // 只有一张图：文字为空串；只有文字：media 为空
  assert.equal(quoteOf({ quotedMessage: { imageMessage: {} } })?.text, '')
  assert.deepEqual(quoteOf({ quotedMessage: { conversation: 'text only' } })?.media, [])
  // 引用里的视频是 notice；包装会拆开
  assert.deepEqual(quoteOf({ quotedMessage: { ephemeralMessage: { message: { videoMessage: {} } } } })?.media, [{ kind: 'notice', text: '[视频]' }])
  // stanzaId / participant 缺失时为 undefined
  const bare = quoteOf({ stanzaId: '', quotedMessage: { conversation: 'x' } })!
  assert.equal(bare.stanzaId, undefined)
  assert.equal(bare.participant, undefined)
  // 没有可取的内容：省略引用
  for (const contextInfo of [null, {}, { quotedMessage: { reactionMessage: { text: '👍' } } }, { quotedMessage: { protocolMessage: { type: 1 } } }]) {
    assert.equal(quoteOf(contextInfo), null, JSON.stringify(contextInfo))
  }
})

test('inbound: 自聊的消息被接受，kind 为 self', () => {
  const result = inbound(selfMessage('hello'))
  assert.deepEqual(result, { action: 'accept', chat: OWNER_JID, id: (result as { id: string }).id, kind: 'self', body: 'hello', media: [], quote: null })
  assert.equal(inbound(message({ remoteJid: OWNER_LID, fromMe: true }, { conversation: 'lid' })).action, 'accept')
  assert.equal(inbound(message({ remoteJid: '999999999@s.whatsapp.net', remoteJidAlt: OWNER_LID, fromMe: true }, { conversation: 'alt' })).action, 'accept')
})

test('inbound: 没有正文、系统事件、非法聊天、已登记的 id 都被忽略', () => {
  assert.equal(inbound(selfMessage('   ')).action, 'ignore')
  assert.equal(inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { reactionMessage: { text: '👍' } })).action, 'ignore')
  assert.equal(inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { pollCreationMessage: { name: '?' } })).action, 'ignore')
  assert.equal(inbound(selfMessage('x', { messageStubType: 32 })).action, 'ignore')
  assert.equal(inbound(selfMessage('x', { messageStubType: 0 })).action, 'accept')
  assert.equal(inbound(message({ remoteJid: 'status@broadcast', fromMe: false }, { conversation: 'x' })).action, 'ignore')
  assert.equal(inbound(message({ remoteJid: '123@newsletter', fromMe: false }, { conversation: 'x' })).action, 'ignore')
  const recent = new Set(['MSG-SEEN'])
  assert.equal(inbound(message({ remoteJid: OWNER_JID, fromMe: true, id: 'MSG-SEEN' }, { conversation: 'x' }), [], recent).action, 'ignore')
  assert.equal(inbound(null).action, 'ignore')
  assert.equal(inbound({ message: { conversation: 'no key' } }).action, 'ignore')
})

test('inbound: 纯图片、纯文件、纯占位都是有效输入；caption 作正文', () => {
  const image = inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { imageMessage: { mimetype: 'image/jpeg' } }))
  assert.equal(image.action, 'accept')
  assert.deepEqual(pick(image, ['body', 'media']), { body: '', media: [{ kind: 'image', mediaType: 'image/jpeg' }] })

  const captioned = inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { imageMessage: { caption: ' look at this ' } }))
  assert.deepEqual(pick(captioned, ['body', 'media']), { body: 'look at this', media: [{ kind: 'image', mediaType: 'image/jpeg' }] })

  const file = inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { documentWithCaptionMessage: { message: { documentMessage: { mimetype: 'application/pdf', fileName: 'x.pdf' } } } }))
  assert.deepEqual(pick(file, ['body', 'media']), { body: '', media: [{ kind: 'file', mediaType: 'application/pdf', name: 'x.pdf' }] })

  const voice = inbound(message({ remoteJid: OWNER_JID, fromMe: true }, { audioMessage: {} }))
  assert.deepEqual(pick(voice, ['body', 'media']), { body: '', media: [{ kind: 'notice', text: '[语音]' }] })
})

test('inbound: 群里 @ 登录账号 + 图片：caption 剔除 @ 后可为空，媒体照常带上', () => {
  const result = inbound(
    message({ remoteJid: GROUP, fromMe: false, participant: CONTACT }, { imageMessage: { caption: '@8613800138000 what is this', mimetype: 'image/png', contextInfo: { mentionedJid: [OWNER_JID] } } }),
    [CONTACT],
  )
  assert.equal(result.action, 'accept')
  assert.deepEqual(pick(result, ['body', 'media']), { body: 'what is this', media: [{ kind: 'image', mediaType: 'image/png' }] })
  // 只 @ 了一条图：正文为空但媒体存在，仍是输入
  const bare = inbound(message({ remoteJid: GROUP, fromMe: false, participant: CONTACT }, { imageMessage: { caption: '@8613800138000', contextInfo: { mentionedJid: [OWNER_JID] } } }), [CONTACT])
  assert.equal(bare.action, 'accept')
  assert.deepEqual(pick(bare, ['body', 'media']), { body: '', media: [{ kind: 'image', mediaType: 'image/jpeg' }] })
  // 正文恰为命令时 body 就是命令（截获在 runtime 做）
  const command = inbound(message({ remoteJid: GROUP, fromMe: false, participant: CONTACT }, { imageMessage: { caption: '@8613800138000 /set-window-here', contextInfo: { mentionedJid: [OWNER_JID] } } }), [CONTACT])
  assert.equal((command as { body: string }).body, '/set-window-here')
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

test('inbound: 引用作为独立的 quote 字段；引用里的 @ 不剔除', () => {
  const result = inbound(groupMessage(CONTACT, '@8613800138000 and yours?', { quoted: '@8613800138000 earlier' }), [CONTACT])
  assert.equal((result as { body: string }).body, 'and yours?')
  assert.equal((result as { quote: { text: string } }).quote.text, '@8613800138000 earlier')
  // 没有引用时为 null
  assert.equal((inbound(groupMessage(CONTACT, '@8613800138000 plain', { quoted: undefined }), [CONTACT]) as { quote: unknown }).quote, null)
  const quoted = message(
    { remoteJid: OWNER_JID, fromMe: true },
    { extendedTextMessage: { text: 'see this', contextInfo: { quotedMessage: { conversation: 'earlier note' } } } },
  )
  assert.equal((inbound(quoted) as { quote: { text: string } }).quote.text, 'earlier note')
})

test('inbound: 只 @ 登录账号 + 引用是输入（两道闸都放行）；引用空白仍忽略，引用纯图也算', () => {
  const allowed = [CONTACT]
  const group = inbound(groupMessage(CONTACT, '@8613800138000', { quoted: 'q' }), allowed) // 闸 2
  assert.equal(group.action, 'accept')
  assert.equal((group as { body: string }).body, '')
  assert.equal((group as { quote: { text: string } }).quote.text, 'q')
  // 闸 1：自聊里回复某消息、正文只有空白——以前在读 contextInfo 之前就被丢掉。
  const self = inbound(selfMessage('', { message: { extendedTextMessage: { text: '   ', contextInfo: { quotedMessage: { conversation: 'q' } } } } }))
  assert.equal(self.action, 'accept')
  assert.equal((self as { body: string }).body, '')
  assert.equal((self as { quote: { text: string } }).quote.text, 'q')
  // 引用空白：没有内容，仍忽略。
  assert.equal(inbound(groupMessage(CONTACT, '@8613800138000', { quoted: '   ' }), allowed).action, 'ignore')
  // 引用纯图：媒体算内容。
  const image = inbound(
    message({ remoteJid: GROUP, fromMe: false, participant: CONTACT }, { extendedTextMessage: { text: '@8613800138000', contextInfo: { mentionedJid: [OWNER_JID], quotedMessage: { imageMessage: { mimetype: 'image/jpeg' } } } } }),
    allowed,
  )
  assert.equal(image.action, 'accept')
  assert.equal((image as { quote: { media: readonly unknown[] } }).quote.media.length, 1)
})
