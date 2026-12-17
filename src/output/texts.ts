// 固定文案（design §1.4）：旁路提示与回合结束提示。完整块正文与 footer 文本归 presentation renderer。
//
// 消息丢失提示只有两条，按对用户侧计数（status-flow §1.2）的影响分级：
//   DISCARD_TEXT  扣格后计数仍正确——当作没发送；
//   WARN_TEXT     扣格会破坏计数或结局不确定（锚点被丢弃或撤回、已领取未进入模型）——不扣。
//
// 回合结束提示（output-flow §3.3）：turn/end 不是 completed 时的完整块文本，每回合至多一条；
// 不解析错误内容，其它原因原样附带 JSON。

export const FAIL_TEXT = '[发送失败] 消息未送达。'
export const DISCARD_TEXT = '[INFO] 消息已丢弃。'
export const WARN_TEXT = '[WARNING] 消息可能未送达。'
/** 只用于事件循环的未捕获异常提示（UB）：dsh-imi 自己处理某个事件时抛错；回合错误走 turnEndNotice。 */
export const ERROR_TEXT = '[ERROR] dsh-imi内部异常'
export const TURN_ABORTED_TEXT = '[INFO: 回合已中断]'
export const TURN_MAX_TOKENS_TEXT = '[WARNING: maxTokens超限，回合已中断]'
export const TURN_UNKNOWN_TEXT = '[WARNING: 未知错误，回合已中断]'
export const IDLE_TEXT = '[状态变更] idle'
export const AUTO_WAKE_TEXT = '[状态变更] 模型自动唤醒'
export const STEER_OK_TEXT = '[插话] 已进入当前回合'
/** /pending 排队消息被非锚点 claim 时的成功气泡（input-turn-control §3.3；按来源选，不按投递位置）。 */
export const FOLLOWUP_OK_TEXT = '[排队消息] 已拉起新回合'

/** reason 由 core 提供短中文；这里只插值，不解析/翻译。 */
export function steerFail(reason: string): string {
  return `[插话] 未送入：${reason}`
}

/** 按 turn/end 的 reason 选回合结束提示；completed 返回 null。 */
export function turnEndNotice(reason: unknown): string | null {
  const view = reason as { kind?: string; reason?: { kind?: string } } | null | undefined
  if (view?.kind === 'completed') return null
  if (view?.kind === 'aborted' && view.reason?.kind === 'user') return TURN_ABORTED_TEXT
  if (view?.kind === 'max-tokens') return TURN_MAX_TOKENS_TEXT
  let raw: string
  try {
    raw = JSON.stringify(reason) ?? String(reason)
  } catch {
    raw = String(reason)
  }
  return `${TURN_UNKNOWN_TEXT} ${raw}`
}
