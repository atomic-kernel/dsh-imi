// dingtalk backend 的出站纯函数（设计 §5.1、§5.2）：请求体、分段上限、sessionWebhook 地址校验、
// 发送结果的分类。不做 I/O。

import { isRecord } from './util.js'

/** 每个物理消息的上限（UTF-16 单元）；纯文本与 Markdown 共用（设计 §8.1）。 */
export const CHUNK_MAX = 4000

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
