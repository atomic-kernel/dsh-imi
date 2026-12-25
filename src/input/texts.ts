// input 固定文案（design §11）。全部为用户可见文本；不在此解析参数或改状态。

import { COMMANDS, type CatalogEntry } from "./command-catalog.js"
import type { CuaSwitch, CuaSwitches } from '../cua.js'

// /help 的命令名、参数提示与说明全部来自命令目录，避免与 backend 联想清单漂移。
function helpLine({ name, usage, description }: CatalogEntry): string {
  return `/${name}${usage === undefined ? '' : ` ${usage}`} — ${description}`
}

export const HELP = [
  '可用命令：',
  ...COMMANDS.map(helpLine),
].join('\n')

export const ERROR_COMMAND = '[错误] 命令执行失败。'
/** 命令带附件（media.md §6）：不执行，附件丢弃。 */
export const ERROR_ATTACHMENT = '[错误] 命令不接受附件。'
/** 入库失败的附件以文字占位交给模型后另回的提示（需求 · 媒体 §1；不带 footer）。 */
export const attachmentFailed = (n: number): string => `[附件] ${n} 个附件未入库，已以文字占位交给模型。`
export const ESC_COMPACT_CANCELLED = '[已取消] 压缩已停止。'

export const NEW_RUNNING = '当前回合运行中，先 /esc 中断后再 /new。'
export const COMPACT_RUNNING = '当前回合运行中，先 /esc 中断后再 /compact。'
export const COMPACT_GATE = '压缩进行中，先 /esc 取消压缩。'
export const COMPACT_NO_SESSION = '请先发一条普通消息创建会话。'
export const NO_SESSION = COMPACT_NO_SESSION

export const RESUME_USAGE = '用法：/resume <序号|id>；用 /sessions 查看列表。'
export const SESSIONS_USAGE = '用法：/sessions [<数量>|<开始> <结束>]'
export const NO_SESSIONS = '没有可恢复的会话。'

export const MODEL_RUNNING = '模型切换仅在空闲时可用。'
export const MODEL_EMPTY = 'model: --'
export const MODEL_USAGE = '用法：/model <provider>/<model>'
export const MODELS_HEADER = '可用模型：'
export const MODELS_EMPTY = '没有可用模型。'
export const MODELS_USAGE = '用法：/models'
export const modelLine = (provider: string, model: string, name: string | undefined, current: boolean): string =>
  `${current ? '*' : ' '} ${provider}/${model}${name && name !== model ? ` — ${name}` : ''}`

export const PRESET_RUNNING = '当前回合运行中，先 /esc 中断后再 /preset。'
export const PRESET_UNAVAILABLE = 'agent presets 不可用。'
export const PRESET_NONE = '没有可用的 presets。'
export const PRESET_HEADER = '可用 presets：'
export const presetCurrent = (id: string | null | undefined): string => `preset: ${id ?? '--'}`
export const presetLine = (id: string, current: string | null | undefined, broken: boolean): string =>
  `${id === current ? '*' : ' '} ${id}${broken ? '（不可用）' : ''}`
export const presetNotFound = (id: string): string => `没有找到 preset：${id}。`
export const presetBroken = (id: string, reason: string): string => `preset 不可用：${id}。${reason ? `\n${reason}` : ''}`
export const presetSame = (id: string): string => `当前已经是 preset：${id}。`
export const presetSameSaveFailed = (id: string): string => `当前已经是 preset：${id}，但默认偏好写入失败。`
export const presetSwitched = (id: string): string => `已切换 preset：${id}。`
export const presetSaved = (id: string): string => `已保存 preset：${id}，下一次新会话生效。`
export const presetSaveFailed = (id: string): string => `preset 未保存：${id}（偏好写入失败）。`
export const presetLocked = (current: string | null | undefined, id: string): string =>
  `当前会话已开始，preset 已锁定（当前：${current ?? '--'}）；已保存为下一次新会话默认：${id}。`
export const presetLockedSaveFailed = (current: string | null | undefined): string =>
  `当前会话已开始，preset 已锁定（当前：${current ?? '--'}）；默认偏好写入失败。`
export const presetSwitchedSaveFailed = (id: string): string => `已切换 preset：${id}，但默认偏好写入失败。`
export const presetFailed = (reason: string): string => `preset 切换失败：${reason}。`

// ---------------------------------------------------------------- cua（commands-and-config `/cua`）

export const CUA_RUNNING = '当前回合运行中，先 /esc 中断后再 /cua。'
export const CUA_UNAVAILABLE = 'cua 不可用。'
export const CUA_USAGE = '用法：/cua | /cua on|off | /cua system-input on|off | /cua danger-full-access on|off'
const CUA_LABELS: Record<CuaSwitch, string> = {
  enabled: 'cua',
  systemInput: 'system-input',
  dangerFullAccess: 'danger-full-access',
}
const onOff = (value: boolean): string => (value ? 'on' : 'off')
export const cuaStatus = (prefs: CuaSwitches): string =>
  (Object.keys(CUA_LABELS) as CuaSwitch[]).map(name => `${CUA_LABELS[name]}: ${onOff(prefs[name])}`).join('\n')
export const cuaValue = (name: CuaSwitch, value: boolean, saved: boolean): string =>
  `${CUA_LABELS[name]}: ${onOff(value)}${saved ? '' : '（偏好写入失败）'}`

export const INTERVAL_USAGE = '用法：/output-interval <秒>'
export const COMPACT_DONE = '上下文已压缩。'

export const NO_SKILLS = '没有可用的 skills。'
export const SKILLS_HEADER = '可用 skills：'

export const SHOW_TOOLS_USAGE = '用法：/show-tools <正则> <行数>'
export const SHOW_TOOLS_RESULT_USAGE = '用法：/show-tools-result <正则> <行数>'
export const SHOW_THINKING_USAGE = '用法：/show-thinking <on|off> [行数 [宽度]]'
export const SHOW_COMPACT_SUMMARY_USAGE = '用法：/show-compact-summary <行数>'
export const SHOW_SUBAGENT_USAGE = '用法：/show-subagent-result <on|off>'

export const newOk = (cwd: string): string => `已准备新会话，下一条会创建会话的输入将在 ${cwd} 新建。`
export const dirMissing = (path: string): string => `目录不存在：${path}`
export const resumeOk = (id: string): string => `已恢复会话 ${id}。`
export const resumeNotFound = (arg: string): string => `没有找到会话：${arg}。`
export const resumeOccupied = (id: string): string => `会话正被其他窗口或进程使用：${id}。`
export const resumeFailed = (reason: string): string => `恢复会话失败：${reason}。`
export const RESUME_INTERRUPTED_LINE = '当前回合已中断。'
export const modelValue = (provider: string, model: string): string => `model: ${provider}/${model}`
export const modelFailed = (reason: string): string => `模型切换失败：${reason}`
export const effortValue = (value: string): string => `effort: ${value}`
export const effortInvalid = (value: string): string => `effort 无效：${value}`
export const permissionValue = (value: string): string => `permission: ${value}`
export const permissionInvalid = (value: string): string => `permission 无效：${value}`
export const intervalValue = (sec: unknown): string => `输出间隔：${String(sec)}s`
export const statusNoSession = (cwd: string): string => `session: none\nnext: 下一条会创建会话的输入将在 ${cwd} 新建会话。`
export const statusCtx = (text: string): string => `ctx: ${text}`
export const showToolsValue = (source: string, n: number): string => `工具调用过滤：/${source}/，命令行最多 ${n} 行。`
export const showToolsResultValue = (source: string, n: number): string => `工具结果过滤：/${source}/，最多 ${n} 行。`
export const showThinkingValue = (enabled: boolean, n: number, width: number): string =>
  `思考：${enabled ? 'on' : 'off'}，最多 ${n} 行，每行 ${width} 字符。`
export const showCompactSummaryValue = (maxLines: number): string => `压缩摘要：最多 ${maxLines} 行。`
export const showSubagentValue = (on: boolean): string => `子 agent 结论：${on ? 'on' : 'off'}`

// ---------------------------------------------------------------- rewind / fork / tree（commands-and-config §3）

export const REWIND_HEADER = '可回退的消息：'
export const REWIND_EMPTY = '还没有可回退的消息。'
export const REWIND_MORE = '更早的消息用 /trees。'
export const REWIND_USAGE = '用法：/rewind <序号>；用 /rewind 查看列表。'
export const REWIND_RUNNING = '当前回合运行中，先 /esc 中断后再 /rewind。'
export const FIRST_MESSAGE = '不能回退到第一条消息之前。'
export const rewindNotFound = (n: string): string => `没有找到该消息：${n}。`
export const rewindOk = (id: string): string => `已回退到该消息之前。新会话 ${id}；原会话保留，可用 /resume 切回。`
export const rewindReplyOk = (id: string): string => `已回退到该回复之后。新会话 ${id}；原会话保留，可用 /resume 切回。`
/** 输入框编辑气泡的引导行：被回退消息的原文全文接在其后（raw 独立气泡；markdown 下空行分隔，原文不进代码块）。 */
export const REWIND_EDIT_LEAD = '已删除输入框内容（可复制编辑）：'
export const rewindFailed = (reason: string): string => `回退失败：${reason}。`

export const FORK_RUNNING = '回合运行中，无法分叉会话。'
export const forkOk = (id: string): string => `已分叉（${id}）——仍在原会话中。切换：/resume ${id}`
export const forkFailed = (reason: string): string => `分叉失败：${reason}。`

export const TREES_USAGE = '用法：/trees | /trees abs <起> <止> | /trees <起> <止>'
export const TREE_RUNNING = '当前回合运行中，先 /esc 中断后再 /tree。'
export const familyTooLarge = (count: number): string => `会话家族过大（${count} 个会话），暂无法显示。`
/** 范围与有效范围没有交集（完全越界）：/sessions 的 subject 是 'sessions'，/trees 是 '树行'。 */
export const nothingToDisplay = (subject: string, count: number): string =>
  `参数错误，无可显示内容，当前有效${subject}编号为0-${count - 1}。`
export const TREE_USAGE = '用法：/tree <行号>；用 /trees 查看树。'
export const treeNotFound = (n: string): string => `没有找到该行：${n}。`

export const treeHeader = (count: number): string => `会话树（${count} 个会话）：`
export const TREE_NO_BODY = '（无正文）'
export const TREE_CURRENT_MARK = '· 当前'
export const TREE_CURSOR = '◀'

/** 宿主缺少会话分叉接口（DSH < 0.2.3-alpha.4）：/rewind <n>、/tree、/fork 的执行错误。 */
export const UPGRADE_REQUIRED = '[错误] 请升级 DSH 后使用该命令。'

// ---------------------------------------------------------------- pending（commands-and-config §3）

export const PENDING_USAGE = '用法：/pending [add <消息内容> | list | remove <编号>]'
export const PENDING_NOT_RUNNING = '当前没有运行中的回合；/pending 在回合运行中排队。'
export const PENDING_EMPTY = '当前没有排队的消息。'
export const pendingNotFound = (no: number): string => `没有找到该排队消息：${no}。`
