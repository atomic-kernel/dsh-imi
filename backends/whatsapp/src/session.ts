// 与 Baileys 的一次连接（设计 §3.1、§14.4、§14.6、whatsapp-env-credentials.md §4、§6）：本 backend 唯一接触 Baileys 的文件。
//
// 模块顶层对 Baileys 只有一处 `import type`，编译后不存在；真正的加载是 loadBaileys 里的
// `await import()`，所以没安装 Baileys 时本模块照样可以被加载。登录脚本也用这里的
// loadBaileys、socketOptions 和 createMemoryKeyStore：它们只负责与协议库对接，不保存任何东西。

import type { Readable } from 'node:stream'
import type {
  AuthenticationState,
  SignalDataTypeMap,
  SignalDataSet,
  SignalKeyStore,
  SocketConfig,
  WASocket,
  WAMessage,
} from '@whiskeysockets/baileys'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from './config.js'
import { log } from './log.js'
import type { RuntimeLogger } from './log.js'
import { isRecord, reasonOf, withTimeout } from './util.js'

export type BaileysModule = typeof import('@whiskeysockets/baileys')
/** 恢复快照只用到协议库的 BufferJSON。 */
export type AuthSdk = Pick<BaileysModule, 'BufferJSON'>

export const SDK_PACKAGE = '@whiskeysockets/baileys'
export const SDK_MISSING_MESSAGE =
  'dsh-imi whatsapp: 未安装 @whiskeysockets/baileys。请在 dsh-imi 的包根目录运行：npm install @whiskeysockets/baileys@7.2.3'
/** 群成员列表缓存的有效期：每条发往群的消息都要用它，不缓存时每条都会请求一次。 */
export const GROUP_METADATA_TTL_MS = 300_000

/** 关闭 socket 时最多等这么久。 */
const CLOSE_TIMEOUT_MS = 2_000

export interface SessionEvents {
  /** 连接建立；`user` 是 socket.user，用来得到登录账号的 JID 别名。 */
  open(user: unknown): void
  /**
   * 这一次连接结束。`qr` 为 true 表示平台要求扫码（此时 session 已经主动结束 socket），
   * 否则 `code` 是断开状态码，取不到时为 null。每次连接只调用一次。
   */
  close(code: number | null, qr: boolean): void
  /**
   * 收到一条消息。`appended` 表示它所在批次的消息是补投的（messages.upsert 的 type 不是 notify）；
   * `undecryptable` 表示协议库无法解密这条消息，它只是一个没有正文的占位消息。
   */
  message(raw: unknown, appended: boolean, undecryptable: boolean): void
}

export interface Session {
  /**
   * 发送一条内容。`messageId` 是调用方生成的消息 id；媒体消息另给 `mediaUploadTimeoutMs`（上传的空闲超时）。
   * 连接已结束或 `signal` 中止时立即 reject，不等待 Baileys 返回。
   */
  send(
    jid: string,
    content: SendContent,
    options: { messageId: string; signal: AbortSignal; mediaUploadTimeoutMs?: number },
  ): Promise<{ key?: { id?: string } } | undefined>
  /**
   * 下载一条媒体消息（`{ key, message }`）的正文：解密后的流边下载边吐出，MAC 校验在流末尾，
   * 所以消费者必须把流错误当作失败。媒体过期时协议库自动请求发送方重传一次。
   * 连接已结束或 `signal` 中止时立即 reject；流拿到之后的中止由消费者 `destroy()`。
   */
  downloadMedia(message: unknown, options: { signal: AbortSignal }): Promise<Readable>
  /** 幂等。调用 socket.end()，不调用 logout()（后者会移除手机上的关联设备）。 */
  end(): Promise<void>
}

/**
 * 发送的内容：一段文字、一张图片或一个文档（设计 §14.6）。图片 / 文件只给流，Baileys 逐 chunk 读取，
 * 本 backend 不把文件读入内存。
 */
export type SendContent =
  | { text: string }
  | { image: { stream: Readable }; mimetype: string }
  | { document: { stream: Readable }; mimetype: string; fileName: string }

export interface OpenSessionDeps {
  /**
   * 登录状态（登录凭据和密钥存储）。同一个进程的每次重连都传入同一个对象：
   * 运行期间协议库写入的密钥只保存在它的内存里，换了对象这些密钥就丢了。
   */
  auth: AuthenticationState
  logger: RuntimeLogger
  events: SessionEvents
  /** 测试注入点；默认是 loadBaileys。 */
  loadSdk?: () => Promise<BaileysModule>
  now?: () => number
}

/** 只在 Baileys 本身没有安装时为 true；它的依赖缺失不算。 */
export function isSdkMissing(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.code === 'ERR_MODULE_NOT_FOUND' &&
    typeof error.message === 'string' &&
    error.message.includes(`Cannot find package '${SDK_PACKAGE}'`)
  )
}

/** 把加载 Baileys 时的错误换成给用户看的错误：没有安装时给出安装命令。 */
export function sdkLoadError(error: unknown): Error {
  if (isSdkMissing(error)) return new Error(SDK_MISSING_MESSAGE, { cause: error })
  return new Error(`dsh-imi whatsapp: Baileys 加载失败（${reasonOf(error)}）`, { cause: error })
}

/** 延迟导入 Baileys。没有安装时抛出带安装命令的错误。重复调用时直接得到已经加载的模块。 */
export async function loadBaileys(): Promise<BaileysModule> {
  try {
    return await import('@whiskeysockets/baileys')
  } catch (error) {
    throw sdkLoadError(error)
  }
}

/** 内存密钥存储，另有一个 `dump()` 供登录脚本生成快照。 */
export interface MemoryKeyStore extends SignalKeyStore {
  /** 全部密钥，形状与快照里的 `keys` 相同：按类型分组，再按 id 分组。 */
  dump(): Record<string, Record<string, unknown>>
}

/**
 * 用 Map 实现的密钥存储：登录脚本和运行时共用。协议库写入什么就保存什么，不复制、不解读，
 * 进程退出即丢失。值为 null 或 undefined 的写入表示删除那一条。
 */
export function createMemoryKeyStore(): MemoryKeyStore {
  const buckets = new Map<string, Map<string, unknown>>()
  return {
    async get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]) {
      const bucket = buckets.get(type)
      const found: { [id: string]: SignalDataTypeMap[T] } = {}
      for (const id of ids) {
        const value = bucket?.get(id)
        if (value !== undefined) found[id] = value as SignalDataTypeMap[T]
      }
      return found
    },
    async set(data: SignalDataSet) {
      for (const type of Object.keys(data) as (keyof SignalDataTypeMap)[]) {
        const entries = data[type]
        if (!entries) continue
        let bucket = buckets.get(type)
        if (bucket === undefined) {
          bucket = new Map()
          buckets.set(type, bucket)
        }
        for (const id of Object.keys(entries)) {
          const value = entries[id]
          if (value === null || value === undefined) bucket.delete(id)
          else bucket.set(id, value)
        }
      }
    },
    async clear() {
      buckets.clear()
    },
    async *listIds<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
      yield* buckets.get(type)?.keys() ?? []
    },
    dump() {
      const all: Record<string, Record<string, unknown>> = {}
      for (const [type, bucket] of buckets) if (bucket.size > 0) all[type] = Object.fromEntries(bucket)
      return all
    },
  }
}

function isSnapshot(value: unknown): value is { creds: AuthenticationState['creds']; keys: SignalDataSet } {
  return (
    isRecord(value) &&
    isRecord(value.creds) &&
    isRecord(value.keys) &&
    Object.values(value.keys).every(isRecord)
  )
}

/**
 * 从登录脚本输出的 JSON 恢复登录状态：解析快照，把密钥装进一个新的内存密钥存储。
 * 内容不是有效的快照时抛错；错误信息里从不含环境变量的内容。
 */
export async function restoreAuth(sdk: AuthSdk, text: string): Promise<AuthenticationState> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text, sdk.BufferJSON.reviver)
  } catch {
    // JSON.parse 的报错会引用一段输入，其中可能有凭据，所以不转发它。
    parsed = undefined
  }
  if (!isSnapshot(parsed)) {
    throw new Error(
      `dsh-imi whatsapp: 环境变量 ${CREDENTIALS_ENV} 不是有效的凭据：它应是 ${LOGIN_COMMAND} 输出的 { creds, keys } JSON。请重新运行登录脚本，再按它输出的 export 命令设置环境变量后启动 dsh`,
    )
  }
  const keys = createMemoryKeyStore()
  await keys.set(parsed.keys)
  return { creds: parsed.creds, keys }
}

type SdkLogger = SocketConfig['logger']

/** 一个全部静默的 logger：Baileys 的日志里有协议细节，本 backend 只记自己整理过的事件。 */
function silentLogger(): SdkLogger {
  const noop = (): void => undefined
  const logger: Record<string, unknown> = { level: 'silent', trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop }
  logger.child = () => logger
  // pino 的 Logger 有很多成员，Baileys 只调用上面这些；真实类型下需要经过一次 unknown。
  return logger as unknown as SdkLogger
}

/** backend 与登录脚本共用的 socket 选项（设计 §3.1 的表）。 */
export function socketOptions(sdk: BaileysModule, state: AuthenticationState): Partial<SocketConfig> {
  return {
    auth: state,
    logger: silentLogger(),
    browser: sdk.Browsers.macOS('dsh-imi'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    emitOwnEvents: false,
    getMessage: async () => undefined,
  }
}

type GroupMetadata = Awaited<ReturnType<WASocket['groupMetadata']>>

function createGroupMetadataCache(fetchMetadata: (jid: string) => Promise<GroupMetadata>, ttlMs: number, now: () => number) {
  const cache = new Map<string, { metadata: GroupMetadata; expiresAt: number }>()
  return async (jid: string): Promise<GroupMetadata> => {
    const hit = cache.get(jid)
    if (hit !== undefined && hit.expiresAt > now()) return hit.metadata
    const metadata = await fetchMetadata(jid)
    cache.set(jid, { metadata, expiresAt: now() + ttlMs })
    return metadata
  }
}

/** 断开状态码：依次看 error.output.statusCode、error.data.statusCode、error.statusCode。 */
export function disconnectCodeOf(lastDisconnect: unknown): number | null {
  if (!isRecord(lastDisconnect)) return null
  const error = isRecord(lastDisconnect.error) ? lastDisconnect.error : lastDisconnect
  for (const candidate of [subRecord(error, 'output')?.statusCode, subRecord(error, 'data')?.statusCode, error.statusCode]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate
    if (typeof candidate === 'string' && candidate.trim() !== '' && Number.isFinite(Number(candidate))) return Number(candidate)
  }
  return null
}

function subRecord(value: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const child = value[key]
  return isRecord(child) ? child : null
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('whatsapp send aborted'))
    const done = (): void => signal.removeEventListener('abort', onAbort)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        done()
        resolve(value)
      },
      (error: unknown) => {
        done()
        reject(error instanceof Error ? error : new Error(reasonOf(error)))
      },
    )
  })
}

/**
 * 建立一次连接：延迟导入 Baileys、用传入的登录状态创建 socket、挂事件监听。
 * 只做本地工作，不等连接建立；之后的状态通过 `events` 报告。任何一步出错都向上抛
 * （没安装 Baileys、无法创建 socket），此时没有留下打开的 socket。
 */
export async function openSession({
  auth,
  logger,
  events,
  loadSdk = loadBaileys,
  now = Date.now,
}: OpenSessionDeps): Promise<Session> {
  const sdk = await loadSdk()
  // 无法解密的消息带这个 stub 类型。数值以协议库的枚举为准，不写死。
  const ciphertextStub = sdk.proto.WebMessageInfo.StubType.CIPHERTEXT

  let sock: WASocket | undefined
  const groupMetadata = createGroupMetadataCache((jid) => sock!.groupMetadata(jid), GROUP_METADATA_TTL_MS, now)
  try {
    sock = sdk.makeWASocket({ ...socketOptions(sdk, auth), cachedGroupMetadata: groupMetadata })
  } catch (error) {
    throw new Error(`dsh-imi whatsapp: 无法创建 WhatsApp 连接（${reasonOf(error)}）`, { cause: error })
  }
  const socket: WASocket = sock

  let ended = false
  let endPromise: Promise<void> | null = null

  const warn = (message: string): void => log(logger, 'warn', message)
  const notify = (call: () => void): void => {
    try {
      call()
    } catch (error) {
      warn(`处理 Baileys 事件时出错（${reasonOf(error)}）`)
    }
  }
  /** 下载上下文里的 logger：协议库在重传时会用它记日志，形状必须是 pino 的，所以不能用核心注入的 logger。 */
  const sdkLogger = silentLogger()

  const end = (): Promise<void> => {
    ended = true
    endPromise ??= (async () => {
      await withTimeout(socket.end(undefined), CLOSE_TIMEOUT_MS).catch((error: unknown) => {
        warn(`关闭连接失败（${reasonOf(error)}）`)
      })
    })()
    return endPromise
  }

  socket.ev.on('connection.update', (payload: unknown) => {
    if (ended) return
    const update = isRecord(payload) ? payload : {}
    if (typeof update.qr === 'string' && update.qr !== '') {
      // 运行中要求扫码说明登录已失效。二维码不记录、不向外交出，直接结束这次连接。
      void end()
      notify(() => events.close(null, true))
      return
    }
    if (update.connection === 'open') {
      notify(() => events.open(socket.user))
      return
    }
    if (update.connection === 'close') {
      notify(() => events.close(disconnectCodeOf(update.lastDisconnect), false))
      void end()
    }
  })

  socket.ev.on('creds.update', (payload: unknown) => {
    // 协议库通过这个事件交付登录凭据的变更：合并进内存里的 creds。不写磁盘。
    if (isRecord(payload)) Object.assign(auth.creds, payload)
  })

  socket.ev.on('messages.upsert', (payload: unknown) => {
    if (ended) return
    const batch = isRecord(payload) ? payload : {}
    const appended = batch.type !== 'notify'
    for (const raw of Array.isArray(batch.messages) ? batch.messages : []) {
      notify(() => events.message(raw, appended, isRecord(raw) && raw.messageStubType === ciphertextStub))
    }
  })

  return {
    async send(jid, content, { messageId, signal, mediaUploadTimeoutMs }) {
      if (ended) throw new Error('whatsapp session closed')
      return raceAbort(
        socket.sendMessage(jid, content, { messageId, ...(mediaUploadTimeoutMs === undefined ? {} : { mediaUploadTimeoutMs }) }),
        signal,
      )
    },
    async downloadMedia(message, { signal }) {
      if (ended) throw new Error('whatsapp session closed')
      const target = message as WAMessage
      return raceAbort(
        socket.downloadMediaMessage(
          target,
          'stream',
          { options: { signal } },
          { reuploadRequest: (stale) => socket.updateMediaMessage(stale), logger: sdkLogger },
        ),
        signal,
      )
    },
    end,
  }
}
