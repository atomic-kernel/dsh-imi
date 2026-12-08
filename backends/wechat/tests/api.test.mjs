import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createWeChatApi,
  normalizeBaseUrl,
} from '../src/api.mjs'

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload
    },
  }
}

function fakeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, options = {}) => {
    const record = {
      url: String(url),
      method: options.method,
      headers: options.headers,
      body: options.body === undefined ? undefined : JSON.parse(options.body),
      signal: options.signal,
    }
    calls.push(record)
    return handler(record)
  }
  return { fetchImpl, calls }
}

test('api: beginLogin sends QR request without Authorization', async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({
    qrcode: 'qr-1',
    qrcode_img_content: 'https://weixin.qq.com/qr/1',
  }))
  const api = createWeChatApi({ fetchImpl })
  const result = await api.beginLogin({ localTokens: ['a', 'a', 'b'] })

  assert.deepEqual(result, {
    qrcode: 'qr-1',
    qrcodeImgContent: 'https://weixin.qq.com/qr/1',
  })
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, 'https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3')
  assert.deepEqual(call.body, { local_token_list: ['a', 'b'] })
  assert.equal(call.headers['iLink-App-Id'], 'bot')
  assert.equal(call.headers['iLink-App-ClientVersion'], '132102')
  assert.equal(call.headers.AuthorizationType, undefined)
  assert.equal(call.headers['Content-Type'], 'application/json')
  assert.equal(call.headers.Authorization, undefined)
  assert.equal(call.headers['X-WECHAT-UIN'], undefined)
})

test('api: pollLogin is GET with qrcode/verify_code and no Authorization', async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({
    status: 'confirmed',
    bot_token: 'secret',
    ilink_bot_id: 'bot',
    ilink_user_id: 'owner',
    baseurl: 'https://ilinkai.weixin.qq.com/',
  }))
  const api = createWeChatApi({ fetchImpl })
  const result = await api.pollLogin({
    qrcode: 'qr 1',
    verifyCode: '123456',
    timeoutMs: 100,
  })

  assert.equal(result.status, 'confirmed')
  const call = calls[0]
  assert.equal(call.method, 'GET')
  assert.equal(
    call.url,
    'https://ilinkai.weixin.qq.com/ilink/bot/get_qrcode_status?qrcode=qr%201&verify_code=123456',
  )
  assert.equal(call.body, undefined)
  assert.equal(call.headers.Authorization, undefined)
  assert.equal(call.headers.AuthorizationType, undefined)
  assert.equal(call.headers['iLink-App-Id'], 'bot')
})

test('api: getUpdates sends cursor/base_info and bearer token', async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({
    ret: 0,
    msgs: [{ message_id: 'm1' }],
    get_updates_buf: 'next',
  }))
  const api = createWeChatApi({ fetchImpl })
  const result = await api.getUpdates({
    token: 'bot-token',
    buf: 'cursor',
    timeoutMs: 1_000,
  })

  assert.deepEqual(result, {
    ret: 0,
    msgs: [{ message_id: 'm1' }],
    get_updates_buf: 'next',
  })
  const call = calls[0]
  assert.equal(call.method, 'POST')
  assert.equal(call.url, 'https://ilinkai.weixin.qq.com/ilink/bot/getupdates')
  assert.deepEqual(call.body, {
    get_updates_buf: 'cursor',
    base_info: { channel_version: '2.4.6', bot_agent: 'dsh-imi' },
  })
  assert.equal(call.headers.Authorization, 'Bearer bot-token')
  assert.equal(call.headers.AuthorizationType, 'ilink_bot_token')
  assert.equal(call.headers['iLink-App-Id'], 'bot')
  assert.match(call.headers['X-WECHAT-UIN'], /^[A-Za-z0-9+/]+={0,2}$/)
})

test('api: sendText sends msg shape, context_token and client_id', async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({}))
  const api = createWeChatApi({ fetchImpl })
  const result = await api.sendText({
    token: 'bot-token',
    toUserId: 'user-1',
    text: 'hello',
    contextToken: 'ctx-1',
    clientId: 'client-1',
    timeoutMs: 1_000,
  })

  assert.deepEqual(result, { clientId: 'client-1' })
  const call = calls[0]
  assert.equal(call.url, 'https://ilinkai.weixin.qq.com/ilink/bot/sendmessage')
  assert.deepEqual(call.body, {
    msg: {
      from_user_id: '',
      to_user_id: 'user-1',
      client_id: 'client-1',
      message_type: 2,
      message_state: 2,
      context_token: 'ctx-1',
      item_list: [{ type: 1, text_item: { text: 'hello' } }],
    },
    base_info: { channel_version: '2.4.6', bot_agent: 'dsh-imi' },
  })
  assert.equal(call.headers.Authorization, 'Bearer bot-token')
})

test('api: business return codes map to coded errors; absent ret is success', async () => {
  const responses = [
    { ret: -2 },
    { errcode: -14 },
    { ret: 0, errcode: -2 },
    {},
    { ret: '0', errcode: 0 },
  ]
  const api = createWeChatApi({
    fetchImpl: async () => jsonResponse(responses.shift()),
  })

  await assert.rejects(
    api.sendText({ token: 't', toUserId: 'u', text: 'x', clientId: 'c' }),
    (error) => error.code === 'SEND_REJECTED' && error.providerCode === '-2',
  )
  await assert.rejects(
    api.sendText({ token: 't', toUserId: 'u', text: 'x', clientId: 'c' }),
    (error) => error.code === 'STALE_TOKEN' && error.providerCode === '-14',
  )
  await assert.rejects(
    api.sendText({ token: 't', toUserId: 'u', text: 'x', clientId: 'c' }),
    (error) => error.code === 'SEND_REJECTED' && error.providerCode === '-2',
  )
  assert.deepEqual(
    await api.sendText({ token: 't', toUserId: 'u', text: 'x', clientId: 'c' }),
    { clientId: 'c' },
  )
  assert.equal(
    (await api.sendText({ token: 't', toUserId: 'u', text: 'x', clientId: 'c' })).clientId,
    'c',
  )
})

test('api: notifyStart/notifyStop use the auth headers and base_info', async () => {
  const { fetchImpl, calls } = fakeFetch(() => jsonResponse({ ret: 0 }))
  const api = createWeChatApi({ fetchImpl })

  await api.notifyStart({ token: 'bot-token' })
  await api.notifyStop({ token: 'bot-token' })

  assert.equal(calls[0].url, 'https://ilinkai.weixin.qq.com/ilink/bot/msg/notifystart')
  assert.equal(calls[1].url, 'https://ilinkai.weixin.qq.com/ilink/bot/msg/notifystop')
  for (const call of calls) {
    assert.deepEqual(call.body, {
      base_info: { channel_version: '2.4.6', bot_agent: 'dsh-imi' },
    })
    assert.equal(call.headers.Authorization, 'Bearer bot-token')
  }
})

test('api: getUpdates -14 is stale-token', async () => {
  const api = createWeChatApi({
    fetchImpl: async () => jsonResponse({ ret: -14, msgs: [] }),
  })
  await assert.rejects(
    api.getUpdates({ token: 't', buf: '', timeoutMs: 100 }),
    (error) => error.code === 'STALE_TOKEN' && error.providerCode === '-14',
  )
})

test('api: HTTP, JSON and network failures are classified', async () => {
  const httpApi = createWeChatApi({
    fetchImpl: async () => jsonResponse({ error: 'nope' }, 500),
  })
  await assert.rejects(
    httpApi.getUpdates({ token: 't', buf: '', timeoutMs: 100 }),
    (error) => error.code === 'HTTP_ERROR' && error.status === 500,
  )

  const jsonApi = createWeChatApi({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        throw new Error('not json')
      },
    }),
  })
  await assert.rejects(
    jsonApi.getUpdates({ token: 't', buf: '', timeoutMs: 100 }),
    (error) => error.code === 'INVALID_RESPONSE',
  )

  const networkApi = createWeChatApi({
    fetchImpl: async () => {
      throw new Error('ECONNRESET')
    },
  })
  await assert.rejects(
    networkApi.getUpdates({ token: 't', buf: '', timeoutMs: 100 }),
    (error) => error.code === 'NETWORK_ERROR',
  )
})

test('api: getUpdates timeout is an empty poll with the same cursor', async () => {
  const api = createWeChatApi({
    fetchImpl: async (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }, { once: true })
    }),
  })
  const result = await api.getUpdates({ token: 't', buf: 'cursor', timeoutMs: 10 })
  assert.deepEqual(result, { ret: 0, msgs: [], get_updates_buf: 'cursor' })
})

test('api: base URL must be HTTPS on a trusted weixin host', () => {
  assert.equal(
    normalizeBaseUrl('https://ilinkai.weixin.qq.com'),
    'https://ilinkai.weixin.qq.com/',
  )
  assert.equal(
    normalizeBaseUrl('https://foo.weixin.qq.com/path'),
    'https://foo.weixin.qq.com/path/',
  )
  for (const bad of [
    'http://ilinkai.weixin.qq.com/',
    'https://evil.example/',
    'https://weixin.qq.com.evil.example/',
    'https://ilinkai.weixin.qq.com:8443/',
  ]) {
    assert.throws(() => normalizeBaseUrl(bad), (error) => error.code === 'INVALID_BASE_URL')
  }
})
