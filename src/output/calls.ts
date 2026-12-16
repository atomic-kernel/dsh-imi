// 工具调用登记：CallId -> null（问卷隐藏） | { name, block? }。
// 纯 helper；undefined（Map.has=false）才表示“未登记”，必须与问卷 null 哨兵区分。
// block 是 owner 块引用（fifo-restructure §2.2）：路由直接判 block.done；
// 非预期 tool/call 只登记名字与参数（block 缺省 = 不属于任何块，迟到结果按 C 输出）。
// argsRaw 是 call.arguments 原始文本（tool-renderers §4.6）：随结果块交给 section（如 apply_patch 的文件行顺序）。

import type { LiveBlock } from './blocks.js'

/** 已登记的工具调用记录（null 哨兵 = ask_user_question 问卷隐藏；block 缺省 = 无 owner）。 */
export type CallRecord = { name: string; argsRaw?: string; block?: LiveBlock } | null

export function setTool(
  calls: Map<string, CallRecord>,
  callId: string,
  name: string,
  block?: LiveBlock,
  argsRaw?: string,
): void {
  calls.set(callId, { name, ...(argsRaw === undefined ? {} : { argsRaw }), ...(block === undefined ? {} : { block }) })
}

export function setHidden(calls: Map<string, CallRecord>, callId: string): void {
  calls.set(callId, null)
}

export function takeCall(calls: Map<string, CallRecord>, callId: string):
  { found: false; record: undefined } | { found: true; record: CallRecord } {
  if (!calls.has(callId)) return { found: false, record: undefined }
  const record = calls.get(callId) as CallRecord
  calls.delete(callId)
  return { found: true, record }
}

export function clearCalls(calls: Map<string, CallRecord>): void {
  calls.clear()
}
