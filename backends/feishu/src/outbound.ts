// 出站请求体与发送失败的分类（设计 §5.2、§5.4、§8、§13.7）。纯函数。

import { extname } from 'node:path'
import { isRecord, nonEmpty, numOf, prop, reasonOf } from './util.js'

/** 每个物理消息正文的上限（UTF-8 字节）；对 text 与 post 共用，见设计 §8.1。 */
export const CHUNK_MAX_BYTES = 14_000

/** 平台的限流错误码：业务错误 230020、网关限流 99991400（HTTP 429 另按状态码判断）。 */
const RATE_LIMIT_CODES: ReadonlySet<number> = new Set([230020, 99991400])
const MAX_MESSAGE_CHARS = 160

export interface MessageBody {
  readonly msg_type: 'text' | 'post' | 'image' | 'file'
  readonly content: string
}

/**
 * 一个物理消息的请求体部分（content 是 JSON 字符串）。
 * `markdown` 为 true 时用 post 的单个 md 节点，否则用 text。
 */
export function messageBody(chunk: string, markdown: boolean): MessageBody {
  if (!markdown) return { msg_type: 'text', content: JSON.stringify({ text: chunk }) }
  return {
    msg_type: 'post',
    content: JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: chunk }]] } }),
  }
}

/**
 * 上传成功后的图片 / 文件消息体（研究 §9.4）：只带 key，没有文字字段——所以每个媒体部件各成一条物理消息。
 */
export function mediaBody(kind: 'image' | 'file', key: string): MessageBody {
  return kind === 'image'
    ? { msg_type: 'image', content: JSON.stringify({ image_key: key }) }
    : { msg_type: 'file', content: JSON.stringify({ file_key: key }) }
}

const FILE_TYPES: Readonly<Record<string, 'pdf' | 'doc' | 'xls' | 'ppt'>> = { '.pdf': 'pdf', '.doc': 'doc', '.xls': 'xls', '.ppt': 'ppt' }

/**
 * 上传文件时的 `file_type`：只有 pdf / doc / xls / ppt 按类型上传，其余（含 docx / mp4 / opus）一律 `stream`——
 * 按 mp4 / opus 上传就必须以 media / audio 发送（230055），而本 backend 只发 `msg_type: 'file'`。
 */
export function fileTypeFor(name: string): 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' {
  return FILE_TYPES[extname(name).toLowerCase()] ?? 'stream'
}

/** 一次平台调用失败的归类。 */
export interface Failure {
  /** 平台错误码；拿不到时为 null。 */
  readonly code: number | null
  readonly message: string
  readonly rateLimited: boolean
}

function shortMessage(value: unknown): string {
  const text = nonEmpty(value) ?? ''
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text
}

/**
 * 统一两种失败形状（SDK 源码）：
 * - HTTP 2xx 但 `code !== 0`：传入响应体 `{ code, msg }`；
 * - SDK 抛出的错误：HTTP 4xx/429 的 AxiosError（`response.status`、`response.data`），或网络错误。
 */
export function classifyFailure(errorOrBody: unknown): Failure {
  const response = prop(errorOrBody, 'response')
  if (isRecord(response)) {
    const body = prop(response, 'data')
    const code = numOf(prop(body, 'code'))
    const status = numOf(prop(response, 'status'))
    return {
      code,
      message: shortMessage(prop(body, 'msg')) || shortMessage(prop(errorOrBody, 'message')),
      rateLimited: (code !== null && RATE_LIMIT_CODES.has(code)) || status === 429,
    }
  }
  const code = numOf(prop(errorOrBody, 'code'))
  if (code !== null) {
    return { code, message: shortMessage(prop(errorOrBody, 'msg')), rateLimited: RATE_LIMIT_CODES.has(code) }
  }
  return { code: null, message: shortMessage(reasonOf(errorOrBody)), rateLimited: false }
}

/** 写进日志的失败说明。 */
export function describeFailure(failure: Failure): string {
  return `code ${failure.code ?? 'unknown'}${failure.message ? ` ${failure.message}` : ''}`
}

/** 针对个别错误码的排查提示；没有提示时返回空串。 */
export function hintFor(failure: Failure): string {
  if (failure.code === 230006) return '；请在开发者后台为应用添加机器人能力'
  if (failure.code === 230025) return '；消息体超过平台上限'
  if (failure.code === 99991672) return '；应用缺少调用该接口所需的权限'
  return ''
}
