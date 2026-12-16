// /sessions 会话名称消化（纯逻辑）：session/title 事件（最后一条非空生效）→
// 首条有文本的人类消息 → 由调用方回退 cwd 目录名（sessionName 收口）。
// 零 IO、零 DSH import（family.ts 风格）；宿主事件以宽化只读视图消费。
// 对齐 dsh-tui sessions/digest.ts 的标题获取；有意偏差见
// docs/impl/sessions-name-window.md §7（不含 agent/inbox/spliced、textOfMessage 口径等）。

import { basename } from 'node:path'

import { previewOf, textOfMessage, type FamilyEvent } from './family.js'

/** 名称单行截断长度（需求固定规格：50 字符，previewOf 现行口径）。 */
export const SESSIONS_NAME_LIMIT = 50

/** session/title 与 user/message 的 data 视图。 */
interface EventData {
  title?: unknown
  source?: unknown
  content?: unknown
}

function dataOf(event: FamilyEvent): EventData {
  const data = event.data
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? data as EventData
    : {}
}

/**
 * 人类消息判定（对齐 dsh-tui isHumanSource）：source 缺失/null 视为人类，
 * source.kind === 'user' 视为人类。与 family.ts 的严格 isUserRow（/rewind
 * 「真实用户输入」口径）语义不同，有意并存。
 */
function sourceIsHuman(event: FamilyEvent): boolean {
  const source = dataOf(event).source
  if (source === undefined || source === null) return true
  if (typeof source !== 'object') return false
  return (source as { kind?: unknown }).kind === 'user'
}

/**
 * 日志侧名称：session/title 事件最后一条非空生效（last-wins；空白/非字符串
 * 不覆盖已见 title，对齐 dsh-tui titleOf 的「trim 后为空 = 缺失」）；缺失回退
 * 首条「有文本」的人类消息（user/message 且 human source；无文本的越过、
 * 继续扫描，对齐 dsh-tui prompt ??= 语义）。整形统一走 previewOf(_, 50)
 * （首个非空行 + 截断，天然单行）。返回 null = 日志侧无名称。
 */
export function digestTitle(events: readonly FamilyEvent[]): string | null {
  let title: string | null = null
  let prompt: string | null = null
  for (const event of events) {
    if (event.type === 'session/title') {
      const raw = dataOf(event).title
      if (typeof raw !== 'string') continue
      const shaped = previewOf(raw, SESSIONS_NAME_LIMIT)
      if (shaped !== '') title = shaped
    } else if (event.type === 'user/message' && prompt === null) {
      if (!sourceIsHuman(event)) continue
      const shaped = previewOf(textOfMessage(dataOf(event).content), SESSIONS_NAME_LIMIT)
      if (shaped !== '') prompt = shaped
    }
  }
  return title ?? prompt
}

/**
 * 回退链收口：日志侧名称 → cwd 目录名（basename）。
 * 仍为空返回 ''（input 渲染 '--'）。logTitle 为 null = 日志侧无名称/日志不可得。
 */
export function sessionName(logTitle: string | null, cwd: string | null): string {
  if (logTitle !== null && logTitle !== '') return logTitle
  if (cwd !== null && cwd !== '') return basename(cwd)
  return ''
}
