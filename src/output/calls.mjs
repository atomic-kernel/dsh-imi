// 工具调用登记：CallId -> null（问卷隐藏） | { name, ownerId }。
// 纯 helper；undefined（Map.has=false）才表示“未登记”，必须与问卷 null 哨兵区分。

export function setTool(calls, callId, name, ownerId) {
  calls.set(callId, { name, ownerId })
}

export function setHidden(calls, callId) {
  calls.set(callId, null)
}

/** @returns {{ found: boolean, record: null | { name: string, ownerId: number } }} */
export function takeCall(calls, callId) {
  if (!calls.has(callId)) return { found: false, record: undefined }
  const record = calls.get(callId)
  calls.delete(callId)
  return { found: true, record }
}


export function clearCalls(calls) {
  calls.clear()
}
