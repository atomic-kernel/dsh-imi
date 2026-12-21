// dingtalk backend 的出站纯函数（设计 §5.1、§5.2、§13.2、§13.6）：请求体、分段上限、sessionWebhook
// 地址校验、发送结果的分类、媒体上限与类型、接口方式的请求体。不做 I/O。

import { extname } from 'node:path'
import { isRecord } from './util.js'

/** 每个物理消息的上限（UTF-16 单元）；纯文本与 Markdown 共用（设计 §8.1）。 */
export const CHUNK_MAX = 4000

/** 出站上传上限：平台写「20MB」，按 1024² 解释（更宽；平台若按十进制卡，多出的部分由它拒绝 → 占位）。 */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const FILE_MAX_BYTES = 20 * 1024 * 1024

/** 三个小 JSON 请求（token、下载地址、接口方式发送）各自的上界；dsh-im 的默认值也是 15 s（研究 [S10]）。 */
export const API_TIMEOUT_MS = 15_000

/** 入站 GET downloadUrl「响应头 + 正文流」的总上界，每个媒体各自计时（设计 §13.4）。 */
export const DOWNLOAD_TIMEOUT_MS = 60_000

/** 每个出站媒体部件给本次 send 追加的预算：stat + token + multipart 上传 + 接口方式发送（设计 §13.6）。 */
export const MEDIA_BUDGET_MS = 120_000

/** Markdown 消息在会话列表里透出的标题。 */
export const MARKDOWN_TITLE = 'DSH'

const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,80}$/

/**
 * 一次向 sessionWebhook 的 POST 的结果。
 * - ok：平台接受；
 * - stopped：stop() 中止了请求，不记日志；
 * - timeout：请求超出剩余预算；
 * - rejected:<code>：2xx 但响应体里的 errcode / code 不为 0（限流、内容过长、地址失效等）；
 * - http:<status>：非 2xx；
 * - network:<name>：请求本身失败（错误对象的 name）。
 */
export type SendResult =
  | 'ok'
  | 'stopped'
  | 'timeout'
  | `rejected:${string}`
  | `http:${number}`
  | `network:${string}`

/** 一个物理消息的请求体：纯文本或钉钉的 markdown 类型。 */
export function messageBody(chunk: string, markdown: boolean): Record<string, unknown> {
  return markdown
    ? { msgtype: 'markdown', markdown: { title: MARKDOWN_TITLE, text: chunk } }
    : { msgtype: 'text', text: { content: chunk } }
}

/**
 * 校验并规范化回复地址（设计 §5.2）。缺失、不是 https、主机名不是 dingtalk.com 也不以
 * .dingtalk.com 结尾、带用户名密码、端口不是 443 的地址都返回 null；通过时去掉 hash、保留查询串。
 */
export function normalizeWebhook(url: unknown): string | null {
  if (typeof url !== 'string' || url.trim() === '') return null
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return null
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (parsed.protocol !== 'https:') return null
  if (host !== 'dingtalk.com' && !host.endsWith('.dingtalk.com')) return null
  if (parsed.username !== '' || parsed.password !== '') return null
  if (parsed.port !== '' && parsed.port !== '443') return null
  parsed.hostname = host // 去掉主机名末尾的点
  parsed.hash = ''
  return parsed.toString()
}

/** 平台错误码或错误名的安全形式：只保留字母、数字和少量符号，其它一律记为 unknown。 */
export function safeCode(value: unknown): string {
  const text = typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : typeof value === 'string' ? value.trim() : ''
  return SAFE_CODE.test(text) ? text : 'unknown'
}

/**
 * 把一次 HTTP 响应归为成功或带原因的失败：非 2xx 记 HTTP 状态；2xx 的 JSON 里 errcode 或 code
 * 存在且不为 0 记平台错误码；其它 2xx（含空响应体）算成功。
 */
export function classifyResponse(status: number, body: unknown): 'ok' | `rejected:${string}` | `http:${number}` {
  if (!Number.isInteger(status) || status < 200 || status >= 300) return `http:${status}`
  if (isRecord(body)) {
    for (const key of ['errcode', 'code']) {
      const value = body[key]
      if (value === undefined || value === null) continue
      if (Number(value) !== 0) return `rejected:${safeCode(value)}`
    }
  }
  return 'ok'
}

/** 发送结果写给日志的说明。 */
export function describeResult(result: SendResult, sendTimeoutMs: number): string {
  if (result === 'timeout') return `超过 ${sendTimeoutMs} 毫秒仍未完成`
  if (result.startsWith('rejected:')) return `平台拒绝（${result.slice('rejected:'.length)}）`
  if (result.startsWith('http:')) return `平台返回 HTTP ${result.slice('http:'.length)}`
  if (result.startsWith('network:')) return `网络错误（${result.slice('network:'.length)}）`
  return result
}

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

/**
 * 图片部件的 Content-Type，按文件名扩展名判定。平台只收 jpg / gif / png / bmp；其它（webp / svg）按
 * 二进制流发出，由平台拒绝 → 占位（不转码，合同 §14）。
 */
export function imageContentType(name: string): string {
  return IMAGE_TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream'
}

/** `sampleFile` 的 `fileType`：扩展名小写（dsh-im 的做法）；没有扩展名时为 `file`。 */
export function fileTypeOf(name: string): string {
  return extname(name).toLowerCase().slice(1) || 'file'
}

/** 接口方式发送的目标：群聊带 openConversationId（= 回调的 conversationId），单聊带 userId（= senderStaffId）。 */
export interface RobotTarget {
  readonly robotCode: string
  readonly group: boolean
  readonly openConversationId?: string
  readonly userId?: string
}

/** 接口方式发送的请求体（研究 §9.6）：msgParam 是 JSON 字符串；群与单聊的目标字段互斥。 */
export function robotMessageBody(target: RobotTarget, msgKey: string, msgParam: Record<string, unknown>): Record<string, unknown> {
  return {
    robotCode: target.robotCode,
    msgKey,
    msgParam: JSON.stringify(msgParam),
    ...(target.group ? { openConversationId: target.openConversationId } : { userIds: [target.userId] }),
  }
}

/**
 * 接口方式发送的响应分类：先按 classifyResponse；2xx 的单聊响应里 `invalidStaffIdList` /
 * `flowControlledStaffIdList` 非空同样算拒绝（dsh-im `checkTextResponse` 的做法）。
 */
export function classifyRobotSend(status: number, body: unknown): 'ok' | `rejected:${string}` | `http:${number}` {
  const result = classifyResponse(status, body)
  if (result !== 'ok' || !isRecord(body)) return result
  for (const key of ['invalidStaffIdList', 'flowControlledStaffIdList']) {
    const list = body[key]
    if (Array.isArray(list) && list.length > 0) return `rejected:${key}`
  }
  return 'ok'
}
