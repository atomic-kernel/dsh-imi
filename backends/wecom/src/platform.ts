// Everything this backend knows about the official WeCom aibot SDK: the lazy
// import, the client construction with corrected defaults, the SDK log adapter
// and the description of a failed send (design §3.1, §4.3).
//
// This is the only file that refers to the SDK, and only inside a function
// body: the compiled module must load without the SDK being installed. The
// SDK's own types are not used; the slice the runtime needs is declared here.

export const TAG = '[dsh-imi:backend:wecom]'

/** The slice of `context.logger` the backend uses. */
export interface WecomLogger {
  info(message: string): void
  warn(message: string): void
}

export type WecomEvent = 'authenticated' | 'reconnecting' | 'error' | 'event.disconnected_event' | 'message'

/**
 * The capabilities the runtime needs from the SDK client. The real `WSClient`
 * satisfies it structurally; tests provide a fake.
 */
export interface WecomClient {
  on(event: WecomEvent, handler: (...args: never[]) => void): unknown
  connect(): void
  disconnect(): void
  sendMessage(chatId: string, body: Record<string, unknown>): Promise<unknown>
  /** The SDK's three-step chunked upload of a whole file; refuses with the ack frame like `sendMessage` does. */
  uploadMedia(bytes: Buffer, options: { type: 'image' | 'file'; filename: string }): Promise<{ media_id?: unknown }>
}

/** A frame the SDK pushes for `aibot_msg_callback`. */
export interface WecomFrame {
  cmd: string
  headers: { req_id: string }
  body: Record<string, unknown>
}

export interface Clock {
  now(): number
  /** Resolves after `ms`; `cancel` withdraws the timer. */
  sleep(ms: number): { promise: Promise<void>; cancel: () => void }
}

interface SdkLogger {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

type SdkModule = { WSClient: new (options: Record<string, unknown>) => WecomClient }
export type LoadSdk = () => Promise<SdkModule>

const loadDefaultSdk: LoadSdk = async () =>
  (await import('@wecom/aibot-node-sdk')) as unknown as SdkModule

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Why a `sendMessage` call failed, for the log. The SDK rejects with the ack
 * frame itself (`{ errcode, errmsg }`) when the platform refuses, and with an
 * `Error` on timeout or disconnect.
 */
export function describeSendFailure(reason: unknown): string {
  if (typeof reason === 'object' && reason !== null && 'errcode' in reason) {
    const { errcode, errmsg } = reason as { errcode?: unknown; errmsg?: unknown }
    const detail = typeof errmsg === 'string' && errmsg !== '' ? `：${errmsg}` : ''
    return `平台拒绝（errcode ${String(errcode)}${detail}）`
  }
  return reasonOf(reason)
}

/** The SDK logs `logger.error('WebSocket error:', error.message)`: keep every argument, not just the first. */
function formatSdkLog(args: unknown[]): string {
  return args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ')
}

/** Forwards the SDK's warnings to the host logger; drops its info/debug stream (one line per inbound body). */
function sdkLogger(log: WecomLogger): SdkLogger {
  const forward = (...args: unknown[]): void => log.warn(`${TAG} sdk: ${formatSdkLog(args)}`)
  return { debug: () => {}, info: () => {}, warn: forward, error: forward }
}

/** Lazily import the official SDK and build a client with its defaults corrected (design §3.1). */
export async function createWecomClient(
  config: { botId: string; secret: string; wsUrl: string | null },
  log: WecomLogger,
  loadSdk: LoadSdk = loadDefaultSdk,
): Promise<WecomClient> {
  let sdk: SdkModule
  try {
    sdk = await loadSdk()
  } catch (cause) {
    throw new Error('dsh-imi wecom: 无法加载 @wecom/aibot-node-sdk，请确认已安装依赖（npm install）', { cause })
  }
  const options: Record<string, unknown> = {
    botId: config.botId,
    secret: config.secret,
    // Network drops: reconnect forever (the SDK backs off from 1 s up to 30 s).
    // Auth failures keep the SDK default of 5 attempts.
    maxReconnectAttempts: -1,
    logger: sdkLogger(log),
  }
  if (config.wsUrl !== null) options.wsUrl = config.wsUrl
  return new sdk.WSClient(options)
}
