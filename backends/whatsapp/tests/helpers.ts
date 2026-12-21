// 测试辅助：假的连接、虚拟时钟、收集日志的 logger、构造消息的小函数。
// 全部在内存里运行，不访问网络，不加载 Baileys。

import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { TestContext } from 'node:test'
import type { AuthenticationState } from '@whiskeysockets/baileys'
import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import type { BackendConfig } from '../src/config.js'
import type { Account } from '../src/inbound.js'
import { buildAccount } from '../src/inbound.js'
import type { RuntimeLogger } from '../src/log.js'
import { createRuntime } from '../src/runtime.js'
import type { SendContent } from '../src/session.js'
import { createMemoryKeyStore } from '../src/session.js'
import type { OpenSessionDeps, Session, SessionEvents } from '../src/session.js'

/** 登录账号：手机号形态和 lid 形态各一个别名。 */
export const OWNER_USER = { id: '8613800138000:2@s.whatsapp.net', lid: '123456789012@lid', name: 'Owner' }
export const OWNER: Account = buildAccount(OWNER_USER)!
export const OWNER_JID = '8613800138000@s.whatsapp.net'
export const OWNER_LID = '123456789012@lid'
export const CONTACT = '15551234567@s.whatsapp.net'
export const STRANGER = '447700900123@s.whatsapp.net'
export const GROUP = '120363000000000000@g.us'
export const START_MS = 1_700_000_000_000

export interface Sent {
  jid: string
  content: SendContent
  messageId: string
  signal: AbortSignal
  mediaUploadTimeoutMs: number | undefined
  /** 媒体内容：替身从流里读到的字节数与 chunk 数（文字为 0）。 */
  bytes: number
  chunks: number
}

/**
 * 下载脚本：按消息 id（引用媒体是 stanzaId）给出字节、一个错误、'hang'（挂起到 signal 中止），
 * 或一个稍后才 settle 的 promise（推迟下载，用来测到达序）。
 */
export type DownloadScript = Map<string, Uint8Array | Error | 'hang' | Promise<Uint8Array | Error>>

export interface DownloadCall {
  message: { key?: Record<string, unknown>; message?: unknown }
  signal: AbortSignal
}

export interface FakeSession extends Session {
  sent: Sent[]
  /** 每次 send 的行为：ok、hang（挂起到 signal 中止）或一个用来 reject 的错误；用完后一律 ok。 */
  script: Array<'ok' | 'hang' | Error>
  downloads: DownloadScript
  downloadCalls: DownloadCall[]
  endCalls: number
  /** 让挂起的发送全部成功返回（测试用）。 */
  release(): void
  emitOpen(user?: unknown): void
  emitClose(code: number | null, qr: boolean): void
  emitMessage(raw: unknown, appended?: boolean, undecryptable?: boolean): void
}

/** 形如 Session 的替身：测试用 emit* 触发 runtime 通过 events 收到的回调。 */
export function createFakeSession(events: SessionEvents): FakeSession {
  const hanging: Array<() => void> = []
  /** 挂起到 signal 中止；中止时以错误结束（与 session.ts 的 raceAbort 一致）。 */
  const hangUntilAborted = (messageId: string, signal: AbortSignal) =>
    new Promise<{ key: { id: string } }>((_resolve, reject) => {
      hanging.push(() => _resolve({ key: { id: `SERVER-${messageId}` } }))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  const session: FakeSession = {
    sent: [],
    script: [],
    downloads: new Map(),
    downloadCalls: [],
    endCalls: 0,
    release() {
      for (const resolve of hanging.splice(0)) resolve()
    },
    emitOpen(user: unknown = OWNER_USER) {
      events.open(user)
    },
    emitClose(code, qr) {
      events.close(code, qr)
    },
    emitMessage(raw, appended = false, undecryptable = false) {
      events.message(raw, appended, undecryptable)
    },
    async send(jid, content, { messageId, signal, mediaUploadTimeoutMs }) {
      const entry: Sent = { jid, content, messageId, signal, mediaUploadTimeoutMs, bytes: 0, chunks: 0 }
      session.sent.push(entry)
      const behavior = session.script.shift() ?? 'ok'
      if (behavior === 'hang') return hangUntilAborted(messageId, signal)
      // 媒体内容：把流读完，统计字节数与 chunk 数（证明是流式、由消费者拉取）
      const stream = 'text' in content ? undefined : 'image' in content ? content.image.stream : content.document.stream
      if (stream !== undefined) {
        for await (const chunk of stream) {
          entry.bytes += (chunk as Uint8Array).length
          entry.chunks += 1
        }
      }
      if (behavior instanceof Error) throw behavior
      return { key: { id: `SERVER-${messageId}` } }
    },
    async downloadMedia(message, { signal }) {
      session.downloadCalls.push({ message: message as DownloadCall['message'], signal })
      const id = (message as { key?: { id?: string } }).key?.id ?? ''
      let behavior = session.downloads.get(id) ?? new Uint8Array()
      if (behavior instanceof Promise) behavior = await behavior
      if (behavior === 'hang') return hangingStream(signal)
      if (behavior instanceof Error) throw behavior
      // 切成两个 chunk（空内容也切成两个空 chunk），证明 runtime 原样透传、不聚合
      return Readable.from([Buffer.from(behavior.subarray(0, 1)), Buffer.from(behavior.subarray(1))])
    },
    async end() {
      session.endCalls += 1
    },
  }
  return session
}

/** 一个直到 signal 中止才以错误结束的流。 */
function hangingStream(signal: AbortSignal): Readable {
  const stream = new Readable({ read() {} })
  signal.addEventListener('abort', () => stream.destroy(new Error('download aborted')), { once: true })
  return stream
}

/** openSession 的替身：每次调用产生一个新的假会话；`script` 里的错误会让这一次调用失败。 */
export function createFakeSessionFactory(script: Array<Error | undefined> = [], downloads: DownloadScript = new Map()) {
  const sessions: FakeSession[] = []
  const calls: OpenSessionDeps[] = []
  const openSession = async (deps: OpenSessionDeps): Promise<Session> => {
    calls.push(deps)
    const failure = script.shift()
    if (failure instanceof Error) throw failure
    const session = createFakeSession(deps.events)
    session.downloads = downloads // 所有连接共用一份脚本
    sessions.push(session)
    return session
  }
  return { openSession, sessions, calls, downloads }
}

export interface Clock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /** 推进时间：到点的等待结束，随后等微任务跑完。 */
  advance(ms: number): Promise<void>
  /** 还在等待中的 sleep 的个数。 */
  pending(): number
}

export function createClock(start = START_MS): Clock {
  let current = start
  const pending: Array<{ resolve: () => void; remaining: number }> = []
  return {
    now: () => current,
    sleep(ms, signal) {
      return new Promise<void>((resolve) => {
        if (signal?.aborted) {
          resolve()
          return
        }
        const entry = { resolve, remaining: ms }
        pending.push(entry)
        signal?.addEventListener(
          'abort',
          () => {
            const index = pending.indexOf(entry)
            if (index >= 0) pending.splice(index, 1)
            resolve()
          },
          { once: true },
        )
      })
    },
    async advance(ms) {
      current += ms
      for (const entry of [...pending]) {
        entry.remaining -= ms
        if (entry.remaining <= 0) {
          pending.splice(pending.indexOf(entry), 1)
          entry.resolve()
        }
      }
      await flush()
    },
    pending: () => pending.length,
  }
}

/** 反复检查直到条件成立（有些后台步骤在真实的计时器上运行）。 */
export async function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor: 条件在限定时间内没有成立')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

/** 等微任务和 setImmediate 跑完，让后台循环走到下一个等待点。 */
export async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve))
}

export interface TestLogger extends RuntimeLogger {
  entries: Array<{ level: 'info' | 'warn'; message: string }>
  messages(level?: 'info' | 'warn'): string[]
}

export function createLogger(): TestLogger {
  const logger: TestLogger = {
    entries: [],
    info(message) {
      logger.entries.push({ level: 'info', message })
    },
    warn(message) {
      logger.entries.push({ level: 'warn', message })
    },
    messages(level) {
      return logger.entries.filter((entry) => level === undefined || entry.level === level).map((entry) => entry.message)
    },
  }
  return logger
}

let sequence = 0

export function nextId(prefix: string): string {
  sequence += 1
  return `${prefix}${sequence}`
}

/** 一条带默认字段的消息。 */
export function message(key: Record<string, unknown>, content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { key: { id: nextId('MSG'), ...key }, message: content, messageTimestamp: START_MS / 1000, ...extra }
}

/** 自聊：所有者在手机上发给自己账号的消息。 */
export function selfMessage(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return message({ remoteJid: OWNER_JID, fromMe: true }, { conversation: text }, extra)
}

/** 联系人发来的私聊。 */
export function directMessage(from: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return message({ remoteJid: from, fromMe: false }, { conversation: text }, extra)
}

export interface GroupMessageOptions {
  /** 平台 @ 名单里是否有登录账号；默认有。 */
  mention?: boolean
  /** 被引用消息的文字。 */
  quoted?: string
  /** 发送者的备用 JID。 */
  participantAlt?: string
  /** 是不是所有者本人从手机上发的。 */
  fromMe?: boolean
  /** 群 JID；默认 GROUP。 */
  group?: string
}

/** 群消息。正文里的 `@8613800138000` 是客户端表示 @ 登录账号的写法。 */
export function groupMessage(participant: string, text: string, options: GroupMessageOptions = {}): Record<string, unknown> {
  const { mention = true, quoted, participantAlt, fromMe = false, group = GROUP } = options
  const contextInfo: Record<string, unknown> = { mentionedJid: mention ? [OWNER_JID] : [] }
  if (quoted !== undefined) contextInfo.quotedMessage = { conversation: quoted }
  return message({ remoteJid: group, fromMe, participant, participantAlt }, { extendedTextMessage: { text, contextInfo } })
}

// 媒体消息的内容部分：与 message() 组合成一条消息。字段按 WAProto（研究 §9.2）。

/** 图片消息；`contextInfo` 带 @ 名单或引用。 */
export function imageMessage(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { imageMessage: fields }
}

/** 文档消息（文件，或「以文档形式发送」的图片）。 */
export function documentMessage(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { documentMessage: fields }
}

export function videoMessage(caption?: string): Record<string, unknown> {
  return { videoMessage: caption === undefined ? {} : { caption } }
}

export function audioMessage(): Record<string, unknown> {
  return { audioMessage: {} }
}

export function stickerMessage(): Record<string, unknown> {
  return { stickerMessage: {} }
}

/** 自聊里的一条媒体消息；`id` 用来在下载脚本里找到它。 */
export function selfMedia(id: string, content: Record<string, unknown>): Record<string, unknown> {
  return message({ remoteJid: OWNER_JID, fromMe: true, id }, content)
}

export interface StageCall {
  name: string
  chunks: Uint8Array[]
}

/** 核心的 stage 的替身：收集流里的 chunk，返回一个假的暂存路径。 */
export function fakeStage() {
  const stageCalls: StageCall[] = []
  const stage: StageFn = async (name, data) => {
    const chunks: Uint8Array[] = []
    for await (const chunk of data) chunks.push(chunk)
    stageCalls.push({ name, chunks })
    return `/fake/inbound/${stageCalls.length}-${name}`
  }
  return { stage, stageCalls }
}

/** 把假 stage 收到的字节拼起来。 */
export function stagedBytes(call: StageCall): Buffer {
  return Buffer.concat(call.chunks.map((chunk) => Buffer.from(chunk)))
}

/** 把气泡里的图片字节拼成 Buffer（data 是 Uint8Array）。 */
export function imageBytes(part: { type: 'image'; data: Uint8Array }): Buffer {
  return Buffer.from(part.data)
}

/** 一条已发送内容的文字形态：文字原样；媒体写成 `<image>` / `<document>`。 */
export function textOf(sent: Sent): string {
  if ('text' in sent.content) return sent.content.text
  return 'image' in sent.content ? '<image>' : '<document>'
}

/** 一个新的临时目录；测试结束时（包括失败或超时）连同里面的内容一起删除。 */
export async function tempDirFor(t: Pick<TestContext, 'after'>, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** 一个临时目录里的文件：给数字时是那么多字节的稀疏文件（不写内容），否则写入给定的字节。 */
export async function tempFile(t: Pick<TestContext, 'after'>, name: string, sizeOrContent: number | Uint8Array): Promise<string> {
  const path = join(await tempDirFor(t, 'dsh-imi-wa-test-'), name)
  if (typeof sizeOrContent === 'number') {
    const handle = await open(path, 'w')
    await handle.truncate(sizeOrContent)
    await handle.close()
  } else {
    await writeFile(path, sizeOrContent)
  }
  return path
}

export function testConfig(allowedUsers: string[] = []): BackendConfig {
  return Object.freeze({ allowedUsers: Object.freeze([...allowedUsers]) })
}

/**
 * 协议库 BufferJSON 的同一套规则（Utils/generics.ts）：测试替身用它检验快照的往返。
 * 序列化时 Buffer 和 Uint8Array 写成 { type: 'Buffer', data: base64 }；解析时还原成 Buffer，
 * 键全是数字、值全是数字的对象也还原成 Buffer。
 */
export const fakeBufferJSON = {
  replacer(_key: string, value: unknown): unknown {
    const candidate = value as { type?: unknown; data?: Uint8Array } | Uint8Array | undefined
    if (Buffer.isBuffer(candidate) || candidate instanceof Uint8Array || candidate?.type === 'Buffer') {
      const bytes = candidate as unknown as { data?: Uint8Array } | Uint8Array
      return { type: 'Buffer', data: Buffer.from(bytes instanceof Uint8Array ? bytes : (bytes.data ?? new Uint8Array())).toString('base64') }
    }
    return value
  },
  reviver(_key: string, value: unknown): unknown {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      if (record.type === 'Buffer' && typeof record.data === 'string') return Buffer.from(record.data, 'base64')
      const keys = Object.keys(record)
      if (keys.length > 0 && keys.every((key) => !Number.isNaN(parseInt(key, 10))) && Object.values(record).every((item) => typeof item === 'number')) {
        return Buffer.from(Object.values(record) as number[])
      }
    }
    return value
  },
}

/** 一份内存里的登录状态，供 runtime 的测试使用；每次调用得到一个新的对象。 */
export function testAuth(): AuthenticationState {
  return { creds: { me: { id: '8613800138000:2@s.whatsapp.net' } }, keys: createMemoryKeyStore() }
}

/** 启动一个使用假连接和虚拟时钟的 runtime，并等它连上。 */
export async function connectedRuntime(
  options: {
    allowedUsers?: string[]
    sendDeadlineMs?: number
    downloadTimeoutMs?: number
    mediaBudgetMs?: number
    mediaUploadTimeoutMs?: number
    script?: Array<Error | undefined>
    auth?: AuthenticationState
    /** stage 的替身；默认收集 chunk 并返回假路径。 */
    stage?: StageFn
  } = {},
) {
  const staging = fakeStage()
  const factory = createFakeSessionFactory(options.script)
  const auth = options.auth ?? testAuth()
  const clock = createClock()
  const logger = createLogger()
  const inputs: string[] = []
  const quotes: Array<string | undefined> = []
  /** input 收到的原始气泡与引用气泡（文本形式由 inputs / quotes 派生；媒体用例断言这两个）。 */
  const bubbles: Bubble[] = []
  const quoteBubbles: Bubble[] = []
  const stage = options.stage ?? staging.stage
  const runtime = createRuntime({
    config: testConfig(options.allowedUsers),
    auth,
    logger,
    stage,
    input: (bubble, quote) => {
      bubbles.push(bubble)
      inputs.push(bubbleToText(bubble))
      if (quote === undefined) quotes.push(undefined)
      else {
        quoteBubbles.push(quote)
        quotes.push(bubbleToText(quote))
      }
    },
    openSession: factory.openSession,
    now: clock.now,
    sleep: clock.sleep,
    sendDeadlineMs: options.sendDeadlineMs,
    downloadTimeoutMs: options.downloadTimeoutMs,
    mediaBudgetMs: options.mediaBudgetMs,
    mediaUploadTimeoutMs: options.mediaUploadTimeoutMs,
  })
  await runtime.start()
  await flush()
  factory.sessions[0]?.emitOpen()
  return {
    runtime,
    factory,
    clock,
    logger,
    inputs,
    quotes,
    bubbles,
    quoteBubbles,
    auth,
    downloads: factory.downloads,
    downloadCalls: factory.sessions[0]!.downloadCalls,
    stageCalls: staging.stageCalls,
  }
}
