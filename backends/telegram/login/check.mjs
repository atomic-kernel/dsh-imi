#!/usr/bin/env node
// Standalone Telegram Bot Token check.
//
// Calls Bot API getMe and prints only the bot id/username/name. The token is
// read from --token or DSH_IMI_TELEGRAM_BOT_TOKEN and is never printed or
// written to disk.

import { pathToFileURL } from 'node:url'
import { createTelegramApi } from '../src/api.mjs'

const DEFAULT_TOKEN_ENV = 'DSH_IMI_TELEGRAM_BOT_TOKEN'

const USAGE = `用法：
  node backends/telegram/login/check.mjs [--token <BotToken>] [--json]

Bot Token 默认从环境变量读取：
  ${DEFAULT_TOKEN_ENV}

选项：
  --token <token>  覆盖环境变量中的 Bot Token
  --json           以 JSON 输出结果（仍不包含 token）
  -h, --help       显示帮助
`

const defaultIO = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
}

function scrub(text, token) {
  let out = String(text ?? '')
  if (token) out = out.split(token).join('***')
  return out.replace(/\b\d{6,}:[A-Za-z0-9_-]{10,}\b/g, '***')
}

function parseArgs(argv) {
  const args = { token: undefined, json: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      args.help = true
    } else if (arg === '--json') {
      args.json = true
    } else if (arg === '--token') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error('选项 --token 缺少值')
      }
      index += 1
      args.token = value
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return args
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl = fetch,
  io = defaultIO,
) {
  let args
  try {
    args = parseArgs(argv)
  } catch (error) {
    io.err(`错误：${scrub(error.message)}`)
    io.err(USAGE)
    return 1
  }

  if (args.help) {
    io.out(USAGE)
    return 0
  }

  const token = args.token ?? env[DEFAULT_TOKEN_ENV]
  if (typeof token !== 'string' || !token.trim()) {
    const message = `缺少 Bot Token。请设置 ${DEFAULT_TOKEN_ENV}，或使用 --token。`
    if (args.json) io.err(JSON.stringify({ ok: false, error: message }))
    else io.err(`错误：${message}`)
    return 1
  }

  try {
    const api = createTelegramApi({ token: token.trim(), fetchImpl })
    const me = await api.getMe()
    if (!me || me.is_bot !== true || me.id === undefined || me.id === null) {
      throw new Error('该 token 不属于 Telegram bot')
    }
    const name = [me.first_name, me.last_name]
      .filter((value) => typeof value === 'string' && value.trim())
      .join(' ')
    const result = {
      ok: true,
      id: me.id,
      username: typeof me.username === 'string' ? me.username : null,
      name: name || null,
    }
    if (args.json) io.out(JSON.stringify(result))
    else {
      io.out(`OK: id=${result.id} username=${result.username ? `@${result.username}` : '-'} `
        + `name=${result.name ?? '-'}`)
    }
    return 0
  } catch (error) {
    const message = scrub(error instanceof Error ? error.message : String(error), token)
    if (args.json) io.err(JSON.stringify({ ok: false, error: message }))
    else io.err(`错误：${message}`)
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
      process.stderr.write(`错误：${scrub(error instanceof Error ? error.message : String(error))}\n`)
      process.exitCode = 1
    })
}
