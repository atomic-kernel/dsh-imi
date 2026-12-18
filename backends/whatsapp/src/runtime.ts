// 运行时（设计 §3、§4）：生命周期与重连、入站处理顺序、窗口固定、回声与去重、
// 分段发送、固定回执、停止。连接由注入的 openSession 建立，这里不接触 Baileys。

import { randomBytes } from 'node:crypto'
import { segmentText } from '../../shared/src/segment.js'
import type { AuthenticationState } from '@whiskeysockets/baileys'
import type { BackendConfig } from './config.js'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from './config.js'
import { buildAccount, isWindowCommand, normalizeInbound } from './inbound.js'
import type { Account, InboundResult } from './inbound.js'
import { log } from './log.js'
import type { RuntimeLogger } from './log.js'
import type { OpenSessionDeps, Session } from './session.js'
import { defaultSleep, isRecord, reasonOf } from './util.js'

/** 一段最多多少个 UTF-16 code unit（设计 §7.1）。 */
export const TEXT_MAX = 4000
/** 一次 send 或一条固定回执的总预算。 */
export const SEND_DEADLINE_MS = 60_000
export const RECONNECT_MIN_MS = 1_000
export const RECONNECT_MAX_MS = 30_000
/** 判断补投的消息时，时间戳与断开时刻允许的偏差（设计 §3.2）。 */
export const APPEND_SKEW_MS = 60_000
/** 回声抑制与去重集合的大小。 */
export const RECENT_IDS_MAX = 1000
/** 被拒绝的发送者最多记多少个（每个只记一次日志）。 */
export const WARNED_SENDERS_MAX = 1000
/** 每个 backend 各自复制一份（backends/README.md §4）。 */
export const WINDOW_RECEIPT = '[窗口] 已固定在此处。'
/**
 * 平台连续要求立即重连（515）的次数上限。中间没有成功连上就一直重连，说明重连解决不了问题；
 * 登录脚本对同样的情况也限制为 3 次。
 */
export const MAX_IMMEDIATE_RESTARTS = 3
/** 两条「无法解密」告警之间的最小间隔；第一条不受它限制。 */
export const UNDECRYPTABLE_WARN_INTERVAL_MS = 60_000

type Outcome =
  | { readonly terminal: true; readonly message: string }
  | { readonly terminal: false; readonly code: number | null; readonly delay: number }

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  send(text: string): Promise<boolean>
}

export interface RuntimeDeps {
  config: BackendConfig
  /** 登录状态（登录凭据和密钥存储）：每次连接都交给 openSession，运行期间只保存在内存里。 */
  auth: AuthenticationState
  logger: RuntimeLogger
  /** 核心注入的入站回调。 */
  input: (text: string) => unknown
  /** 建立一次连接；测试注入替身。 */
  openSession: (deps: OpenSessionDeps) => Promise<Session>
  /** 测试注入点，默认真实时钟。 */
  now?: () => number
  /** 测试注入点，默认真实计时；可被 signal 中止。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 测试注入点，默认 SEND_DEADLINE_MS。 */
  sendDeadlineMs?: number
}

/** 断开后的处置（设计 §3.1 的表）。 */
function classify(code: number | null, qr: boolean, failures: number, immediateRestarts: number): Outcome {
  if (qr) {
    return {
      terminal: true,
      message: `平台要求重新扫码，已停止连接。请停止 dsh，在 dsh-imi 的包根目录运行 ${LOGIN_COMMAND} 重新登录，用它输出的新值替换环境变量 ${CREDENTIALS_ENV}，再启动 dsh`,
    }
  }
  if (code === 401) {
    return {
      terminal: true,
      message: `登录已失效（401）：关联设备可能已被移除。请停止 dsh，在 dsh-imi 的包根目录运行 ${LOGIN_COMMAND} 重新登录，用它输出的新值替换环境变量 ${CREDENTIALS_ENV}，再启动 dsh`,
    }
  }
  if (code === 440) {
    return {
      terminal: true,
      message: '连接被另一个进程顶替（440）：一份凭据同一时间只能给一个进程使用。请停止另一个 dsh 进程或登录脚本，然后重启 dsh',
    }
  }
  if (code === 403 || code === 411 || code === 419) {
    return {
      terminal: true,
      message: `连接被平台拒绝（${code}），已停止重连。请升级 @whiskeysockets/baileys 后重启 dsh`,
    }
  }
  if (code === 515) {
    if (immediateRestarts >= MAX_IMMEDIATE_RESTARTS) {
      return {
        terminal: true,
        message: `平台连续 ${MAX_IMMEDIATE_RESTARTS} 次要求重新连接（515），已停止重连。请升级 @whiskeysockets/baileys 后重启 dsh`,
      }
    }
    return { terminal: false, code, delay: 0 }
  }
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.min(failures, 10))
  return { terminal: false, code, delay }
}

function maskAccount(account: Account): string {
  const digits = ([...account.jids][0] ?? '').split('@')[0] ?? ''
  if (digits.length <= 7) return '***'
  return `${digits.slice(0, 4)}••••${digits.slice(-4)}`
}

/** 往有界集合里加一项，满了删最早的一项。 */
function remember(set: Set<string>, value: string, max: number): void {
  set.delete(value)
  set.add(value)
  while (set.size > max) set.delete(set.values().next().value as string)
}

/** 补投的消息的时间戳（毫秒）；取不到时为 null。 */
function appendTimestampMs(raw: unknown): number | null {
  const timestamp = isRecord(raw) ? raw.messageTimestamp : undefined
  return typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp * 1000 : null
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

export function createRuntime({
  config,
  auth,
  logger,
  input,
  openSession,
  now = Date.now,
  sleep = defaultSleep,
  sendDeadlineMs = SEND_DEADLINE_MS,
}: RuntimeDeps): Runtime {
  const allowedUsers = config.allowedUsers
  const info = (message: string): void => log(logger, 'info', message)
  const warn = (message: string): void => log(logger, 'warn', message)

  let started = false
  let stopped = false
  let connected = false
  let session: Session | null = null
  let account: Account | null = null
  /** 固定窗口（输出点）：聊天的 JID。 */
  let pin: string | null = null
  let failures = 0
  /** 连续收到 515 且中间没有连上的次数；每次 open 后归零。 */
  let immediateRestarts = 0
  let outcome: Outcome = { terminal: false, code: null, delay: 0 }
  /** 上一次断开的时刻（减去时钟偏差）：之后补投的消息只有不早于它的才处理。 */
  let appendCutoffMs = 0
  let closed = Promise.resolve()
  let resolveClosed: () => void = () => undefined
  const stopController = new AbortController()
  const active = new Set<AbortController>()
  const recentIds = new Set<string>()
  const warnedSenders = new Set<string>()
  /** 本次运行中无法解密的消息数，以及上一条告警的时刻。 */
  let undecryptable = 0
  let undecryptableWarnedAt = Number.NEGATIVE_INFINITY

  function handle(raw: unknown, appended: boolean, undecryptableMessage: boolean): void {
    if (stopped || !connected || account === null) return
    // 放在补投消息的时间判断之前：重启后离线期间的消息都是补投的，它们无法解密时同样要告警。
    if (undecryptableMessage) {
      noteUndecryptable()
      return
    }
    try {
      if (appended) {
        const timestamp = appendTimestampMs(raw)
        // dsh 没有运行时收到的旧消息不处理；没有时间戳的补投消息也不处理。
        if (timestamp === null || timestamp < appendCutoffMs) return
      }
      const result = normalizeInbound(raw, { account, allowedUsers, recentIds })
      if (result.action === 'reject') {
        warnRejected(result)
        return
      }
      if (result.action === 'ignore') return

      if (isWindowCommand(result.body)) {
        // 命令的 id 也要记下：同一条命令被重复补投时不再发第二次回执。
        remember(recentIds, result.id, RECENT_IDS_MAX)
        pin = result.chat
        sendReceipt(result.chat)
        return
      }
      if (pin !== null && pin !== result.chat) return
      remember(recentIds, result.id, RECENT_IDS_MAX)
      if (pin === null) pin = result.chat
      info(`已接受一条消息（${result.kind}）`)
      callInput(`${result.quote}${result.body}`)
    } catch (error) {
      warn(`处理入站消息失败（${reasonOf(error)}）`)
    }
  }

  /** 无法解密的消息：累计计数；第一条立即告警，之后限制频率，避免刷屏。 */
  function noteUndecryptable(): void {
    undecryptable += 1
    const at = now()
    if (undecryptable > 1 && at - undecryptableWarnedAt < UNDECRYPTABLE_WARN_INTERVAL_MS) return
    undecryptableWarnedAt = at
    warn(
      `有消息因为无法解密而丢失（本次运行累计 ${undecryptable} 条）。请停止 dsh，重新运行 ${LOGIN_COMMAND} 扫码登录，用它输出的新值替换环境变量 ${CREDENTIALS_ENV} 后再启动 dsh`,
    )
  }

  /** 不在名单里的发送者：个人账号会收到所有联系人的私聊，所以每个发送者只记一次。 */
  function warnRejected(result: Extract<InboundResult, { action: 'reject' }>): void {
    const key = [...result.senderJids].sort().join(',')
    if (warnedSenders.has(key)) return
    remember(warnedSenders, key, WARNED_SENDERS_MAX)
    const where = result.chat.endsWith('@g.us') ? '（群聊）' : ''
    warn(`已忽略不在 allowedUsers 中的发送者${where}：${result.senderJids.join(', ')}`)
  }

  function callInput(text: string): void {
    try {
      const result = input(text)
      if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
        void (result as PromiseLike<unknown>).then(undefined, (error: unknown) => {
          warn(`核心处理输入失败（${reasonOf(error)}）`)
        })
      }
    } catch (error) {
      warn(`核心处理输入失败（${reasonOf(error)}）`)
    }
  }

  function connect(): Promise<void> {
    const done = deferred()
    closed = done.promise
    resolveClosed = done.resolve
    return openSession({
      auth,
      logger,
      events: {
        open: (user) => {
          connected = true
          account = buildAccount(user)
          if (account === null) {
            // 一个有效别名都没有时按未连接处理：没有账号就无法判断谁是谁。
            connected = false
            warn('WhatsApp 没有返回有效的登录账号；在重新连接之前不收发消息')
            return
          }
          failures = 0
          immediateRestarts = 0
          info(`已连接：${maskAccount(account)}`)
        },
        close: (code, qr) => {
          connected = false
          appendCutoffMs = now() - APPEND_SKEW_MS
          outcome = classify(code, qr, failures, immediateRestarts)
          done.resolve()
        },
        message: handle,
      },
    }).then((opened) => {
      session = opened
    })
  }

  async function loop(): Promise<void> {
    while (!stopped) {
      await closed
      if (stopped) return
      if (outcome.terminal) {
        warn(outcome.message)
        return
      }
      if (outcome.delay > 0) {
        warn(`连接已断开（${outcome.code ?? '无状态码'}），${outcome.delay}ms 后重连`)
        failures += 1
        await sleep(outcome.delay, stopController.signal)
        if (stopped) return
      } else {
        warn(`连接已断开（${outcome.code ?? '无状态码'}），立即重连`)
        immediateRestarts += 1
      }
      try {
        await connect()
      } catch (error) {
        warn(`无法重新建立连接，已停止重连（${reasonOf(error)}）`)
        return
      }
      if (stopped) {
        await session?.end()
        return
      }
    }
  }

  /** 发送一段：先登记消息 id（抑制回显），再发送，最后把平台返回的 id 也登记上。 */
  async function sendChunk(sock: Session, target: string, text: string, signal: AbortSignal): Promise<void> {
    const messageId = randomBytes(10).toString('hex').toUpperCase()
    remember(recentIds, messageId, RECENT_IDS_MAX)
    const result = await sock.sendText(target, text, { messageId, signal })
    const returned = result?.key?.id
    if (typeof returned === 'string' && returned !== '') remember(recentIds, returned, RECENT_IDS_MAX)
  }

  function sendReceipt(chat: string): void {
    const sock = session
    if (stopped || !connected || sock === null) {
      warn('未连接，固定回执没有发出')
      return
    }
    const controller = new AbortController()
    active.add(controller)
    const timer = setTimeout(() => controller.abort(), sendDeadlineMs)
    timer.unref?.()
    void sendChunk(sock, chat, WINDOW_RECEIPT, controller.signal)
      .catch((error: unknown) => {
        if (!stopped) warn(`固定回执发送失败（${reasonOf(error)}）`)
      })
      .finally(() => {
        clearTimeout(timer)
        active.delete(controller)
      })
  }

  async function send(text: string): Promise<boolean> {
    if (!started || stopped || !connected || pin === null || typeof text !== 'string') return false
    if (text === '') return true
    // 输出点和连接都在开始执行时读取：之后窗口被重新固定或连接断开，本次发送都不改目标。
    const target = pin
    const sock = session
    if (sock === null) return false
    const controller = new AbortController()
    active.add(controller)
    const timer = setTimeout(() => controller.abort(), sendDeadlineMs)
    timer.unref?.()
    try {
      for (const chunk of segmentText(text, TEXT_MAX)) {
        if (controller.signal.aborted) return false
        await sendChunk(sock, target, chunk, controller.signal)
      }
      return true
    } catch (error) {
      if (!stopped) warn(`发送失败（${reasonOf(error)}）`)
      return false
    } finally {
      clearTimeout(timer)
      active.delete(controller)
    }
  }

  async function start(): Promise<void> {
    if (started) throw new Error('dsh-imi whatsapp: backend already started')
    started = true
    appendCutoffMs = now() - APPEND_SKEW_MS
    try {
      await connect()
    } catch (error) {
      started = false
      throw error
    }
    info('已开始，等待连接')
    void loop().catch((error: unknown) => {
      warn(`重连循环异常退出（${reasonOf(error)}）`)
    })
  }

  async function stop(): Promise<void> {
    if (stopped) return
    stopped = true
    // 唤醒正在等待「连接已关闭」的循环和正在等待的重连延迟；它们看到 stopped 后退出。
    stopController.abort()
    resolveClosed()
    for (const controller of active) controller.abort()
    active.clear()
    await session?.end()
  }

  return { start, stop, send }
}
