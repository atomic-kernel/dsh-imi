// Slack credential and connection check.
//
// Verifies what the Slack backend needs before it can receive messages:
//   1. auth.test with the Bot Token (also reports missing bot scopes)
//   2. apps.connections.open with the App-Level Token (Socket Mode enabled, connections:write)
//   3. a WebSocket connection that receives hello
// Uses Node's built-in fetch and WebSocket only. Never prints the tokens or
// the ticketed WebSocket URL, and writes no files. Exit code 0 when all three
// steps pass, 1 otherwise, with a hint for the step that failed.
//
// 用法：
//   node dist/backends/slack/login/check.js [--json] [--help]
//
// 令牌默认读环境变量 DSH_IMI_SLACK_BOT_TOKEN / DSH_IMI_SLACK_APP_TOKEN（与 backend 相同）。

import { pathToFileURL } from 'node:url'

import { createSlackApi, REQUIRED_BOT_SCOPES, SlackApiError } from '../src/api.js'
import { DEFAULT_APP_TOKEN_ENV, DEFAULT_BOT_TOKEN_ENV } from '../src/config.js'
import { openSocketMode, type WebSocketLike } from '../src/socket.js'

const DEFAULT_TIMEOUT_MS = 15_000
const TOKEN_CODES = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'account_inactive', 'token_expired'])

const USAGE = `用法：
  node dist/backends/slack/login/check.js [--json] [--help]

依次检查两个令牌与 Socket Mode 连接。令牌默认从环境变量读取：
  ${DEFAULT_BOT_TOKEN_ENV}   Bot Token（xoxb- 开头）
  ${DEFAULT_APP_TOKEN_ENV}   App-Level Token（xapp- 开头）

选项：
  --json     以 JSON 输出结果（不包含令牌与连接地址）
  -h, --help 显示帮助

退出码：0 全部通过；1 有一步失败，输出里会说明是哪一步和怎么处理。
`

interface Options {
  json: boolean
  help: boolean
}

interface Deps {
  fetchImpl?: typeof fetch
  createWebSocket?: (url: string) => WebSocketLike
  stdout?: { write(text: string): unknown }
  stderr?: { write(text: string): unknown }
  timeoutMs?: number
}

type Env = Readonly<Record<string, string | undefined>>

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { json: false, help: false }
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--json') options.json = true
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function codeOf(error: unknown): string {
  return error instanceof SlackApiError ? error.code : ''
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function main(argv: readonly string[] = process.argv.slice(2), env: Env = process.env, deps: Deps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const out = (text: string): void => void stdout.write(`${text}\n`)
  const err = (text: string): void => void stderr.write(`${text}\n`)

  let options: Options
  try {
    options = parseArgs(argv)
  } catch (error) {
    err(`错误：${describe(error)}`)
    err(USAGE)
    return 1
  }
  if (options.help) {
    out(USAGE)
    return 0
  }

  const botToken = env[DEFAULT_BOT_TOKEN_ENV]?.trim() ?? ''
  const appToken = env[DEFAULT_APP_TOKEN_ENV]?.trim() ?? ''
  /** Error text must never echo a token, even if one leaked into a message. */
  const scrub = (text: string): string => {
    let result = text
    for (const token of [botToken, appToken]) {
      if (token !== '') result = result.split(token).join('***')
    }
    return result
  }
  const fail = (message: string): number => {
    const text = scrub(message)
    if (options.json) err(JSON.stringify({ ok: false, error: text }))
    else err(`错误：${text}`)
    return 1
  }

  if (botToken === '' || appToken === '') {
    return fail(`缺少令牌。请设置环境变量 ${DEFAULT_BOT_TOKEN_ENV}（Bot Token，xoxb- 开头）和 ${DEFAULT_APP_TOKEN_ENV}（App-Level Token，xapp- 开头）。`)
  }
  if (!botToken.startsWith('xoxb-')) {
    return fail(`${DEFAULT_BOT_TOKEN_ENV} 里应该是以 xoxb- 开头的 Bot Token（在应用的 OAuth & Permissions 页安装应用后得到）。`)
  }
  if (!appToken.startsWith('xapp-')) {
    return fail(`${DEFAULT_APP_TOKEN_ENV} 里应该是以 xapp- 开头的 App-Level Token（在应用的 Basic Information 页 App-Level Tokens 处生成）。`)
  }
  if (typeof fetchImpl !== 'function' || typeof globalThis.WebSocket !== 'function') {
    return fail('当前运行环境没有全局 fetch / WebSocket，需要 Node 22.4 以上。')
  }
  const createWebSocket = deps.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as WebSocketLike)

  const api = createSlackApi({ botToken, appToken, fetchImpl, defaultTimeoutMs: timeoutMs })

  // 1. Bot Token
  let identity: Awaited<ReturnType<typeof api.authTest>>
  try {
    identity = await api.authTest()
  } catch (error) {
    const code = codeOf(error)
    const hint = TOKEN_CODES.has(code)
      ? `Bot Token 无效或已被撤销：检查环境变量 ${DEFAULT_BOT_TOKEN_ENV}；必要时在应用后台重新安装应用，取得新的 Bot Token。`
      : code === 'not_allowed_token_type'
        ? `这不是 Bot Token：${DEFAULT_BOT_TOKEN_ENV} 里应是以 xoxb- 开头的 Bot Token。`
        : `确认 ${DEFAULT_BOT_TOKEN_ENV} 是该应用的 Bot Token，并且本机能访问 slack.com。`
    return fail(`第 1 步 auth.test 失败（${describe(error)}）。${hint}`)
  }
  const missingScopes = REQUIRED_BOT_SCOPES.filter((scope) => !identity.scopes.includes(scope))
  const scopeNote = identity.scopes.length === 0
    ? '未能读取（响应里没有 x-oauth-scopes）'
    : missingScopes.length === 0 ? '齐全' : `缺少 ${missingScopes.join(', ')}`

  // 2. App-Level Token and Socket Mode
  let url: string
  try {
    url = await api.openConnection()
  } catch (error) {
    const code = codeOf(error)
    const hint = code === 'invalid_auth'
      ? `App-Level Token 无效：检查环境变量 ${DEFAULT_APP_TOKEN_ENV}（在应用后台 Basic Information 页的 App-Level Tokens 处生成）。`
      : code === 'not_allowed_token_type'
        ? `这里需要 App-Level Token：确认 ${DEFAULT_APP_TOKEN_ENV} 里是以 xapp- 开头的 App-Level Token，两个环境变量没有填反。`
        : '确认已在应用后台开启 Socket Mode（Socket Mode 页的 Enable Socket Mode），并且 App-Level Token 带有 connections:write 权限。'
    return fail(`第 2 步 apps.connections.open 失败（${describe(error)}）。${hint}`)
  }

  // 3. The WebSocket handshake itself
  const connection = openSocketMode(url, { onEvent: () => {}, warn: () => {}, createWebSocket, helloTimeoutMs: timeoutMs })
  let appInfo: Record<string, unknown>
  try {
    appInfo = await connection.hello
  } catch (error) {
    connection.close(1000, 'check done')
    return fail(`第 3 步 Socket Mode 连接失败（${describe(error)}）。检查本机到 slack.com 的网络（包括代理）与 Node 版本。`)
  }
  connection.close(1000, 'check done')

  const appId = typeof appInfo.app_id === 'string' ? appInfo.app_id : ''
  if (options.json) {
    out(JSON.stringify({ ok: true, teamId: identity.teamId, botUserId: identity.userId, scopes: scopeNote, appId }))
  } else {
    out('OK：两个令牌有效，Socket Mode 连接正常。')
    out(`  工作区 id：${identity.teamId === '' ? '(未返回)' : identity.teamId}`)
    out(`  bot user id：${identity.userId === '' ? '(未返回)' : identity.userId}`)
    out(`  Bot Token Scope：${scopeNote}`)
    out(`  Socket Mode：已连接${appId === '' ? '' : `（app_id ${appId}）`}`)
  }
  if (missingScopes.length > 0) {
    // --json 的 stdout 必须只有一行 JSON；警告走 stderr（JSON 形状不变，`scopes` 字段已带缺失项）。
    ;(options.json ? err : out)(`警告：Bot Token 缺少 scope ${missingScopes.join(', ')}：到应用的 OAuth & Permissions 页添加，然后重新安装应用。`)
  }
  return 0
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`错误：${describe(error)}\n`)
      process.exitCode = 1
    })
}
