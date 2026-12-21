// 核心命令目录（backend 合同 §1/§3）。每个条目是命令名 + 可选参数提示 + 一句说明。
// backend 可静态 import 做 `/` 联想/Tab 补全；这不是运行时接口：
// 不经过 ctx，不随窗口/配置变化，也不能据此执行或过滤输入。
//
// 与 commands.ts 的 handlers 一一对应（createCommands 启动时校验）；
// 顺序即 /help 顺序，仅供展示，不是语义。backend 展示时自行拼 `/`。
// 每个条目 Object.freeze；数组整体 freeze（只读数据合同）。

/** 命令目录条目（backend-contract §3：`{ name, usage?, description }`）。 */
export interface CatalogEntry {
  name: string
  usage?: string
  description: string
}

/** 核心自己执行的命令（与 commands.ts 的 handlers 一一对应）。 */
const CORE_COMMANDS: readonly CatalogEntry[] = Object.freeze([
  { name: 'help', description: '显示帮助' },
  { name: 'new', usage: '[路径]', description: '准备新会话' },
  { name: 'resume', usage: '<序号|id>', description: '恢复会话' },
  { name: 'sessions', usage: '[<数量>|<开始> <结束>]', description: '列出最近会话' },
  { name: 'status', description: '显示窗口和会话状态' },
  { name: 'model', usage: '[provider/model]', description: '查看/切换模型' },
  { name: 'models', description: '列出可用模型' },
  { name: 'effort', usage: '<effort>', description: '设置推理强度' },
  { name: 'permission', usage: '[名称]', description: '查看/切换权限' },
  { name: 'preset', usage: '[id|status]', description: '查看/切换 Agent preset' },
  { name: 'cua', usage: '[on|off | system-input on|off | danger-full-access on|off]', description: '查看/设置操作电脑（Computer Use）' },
  { name: 'esc', description: '中断/取消当前交互或回合' },
  { name: 'pending', usage: '[add <消息内容> | list | remove <编号>]', description: '回合运行中排队、查看、撤回排队消息' },
  { name: 'skills', description: '列出可用 skills' },
  { name: 'goal', usage: '...', description: '透传宿主 goal 命令' },
  { name: 'compact', description: '压缩上下文' },
  { name: 'rewind', usage: '[序号]', description: '回退到某条消息之前' },
  { name: 'fork', description: '分叉当前会话为副本' },
  { name: 'trees', usage: '[abs <起> <止>|<起> <止>]', description: '查看会话家族树' },
  { name: 'tree', usage: '<行号>', description: '回退到树上的某一行' },
  { name: 'output-interval', usage: '<秒>', description: '设置输出聚合间隔' },
  { name: 'show-tools', usage: '<正则> <行数>', description: '工具调用过滤/命令行行数' },
  { name: 'show-tools-result', usage: '<正则> <行数>', description: '工具结果过滤/行数' },
  { name: 'show-thinking', usage: '[on/off] [行数] [宽度]', description: '思考显示/行数/宽度' },
  { name: 'show-compact-summary', usage: '<行数>', description: '压缩摘要行数' },
  { name: 'show-subagent-result', usage: '[on/off]', description: '子 agent 结论显示' },
].map(command => Object.freeze(command)))

/** 由 backend 处理、核心没有 handler 的命令：核心只在 /help 与联想目录里列出，不路由、不执行。 */
const BACKEND_COMMANDS: readonly CatalogEntry[] = Object.freeze([
  { name: 'set-window-here', description: '把窗口固定到当前聊天' },
].map(command => Object.freeze(command)))

const COMMANDS: readonly CatalogEntry[] = Object.freeze([...CORE_COMMANDS, ...BACKEND_COMMANDS])

export { COMMANDS }
export { BACKEND_COMMANDS }
