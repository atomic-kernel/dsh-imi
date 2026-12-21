import assert from 'node:assert/strict'
import test from 'node:test'

import {
  API_BASE,
  INTENTS,
  MARKDOWN_REJECTED_CODE,
  TAG,
  TOKEN_TIMEOUT_MS,
  ANCHOR_REJECTED_CODES,
  bizCodeOf,
  createQqBot,
  verifyCredentials,
} from '../src/platform.js'
import type { QQBotOptions } from '@tencent-connect/qqbot-nodejs'

import { makeLogger } from './helpers.js'

const TOKEN_URL = `${API_BASE}/app/getAppAccessToken`

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

type Call = { url: string; init?: RequestInit }

function fakeFetch(answer: (call: Call) => Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  const impl = (url: string, init?: RequestInit): Promise<Response> => {
    const call = { url, init }
    calls.push(call)
    return answer(call)
  }
  return { fetch: impl as typeof fetch, calls }
}

test('platform: constants', () => {
  assert.equal(API_BASE, 'https://api.bot.qq.com')
  assert.equal(INTENTS, 1 << 25)
  assert.equal(MARKDOWN_REJECTED_CODE, 40034090)
  assert.deepEqual([...ANCHOR_REJECTED_CODES].sort(), [304103, 40034005, 40034128])
})

test('verifyCredentials: posts the credentials to the token endpoint and passes on access_token', async () => {
  const logger = makeLogger()
  const { fetch, calls } = fakeFetch(async () => jsonResponse({ access_token: 'tok', expires_in: 7200 }))
  await verifyCredentials('app-1', 'the-secret', logger, fetch)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, TOKEN_URL)
  assert.equal(calls[0]!.init?.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { appId: 'app-1', clientSecret: 'the-secret' })
  assert.equal(logger.entries.length, 0)
})

test('verifyCredentials: a platform code in the body rejects, reading code or err_code', async () => {
  const logger = makeLogger()
  await assert.rejects(
    verifyCredentials('app-1', 'the-secret', logger, async () => jsonResponse({ code: 100016, message: 'invalid secret' })),
    (error: Error) => {
      assert.match(error.message, /凭据无效或机器人不可用（code 100016）：invalid secret/)
      assert.doesNotMatch(error.message, /the-secret/)
      return true
    },
  )
  await assert.rejects(
    verifyCredentials('app-1', 'the-secret', logger, async () => jsonResponse({ err_code: 100007 })),
    /code 100007/,
  )
  assert.equal(logger.entries.length, 0)
})

test('verifyCredentials: HTTP 4xx other than 429 rejects with the status', async () => {
  const logger = makeLogger()
  await assert.rejects(
    verifyCredentials('app-1', 'the-secret', logger, async () => new Response('nope', { status: 404 })),
    /token 接口返回 HTTP 404/,
  )
  assert.equal(logger.entries.length, 0)
})

test('verifyCredentials: network trouble only warns and passes', async () => {
  const logger = makeLogger()
  const answers = [
    async (): Promise<Response> => {
      throw new Error('ECONNRESET')
    },
    async () => jsonResponse({ access_token: '' }, 503),
    async () => new Response('<html>busy</html>', { status: 200 }),
    async () => new Response('slow down', { status: 429 }),
    async () => jsonResponse({}),
  ]
  for (const answer of answers) {
    logger.entries.length = 0
    await verifyCredentials('app-1', 'the-secret', logger, answer)
    assert.equal(logger.entries.length, 1, 'one warning per failed probe')
    assert.equal(logger.entries[0]!.level, 'warn')
    assert.match(logger.entries[0]!.message, /暂时无法连接 QQ 开放平台/)
    assert.doesNotMatch(logger.entries[0]!.message, /the-secret/)
  }
})

test('bizCodeOf: reads the SDK ApiError business code', () => {
  assert.equal(bizCodeOf(Object.assign(new Error('x'), { bizCode: 40034128 })), 40034128)
  assert.equal(bizCodeOf(new Error('x')), undefined)
  assert.equal(bizCodeOf(null), undefined)
})

test('verifyCredentials: a token endpoint that never answers is given up after the timeout', async () => {
  const logger = makeLogger()
  assert.equal(TOKEN_TIMEOUT_MS, 10_000)
  let signal: AbortSignal | undefined
  // A slow endpoint: it only settles once the request is aborted.
  const slowFetch: typeof fetch = (_url, init) =>
    new Promise<Response>((_, reject) => {
      signal = init?.signal ?? undefined
      signal?.addEventListener('abort', () => reject(new Error('The operation was aborted')), { once: true })
    })
  const began = Date.now()
  await verifyCredentials('app-1', 'the-secret', logger, slowFetch, 20)
  assert.ok(Date.now() - began < 2000, 'bounded by the timeout')
  assert.ok(signal?.aborted, 'the request was aborted')
  assert.equal(logger.entries.length, 1)
  assert.equal(logger.entries[0]!.level, 'warn')
  assert.match(logger.entries[0]!.message, /暂时无法连接 QQ 开放平台/)
})

/** A stand-in for the SDK client with the SDK's own method shapes (not `QqBot`): `createQqBot` is what adapts it. */
class FakeSdkBot {
  readonly uploads: Array<Record<string, unknown>> = []
  readonly media: Array<{ scope: string; targetId: string; fileInfo: string; creds: unknown; opts: { msgId?: string } }> = []

  constructor(
    readonly options: QQBotOptions,
    readonly calls: string[],
  ) {}

  on(): this {
    return this
  }

  start(): Promise<void> {
    this.calls.push('start')
    return new Promise(() => {})
  }

  stop(): void {
    this.calls.push('stop')
  }

  sendText(): Promise<unknown> {
    return Promise.resolve({})
  }

  sendMarkdown(): Promise<unknown> {
    return Promise.resolve({})
  }

  uploadMedia(opts: Record<string, unknown>): Promise<{ file_info: string; ttl: number }> {
    this.uploads.push(opts)
    return Promise.resolve({ file_info: 'file_fake', ttl: 300 })
  }

  mediaApi = {
    sendMediaMessage: (scope: string, targetId: string, fileInfo: string, creds: unknown, opts: { msgId?: string }) => {
      this.media.push({ scope, targetId, fileInfo, creds, opts })
      return Promise.resolve({ id: 'sent' })
    },
  }

  getCredentials(): unknown {
    return { appId: this.options.appId, clientSecret: this.options.appSecret }
  }
}

test('createQqBot: corrects the SDK defaults in the constructor options', async () => {
  const logger = makeLogger()
  const calls: string[] = []
  let options: QQBotOptions | undefined
  let instance: FakeSdkBot | undefined
  const loadSdk = async () => ({
    QQBot: class extends FakeSdkBot {
      constructor(opts: QQBotOptions) {
        super(opts, calls)
        options = opts
        instance = this
      }
    },
  })
  const bot = await createQqBot('app-1', 'the-secret', logger, loadSdk)
  assert.ok(instance)
  assert.equal(options?.appId, 'app-1')
  assert.equal(options?.appSecret, 'the-secret')
  assert.equal(options?.intents, 1 << 25)
  assert.equal(options?.baseUrl, 'https://api.bot.qq.com')
  assert.equal(options?.tokenBaseUrl, 'https://api.bot.qq.com')
  assert.equal(options?.transport, 'websocket')
  assert.equal(options?.tokenPrefetch, 'sync')
  assert.equal(options?.markdownSupport, false)

  // The adapter exposes the runtime's two media operations on the one SDK instance.
  const onProgress = (): void => {}
  assert.deepEqual(await bot.uploadMedia({ scope: 'c2c', targetId: 'u-1', msgId: 'ignored' }, 4, '/tmp/a.pdf', 'a.pdf', onProgress), { fileInfo: 'file_fake', ttl: 300 })
  assert.deepEqual(instance.uploads, [{ target: { scope: 'c2c', targetId: 'u-1' }, fileType: 4, localPath: '/tmp/a.pdf', fileName: 'a.pdf', srvSendMsg: false, onProgress }])
  assert.deepEqual(await bot.sendMedia({ scope: 'group', targetId: 'g-1', msgId: 'm-1' }, 'file_fake'), { id: 'sent' })
  assert.deepEqual(instance.media, [{ scope: 'group', targetId: 'g-1', fileInfo: 'file_fake', creds: { appId: 'app-1', clientSecret: 'the-secret' }, opts: { msgId: 'm-1' } }])
  assert.deepEqual(await bot.sendMedia({ scope: 'group', targetId: 'g-1' }, 'file_fake'), { id: 'sent' })
  assert.deepEqual(instance.media[1]!.opts, { msgId: undefined }, 'an active media message carries no msg_id')
})

test('createQqBot: the SDK logger adapter drops info/debug and forwards warn/error with the prefix', async () => {
  const logger = makeLogger()
  let adapter: QQBotOptions['logger'] | undefined
  await createQqBot('app-1', 'the-secret', logger, async () => ({
    QQBot: class extends FakeSdkBot {
      constructor(opts: QQBotOptions) {
        super(opts, [])
        adapter = opts.logger
      }
    },
  }))
  assert.ok(adapter)
  assert.equal(logger.entries.length, 0)
  adapter.info('per-response noise')
  adapter.debug?.('body')
  adapter.warn?.('careful')
  adapter.error('broken')
  assert.deepEqual(logger.entries, [
    { level: 'warn', message: `${TAG} sdk: careful` },
    { level: 'warn', message: `${TAG} sdk: broken` },
  ])
})

test('createQqBot: a missing SDK is reported with an install hint', async () => {
  await assert.rejects(
    createQqBot('app-1', 'the-secret', makeLogger(), async () => {
      throw new Error("Cannot find package '@tencent-connect/qqbot-nodejs'")
    }),
    /无法加载 @tencent-connect\/qqbot-nodejs.*npm install/,
  )
})
