// 本 backend 用到的 Baileys 接口的最小声明（设计 whatsapp.md §2.1、whatsapp-env-credentials.md §8.4）。
//
// Baileys 不随仓库安装，`tsc -p tsconfig.json` 靠这份声明通过。真实类型以安装的包为准：
// 发布前用 `src/tsconfig.verify.json`（它排除了本文件）对着真实类型再编译一遍。

declare module '@whiskeysockets/baileys' {
  /** pino 风格的 logger。本 backend 只传一个全部静默的对象，所以只声明 Baileys 会调用的成员。 */
  export interface BaileysLogger {
    level: string
    child(): BaileysLogger
    trace(...args: unknown[]): void
    debug(...args: unknown[]): void
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
    fatal(...args: unknown[]): void
  }

  /**
   * 密钥的类型。本 backend 不解读密钥的值，原样保存，所以值一律声明为 unknown；
   * 协议库增加新的类型时这里不需要改。
   */
  export interface SignalDataTypeMap {
    'pre-key': unknown
    session: unknown
    'sender-key': unknown
    'sender-key-memory': unknown
    'app-state-sync-key': unknown
    'app-state-sync-version': unknown
    'lid-mapping': unknown
    'device-list': unknown
    tctoken: unknown
    'identity-key': unknown
    'message-secret': unknown
  }

  /** 写入一批密钥：按类型分组；值为 null 表示删除这一条。 */
  export type SignalDataSet = { [T in keyof SignalDataTypeMap]?: { [id: string]: SignalDataTypeMap[T] | null } }

  /** 协议库要求的密钥存储接口。本 backend 用内存实现 get、set、clear 和 listIds。 */
  export interface SignalKeyStore {
    get<T extends keyof SignalDataTypeMap>(type: T, ids: string[]): Promise<{ [id: string]: SignalDataTypeMap[T] }>
    set(data: SignalDataSet): Promise<void>
    clear?(): Promise<void>
    listIds?<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string>
  }

  /** 登录凭据。本 backend 只读 me，其余字段原样保存；协议库通过 creds.update 事件交付变更。 */
  export interface AuthenticationCreds {
    me?: { id?: string; lid?: string; phoneNumber?: string }
    [key: string]: unknown
  }

  export interface AuthenticationState {
    creds: AuthenticationCreds
    keys: SignalKeyStore
  }

  /** 一条消息 `{ key, message }`（设计 §14.4）。本 backend 不解读它的结构：正文媒体原样传入，引用媒体由 runtime 拼出 key。 */
  export type WAMessage = { key?: Record<string, unknown>; message?: unknown }
  /** 媒体上传的三种形态（Buffer / stream / url）里本 backend 只用流：不把文件读入内存。 */
  export type WAMediaUpload = { stream: import('node:stream').Readable }
  /** 本 backend 发送的三种内容（设计 §14.6）。 */
  export type AnyMessageContent =
    | { text: string }
    | { image: WAMediaUpload; mimetype?: string }
    | { document: WAMediaUpload; mimetype: string; fileName?: string }
  /** 媒体下载的选项里本 backend 只用中止信号。 */
  export type MediaDownloadOptions = { options?: { signal?: AbortSignal } }
  /** 下载时的上下文：媒体过期（404 / 410）时用 reuploadRequest 请求发送方重传；logger 是 pino 形状。 */
  export type downloadMediaMessageContext = { reuploadRequest: (message: WAMessage) => Promise<WAMessage>; logger: SocketConfig['logger'] }

  export interface SocketConfig {
    auth: AuthenticationState
    logger: BaileysLogger
    browser: [string, string, string]
    markOnlineOnConnect: boolean
    syncFullHistory: boolean
    shouldSyncHistoryMessage(): boolean
    generateHighQualityLinkPreview: boolean
    emitOwnEvents: boolean
    getMessage(key: unknown): Promise<undefined>
    cachedGroupMetadata?(jid: string): Promise<unknown>
  }

  export interface WASocket {
    user: { id: string; lid?: string; phoneNumber?: string } | undefined
    ev: { on(event: string, handler: (payload: unknown) => void): void }
    sendMessage(
      jid: string,
      content: AnyMessageContent,
      options?: { messageId?: string; mediaUploadTimeoutMs?: number },
    ): Promise<{ key?: { id?: string } } | undefined>
    /**
     * 下载一条媒体消息的正文，`'stream'` 返回解密后的流（MAC 校验在流末尾：读到结束没有错误才算成功）。
     * socket 绑定的版本自动带上本连接的媒体主机。
     */
    downloadMediaMessage(
      message: WAMessage,
      type: 'stream',
      options: MediaDownloadOptions,
      ctx?: downloadMediaMessageContext,
    ): Promise<import('node:stream').Readable>
    /** 请求发送方重新上传一条媒体消息（媒体过期时用）。 */
    updateMediaMessage(message: WAMessage): Promise<WAMessage>
    groupMetadata(jid: string): Promise<unknown>
    end(error?: Error): Promise<void>
  }

  /** 新建一份未登录的凭据：登录脚本用它开始扫码。 */
  export function initAuthCreds(): AuthenticationCreds
  /** 凭据和密钥里的二进制数据在 JSON 里的表示方式：序列化用 replacer，解析用 reviver。 */
  export const BufferJSON: {
    replacer(key: string, value: unknown): unknown
    reviver(key: string, value: unknown): unknown
  }
  /** 只声明用到的成员：无法解密的消息带这个 stub 类型。数值以协议库的枚举为准。 */
  export const proto: { WebMessageInfo: { StubType: { CIPHERTEXT: number } } }

  export function makeWASocket(config?: Partial<SocketConfig>): WASocket
  export const Browsers: { macOS(name: string): [string, string, string] }
}
