#!/usr/bin/env node
// Standalone WhatsApp Web QR login for the dsh-imi WhatsApp backend.
//
// This script prints the QR code to the terminal, saves the linked-device auth
// state and exits. It never prints the raw QR value or credentials, and it
// never calls Baileys logout() (that would remove the linked device).
//
// qrcode-terminal and @whiskeysockets/baileys are imported dynamically so the
// rest of the backend/tests work without either package installed.

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_AUTH_DIR, expandPath } from '../src/config.mjs'
import {
  disconnectStatusCode,
  hardenAuthDirectory,
  loadBaileys,
  wrapAuthStateHarden,
} from '../src/session.mjs'

const DEFAULT_TIMEOUT_SECONDS = 120
const SILENT_LOGGER = Object.freeze({
  level: 'silent',
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return this },
})

export const USAGE = `用法:
  node backends/whatsapp/login/login.mjs [--auth-dir <path>] [--timeout <seconds>]

选项:
  --auth-dir <path>    auth 目录（默认 ${DEFAULT_AUTH_DIR}）
  --timeout <seconds>  整体登录超时（默认 ${DEFAULT_TIMEOUT_SECONDS} 秒；0 表示不限制）
  -h, --help           显示本帮助

说明:
  - 手机 WhatsApp → 设置 → 已关联的设备 → 关联设备，扫描终端二维码。
  - 登录成功后只写入 auth 目录（0700/0600），不打印凭据。
  - 同一 auth 目录同时只能有一个进程使用；请先停止 dsh。
  - 重新配对需先删除 auth 目录；本脚本不自动删除凭据。
  - Baileys 需手动安装：
      npm install --no-save @whiskeysockets/baileys@7.0.0-rc14
`

export class LoginError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'LoginError'
    this.code = code
  }
}

function safeWrite(stream, text) {
  try {
    stream?.write?.(text)
  } catch {
    // output failures must not break login
  }
}

function withLoginTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new LoginError('TIMEOUT', '登录关闭超时'))
    }, timeoutMs)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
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
  let authDirValue = null
  let timeoutSeconds = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') return { help: true }
    if (arg === '--auth-dir' || arg.startsWith('--auth-dir=')) {
      authDirValue = arg.includes('=')
        ? arg.slice('--auth-dir='.length)
        : parseValueArg(argv, i++, '--auth-dir')
      if (!authDirValue || !authDirValue.trim()) {
        throw new LoginError('USAGE', '--auth-dir 需要一个非空路径')
      }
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

  const authDir = expandPath(authDirValue ?? DEFAULT_AUTH_DIR, { home, cwd })
  return {
    help: false,
    authDir,
    timeoutMs: timeoutSeconds === null
      ? DEFAULT_TIMEOUT_SECONDS * 1_000
      : Math.round(timeoutSeconds * 1_000),
  }
}

export function maskJid(value) {
  const text = String(value ?? '')
  const at = text.indexOf('@')
  const digits = (at === -1 ? text : text.slice(0, at)).split(':')[0]
  if (!/^\d+$/.test(digits)) return '***'
  if (digits.length <= 7) return `${digits.slice(0, 2)}•••${digits.slice(-2)}`
  return `${digits.slice(0, 4)}••••${digits.slice(-4)}`
}

async function defaultRenderQr(content, stdout) {
  let qrcodeTerminal
  try {
    qrcodeTerminal = (await import('qrcode-terminal')).default
  } catch (error) {
    throw new LoginError('QR_RENDERER_MISSING',
      '缺少 qrcode-terminal；请运行 npm install（qrcode-terminal 已是 dsh-imi 依赖）')
  }
  await new Promise((resolveRender) => {
    qrcodeTerminal.generate(content, { small: true }, (qr) => {
      safeWrite(stdout, `${qr}\n`)
      resolveRender()
    })
  })
}

/**
 * Run the QR login state machine. Injectable for offline tests; never prints
 * the raw QR value or auth-state contents.
 */
export async function runLogin({
  authDir,
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1_000,
  stdout = process.stdout,
  stderr = process.stderr,
  signal,
  loadBaileys: loadSdk = loadBaileys,
  loadAuthState,
  makeSocket,
  renderQr = defaultRenderQr,
  hardenAuthDir = hardenAuthDirectory,
  now = Date.now,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new TypeError('runLogin: timeoutMs must be a non-negative number')
  }
  const outDir = expandPath(authDir ?? DEFAULT_AUTH_DIR)
  const writeOut = (text) => safeWrite(stdout, text)
  const writeErr = (text) => safeWrite(stderr, text)
  const deadline = timeoutMs > 0 ? now() + timeoutMs : Infinity

  let sdk
  try {
    sdk = await loadSdk()
  } catch (error) {
    throw error instanceof LoginError ? error : new LoginError('SDK_MISSING',
      '缺少 @whiskeysockets/baileys；请运行 '
      + 'npm install --no-save @whiskeysockets/baileys@7.0.0-rc14')
  }
  const authLoader = loadAuthState ?? sdk?.useMultiFileAuthState
  const socketFactory = makeSocket ?? sdk?.default ?? sdk?.makeWASocket
  if (typeof authLoader !== 'function' || typeof socketFactory !== 'function') {
    throw new LoginError('SDK_MISSING',
      '缺少 @whiskeysockets/baileys；请运行 '
      + 'npm install --no-save @whiskeysockets/baileys@7.0.0-rc14')
  }

  await hardenAuthDir(outDir)
  const loaded = await authLoader(outDir)
  if (!loaded?.state || typeof loaded.saveCreds !== 'function') {
    throw new LoginError('AUTH_INVALID', 'auth state 无法加载；请删除 auth 目录后重试')
  }
  const { state, saveCreds } = loaded
  wrapAuthStateHarden(state, { authDir: outDir, hardenAuthDir })

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    let socket = null
    let restarts = 0
    let qrCount = 0
    let saveChain = Promise.resolve()
    let timer = null
    let signalHandler = null

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (signal && signalHandler) {
        signal.removeEventListener('abort', signalHandler)
        signalHandler = null
      }
    }

    const endSocket = async () => {
      const current = socket
      socket = null
      if (!current || typeof current.end !== 'function') return
      try {
        await withLoginTimeout(Promise.resolve(current.end(undefined)), 2_000)
      } catch {
        // closing must not turn a login result into an error
      }
    }

    const queueSave = () => {
      saveChain = saveChain
        .then(async () => {
          await saveCreds()
          await hardenAuthDir(outDir)
        })
        .catch((error) => {
          writeErr(`保存登录凭据失败（${error?.code ?? 'ERROR'}）。\n`)
        })
    }

    const finish = async (error, accountJid = null) => {
      if (settled) return
      settled = true
      cleanup()
      if (error) {
        await endSocket()
        rejectPromise(error)
        return
      }
      try {
        await saveChain
        await saveCreds()
        await hardenAuthDir(outDir)
      } catch (saveError) {
        await endSocket()
        rejectPromise(new LoginError('WRITE_FAILED', '无法保存登录凭据；请检查 auth 目录权限'))
        return
      }
      await endSocket()
      resolvePromise({ authDir: outDir, accountJid })
    }

    const connect = async () => {
      if (settled) return
      let nextSocket
      try {
        nextSocket = await socketFactory({
          auth: state,
          logger: SILENT_LOGGER,
          markOnlineOnConnect: false,
          syncFullHistory: false,
          shouldSyncHistoryMessage: () => false,
          getMessage: async () => undefined,
          generateHighQualityLinkPreview: false,
        })
      } catch (error) {
        await finish(new LoginError('CONNECT_FAILED',
          `无法创建 WhatsApp 连接（${error?.code ?? 'ERROR'}）`))
        return
      }
      if (settled) {
        try { await nextSocket.end(undefined) } catch { /* ignore */ }
        return
      }
      socket = nextSocket

      socket.ev.on('creds.update', queueSave)
      socket.ev.on('connection.update', (update) => {
        if (settled || socket !== nextSocket) return
        if (typeof update?.qr === 'string' && update.qr) {
          qrCount += 1
          if (qrCount > 1) writeOut('二维码已更新，请重新扫描。\n')
          writeOut('\n请使用手机 WhatsApp 扫描下方二维码登录 dsh-imi：\n'
            + '手机 WhatsApp → 设置 → 已关联的设备 → 关联设备\n\n')
          Promise.resolve().then(() => renderQr(update.qr, stdout)).catch(() => {
            void finish(new LoginError('QR_RENDERER_MISSING',
              '无法渲染二维码；请确认 qrcode-terminal 已安装'))
          })
          return
        }
        if (update?.connection === 'open') {
          const identity = socket?.user?.id ? socket.user : state?.creds?.me
          const accountJid = typeof identity?.id === 'string' ? identity.id : ''
          if (!accountJid) {
            void finish(new LoginError('ACCOUNT_INVALID',
              '登录成功但 WhatsApp 没有返回有效账号；请重试'))
            return
          }
          writeOut('\n登录成功。\n')
          writeOut(`账号: ${maskJid(accountJid)}\n`)
          writeOut(`auth 目录: ${outDir}\n`)
          void finish(null, accountJid)
          return
        }
        if (update?.connection === 'close') {
          const status = disconnectStatusCode(update.lastDisconnect?.error)
          if (status === 401) {
            void finish(new LoginError('LOGGED_OUT',
              '关联设备已被移除/失效；请删除 auth 目录后重新登录'))
            return
          }
          if (status === 405) {
            void finish(new LoginError('VERSION_REJECTED',
              'WhatsApp 拒绝了当前 Web 版本（405）；请升级 @whiskeysockets/baileys 后重试'))
            return
          }
          if (status === 515 && restarts < 1) {
            restarts += 1
            void (async () => {
              await saveChain
              await endSocket()
              await connect()
            })().catch((error) => {
              void finish(error instanceof LoginError ? error : new LoginError('CONNECT_FAILED',
                `登录重启失败（${error?.code ?? 'ERROR'}）`))
            })
            return
          }
          void finish(new LoginError('CONNECT_CLOSED',
            `登录连接已关闭（${status ?? 'unknown'}）；请重试`))
        }
      })
    }

    if (signal) {
      if (signal.aborted) {
        settled = true
        cleanup()
        rejectPromise(new LoginError('ABORTED', '登录已取消'))
        return
      }
      signalHandler = () => {
        void finish(new LoginError('ABORTED', '登录已取消'))
      }
      signal.addEventListener('abort', signalHandler, { once: true })
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        void finish(new LoginError('TIMEOUT', '登录超时，请重新运行登录脚本'))
      }, Math.max(0, deadline - now()))
    }

    connect().catch((error) => {
      void finish(error instanceof LoginError ? error : new LoginError('CONNECT_FAILED',
        `登录失败（${error?.code ?? 'ERROR'}）`))
    })
  })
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
  let terminationSignal = null
  const onSigint = () => { terminationSignal = 'SIGINT'; controller.abort() }
  const onSigterm = () => { terminationSignal = 'SIGTERM'; controller.abort() }
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  try {
    await runLogin({ ...args, signal: controller.signal })
  } catch (error) {
    if (controller.signal.aborted || error?.code === 'ABORTED') {
      process.stderr.write('\n登录已取消。\n')
      process.exitCode = terminationSignal === 'SIGTERM' ? 143 : 130
    } else {
      process.stderr.write(`登录失败：${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
  }
}

const isMain = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) void main()
