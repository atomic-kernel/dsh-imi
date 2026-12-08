import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { main, maskId } from '../login/check.mjs'

const CHECK = fileURLToPath(new URL('../login/check.mjs', import.meta.url))

function run(args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv }
  delete env.DSH_IMI_FEISHU_APP_ID
  delete env.DSH_IMI_FEISHU_APP_SECRET
  delete env.DSH_IMI_FEISHU_DOMAIN
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CHECK, ...args],
      { env, timeout: 5_000 },
      (error, stdout, stderr) => {
        resolve({ code: error?.code ?? 0, stdout, stderr })
      },
    )
  })
}

function captureStream() {
  let text = ''
  return {
    write(chunk) {
      text += String(chunk)
    },
    get text() {
      return text
    },
  }
}

function fakeResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    async text() {
      return JSON.stringify(body)
    },
  }
}

function fakeFetch(responses) {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    const response = responses[calls.length - 1]
    if (response instanceof Error) throw response
    return response
  }
  return { fetchImpl, calls }
}

const ENV = {
  DSH_IMI_FEISHU_APP_ID: 'cli_abcdef123456',
  DSH_IMI_FEISHU_APP_SECRET: 'super-secret',
}

const TOKEN_OK = fakeResponse({ code: 0, msg: 'ok', tenant_access_token: 'tenant-token-secret' })
const BOT_OK = fakeResponse({
  code: 0,
  msg: 'ok',
  bot: { app_name: 'DeepSeek Bot', open_id: 'ou_1234567890' },
})

test('login check: --help exits 0 and mentions env names and domain', async () => {
  const result = await run(['--help'])
  assert.equal(result.code, 0)
  assert.match(result.stdout, /DSH_IMI_FEISHU_APP_ID/)
  assert.match(result.stdout, /DSH_IMI_FEISHU_APP_SECRET/)
  assert.match(result.stdout, /--domain/)
  assert.equal(result.stdout.includes('tenant_access_token'), false)
})

test('login check: missing credentials exit 1 on stderr', async () => {
  const result = await run([])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /缺少 App ID\/App Secret/)
  assert.equal(result.stdout, '')
})

test('login check: --json missing credentials still exits 1 with JSON stderr', async () => {
  const result = await run(['--json'])
  assert.equal(result.code, 1)
  const payload = JSON.parse(result.stderr)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /缺少 App ID\/App Secret/)
})

test('login check: unknown arguments exit 1 without touching the network', async () => {
  const result = await run(['--bogus'])
  assert.equal(result.code, 1)
  assert.match(result.stderr, /未知参数/)
  assert.equal(result.stdout, '')
})

test('login check: token + bot info print only masked id, name and open_id', async () => {
  const { fetchImpl, calls } = fakeFetch([TOKEN_OK, BOT_OK])
  const stdout = captureStream()
  const stderr = captureStream()
  const code = await main([], ENV, { fetchImpl, stdout, stderr })

  assert.equal(code, 0)
  assert.equal(stderr.text, '')
  assert.ok(stdout.text.includes(maskId(ENV.DSH_IMI_FEISHU_APP_ID)))
  assert.ok(stdout.text.includes('DeepSeek Bot'))
  assert.ok(stdout.text.includes('ou_1234567890'))
  assert.equal(stdout.text.includes('tenant-token-secret'), false)
  assert.equal(stdout.text.includes('super-secret'), false)
  assert.equal(stdout.text.includes(ENV.DSH_IMI_FEISHU_APP_ID), false)

  assert.equal(calls[0].url, 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal')
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    app_id: ENV.DSH_IMI_FEISHU_APP_ID,
    app_secret: ENV.DSH_IMI_FEISHU_APP_SECRET,
  })
  assert.equal(calls[1].url, 'https://open.feishu.cn/open-apis/bot/v3/info/')
  assert.equal(calls[1].options.headers.Authorization, 'Bearer tenant-token-secret')
})

test('login check: --json success is machine-readable and token-free', async () => {
  const { fetchImpl } = fakeFetch([TOKEN_OK, BOT_OK])
  const stdout = captureStream()
  const code = await main(['--json'], ENV, {
    fetchImpl,
    stdout,
    stderr: captureStream(),
  })
  assert.equal(code, 0)
  const payload = JSON.parse(stdout.text)
  assert.equal(payload.ok, true)
  assert.equal(payload.appId, maskId(ENV.DSH_IMI_FEISHU_APP_ID))
  assert.equal(payload.domain, undefined)
  assert.deepEqual(payload.bot, { name: 'DeepSeek Bot', open_id: 'ou_1234567890' })
  assert.equal(stdout.text.includes('tenant-token-secret'), false)
})

test('login check: --domain lark and explicit credential flags override env', async () => {
  const { fetchImpl, calls } = fakeFetch([TOKEN_OK, BOT_OK])
  const code = await main(
    ['--domain', 'lark', '--app-id', 'cli_custom_id', '--app-secret', 'custom-secret'],
    ENV,
    { fetchImpl, stdout: captureStream(), stderr: captureStream() },
  )
  assert.equal(code, 0)
  assert.equal(calls[0].url, 'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal')
  assert.equal(calls[1].url, 'https://open.larksuite.com/open-apis/bot/v3/info/')
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    app_id: 'cli_custom_id',
    app_secret: 'custom-secret',
  })
})

test('login check: invalid domain fails before the network', async () => {
  const { fetchImpl, calls } = fakeFetch([TOKEN_OK])
  const stderr = captureStream()
  const code = await main(['--domain', 'wechat'], ENV, {
    fetchImpl,
    stdout: captureStream(),
    stderr,
  })
  assert.equal(code, 1)
  assert.match(stderr.text, /domain/)
  assert.equal(calls.length, 0)
})

test('login check: token errors exit 1 and never echo secrets or tokens', async () => {
  const { fetchImpl } = fakeFetch([
    fakeResponse({
      code: 99991663,
      msg: 'invalid app secret super-secret and tenant_access_token abcdef',
    }),
  ])
  const stderr = captureStream()
  const code = await main(['--json'], ENV, {
    fetchImpl,
    stdout: captureStream(),
    stderr,
  })
  assert.equal(code, 1)
  const payload = JSON.parse(stderr.text)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /99991663/)
  assert.equal(payload.error.includes('super-secret'), false)
  assert.equal(payload.error.includes('abcdef'), false)
})

test('login check: HTTP failures, missing token and bot info failures return 1', async () => {
  const cases = [
    {
      responses: [fakeResponse({ code: 99991663, msg: 'bad credentials' }, { ok: false, status: 401 })],
      pattern: /HTTP 401/,
    },
    {
      responses: [fakeResponse({ code: 0 }),],
      pattern: /tenant_access_token/,
    },
    {
      responses: [TOKEN_OK, fakeResponse({ code: 99991672, msg: 'permission denied' })],
      pattern: /99991672/,
    },
    {
      responses: [TOKEN_OK, fakeResponse({ code: 0, bot: { app_name: 'No id' } })],
      pattern: /open_id/,
    },
  ]

  for (const item of cases) {
    const { fetchImpl } = fakeFetch(item.responses)
    const stderr = captureStream()
    const code = await main([], ENV, {
      fetchImpl,
      stdout: captureStream(),
      stderr,
    })
    assert.equal(code, 1)
    assert.match(stderr.text, item.pattern)
  }
})
