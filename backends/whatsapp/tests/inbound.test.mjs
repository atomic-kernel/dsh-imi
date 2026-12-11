import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAccountContext,
  buildQuote,
  extractText,
  normalizeInbound,
  normalizeJid,
  normalizeRemoteJid,
  stripAccountMentions,
} from '../src/inbound.mjs'
import {
  ACCOUNT,
  USER,
  dmMessage,
  groupMessage,
  quoteMessage,
  rawMessage,
  selfMessage,
} from './helpers.mjs'

const opts = { account: ACCOUNT, accessMode: 'self-only', allowedUsers: [] }

test('account context accepts device suffix, LID and phoneNumber; rejects empty identity', () => {
  const account = buildAccountContext(USER)
  assert.deepEqual(account.jids, ['1234567890@s.whatsapp.net', '987654321098765@lid'])
  assert.deepEqual(account.userParts, ['1234567890', '987654321098765'])
  assert.equal(buildAccountContext({}), null)
  assert.equal(normalizeJid('123:7@s.whatsapp.net'), '123@s.whatsapp.net')
  assert.equal(normalizeJid('123@c.us'), '123@s.whatsapp.net')
  assert.equal(normalizeJid('123@hosted'), null)
  assert.equal(normalizeRemoteJid('status@broadcast'), null)
  assert.equal(normalizeRemoteJid('123@newsletter'), null)
  assert.equal(normalizeRemoteJid('123-456@g.us'), '123-456@g.us')
})

test('self-chat receives text; normal DM receives text', () => {
  const self = normalizeInbound(selfMessage('hello'), opts)
  assert.equal(self.kind, 'self')
  assert.equal(self.text, 'hello')
  assert.equal(self.remoteJid, '1234567890@s.whatsapp.net')

  const dm = normalizeInbound(dmMessage('hi there'), { ...opts, accessMode: 'open' })
  assert.equal(dm.kind, 'direct')
  assert.equal(dm.text, 'hi there')
})

test('self-chat by alternate LID JID works', () => {
  const message = rawMessage({
    remoteJid: '987654321098765@lid',
    remoteJidAlt: '1234567890@s.whatsapp.net',
    fromMe: true,
    message: { conversation: 'via lid' },
  })
  assert.equal(normalizeInbound(message, opts).kind, 'self')
})

test('non-self-chat fromMe is dropped', () => {
  assert.equal(normalizeInbound(rawMessage({
    remoteJid: '5550001111@s.whatsapp.net',
    fromMe: true,
    message: { conversation: 'mine' },
  }), opts), null)
  assert.equal(normalizeInbound(rawMessage({
    remoteJid: '120363000000000000@g.us',
    participant: '1234567890@s.whatsapp.net',
    fromMe: true,
    message: { extendedTextMessage: { text: '@bot hi', contextInfo: { mentionedJid: ['1234567890@s.whatsapp.net'] } } },
  }), opts), null)
})

test('status/newsletter/broadcast and system events are dropped', () => {
  const base = { fromMe: true, message: { conversation: 'x' } }
  for (const remoteJid of ['status@broadcast', '123@newsletter', '123@broadcast']) {
    assert.equal(normalizeInbound(rawMessage({ remoteJid, ...base }), opts), null)
  }
  assert.equal(normalizeInbound(rawMessage({
    ...base,
    messageStubType: 1,
  }), opts), null)
  assert.equal(normalizeInbound(rawMessage({
    ...base,
    message: { protocolMessage: { type: 0 } },
  }), opts), null)
  assert.equal(normalizeInbound(rawMessage({
    ...base,
    message: { reactionMessage: { text: 'x' } },
  }), opts), null)
  assert.equal(normalizeInbound(rawMessage({
    ...base,
    message: { pollCreationMessage: { name: 'poll' } },
  }), opts), null)
  assert.equal(normalizeInbound(rawMessage({ ...base, message: {} }), opts), null)
  assert.equal(normalizeInbound(rawMessage({ ...base, message: { conversation: '   ' } }), opts), null)
})

test('messageStubType 0 does not by itself drop a text message', () => {
  const message = rawMessage({ fromMe: true, messageStubType: 0, message: { conversation: 'ok' } })
  assert.equal(normalizeInbound(message, opts).text, 'ok')
})

test('text extraction: first non-empty candidate and captions', () => {
  assert.equal(extractText({ conversation: '', extendedTextMessage: { text: 'next' } }), 'next')
  assert.equal(extractText({ imageMessage: { caption: 'image cap' } }), 'image cap')
  assert.equal(extractText({ videoMessage: { caption: 'video cap' } }), 'video cap')
  assert.equal(extractText({ documentMessage: { caption: 'doc cap' } }), 'doc cap')
  assert.equal(normalizeInbound(dmMessage(null, {
    message: { imageMessage: { caption: 'photo' } },
  }), { ...opts, accessMode: 'open' }).text, 'photo')
  assert.equal(normalizeInbound(dmMessage(null, {
    message: { imageMessage: {} },
  }), { ...opts, accessMode: 'open' }), null)
})

test('wrappers are unwrapped; editedMessage is not', () => {
  const wrapped = rawMessage({
    fromMe: true,
    message: {
      viewOnceMessageV2: {
        message: {
          imageMessage: { caption: 'inside', contextInfo: {} },
        },
      },
    },
  })
  assert.equal(normalizeInbound(wrapped, opts).text, 'inside')

  const document = rawMessage({
    fromMe: true,
    message: {
      documentWithCaptionMessage: {
        message: { documentMessage: { caption: 'doc inside' } },
      },
    },
  })
  assert.equal(normalizeInbound(document, opts).text, 'doc inside')

  const edited = rawMessage({
    fromMe: true,
    message: { editedMessage: { message: { conversation: 'edited' } } },
  })
  assert.equal(normalizeInbound(edited, opts), null)
})

test('group messages require mentionedJid; PN/LID aliases work', () => {
  const pn = normalizeInbound(groupMessage('hi @1234567890'), { ...opts, accessMode: 'open' })
  assert.equal(pn.kind, 'group')
  assert.equal(pn.text, 'hi')
  assert.equal(normalizeInbound(groupMessage('hi', { mentioned: false }), { ...opts, accessMode: 'open' }), null)

  const lid = groupMessage('hi', { mentionJid: '987654321098765@lid' })
  assert.equal(normalizeInbound(lid, { ...opts, accessMode: 'open' }).kind, 'group')
})

test('group mention stripping removes all account mentions and keeps others', () => {
  const message = groupMessage(
    '@1234567890 hello @987654321098765 and @5550001111',
    { participant: '5550001111@s.whatsapp.net' },
  )
  const inbound = normalizeInbound(message, { ...opts, accessMode: 'open' })
  assert.equal(inbound.text, 'hello  and @5550001111')
  assert.equal(stripAccountMentions('foo@1234567890.com', ['1234567890']), 'foo@1234567890.com')
  assert.equal(stripAccountMentions('(@1234567890)', ['1234567890']), '()')
  assert.equal(stripAccountMentions('@1234567890', ['1234567890']), '')
})

test('access modes: self-only, allowlist, open', () => {
  const dm = dmMessage('x')
  assert.equal(normalizeInbound(dm, opts), null)
  const allow = { account: ACCOUNT, accessMode: 'allowlist', allowedUsers: ['5550001111@s.whatsapp.net'] }
  assert.equal(normalizeInbound(dm, allow).kind, 'direct')
  assert.equal(normalizeInbound(dmMessage('x'), { ...allow, allowedUsers: ['5550002222@s.whatsapp.net'] }), null)
  assert.equal(normalizeInbound(dm, { ...allow, allowedUsers: [] }), null)

  const group = groupMessage('hi @1234567890', { participant: '5550001111@s.whatsapp.net' })
  assert.equal(normalizeInbound(group, allow).kind, 'group')
  assert.equal(normalizeInbound(group, { ...allow, allowedUsers: ['5550002222@s.whatsapp.net'] }), null)
  assert.equal(normalizeInbound(group, { ...opts, accessMode: 'open' }).kind, 'group')
})

test('self-chat bypasses allowlist and group mentions', () => {
  const allow = { account: ACCOUNT, accessMode: 'allowlist', allowedUsers: ['5550001111@s.whatsapp.net'] }
  assert.equal(normalizeInbound(selfMessage('owner'), allow).kind, 'self')
})

test('quote assembly: multi-line, CRLF, trailing blanks, media-only omitted', () => {
  assert.equal(
    buildQuote({ quotedMessage: { conversation: 'one\r\ntwo\n\n' } }),
    '> one\n> two\n',
  )
  const quoted = quoteMessage({ text: 'answer', quoted: 'a\nb' })
  assert.equal(normalizeInbound(quoted, opts).text, '> a\n> b\nanswer')

  const mediaOnly = quoteMessage({ text: 'answer', quoted: undefined })
  mediaOnly.message.extendedTextMessage.contextInfo = {
    quotedMessage: { imageMessage: {} },
  }
  assert.equal(normalizeInbound(mediaOnly, opts).text, 'answer')
})

test('quote truncates at 500 chars without splitting surrogate pair', () => {
  const quote = `${'a'.repeat(499)}😀${'b'.repeat(20)}`
  const block = buildQuote({ quotedMessage: { conversation: quote } })
  assert.ok(block.startsWith('> '))
  assert.ok(block.length <= 506)
  assert.equal(block.includes('😀'), false)
})

test('only mention after stripping is dropped for groups', () => {
  const message = groupMessage('@1234567890', { mentioned: true })
  assert.equal(normalizeInbound(message, { ...opts, accessMode: 'open' }), null)
})

test('invalid/missing key/message shapes return null', () => {
  assert.equal(normalizeInbound(null, opts), null)
  assert.equal(normalizeInbound({}, opts), null)
  assert.equal(normalizeInbound({ key: {}, message: {} }, opts), null)
  assert.equal(normalizeInbound(rawMessage({ id: '' }), opts), null)
})
