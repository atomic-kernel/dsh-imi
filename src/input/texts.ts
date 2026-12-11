// input 固定文案（design §11）。全部为用户可见文本；不在此解析参数或改状态。

import { COMMANDS, type CatalogEntry } from "./command-catalog.js"

// /help 的命令名、参数提示与说明全部来自命令目录，避免与 backend 联想清单漂移。
function helpLine({ name, usage, description }: CatalogEntry): string {
  return `/${name}${usage === undefined ? '' : ` ${usage}`} — ${description}`
}

export const HELP = [
  '可用命令：',
  ...COMMANDS.map(helpLine),
].join('\n')

export const ERROR_COMMAND = '[错误] 命令执行失败。'
export const ESC_INTERRUPTED = '[已中断] 当前回合已停止。'
export const ESC_COMPACT_CANCELLED = '[已取消] 压缩已停止。'

export const NEW_RUNNING = '当前回合运行中，先 /esc 中断后再 /new。'
export const COMPACT_RUNNING = '当前回合运行中，先 /esc 中断后再 /compact。'
export const COMPACT_GATE = '压缩进行中，先 /esc 取消压缩。'
export const COMPACT_NO_SESSION = '请先发一条普通消息创建会话。'

export const RESUME_USAGE = '用法：/resume <序号|id>；用 /sessions 查看列表。'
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

export const INTERVAL_USAGE = '用法：/output-interval <秒>'
export const COMPACT_DONE = '上下文已压缩。'

export const NO_SKILLS = '没有可用的 skills。'
export const SKILLS_HEADER = '可用 skills：'

export const SHOW_TOOLS_USAGE = '用法：/show-tools <正则> <行数>'
export const SHOW_TOOLS_RESULT_USAGE = '用法：/show-tools-result <正则> <行数>'
export const SHOW_THINKING_USAGE = '用法：/show-thinking <on|off> [行数]'
export const SHOW_COMPACT_USAGE = '用法：/show-compact <on|off>'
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
export const skillFail = (reason: string): string => `[错误] skill 执行失败：${reason}`
export const statusNoSession = (cwd: string): string => `session: none\nnext: 下一条会创建会话的输入将在 ${cwd} 新建会话。`
export const statusCtx = (text: string): string => `ctx: ${text}`
export const showToolsValue = (source: string, n: number): string => `工具调用过滤：/${source}/，命令行最多 ${n} 行。`
export const showToolsResultValue = (source: string, n: number): string => `工具结果过滤：/${source}/，最多 ${n} 行。`
export const showThinkingValue = (enabled: boolean, n: number): string => `思考：${enabled ? 'on' : 'off'}，最多 ${n} 行。`
export const showCompactValue = (on: boolean): string => `压缩摘要：${on ? 'on' : 'off'}`
export const showSubagentValue = (on: boolean): string => `子 agent 结论：${on ? 'on' : 'off'}`
