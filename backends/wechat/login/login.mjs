#!/usr/bin/env node
// Interactive iLink QR login for the WeChat backend.
//
// Standalone: prints a terminal QR code, handles PIN/redirect/refresh states,
// and writes the credential file atomically with mode 0600. It never prints the
// bot token.

import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import qrcodeTerminal from 'qrcode-terminal'
import {
  createWeChatApi,
  DEFAULT_BASE_URL,
  normalizeBaseUrl,
} from '../src/api.mjs'
import { DEFAULT_TOKEN_FILE, expandPath } from '../src/config.mjs'
import { readTokenFile, writeTokenFile } from '../src/state.mjs'

const MAX_QR_REFRESHES = 3
const DEFAULT_TIMEOUT_SECONDS = 300
const PIN_NEEDED_MESSAGE = '需要输入手机微信上显示的数字 PIN，但当前不是交互式终端；'
  + '请在终端里运行登录脚本。'

export const USAGE = `用法:
  node backends/wechat/login/login.mjs [--out <path>] [--base-url <url>] [--timeout <seconds>]

选项:
  --out <path>         凭据输出文件（默认 ~/.dsh-imi/wechat.json）
  --base-url <url>     iLink API 入口（默认 https://ilinkai.weixin.qq.com/）
  --timeout <seconds>  整体登录超时（默认 300 秒，0 表示不限制）
  -h, --help           显示本帮助

说明:
  - 用微信扫描终端二维码；如手机要求 PIN，会在终端提示输入。
  - 部分账号需要先在微信侧完成实名验证；本脚本不自动处理实名。
  - 登录成功后只写入凭据文件（权限 0600），不会打印 token。
`

export class LoginError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LoginError'
    this.code = code
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function idString(value) {
  if (typeof value === 'string') return value.trim() ? value.trim() : null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function isHttpUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function maskId(value) {
  const text = String(value)
  if (text.length <= 8) return '***'
  return `${text.slice(0, 4)}…${text.slice(-4)}`
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer = null
    const finish = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal?.addEventListener?.('abort', finish, { once: true })
  })
}

function defaultRenderQr(content, stdout) {
  return new Promise((resolveRender) => {
    qrcodeTerminal.generate(content, { small: true }, (qr) => {
      try {
        stdout.write(`${qr}\n`)
      } catch {
        // output failures must not break login
      }
      resolveRender()
    })
  })
}

function defaultReadPin({ stdin, stdout, signal }) {
  return new Promise((resolvePin, rejectPin) => {
    if (!stdin?.isTTY) {
      rejectPin(new LoginError('PIN_REQUIRED', PIN_NEEDED_MESSAGE))
      return
    }
    const rl = createInterface({ input: stdin, output: stdout })
    let settled = false
    const cleanup = () => {
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      try {
        rl.close()
      } catch {
        // ignore
      }
      rejectPin(new LoginError('ABORTED', 'login cancelled'))
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    rl.question('请输入 PIN: ', (answer) => {
      if (settled) return
      settled = true
      cleanup()
      try {
        rl.close()
      } catch {
        // ignore
      }
      resolvePin(String(answer ?? '').trim())
    })
  })
}

function safeWrite(stream, text) {
  try {
    stream?.write?.(text)
  } catch {
    // output failures must not break login
  }
}

function parseValueArg(argv, index, key) {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new LoginError('USAGE', `${key} 需要一个值`)
  }
  return value
}

/** Parse CLI args for the login script. Exported for tests. */
export function parseLoginArgs(argv, { home, cwd } = {}) {
  let outFile = null
  let baseUrlRaw = null
  let timeoutSeconds = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') return { help: true }
    if (arg === '--out' || arg.startsWith('--out=')) {
      outFile = arg.includes('=') ? arg.slice('--out='.length) : parseValueArg(argv, i++, '--out')
      if (!outFile) throw new LoginError('USAGE', '--out 需要一个非空路径')
      continue
    }
    if (arg === '--base-url' || arg.startsWith('--base-url=')) {
      baseUrlRaw = arg.includes('=')
        ? arg.slice('--base-url='.length)
        : parseValueArg(argv, i++, '--base-url')
      if (!baseUrlRaw) throw new LoginError('USAGE', '--base-url 需要一个非空 URL')
      continue
    }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg.includes('=')
        ? arg.slice('--timeout='.length)
        : parseValueArg(argv, i++, '--timeout')
      if (!value || !value.trim()) throw new LoginError('USAGE', '--timeout 需要非负秒数')
      const seconds = Number(value)
      if (!Number.isFinite(seconds) || seconds < 0) {
        throw new LoginError('USAGE', '--timeout 需要非负秒数')
      }
      timeoutSeconds = seconds
      continue
    }
    throw new LoginError('USAGE', `未知参数: ${arg}`)
  }

  let baseUrl
  try {
    baseUrl = normalizeBaseUrl(baseUrlRaw ?? DEFAULT_BASE_URL)
  } catch {
    throw new LoginError('USAGE', '--base-url 必须是受信任微信域名上的 HTTPS URL')
  }

  const out = expandPath(outFile ?? DEFAULT_TOKEN_FILE, { home, cwd })
  return {
    help: false,
    outFile: out,
    baseUrl,
    timeoutMs: timeoutSeconds === null
      ? DEFAULT_TIMEOUT_SECONDS * 1_000
      : Math.round(timeoutSeconds * 1_000),
  }
}

/**
 * Run the QR login state machine. Injectable for tests; never prints the token.
 */
export async function runLogin({
  outFile,
  baseUrl = DEFAULT_BASE_URL,
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1_000,
  api = createWeChatApi(),
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  isTTY = Boolean(stdin?.isTTY),
  signal,
  readPin,
  renderQr = defaultRenderQr,
  sleep = defaultSleep,
  now = Date.now,
  cwd,
  home,
} = {}) {
  if (!api || typeof api.beginLogin !== 'function' || typeof api.pollLogin !== 'function') {
    throw new TypeError('runLogin: api is required')
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('runLogin: timeoutMs must be a non-negative number')
  }
  const outPath = expandPath(outFile ?? DEFAULT_TOKEN_FILE, { home, cwd })
  let apiBase
  try {
    apiBase = normalizeBaseUrl(baseUrl)
  } catch {
    throw new LoginError('INVALID_BASE_URL', '登录入口必须是受信任微信域名上的 HTTPS URL')
  }
  // QR creation uses the fixed entry; a `scaned_but_redirect` only moves the
  // status long-poll host.
  const qrBaseUrl = apiBase
  let pollBaseUrl = apiBase

  const writeOut = (text) => safeWrite(stdout, text)
  const writeErr = (text) => safeWrite(stderr, text)
  const deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity

  let qrcode = null
  let verifyCode = null
  let refreshes = 0

  const refresh = (reason) => {
    if (refreshes >= MAX_QR_REFRESHES) {
      throw new LoginError('REFRESH_LIMIT', `${reason}；二维码已刷新 ${MAX_QR_REFRESHES} 次，请稍后重新登录`)
    }
    refreshes += 1
    qrcode = null
    verifyCode = null
    writeOut(`${reason}，正在刷新二维码（${refreshes}/${MAX_QR_REFRESHES}）…\n`)
  }

  const remainingMs = () => {
    if (deadline === Infinity) return DEFAULT_TIMEOUT_SECONDS * 1_000
    return Math.max(0, deadline - now())
  }

  const readPinValue = async () => {
    if (!readPin && !isTTY) {
      throw new LoginError('PIN_REQUIRED', PIN_NEEDED_MESSAGE)
    }
    const reader = readPin ?? ((options) => defaultReadPin({
      stdin,
      stdout,
      signal: options?.signal,
    }))
    const value = await reader({ stdin, stdout, stderr, signal })
    const pin = String(value ?? '').trim()
    if (!/^\d+$/.test(pin)) {
      throw new LoginError('PIN_INVALID', 'PIN 必须是数字，请重新登录后再试')
    }
    return pin
  }

  while (now() < deadline) {
    if (signal?.aborted) throw new LoginError('ABORTED', 'login cancelled')

    if (!qrcode) {
      let login
      try {
        login = await api.beginLogin({ baseUrl: qrBaseUrl, localTokens: [], signal })
      } catch (error) {
        if (signal?.aborted) throw new LoginError('ABORTED', 'login cancelled')
        throw error
      }
      qrcode = nonEmptyString(login?.qrcode)
      if (!qrcode) throw new LoginError('INVALID_QR', '微信未返回二维码令牌')
      const content = nonEmptyString(login?.qrcodeImgContent) ?? qrcode
      writeOut('\n请使用微信扫描下方二维码登录 dsh-imi WeChat backend：\n\n')
      try {
        await renderQr(content, stdout)
      } catch (error) {
        if (signal?.aborted) throw new LoginError('ABORTED', 'login cancelled')
        throw error
      }
      if (isHttpUrl(content)) writeOut(`\n二维码内容：${content}\n`)
      writeOut('等待扫码…\n')
    }

    const pollTimeoutMs = Math.min(35_000, Math.max(1, remainingMs()))
    let status
    try {
      status = await api.pollLogin({
        baseUrl: pollBaseUrl,
        qrcode,
        verifyCode,
        timeoutMs: pollTimeoutMs,
        signal,
      })
    } catch (error) {
      if (signal?.aborted || error?.code === 'ABORTED') {
        throw new LoginError('ABORTED', 'login cancelled')
      }
      if (error?.code === 'TIMEOUT' || error?.code === 'NETWORK_ERROR') {
        writeErr('暂时无法连接微信登录服务，继续等待…\n')
        await sleep(500, signal)
        continue
      }
      throw error
    }

    switch (status?.status) {
      case 'wait':
        break
      case 'scaned':
        writeOut('已扫码，请在手机上确认登录。\n')
        verifyCode = null
        break
      case 'need_verifycode':
      case 'confirmed_but_need_verifycode':
        writeOut('请在手机上查看数字 PIN。\n')
        verifyCode = await readPinValue()
        break
      case 'expired':
        refresh('二维码已过期')
        break
      case 'verify_code_blocked':
        writeOut('PIN 错误次数过多。\n')
        refresh('PIN 验证被限制')
        break
      case 'scaned_but_redirect': {
        const host = nonEmptyString(status.redirect_host)
        if (host) {
          const candidate = /^https:\/\//i.test(host) ? host : `https://${host}/`
          try {
            pollBaseUrl = normalizeBaseUrl(candidate)
          } catch {
            throw new LoginError('INVALID_REDIRECT', '微信返回的登录重定向地址不受信任')
          }
          writeOut('登录服务已切换，继续等待手机确认。\n')
        }
        break
      }
      case 'binded_redirect': {
        // Re-login of an already bound bot returns no new credentials. Keep
        // the existing local token file when it is still valid.
        let existing = null
        try {
          existing = await readTokenFile(outPath)
        } catch {
          existing = null
        }
        if (existing) {
          writeOut('该机器人已绑定，沿用本机现有凭据。\n')
          writeOut(`botId: ${maskId(existing.botId)}  ownerUserId: ${maskId(existing.ownerUserId)}\n`)
          return {
            outFile: outPath,
            botId: existing.botId,
            ownerUserId: existing.ownerUserId,
            baseUrl: existing.baseUrl,
          }
        }
        throw new LoginError(
          'BINDED_REDIRECT',
          '该机器人已绑定，微信未签发新凭据；本机也没有可用的旧凭据，请先在微信侧解绑后重试',
        )
      }
      case 'confirmed': {
        const botToken = nonEmptyString(status.bot_token)
        const botId = idString(status.ilink_bot_id)
        const ownerUserId = idString(status.ilink_user_id)
        if (!botToken || !botId || !ownerUserId) {
          throw new LoginError('INVALID_CREDENTIALS', '登录成功但微信返回的凭据字段不完整')
        }
        let finalBaseUrl = pollBaseUrl
        if (nonEmptyString(status.baseurl)) {
          try {
            finalBaseUrl = normalizeBaseUrl(status.baseurl)
          } catch {
            throw new LoginError('INVALID_BASE_URL', '微信返回的 API 地址不受信任')
          }
        }
        const loggedInAt = new Date(now()).toISOString()
        let saved
        try {
          saved = await writeTokenFile(outPath, {
            botToken,
            botId,
            accountId: botId,
            ownerUserId,
            baseUrl: finalBaseUrl,
            loggedInAt,
          })
        } catch {
          throw new LoginError('WRITE_FAILED', `无法写入凭据文件: ${outPath}`)
        }
        writeOut(`\n登录成功，凭据已写入 ${outPath}\n`)
        writeOut(`botId: ${maskId(saved.botId)}  ownerUserId: ${maskId(saved.ownerUserId)}\n`)
        return {
          outFile: outPath,
          botId: saved.botId,
          ownerUserId: saved.ownerUserId,
          baseUrl: saved.baseUrl,
        }
      }
      default:
        throw new LoginError('INVALID_STATUS', '微信返回了无法识别的扫码状态')
    }
  }

  throw new LoginError('TIMEOUT', '登录超时，请重新运行登录脚本')
}

async function main() {
  let args
  try {
    args = parseLoginArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`登录参数错误：${error.message}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    process.stdout.write(USAGE)
    return
  }

  const controller = new AbortController()
  const onSigint = () => controller.abort()
  process.once('SIGINT', onSigint)
  try {
    const result = await runLogin({
      ...args,
      api: createWeChatApi(),
      signal: controller.signal,
    })
    process.stdout.write(`\n完成。凭据文件: ${result.outFile}\n`)
  } catch (error) {
    if (controller.signal.aborted || error?.code === 'ABORTED') {
      process.stderr.write('\n登录已取消。\n')
      process.exitCode = 130
    } else {
      process.stderr.write(`登录失败：${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

const isMain = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) void main()
