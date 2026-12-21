import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CDN_BASE_URL,
  cdnDownloadUrl,
  escapeAngleBrackets,
  extractBody,
  idString,
  isRecord,
  isWindowCommand,
  mediaRefs,
  parseAesKey,
  quoteText,
  trustedCdnUrl,
} from '../src/text.js'

test('text: idString and isRecord normalize platform values', () => {
  assert.equal(idString(' u1 '), 'u1')
  assert.equal(idString('   '), null)
  assert.equal(idString(12345), '12345')
  assert.equal(idString(Number.NaN), null)
  assert.equal(idString(null), null)
  assert.equal(idString(undefined), null)
  assert.equal(isRecord({}), true)
  assert.equal(isRecord([]), false)
  assert.equal(isRecord(null), false)
  assert.equal(isRecord('x'), false)
})

test('text: extractBody takes every text item, then the voice transcript, else nothing', () => {
  assert.equal(extractBody({ item_list: [{ type: 1, text_item: { text: '你好' } }] }), '你好')
  assert.equal(extractBody({ item_list: [
    { type: 1, text_item: { text: '第一段' } },
    { type: 2, image_item: { media: {} } },
    { type: 1, text_item: { text: '第二段' } },
  ] }), '第一段\n第二段')
  assert.equal(extractBody({ item_list: [{ type: 2, image_item: {} }, { type: 1, text_item: { text: '看图' } }] }), '看图')
  assert.equal(extractBody({ item_list: [{ type: 3, voice_item: { text: '语音转写' } }] }), '语音转写')
  assert.equal(extractBody({ item_list: [
    { type: 3, voice_item: { text: '' } },
    { type: 3, voice_item: { text: '第二段语音' } },
  ] }), '第二段语音')
  assert.equal(extractBody({ item_list: [{ type: 2, image_item: {} }] }), '')
  assert.equal(extractBody({ item_list: [{ type: 4, file_item: { file_name: 'a.txt' } }] }), '')
  assert.equal(extractBody({ item_list: [{ type: 3, voice_item: { text: '   ' } }] }), '')
  assert.equal(extractBody({ item_list: [{ type: 1, text_item: { text: '  \n' } }] }), '')
  assert.equal(extractBody({}), '')
  assert.equal(extractBody({ item_list: 'nope' }), '')
  assert.equal(extractBody(null), '')
})

test('text: quoteText is the quoted text raw (the core adds "> ")', () => {
  const message = { item_list: [{ type: 1, text_item: { text: '正文' }, ref_msg: { message_item: { text_item: { text: '引用\n第二行' } } } }] }
  assert.equal(quoteText(message, new Map()), '引用\n第二行')
})

test('text: quote sources fall back from text to voice to title to the sent-text cache', () => {
  const none = new Map<string, string>()
  assert.equal(quoteText({ item_list: [{ ref_msg: { message_item: { voice_item: { text: '语音引用' } } } }] }, none), '语音引用')
  assert.equal(quoteText({ item_list: [{ ref_msg: { title: '标题' } }] }, none), '标题')
  assert.equal(quoteText({ item_list: [{ ref_msg: { message_item: { msg_id: 123 } } }] }, none), '')
  assert.equal(quoteText({ item_list: [{ ref_msg: { message_item: { msg_id: 123 } } }] }, new Map([['123', 'bot 说的话']])), 'bot 说的话')
  assert.equal(quoteText({ item_list: [{ ref_msg: { message_item: { msg_id: 'abc' } } }] }, new Map([['abc', 'x']])), 'x')
  assert.equal(quoteText({ item_list: [{ ref_msg: {} }] }, none), '')
  assert.equal(quoteText({ item_list: [{ type: 1, text_item: { text: 'no ref' } }] }, none), '')
  assert.equal(quoteText({}, none), '')
})

test('text: quoteText normalizes newlines, drops trailing blank lines and keeps inner @', () => {
  const message = { item_list: [{ ref_msg: { message_item: { text_item: { text: 'a\r\nb\r\n\n @bot \n\n' } } } }] }
  assert.equal(quoteText(message, new Map()), 'a\nb\n\n @bot ')
  assert.equal(quoteText({ item_list: [{ ref_msg: { message_item: { text_item: { text: '\n\n' } } } }] }, new Map()), '')
})

test('text: quoteText truncates at 1000 code units without splitting a surrogate pair', () => {
  const text = `${'字'.repeat(999)}😀尾巴`
  const quoted = quoteText({ item_list: [{ ref_msg: { message_item: { text_item: { text } } } }] }, new Map())
  assert.equal(quoted.endsWith('…'), true)
  assert.ok(quoted.length <= 1000)
  assert.equal(quoted.includes('尾巴'), false)
  assert.equal(/^[\uD800-\uDBFF]$/.test(quoted[quoted.length - 2]!), false)
  assert.equal(quoteText({ item_list: [{ ref_msg: { message_item: { text_item: { text: '字'.repeat(1000) } } } }] }, new Map()).includes('…'), false)
})

test('text: /set-window-here is recognized only when it is the whole body', () => {
  assert.equal(isWindowCommand('/set-window-here'), true)
  assert.equal(isWindowCommand('  /set-window-here \n'), true)
  assert.equal(isWindowCommand('/set-window-here now'), false)
  assert.equal(isWindowCommand('/set-window-here\nmore'), false)
  assert.equal(isWindowCommand('/Set-Window-Here'), false)
  assert.equal(isWindowCommand('> /set-window-here'), false)
  assert.equal(isWindowCommand(''), false)
})

test('text: escapeAngleBrackets rewrites only the half-width "<"', () => {
  assert.equal(escapeAngleBrackets('a < b > c &lt; ＜'), 'a ＜ b > c &lt; ＜')
  assert.equal(escapeAngleBrackets('#include <stdio.h>'), '#include ＜stdio.h>')
  assert.equal(escapeAngleBrackets(''), '')
})

const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const B64_RAW = KEY.toString('base64') // base64 of the 16 raw bytes
const B64_HEX = Buffer.from(KEY.toString('hex')).toString('base64') // base64 of the 32-character hex string
const CDN = CDN_BASE_URL

test('text: parseAesKey accepts bare hex and both base64 encodings, nothing else', () => {
  assert.deepEqual(parseAesKey(KEY.toString('hex'), undefined), KEY)
  assert.deepEqual(parseAesKey(undefined, B64_RAW), KEY)
  assert.deepEqual(parseAesKey(undefined, B64_HEX), KEY)
  assert.deepEqual(parseAesKey(KEY.toString('hex').toUpperCase(), B64_RAW), KEY, 'a valid top-level hex wins')
  for (const [hex, base64] of [
    [undefined, 'not base64!!'],
    [undefined, B64_RAW.slice(0, -1)],
    [undefined, 'AAAA'],
    [undefined, undefined],
    [123, null],
  ] as const) {
    assert.equal(parseAesKey(hex, base64), null, `${String(hex)} / ${String(base64)}`)
  }
  assert.deepEqual(parseAesKey('nothex', B64_RAW), KEY, 'an invalid hex falls through to the base64 form')
  // 32 decoded bytes that are not hex characters are not a key either
  assert.equal(parseAesKey(undefined, Buffer.from('z'.repeat(32)).toString('base64')), null)
})

test('text: trustedCdnUrl accepts only https on exactly the CDN host with the expected path', () => {
  const HOST = 'https://novac2c.cdn.weixin.qq.com'
  assert.equal(trustedCdnUrl(`${CDN}/download?encrypted_query_param=x#frag`, 'download')?.toString(), `${CDN}/download?encrypted_query_param=x`)
  assert.equal(trustedCdnUrl(`${HOST}:443/c2c/download`, 'download')?.toString(), `${CDN}/download`, 'the default port is written out')
  assert.equal(trustedCdnUrl(`${CDN}/anything/else`, 'download')?.pathname, '/c2c/anything/else')
  for (const bad of [
    `http://novac2c.cdn.weixin.qq.com/c2c/download`,
    'https://evil.example.com/c2c/download',
    `${HOST}.evil.example.com/c2c/download`,
    `${HOST}:8443/c2c/download`,
    `https://user@novac2c.cdn.weixin.qq.com/c2c/download`,
    `${HOST}/other/download`,
    'not a url',
  ]) {
    assert.equal(trustedCdnUrl(bad, 'download'), null, bad)
  }
  assert.equal(trustedCdnUrl(`${CDN}/upload?encrypted_query_param=u&filekey=f`, 'upload')?.search, '?encrypted_query_param=u&filekey=f')
  assert.equal(trustedCdnUrl(`${CDN}/upload/`, 'upload'), null)
  assert.equal(trustedCdnUrl(`${CDN}/download`, 'upload'), null)
})

test('text: cdnDownloadUrl prefers a trusted full_url, else builds the address from encrypt_query_param', () => {
  assert.equal(cdnDownloadUrl({ full_url: `${CDN}/download?x=1#h`, encrypt_query_param: 'ignored' }), `${CDN}/download?x=1`)
  assert.equal(cdnDownloadUrl({ full_url: 'https://evil.example.com/c2c/download', encrypt_query_param: 'p' }), null, 'an untrusted full_url does not fall back')
  assert.equal(cdnDownloadUrl({ encrypt_query_param: 'a b&c' }), `${CDN}/download?encrypted_query_param=a%20b%26c`)
  assert.equal(cdnDownloadUrl({}), null)
  assert.equal(cdnDownloadUrl({ full_url: '', encrypt_query_param: '' }), null)
  assert.equal(cdnDownloadUrl(undefined), null)
})

test('text: mediaRefs maps item_list to references in order and skips text, voice and malformed items', () => {
  const items = [
    { type: 1, text_item: { text: 'a' } },
    { type: 2, image_item: { aeskey: KEY.toString('hex'), media: { aes_key: 'AAAA', encrypt_query_param: 'img' } } },
    { type: 3, voice_item: { text: 'v' } },
    { type: 4, file_item: { media: { aes_key: B64_HEX, encrypt_query_param: 'f' }, file_name: 'report.pdf', len: '12345' } },
    { type: 5, video_item: {} },
    { type: 2, image_item: { media: { full_url: 'https://evil.example.com/x' } } },
    { type: 2, image_item: {} },
    { type: 4, file_item: { file_name: '', len: 'abc' } },
    { type: 2 },
    { type: 11, tool_item: {} },
    'junk',
    null,
  ]
  const refs = mediaRefs(items)
  assert.equal(refs.length, 6)
  assert.deepEqual(refs[0], { kind: 'image', aesKey: KEY, url: `${CDN}/download?encrypted_query_param=img` }, 'top-level hex wins over media.aes_key')
  assert.deepEqual(refs[1], { kind: 'file', aesKey: KEY, url: `${CDN}/download?encrypted_query_param=f`, name: 'report.pdf', size: 12345 })
  assert.deepEqual(refs[2], { kind: 'video' })
  assert.deepEqual(refs[3], { kind: 'image', aesKey: null, url: null }, 'an untrusted full_url means no URL')
  assert.deepEqual(refs[4], { kind: 'image', aesKey: null, url: null }, 'no media at all')
  assert.deepEqual(refs[5], { kind: 'file', aesKey: null, url: null }, 'an unusable name or len is omitted')
  // media.aes_key in either base64 encoding is accepted for files
  assert.deepEqual(mediaRefs([{ type: 4, file_item: { media: { aes_key: B64_RAW } } }])[0], { kind: 'file', aesKey: KEY, url: null })
  assert.deepEqual(mediaRefs('nope'), [])
  assert.deepEqual(mediaRefs(undefined), [])
})
