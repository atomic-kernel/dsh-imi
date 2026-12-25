# 变更记录

记录 dsh-imi 的用户可见变更；格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循语义化版本。

## [0.3.0] - 2026-12-25

### 新增

- 操作电脑（DSH Computer Use，cua）：dsh-imi 启动时从安装的 DSH 引用 `dsh-web-app/cua.patch.yml` 的 provider
  分组并挂载（不复制进 bundle 层），模型由此获得 cua 工具；新增 `/cua` 管理三个独立开关——
  `/cua on|off`（总开关）、`/cua system-input on|off`（是否允许模型请求系统鼠标键盘）与 dsh web 同一条通路，
  经宿主 config editor 写进 profile `cordis.patch.yml` 的 `ui-cua` 行；`/cua danger-full-access on|off`
  （对 cua 不再询问）保存在 `~/.dsh-imi/cua.json`。cua 的确认以问卷形式转进 IM 且不会超时
  （provider 行 `approvalTimeoutMs: false`）；
  审批类问题不再显示 `/reply` 提示。仅支持 Windows / macOS。`danger-full-access` 开启后任何能驱动 bot 的
  人都能让模型不经确认操作电脑，生产环境务必填写 `allowedUsers`。
- 图片 / 文件支持（对标 dsh-web）：一条 IM 消息里的文字 + 图片 + 文件按原顺序成为一次输入（引用回复的媒体一并交给模型，
  引用文字以 `> ` 开头）；模型正文里的 `![](/abs/path)` 原位换成图片发回，`present` 交付的文件发回 IM；`/pending [add]`
  可带附件，`/pending list` 显示排队消息的图片、文件只列名字。语音 / 视频等不支持的类型按 backend 留一行占位或忽略。
  入站文件经 `~/.dsh-imi/inbound/<进程 uuid>/` 暂存后交给 DSH 附件库存档。已实现：telegram、feishu、qq、wechat、wecom、dingtalk、
  discord、slack、whatsapp。设计与平台限制见 `docs/design/media.md` 与各 backend README。
- `pwsh` 工具专用渲染：与 `bash` 同形——调用头是命令行（`description` 等其它参数不进调用头），结果拆成
  stdout/stderr，末尾状态行不占行数额度，`[exit code: 0]` 不显示。DSH 的 pwsh 渲染器本就是 bash 渲染器的
  twin，模型可见文本同形，所以两者共用一个模块，只差工具名与 markdown 多行命令的 fence 语言（`powershell`）。
  `/show-tools`、`/show-tools-result` 的正则按工具名匹配：只写了 `^bash` 的规则不会隐藏 pwsh。

### 变更

- README（中/英）环境段的 DSH 版本口径修正：`/pending` 依赖的 `ctx.agents.turnBoundaryOf` 实际自
  **DSH 0.2.2-alpha.2** 起提供（原文写 0.2.1-rc.2；0.2.1 全线并无此方法）；并按逐版本实测补全
  运行下限：DSH < 0.2.2-alpha.3 完全无法运行（≤ 0.2.1-alpha.1 插件因缺 `workingDirectory` 服务
  不加载；0.2.1-alpha.2 ~ 0.2.2-alpha.2 会话创建在 preset 挂载处失败，每条消息回「消息已丢弃」），
  0.2.2-alpha.3 ~ 0.2.3-alpha.3 可运行但缺分叉命令，≥ 0.2.3-alpha.4 全功能；验证版本更新为
  0.2.2-rc.5、0.3.0-rc.3 与 0.4.0-alpha.1。
- u 行回退（`/rewind <序号>`、`/tree` 的 u 行）的输入框编辑气泡改为「引导行 + 原文」：首行固定
  `已删除输入框内容（可复制编辑）：`，markdown 模式下与原文空行分隔（原文不进代码块）、plain 模式
  单换行；原文仍逐字发送、不做段落化改写。
- `/rewind <序号>`、`/tree`、`/fork` 创建新分支改走 DSH 宿主分叉接口（`data.fork` +
  `agents.createFromData`）。宿主缺少该接口（DSH < 0.2.3-alpha.4，如 0.2.2-rc.5）时这三条执行
  命令回 `[错误] 请升级 DSH 后使用该命令。`；`/rewind` 列表与 `/trees` 查看不受影响（旧宿主的
  live 日志读取按运行时探测回退 `snapshotEvents`，deprecated 例外仅此一处）。注：现实现（自拼
  seed 的低层路径）在 DSH ≥ 0.3.0-rc.4 上本就不可用（宿主已拒绝 seed 选项），本变更是修复。
  设计见 [fork-api-and-tree-cuts](docs/impl/fork-api-and-tree-cuts.md)。
- u 行切口改按「消息被领取之前」锚定（`agent/inbox/spliced` 领取事件簇的上方边界）：插话回退
  保留其前已完成的步骤（此前丢整轮）；本轮第一条消息仍丢整轮。a 行切口 = 所在步骤的
  `step/end`（保留整步的工具调用与结果）。
- `/trees` 新增压缩行：每次成功压缩显示一行（标记 `c`、预览取摘要首个非空行）、不占行号、
  不可回退，随其后（无后继随其前）紧邻的自有行显隐；a 行无正文时预览改工具名摘要（按调用
  顺序以「、」连接、重复保留）。
- 内部：live 日志读取改 `Session.readEvents()`（异步，非 deprecated）；删除
  `ctx.sessionProjections.snapshot()` 的 deprecated 回退（目标宿主都有 `getProjections`，
  行为不变）。
- Node.js 要求从 `>= 22` 改为 `^24.22.3 || >=26.13.1`（与 DSH 0.3.0-rc.4 相同）；开发依赖
  `@types/node` 升到 24。
- `~/.dsh-imi/` 下的偏好文件（`model.json`、`effort.json`、`permission.json`、`agent-preset.json`、
  `window.json`、`last-used.json`）改为原地覆盖，不再 temp + rename。Windows 下多个 bot 进程
  同时读写同一文件时，不再因 rename 覆盖一个被打开的目标而写入失败（与 dsh-tui 的
  `model.json` / `effort.json` 同法）。代价：进程在写入中途被杀、或多进程并发写交错时会留下
  损坏文件，读取时按缺失回退默认值，下一次成功写入即恢复。
- 构建合并到仓库根的 tsconfig：核心与全部 backend 由同一次 `tsc -p tsconfig.build.json`
  （继承根 `tsconfig.json`）按仓库目录镜像编译到 `dist/`。
  包入口随之从 `dist/index.js` 移到 `dist/src/index.js`，backend 的编译产物从源码旁的 `.js` 移到
  `dist/backends/<短名>/`（`main` / `exports` 已更新，经包导出使用的不受影响；直接 import
  `dist/` 内部路径的用法需要同步调整）。
- 发布包不再附带 backend 的 `.ts` 源码，只含编译产物；运行时文件与之前一致。
- 从包目录直接运行的脚本，路径相应变化（backend 的提示文案与各文档已同步）：
  - 登录与凭据检查脚本：`node backends/<短名>/login/<脚本>.js` 改为
    `node dist/backends/<短名>/login/<脚本>.js`。

### 移除

- 删除两个测试工具：`fake-tui`（本地假聊天服务器、终端客户端及其 backend）和 `fake-gateway`（模拟模型网关），
  以及只在手动开启时才运行的 L3 真实链路冒烟用例。核心的黑盒测试统一由 L4 承担（在进程内启动真实 DSH，
  `manual` backend 扮演 IM 侧、测试用的模型适配器扮演模型侧）；原先只在 L3 断言的两项——真实宿主下
  `/preset` 的回复、profile 的 preset-patch 行到达模型——已补进 `tests/l4/preset-roster.test.ts`。
- 随之而来的用户可见变化：
  - 插件自带的配置不再包含 `backend`（原先默认 `fake-tui`）。每个 backend 都需要平台账号，所以装好后必须先在
    profile 的 `cordis.patch.yml` 里写入一条 `id: dsh-imi` 配置（至少包含 `backend`），插件才能启动。
  - `scripts/setup-profile.mjs` 改为 `node scripts/setup-profile.mjs <profile-name> <backend> [--dry-run]`：
    第二个参数是 backend 短名；写入的配置只含 `backend` 与通用键，backend 专用键与凭据按该 backend 的 README 补充。
  - 内置 backend 短名不再包含 `fake-tui`；已有 profile 里的 `backend: fake-tui` 需要改成其它 backend。

### 修复

- 老版 DSH（0.2.0-rc.1、0.2.1-rc.5）上的两处显示问题：`/status` 的 model 与 effort 不再显示 `--`——老版的 agent 上
  没有 `model`，现在回退到本窗口保存的模型与思考深度设置（没有设置过时仍显示 `--`）；`/pending` 在宿主缺少它依赖的
  接口时回「请升级 DSH 后使用该命令」，此前回的是「当前没有运行中的回合」，容易误以为是时机问题。
  已知的版本差异见 [DSH 老版本兼容](docs/impl/dsh-version-compat.md)。
- DSH 0.2.0-rc.1 与 0.2.1-rc.5 上可以运行了（此前每条消息都回「消息已丢弃」或插件根本不加载）：插件不再把
  `workingDirectory` 列为必需服务（该服务自 DSH 0.2.1-alpha.2 才有，dsh-imi 对它本来就是可选访问）；老版 DSH 的
  官方 preset 声明要求宿主提供 `subagentModelSelection` 服务，而这一行只在 web-app bundle 里，dsh-imi 现在在注册
  这类声明之前按需在内存里补挂同一模块的一行（宿主已有官方行、或新版 DSH 的声明没有这个要求时不动，不留痕迹）。
  设计见 [subagent-model-selection-settings](docs/impl/subagent-model-selection-settings.md)。
- 自动压缩触发工具结果修剪时，IM 不再收到成批的 `[WARNING：非预期工具结果]`。DSH 修剪超大工具输出时，
  会给模型追加一版“替换副本”`tool/result`（正文缩短，沿用原来那次调用的 ID 与所属步骤）；这些副本此前被
  当成了迟到的工具结果。现在直接忽略。

### 内部

- `npm run typecheck:test` 恢复通过：补上 `tests/types/setup-profile.d.ts` 里 `resolveDshCommand` 的声明（加入该函数时漏了，
  类型检查一直报「没有导出的成员」）。L4 harness 增加只读的 `rows()`（宿主 loader 里的行）与测试 profile 开关
  `officialModelSelectionRow`，供 `tests/l4/host-rows.test.ts` 按 DSH 版本验证上面的按需补挂。
- L4 测试不依赖本机 dsh 的标准跑法：`scripts/install-dsh-temp.mjs <版本>`（省略版本装 `@latest`）把
  `@deepseek-ai/dsh@<版本>` 连同 pnpm 装进系统临时目录（版本一致即复用，`--force` 重装，`--env`
  输出可 eval 的环境变量），导出 `DSH_INSTALL_DIR` 与 PATH 前缀后跑 `npm run test:l4`；
  `scripts/setup-profile.mjs` 建 profile 改为执行 `DSH_INSTALL_DIR` 的包 bin（未设时仍用 PATH 的
  `dsh`，行为不变）。L4 的 `DSH_HOME`/`HOME` 本就指向临时目录。验收口径（数据隔离、dsh 来源、
  逐版本实测方法）见 `tests/l4/README.md` §0。
- backend 的测试不再编译：`npm run test:backends` 用 tsx 直接运行 `backends/*/tests/*.test.ts`
  的源码，类型检查由根 `tsconfig.json` 负责（`npm run typecheck:test`）；它覆盖全部源码（含测试），
  只做类型检查，也是编辑器使用的配置。`tsx` 是新增的开发依赖，不进入发布包。
- `npm run build` 会先清空 `dist/` 再编译。更新到本版本后，已有的检出请手动删除一次旧的就地
  编译产物 `backends/**/*.js`（它们不再被 `.gitignore` 忽略）。
- 核心、验收与 L4 的测试全部改为 TypeScript（`tests/**/*.test.ts`），与 backend 测试同一约定：由 tsx 直接运行源码
  （`npm run test:core`、`npm run test:l4`），类型检查由根 `tsconfig.json` 负责
  （`npm run typecheck:test` 现覆盖全部测试）。测试只检查不编译，不进 `dist/` 与发布包；
  核心 / L4 测试的运行时值仍取自 `dist/`（`npm test`、`npm run test:l4` 仍先构建）。
  `scripts/*.mjs` 保持 JavaScript。测试用例与断言零变化。
- TypeScript 的 `target` / `lib` 从 ES2023 升到 ES2024（Node 24 完整支持）。编译产物不变；
  ES2024 的类型（`Object.groupBy`、`Promise.withResolvers`、`Set` 新方法等）可在源码中直接使用。
- 源码允许 import `@deepseek-ai/*` 等 DSH 依赖，前提是 bare 包名在 `package.json` 的某个依赖段
  声明（`@deepseek-ai/dsh*` 走 `peerDependencies` 供宿主兼容门校验，测试用的走 `devDependencies`）。
  `foundation-imports` 的零导入源码扫描相应改为声明检查；本版本没有新增任何 DSH 导入。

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

[0.3.0]: https://github.com/atomic-kernel/dsh-imi/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/atomic-kernel/dsh-imi/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/atomic-kernel/dsh-imi/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/atomic-kernel/dsh-imi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/atomic-kernel/dsh-imi/releases/tag/v0.1.0
