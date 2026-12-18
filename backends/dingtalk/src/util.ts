// dingtalk backend 各模块共用的小工具：安全取字段、非空字符串、错误原因，以及一个平台常量。纯函数，无状态。

/** 钉钉机器人回调的 topic（SDK 以 TOPIC_ROBOT 导出同一个值）。 */
export const TOPIC_ROBOT = '/v1.0/im/bot/messages/get'

/** `value` 是否是普通对象（不是 null、数组）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读取对象上的一个字段；`value` 不是对象时返回 undefined。 */
export function prop(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined
}

/** 去掉首尾空白后的非空字符串；其它情况返回 null。 */
export function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** 有限的数值；其它情况返回 null。 */
export function numOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 错误的说明文字：Error 取 message，其它值转成字符串。 */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
