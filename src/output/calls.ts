// 工具调用登记：CallId -> null（问卷隐藏） | { name, ownerId }。
// 纯 helper；undefined（Map.has=false）才表示“未登记”，必须与问卷 null 哨兵区分。

/** 已登记的工具调用记录（null 哨兵 = ask_user_question 问卷隐藏）。 */
export type CallRecord = { name: string; ownerId: number } | null

export function setTool(calls: Map<string, CallRecord>, callId: string, name: string, ownerId: number): void {
  calls.set(callId, { name, ownerId })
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
