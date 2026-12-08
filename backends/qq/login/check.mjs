#!/usr/bin/env node
// Standalone QQ Bot credential check.
//
// Reads AppID/AppSecret from --app-id/--app-secret or the default env names,
// requests an access token, and prints only a masked AppID plus expires_in.
// It never writes credentials to disk and never prints the token.

import { pathToFileURL } from 'node:url'

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const DEFAULT_APP_ID_ENV = 'DSH_IMI_QQ_APP_ID'
const DEFAULT_APP_SECRET_ENV = 'DSH_IMI_QQ_APP_SECRET'

const USAGE = `用法：
  node backends/qq/login/check.mjs [--app-id <AppID>] [--app-secret <AppSecret>] [--json]

凭据默认从环境变量读取：
  ${DEFAULT_APP_ID_ENV}
  ${DEFAULT_APP_SECRET_ENV}

选项：
  --app-id <id>        覆盖环境变量中的 AppID
  --app-secret <secret> 覆盖环境变量中的 AppSecret
  --json               以 JSON 输出结果（仍不包含 token）
  -h, --help           显示帮助
`

function writeOut(text) {
  process.stdout.write(`${text}\n`)
}

function writeErr(text) {
  process.stderr.write(`${text}\n`)
}

function maskId(value) {
  const text = String(value ?? '')
  if (text.length <= 4) return '*'.repeat(Math.max(1, text.length))
  if (text.length <= 10) return `${text.slice(0, 2)}***${text.slice(-2)}`
  return `${text.slice(0, 4)}***${text.slice(-4)}`
}

function scrub(text, secret) {
  let out = String(text ?? '')
  if (secret) out = out.split(secret).join('***')
  return out.replace(
    /("?(?:access_token|clientSecret|client_secret|appSecret|app_secret|secret)"?\s*[:=]\s*")[^"]+/gi,
    '$1***',
  )
}

function parseArgs(argv) {
  const args = { appId: undefined, appSecret: undefined, json: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--json') {
      args.json = true
    } else if (arg === '--app-id' || arg === '--app-secret') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`选项 ${arg} 缺少值`)
      }
      i += 1
      if (arg === '--app-id') args.appId = value
      else args.appSecret = value
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return args
}

async function requestToken({ appId, appSecret, fetchImpl }) {
  let response
  try {
    response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId, clientSecret: appSecret }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new Error(`请求失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let bodyText
  try {
    bodyText = await response.text()
  } catch (error) {
    throw new Error(`读取响应失败：${error instanceof Error ? error.message : String(error)}`)
  }

  let payload = null
  try {
    payload = JSON.parse(bodyText)
  } catch {
    // handled below
  }

  if (!response.ok) {
    const detail =
      payload?.message ?? payload?.msg ?? payload?.error ?? bodyText.slice(0, 200) ?? ''
    throw new Error(`HTTP ${response.status}${detail ? `：${detail}` : ''}`)
  }
  if (!payload || typeof payload.access_token !== 'string' || !payload.access_token) {
    const detail = payload?.message ?? payload?.msg ?? payload?.error
    throw new Error(`响应中没有 access_token${detail ? `：${detail}` : ''}`)
  }

  const expires = Number(payload.expires_in)
  return {
    expiresIn: Number.isFinite(expires) ? expires : payload.expires_in,
  }
}

export async function main(argv = process.argv.slice(2), env = process.env, fetchImpl = fetch) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    writeErr(`错误：${scrub(error.message)}`)
    writeErr(USAGE)
    return 1
  }

  if (args.help) {
    writeOut(USAGE)
    return 0
  }

  const appId = args.appId ?? env[DEFAULT_APP_ID_ENV]
  const appSecret = args.appSecret ?? env[DEFAULT_APP_SECRET_ENV]
  if (!appId || !appSecret) {
    const message = `缺少 AppID/AppSecret。请设置 ${DEFAULT_APP_ID_ENV} 和 ${DEFAULT_APP_SECRET_ENV}，或使用 --app-id/--app-secret。`
    if (args.json) writeErr(JSON.stringify({ ok: false, error: message }))
    else writeErr(`错误：${message}`)
    return 1
  }

  try {
    const result = await requestToken({ appId, appSecret, fetchImpl })
    if (args.json) {
      writeOut(
        JSON.stringify({
          ok: true,
          appId: maskId(appId),
          expires_in: result.expiresIn,
        }),
      )
    } else {
      writeOut(`OK: appId=${maskId(appId)} expires_in=${result.expiresIn}`)
    }
    return 0
  } catch (error) {
    const message = scrub(error instanceof Error ? error.message : String(error), appSecret)
    if (args.json) writeErr(JSON.stringify({ ok: false, error: message }))
    else writeErr(`错误：${message}`)
    return 1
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
      writeErr(`错误：${scrub(error instanceof Error ? error.message : String(error))}`)
      process.exitCode = 1
    })
}
