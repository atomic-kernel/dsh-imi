// 飞书应用凭据检查：用 Node 内置 fetch 换取 tenant token 并读取机器人信息。
//
// 不依赖官方 SDK（SDK 安装之前也能用它排查凭据问题），不打印 token 与 secret，不写任何文件。
// 失败时退出码为 1，并给出平台返回的 code / msg。
//
// 用法：
//   node dist/backends/feishu/login/check.js [--app-id <id>] [--app-secret <secret>] [--domain feishu|lark] [--json]
//
// 凭据默认读环境变量 DSH_IMI_FEISHU_APP_ID / DSH_IMI_FEISHU_APP_SECRET（与 backend 相同）。

import { pathToFileURL } from 'node:url'

import { DEFAULT_APP_ID_ENV, DEFAULT_APP_SECRET_ENV } from '../src/config.js'
import { isRecord, nonEmpty, numOf, prop, reasonOf } from '../src/util.js'

const DOMAINS = { feishu: 'https://open.feishu.cn', lark: 'https://open.larksuite.com' } as const
type DomainName = keyof typeof DOMAINS
const DEFAULT_TIMEOUT_MS = 15_000

const USAGE = `用法：
  node dist/backends/feishu/login/check.js [选项]

凭据默认从环境变量读取：
  ${DEFAULT_APP_ID_ENV}
  ${DEFAULT_APP_SECRET_ENV}

选项：
  --app-id <id>          覆盖环境变量中的 App ID
  --app-secret <secret>  覆盖环境变量中的 App Secret（会留在 shell 历史里，建议优先用环境变量）
  --domain <feishu|lark> 飞书国内版（默认）或 Lark 国际版
  --json                 以 JSON 输出结果（仍不包含 token / secret）
  -h, --help             显示帮助
`

interface Options {
  appId?: string
  appSecret?: string
  domain?: string
  json: boolean
  help: boolean
}

interface Deps {
  fetchImpl?: typeof fetch
  stdout?: { write(text: string): unknown }
  stderr?: { write(text: string): unknown }
  timeoutMs?: number
}

type Env = Readonly<Record<string, string | undefined>>

function parseArgs(argv: readonly string[]): Options {
  const options: Options = { json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--json') options.json = true
    else if (arg === '--app-id' || arg === '--app-secret' || arg === '--domain') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`选项 ${arg} 缺少值`)
      i += 1
      if (arg === '--app-id') options.appId = value
      else if (arg === '--app-secret') options.appSecret = value
      else options.domain = value
    } else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function maskId(value: string): string {
  if (value.length <= 4) return '*'.repeat(Math.max(1, value.length))
  if (value.length <= 10) return `${value.slice(0, 2)}***${value.slice(-2)}`
  return `${value.slice(0, 4)}***${value.slice(-4)}`
}

/** 错误文本里若意外出现 secret，替换掉。 */
function scrub(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('***')
}

async function fetchJson(
  url: string,
  init: { method: 'GET' | 'POST'; body?: string; authorization?: string },
  label: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {}
  if (init.body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8'
  if (init.authorization !== undefined) headers.Authorization = init.authorization
  let response: Response
  try {
    response = await fetchImpl(url, { method: init.method, headers, body: init.body, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    throw new Error(`${label}请求失败：${reasonOf(error)}`)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error(`${label}失败：返回了非 JSON 响应（HTTP ${response.status}）`)
  }
  if (!isRecord(payload)) throw new Error(`${label}失败：返回了无法识别的响应（HTTP ${response.status}）`)
  const code = numOf(payload.code)
  if (!response.ok || code !== 0) {
    const detail = nonEmpty(payload.msg) ?? nonEmpty(payload.message) ?? ''
    throw new Error(`${label}失败：HTTP ${response.status}${code === null ? '' : `，code ${code}`}${detail ? `：${detail}` : ''}`)
  }
  return payload
}

/**
 * 运行检查，返回退出码：0 成功，1 失败。
 * @param argv - 命令行参数（不含 node 与脚本路径）。
 * @param env - 读取凭据的环境变量。
 * @param deps - fetch 与输出流（测试时注入）。
 */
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
    err(`错误：${reasonOf(error)}`)
    err(USAGE)
    return 1
  }
  if (options.help) {
    out(USAGE)
    return 0
  }

  const appId = options.appId ?? env[DEFAULT_APP_ID_ENV] ?? ''
  const appSecret = options.appSecret ?? env[DEFAULT_APP_SECRET_ENV] ?? ''
  const fail = (message: string): number => {
    const text = scrub(message, appSecret)
    if (options.json) err(JSON.stringify({ ok: false, error: text }))
    else err(`错误：${text}`)
    return 1
  }

  if (appId === '' || appSecret === '') {
    return fail(`缺少 App ID / App Secret。请设置 ${DEFAULT_APP_ID_ENV} 和 ${DEFAULT_APP_SECRET_ENV}，或使用 --app-id / --app-secret。`)
  }
  const domainName = options.domain ?? 'feishu'
  if (!(domainName in DOMAINS)) return fail('domain 必须是 "feishu" 或 "lark"。')
  if (typeof fetchImpl !== 'function') return fail('当前运行环境没有可用的 fetch。')

  try {
    const baseUrl = DOMAINS[domainName as DomainName]
    // 与 backend 启动后读取机器人身份是同样的两步：换 token，再读机器人信息。
    const token = await fetchJson(
      `${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
      { method: 'POST', body: JSON.stringify({ app_id: appId, app_secret: appSecret }) },
      '换取 tenant token',
      fetchImpl,
      timeoutMs,
    )
    const accessToken = nonEmpty(prop(token, 'tenant_access_token'))
    if (accessToken === null) throw new Error('获取 tenant token 失败：响应中没有 tenant_access_token')
    const info = await fetchJson(
      `${baseUrl}/open-apis/bot/v3/info/`,
      { method: 'GET', authorization: `Bearer ${accessToken}` },
      '读取机器人信息',
      fetchImpl,
      timeoutMs,
    )
    const bot = prop(info, 'bot') ?? prop(prop(info, 'data'), 'bot')
    const openId = nonEmpty(prop(bot, 'open_id'))
    if (openId === null) throw new Error('读取机器人信息失败：响应中没有 bot.open_id')
    const name = nonEmpty(prop(bot, 'app_name')) ?? nonEmpty(prop(bot, 'bot_name')) ?? ''

    const maskedAppId = maskId(appId)
    if (options.json) out(JSON.stringify({ ok: true, appId: maskedAppId, bot: { name, open_id: openId } }))
    else out(`OK: appId=${maskedAppId} bot=${name === '' ? '(未命名)' : name} open_id=${openId}`)
    return 0
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error: unknown) => {
      process.stderr.write(`错误：${reasonOf(error)}\n`)
      process.exitCode = 1
    })
}
