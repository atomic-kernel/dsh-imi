import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_APP_ID_ENV, DEFAULT_APP_SECRET_ENV } from '../src/config.js'
import { main } from '../login/check.js'

const APP_ID = 'cli_0123456789abcdef'
const SECRET = 's3cret-value'
const env = { [DEFAULT_APP_ID_ENV]: APP_ID, [DEFAULT_APP_SECRET_ENV]: SECRET }

interface Reply {
  status: number
  body: unknown
}

function fakeFetch(handler: (url: string, init: RequestInit) => Reply): { fetchImpl: typeof fetch; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    const { status, body } = handler(url, init ?? {})
    return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response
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

const okFetch = () =>
  fakeFetch((url) => (url.includes('tenant_access_token')
    ? { status: 200, body: { code: 0, msg: 'ok', tenant_access_token: 't-ok', expire: 7200 } }
    : { status: 200, body: { code: 0, msg: 'ok', bot: { open_id: 'ou_bot', app_name: 'Test Bot' } } }))

test('check prints a masked App ID, the bot name and open_id, never the secret or token', async () => {
  const { fetchImpl, calls } = okFetch()
  const io = streams()
  assert.equal(await main([], env, { fetchImpl, ...io }), 0)
  assert.deepEqual(io.err, [])
  assert.equal(io.out[0], 'OK: appId=cli_***cdef bot=Test Bot open_id=ou_bot\n')
  const output = io.out.join('')
  assert.ok(!output.includes(SECRET))
  assert.ok(!output.includes('t-ok'))
  assert.equal(calls.length, 2)
  assert.equal((calls[1]?.init.headers as Record<string, string>).Authorization, 'Bearer t-ok')
})

test('check exits with 1 and the platform code when the credentials are wrong', async () => {
  const { fetchImpl } = fakeFetch(() => ({ status: 200, body: { code: 10014, msg: 'app secret invalid' } }))
  const io = streams()
  assert.equal(await main([], env, { fetchImpl, ...io }), 1)
  assert.match(io.err[0] ?? '', /换取 tenant token失败：HTTP 200，code 10014：app secret invalid/)
  assert.ok(!io.err.join('').includes(SECRET))
})

test('check exits with 1 when credentials are missing and names the environment variables', async () => {
  const io = streams()
  assert.equal(await main([], {}, { fetchImpl: okFetch().fetchImpl, ...io }), 1)
  assert.match(io.err[0] ?? '', new RegExp(`缺少 App ID / App Secret.*${DEFAULT_APP_ID_ENV}`))
})

test('--json emits a structured result without secrets', async () => {
  const io = streams()
  assert.equal(await main(['--json', '--app-id', APP_ID, '--app-secret', SECRET], {}, { fetchImpl: okFetch().fetchImpl, ...io }), 0)
  assert.deepEqual(JSON.parse(io.out[0]!), { ok: true, appId: 'cli_***cdef', bot: { name: 'Test Bot', open_id: 'ou_bot' } })
  const failed = streams()
  assert.equal(await main(['--json', '--app-id', APP_ID, '--app-secret', SECRET, '--domain', 'nope'], {}, { fetchImpl: okFetch().fetchImpl, ...failed }), 1)
  assert.deepEqual(JSON.parse(failed.err[0]!), { ok: false, error: 'domain 必须是 "feishu" 或 "lark"。' })
})

test('--help prints the usage; unknown arguments exit with 1', async () => {
  const io = streams()
  assert.equal(await main(['--help'], {}, { fetchImpl: okFetch().fetchImpl, ...io }), 0)
  assert.match(io.out[0] ?? '', /用法/)
  const bad = streams()
  assert.equal(await main(['--bogus'], {}, { fetchImpl: okFetch().fetchImpl, ...bad }), 1)
  assert.match(bad.err[0] ?? '', /未知参数/)
})
