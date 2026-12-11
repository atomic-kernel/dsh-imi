// 固定旁路文案（design §1.4）。完整块与 footer 文本归 presentation renderer。

export const FAIL_TEXT = '[发送失败] 消息未送达。'
export const DISCARD_TEXT = '[消息] 已丢弃。'
export const LOST_TEXT = '[消息] 未送达。'
export const BLOCKED_TEXT = '[消息] 可能未送达。'
export const ERROR_TEXT = '[错误] 当前回合失败。'
export const IDLE_TEXT = '[状态变更] idle'
export const AUTO_WAKE_TEXT = '[状态变更] 模型自动唤醒'
export const STEER_OK_TEXT = '[插话] 已进入当前回合'

/** reason 由 core 提供短中文；这里只插值，不解析/翻译。 */
export function steerFail(reason: string): string {
  return `[插话] 未送入：${reason}`
}
