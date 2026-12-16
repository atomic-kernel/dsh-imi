# 变更记录

记录 dsh-imi 的用户可见变更；格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循语义化版本。

## [Unreleased]

### 新增

- `/show-thinking <on|off> [行数 [宽度]]` 新增第三个位置参数「宽度」：思考段每行最多 N 个
  字符，超出以 `...` 结尾；默认 80，设置持久化到 `~/.dsh-imi/window.json`。
- 内容型输入工具专用渲染：`write`、`edit`、`apply_patch`、`todo_write`、`subagent`、
  `send_message`、`create_goal`、`update_goal` 的渲染分为调用头 / 内容 / 结果文本三部分，
  输入内容按结果规则显示（默认 3 行，受 `/show-tools-result` 控制，宽度
  `toolResultsLineWidth`）；并入结果时调用头、内容与确认句合并为一条气泡，没并入时先发
  调用气泡（带 callId），结果到达后另起 `[工具结果]` 气泡。`todo_write` 清单按 dsh-tui
  待办面板的符号（`○ ` 待办、`● ` 进行中、`✓ ` 已完成）逐项列出。

- `/sessions` 每行新增会话名称（对齐 dsh-tui 的标题获取方式：`session/title` 事件
  最后一条生效优先，缺失回退首条用户消息、cwd 目录名；超长截断 50 字符）；新增
  参数形式 `/sessions <数量>`（`-1` 全部）与 `/sessions <开始> <结束>`（编号窗口，
  参数规则与从 0 起的编号见「变更」）；序号是全局排序坐标，`/resume` 使用同一套编号。

- 输出聚合（`/output-interval` > 0）下，B 完整块进入 FIFO 后到 flush 前仍并入
  对应的工具结果，A 已有工具段的结果同样回填：聚合气泡中 B 完整呈现调用与
  结果（不再因工具窗口到期拆成「调用头 + callId」与独立结果 C 两条）；新工具
  调用只在 A 处于工具窗口时并入（A 进入 FIFO 后建独立 B，输出块顺序与事件
  到达顺序一致）；独立结果 C 只在对应块已随 flush 发送后出现。

### 变更

- 工具失败标记改为 `[工具执行失败]`（markdown `**工具执行失败**`），对所有工具生效；
  内容型输入工具失败时不再显示内容，错误文本为 `name: code — reason` 加宿主正文，占行数额度。
- 非预期工具调用不再受 `/show-tools-result` 正则影响（行数仍取其行数）。
- `apply_patch` 按补丁顺序显示文件行与修改行；`todo_write` 并入成功时调用头显示宿主确认句；
  `write` / `edit` 在结果未到达时显示参数内容，新建文件的 `write` 显示写入内容。
- 未结束工具调用：调用气泡已发出时另起一条警告；调用段已并入助手正文时用警告替换该段。
- 异步通知 N（`[任务]` / `[子 agent]` 等）在 markdown 模式下用 ` ```text ` 包裹正文；
  `[子 agent]` 结论因此按原文显示，不再当 markdown 排版。
- 思考段每行宽度改由 `/show-thinking` 的宽度参数控制（默认 80）；配置键
  `textResultsLineWidth` 只作用于正文。
- 思考头标注行数：没有省略时是 `思考（共N行）`，因 `/show-thinking` 行数限制省略时是
  `思考（共N行，仅显示前M行）`；思考末尾不再追加 `...`，思考首尾的空白行不再显示。
- markdown 模式下，`/show-tools` 行数为 1 时多行 bash 命令只显示第一行
  （`**bash**(`第一行`)`），不再追加 `...`；plain 模式不变。

- `/show-*` 修改对待发送（已入 FIFO、尚未发送）块的生效时机改为实现定义：A/B 在
  flush 时取当前设置（聚合等待期修改会改变待发内容）；C/E/N/回合结束提示创建时即
  定稿，不受影响。生效 interval == 0 时对外行为完全不变。
- `/tree-list` 改名为 `/trees`，不保留旧名（输入 `/tree-list` 按普通文本处理）；用法改为
  `/trees [abs <起> <止>|<起> <止>]`：无参数为当前行上下各 10 行；`abs` 用输出里的行号
  （`-1` 表示到结尾），不带 `abs` 为相对当前行的偏移（正负号可省略）；起止颠倒回用法
  错误；范围与树有交集时收拢到首末行，完全没有交集时回
  `参数错误，无可显示内容，当前有效树行编号为0-<N-1>。`。
- markdown 模式下，`/trees` 的整棵树（含首行标题）改为放进一个 `text` 代码块发送，
  保留换行和缩进；plain 模式不变。
- 编号从 0 起：`/sessions` 的序号、`/trees` 的行号、`/rewind` 列表的序号都从 0 开始；
  `/resume`、`/tree`、`/rewind` 的参数使用对应输出里的编号。
- `/sessions <数量>` 接受 `0`（列出 0 个）；`/sessions <开始> <结束>` 的两端是 `/sessions`
  输出里的编号或 `-1`（无穷大），要求 `<结束>` 不小于 `<开始>`，否则用法错误；
  有交集时两端各自收拢到首末会话，完全没有交集时回
  `参数错误，无可显示内容，当前有效sessions编号为0-<N-1>。`。
- 数字参数里的 `+` 号可省略也可写出：`/trees +3 +5`、`/sessions +3`、`/tree +3`、
  `/rewind +3`、`/resume +1` 都合法；`/show-*` 的行数与宽度同样可以带 `+` 号
  （如 `/show-tools foo +5`）。

### 修复

- `/show-tools`、`/show-tools-result`、`/show-thinking`、`/show-compact-summary`
  的行数参数补安全整数守卫：超出 JS 安全整数范围（±2^53）的失真输入
  （如 `999999999999999999999` → `1e21`）此前会被静默接受为行数，现回
  用法错误并保持旧设置（`-1` 已覆盖不限制语义）。
- 命令名后的分隔符放宽为任意空白字符，修复部分客户端联想补全后命令被当成普通消息的
  问题；`/goal` 带非 ASCII 空白时不再回“命令执行失败”。

### 内部

- 工具渲染拆分为 `src/output/tools/` 一工具一文件（既有工具原样搬迁，内容型工具经
  `defineContentTool` 适配）；设计见 [docs/impl/tool-renderers.md](docs/impl/tool-renderers.md)。
- 思考宽度、N 包裹、`todo_write` / `apply_patch` 渲染的实现设计见
  [docs/impl/thinking-width-and-tool-rendering.md](docs/impl/thinking-width-and-tool-rendering.md)。
- OutputFifo 改存结构化块数据，块文本在 flush 时定稿生成；设计见
  [docs/impl/fifo-restructure.md](docs/impl/fifo-restructure.md)，0 间隔构造性等价
  由 16 行验收用例逐条锚定。
- `/sessions` 名称消化与参数化窗口的实现设计见
  [docs/impl/sessions-name-window.md](docs/impl/sessions-name-window.md)
  （`recentSessions` 全量排序成为全局坐标基座，`/resume` 序号路径与名称消化解耦）。
- `/trees` 改名、markdown 代码块与从 0 起编号的实现设计见
  [docs/impl/trees-and-zero-based-numbering.md](docs/impl/trees-and-zero-based-numbering.md)。
- 命令名分隔符放宽为任意空白字符的实现设计见
  [docs/impl/command-whitespace-separator.md](docs/impl/command-whitespace-separator.md)。
- bash 调用头单行内联、思考头标注行数与思考宽度默认 80 的实现设计见
  [docs/impl/render-bash-inline-and-thinking-header.md](docs/impl/render-bash-inline-and-thinking-header.md)。

## [0.2.1] - 2026-12-14

### 变更

- 兼容 DSH 0.2.2-rc.5 与 0.3.0-rc.1 两个版本：`sessionProjections` 消费改为按方法
  feature-detect（`getProjections` 优先，0.2.2-rc.5 回落 `snapshot`）。
- agent preset 官方声明改为启动时从宿主 DSH 安装运行时读取
  （`@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`），不再携带离线生成的静态声明
  数据——升级或切换 DSH 版本无需重新发布 dsh-imi；`yaml` 成为运行时依赖。

### 修复

- 静态 preset 声明与 DSH 版本错配导致默认配置建不了会话（首条消息只回
  `[INFO] 消息已丢弃。`）的问题从根上消除。

## [0.2.0] - 2026-12-14

### 新增

- backend：企业微信（`wecom`）、钉钉（`dingtalk`）、Discord（`discord`）、Slack（`slack`）、
  WhatsApp（`whatsapp`），以及仅测试用的 `manual`。
- 窗口固定：输出点固定在启动后首条有效输入所在的聊天，之后仅 `/set-window-here`
  （backend 自有命令）可切换；其它聊天的输入静默忽略。
- 输出：回合结束提示（`turn/end` 非 `completed`）、压缩块 K 实时输出与
  `/show-compact-summary <行数>`（取代 `/show-compact`）、非预期工具事件的 `[WARNING]`
  提示、工具调用 `callId` 标注。
- 状态：`running → idle` 时撤回尚未被领取的输入；状态判定以未结算消息计数为准。
- `/show-thinking [on/off] [行数]` 支持指定行数。
- 包导出新增 `@deepseek-harness-imi/dsh-imi/command-catalog`。

### 变更

- 核心改为 TypeScript：入口与导出从 `src/*.mjs` 改为 `dist/*.js`（`main` / `exports`
  已更新；直接 import 内部路径的用法需改为包导出）。
- 核心架构改为单一事件队列 + 单串行处理循环 + 独立 send actor；审批/问卷交互事件化，
  提示投递失败按 fail-closed 处理。
- 对齐 DSH 0.3.0-rc.1：`sessionProjections.getProjections()` 取代已废弃的 `snapshot()`；
  agent preset 声明按新版重新生成。
- 飞书 SDK `@larksuiteoapi/node-sdk` 改为 devDependency：它的传递依赖 `protobufjs` 带
  install script，会让 DSH 的 pnpm 拒绝 `dsh plugin add`。npm 安装后使用飞书 backend 需按
  [飞书文档](backends/feishu/docs/README.md)手动安装到包目录；源码安装不受影响。

### 修复

- Discord backend 接受宿主注入的可调用 `ctx.logger`（之前按 `typeof === 'object'`
  判断会拒绝启动）。
- `setup-profile` 在仓库没有 `dist/` 时提前给出构建提示，而不是在 `--dump-config`
  深处报错。

## [0.1.0] - 2026-12-08

- 首个 npm 版本：核心（窗口/会话、输入、交互、输出流控、agent preset）与
  fake-tui / QQ / 微信 / Telegram / 飞书 backend。

[0.2.0]: https://github.com/atomic-kernel/dsh-imi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/atomic-kernel/dsh-imi/releases/tag/v0.1.0
