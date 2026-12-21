// 运行时（设计 §3、§4、§14.4–§14.6）：生命周期与重连、入站处理顺序、窗口固定、回声与去重、
// 入站媒体下载（到达序链）、分段发送、出站媒体上传、固定回执、停止。连接由注入的 openSession 建立，
// 这里不接触 Baileys。运行时不写磁盘：入站文件经注入的 stage 由核心落盘，出站只用 createReadStream / stat 读。

import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { Readable } from 'node:stream'
import type { Bubble, BubblePart, StageFn } from '../../../src/backends.js'
import { mediaPlaceholder } from '../../shared/src/bubble.js'
import { segmentText } from '../../shared/src/segment.js'
import type { AuthenticationState } from '@whiskeysockets/baileys'
import type { BackendConfig } from './config.js'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from './config.js'
import { buildAccount, isWindowCommand, normalizeInbound, normalizeJid } from './inbound.js'
import type { Account, InboundResult, MediaRef, Quote } from './inbound.js'
import { log } from './log.js'
import type { RuntimeLogger } from './log.js'
import type { OpenSessionDeps, SendContent, Session } from './session.js'
import { defaultSleep, isRecord, reasonOf } from './util.js'

/** 一段最多多少个 UTF-16 code unit（设计 §7.1）。 */
export const TEXT_MAX = 4000
/** 一次纯文字 send 或一条固定回执的总预算；带媒体时按媒体数追加 MEDIA_BUDGET_MS。 */
export const SEND_DEADLINE_MS = 60_000
/** 单个入站媒体「拿到流 + 读完」的总上界（设计 §14.2）。 */
export const DOWNLOAD_TIMEOUT_MS = 60_000
/**
 * 出站图片 / 文件的本地上限：stat 超过即占位，不发请求、不读文件。文件 100 MiB 与文档站的数字一致；
 * 图片 16 MiB 是社区常见值、没有官方证实，取得偏高一些——真超限时由平台拒绝 → 占位（README 注明真机验证）。
 */
export const IMAGE_MAX_BYTES = 16 * 1024 * 1024
export const FILE_MAX_BYTES = 100 * 1024 * 1024
/** 传给协议库的上传空闲超时（多久没有网络活动就换一个上传主机），不是总时长；总时长由 send 的截止时间约束。 */
export const MEDIA_UPLOAD_TIMEOUT_MS = 120_000
/** 每个媒体部件给本次 send 追加的截止时间。 */
export const MEDIA_BUDGET_MS = 120_000
/** 入站图片整读的护栏（= DSH 单图上限，合同 §16）；超过即中止流、留占位。 */
export const INBOUND_IMAGE_MAX_BYTES = 50 * 1024 * 1024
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

/** 出站媒体按扩展名给出的 MIME 类型；不认识的图片按 JPEG、文档按 octet-stream。 */
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

type Outcome =
  | { readonly terminal: true; readonly message: string }
  | { readonly terminal: false; readonly code: number | null; readonly delay: number }

type Accepted = Extract<InboundResult, { action: 'accept' }>

/** 要下载的媒体（notice 不下载）。 */
type Downloadable = Extract<MediaRef, { kind: 'image' | 'file' }>

/** 出站的 image / file 部件只有 path 变体（合同 §16）。 */
type MediaPart = Extract<BubblePart, { path: string }>

/** 一个物理消息的结局：sent = 已发出；placeholder = 平台拒绝媒体，改发占位；gave-up = stop 或截止，整体放弃。 */
type SendOutcome = 'sent' | 'placeholder' | 'gave-up'

export interface Runtime {
  start(): Promise<void>
  stop(): Promise<void>
  /** 一条逻辑气泡按部件顺序发出；只有文字（含占位）最终失败、stop 或截止时返回 false。 */
  send(bubble: Bubble): Promise<boolean>
}

export interface RuntimeDeps {
  config: BackendConfig
  /** 登录状态（登录凭据和密钥存储）：每次连接都交给 openSession，运行期间只保存在内存里。 */
  auth: AuthenticationState
  logger: RuntimeLogger
  /** 核心入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡（不加 `> `）。 */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** 核心注入的入站媒体暂存（合同 §16）：文件以流交进来，拿到临时路径放进气泡；本 backend 不写磁盘。 */
  stage: StageFn
  /** 建立一次连接；测试注入替身。 */
  openSession: (deps: OpenSessionDeps) => Promise<Session>
  /** 测试注入点，默认真实时钟。 */
  now?: () => number
  /** 测试注入点，默认真实计时；可被 signal 中止。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 测试注入点，默认 SEND_DEADLINE_MS。 */
  sendDeadlineMs?: number
  /** 测试注入点，默认 DOWNLOAD_TIMEOUT_MS / MEDIA_BUDGET_MS / MEDIA_UPLOAD_TIMEOUT_MS。 */
  downloadTimeoutMs?: number
  mediaBudgetMs?: number
  mediaUploadTimeoutMs?: number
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

/** 文字（非空时）在前、媒体按序在后；占位文字与前面的文字合并（合同 §16：不出现连续 text 部件）。 */
function toBubble(text: string, media: readonly BubblePart[]): Bubble {
  const parts: BubblePart[] = text === '' ? [] : [{ type: 'text', text }]
  for (const part of media) {
    const last = parts.at(-1)
    if (part.type === 'text' && last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${part.text}` }
    else parts.push(part)
  }
  return parts
}

export function createRuntime({
  config,
  auth,
  logger,
  input,
  stage,
  openSession,
  now = Date.now,
  sleep = defaultSleep,
  sendDeadlineMs = SEND_DEADLINE_MS,
  downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS,
  mediaBudgetMs = MEDIA_BUDGET_MS,
  mediaUploadTimeoutMs = MEDIA_UPLOAD_TIMEOUT_MS,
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
  /** stop() 时中止在途的入站下载。 */
  const inboundAbort = new AbortController()
  /** 已接受的消息在这条链上一个处理完（下载、stage、input）再处理下一个，所以异步下载不会打乱到达序；它永不 reject。 */
  let inboundTail: Promise<void> = Promise.resolve()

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
      // 到这里全部过滤（名单、自聊 / 群 @、命令、窗口）都已同步完成，被忽略的消息不会留下下载或暂存文件。
      // 下载绑定到接受时的连接，在链上按到达序进行（合同 §2）。
      const sock = session
      inboundTail = inboundTail
        .then(() => processInput(sock, raw, result))
        .catch((error: unknown) => warn(`处理入站消息失败（${reasonOf(error)}）`))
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

  /** 链上的一步：正文的媒体、引用的媒体各自下载，然后一次 input（合同 §2：一条气泡一次调用）。 */
  async function processInput(sock: Session | null, raw: unknown, result: Accepted): Promise<void> {
    if (sock === null) return
    const media = await materialize(sock, raw, result.chat, result.media)
    const quoteMedia = result.quote === null ? [] : await materialize(sock, raw, result.chat, result.quote.media, result.quote)
    if (stopped) return // stop 之后不再 input
    callInput(toBubble(result.body, media), result.quote === null ? undefined : toBubble(result.quote.text, quoteMedia))
  }

  /** 每个媒体逐个变成部件：notice 直接是文字；image / file 下载，任一失败只让该部件变成一行占位。 */
  async function materialize(sock: Session, raw: unknown, chat: string, refs: readonly MediaRef[], quoted?: Quote): Promise<BubblePart[]> {
    const parts: BubblePart[] = []
    for (const ref of refs) {
      if (stopped || inboundAbort.signal.aborted) break
      if (ref.kind === 'notice') {
        parts.push({ type: 'text', text: ref.text })
        continue
      }
      const label = ref.kind === 'image' ? '图片' : `文件 ${ref.name}`
      const placeholder = ref.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${ref.name}: 平台不支持下载]`
      try {
        parts.push(await load(sock, raw, chat, ref, quoted))
      } catch (error) {
        if (stopped || inboundAbort.signal.aborted) break // stop 打断的下载不算失败，不再取后面的
        warn(`入站${label}下载失败（${reasonOf(error)}）`) // 原因只进日志
        parts.push({ type: 'text', text: placeholder })
      }
    }
    return parts
  }

  /**
   * 下载目标：正文媒体就是整条原始消息（key 来自平台）；引用媒体拼一个 key，让协议库在媒体过期时能请求
   * 发送方重传（设计 §14.5）。没有 stanzaId 时无法拼 key，按下载失败处理。
   */
  function downloadable(raw: unknown, chat: string, quoted: Quote | undefined): unknown {
    if (quoted === undefined) return raw
    if (quoted.stanzaId === undefined) throw new Error('quoted message has no stanzaId')
    const participant = quoted.participant
    // Private / self chats usually omit `participant`; a self-chat reply always quotes our own message.
    const fromMe = account !== null && account.jids.has(normalizeJid(participant ?? chat) ?? '')
    return { key: { remoteJid: chat, id: quoted.stanzaId, participant, fromMe }, message: quoted.content }
  }

  /**
   * 下载一个媒体：signal 每个媒体各自计时，覆盖拿流和读流；协议库的 MAC 校验在流末尾，所以读流报错就是失败。
   * 图片整读成字节（有本地护栏）；文件的原样把流交给核心的 stage，不聚合。
   */
  async function load(sock: Session, raw: unknown, chat: string, ref: Downloadable, quoted?: Quote): Promise<BubblePart> {
    const signal = AbortSignal.any([inboundAbort.signal, AbortSignal.timeout(downloadTimeoutMs)])
    const body = await sock.downloadMedia(downloadable(raw, chat, quoted), { signal })
    signal.addEventListener('abort', () => body.destroy(new Error('download aborted')), { once: true })
    if (ref.kind === 'image') {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of body) {
        const data = chunk as Buffer
        size += data.length
        if (size > INBOUND_IMAGE_MAX_BYTES) {
          body.destroy()
          return { type: 'text', text: '[图片: 超过 50 MB]' }
        }
        chunks.push(data)
      }
      return { type: 'image', data: new Uint8Array(Buffer.concat(chunks)), mediaType: ref.mediaType, ...(ref.name === undefined ? {} : { name: ref.name }) }
    }
    const path = await stage(ref.name, body)
    return { type: 'file', path, name: ref.name }
  }

  function callInput(bubble: Bubble, quote?: Bubble): void {
    try {
      const result = input(bubble, quote)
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

  /** 一个物理消息：先登记消息 id（抑制回声），再发送，最后把平台返回的 id 也登记上。失败时抛出，由调用方记日志。 */
  async function deliverContent(sock: Session, target: string, content: SendContent, signal: AbortSignal, uploadTimeoutMs?: number): Promise<void> {
    const messageId = randomBytes(10).toString('hex').toUpperCase()
    remember(recentIds, messageId, RECENT_IDS_MAX)
    const result = await sock.send(target, content, { messageId, signal, ...(uploadTimeoutMs === undefined ? {} : { mediaUploadTimeoutMs: uploadTimeoutMs }) })
    const returned = result?.key?.id
    if (typeof returned === 'string' && returned !== '') remember(recentIds, returned, RECENT_IDS_MAX)
  }

  /** 一段文字（或一行占位）：失败返回 false，不抛出。 */
  async function sendChunk(sock: Session, target: string, text: string, signal: AbortSignal): Promise<boolean> {
    try {
      await deliverContent(sock, target, { text }, signal)
      return true
    } catch (error) {
      if (!stopped) warn(`发送失败（${reasonOf(error)}）`)
      return false
    }
  }

  /** §4.2 的分段循环：segmentText + 逐段 sendChunk。 */
  async function deliverText(sock: Session, target: string, text: string, signal: AbortSignal): Promise<boolean> {
    for (const chunk of segmentText(text, TEXT_MAX)) {
      if (signal.aborted) return false
      if (!(await sendChunk(sock, target, chunk, signal))) return false
    }
    return true
  }

  /**
   * 出站媒体（设计 §14.6）：stat 预检，再以流上传。读不到、空文件、超限时直接占位，不发请求也不读文件；
   * 平台拒绝同样占位；只有 stop / 截止才放弃整体。stream 在 finally 里关闭，成功失败都不留 fd。
   */
  async function sendMedia(sock: Session, target: string, part: MediaPart, signal: AbortSignal): Promise<SendOutcome> {
    let stream: Readable | undefined
    try {
      const { size } = await stat(part.path)
      const max = part.type === 'image' ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
      if (size === 0 || size > max) throw new Error(size === 0 ? '文件是空的' : `文件 ${size} 字节，超过${part.type === 'image' ? '图片' : '文件'}上限 ${max} 字节`)
      const name = part.name ?? basename(part.path)
      const declared = MIME_TYPES[extname(name).toLowerCase()]
      // An image part must carry an image/* type (a `![](/x.pdf)` would otherwise be sent as a pdf "image").
      const mimetype = part.type === 'image'
        ? (declared?.startsWith('image/') ? declared : 'image/jpeg')
        : (declared ?? 'application/octet-stream')
      stream = createReadStream(part.path) // 首个 pull 才打开；协议库逐 chunk 读取，不把文件读入内存
      const content: SendContent =
        part.type === 'image' ? { image: { stream }, mimetype } : { document: { stream }, mimetype, fileName: name }
      await deliverContent(sock, target, content, signal, mediaUploadTimeoutMs)
      return 'sent'
    } catch (error) {
      if (stopped || signal.aborted) return 'gave-up'
      warn(`发送${part.type === 'image' ? '图片' : `文件 ${part.name ?? part.path}`}失败（${reasonOf(error)}）；改为发送占位`)
      return 'placeholder'
    } finally {
      stream?.destroy()
    }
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
    void deliverContent(sock, chat, { text: WINDOW_RECEIPT }, controller.signal)
      .catch((error: unknown) => {
        if (!stopped) warn(`固定回执发送失败（${reasonOf(error)}）`)
      })
      .finally(() => {
        clearTimeout(timer)
        active.delete(controller)
      })
  }

  async function send(bubble: Bubble): Promise<boolean> {
    if (!started || stopped || !connected || pin === null || !Array.isArray(bubble)) return false
    if (bubble.length === 0) return true
    // 输出点和连接都在开始执行时读取：之后窗口被重新固定或连接断开，本次发送都不改目标。
    const target = pin
    const sock = session
    if (sock === null) return false
    const mediaCount = bubble.filter((part) => part.type !== 'text').length
    const controller = new AbortController()
    active.add(controller)
    const timer = setTimeout(() => controller.abort(), sendDeadlineMs + mediaBudgetMs * mediaCount)
    timer.unref?.()
    try {
      for (const part of bubble) {
        if (controller.signal.aborted) return false
        if (part.type === 'text') {
          if (!(await deliverText(sock, target, part.text, controller.signal))) return false
          continue
        }
        const outcome = await sendMedia(sock, target, part as MediaPart, controller.signal)
        if (outcome === 'gave-up') return false
        // 媒体失败 ≠ 逻辑消息失败（合同 §1）：原位换成占位文字继续；占位自身发不出去才算失败。
        if (outcome === 'placeholder' && !(await sendChunk(sock, target, mediaPlaceholder(part as MediaPart), controller.signal))) return false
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
    inboundAbort.abort() // 在途的入站下载随之中止；链上还没 input 的消息在 processInput 里看到 stopped 后退出
    for (const controller of active) controller.abort()
    active.clear()
    await session?.end()
  }

  return { start, stop, send }
}
