import assert from 'node:assert/strict'
import test from 'node:test'

import { main } from '../login/check.js'
import type { WebSocketLike } from '../src/socket.js'

const BOT_TOKEN = 'xoxb-1234567890123-abcdefghijklmn'
const APP_TOKEN = 'xapp-1-234567890123-abcdefghijklmno'
const WSS_URL = 'wss://slack.com/link/?ticket=secret-ticket'
const FULL_ENV = { DSH_IMI_SLACK_BOT_TOKEN: BOT_TOKEN, DSH_IMI_SLACK_APP_TOKEN: APP_TOKEN }

interface Output {
  out: string[]
  err: string[]
}

function outputs(): Output & { deps: { stdout: { write(text: string): unknown }; stderr: { write(text: string): unknown } } } {
  const output: Output = { out: [], err: [] }
  return {
    ...output,
    deps: {
      stdout: { write: (text: string) => void output.out.push(text) },
      stderr: { write: (text: string) => void output.err.push(text) },
    },
  }
}

type Script = (url: string) => Response | Promise<Response>

const json = (body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } })

function fetchFor(script: Script): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetchImpl = (async (input: unknown) => {
    const url = String(input)
    calls.push(url)
    return script(url)
  }) as typeof fetch
  return { fetchImpl, calls }
}

const healthy: Script = (url) => {
  if (url.endsWith('/auth.test')) return json({ ok: true, user_id: 'U1BOT', team_id: 'T1' }, { 'x-oauth-scopes': 'app_mentions:read,chat:write,im:history,files:read,files:write' })
  return json({ ok: true, url: WSS_URL })
}

/** A socket that says hello right after it is created. */
function helloSocket(url: string): WebSocketLike {
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  const socket: WebSocketLike = {
    readyState: 1,
    send: () => {},
    close: () => {},
    addEventListener: (type, listener) => {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
  }
  assert.equal(url, WSS_URL)
  queueMicrotask(() => {
    for (const listener of listeners.get('message') ?? []) listener({ data: JSON.stringify({ type: 'hello', connection_info: { app_id: 'A1APP' } }) })
  })
  return socket
}

test('check: all three steps pass → exit 0 with a summary', async () => {
  const { deps, out, err } = outputs()
  const fetch = fetchFor(healthy)
  const code = await main([], FULL_ENV, { ...deps, ...fetch, createWebSocket: helloSocket })
  assert.equal(code, 0)
  assert.deepEqual(err, [])
  assert.equal(out.join(''), [
    'OK：两个令牌有效，Socket Mode 连接正常。',
    '  工作区 id：T1',
    '  bot user id：U1BOT',
    '  Bot Token Scope：齐全',
    '  Socket Mode：已连接（app_id A1APP）',
  ].join('\n') + '\n')
  assert.deepEqual(fetch.calls, ['https://slack.com/api/auth.test', 'https://slack.com/api/apps.connections.open'])
})

test('check: --json prints a machine-readable summary without secrets', async () => {
  const { deps, out } = outputs()
  const code = await main(['--json'], FULL_ENV, { ...deps, ...fetchFor(healthy), createWebSocket: helloSocket })
  assert.equal(code, 0)
  const line = out.join('')
  assert.deepEqual(JSON.parse(line), { ok: true, teamId: 'T1', botUserId: 'U1BOT', scopes: '齐全', appId: 'A1APP' })
  assert.ok(!line.includes(BOT_TOKEN) && !line.includes(APP_TOKEN) && !line.includes('secret-ticket'))
})

test('check: missing or malformed tokens exit 1 before any request', async () => {
  const { deps, err } = outputs()
  const fetch = fetchFor(healthy)
  assert.equal(await main([], {}, { ...deps, ...fetch }), 1)
  assert.match(err.join('\n'), /缺少令牌.*DSH_IMI_SLACK_BOT_TOKEN.*DSH_IMI_SLACK_APP_TOKEN/)
  assert.equal(await main([], { ...FULL_ENV, DSH_IMI_SLACK_BOT_TOKEN: APP_TOKEN }, { ...deps, ...fetch }), 1)
  assert.match(err.at(-1) ?? '', /DSH_IMI_SLACK_BOT_TOKEN 里应该是以 xoxb- 开头/)
  assert.equal(await main([], { ...FULL_ENV, DSH_IMI_SLACK_APP_TOKEN: 'nope' }, { ...deps, ...fetch }), 1)
  assert.match(err.at(-1) ?? '', /DSH_IMI_SLACK_APP_TOKEN 里应该是以 xapp- 开头/)
  assert.equal(fetch.calls.length, 0)
})

test('check: --json with missing scopes keeps stdout to one parseable line and warns on stderr', async () => {
  const { deps, out, err } = outputs()
  const partial: Script = (url) => {
    if (url.endsWith('/auth.test')) return json({ ok: true, user_id: 'U1BOT', team_id: 'T1' }, { 'x-oauth-scopes': 'app_mentions:read,chat:write' })
    return json({ ok: true, url: WSS_URL })
  }
  const code = await main(['--json'], FULL_ENV, { ...deps, ...fetchFor(partial), createWebSocket: helloSocket })
  assert.equal(code, 0)
  const line = out.join('')
  const parsed = JSON.parse(line) as { ok: boolean; scopes: string }
  assert.equal(parsed.ok, true)
  assert.match(parsed.scopes, /files:read/)
  assert.ok(!/^警告/m.test(line), 'the warning never goes to stdout in --json mode')
  assert.ok(err.join('').includes('警告：Bot Token 缺少 scope'), 'the warning goes to stderr')
})

test('check: a rejected bot token exits 1 with the token hint', async () => {
  const { deps, err, out } = outputs()
  const fetch = fetchFor(() => json({ ok: false, error: 'invalid_auth' }))
  const code = await main([], FULL_ENV, { ...deps, ...fetch, createWebSocket: helloSocket })
  assert.equal(code, 1)
  assert.match(err.join('\n'), /第 1 步 auth\.test 失败.*invalid_auth.*Bot Token 无效或已被撤销.*DSH_IMI_SLACK_BOT_TOKEN/)
  assert.equal(out.length, 0)
  assert.equal(fetch.calls.length, 1, 'stops at the first failure')
})

test('check: the wrong token type is told apart from an invalid token', async () => {
  const { deps, err } = outputs()
  const code = await main([], FULL_ENV, { ...deps, ...fetchFor(() => json({ ok: false, error: 'not_allowed_token_type' })) })
  assert.equal(code, 1)
  assert.match(err.join('\n'), /这不是 Bot Token/)
})

test('check: a rejected app-level token exits 1 and points at the App-Level Token', async () => {
  const { deps, err } = outputs()
  const fetch = fetchFor((url) => (url.endsWith('/auth.test') ? json({ ok: true, user_id: 'U1', team_id: 'T1' }) : json({ ok: false, error: 'invalid_auth' })))
  const code = await main([], FULL_ENV, { ...deps, ...fetch, createWebSocket: helloSocket })
  assert.equal(code, 1)
  assert.match(err.join('\n'), /第 2 步 apps\.connections\.open 失败.*App-Level Token 无效.*DSH_IMI_SLACK_APP_TOKEN/)
  assert.equal(fetch.calls.length, 2)
})

test('check: any other failure of apps.connections.open suggests Socket Mode and connections:write', async () => {
  const { deps, err } = outputs()
  const fetch = fetchFor((url) => (url.endsWith('/auth.test') ? json({ ok: true, user_id: 'U1', team_id: 'T1' }) : Promise.reject(new TypeError('offline'))))
  const code = await main([], FULL_ENV, { ...deps, ...fetch, createWebSocket: helloSocket })
  assert.equal(code, 1)
  assert.match(err.join('\n'), /第 2 步 apps\.connections\.open 失败.*开启 Socket Mode.*connections:write/)
})

test('check: a socket that never says hello exits 1 with a network hint', async () => {
  const { deps, err } = outputs()
  const silent: WebSocketLike = { readyState: 1, send: () => {}, close: () => {}, addEventListener: () => {} }
  const code = await main([], FULL_ENV, { ...deps, ...fetchFor(healthy), createWebSocket: () => silent, timeoutMs: 10 })
  assert.equal(code, 1)
  assert.match(err.join('\n'), /第 3 步 Socket Mode 连接失败.*slack\.com/)
})

test('check: missing scopes are reported as a warning but still exit 0', async () => {
  const { deps, out } = outputs()
  const fetch = fetchFor((url) => (url.endsWith('/auth.test')
    ? json({ ok: true, user_id: 'U1', team_id: 'T1' }, { 'x-oauth-scopes': 'chat:write' })
    : json({ ok: true, url: WSS_URL })))
  const code = await main([], FULL_ENV, { ...deps, ...fetch, createWebSocket: helloSocket })
  assert.equal(code, 0)
  assert.match(out.join('\n'), /Bot Token Scope：缺少 app_mentions:read, im:history, files:read, files:write/)
  assert.match(out.join('\n'), /警告：Bot Token 缺少 scope app_mentions:read, im:history, files:read, files:write/)
})

test('check: --help exits 0; an unknown argument exits 1 with the usage', async () => {
  const { deps, out, err } = outputs()
  assert.equal(await main(['--help'], {}, deps), 0)
  assert.match(out.join('\n'), /用法：/)
  assert.equal(await main(['--nope'], FULL_ENV, deps), 1)
  assert.match(err.join('\n'), /未知参数：--nope/)
})
