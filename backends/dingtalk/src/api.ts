// dingtalk 服务端 API 的纯 HTTP 层（设计 §13.2、§13.4、§13.6）：access token（本模块唯一的状态：一个内存缓存）、
// 下载地址、下载 GET、multipart 流式上传、接口方式发送。无日志、无磁盘；错误一律抛 ApiError，
// message 不含 URL / token / secret。fetch 与 stop 信号由 runtime 注入，测试用同一个 fake 覆盖。

import { multipartBody } from '../../shared/src/multipart.js'
import type { UploadFile } from '../../shared/src/multipart.js'
import { API_TIMEOUT_MS, classifyResponse, classifyRobotSend, describeResult, robotMessageBody, safeCode } from './outbound.js'
import type { RobotTarget } from './outbound.js'
import { nonEmpty, numOf, prop } from './util.js'

const API_BASE = 'https://api.dingtalk.com/'
const TOKEN_PATH = 'v1.0/oauth2/accessToken'
const DOWNLOAD_URL_PATH = 'v1.0/robot/messageFiles/download'
const GROUP_SEND_PATH = 'v1.0/robot/groupMessages/send'
const OTO_SEND_PATH = 'v1.0/robot/oToMessages/batchSend'
/** 上传媒体文件在旧版 oapi 域（研究 §9.7）。 */
const UPLOAD_URL = 'https://oapi.dingtalk.com/media/upload'
/** token 提前刷新的量；官方有效期 7200 秒，响应没给 expireIn 时按它算。 */
const TOKEN_MARGIN_MS = 60_000
const DEFAULT_TOKEN_EXPIRE_S = 7200
const TOKEN_HEADER = 'x-acs-dingtalk-access-token'

/** 一次服务端 API 调用的失败；message 可以直接进日志。 */
export class ApiError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ApiError'
  }
}

export interface DingtalkApi {
  /** 新版 token 接口 + 内存缓存；请求 ≤ apiTimeoutMs。 */
  accessToken(): Promise<string>
  /** POST /v1.0/robot/messageFiles/download { downloadCode, robotCode } → downloadUrl（http 升级为 https）。 */
  fileDownloadUrl(token: string, downloadCode: string, robotCode: string): Promise<string>
  /** GET downloadUrl（redirect: follow）；只检查状态，正文流交给调用方，signal 覆盖整个正文。 */
  openDownload(url: string, signal: AbortSignal): Promise<Response>
  /** POST /media/upload?access_token=&type= ，multipart 流式（共享 multipartBody）→ media_id。 */
  uploadMedia(token: string, type: 'image' | 'file', file: UploadFile, signal: AbortSignal): Promise<string>
  /** 接口方式发送：群 groupMessages/send，单聊 oToMessages/batchSend；errcode / code 非 0 或 non-2xx 抛 ApiError。 */
  sendRobotMessage(token: string, target: RobotTarget, msgKey: string, msgParam: Record<string, unknown>, signal: AbortSignal): Promise<void>
}

/**
 * 一个会在 `ms` 后中止的信号，同时跟随 `externals`（stop 信号、调用方的剩余预算）。用 setTimeout 而不是
 * AbortSignal.timeout，这样测试的假时钟能推进它；用完调 dispose() 清掉定时器与监听。`ms` 为 null 时不设上限。
 */
export function timedSignal(
  ms: number | null,
  externals: readonly AbortSignal[],
): { signal: AbortSignal; timedOut(): boolean; dispose(): void } {
  const controller = new AbortController()
  let timedOut = false
  const onExternal = (): void => controller.abort(new Error('aborted'))
  for (const external of externals) {
    if (external.aborted) onExternal()
    else external.addEventListener('abort', onExternal, { once: true })
  }
  const timer = ms === null ? undefined : setTimeout(() => {
    timedOut = true
    controller.abort(new Error('timeout'))
  }, Math.max(0, ms))
  timer?.unref?.()
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      for (const external of externals) external.removeEventListener('abort', onExternal)
    },
  }
}

/**
 * 创建钉钉服务端 API 客户端。不做网络操作。
 * @param params.clientId - 应用的 Client ID（token 接口的 appKey）。
 * @param params.clientSecret - 应用的 Client Secret（token 接口的 appSecret）；只进请求体，不进错误信息。
 * @param params.fetchImpl - 用来发请求的 fetch（测试替身可注入）。
 * @param params.stopSignal - runtime 的 stop 信号：stop() 时中止在途请求。
 * @param params.apiTimeoutMs - 小 JSON 请求的上界（测试缝）；缺省 API_TIMEOUT_MS。
 */
export function createApi(params: {
  clientId: string
  clientSecret: string
  fetchImpl: typeof fetch
  stopSignal: AbortSignal
  apiTimeoutMs?: number
}): DingtalkApi {
  const { clientId, clientSecret, fetchImpl, stopSignal } = params
  const apiTimeoutMs = params.apiTimeoutMs ?? API_TIMEOUT_MS
  let tokenCache: { token: string; expiresAt: number } | null = null

  function networkError(error: unknown): ApiError {
    // 只取错误对象的 name（fetch 的网络错误是 TypeError），不读 message：它可能带 URL。
    return new ApiError(`网络错误（${safeCode(prop(error, 'name'))}）`, { cause: error })
  }

  /** 读一个 JSON 响应：空响应体或不是 JSON 时 body 为 undefined。 */
  async function readJson(response: Response): Promise<unknown> {
    const text = await response.text()
    if (text.trim() === '') return undefined
    try {
      return JSON.parse(text) as unknown
    } catch {
      return undefined
    }
  }

  /**
   * 带上界的 JSON 请求：发请求并读完响应体都在 apiTimeoutMs 与调用方 signal 之内。
   * 失败归一为 ApiError：stopped / 超时 / 调用方中止 / 网络错误。
   */
  async function request(url: URL, init: RequestInit, signals: readonly AbortSignal[] = []): Promise<{ status: number; body: unknown }> {
    if (stopSignal.aborted) throw new ApiError('stopped')
    const timed = timedSignal(apiTimeoutMs, [stopSignal, ...signals])
    try {
      const response = await fetchImpl(url, { ...init, redirect: 'error', signal: timed.signal })
      return { status: response.status, body: await readJson(response) }
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (stopSignal.aborted) throw new ApiError('stopped')
      if (timed.timedOut()) throw new ApiError(`超过 ${apiTimeoutMs} 毫秒仍未完成`, { cause: error })
      if (signals.some((signal) => signal.aborted)) throw new ApiError('aborted', { cause: error })
      throw networkError(error)
    } finally {
      timed.dispose()
    }
  }

  /**
   * 不设本模块上限的请求（下载 GET、上传）：fetch 直接拿 stop 信号与调用方 signal 的合成信号，
   * 调用方持有它的生命周期，所以正文流的读取仍在 signal 之内。
   */
  async function pass(url: URL | string, init: RequestInit, signal: AbortSignal, redirect: RequestInit['redirect']): Promise<Response> {
    if (stopSignal.aborted) throw new ApiError('stopped')
    try {
      return await fetchImpl(url, { ...init, redirect, signal: AbortSignal.any([stopSignal, signal]) })
    } catch (error) {
      if (stopSignal.aborted) throw new ApiError('stopped')
      if (signal.aborted) throw new ApiError('aborted', { cause: error })
      throw networkError(error)
    }
  }

  function requireOk(result: { status: number; body: unknown }, classify: (status: number, body: unknown) => 'ok' | `rejected:${string}` | `http:${number}` = classifyResponse): void {
    const outcome = classify(result.status, result.body)
    if (outcome !== 'ok') throw new ApiError(describeResult(outcome, apiTimeoutMs))
  }

  function jsonInit(body: unknown, token?: string): RequestInit {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (token !== undefined) headers[TOKEN_HEADER] = token
    return { method: 'POST', headers, body: JSON.stringify(body) }
  }

  /** 官方示例是 http；dsh-im 把 http（端口空或 80）升级为 https 后 GET，真机可用（研究 §9.3）。 */
  function secureDownloadUrl(raw: string): string {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new ApiError('下载接口返回的 downloadUrl 不是合法地址')
    }
    if (url.protocol === 'http:' && (url.port === '' || url.port === '80')) url.protocol = 'https:'
    return url.toString()
  }

  return {
    /** 失败（凭据错、网络、超时）就抛：该媒体按失败占位；不缓存失败、不重试。 */
    async accessToken(): Promise<string> {
      if (tokenCache !== null && tokenCache.expiresAt > Date.now()) return tokenCache.token
      const result = await request(new URL(TOKEN_PATH, API_BASE), jsonInit({ appKey: clientId, appSecret: clientSecret }))
      requireOk(result)
      const token = nonEmpty(prop(result.body, 'accessToken'))
      if (token === null) throw new ApiError('token 响应里没有 accessToken')
      const expireIn = numOf(prop(result.body, 'expireIn')) ?? DEFAULT_TOKEN_EXPIRE_S
      tokenCache = { token, expiresAt: Date.now() + Math.max(expireIn * 1000 - TOKEN_MARGIN_MS, 1_000) }
      return token
    },

    async fileDownloadUrl(token: string, downloadCode: string, robotCode: string): Promise<string> {
      const result = await request(new URL(DOWNLOAD_URL_PATH, API_BASE), jsonInit({ downloadCode, robotCode }, token))
      requireOk(result)
      const raw = nonEmpty(prop(result.body, 'downloadUrl')) ?? nonEmpty(prop(result.body, 'download_url'))
      if (raw === null) throw new ApiError('下载接口没有返回 downloadUrl')
      return secureDownloadUrl(raw)
    },

    async openDownload(url: string, signal: AbortSignal): Promise<Response> {
      const response = await pass(url, { method: 'GET' }, signal, 'follow')
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new ApiError(`下载失败（HTTP ${response.status}）`)
      }
      if (response.body === null) throw new ApiError('下载没有返回正文')
      return response
    },

    /** 请求形状（研究 §9.7）：token 与 type 在查询参数，请求体只有一个 `media` 文件部件，流式、带显式 Content-Length。 */
    async uploadMedia(token: string, type: 'image' | 'file', file: UploadFile, signal: AbortSignal): Promise<string> {
      const url = new URL(UPLOAD_URL)
      url.searchParams.set('access_token', token)
      url.searchParams.set('type', type)
      const { body, contentType, length } = multipartBody([], { field: 'media', ...file })
      const response = await pass(url, {
        method: 'POST',
        headers: { 'content-type': contentType, 'content-length': String(length) },
        body,
        duplex: 'half',
      }, signal, 'error')
      const result = { status: response.status, body: await readJson(response).catch(networkError) }
      requireOk(result)
      const mediaId = nonEmpty(prop(result.body, 'media_id'))
      if (mediaId === null) throw new ApiError('上传接口没有返回 media_id')
      return mediaId
    },

    /** 请求形状（研究 §9.6）：头带 token；群发带 openConversationId，单聊带 userIds。 */
    async sendRobotMessage(token: string, target: RobotTarget, msgKey: string, msgParam: Record<string, unknown>, signal: AbortSignal): Promise<void> {
      const url = new URL(target.group ? GROUP_SEND_PATH : OTO_SEND_PATH, API_BASE)
      const result = await request(url, jsonInit(robotMessageBody(target, msgKey, msgParam), token), [signal])
      requireOk(result, classifyRobotSend)
    },
  }
}
