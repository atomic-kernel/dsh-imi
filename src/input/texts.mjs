// input 固定文案（design §11）。全部为用户可见文本；不在此解析参数或改状态。

export const HELP = [
  '可用命令：',
  '/help — 显示帮助',
  '/new [路径] — 准备新会话',
  '/resume <序号|id> — 恢复会话',
  '/sessions — 列出最近会话',
  '/status — 显示窗口和会话状态',
  '/model [provider/model] — 查看/切换模型',
  '/models — 列出可用模型',
  '/effort <effort> — 设置推理强度',
  '/permission [名称] — 查看/切换权限',
  '/preset [id|status] — 查看/切换 Agent preset',
  '/esc — 中断/取消当前交互或回合',
  '/skills — 列出可用 skills',
  '/goal ... — 透传宿主 goal 命令',
  '/compact — 压缩上下文',
  '/output-interval <秒> — 设置输出聚合间隔',
  '/show-tools <正则> <行数> — 工具调用过滤/命令行行数',
  '/show-tools-result <正则> <行数> — 工具结果过滤/行数',
  '/show-thinking [on/off] <行数> — 思考显示/行数',
  '/show-compact [on/off] — 压缩摘要块显示',
  '/show-subagent-result [on/off] — 子 agent 结论显示',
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
export const modelLine = (provider, model, name, current) =>
  `${current ? '*' : ' '} ${provider}/${model}${name && name !== model ? ` — ${name}` : ''}`

export const PRESET_RUNNING = '当前回合运行中，先 /esc 中断后再 /preset。'
export const PRESET_UNAVAILABLE = 'agent presets 不可用。'
export const PRESET_NONE = '没有可用的 presets。'
export const PRESET_HEADER = '可用 presets：'
export const presetCurrent = id => `preset: ${id ?? '--'}`
export const presetLine = (id, current, broken) =>
  `${id === current ? '*' : ' '} ${id}${broken ? '（不可用）' : ''}`
export const presetNotFound = id => `没有找到 preset：${id}。`
export const presetBroken = (id, reason) => `preset 不可用：${id}。${reason ? `\n${reason}` : ''}`
export const presetSame = id => `当前已经是 preset：${id}。`
export const presetSameSaveFailed = id => `当前已经是 preset：${id}，但默认偏好写入失败。`
export const presetSwitched = id => `已切换 preset：${id}。`
export const presetSaved = id => `已保存 preset：${id}，下一次新会话生效。`
export const presetSaveFailed = id => `preset 未保存：${id}（偏好写入失败）。`
export const presetLocked = (current, id) =>
  `当前会话已开始，preset 已锁定（当前：${current ?? '--'}）；已保存为下一次新会话默认：${id}。`
export const presetLockedSaveFailed = current =>
  `当前会话已开始，preset 已锁定（当前：${current ?? '--'}）；默认偏好写入失败。`
export const presetSwitchedSaveFailed = id => `已切换 preset：${id}，但默认偏好写入失败。`
export const presetFailed = reason => `preset 切换失败：${reason}。`

export const INTERVAL_USAGE = '用法：/output-interval <秒>'
export const COMPACT_DONE = '上下文已压缩。'

export const NO_SKILLS = '没有可用的 skills。'
export const SKILLS_HEADER = '可用 skills：'

export const SHOW_TOOLS_USAGE = '用法：/show-tools <正则> <行数>'
export const SHOW_TOOLS_RESULT_USAGE = '用法：/show-tools-result <正则> <行数>'
export const SHOW_THINKING_USAGE = '用法：/show-thinking <on|off> <行数>'
export const SHOW_COMPACT_USAGE = '用法：/show-compact <on|off>'
export const SHOW_SUBAGENT_USAGE = '用法：/show-subagent-result <on|off>'

export const newOk = cwd => `已准备新会话，下一条会创建会话的输入将在 ${cwd} 新建。`
export const dirMissing = path => `目录不存在：${path}`
export const resumeOk = id => `已恢复会话 ${id}。`
export const resumeNotFound = arg => `没有找到会话：${arg}。`
export const resumeOccupied = id => `会话正被其他窗口或进程使用：${id}。`
export const resumeFailed = reason => `恢复会话失败：${reason}。`
export const RESUME_INTERRUPTED_LINE = '当前回合已中断。'
export const modelValue = (provider, model) => `model: ${provider}/${model}`
export const modelFailed = reason => `模型切换失败：${reason}`
export const effortValue = value => `effort: ${value}`
export const effortInvalid = value => `effort 无效：${value}`
export const permissionValue = value => `permission: ${value}`
export const permissionInvalid = value => `permission 无效：${value}`
export const intervalValue = sec => `输出间隔：${String(sec)}s`
export const skillFail = reason => `[错误] skill 执行失败：${reason}`
export const statusNoSession = cwd => `session: none\nnext: 下一条会创建会话的输入将在 ${cwd} 新建会话。`
export const statusCtx = text => `ctx: ${text}`
export const showToolsValue = (source, n) => `工具调用过滤：/${source}/，命令行最多 ${n} 行。`
export const showToolsResultValue = (source, n) => `工具结果过滤：/${source}/，最多 ${n} 行。`
export const showThinkingValue = (enabled, n) => `思考：${enabled ? 'on' : 'off'}，最多 ${n} 行。`
export const showCompactValue = on => `压缩摘要：${on ? 'on' : 'off'}`
export const showSubagentValue = on => `子 agent 结论：${on ? 'on' : 'off'}`
