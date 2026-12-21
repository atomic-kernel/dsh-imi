// Test doubles for the WeChat backend: a scripted fake iLink API, a fake CDN
// download `fetch`, a fake `stage`, a virtual clock, a collecting logger and
// message builders. Nothing here touches the network or a real WeChat account.

import type { Bubble } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import { mkdtemp, rm } from 'node:fs/promises'
import type { TestContext } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aesEcbEncrypt } from '../src/crypto.js'
import { IlinkError } from '../src/api.js'
import type { IlinkApi, MediaItem } from '../src/api.js'
import { parseCredentials } from '../src/config.js'
import type { Credentials } from '../src/config.js'
import { createRuntime } from '../src/runtime.js'
import type { Clock, FetchLike, Runtime } from '../src/runtime.js'
import { CDN_BASE_URL } from '../src/text.js'

export const OWNER = 'owner@im.wechat'
export const BOT_ID = 'bot@im.bot'
export const OTHER = 'other@im.wechat'
export const BASE_URL = 'https://ilinkai.weixin.qq.com/'
/** The virtual clock's first reading: the moment the runtime under test starts. */
export const START_MS = 1_700_000_000_000
/** The AES key every scripted download is encrypted with. */
export const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
export const KEY_B64_RAW = KEY.toString('base64')
export const KEY_B64_HEX = Buffer.from(KEY.toString('hex')).toString('base64')

/** Let queued promise callbacks (and a few macrotask turns) run. */
export async function settle(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** Wait until `check` passes, polling every 10 ms for at most 2 seconds (for conditions settled on the real clock). */
export async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2_000
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('eventually: condition was not met within 2 seconds')
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
}

export interface VirtualClock extends Clock {
  /** Move time forward, firing every sleep that comes due along the way. */
  advance(ms: number): Promise<void>
}

interface Timer {
  due: number
  resolve: () => void
  signal?: AbortSignal
  onAbort?: () => void
}

/** A clock the test controls: `sleep` resolves only when `advance` passes its due time (or its signal aborts). */
export function createClock(): VirtualClock {
  let current = START_MS
  const timers: Timer[] = []

  const fire = async (timer: Timer): Promise<void> => {
    if (timer.signal && timer.onAbort) timer.signal.removeEventListener('abort', timer.onAbort)
    timer.resolve()
    await settle(2)
  }

  return {
    now: () => current,
    sleep(ms, signal) {
      return new Promise<void>((resolveSleep) => {
        if (signal?.aborted) {
          resolveSleep()
          return
        }
        const timer: Timer = { due: current + ms, resolve: resolveSleep, signal }
        timer.onAbort = () => {
          const index = timers.indexOf(timer)
          if (index >= 0) timers.splice(index, 1)
          resolveSleep()
        }
        timers.push(timer)
        signal?.addEventListener('abort', timer.onAbort, { once: true })
      })
    },
    async advance(ms) {
      const target = current + ms
      for (;;) {
        timers.sort((a, b) => a.due - b.due)
        const next = timers[0]
        if (next === undefined || next.due > target) break
        timers.shift()
        current = next.due
        await fire(next)
      }
      current = target
      await settle()
    },
  }
}

export function createLogger(): { logger: { info(message: string): void; warn(message: string): void }; info: string[]; warn: string[] } {
  const info: string[] = []
  const warn: string[] = []
  return {
    logger: {
      info: (message) => {
        info.push(message)
      },
      warn: (message) => {
        warn.push(message)
      },
    },
    info,
    warn,
  }
}

export interface SentCall {
  baseUrl: string
  token: string
  toUserId: string
  text: string
  contextToken?: string
  signal: AbortSignal
  timeoutMs: number
}

export type SendHandler = (call: SentCall) => Promise<{ messageId?: string }>

export interface UploadUrlCall {
  baseUrl: string
  token: string
  toUserId: string
  mediaType: 1 | 3
  rawSize: number
  rawFileMd5: string
  aesKey: Uint8Array
  fileKey: string
  signal: AbortSignal
  timeoutMs: number
}

export interface UploadCdnCall {
  url: URL
  bytes: Uint8Array
  signal: AbortSignal
  timeoutMs: number
}

export interface MediaCall {
  baseUrl: string
  token: string
  toUserId: string
  item: MediaItem
  contextToken?: string
  signal: AbortSignal
  timeoutMs: number
}

export type UploadUrlHandler = (call: UploadUrlCall) => Promise<{ uploadUrl: URL }>
export type UploadCdnHandler = (call: UploadCdnCall) => Promise<{ downloadParam: string }>
export type MediaHandler = (call: MediaCall) => Promise<{ messageId?: string }>

type Api = IlinkApi

type Batch = { msgs: unknown[]; cursor: string }

interface PollWaiter {
  resolve: (batch: Batch) => void
  reject: (error: unknown) => void
  signal: AbortSignal
  onAbort: () => void
}

/** Scripted errors, shaped like the ones the real client throws. */
export const errors = {
  rejected: (providerCode: string): IlinkError => new IlinkError('rejected', `rejected (${providerCode})`, { providerCode }),
  stale: (): IlinkError => new IlinkError('stale', 'rejected (-14)', { providerCode: '-14' }),
  http: (status: number): IlinkError => new IlinkError('http', `HTTP ${status}`, { status }),
  network: (): IlinkError => new IlinkError('network', 'network request failed'),
  timeout: (): IlinkError => new IlinkError('timeout', 'request timed out'),
  aborted: (): IlinkError => new IlinkError('aborted', 'request aborted'),
  invalid: (): IlinkError => new IlinkError('invalid', 'response is not JSON'),
}

/** A `sendText` / `sendMedia` handler that never answers until its signal aborts. */
export const hangs: SendHandler = (call) => new Promise((_, reject) => {
  call.signal.addEventListener('abort', () => reject(errors.aborted()), { once: true })
})

export const hangsUpload: UploadUrlHandler = (call) => new Promise((_, reject) => {
  call.signal.addEventListener('abort', () => reject(errors.aborted()), { once: true })
})

/** A `sendMedia` handler that never answers until its signal aborts. */
export const hangsMedia: MediaHandler = (call) => new Promise((_, reject) => {
  call.signal.addEventListener('abort', () => reject(errors.aborted()), { once: true })
})

/** The default upload address the fake `getuploadurl` hands out. */
export const FAKE_UPLOAD_URL = new URL(`${CDN_BASE_URL}/upload?encrypted_query_param=up_fake&filekey=fk_fake`)
export const FAKE_DOWNLOAD_PARAM = 'dp_fake'

export function createFakeApi(): {
  api: Api
  /** Make the next `getUpdates` return these messages; the cursor advances automatically. */
  push(msgs: unknown[]): void
  /** Make the next `getUpdates` fail with this error. */
  pushError(error: unknown): void
  setSend(handler: SendHandler): void
  setGetUploadUrl(handler: UploadUrlHandler): void
  setUploadCdn(handler: UploadCdnHandler): void
  setSendMedia(handler: MediaHandler): void
  setNotifyStart(handler: () => Promise<void>): void
  setNotifyStop(handler: () => Promise<void>): void
  /** Every `sendText` call, in order. */
  readonly sent: SentCall[]
  /** Every `sendMedia` call, in order. */
  readonly mediaSent: MediaCall[]
  /** Every `sendmessage` (text and media) in dispatch order, as `text <text>` / `media <item type>`. */
  readonly order: string[]
  readonly uploadUrlCalls: UploadUrlCall[]
  readonly uploadCdnCalls: UploadCdnCall[]
  readonly polls: string[]
  /** The `baseUrl` and `token` of every `getUpdates` call, in order. */
  readonly pollAuth: Array<{ baseUrl: string; token: string }>
  notifyStartCalls: number
  notifyStopCalls: number
} {
  const sent: SentCall[] = []
  const mediaSent: MediaCall[] = []
  const order: string[] = []
  const uploadUrlCalls: UploadUrlCall[] = []
  const uploadCdnCalls: UploadCdnCall[] = []
  const polls: string[] = []
  const pollAuth: Array<{ baseUrl: string; token: string }> = []
  const queue: Array<Batch | { error: unknown }> = []
  const waiters: PollWaiter[] = []
  let counter = 0
  let notifyStartCalls = 0
  let notifyStopCalls = 0
  let sendHandler: SendHandler = async () => ({})
  let uploadUrlHandler: UploadUrlHandler = async () => ({ uploadUrl: FAKE_UPLOAD_URL })
  let uploadCdnHandler: UploadCdnHandler = async () => ({ downloadParam: FAKE_DOWNLOAD_PARAM })
  let mediaHandler: MediaHandler = async () => ({})
  let notifyStartHandler: () => Promise<void> = async () => {}
  let notifyStopHandler: () => Promise<void> = async () => {}

  const deliver = (item: Batch | { error: unknown }): void => {
    const waiter = waiters.shift()
    if (waiter === undefined) {
      queue.push(item)
      return
    }
    waiter.signal.removeEventListener('abort', waiter.onAbort)
    if ('error' in item) waiter.reject(item.error)
    else waiter.resolve(item)
  }

  const api: Api = {
    getUpdates({ baseUrl, token, cursor, signal }) {
      polls.push(cursor)
      pollAuth.push({ baseUrl, token })
      const next = queue.shift()
      if (next !== undefined) {
        return 'error' in next ? Promise.reject(next.error) : Promise.resolve(next)
      }
      return new Promise<Batch>((resolve, reject) => {
        if (signal.aborted) {
          reject(errors.aborted())
          return
        }
        const waiter: PollWaiter = {
          resolve,
          reject,
          signal,
          onAbort: () => {
            const index = waiters.indexOf(waiter)
            if (index >= 0) waiters.splice(index, 1)
            reject(errors.aborted())
          },
        }
        waiters.push(waiter)
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      })
    },
    sendText(call) {
      sent.push(call)
      order.push(`text ${call.text}`)
      return sendHandler(call)
    },
    getUploadUrl(call) {
      uploadUrlCalls.push(call)
      return uploadUrlHandler(call)
    },
    uploadCdn(call) {
      uploadCdnCalls.push(call)
      return uploadCdnHandler(call)
    },
    sendMedia(call) {
      mediaSent.push(call)
      order.push(`media ${call.item.type}`)
      return mediaHandler(call)
    },
    notifyStart() {
      notifyStartCalls += 1
      return notifyStartHandler()
    },
    notifyStop() {
      notifyStopCalls += 1
      return notifyStopHandler()
    },
    getBotQrcode() {
      throw new Error('not used by the runtime')
    },
    getQrcodeStatus() {
      throw new Error('not used by the runtime')
    },
  }

  return {
    api,
    push(msgs) {
      counter += 1
      deliver({ msgs, cursor: `cursor-${counter}` })
    },
    pushError(error) {
      deliver({ error })
    },
    setSend(handler) {
      sendHandler = handler
    },
    setGetUploadUrl(handler) {
      uploadUrlHandler = handler
    },
    setUploadCdn(handler) {
      uploadCdnHandler = handler
    },
    setSendMedia(handler) {
      mediaHandler = handler
    },
    setNotifyStart(handler) {
      notifyStartHandler = handler
    },
    setNotifyStop(handler) {
      notifyStopHandler = handler
    },
    sent,
    mediaSent,
    order,
    uploadUrlCalls,
    uploadCdnCalls,
    polls,
    pollAuth,
    get notifyStartCalls() {
      return notifyStartCalls
    },
    get notifyStopCalls() {
      return notifyStopCalls
    },
  }
}

// ---- inbound media ----

/** What the fake `fetch` answers for one download URL: ciphertext bytes (split into two chunks), a ready `Response`, an error to throw, or a function of the request. */
export type DownloadScript = Uint8Array | Response | Error | ((init: RequestInit | undefined) => Response | Promise<Response>)

export interface FetchCall {
  url: string
  init?: RequestInit
}

export interface StageCall {
  name: string
  chunks: Uint8Array[]
}

/** A byte stream that yields `bytes` in two chunks: the runtime must pass it through, not buffer it whole. */
function twoChunkBody(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const half = Math.ceil(bytes.byteLength / 2)
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, half))
      controller.enqueue(bytes.slice(half))
      controller.close()
    },
  })
}

/** A fake CDN `fetch` driven by a URL → script table. */
export function createFakeFetch(): {
  fetch: FetchLike
  /** `downloads.set(url, aesEcbEncrypt(plain, KEY))` is the usual way to script a download. */
  downloads: Map<string, DownloadScript>
  /** Every download request, in order. */
  fetchCalls: FetchCall[]
} {
  const downloads = new Map<string, DownloadScript>()
  const fetchCalls: FetchCall[] = []
  const fetch: FetchLike = async (url, init) => {
    fetchCalls.push({ url, init })
    const script = downloads.get(url)
    if (script === undefined) throw new Error(`fake fetch: no download scripted for ${url}`)
    if (script instanceof Error) throw script
    if (script instanceof Response) return script
    if (typeof script === 'function') return script(init)
    return new Response(twoChunkBody(script), { status: 200 })
  }
  return { fetch, downloads, fetchCalls }
}

/** A fake `stage`: consumes the stream as the core does, keeps the chunks, and hands back a fake path. */
export function createFakeStage(): { stage: (name: string, data: AsyncIterable<Uint8Array>) => Promise<string>; stageCalls: StageCall[]; failWith?: Error } {
  const stageCalls: StageCall[] = []
  const fake = {
    stageCalls,
    failWith: undefined as Error | undefined,
    stage: async (name: string, data: AsyncIterable<Uint8Array>): Promise<string> => {
      const chunks: Uint8Array[] = []
      for await (const chunk of data) chunks.push(chunk)
      if (fake.failWith !== undefined) throw fake.failWith
      stageCalls.push({ name, chunks })
      return `/fake/inbound/${stageCalls.length}-${name}`
    },
  }
  return fake
}

export interface MessageOptions {
  from?: string
  text?: string
  /** `null` omits the field. */
  contextToken?: string | null
  messageId?: string | number
  messageType?: number
  groupId?: string
  items?: unknown[]
  /** A `ref_msg` object attached as its own item. */
  refMsg?: unknown
  voiceText?: string
  seq?: number
  /** `create_time_ms`: the runtime's start moment by default; `null` omits the field. */
  createTimeMs?: number | null
}

let messageCounter = 0

/** A private user message as `getupdates` delivers it. */
export function userMessage(options: MessageOptions = {}): Record<string, unknown> {
  messageCounter += 1
  const items: unknown[] = options.items === undefined ? [] : [...options.items]
  if (options.text !== undefined) items.push({ type: 1, text_item: { text: options.text } })
  if (options.voiceText !== undefined) items.push({ type: 3, voice_item: { text: options.voiceText } })
  if (options.refMsg !== undefined) items.push({ type: 1, ref_msg: options.refMsg })
  const message: Record<string, unknown> = {
    message_id: options.messageId ?? `m-${messageCounter}`,
    message_type: options.messageType ?? 1,
    message_state: 2,
    from_user_id: options.from ?? OWNER,
    to_user_id: BOT_ID,
    item_list: items,
  }
  if (options.contextToken !== null) message.context_token = options.contextToken ?? `ctx-${messageCounter}`
  if (options.groupId !== undefined) message.group_id = options.groupId
  if (options.seq !== undefined) message.seq = options.seq
  if (options.createTimeMs !== null) message.create_time_ms = options.createTimeMs ?? START_MS
  return message
}

export interface MediaItemOptions {
  /** `image_item.aeskey` (bare hex) by default; `null` omits it. */
  aeskey?: string | null
  /** `media.aes_key`; by default the base64 of the 16 raw key bytes; `null` omits it. */
  aesKey?: string | null
  encryptQueryParam?: string | null
  fullUrl?: string | null
  /** `file_item.file_name`; `null` omits it. */
  fileName?: string | null
  /** `file_item.len`, the plaintext size; `null` omits it. */
  len?: number | string | null
}

const CDN_DOWNLOAD = `${CDN_BASE_URL}/download?encrypted_query_param=`

/** The CDN download URL the runtime builds for an `encrypt_query_param`. */
export function downloadUrlOf(param: string): string {
  return `${CDN_DOWNLOAD}${encodeURIComponent(param)}`
}

/** An `image_item` whose media is downloadable with the test key. */
export function imageItem(options: MediaItemOptions = {}): Record<string, unknown> {
  return { type: 2, image_item: { ...(options.aeskey === null ? {} : { aeskey: options.aeskey ?? KEY.toString('hex') }), media: mediaOf(options) } }
}

/** A `file_item` whose media is downloadable with the test key. */
export function fileItem(options: MediaItemOptions = {}): Record<string, unknown> {
  const item: Record<string, unknown> = { media: mediaOf(options) }
  if (options.fileName !== null && options.fileName !== undefined) item.file_name = options.fileName
  if (options.len !== null && options.len !== undefined) item.len = String(options.len)
  return { type: 4, file_item: item }
}

/** A `video_item`: announced in the bubble, never downloaded. */
export function videoItem(): Record<string, unknown> {
  return { type: 5, video_item: { media: { encrypt_query_param: 'v', aes_key: KEY_B64_HEX } } }
}

function mediaOf(options: MediaItemOptions): Record<string, unknown> {
  const media: Record<string, unknown> = {}
  if (options.encryptQueryParam !== null && (options.encryptQueryParam !== undefined || options.fullUrl === undefined)) {
    media.encrypt_query_param = options.encryptQueryParam ?? `p-${++messageCounter}`
  }
  if (options.aesKey === undefined && options.aeskey === undefined) media.aes_key = KEY_B64_RAW
  else if (options.aesKey !== null && options.aesKey !== undefined) media.aes_key = options.aesKey
  if (options.fullUrl !== null && options.fullUrl !== undefined) media.full_url = options.fullUrl
  return media
}

export interface TestRuntime {
  runtime: Runtime
  fake: ReturnType<typeof createFakeApi>
  clock: VirtualClock
  /** Every bubble handed to `input`, as text (media as placeholders), in order. */
  inputs: string[]
  /** Every bubble handed to `input`, verbatim. */
  bubbles: Bubble[]
  /** The quote bubble of each input, verbatim; `undefined` when there was none. */
  quoteBubbles: Array<Bubble | undefined>
  /** 每条气泡的引用文本；没有引用时 undefined。 */
  quotes: Array<string | undefined>
  stageCalls: StageCall[]
  fetchCalls: FetchCall[]
  /** The fake CDN's URL → response table. */
  downloads: Map<string, DownloadScript>
  /** Make the fake `stage` reject with this error. */
  stageFailure?: Error
  /** Resolves once `input` has been called one more time. */
  nextInput(): Promise<void>
  info: string[]
  warn: string[]
  credentials: Credentials
}

export interface TestRuntimeOptions {
  allowedUsers?: string[]
  ownerUserId?: string
  /** Wraps the collecting input: its return value is what the runtime sees. */
  input?: (bubble: Bubble, quote?: Bubble) => void | Promise<void>
  downloadTimeoutMs?: number
  uploadTimeoutMs?: number
  mediaBudgetMs?: number
}

/** A fresh temp directory, removed with everything inside it when the test ends. */
export async function tempDirFor(t: Pick<TestContext, 'after'>, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** The credentials of the test account, as the login script prints them. */
export function credentialsJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    bot_token: 'test-bot-token',
    ilink_bot_id: BOT_ID,
    ilink_user_id: OWNER,
    baseurl: BASE_URL,
    ...overrides,
  })
}

/** Deliver messages to the pending poll and let the loop and the arrival-order chain process them. */
export async function deliver(h: TestRuntime, ...messages: unknown[]): Promise<void> {
  h.fake.push(messages)
  await settle()
}

/** A runtime wired to the fake API, the fake CDN and stage, and the virtual clock. */
export async function createTestRuntime(t: Pick<TestContext, 'after'>, options: TestRuntimeOptions = {}): Promise<TestRuntime> {
  t.after(() => runtime.stop().catch(() => {}))
  const credentials = parseCredentials(credentialsJson({ ilink_user_id: options.ownerUserId ?? OWNER }))
  const fake = createFakeApi()
  const clock = createClock()
  const { logger, info, warn } = createLogger()
  const cdn = createFakeFetch()
  const staging = createFakeStage()
  const inputs: string[] = []
  const quotes: Array<string | undefined> = []
  const bubbles: Bubble[] = []
  const quoteBubbles: Array<Bubble | undefined> = []
  const inputWaiters: Array<() => void> = []
  const runtime = createRuntime({
    config: { allowedUsers: options.allowedUsers ?? [] },
    credentials,
    logger,
    input: (bubble, quote) => {
      inputs.push(bubbleToText(bubble))
      quotes.push(quote === undefined ? undefined : bubbleToText(quote))
      bubbles.push(bubble)
      quoteBubbles.push(quote)
      inputWaiters.shift()?.()
      return options.input?.(bubble, quote)
    },
    stage: staging.stage,
    api: fake.api,
    fetch: cdn.fetch,
    clock,
    ...(options.downloadTimeoutMs === undefined ? {} : { downloadTimeoutMs: options.downloadTimeoutMs }),
    ...(options.uploadTimeoutMs === undefined ? {} : { uploadTimeoutMs: options.uploadTimeoutMs }),
    ...(options.mediaBudgetMs === undefined ? {} : { mediaBudgetMs: options.mediaBudgetMs }),
  })
  const harness: TestRuntime = {
    runtime,
    fake,
    clock,
    inputs,
    bubbles,
    quoteBubbles,
    quotes,
    stageCalls: staging.stageCalls,
    fetchCalls: cdn.fetchCalls,
    downloads: cdn.downloads,
    info,
    warn,
    credentials,
    nextInput: () => new Promise<void>((resolve) => inputWaiters.push(resolve)),
  }
  Object.defineProperty(harness, 'stageFailure', {
    get: () => staging.failWith,
    set: (error: Error | undefined) => {
      staging.failWith = error
    },
  })
  return harness
}

/** Encrypt `plain` with the test key, ready to script as a download. */
export function ciphertextOf(plain: Uint8Array | string): Uint8Array {
  return aesEcbEncrypt(typeof plain === 'string' ? Buffer.from(plain, 'utf8') : plain, KEY)
}
