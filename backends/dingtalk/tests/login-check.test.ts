import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_CLIENT_ID_ENV, DEFAULT_CLIENT_SECRET_ENV } from '../src/config.js'
import { main } from '../login/check.js'
import { TOPIC_ROBOT } from './helpers.js'

const CLIENT_ID = 'dingabcdefgh1234'
const SECRET = 's3cret-value'
const env = { [DEFAULT_CLIENT_ID_ENV]: CLIENT_ID, [DEFAULT_CLIENT_SECRET_ENV]: SECRET }

interface Reply {
  status: number
  body: unknown
}

interface FetchCall {
  url: string
  init: RequestInit
  body: Record<string, unknown>
}

function fakeFetch(handler: (call: FetchCall) => Reply): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = { url: String(input), init: init ?? {}, body: JSON.parse(String(init?.body)) as Record<string, unknown> }
    calls.push(call)
    const { status, body } = handler(call)
    const json = async (): Promise<unknown> => {
      if (typeof body !== 'object' || body === null) throw new Error('not json')
      return body
    }
    return { ok: status >= 200 && status < 300, status, json } as unknown as Response
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

interface Sink {
  write(text: string): void
}

interface Streams {
  readonly out: string[]
  readonly err: string[]
  readonly stdout: Sink
  readonly stderr: Sink
}

function streams(): Streams {
  const out: string[] = []
  const err: string[] = []
  const sink = (lines: string[]): Sink => ({ write: (text) => void lines.push(text) })
  return { out, err, stdout: sink(out), stderr: sink(err) }
}

const okFetch = () => fakeFetch(() => ({ status: 200, body: { endpoint: 'wss://example.dingtalk.com', ticket: 'tk-secret' } }))

test('check succeeds with valid credentials, sends the same request as the SDK, and prints nothing sensitive', async () => {
  const { fetchImpl, calls } = okFetch()
  const io = streams()
  assert.equal(await main([], env, { fetchImpl, ...io }), 0)
  assert.deepEqual(io.err, [])
  assert.equal(io.out[0], 'OK: clientId=ding***1234（Stream 网关已接受这组凭据）\n')
  const output = io.out.join('') + io.err.join('')
  assert.ok(!output.includes(SECRET))
  assert.ok(!output.includes('tk-secret'))
  assert.equal(calls.length, 1)
  assert.match(calls[0]!.url, /gateway\/connections\/open$/)
  assert.deepEqual(calls[0]!.body, {
    clientId: CLIENT_ID,
    clientSecret: SECRET,
    ua: '',
    subscriptions: [
      { type: 'EVENT', topic: '*' },
      { type: 'CALLBACK', topic: TOPIC_ROBOT },
    ],
  })
})

test('check exits with 1 and the platform code when the credentials are wrong', async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { code: 'invalidAuthentication', message: ' clientId or clientSecret invalid' } }))
  const io = streams()
  assert.equal(await main([], env, { fetchImpl, ...io }), 1)
  assert.match(io.err[0] ?? '', /连接 Stream 网关失败：HTTP 200，code invalidAuthentication：/)
  const http = streams()
  const rejected = fakeFetch(() => ({ status: 401, body: 'denied' }))
  assert.equal(await main([], env, { fetchImpl: rejected.fetchImpl, ...http }), 1)
  assert.match(http.err[0] ?? '', /连接 Stream 网关失败：HTTP 401。/)
  assert.ok(!(io.err.join('') + http.err.join('')).includes(SECRET))
})

test('check exits with 1 on a network error and when credentials are missing', async () => {
  const broken = fakeFetch(() => {
    throw new TypeError('fetch failed')
  })
  const io = streams()
  assert.equal(await main([], env, { fetchImpl: broken.fetchImpl, ...io }), 1)
  assert.match(io.err[0] ?? '', /fetch failed/)
  const empty = streams()
  assert.equal(await main([], {}, { fetchImpl: okFetch().fetchImpl, ...empty }), 1)
  assert.match(empty.err[0] ?? '', new RegExp(`缺少 Client ID / Client Secret.*${DEFAULT_CLIENT_ID_ENV}`))
})

test('--json emits a structured result without secrets; --help and unknown arguments', async () => {
  const io = streams()
  assert.equal(await main(['--json', '--client-id', CLIENT_ID, '--client-secret', SECRET], {}, { fetchImpl: okFetch().fetchImpl, ...io }), 0)
  assert.deepEqual(JSON.parse(io.out[0]!), { ok: true, clientId: 'ding***1234' })
  const failed = streams()
  assert.equal(await main(['--json'], {}, { fetchImpl: okFetch().fetchImpl, ...failed }), 1)
  const failure = JSON.parse(failed.err[0]!) as { ok: boolean; error: string }
  assert.equal(failure.ok, false)
  assert.match(failure.error, /缺少 Client ID/)
  const help = streams()
  assert.equal(await main(['--help'], {}, { fetchImpl: okFetch().fetchImpl, ...help }), 0)
  assert.match(help.out[0] ?? '', /用法/)
  const bad = streams()
  assert.equal(await main(['--bogus'], {}, { fetchImpl: okFetch().fetchImpl, ...bad }), 1)
  assert.match(bad.err[0] ?? '', /未知参数/)
})
