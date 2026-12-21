import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CHANNEL_VERSION,
  createIlinkApi,
  IlinkError,
  isTrustedWeixinHost,
  normalizeBaseUrl,
} from '../src/api.js'
import type { MediaItem } from '../src/api.js'
import { aesEcbEncrypt, aesEcbPaddedSize } from '../src/crypto.js'

type Call = { url: URL; init: RequestInit }
type Handler = (call: Call) => Response | Promise<Response>

/** A scripted fetch: every call is recorded and answered by `handler` (or by the next scripted response). */
function createFetch(handler: Handler): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = []
  const fetchImpl = (async (input: string | URL, init: RequestInit) => {
    const call: Call = { url: new URL(input), init }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return { calls, fetchImpl }
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status })

function headers(call: Call): Record<string, string> {
  return call.init.headers as Record<string, string>
}

function body(call: Call): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>
}

/** Never answers; rejects like fetch does when its signal aborts. */
const hanging: Handler = (call) => new Promise<Response>((_, reject) => {
  call.init.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted')), { once: true })
})

const BOT = { baseUrl: 'https://ilinkai.weixin.qq.com/', token: 'secret-bot-token' }

test('api: isTrustedWeixinHost accepts weixin.qq.com and wechat.com with their subdomains only', () => {
  for (const host of ['ilinkai.weixin.qq.com', 'weixin.qq.com', 'a.b.weixin.qq.com', 'wechat.com', 'x.wechat.com', 'ILINKAI.WEIXIN.QQ.COM.']) {
    assert.equal(isTrustedWeixinHost(host), true, host)
  }
  for (const host of ['weixin.qq.com.evil.example', 'evilweixin.qq.com', 'qq.com', 'weixin.com', 'localhost', '', '127.0.0.1']) {
    assert.equal(isTrustedWeixinHost(host), false, host)
  }
})

test('api: normalizeBaseUrl keeps trusted HTTPS hosts and rejects everything else', () => {
  assert.equal(normalizeBaseUrl('https://ilinkai.weixin.qq.com'), 'https://ilinkai.weixin.qq.com/')
  assert.equal(normalizeBaseUrl('https://a.wechat.com:443/api?x=1#f'), 'https://a.wechat.com/api/')
  for (const bad of ['http://ilinkai.weixin.qq.com/', 'https://evil.example.com/', 'https://ilinkai.weixin.qq.com:8443/', 'https://u:p@ilinkai.weixin.qq.com/', 'not a url']) {
    assert.throws(() => normalizeBaseUrl(bad), (error: unknown) => error instanceof IlinkError && error.code === 'invalid', bad)
  }
})

test('api: authenticated requests carry the common headers and base_info', async () => {
  const { calls, fetchImpl } = createFetch(() => json({ ret: 0, msgs: [], get_updates_buf: 'next' }))
  const api = createIlinkApi({ fetchImpl })
  await api.getUpdates({ ...BOT, cursor: 'cur-1', signal: new AbortController().signal })

  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url.href, 'https://ilinkai.weixin.qq.com/ilink/bot/getupdates')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
  const h = headers(call)
  assert.equal(h.Authorization, 'Bearer secret-bot-token')
  assert.equal(h.AuthorizationType, 'ilink_bot_token')
  assert.equal(h['Content-Type'], 'application/json')
  assert.equal(h['iLink-App-Id'], 'bot')
  assert.match(h['iLink-App-ClientVersion'], /^\d+$/)
  assert.match(Buffer.from(h['X-WECHAT-UIN'], 'base64').toString('utf8'), /^\d{1,10}$/)
  const [, major, minor, patch] = /^(\d+)\.(\d+)\.(\d+)/.exec(CHANNEL_VERSION)!
  assert.equal(h['iLink-App-ClientVersion'], String((Number(major) << 16) | (Number(minor) << 8) | Number(patch)))
  assert.deepEqual(body(call), {
    get_updates_buf: 'cur-1',
    base_info: { channel_version: CHANNEL_VERSION, bot_agent: 'dsh-imi' },
  })
})

test('api: X-WECHAT-UIN is the base64 of a fresh random uint32 on every request', async () => {
  const { calls, fetchImpl } = createFetch(() => json({ ret: 0 }))
  const api = createIlinkApi({ fetchImpl })
  await api.notifyStart(BOT)
  await api.notifyStop(BOT)
  const uins = calls.map((call) => headers(call)['X-WECHAT-UIN'])
  assert.equal(uins.length, 2)
  assert.notEqual(uins[0], uins[1])
  for (const uin of uins) assert.match(Buffer.from(uin!, 'base64').toString('utf8'), /^\d{1,10}$/)
})

test('api: getUpdates returns the messages and the next cursor; a non-zero code is rejected', async () => {
  const { fetchImpl } = createFetch(() => json({ ret: 0, msgs: [{ message_id: 1 }], get_updates_buf: 'n', longpolling_timeout_ms: 35000 }))
  const api = createIlinkApi({ fetchImpl })
  assert.deepEqual(await api.getUpdates({ ...BOT, cursor: '', signal: new AbortController().signal }), { msgs: [{ message_id: 1 }], cursor: 'n' })

  const rejected = createIlinkApi({ fetchImpl: createFetch(() => json({ ret: -2, errmsg: 'prepare failed' })).fetchImpl })
  await assert.rejects(rejected.getUpdates({ ...BOT, cursor: '', signal: new AbortController().signal }),
    (error: unknown) => error instanceof IlinkError && error.code === 'rejected' && error.providerCode === '-2')
})

test('api: getUpdates turns a client timeout into an empty batch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { fetchImpl, calls } = createFetch(hanging)
  const api = createIlinkApi({ fetchImpl })
  const result = api.getUpdates({ ...BOT, cursor: 'cur', signal: new AbortController().signal })
  await Promise.resolve()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(35_000)
  assert.deepEqual(await result, { msgs: [], cursor: '' })
})

test('api: getUpdates propagates an external abort as aborted', async () => {
  const { fetchImpl } = createFetch(hanging)
  const api = createIlinkApi({ fetchImpl })
  const controller = new AbortController()
  const result = api.getUpdates({ ...BOT, cursor: 'cur', signal: controller.signal })
  controller.abort()
  await assert.rejects(result, (error: unknown) => error instanceof IlinkError && error.code === 'aborted')
})

test('api: sendText posts one text item and returns the platform message id when present', async () => {
  const { calls, fetchImpl } = createFetch(() => json({ ret: 0, errmsg: '', message_id: 987654321 }))
  const api = createIlinkApi({ fetchImpl })
  const result = await api.sendText({ ...BOT, toUserId: 'u1', text: 'hi', contextToken: 'ctx', signal: new AbortController().signal, timeoutMs: 15_000 })

  const [call] = calls
  assert.equal(call.url.pathname, '/ilink/bot/sendmessage')
  assert.equal(headers(call).Authorization, 'Bearer secret-bot-token')
  const sent = body(call) as { msg: Record<string, unknown>; base_info: unknown }
  assert.equal(sent.msg.from_user_id, '')
  assert.equal(sent.msg.to_user_id, 'u1')
  assert.equal(sent.msg.message_type, 2)
  assert.equal(sent.msg.message_state, 2)
  assert.equal(sent.msg.context_token, 'ctx')
  assert.match(String(sent.msg.client_id), /^dsh-imi-/)
  assert.deepEqual(sent.msg.item_list, [{ type: 1, text_item: { text: 'hi' } }])
  assert.deepEqual(sent.base_info, { channel_version: CHANNEL_VERSION, bot_agent: 'dsh-imi' })
  assert.deepEqual(result, { messageId: '987654321' })

  const bare = createFetch(() => json({ ret: 0 }))
  const withoutToken = await createIlinkApi({ fetchImpl: bare.fetchImpl }).sendText({ ...BOT, toUserId: 'u1', text: 'hi', signal: new AbortController().signal, timeoutMs: 15_000 })
  assert.deepEqual(withoutToken, {})
  assert.equal('context_token' in (body(bare.calls[0]!) as { msg: Record<string, unknown> }).msg, false)
})

test('api: business codes are normalized: -14 is stale, anything else is rejected', async () => {
  const responses = [
    { ret: -14, errmsg: 'session timeout' },
    { errcode: -14 },
    { ret: 2 },
    { errcode: -2, errmsg: 'rate limited' },
  ]
  const { fetchImpl } = createFetch(() => json(responses.shift() ?? { ret: 0 }))
  const api = createIlinkApi({ fetchImpl })
  const signal = new AbortController().signal
  const expected: Array<[string, string | undefined]> = [['stale', '-14'], ['stale', '-14'], ['rejected', '2'], ['rejected', '-2']]
  for (const [code, providerCode] of expected) {
    await assert.rejects(api.notifyStop({ ...BOT, timeoutMs: 1_000 }), (error: unknown) => {
      assert.ok(error instanceof IlinkError)
      assert.equal(error.code, code)
      assert.equal(error.providerCode, providerCode)
      return true
    })
  }
})

test('api: HTTP, network, JSON and timeout failures are told apart and never leak secrets', async () => {
  const signal = new AbortController().signal
  const cases: Array<[Handler, string, number, (error: IlinkError) => void]> = [
    [() => new Response('nope', { status: 503 }), 'http', 5_000, (error) => assert.equal(error.status, 503)],
    [() => new Response('<html>', { status: 200 }), 'invalid', 5_000, (error) => assert.equal(error.status, 200)],
    [() => json([1, 2]), 'invalid', 5_000, () => {}],
    [() => Promise.reject(new TypeError('fetch failed')), 'network', 5_000, () => {}],
    [hanging, 'timeout', 20, () => {}],
  ]
  for (const [handler, code, timeoutMs, check] of cases) {
    const { fetchImpl } = createFetch(handler)
    const api = createIlinkApi({ fetchImpl })
    const attempt = api.sendText({ ...BOT, toUserId: 'u', text: 'secret-text', contextToken: 'secret-context', signal, timeoutMs })
    await assert.rejects(attempt, (error: unknown) => {
      assert.ok(error instanceof IlinkError, String(error))
      assert.equal(error.code, code)
      for (const secret of ['secret-bot-token', 'secret-text', 'secret-context', 'ilink/bot', 'https://']) {
        assert.equal(error.message.includes(secret), false, `${code}: ${error.message}`)
      }
      check(error)
      return true
    })
  }
})

test('api: the QR endpoints use the login headers and map the status response', async () => {
  const { calls, fetchImpl } = createFetch((call) => (call.url.pathname.endsWith('get_bot_qrcode')
    ? json({ qrcode: 'QR-1', qrcode_img_content: 'https://example/weixin' })
    : json({ status: 'confirmed', bot_token: 'bt', ilink_bot_id: 'bid', ilink_user_id: 'uid', baseurl: 'https://ilinkai.weixin.qq.com/', redirect_host: 'h' })))
  const api = createIlinkApi({ fetchImpl })
  assert.deepEqual(await api.getBotQrcode(), { qrcode: 'QR-1', qrcodeImgContent: 'https://example/weixin' })
  assert.deepEqual(await api.getQrcodeStatus({ qrcode: 'QR-1', verifyCode: '12 34', baseUrl: 'https://ilinkai.weixin.qq.com/' }), {
    status: 'confirmed', botToken: 'bt', botId: 'bid', ownerUserId: 'uid', baseUrl: 'https://ilinkai.weixin.qq.com/', redirectHost: 'h',
  })
  const [qr, poll] = calls
  assert.equal(qr!.url.href, 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3')
  assert.equal(qr!.init.method, 'POST')
  assert.deepEqual(body(qr!), { local_token_list: [] })
  assert.equal(headers(qr!).AuthorizationType, 'ilink_bot_token')
  assert.ok(headers(qr!)['X-WECHAT-UIN'])
  assert.equal('Authorization' in headers(qr!), false)
  assert.equal(poll!.url.href, 'https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=QR-1&verify_code=12%2034')
  assert.equal(poll!.init.method, 'GET')
  assert.equal(poll!.init.body, undefined)
  assert.deepEqual(Object.keys(headers(poll!)).sort(), ['iLink-App-ClientVersion', 'iLink-App-Id'])
})

test('api: unusable QR responses are invalid errors', async () => {
  const noQr = createIlinkApi({ fetchImpl: createFetch(() => json({ qrcode: '' })).fetchImpl })
  await assert.rejects(noQr.getBotQrcode(), (error: unknown) => error instanceof IlinkError && error.code === 'invalid')
  const noStatus = createIlinkApi({ fetchImpl: createFetch(() => json({ status: 42 })).fetchImpl })
  await assert.rejects(noStatus.getQrcodeStatus({ qrcode: 'QR' }), (error: unknown) => error instanceof IlinkError && error.code === 'invalid')
})

test('api: an untrusted base URL is refused before any request is made', async () => {
  const { calls, fetchImpl } = createFetch(() => json({ ret: 0 }))
  const api = createIlinkApi({ fetchImpl })
  await assert.rejects(api.notifyStart({ baseUrl: 'https://evil.example.com/', token: 't' }),
    (error: unknown) => error instanceof IlinkError && error.code === 'invalid')
  await assert.rejects(api.notifyStart({ baseUrl: BOT.baseUrl, token: '' }),
    (error: unknown) => error instanceof IlinkError && error.code === 'invalid')
  assert.equal(calls.length, 0)
})

const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const PLAIN = Buffer.from('the quick brown fox jumps over the lazy dog')
const UPLOAD_URL = new URL('https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up_1&filekey=fk_1')
const UPLOAD_INPUT = { ...BOT, toUserId: 'u1', mediaType: 3 as const, rawSize: PLAIN.length, rawFileMd5: 'd41d8cd98f00b204e9800998ecf8427e', aesKey: KEY, fileKey: 'fk_1', signal: new AbortController().signal, timeoutMs: 15_000 }

test('api: getUploadUrl posts the upload description with the bot headers and returns a trusted CDN address', async () => {
  const { calls, fetchImpl } = createFetch(() => json({ ret: 0, upload_param: 'up param/&1' }))
  const api = createIlinkApi({ fetchImpl })
  const { uploadUrl } = await api.getUploadUrl(UPLOAD_INPUT)

  const [call] = calls
  assert.equal(call.url.pathname, '/ilink/bot/getuploadurl')
  assert.equal(call.init.method, 'POST')
  assert.equal(headers(call).Authorization, 'Bearer secret-bot-token')
  assert.ok(headers(call)['X-WECHAT-UIN'])
  assert.deepEqual(body(call), {
    filekey: 'fk_1',
    media_type: 3,
    to_user_id: 'u1',
    rawsize: PLAIN.length,
    rawfilemd5: 'd41d8cd98f00b204e9800998ecf8427e',
    filesize: aesEcbPaddedSize(PLAIN.length),
    no_need_thumb: true,
    aeskey: KEY.toString('hex'),
    base_info: { channel_version: CHANNEL_VERSION, bot_agent: 'dsh-imi' },
  })
  assert.equal(uploadUrl.toString(), `https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=${encodeURIComponent('up param/&1')}&filekey=fk_1`)

  // A full URL from the platform is used as is (without its fragment)
  const full = createIlinkApi({ fetchImpl: createFetch(() => json({ ret: 0, upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1#frag', upload_param: 'ignored' })).fetchImpl })
  assert.equal((await full.getUploadUrl(UPLOAD_INPUT)).uploadUrl.toString(), 'https://novac2c.cdn.weixin.qq.com/c2c/upload?x=1')
})

test('api: getUploadUrl is invalid without a usable address, with an untrusted one, and rejected on a business code', async () => {
  const signal = new AbortController().signal
  const attempt = (response: unknown): Promise<unknown> =>
    createIlinkApi({ fetchImpl: createFetch(() => json(response)).fetchImpl }).getUploadUrl({ ...UPLOAD_INPUT, signal })
  for (const response of [{ ret: 0 }, { ret: 0, upload_param: '' }, { ret: 0, upload_full_url: '' }]) {
    await assert.rejects(attempt(response), (error: unknown) => error instanceof IlinkError && error.code === 'invalid', JSON.stringify(response))
  }
  for (const full of ['http://novac2c.cdn.weixin.qq.com/c2c/upload', 'https://evil.example.com/c2c/upload', 'https://u:p@novac2c.cdn.weixin.qq.com/c2c/upload', 'https://novac2c.cdn.weixin.qq.com/other/upload']) {
    await assert.rejects(attempt({ ret: 0, upload_full_url: full, upload_param: 'p' }), (error: unknown) => error instanceof IlinkError && error.code === 'invalid', full)
  }
  const fallback = createIlinkApi({ fetchImpl: createFetch(() => json({ ret: 0, upload_full_url: '', upload_param: 'p' })).fetchImpl })
  assert.match((await fallback.getUploadUrl({ ...UPLOAD_INPUT, signal })).uploadUrl.href, /encrypted_query_param=p&filekey=fk_1$/, 'an empty full URL counts as absent')
  await assert.rejects(attempt({ ret: -1, upload_param: 'p' }), (error: unknown) => error instanceof IlinkError && error.code === 'rejected' && error.providerCode === '-1')
  await assert.rejects(attempt({ ret: -14 }), (error: unknown) => error instanceof IlinkError && error.code === 'stale')
})

test('api: uploadCdn posts the ciphertext bare and returns the x-encrypted-param header', async () => {
  const cipher = aesEcbEncrypt(PLAIN, KEY)
  const { calls, fetchImpl } = createFetch(() => new Response(null, { status: 200, headers: { 'x-encrypted-param': 'dp secret' } }))
  const api = createIlinkApi({ fetchImpl })
  const result = await api.uploadCdn({ url: UPLOAD_URL, bytes: cipher, signal: new AbortController().signal, timeoutMs: 300_000 })

  assert.deepEqual(result, { downloadParam: 'dp secret' })
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url.href, UPLOAD_URL.href)
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
  assert.deepEqual(headers(call), { 'content-type': 'application/octet-stream', 'content-length': String(cipher.length) })
  assert.deepEqual(new Uint8Array(await new Response(call.init.body).arrayBuffer()), new Uint8Array(cipher))
})

test('api: uploadCdn classifies CDN failures without leaking the URL, and refuses an untrusted address up front', async () => {
  const cipher = aesEcbEncrypt(PLAIN, KEY)
  const signal = new AbortController().signal
  const cases: Array<[Handler, string, (error: IlinkError) => void]> = [
    [() => new Response(null, { status: 200 }), 'invalid', () => {}],
    [() => new Response('too large', { status: 413 }), 'http', (error) => assert.equal(error.status, 413)],
    [() => new Response(null, { status: 503 }), 'http', (error) => assert.equal(error.status, 503)],
    [() => Promise.reject(new TypeError('fetch failed')), 'network', () => {}],
    [hanging, 'timeout', () => {}],
  ]
  for (const [handler, code, check] of cases) {
    const { fetchImpl } = createFetch(handler)
    await assert.rejects(createIlinkApi({ fetchImpl }).uploadCdn({ url: UPLOAD_URL, bytes: cipher, signal, timeoutMs: code === 'timeout' ? 20 : 5_000 }), (error: unknown) => {
      assert.ok(error instanceof IlinkError, String(error))
      assert.equal(error.code, code)
      for (const secret of ['secret', 'up_1', 'fk_1', 'encrypted_query_param', 'https://']) {
        assert.equal(error.message.includes(secret), false, `${code}: ${error.message}`)
      }
      check(error)
      return true
    })
  }
  const { calls, fetchImpl } = createFetch(() => new Response(null, { status: 200 }))
  await assert.rejects(createIlinkApi({ fetchImpl }).uploadCdn({ url: new URL('https://evil.example.com/c2c/upload'), bytes: cipher, signal, timeoutMs: 5_000 }),
    (error: unknown) => error instanceof IlinkError && error.code === 'invalid')
  assert.equal(calls.length, 0)
})

test('api: sendMedia posts exactly one media item with the same envelope as sendText', async () => {
  const { calls, fetchImpl } = createFetch(() => json({ ret: 0, message_id: 55 }))
  const api = createIlinkApi({ fetchImpl })
  const media = { encrypt_query_param: 'dp', aes_key: Buffer.from(KEY.toString('hex')).toString('base64'), encrypt_type: 1 as const }
  const items: MediaItem[] = [
    { type: 2, image_item: { media, mid_size: 112 } },
    { type: 4, file_item: { media, file_name: '报告.pdf', len: '100' } },
  ]
  for (const item of items) {
    assert.deepEqual(await api.sendMedia({ ...BOT, toUserId: 'u1', item, contextToken: 'ctx', signal: new AbortController().signal, timeoutMs: 15_000 }), { messageId: '55' })
  }
  assert.equal(calls.length, 2)
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url.pathname, '/ilink/bot/sendmessage')
    assert.equal(headers(call).Authorization, 'Bearer secret-bot-token')
    const sent = body(call) as { msg: Record<string, unknown>; base_info: unknown }
    assert.equal(sent.msg.from_user_id, '')
    assert.equal(sent.msg.to_user_id, 'u1')
    assert.equal(sent.msg.message_type, 2)
    assert.equal(sent.msg.message_state, 2)
    assert.equal(sent.msg.context_token, 'ctx')
    assert.match(String(sent.msg.client_id), /^dsh-imi-/)
    assert.deepEqual(sent.msg.item_list, [items[index]])
    assert.deepEqual(sent.base_info, { channel_version: CHANNEL_VERSION, bot_agent: 'dsh-imi' })
  }
  const bare = createFetch(() => json({ ret: 0 }))
  assert.deepEqual(await createIlinkApi({ fetchImpl: bare.fetchImpl }).sendMedia({ ...BOT, toUserId: 'u1', item: items[0]!, signal: new AbortController().signal, timeoutMs: 15_000 }), {})
  assert.equal('context_token' in (body(bare.calls[0]!) as { msg: Record<string, unknown> }).msg, false)
  await assert.rejects(createIlinkApi({ fetchImpl: createFetch(() => json({ ret: -2 })).fetchImpl }).sendMedia({ ...BOT, toUserId: 'u1', item: items[0]!, signal: new AbortController().signal, timeoutMs: 15_000 }),
    (error: unknown) => error instanceof IlinkError && error.code === 'rejected' && error.providerCode === '-2')
})
