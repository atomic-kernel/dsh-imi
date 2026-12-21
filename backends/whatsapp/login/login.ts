#!/usr/bin/env node
// 扫码登录（设计 whatsapp-env-credentials.md §3）：在终端里画出二维码，等用户用手机 WhatsApp 扫描，
// 登录成功后把登录凭据（登录凭据 creds 和一组密钥 keys）以单行 JSON 和一行可以直接执行的 export 命令
// 输出到标准输出。不写任何文件；之后用这个环境变量启动 dsh。
//
//   node dist/backends/whatsapp/login/login.js [--timeout <seconds>]
//
// Baileys 和 qrcode-terminal 都在运行到这里时才加载；脚本不打印二维码的内容，账号只打印脱敏的形式。
// 登录成功后凭据会打印到终端，它等同于账号的密钥。脚本不调用 logout()（那会移除手机上的关联设备）。

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CREDENTIALS_ENV } from '../src/config.js'
import { normalizeJid } from '../src/inbound.js'
import { createMemoryKeyStore, disconnectCodeOf, loadBaileys, SDK_MISSING_MESSAGE, socketOptions } from '../src/session.js'
import type { BaileysModule } from '../src/session.js'
import type { WASocket } from '@whiskeysockets/baileys'
import { defaultSleep, isRecord, reasonOf, withTimeout } from '../src/util.js'

export const USAGE = `用法：
  node dist/backends/whatsapp/login/login.js [--timeout <seconds>]

选项：
  --timeout <seconds>  整体登录超时，默认 180 秒；0 表示不限制
  -h, --help           显示本帮助

说明：
  - 先安装 Baileys：在 dsh-imi 的包根目录运行 npm install @whiskeysockets/baileys@7.2.3
  - 用手机 WhatsApp 扫描终端里的二维码：设置 → 已关联的设备 → 关联设备
  - 登录成功后输出一行 JSON 和一行可以直接执行的 export 命令，不写任何文件
  - 输出的凭据等同于账号密钥：不要发给别人，注意不要把 export 命令留在 shell 的历史记录里
  - 每次运行都会在手机上新增一台名为 dsh-imi 的关联设备
`

const DEFAULT_TIMEOUT_MS = 180_000
/** 扫码后平台会主动断开连接（515），要用同一份登录状态重建 socket；最多重建这么多次。 */
const MAX_RESTARTS = 3
const CLOSE_TIMEOUT_MS = 2_000
/** 连接打开之后最多等这么久取快照：正常情况下平台会先发出「离线通知已投递完毕」。 */
export const SNAPSHOT_SETTLE_MS = 15_000
/**
 * 收到「离线通知已投递完毕」之后再等这么久才取快照：协议库发出这个事件时不等待离线消息处理完，
 * 最后几条消息写入的密钥需要一点时间才进入内存。
 */
export const SNAPSHOT_GRACE_MS = 3_000

/** 登录过程中的失败；`exitCode` 是脚本退出时使用的退出码。 */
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
  return { help: false, timeoutMs: timeoutSeconds === null ? DEFAULT_TIMEOUT_MS : Math.round(timeoutSeconds * 1000) }
}

export interface LoginOptions {
  /** 整体登录超时；0 表示不限制。 */
  timeoutMs?: number
  /** 测试注入点；默认加载真实的 Baileys。 */
  loadSdk?: () => Promise<BaileysModule>
  /** 把二维码画到终端；测试注入点。 */
  renderQr?: (content: string, stdout: NodeJS.WritableStream) => Promise<void>
  stdout?: NodeJS.WritableStream
  /** 中止时取消登录。 */
  signal?: AbortSignal
  /** 测试注入点，默认真实计时。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 测试注入点，默认真实时钟。 */
  now?: () => number
}

export interface LoginResult {
  /** 归一后的登录账号 JID。 */
  accountJid: string
  /** 输出的那一行 JSON：登录凭据和密钥的快照。 */
  credentials: string
}

/** `export NAME='…'`：值用单引号包裹，值里的单引号按 POSIX shell 的写法写成 `'\''`。 */
export function exportLine(json: string): string {
  return `export ${CREDENTIALS_ENV}='${json.replace(/'/g, `'\\''`)}'`
}

interface QrcodeTerminal {
  generate(input: string, opts: { small: boolean }, callback: (qr: string) => void): void
}

function loadQrcodeTerminal(): QrcodeTerminal {
  // qrcode-terminal 没有类型声明，按实际用到的成员断言。
  return createRequire(import.meta.url)('qrcode-terminal') as QrcodeTerminal
}

function defaultRenderQr(content: string, stdout: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolveRender, reject) => {
    try {
      loadQrcodeTerminal().generate(content, { small: true }, (qr) => {
        try {
          stdout.write(`${qr}\n`)
        } catch {
          // 输出失败不能让登录中断
        }
        resolveRender()
      })
    } catch (error) {
      reject(error)
    }
  })
}

/** 日志里只出现脱敏的账号。 */
export function maskJid(jid: string): string {
  const digits = (normalizeJid(jid) ?? jid).split('@')[0] ?? ''
  if (!/^\d+$/.test(digits)) return '***'
  if (digits.length <= 7) return `${digits.slice(0, 2)}•••${digits.slice(-2)}`
  return `${digits.slice(0, 4)}••••${digits.slice(-4)}`
}

function asLoginError(error: unknown): LoginError {
  if (error instanceof LoginError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (message === SDK_MISSING_MESSAGE) return new LoginError('sdk-missing', message)
  return new LoginError('failed', message)
}

/**
 * 运行一次扫码登录。所有外部影响（加载 Baileys、画二维码、终端输出、时钟）都可以注入，
 * 测试用替身驱动整个过程。失败时抛出 LoginError。
 */
export async function runLogin({
  timeoutMs = DEFAULT_TIMEOUT_MS,
  loadSdk = loadBaileys,
  renderQr = defaultRenderQr,
  stdout = process.stdout,
  signal,
  sleep = defaultSleep,
  now = Date.now,
}: LoginOptions = {}): Promise<LoginResult> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('runLogin: timeoutMs must be a non-negative number')
  const write = (text: string): void => {
    try {
      stdout.write(text)
    } catch {
      // 输出失败不能让登录中断
    }
  }

  let sdk: BaileysModule
  try {
    sdk = await loadSdk()
  } catch (error) {
    throw asLoginError(error)
  }
  // 登录状态只保存在内存里：协议库通过 creds.update 事件和 keys.set 把变更交给这里。
  const creds = sdk.initAuthCreds()
  const state = { creds, keys: createMemoryKeyStore() }
  const deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity

  return new Promise<LoginResult>((resolveLogin, rejectLogin) => {
    let sock: WASocket | null = null
    let settled = false
    let restarts = 0
    let qrCount = 0
    /** 连接打开之后等到什么时候取快照；null 表示连接还没有打开。 */
    let settleDeadline: number | null = null
    /** 连接是否打开过。打开之后不再受整体超时限制，只受快照时限约束。 */
    let opened = false

    const endSocket = async (): Promise<void> => {
      const current = sock
      sock = null
      if (current === null) return
      await withTimeout(Promise.resolve().then(() => current.end(undefined)), CLOSE_TIMEOUT_MS).catch(() => undefined)
    }

    /** 结束登录：先断开连接，再报告结果；`announce` 在断开之后才执行。 */
    const finish = async (error: LoginError | null, result?: LoginResult, announce?: () => void): Promise<void> => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      await endSocket()
      if (error !== null) rejectLogin(error)
      else {
        announce?.()
        resolveLogin(result!)
      }
    }

    /** 连接稳定之后取快照并输出。脚本先断开自己的连接，所以用户看到输出时它不再占用这台设备。 */
    const complete = async (): Promise<void> => {
      const account = creds.me?.id ?? ''
      const credentials = JSON.stringify({ creds, keys: state.keys.dump() }, sdk.BufferJSON.replacer)
      await finish(null, { accountJid: normalizeJid(account) ?? account, credentials }, () => {
        write(
          `\n登录成功。账号：${maskJid(account)}\n` +
            '下面两行是凭据：第 1 行是 JSON，第 2 行可以直接粘贴到终端里执行，然后启动 dsh。\n' +
            `${credentials}\n${exportLine(credentials)}\n\n` +
            '注意：凭据等同于账号密钥，拿到它的人可以以这个号码收发消息。不要发给别人，注意不要把它留在 shell 的历史记录里。\n',
        )
      })
    }

    const onAbort = (): void => {
      void finish(new LoginError('aborted', '登录已取消', 130))
    }

    const onConnectionUpdate = async (payload: unknown): Promise<void> => {
      if (settled) return
      const update = isRecord(payload) ? payload : {}
      if (typeof update.qr === 'string' && update.qr !== '') {
        qrCount += 1
        write(qrCount > 1 ? '\n二维码已刷新，请重新扫描：\n\n' : '\n请用手机 WhatsApp 扫描下面的二维码：\n手机 WhatsApp → 设置 → 已关联的设备 → 关联设备\n\n')
        try {
          await renderQr(update.qr, stdout)
        } catch (error) {
          await finish(new LoginError('qr-render-failed', `无法在终端里画出二维码（${reasonOf(error)}）`))
        }
        return
      }
      if (update.receivedPendingNotifications === true && settleDeadline !== null) {
        // 平台已经把离线期间的通知投递完毕，但协议库发出这个事件时不等待离线消息处理完：
        // 再留一段宽限期，让最后几条消息写入的密钥进入内存。原有的 15 秒上限不变。
        settleDeadline = Math.min(settleDeadline, now() + SNAPSHOT_GRACE_MS)
        return
      }
      if (update.connection === 'open') {
        if (typeof creds.me?.id !== 'string' || creds.me.id === '') {
          await finish(new LoginError('account-invalid', '登录成功，但 WhatsApp 没有返回账号信息；请重新运行本脚本'))
          return
        }
        // 连接刚打开时协议库还会继续写入密钥（离线通知里带着会话和密钥）：等它投递完毕，或者到时限。
        opened = true
        settleDeadline = now() + SNAPSHOT_SETTLE_MS
        return
      }
      if (update.connection === 'close') {
        settleDeadline = null
        const code = disconnectCodeOf(update.lastDisconnect)
        if (code === 515 && restarts < MAX_RESTARTS) {
          // 扫码后平台会主动断开连接，这是正常现象：带着已经拿到的登录状态重连。
          restarts += 1
          await endSocket()
          await connect()
          return
        }
        if (code === 401) {
          await finish(new LoginError('logged-out', 'WhatsApp 拒绝了这次登录（401）。请重新运行本脚本；如果仍然失败，请确认手机上的 WhatsApp 能正常收发消息'))
          return
        }
        if (code === 440) {
          await finish(new LoginError('replaced', '连接被另一个进程顶替（440）。请先停止其它的 dsh 进程或登录脚本，再重新运行本脚本'))
          return
        }
        await finish(new LoginError('closed', `连接已关闭（${code ?? '无状态码'}），登录没有完成。请检查网络后重新运行本脚本`))
      }
    }

    const connect = async (): Promise<void> => {
      if (settled) return
      let created: WASocket
      try {
        created = sdk.makeWASocket(socketOptions(sdk, state))
      } catch (error) {
        await finish(new LoginError('connect-failed', `无法创建 WhatsApp 连接（${reasonOf(error)}）`))
        return
      }
      sock = created
      created.ev.on('creds.update', (payload: unknown) => {
        if (isRecord(payload)) Object.assign(creds, payload)
      })
      created.ev.on('connection.update', (payload: unknown) => {
        void onConnectionUpdate(payload).catch((error: unknown) => {
          void finish(new LoginError('failed', `登录过程出错（${reasonOf(error)}）`))
        })
      })
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }

    // 等到登录结束或超时。sleep 的计时器不阻止进程退出。
    // 连接打开之后不再受整体超时限制：那时账号已经关联成功，按超时退出只会在手机上留下一台关联设备。
    void (async () => {
      while (!settled) {
        if (!opened && now() >= deadline) {
          await finish(new LoginError('timeout', '登录超时，请重新运行本脚本'))
          return
        }
        if (settleDeadline !== null && now() >= settleDeadline) {
          // 没有等到平台的通知：按时限取快照。
          await complete()
          return
        }
        const until = opened ? settleDeadline ?? Infinity : Math.min(deadline, settleDeadline ?? Infinity)
        await sleep(Math.min(1_000, Math.max(0, until - now())), signal)
        if (signal?.aborted) return
      }
    })()

    void connect()
  })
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
    await runLogin({ ...args, signal: controller.signal })
    return 0
  } catch (error) {
    if (error instanceof LoginError && error.exitCode === 130) {
      process.stderr.write('\n登录已取消。\n')
      return 130
    }
    process.stderr.write(`登录失败：${error instanceof Error ? error.message : String(error)}\n`)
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
