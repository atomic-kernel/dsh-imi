#!/usr/bin/env node
// Standalone Feishu app credential check.
//
// Uses native fetch (no SDK): exchanges App ID/Secret for a tenant access
// token, reads the bot identity, and prints only a masked App ID, the bot name
// and its open_id. It never writes credentials and never prints the token.

import { pathToFileURL } from 'node:url'

const DEFAULT_APP_ID_ENV = 'DSH_IMI_FEISHU_APP_ID'
const DEFAULT_APP_SECRET_ENV = 'DSH_IMI_FEISHU_APP_SECRET'
const DOMAINS = Object.freeze({
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
})
const DEFAULT_TIMEOUT_MS = 15_000

const USAGE = `用法：
  node backends/feishu/login/check.mjs [选项]

凭据默认从环境变量读取：
  ${DEFAULT_APP_ID_ENV}
  ${DEFAULT_APP_SECRET_ENV}

选项：
  --app-id <id>         覆盖环境变量中的 App ID
  --app-secret <secret> 覆盖环境变量中的 App Secret
  --domain <feishu|lark> 飞书国内版（默认）或 Lark 国际版
  --json                以 JSON 输出结果（仍不包含 token/secret）
  -h, --help            显示帮助
`

function writeOut(stream, text) {
  stream.write(`${text}\n`)
}

function writeErr(stream, text) {
  stream.write(`${text}\n`)
}

export function maskId(value) {
  const text = String(value ?? '')
  if (text.length <= 4) return '*'.repeat(Math.max(1, text.length))
  if (text.length <= 10) return `${text.slice(0, 2)}***${text.slice(-2)}`
  return `${text.slice(0, 4)}***${text.slice(-4)}`
}

function scrub(text, secret) {
  let out = String(text ?? '')
  if (secret) out = out.split(secret).join('***')
  return out
    .replace(
      /("?(?:tenant_access_token|access_token|app_secret|appSecret|secret)"?\s*[:=]\s*")[^"]+/gi,
      '$1***',
    )
    .replace(
      /((?:tenant_access_token|access_token|app[_-]?secret)\b\s*[:=]?\s*)[A-Za-z0-9._~+/=-]{6,}/gi,
      '$1***',
    )
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
}

function parseArgs(argv) {
  const args = { appId: undefined, appSecret: undefined, domain: undefined, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--json') {
      args.json = true
    } else if (arg === '--app-id' || arg === '--app-secret' || arg === '--domain') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`选项 ${arg} 缺少值`)
      }
      i += 1
      if (arg === '--app-id') args.appId = value
      else if (arg === '--app-secret') args.appSecret = value
      else args.domain = value
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return args
}

async function readJson(response, label) {
  if (!response || typeof response.text !== 'function') {
    throw new Error(`${label} 返回了无法读取的响应`)
  }
  let text
  try {
    text = await response.text()
  } catch (error) {
    throw new Error(`读取${label}响应失败：${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const payload = JSON.parse(text)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('not an object')
    return payload
  } catch {
    throw new Error(`${label} 返回了非 JSON 响应`)
  }
}

function httpErrorMessage(response, payload) {
  const status = Number(response?.status)
  const detail = payload?.msg ?? payload?.message ?? ''
  return `HTTP ${Number.isFinite(status) ? status : 'unknown'}${detail ? `：${detail}` : ''}`
}

async function requestTenantToken({ appId, appSecret, baseUrl, fetchImpl, timeoutMs }) {
  let response
  try {
    response = await fetchImpl(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`请求 tenant token 失败：${error instanceof Error ? error.message : String(error)}`)
  }

  const payload = await readJson(response, 'tenant token')
  if (response.ok === false) throw new Error(`获取 tenant token 失败：${httpErrorMessage(response, payload)}`)
  if (Number(payload.code) !== 0) {
    throw new Error(
      `获取 tenant token 失败：code=${payload.code ?? 'unknown'}`
        + `${payload.msg ? ` ${payload.msg}` : ''}`,
    )
  }
  const token = payload.tenant_access_token
  if (typeof token !== 'string' || !token) {
    throw new Error('获取 tenant token 失败：响应中没有 tenant_access_token')
  }
  return token
}

async function requestBotInfo({ token, baseUrl, fetchImpl, timeoutMs }) {
  let response
  try {
    response = await fetchImpl(`${baseUrl}/open-apis/bot/v3/info/`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`读取 bot 信息失败：${error instanceof Error ? error.message : String(error)}`)
  }

  const payload = await readJson(response, 'bot 信息')
  if (response.ok === false) throw new Error(`读取 bot 信息失败：${httpErrorMessage(response, payload)}`)
  if (Number(payload.code) !== 0) {
    throw new Error(
      `读取 bot 信息失败：code=${payload.code ?? 'unknown'}`
        + `${payload.msg ? ` ${payload.msg}` : ''}`,
    )
  }
  const bot = payload.bot ?? payload.data?.bot ?? {}
  const openId = typeof bot.open_id === 'string' ? bot.open_id : ''
  if (!openId) throw new Error('读取 bot 信息失败：响应中没有 open_id')
  const name = [bot.app_name, bot.bot_name]
    .find((value) => typeof value === 'string' && value.trim())
  return {
    openId,
    name: name ? name.trim().replace(/\s+/g, ' ') : '',
  }
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  {
    fetchImpl = fetch,
    stdout = process.stdout,
    stderr = process.stderr,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {},
) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    writeErr(stderr, `错误：${scrub(error.message)}`)
    writeErr(stderr, USAGE)
    return 1
  }

  if (args.help) {
    writeOut(stdout, USAGE)
    return 0
  }

  const appId = args.appId ?? env?.[DEFAULT_APP_ID_ENV]
  const appSecret = args.appSecret ?? env?.[DEFAULT_APP_SECRET_ENV]
  const domain = args.domain ?? 'feishu'
  const fail = (message) => {
    const text = scrub(message, appSecret)
    if (args.json) writeErr(stderr, JSON.stringify({ ok: false, error: text }))
    else writeErr(stderr, `错误：${text}`)
    return 1
  }

  if (!appId || !appSecret) {
    return fail(
      `缺少 App ID/App Secret。请设置 ${DEFAULT_APP_ID_ENV} 和 ${DEFAULT_APP_SECRET_ENV}，`
        + '或使用 --app-id/--app-secret。',
    )
  }
  if (!Object.hasOwn(DOMAINS, domain)) {
    return fail('domain 必须是 "feishu" 或 "lark"。')
  }
  if (typeof fetchImpl !== 'function') {
    return fail('当前运行环境没有可用的 fetch。')
  }

  try {
    const baseUrl = DOMAINS[domain]
    const token = await requestTenantToken({
      appId,
      appSecret,
      baseUrl,
      fetchImpl,
      timeoutMs,
    })
    const bot = await requestBotInfo({ token, baseUrl, fetchImpl, timeoutMs })
    const maskedAppId = maskId(appId)

    if (args.json) {
      writeOut(stdout, JSON.stringify({
        ok: true,
        appId: maskedAppId,
        bot: { name: bot.name, open_id: bot.openId },
      }))
    } else {
      writeOut(
        stdout,
        `OK: appId=${maskedAppId} bot=${bot.name || '(未命名)'} open_id=${bot.openId}`,
      )
    }
    return 0
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      writeErr(process.stderr, `错误：${scrub(error instanceof Error ? error.message : String(error))}`)
      process.exitCode = 1
    })
}
