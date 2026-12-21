#!/usr/bin/env node
// Scan-to-login for the WeChat backend (design §6).
//
// Fetches a QR code, renders it in the terminal, polls the scan status (the
// phone may ask for a PIN), then prints the credentials to stdout: one line
// of JSON and one `export` command for the environment variable the backend
// reads (design wechat-env-credentials.md §3). Nothing is written to disk.
//
//   node dist/backends/wechat/login/login.js [--timeout <seconds>]
//
// `qrcode-terminal` is loaded lazily and only here; the backend itself has no
// third-party dependency.

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createIlinkApi, DEFAULT_BASE_URL, describeError, ilinkCodeOf, normalizeBaseUrl } from '../src/api.js'
import type { IlinkApi, LoginStatus } from '../src/api.js'
import { CREDENTIALS_ENV } from '../src/config.js'

const MAX_QR_REFRESHES = 3
const DEFAULT_TIMEOUT_SECONDS = 300
const UNBIND_HINT = '请先在微信侧解除绑定（据用户报告，入口在微信「设置 → 插件」，未经确认），再重新运行本脚本'

export const USAGE = `用法：
  node dist/backends/wechat/login/login.js [--timeout <seconds>]

选项：
  --timeout <seconds>   整体登录超时，默认 300 秒；0 表示不限制
  -h, --help            显示本帮助

说明：
  - 用 bot 所有者本人的微信扫描终端里的二维码；手机上可能要求输入 PIN，终端会提示你输入。
  - 登录成功后把凭据输出到终端：一行 JSON，以及一行可以直接执行的 export 命令；不写任何文件。
  - 凭据等同于账号密钥：不要发给别人，注意不要把 export 命令留在 shell 的历史记录里。
`

/** A failure with the process exit code it maps to. */
export class LoginError extends Error {
  readonly code: string
  readonly exitCode: number

  constructor(code: string, message: string, exitCode = 1) {
    super(message)
    this.name = 'LoginError'
    this.code = code
    this.exitCode = exitCode
  }
}

export type LoginArgs = { help: true } | { help: false; timeoutMs: number }

export function parseLoginArgs(argv: string[]): LoginArgs {
  let timeoutSeconds: number | null = null
  const valueOf = (index: number, key: string): string => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new LoginError('usage', `${key} 需要一个值`, 2)
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '-h' || arg === '--help') return { help: true }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const raw = arg === '--timeout' ? valueOf(i++, '--timeout') : arg.slice('--timeout='.length)
      const seconds = Number(raw)
      if (raw.trim() === '' || !Number.isFinite(seconds) || seconds < 0) {
        throw new LoginError('usage', '--timeout 需要非负秒数', 2)
      }
      timeoutSeconds = seconds
      continue
    }
    throw new LoginError('usage', `未知参数：${arg}`, 2)
  }
  return {
    help: false,
    timeoutMs: timeoutSeconds === null ? DEFAULT_TIMEOUT_SECONDS * 1_000 : Math.round(timeoutSeconds * 1_000),
  }
}

export interface PinReader {
  (streams: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream; signal?: AbortSignal }): Promise<string>
}

export interface LoginOptions {
  /** Overall limit of one login attempt; 0 means unlimited. */
  timeoutMs?: number
  /** Test seam; defaults to the real client. */
  api?: IlinkApi
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  stdin?: NodeJS.ReadableStream
  /** Whether a PIN can be asked for; defaults to `process.stdin.isTTY`. */
  isTTY?: boolean
  /** Aborting cancels the login. */
  signal?: AbortSignal
  /** Test seam for reading the PIN. */
  readPin?: PinReader
  /** Test seam for drawing the QR code. */
  renderQr?: (content: string, stdout: NodeJS.WritableStream) => Promise<void>
  /** Test seam; defaults to a real timer that resolves early on abort. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  now?: () => number
}

export interface LoginResult {
  /** The credentials as printed: the JSON line the backend parses from its environment variable. */
  json: string
  ownerUserId: string
}

interface QrcodeTerminal {
  generate(input: string, opts: { small: boolean }, callback: (qr: string) => void): void
}

let qrcodeTerminal: QrcodeTerminal | undefined

function loadQrcodeTerminal(): QrcodeTerminal {
  qrcodeTerminal ??= createRequire(import.meta.url)('qrcode-terminal') as QrcodeTerminal
  return qrcodeTerminal
}

function defaultRenderQr(content: string, stdout: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolveRender, reject) => {
    try {
      loadQrcodeTerminal().generate(content, { small: true }, (qr) => {
        try {
          stdout.write(`${qr}\n`)
        } catch {
          // output failures must not break login
        }
        resolveRender()
      })
    } catch (error) {
      reject(error)
    }
  })
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) {
      resolveSleep()
      return
    }
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolveSleep()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

const defaultReadPin: PinReader = ({ stdin, stdout, signal }) => new Promise((resolvePin, reject) => {
  const rl = createInterface({ input: stdin as NodeJS.ReadStream, output: stdout as NodeJS.WriteStream })
  const settle = (action: () => void): void => {
    signal?.removeEventListener('abort', onAbort)
    rl.close()
    action()
  }
  const onAbort = (): void => settle(() => reject(new LoginError('aborted', '登录已取消', 130)))
  if (signal?.aborted) {
    onAbort()
    return
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  rl.question('请输入 PIN: ', (answer) => settle(() => resolvePin(answer)))
})

/** `export NAME='…'` for POSIX shells: a single quote inside the value is written as `'\''`. */
function exportCommand(json: string): string {
  return `export ${CREDENTIALS_ENV}='${json.replace(/'/g, `'\\''`)}'`
}

/**
 * Run the QR login. Every external effect (HTTP, terminal, clock) is
 * injectable, so tests drive the whole state loop without a TTY or network.
 * Throws LoginError on failure.
 */
export async function runLogin({
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1_000,
  api = createIlinkApi(),
  stdout = process.stdout,
  stderr = process.stderr,
  stdin = process.stdin,
  isTTY = Boolean(process.stdin.isTTY),
  signal,
  readPin,
  renderQr = defaultRenderQr,
  sleep = defaultSleep,
  now = Date.now,
}: LoginOptions = {}): Promise<LoginResult> {
  if (typeof api.getBotQrcode !== 'function' || typeof api.getQrcodeStatus !== 'function') {
    throw new TypeError('runLogin: api with getBotQrcode and getQrcodeStatus is required')
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('runLogin: timeoutMs must be a non-negative number')

  const deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity
  const write = (text: string): void => {
    try {
      stdout.write(text)
    } catch {
      // output failures must not break login
    }
  }
  const writeErr = (text: string): void => {
    try {
      stderr.write(text)
    } catch {
      // output failures must not break login
    }
  }

  let qrcode: string | null = null
  let verifyCode: string | null = null
  let refreshes = 0
  let pollBaseUrl = DEFAULT_BASE_URL

  const refresh = (reason: string): void => {
    if (refreshes >= MAX_QR_REFRESHES) {
      throw new LoginError('refresh-limit', `${reason}；二维码已刷新 ${MAX_QR_REFRESHES} 次，请稍后重新登录`)
    }
    refreshes += 1
    qrcode = null
    verifyCode = null
    write(`${reason}，正在刷新二维码（${refreshes}/${MAX_QR_REFRESHES}）…\n`)
  }

  const readPinValue = async (): Promise<string> => {
    if (readPin === undefined && !isTTY) {
      throw new LoginError('pin-required', '需要在终端里输入手机上显示的 PIN；请在交互式终端中运行本脚本')
    }
    const reader = readPin ?? defaultReadPin
    const pin = String(await withinDeadline(reader({ stdin, stdout, stderr, signal })) ?? '').trim()
    if (!/^\d+$/.test(pin)) throw new LoginError('pin-invalid', 'PIN 必须是数字；请重新运行登录脚本')
    return pin
  }

  /** `promise`, or a timeout error when the overall deadline passes while it is pending (e.g. while a PIN is typed). */
  async function withinDeadline<T>(promise: Promise<T>): Promise<T> {
    if (!Number.isFinite(deadline)) return promise
    const limit = new AbortController()
    try {
      return await Promise.race([
        promise,
        sleep(Math.max(0, deadline - now()), limit.signal).then(() => {
          throw new LoginError('timeout', '登录超时，请重新运行登录脚本')
        }),
      ])
    } finally {
      limit.abort() // the wait is over: drop the timer so the script can exit promptly
    }
  }

  while (now() < deadline) {
    if (signal?.aborted) throw new LoginError('aborted', '登录已取消', 130)

    if (qrcode === null) {
      let issued: { qrcode: string; qrcodeImgContent: string }
      try {
        issued = await api.getBotQrcode({ signal })
      } catch (error) {
        if (signal?.aborted) throw new LoginError('aborted', '登录已取消', 130)
        throw new LoginError('qr-failed', `无法获取二维码（${describeError(error)}）`)
      }
      qrcode = issued.qrcode
      write('\n请用 bot 所有者本人的微信扫描下面的二维码：\n\n')
      await renderQr(issued.qrcodeImgContent === '' ? issued.qrcode : issued.qrcodeImgContent, stdout)
      write('\n等待扫码…\n')
    }

    let status: LoginStatus
    try {
      status = await api.getQrcodeStatus({
        qrcode,
        verifyCode: verifyCode ?? undefined,
        baseUrl: pollBaseUrl,
        signal,
      })
    } catch (error) {
      if (signal?.aborted || ilinkCodeOf(error) === 'aborted') throw new LoginError('aborted', '登录已取消', 130)
      if (ilinkCodeOf(error) === 'timeout' || ilinkCodeOf(error) === 'network') {
        // The 35-second poll timed out or the network hiccuped: keep waiting.
        writeErr('暂时无法连接微信登录服务，继续等待…\n')
        await sleep(500, signal)
        continue
      }
      throw new LoginError('poll-failed', `查询扫码状态失败（${describeError(error)}）`)
    }

    if (status.status === 'wait') continue
    if (status.status === 'scaned') {
      write('已扫码，请在手机上确认登录。\n')
      verifyCode = null
      continue
    }
    if (status.status.includes('need_verifycode')) {
      write('请在终端输入手机上显示的数字 PIN。\n')
      verifyCode = await readPinValue()
      continue
    }
    if (status.status === 'expired') {
      refresh('二维码已过期')
      continue
    }
    if (status.status === 'verify_code_blocked') {
      write('PIN 输入错误次数过多。\n')
      refresh('PIN 验证被限制')
      continue
    }
    if (status.status === 'scaned_but_redirect') {
      if (status.redirectHost) {
        const host = status.redirectHost
        const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(host) ? host : `https://${host}/`
        try {
          pollBaseUrl = normalizeBaseUrl(candidate)
        } catch {
          throw new LoginError('invalid-redirect', '微信返回的登录服务地址不受信任，已停止登录')
        }
        write('登录服务已切换，继续等待手机确认…\n')
      }
      continue
    }
    // `binded_redirect`: WeChat issues no new credentials. Whether the previous ones still work is for dsh to tell.
    if (status.status === 'binded_redirect') {
      throw new LoginError('binded', `该微信账号已经绑定过，微信不再签发新的凭据。上一次登录得到的凭据还能使用时请继续使用；不能使用时${UNBIND_HINT}`)
    }
    if (status.status === 'confirmed') {
      const { botToken, botId, ownerUserId } = status
      if (!botToken || !botId || !ownerUserId) {
        throw new LoginError('invalid-credentials', '登录成功，但微信返回的凭据不完整；请重新运行登录脚本')
      }
      let baseUrl = pollBaseUrl
      if (status.baseUrl) {
        try {
          baseUrl = normalizeBaseUrl(status.baseUrl)
        } catch {
          throw new LoginError('invalid-base-url', '微信返回的 API 地址不受信任，已放弃输出凭据')
        }
      }
      // The field names are those of the platform's login response; the backend parses this same JSON.
      const json = JSON.stringify({ bot_token: botToken, ilink_bot_id: botId, ilink_user_id: ownerUserId, baseurl: baseUrl })
      write(`\n登录成功。所有者的 user id：${ownerUserId}\n`)
      write('下面两行是凭据：第 1 行是 JSON，第 2 行可以直接粘贴到终端里执行，然后启动 dsh。\n')
      write(`${json}\n\n`)
      write(`${exportCommand(json)}\n\n`)
      write('注意：凭据等同于账号密钥，不要发给别人，注意不要把它留在 shell 的历史记录里。\n')
      write(`allowedUsers 留空时只有这个微信号可以使用 bot；要明确写出时：allowedUsers: ['${ownerUserId}']\n`)
      return { json, ownerUserId }
    }
    throw new LoginError('invalid-status', `微信返回了无法识别的扫码状态：${status.status}`)
  }
  throw new LoginError('timeout', '登录超时，请重新运行登录脚本')
}

async function main(): Promise<number> {
  let args: LoginArgs
  try {
    args = parseLoginArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof LoginError) {
      process.stderr.write(`参数错误：${error.message}\n\n${USAGE}`)
      return error.exitCode
    }
    throw error
  }
  if (args.help) {
    process.stdout.write(USAGE)
    return 0
  }

  const controller = new AbortController()
  const onSigint = (): void => controller.abort()
  process.once('SIGINT', onSigint)
  try {
    await runLogin({ ...args, api: createIlinkApi(), signal: controller.signal })
    return 0
  } catch (error) {
    if (error instanceof LoginError && error.exitCode === 130) {
      process.stderr.write('\n登录已取消。\n')
      return 130
    }
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`登录失败：${message}\n`)
    return error instanceof LoginError ? error.exitCode : 1
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1]!)).href
if (isMain) {
  void main().then((code) => {
    process.exitCode = code
  })
}
