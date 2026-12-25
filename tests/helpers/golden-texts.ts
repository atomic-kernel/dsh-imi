// Acceptance golden texts — single source for byte-exact user-visible strings.
// Source: docs/requirements/* and docs/design/output-flow.md §1.4.
// Test-side only: production must not import this file.
//
// If docs change, update this table first; acceptance failures should point at
// the affected requirement instead of at a local expectation buried in a test.

export const FAIL_TEXT = '[发送失败] 消息未送达。'
export const DISCARD_TEXT = '[INFO] 消息已丢弃。'
export const WARN_TEXT = '[WARNING] 消息可能未送达。'
export const UNEXPECTED_CALL_TAG = '[WARNING：非预期工具调用]'
export const UNEXPECTED_RESULT_TAG = '[WARNING：非预期工具结果]'
export const UNFINISHED_CALL_TAG = '[WARNING：非预期未结束工具调用]'
/** 只由 core 事件处理的未捕获异常产生（UB）；回合错误不产生它。 */
export const ERROR_TEXT = '[ERROR] dsh-imi内部异常'
// 回合结束提示（output-flow §3.3）：完整块，带 footer。
export const TURN_ABORTED_TEXT = '[INFO: 回合已中断]'
export const TURN_MAX_TOKENS_TEXT = '[WARNING: maxTokens超限，回合已中断]'
export const TURN_UNKNOWN_TEXT = '[WARNING: 未知错误，回合已中断]'
export const ATTEMPT_HEADER = '[WARNING: 非完整块] assistant/attempt'
export const IDLE_TEXT = '[状态变更] idle'
export const AUTO_WAKE_TEXT = '[状态变更] 模型自动唤醒'
export const STEER_OK_TEXT = '[插话] 已进入当前回合'
export const FOLLOWUP_OK_TEXT = '[排队消息] 已拉起新回合'
export const COMMAND_ERROR_TEXT = '[错误] 命令执行失败。'
// /rewind <n>、/tree、/fork 在宿主缺少分叉接口（DSH < 0.2.3-alpha.4）时的执行错误。
export const UPGRADE_REQUIRED_TEXT = '[错误] 请升级 DSH 后使用该命令。'
export const ESC_COMPACT_CANCELLED_TEXT = '[已取消] 压缩已停止。'
export const COMPACT_DONE_TEXT = '上下文已压缩。'
// K bubbles carry the live ctx value, so tests match them by prefix.
export const COMPACT_START_PREFIX = '[压缩] 已开始压缩，当前ctx '
export const COMPACT_END_PREFIX = '[压缩] 压缩已结束，当前ctx '
export const COMPACT_ABORT_TEXT = '[压缩] 压缩已中止。'
export const SECTION_SEPARATOR = '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'

export function steerFail(reason: string) {
  return `[插话] 未送入：${reason}`
}

export function approvalPrompt(toolName: string, reason?: string) {
  return `[审批] ${toolName}\n原因：${reason ?? '无'}\n回复：允许 / 拒绝；/esc 拒绝`
}

export const APPROVAL_INVALID_TEXT = '无效回复。请回复“允许”或“拒绝”；/esc 拒绝。'
export const APPROVAL_REJECTED_TEXT = '[审批] 已拒绝。'

export function questionPrompt({ page, pages, question, options = [] }: { page: number; pages: number; question: string; options?: string[] }) {
  const lines = [`[问卷] (${page}/${pages}) ${question}`]
  options.forEach((label, index) => lines.push(`${index + 1}. ${label}`))
  lines.push('/reply <自定义回答>')
  return lines.join('\n')
}

export const QUESTION_GUIDE = Object.freeze({
  optionsFirst: '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 取消问卷。',
  optionsLater: '请回复选项序号（多选可用逗号，如 1,2），或 /reply <自定义回答>；/esc 返回上一页。',
  noOptionsFirst: '请使用 /reply <自定义回答>；/esc 取消问卷。',
  noOptionsLater: '请使用 /reply <自定义回答>；/esc 返回上一页。',
})
export const QUESTION_CANCELLED_TEXT = '[问卷] 已取消。'
export function questionBackText(page: number) {
  return `[问卷] 回到第 ${page} 题。`
}

export function helpText(): string {
  return [
    '可用命令：',
    '/help — 显示帮助',
    '/new [路径] — 准备新会话',
    '/resume <序号|id> — 恢复会话',
    '/sessions [<数量>|<开始> <结束>] — 列出最近会话',
    '/status — 显示窗口和会话状态',
    '/model [provider/model] — 查看/切换模型',
    '/models — 列出可用模型',
    '/effort <effort> — 设置推理强度',
    '/permission [名称] — 查看/切换权限',
    '/preset [id|status] — 查看/切换 Agent preset',
    '/cua [on|off | system-input on|off | danger-full-access on|off] — 查看/设置操作电脑（Computer Use）',
    '/esc — 中断/取消当前交互或回合',
    '/pending [add <消息内容> | list | remove <编号>] — 回合运行中排队、查看、撤回排队消息',
    '/skills — 列出可用 skills',
    '/goal ... — 透传宿主 goal 命令',
    '/compact — 压缩上下文',
    '/rewind [序号] — 回退到某条消息之前',
    '/fork — 分叉当前会话为副本',
    '/trees [abs <起> <止>|<起> <止>] — 查看会话家族树',
    '/tree <行号> — 回退到树上的某一行',
    '/output-interval <秒> — 设置输出聚合间隔',
    '/show-tools <正则> <行数> — 工具调用过滤/命令行行数',
    '/show-tools-result <正则> <行数> — 工具结果过滤/行数',
    '/show-thinking [on/off] [行数] [宽度] — 思考显示/行数/宽度',
    '/show-compact-summary <行数> — 压缩摘要行数',
    '/show-subagent-result [on/off] — 子 agent 结论显示',
    '/set-window-here — 把窗口固定到当前聊天',
  ].join('\n')
}

export const NEW_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /new。'
export const COMPACT_GATE_TEXT = '压缩进行中，先 /esc 取消压缩。'
export const COMPACT_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /compact。'
export const COMPACT_NO_SESSION_TEXT = '请先发一条普通消息创建会话。'
export const RESUME_USAGE_TEXT = '用法：/resume <序号|id>；用 /sessions 查看列表。'
export const SESSIONS_USAGE_TEXT = '用法：/sessions [<数量>|<开始> <结束>]'
export const NO_SESSIONS_TEXT = '没有可恢复的会话。'
export const MODEL_RUNNING_TEXT = '模型切换仅在空闲时可用。'
export const MODEL_USAGE_TEXT = '用法：/model <provider>/<model>'
export const INTERVAL_USAGE_TEXT = '用法：/output-interval <秒>'
export const NO_SKILLS_TEXT = '没有可用的 skills。'
export const SKILLS_HEADER = '可用 skills：'
export const SHOW_TOOLS_USAGE = '用法：/show-tools <正则> <行数>'
export const SHOW_TOOLS_RESULT_USAGE = '用法：/show-tools-result <正则> <行数>'
export const SHOW_THINKING_USAGE = '用法：/show-thinking <on|off> [行数 [宽度]]'

// rewind / fork / tree（commands-and-config §3，byte-exact）
export const NO_SESSION_TEXT = '请先发一条普通消息创建会话。'
export const REWIND_HEADER_TEXT = '可回退的消息：'
export const REWIND_EMPTY_TEXT = '还没有可回退的消息。'
export const REWIND_MORE_TEXT = '更早的消息用 /trees。'
export const EDIT_BUBBLE_LEAD_TEXT = '已删除输入框内容（可复制编辑）：'
export const REWIND_USAGE_TEXT = '用法：/rewind <序号>；用 /rewind 查看列表。'
export const REWIND_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /rewind。'
export const FIRST_MESSAGE_TEXT = '不能回退到第一条消息之前。'
export const rewindNotFoundText = (n: string) => `没有找到该消息：${n}。`
export const rewindOkText = (id: string) => `已回退到该消息之前。新会话 ${id}；原会话保留，可用 /resume 切回。`
export const rewindReplyOkText = (id: string) => `已回退到该回复之后。新会话 ${id}；原会话保留，可用 /resume 切回。`
export const rewindFailedText = (reason: string) => `回退失败：${reason}。`
export const FORK_RUNNING_TEXT = '回合运行中，无法分叉会话。'
export const forkOkText = (id: string) => `已分叉（${id}）——仍在原会话中。切换：/resume ${id}`
export const forkFailedText = (reason: string) => `分叉失败：${reason}。`
export const TREES_USAGE_TEXT = '用法：/trees | /trees abs <起> <止> | /trees <起> <止>'
export const TREE_RUNNING_TEXT = '当前回合运行中，先 /esc 中断后再 /tree。'
export const familyTooLargeText = (count: number) => `会话家族过大（${count} 个会话），暂无法显示。`
export const TREE_USAGE_TEXT = '用法：/tree <行号>；用 /trees 查看树。'
export const treeNotFoundText = (n: string) => `没有找到该行：${n}。`

// pending（commands-and-config §3，byte-exact）
export const PENDING_USAGE_TEXT = '用法：/pending [add <消息内容> | list | remove <编号>]'
export const PENDING_NOT_RUNNING_TEXT = '当前没有运行中的回合；/pending 在回合运行中排队。'
export const PENDING_EMPTY_TEXT = '当前没有排队的消息。'
export const pendingNotFoundText = (n: number) => `没有找到该排队消息：${n}。`
