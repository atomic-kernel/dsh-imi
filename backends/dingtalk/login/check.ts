// 钉钉应用凭据检查：用 Node 内置 fetch 请求 Stream 网关，确认 Client ID / Client Secret 能换来
// 连接地址。这是 backend 建立连接的第一步，不打开 WebSocket。
//
// 不依赖官方 SDK，不打印 Client Secret、ticket 与 endpoint，不写任何文件。失败时退出码为 1，
// 并给出平台返回的状态码与错误信息。
//
// 用法：
//   node dist/backends/dingtalk/login/check.js [--client-id <id>] [--client-secret <secret>] [--json]
//
// 凭据默认读环境变量 DSH_IMI_DINGTALK_ID / DSH_IMI_DINGTALK_SECRET（与 backend 相同）。

import { pathToFileURL } from 'node:url'

import { DEFAULT_CLIENT_ID_ENV, DEFAULT_CLIENT_SECRET_ENV } from '../src/config.js'
import { isRecord, nonEmpty, prop, reasonOf, TOPIC_ROBOT } from '../src/util.js'

const GATEWAY_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open'
const DEFAULT_TIMEOUT_MS = 15_000

const USAGE = `用法：
  node dist/backends/dingtalk/login/check.js [选项]

凭据默认从环境变量读取：
  ${DEFAULT_CLIENT_ID_ENV}
  ${DEFAULT_CLIENT_SECRET_ENV}

选项：
  --client-id <id>        覆盖环境变量中的 Client ID
  --client-secret <secret> 覆盖环境变量中的 Client Secret（会留在 shell 历史里，建议优先用环境变量）
  --json                 以 JSON 输出结果（仍不包含 Client Secret）
  -h, --help             显示帮助
`

interface Options {
  clientId?: string
  clientSecret?: string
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
    else if (arg === '--client-id' || arg === '--client-secret') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`选项 ${arg} 缺少值`)
      i += 1
      if (arg === '--client-id') options.clientId = value
      else options.clientSecret = value
    } else throw new Error(`未知参数：${arg}`)
  }
  return options
}

function maskId(value: string): string {
  if (value.length <= 4) return '*'.repeat(Math.max(1, value.length))
  if (value.length <= 10) return `${value.slice(0, 2)}***${value.slice(-2)}`
  return `${value.slice(0, 4)}***${value.slice(-4)}`
}

/** 错误文本里若意外出现 Secret，替换掉。 */
function scrub(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('***')
}

/** 平台错误响应里的 code 与说明文字；没有就返回空串。 */
function detailOf(body: unknown): string {
  if (!isRecord(body)) return ''
  const rawCode = body.code ?? body.errcode
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode) : ''
  const message = nonEmpty(body.message) ?? nonEmpty(body.msg) ?? ''
  const codePart = code === '' || code === '0' ? '' : `，code ${code}`
  return `${codePart}${message === '' ? '' : `：${message}`}`
}

/**
 * 运行检查，返回退出码：0 成功，1 失败。
 * @param argv - 命令行参数（不含 node 与脚本路径）。
 * @param env - 读取凭据的环境变量。
 * @param deps - fetch、输出流与超时（测试时注入）。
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

  const clientId = options.clientId ?? env[DEFAULT_CLIENT_ID_ENV] ?? ''
  const clientSecret = options.clientSecret ?? env[DEFAULT_CLIENT_SECRET_ENV] ?? ''
  const fail = (message: string): number => {
    const text = scrub(message, clientSecret)
    if (options.json) err(JSON.stringify({ ok: false, error: text }))
    else err(`错误：${text}`)
    return 1
  }

  if (clientId === '' || clientSecret === '') {
    return fail(`缺少 Client ID / Client Secret。请设置 ${DEFAULT_CLIENT_ID_ENV} 和 ${DEFAULT_CLIENT_SECRET_ENV}，或使用 --client-id / --client-secret。`)
  }
  if (typeof fetchImpl !== 'function') return fail('当前运行环境没有可用的 fetch。')

  try {
    // 与 SDK 建连时发出的请求相同：换取 WebSocket 的 endpoint 与 ticket。
    const response = await fetchImpl(GATEWAY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        clientId,
        clientSecret,
        ua: '',
        subscriptions: [
          { type: 'EVENT', topic: '*' },
          { type: 'CALLBACK', topic: TOPIC_ROBOT },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let body: unknown
    try {
      body = await response.json()
    } catch {
      body = undefined
    }
    const endpoint = nonEmpty(prop(body, 'endpoint'))
    const ticket = nonEmpty(prop(body, 'ticket'))
    if (!response.ok || endpoint === null || ticket === null) {
      const detail = detailOf(body)
      return fail(
        `连接 Stream 网关失败：HTTP ${response.status}${detail}。`
          + '请检查 Client ID / Client Secret 是否正确、应用是否已添加机器人能力。',
      )
    }
    const masked = maskId(clientId)
    if (options.json) out(JSON.stringify({ ok: true, clientId: masked }))
    else out(`OK: clientId=${masked}（Stream 网关已接受这组凭据）`)
    return 0
  } catch (error) {
    return fail(`连接 Stream 网关失败：${reasonOf(error)}`)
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
