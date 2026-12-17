# 变更记录

记录 dsh-imi 的用户可见变更；格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循语义化版本。

## [0.2.2] - 2026-12-17

### 新增

- 会话家族命令：`/rewind [序号]`（回退到某条消息之前）、`/fork`（分叉当前会话为副本）、
  `/trees`（查看会话家族树）、`/tree <行号>`（回退到树上的某一行）。回退 / 分叉都是复制历史
  创建新会话，原会话保留、可用 `/resume` 切回；回退时被回退的消息原样退回，便于修改后重发。
- `/show-thinking <on|off> [行数 [宽度]]` 新增第三个位置参数「宽度」：思考段每行最多 N 个
  字符，超出以 `...` 结尾；默认 80，设置持久化到 `~/.dsh-imi/window.json`。
- 内容型输入工具专用渲染：`write`、`edit`、`apply_patch`、`todo_write`、`subagent`、
  `send_message`、`create_goal`、`update_goal` 的渲染分为调用头 / 内容 / 结果文本三部分，
  输入内容按结果规则显示（默认 3 行，受 `/show-tools-result` 控制，宽度
  `toolResultsLineWidth`）；并入结果时调用头、内容与确认句合并为一条气泡，没并入时先发
  调用气泡（带 callId），结果到达后另起 `[工具结果]` 气泡。`todo_write` 清单按 dsh-tui
  待办面板的符号（`○ ` 待办、`● ` 进行中、`✓ ` 已完成）逐项列出。

- `/sessions` 每行新增会话名称（`session/title` → 首条用户消息 → cwd 目录名）；新增参数形式
  `/sessions <数量>`（`-1` 全部）与 `/sessions <开始> <结束>`。

- 输出聚合（`/output-interval` > 0）下，B 完整块进入 FIFO 后到 flush 前仍并入
  对应的工具结果，A 已有工具段的结果同样回填：聚合气泡中 B 完整呈现调用与
  结果（不再因工具窗口到期拆成「调用头 + callId」与独立结果 C 两条）；新工具
  调用只在 A 处于工具窗口时并入（A 进入 FIFO 后建独立 B，输出块顺序与事件
  到达顺序一致）；独立结果 C 只在对应块已随 flush 发送后出现。

- 新增 `/pending [add <消息内容> | list | remove <编号>]`：回合运行中把一条消息排到当前回合之后
  （对应 dsh-tui 的 Tab），`/pending list` 查看排队消息，`/pending remove <编号>` 撤回。排队的消息是
  普通用户消息：开计数格、当前回合结束后逐条拉起新回合并发 `[排队消息] 已拉起新回合`；但它不触发
  临时零间隔，当前回合的输出仍按配置间隔聚合。门禁是「存在开放回合」——空闲、无会话、压缩中、
  回合间隙都拒绝；依赖 `ctx.agents.turnBoundaryOf`（DSH 0.2.1-rc.2 起提供），缺失时恒拒绝。

### 变更

- 工具失败标记改为 `[工具执行失败]`（markdown `**工具执行失败**`），对所有工具生效；
  内容型输入工具失败时不显示内容，错误文本为 `name: code — reason` 加宿主正文，占行数额度。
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
- `/sessions` 的序号与 `/resume <序号>` 从 1 起改为从 0 起；`/resume <序号>` 可寻址全部会话，
  不再限于最近 10 个；数字参数可带 `+` 号（`/show-*` 同样）。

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
- `/trees` 的窗口参数、markdown 代码块与 0 起编号的实现设计见
  [docs/impl/trees-and-zero-based-numbering.md](docs/impl/trees-and-zero-based-numbering.md)。
- 命令名分隔符放宽为任意空白字符的实现设计见
  [docs/impl/command-whitespace-separator.md](docs/impl/command-whitespace-separator.md)。
- bash 调用头单行内联、思考头标注行数与思考宽度默认 80 的实现设计见
  [docs/impl/render-bash-inline-and-thinking-header.md](docs/impl/render-bash-inline-and-thinking-header.md)。
- 会话家族与分支的纯逻辑（家族计算、切口、树的缝合与窗口化渲染）落在 `src/session/family.ts`
  （切口算法自 dsh-tui sessionTree 移植，零 DSH import），controller 只负责快照与持久化读取；
  `/sessions` 的名称消化落在 `src/session/title.ts`。
- 文档：新增 README.en.md、`docs/requirements/tools/` 一工具一文件的渲染需求（16 个工具）与
  `docs/research/dsh-tui-tree-fork-rewind.md`；DSH 兼容版本标注更新为 0.3.0-rc.3（L4 全量在
  0.3.0-rc.3 与 0.2.2-rc.5 两个版本上均 125/125 通过；文档行为结论仍按 0.2.2-rc.5 复核无变化）。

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

[0.2.2]: https://github.com/atomic-kernel/dsh-imi/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/atomic-kernel/dsh-imi/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/atomic-kernel/dsh-imi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/atomic-kernel/dsh-imi/releases/tag/v0.1.0
