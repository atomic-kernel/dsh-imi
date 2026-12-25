# 命令与配置

> 本文只写用户可用的命令、running 时的行为、配置键和偏好语义。
> 输入分流、插话、`/esc` 见 [输入、插话与 `/esc`](input-turn-control.md)。

## 1. 命令表

```text
/help
/new [路径]
/resume <序号|id>
/sessions [<数量>|<开始> <结束>]
/status
/model [provider/model]
/models
/effort <effort>
/permission [名称]
/preset [id|status]
/cua [on|off | system-input on|off | danger-full-access on|off]
/esc
/pending [add <消息内容> | list | remove <编号>]
/skills
/goal ...
/compact
/rewind [序号]
/fork
/trees [abs <起> <止>|<起> <止>]
/tree <行号>
/output-interval <秒>
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] [行数 [宽度]]
/show-compact-summary <行数>
/show-subagent-result [on/off]
/set-window-here
```

- `/stop`、`/cancel`、`/whoami` 已删除；`/tree-list` 已改名为 `/trees`，不保留旧名，输入旧名按普通文本处理。
- `/rewind`、`/fork`、`/tree`、`/trees` 管理会话家族（rewind/fork 产生的分支）；家族与分支语义见 [窗口与会话](window-and-sessions.md) §5.5。`/trees` 只读查看；`/tree` 只做回退；分支切换走 `/resume`。
- `/set-window-here` 是唯一由 backend 处理的命令（不是核心命令）：`/help` 列出它，但核心不执行；在哪个聊天发送就把窗口固定到哪里并回 `[窗口] 已固定在此处。`；详见 [消息与输入](messages-and-output.md) §1 与本文 §3。
- `/cua` 管理操作电脑（DSH Computer Use）的三个开关；只切换 dsh-imi 自己挂载的 cua，详见本文 `/cua` 一节。
- 一次用户气泡最多处理一条核心命令；核心命令本身不作为 agent user message（唯一例外：`/pending [add] <消息内容>` 产生一条普通用户消息，见 `/pending`）。
- 命令名语法：`/` + 小写字母开头、可含小写字母/数字/`_`/`-`，后面必须是空白或结束。空白指任意空白字符，不限于普通空格：部分客户端在联想补全命令后会插入 `U+2005` 之类的空白，`/trees` 后跟它仍识别为 `/trees`。紧跟命令名的空白不计入参数；需要拆分多个参数的命令，参数之间也按任意空白字符分隔。问卷等待时的 `/reply` 同样适用。
- 斜杠输入只查核心命令；命中即执行，未命中时按普通文本处理：running 时是插话，空闲时是 followup。
- 前导空白后的 `/status` 不是命令；引用/正文以 `>` 开头也不是命令。
- 编号从 0 起：dsh-imi 输出里供用户引用的编号一律从 0 开始，包括 `/sessions` 的序号、`/trees` 的行号、`/rewind` 列表的序号和 `/pending` 的编号。用编号做参数的命令分别使用对应输出里的编号：`/resume` 用 `/sessions` 的序号，`/tree` 用 `/trees` 的行号，`/rewind` 用 `/rewind` 列表的序号，`/pending remove` 用 `/pending list` 输出的编号。问卷的选项序号不在此列（见 [审批与问卷](interactions.md)）。
- 数字参数分两类：
  - **自然数**（表示数量或绝对位置）：`0`、`1`、`2`…，写法可以带 `+` 号（`+5` 与 `5` 相同）；`-1` 是特殊值，表示无穷大（数量不限，或到结尾）。例如 `/show-*` 的行数、`/sessions <数量>`、`/sessions <开始> <结束>`、`/trees abs <起> <止>`。编号类参数（`/resume <序号>`、`/tree <行号>`、`/rewind <序号>`、`/pending remove <编号>`）只接受自然数，不接受 `-1`；其它不接受 `-1` 的参数（如 `/show-thinking` 的宽度）以各自命令的说明为准。
  - **相对数字**（相对当前位置的偏移）：任意整数，正负号可省略；`-1` 是普通数字。目前只有 `/trees <起> <止>`。
  - 成对的范围参数（`<起> <止>`、`<开始> <结束>`）都按原值要求后者不小于前者（自然数里的 `-1` 视为无穷大），不满足回用法错误，不自动互换。
  - 范围与当前有效范围有交集时，两端各自收拢到有效范围内：低于开头取开头，高于结尾取结尾。
  - 范围与当前有效范围完全没有交集时（起点在末尾之后，或终点在开头之前），回 `参数错误，无可显示内容，当前有效<对象>编号为0-<N-1>。`，不显示任何行。`<对象>` 在 `/sessions` 中是 `sessions`，在 `/trees` 中是 `树行`。
- 等待审批/问卷时，除 `/esc` 外的命令无效，不执行，也不当普通消息（例外：`/set-window-here` 由 backend 处理，模态期间同样有效）；问卷等待时还接受选项序号和 `/reply <自定义回答>`，其它输入回指导气泡。
- 无参数命令（`/help`、`/skills`、`/status`、`/esc`、`/compact`、`/fork`）忽略多余参数（`/pending list` 子命令同此）；
  带参数命令按各自规则解析。`/set-window-here` 例外：带参数/多余文字时**不是**命令，
  按普通输入处理（不忽略参数）。
- `/reply` 不是核心命令：只在问卷等待时作为自定义回答语法；问卷之外，审批等待时按无效审批答案处理，其它场景按普通斜杠输入处理（只查核心命令）。

## 2. running gate

| 命令 | agent 运行中 | 说明 |
|---|---|---|
| `/help` | 允许 | 实时输出 |
| `/new` | **拒绝** | 不停止旧 turn；先 `/esc` |
| `/resume` | 允许，先中断旧 turn | 校验失败保留当前会话；实际切换时加载失败不回退 |
| `/sessions` | 允许 | 实时输出 |
| `/status` | 允许 | 实时输出 |
| `/model` | **拒绝** | 运行中不切换模型 |
| `/models` | 允许 | 只读，实时列出目录 |
| `/effort` | 允许 | 下一步生效 |
| `/permission` | 允许 | 立即生效 |
| `/preset` | **拒绝** | 运行中不能切换；先 `/esc`；已经开始的会话只保存下一次默认 |
| `/cua` | **拒绝** | 运行中不改 cua 开关（关掉会当场撤回模型正在用的工具）；先 `/esc` |
| `/esc` | 允许 | 分层中断，见 input-turn-control |
| `/pending` | **仅回合运行中可用** | 门禁是“存在开放回合”，比“运行中”更严：空闲、无会话、idle 手动压缩中、turn 间隙都拒绝；见 `/pending` |
| `/skills` | 允许 | 实时输出；不需要会话 |
| `/goal` | 按宿主命令 | 无会话时建会话后投递 |
| `/compact` | **拒绝** | 运行中不压缩 |
| `/rewind` | **拒绝** | 回退复制日志并切换，需先 `/esc`（与 dsh-tui 的自动取消不同，见定义记录） |
| `/fork` | **拒绝** | 复制整个日志需空闲 |
| `/trees` | 允许 | 只读展示 |
| `/tree` | **拒绝** | 同 `/rewind`：回退创建新分支需空闲 |
| `/output-interval` | 允许 | 实时命令；切换模式可能立即发送 |
| `/show-*` | 允许 | 影响之后渲染的内容 |
| `/show-compact-summary` | 允许 | 控制压缩结束气泡 `K_end` 保留的摘要行数；窗口级 |
| `/show-subagent-result` | 允许 | 控制子 agent 结论通知；窗口级 |
| `/set-window-here` | 允许 | backend 命令，不进 core；固定/切换输出窗口，模态期间同样有效 |
| 未注册 `/xxx` | 不是核心命令，按普通消息 | 不报“未知命令” |

- 核心命令优先于插话。核心命令被拒绝时回错误，不退化成插话。
- 等待审批/问卷时，上表命令不适用：审批只接受 `允许`/`拒绝` 和 `/esc`；问卷只接受选项序号、`/reply <自定义回答>` 和 `/esc`（例外：`/set-window-here` 由 backend 处理，模态期间同样有效，见 §3）。
- idle 手动压缩进行中：`/new`、`/resume`、`/goal`、`/compact`、`/preset`、`/cua`、`/rewind`、`/fork`、`/tree` 都拒绝，回 `压缩进行中，先 /esc 取消压缩。`；不取消压缩、不等待 `compaction/end`；`/trees` 只读，压缩中可用；`/pending` 在 idle 压缩中同样拒绝（没有开放回合），回它自己的门禁文案。`/esc` 取消压缩后该 gate 立即清除，不等 end；迟到的 end 忽略。
- `/resume` 目标=当前会话时不中断、不 reset；上表的“先中断旧 turn”只适用于实际切换。校验失败保留当前会话；实际切换时先 abort、释放旧会话，再加载目标；加载失败不回退旧会话。

## 3. 各命令

- 命令回复：dsh-imi 生成的多行列表（`/help`、`/status`、`/sessions`、`/models`、`/skills`、`/preset`、`/cua`、`/rewind` 列表、`/pending list`）在 markdown 下用空行连接；宿主透传的 `result.text`（`/goal`、`/compact`）原样显示，不做段落化或改写。例外：`/trees` 的树文本在 markdown 下整体放进一个 `text` 代码块，见 `/trees`。

### `/help`

- 输出固定格式：

```text
可用命令：
/help — 显示帮助
/new [路径] — 准备新会话
/resume <序号|id> — 恢复会话
/sessions [<数量>|<开始> <结束>] — 列出最近会话
/status — 显示窗口和会话状态
/model [provider/model] — 查看/切换模型
/models — 列出可用模型
/effort <effort> — 设置推理强度
/permission [名称] — 查看/切换权限
/preset [id|status] — 查看/切换 Agent preset
/cua [on|off | system-input on|off | danger-full-access on|off] — 查看/设置操作电脑（Computer Use）
/esc — 中断/取消当前交互或回合
/pending [add <消息内容> | list | remove <编号>] — 回合运行中排队、查看、撤回排队消息
/skills — 列出可用 skills
/goal ... — 透传宿主 goal 命令
/compact — 压缩上下文
/rewind [序号] — 回退到某条消息之前
/fork — 分叉当前会话为副本
/trees [abs <起> <止>|<起> <止>] — 查看会话家族树
/tree <行号> — 回退到树上的某一行
/output-interval <秒> — 设置输出聚合间隔
/show-tools <正则> <行数> — 工具调用过滤/命令行行数
/show-tools-result <正则> <行数> — 工具结果过滤/行数
/show-thinking [on/off] [行数] [宽度] — 思考显示/行数/宽度
/show-compact-summary <行数> — 压缩摘要行数
/show-subagent-result [on/off] — 子 agent 结论显示
```

- 帮助内容按实时命令发送，不带 footer；不做额外装饰。
- `/set-window-here` 是 backend 命令：`/help` 列出它，但核心不执行。

### `/skills`

- 无参数，忽略多余参数；列出 user-invocable skills。只是目录信息，不承担调用。
- 不需要会话；运行中允许；实时输出，不带 footer。
- 格式：

```text
可用 skills：
<name> — <description>
```

- 没有 description 时只显示 `<name>`；没有 user-invocable skill 时回 `没有可用的 skills。`
- 不列核心命令；命令列表见 `/help`。

### `/new [路径]`

- 运行中回 `当前回合运行中，先 /esc 中断后再 /new。`
- idle 手动压缩进行中回 `压缩进行中，先 /esc 取消压缩。`
- 路径不存在时递归创建（`mkdir -p`）；创建失败或目标不是目录回 `目录不存在：<路径>`。开头 `~` / `~/` 展开到 home。
- 成功回 `已准备新会话，下一条会创建会话的输入将在 <cwd> 新建。`
- 详见 [窗口与会话](window-and-sessions.md)。

### `/resume <序号|id>`

- 无参数回 `用法：/resume <序号|id>；用 /sessions 查看列表。`
- `<序号>` 是 `/sessions` 输出里的编号，从 0 起；`<id>` 必须是完整 session id。
- 空闲手动压缩进行中回 `压缩进行中，先 /esc 取消压缩。`
- 成功回 `已恢复会话 <id>。`
- 找不到回 `没有找到会话：<参数>。`
- 被占用回 `会话正被其他窗口或进程使用：<id>。`
- 校验失败保留当前会话并回错误；实际切换时先 abort、释放旧会话，再加载目标。
- 加载失败回 `恢复会话失败：<原因>。`；如果旧 turn 刚被中断，后面追加
  `当前回合已中断。`；不回退旧会话。
- 运行中先中断旧 turn；不重放历史；详见 [窗口与会话](window-and-sessions.md)。

### `/sessions`

- 无参数：最近 10 个，最近使用在前；`*` 标记当前会话。
- 单参数 `/sessions <数量>`：列出最近 `<数量>` 个；`<数量>` 是自然数（`0`、`1`、`2`…）或 `-1`（全部）。`0` 列出 0 个，回 `没有可恢复的会话。`
- 双参数 `/sessions <开始> <结束>`：列出编号 `<开始>` 到 `<结束>` 的会话（闭区间）；两者都是 `/sessions` 输出里的编号（从 0 起）或 `-1`（无穷大，表示到结尾）。例如 `/sessions 0 -1` 是全部，`/sessions 0 9` 是最近 10 个。`-1` 只适合用作 `<结束>`：用作 `<开始>` 时起点是无穷大，范围必然完全越界，回下面的参数错误。
- 超过两个参数、非整数、`-1` 以外的负数，或 `<结束>` 按原值小于 `<开始>`（`-1` 视为无穷大），回用法错误：`用法：/sessions [<数量>|<开始> <结束>]`。
- 序号是**全局排序坐标**（从 0 起，按“最近使用”排序）；窗口只决定显示哪些行，不改变编号。`/resume <序号>` 使用同一套编号。
- 范围与实际会话有交集时，两端各自收拢到实际数量；完全没有交集时（例如共 12 个会话时输入 `/sessions 20 30`），回 `参数错误，无可显示内容，当前有效sessions编号为0-11。`；没有任何会话，或 `<数量>` 为 `0` 时，回 `没有可恢复的会话。`
- 每行显示**会话名称** + 完整 session id + cwd。会话名称按 dsh-tui 的标题获取方式：`session/title` 事件（最后一条生效）优先，缺失时回退首条用户消息，最后回退 cwd 目录名；读取失败按缺失处理。名称单行超长截断 50 字符；全链回退后仍为空显示 `--`。
- 格式：`* 0. <会话名称> · <完整 session id> · <cwd>`；详见 [窗口与会话](window-and-sessions.md) §5。

### `/status`

无会话：

```text
session: none
next: 下一条会创建会话的输入将在 <cwd> 新建会话。
```

有会话：

```text
session: <id>
cwd: <cwd>
model: <provider>/<model>
effort: <effort>
permission: <preset>
status: running|idle
ctx: 13k/64k (20%)
```

- 缺失值 `--`；`ctx` 与底栏同一口径（`k` + 整数百分比），算不出来显示 `ctx: --/-- (--%)`。
- 不显示 bot 身份、backend、token 明细。

### `/model [provider/model]`

- 运行中回 `模型切换仅在空闲时可用。`
- 无参数回 `model: <provider>/<model>`。
- 参数必须是 `provider/model`；按第一个 `/` 拆分，provider 和 model 都不能为空。
  model 本身可含 `/`。
- 缺少 `/` 回 `用法：/model <provider>/<model>`。
- 成功回 `model: <provider>/<model>`；失败回 `模型切换失败：<原因>`。
- 成功后更新窗口和共享偏好；有活动会话（空闲）时应用。当前 reasoning effort 不被新模型支持时回到模型默认（不额外提示）。

### `/models`

- 不接受参数；带参数回 `用法：/models`。
- 列出宿主 `llm.listProviders()` / `listModels()` 提供的全部 `provider/model`；
  `*` 标记当前窗口/会话的 route；没有目录回 `没有可用模型。`。
- 只读，不创建会话、不改变当前 model；运行中也可用。
- 单项 provider 读取失败只记录日志并跳过，不影响其它 provider；整体目录读取失败回
  `[错误] 命令执行失败。`。

### `/effort <effort>`

- 运行中允许；对下一步生效，已准备的步骤不受影响。
- 无参数回 `effort: <当前值>`。
- 参数原样交给宿主校验；成功回 `effort: <值>`；失败回 `effort 无效：<值>`。
- 成功后更新窗口和共享偏好。

### `/permission [名称]`

- 运行中允许；立即生效。
- 无参数回 `permission: <当前值>`。
- 参数原样交给宿主校验；成功回 `permission: <值>`；失败回 `permission 无效：<值>`。
- 成功后更新窗口和共享偏好。

### `/preset [id|status]`

- 无参数或 `status`：显示当前 preset 和可用名册；`*` 标记当前，不可加载项标 `（不可用）`。
- 参数：`/preset <id>` 切换/保存；只取第一个空白分隔的 token。
- 运行中回 `当前回合运行中，先 /esc 中断后再 /preset。`；idle 手动压缩中回
  `压缩进行中，先 /esc 取消压缩。`。
- 无会话时只保存默认，回 `已保存 preset：<id>，下一次新会话生效。`
- 未开始第一个 turn 的活动会话：原地切换并保存，回 `已切换 preset：<id>。`
- 已开始的会话：preset 锁定，只保存下一次默认，回
  `当前会话已开始，preset 已锁定（当前：<当前>）；已保存为下一次新会话默认：<id>。`
- 不存在：`没有找到 preset：<id>。`；不可加载：`preset 不可用：<id>。`
- 已经是当前：`当前已经是 preset：<id>。`
- 默认偏好写入失败时明确提示“默认偏好写入失败”；preset 切换本身仍生效。
- 详见 [Agent presets 与 `/preset`](agent-presets.md)。

### `/cua [on|off | system-input on|off | danger-full-access on|off]`

管理操作电脑（DSH Computer Use）的三个相互独立的开关。cua 的工具、应用授权与系统键鼠确认由 DSH 提供；
dsh-imi 只负责挂载和开关。

- 无参数：显示三个开关的当前值，例如

  ```text
  cua: on
  system-input: off
  danger-full-access: off
  ```

- `/cua on|off`：操作电脑总开关，对应 Web 的“Computer use”插件开关。`off` 时模型拿不到 cua 工具
  （正在运行的应用授权保留），`on` 恢复；立即生效，不需要重启。
- `/cua system-input on|off`：是否允许模型请求使用**系统**鼠标和键盘，对应 Web 的“允许请求使用系统鼠标和键盘”。
  它只管 `mouseMove`、`toggleMouse`、`click`、`drag`、`pressKey`、`sendKeyEvent` 的显式“系统输入”选项；
  `off`（默认）时模型看不到也用不了这个选项。**`off` 不是只读模式**：对已授权的应用，输入文字、粘贴、
  滚动、截图和读取界面元素仍可用（Windows 上输入、粘贴、滚动本身就走系统输入）。`on` 后首次使用系统键鼠时
  仍会询问一次（每个会话一次），除非 `danger-full-access` 为 `on`。
- `/cua danger-full-access on|off`：对 cua 不再询问——应用访问、系统键鼠、首次使用提示都自动同意
  （应用访问按“本次会话允许”同意）。它只影响 cua 的提问，与 `/permission` 无关：`/permission danger-full-access`
  不会放行 cua，本开关也不改变其它工具的审批。默认 `off`。**开启后，任何能驱动 bot 的人都能让模型不经询问
  操作这台电脑上的应用，生产环境务必先填 `allowedUsers`。**
- 切换成功回该开关的新值，例如 `/cua system-input on` 回 `system-input: on`。偏好写入失败时值已经生效，
  回复追加 `（偏好写入失败）`。
- 运行中回 `当前回合运行中，先 /esc 中断后再 /cua。`；idle 手动压缩中回 `压缩进行中，先 /esc 取消压缩。`；
  四种写法（含不带参数的 `/cua`）都受此门禁。
- 其它参数回 `用法：/cua | /cua on|off | /cua system-input on|off | /cua danger-full-access on|off`。
- cua 不可用时（四种写法都）回 `cua 不可用。`：当前 DSH 安装没有 `@deepseek-ai/dsh-web-app`、
  当前平台不是 Windows/macOS、宿主没有 config editor，或 `ui-cua` 行被禁用。profile 自己的
  `cordis.patch.yml` 已声明 `cua-runtime` 分组时，dsh-imi 不再挂第二份：开关仍可用，确认超时由该文件负责。
- cua 的确认（应用访问、系统键鼠）以问卷形式出现，选项由 DSH 给出，回复选项序号；这类问题不接受
  `/reply`，`/esc` 等于拒绝。dsh-imi 没有倒计时卡片，所以 cua 的确认在 IM 里一直等待回答，不会超时。
- `/cua on|off` 与 `/cua system-input on|off` 与 dsh web 是同一条通路：改 `ui-cua` 行的配置，覆盖项由宿主写进
  profile 自己的 `cordis.patch.yml`（`- id: ui-cua` / `name: "@deepseek-ai/dsh-cua"` / `config: { enabled,
  blockSystemInput }`），重启后保持。`/cua danger-full-access` 保存在 `~/.dsh-imi/cua.json`（见 §6）。
- 仅支持 Windows 与 macOS；Windows 需要已登录且未锁定的桌面会话。

### `/esc`

- 一次 `/esc` = 按一次 Esc 键，分层处理。
- 审批中 = 拒绝；问卷中 = 第一页取消整批、后续页返回上一页；running = 中断当前 turn；
  idle 且手动压缩中 = 取消压缩；idle 其它 = 无动作。
- 详见 [输入、插话与 `/esc`](input-turn-control.md)。

### `/pending [add <消息内容> | list | remove <编号>]`

- 回合运行中排队、查看、撤回排队消息；对应 dsh-tui 的 Tab（排队到当前回合之后）。三个子命令：
  `/pending <消息内容>`（`add` 可省略）排队、`/pending list` 查看、`/pending remove <编号>` 撤回。
- **门禁：当前存在开放回合**（agent 正在执行 turn）时三个子命令才可用。空闲、无会话、
  压缩/维护期间（含 idle 手动压缩）、turn 间隙与退场窗口都拒绝，回 `当前没有运行中的回合；/pending 在回合运行中排队。`；
  不建会话、不投递、不退化成普通消息。状态读取失败按拒绝处理（与其它 running gate 的
  “失败按 running”方向相反）。宿主不提供回合边界投影（`ctx.agents.turnBoundaryOf`，DSH 0.2.1-rc.2 起提供）时恒拒绝。
  等待审批/问卷时由输入分流第 1 步拦截（审批按无效答案、问卷按无效输入），`/pending` 不执行。
  门禁先于解析：门禁拒绝时不检查参数（与 `/rewind`、`/tree` 一致）。
- 解析（参数已 trim）：
  - 空 → 用法错误：`用法：/pending [add <消息内容> | list | remove <编号>]`（其它用法错误同此文案）。
  - 首 token 是 `list` / `remove` / `add` → 按子命令处理；否则整个参数是消息内容。
  - `list`：忽略多余参数。
  - `remove`：恰好一个自然数（编号类参数，不接受 `-1`）；否则用法错误。
  - `add`：去掉 `add` 与紧跟的一个空白，剩余 trim 后是消息内容（可以是 `list`、`remove …`、
    以 `/` 开头的文本）；为空 → 用法错误。
  - `add` 带附件：`/pending [add]` 是**唯一允许带附件的命令**——气泡必须恰好一个 text 部件
    （命令行），其余图片 / 文件部件是排队消息的媒体，随文字一起入库后作为同一条排队消息投递；
    入库失败的附件以文字占位进排队消息（见 [媒体](media.md) §1）。其它命令带附件仍回
    `[错误] 命令不接受附件。`。
  - 消息内容不再二次解析：以 `/` 开头也是正文，不当命令。
  - 用法错误是实时命令错误：不建台账、不开格、不投递。
- `/pending [add] <消息内容>`：受理即视同用户发出一条普通 followup 消息——开一个计数格、
  建立投递锚点、进入投递台账（带稳定编号）、以 followup 投递给宿主（排到 `next-turn` 队尾，
  之后每个新回合领取一条），被 claim 时发 `[排队消息] 已拉起新回合`
  （见 [输入、插话与 `/esc`](input-turn-control.md) §3.3）。
  **唯一例外**：它不触发用户输入临时零间隔——不开启用户输入原因、不作废旧目标 A、
  不 flush FIFO、不重置聚合定时器；当前回合的输出仍按配置间隔聚合。它被 claim 时新回合已
  `turn/start`，由既有的 `turn/start` 原因让新回合首条非空 A 立即发送
  （见 [完整块与输出顺序](output-flow.md) 3.2.2）。它不是直接用户唤醒，正常情况下 claim 一定是非锚点。
  - 受理成功：实时回复一次，内容等同 `/pending list`（至少含本条）；不进 FIFO、不带 footer、
    不触发也不恢复临时零间隔。不另定义确认文案。
  - 同步投递失败：`[INFO] 消息已丢弃。`（不用 `[插话] 未送入`），关闭该消息的格；此时不回列表
    （编号照常消耗，不复用）。
- `/pending list`：实时回复，列出尚未被 claim 的排队消息，每行 `<编号>. <正文>`，按编号升序，
  编号可以不连续；正文显示首个非空行、超长截断（同 `/rewind` 列表的预览规则）；没有排队的
  消息回 `当前没有排队的消息。`。已 claim 的、steer、压缩 latch 的 followup 不列出。
  不开关计数格、不改变任何消息终态、不触发 flush。
  带媒体的排队消息：该项的图片附在列表气泡里（紧跟该项那一行），文件只列文件名、不上传。
- `/pending remove <编号>`：按编号找尚未被 claim 的排队消息，从宿主 inbox 撤回：
  - 撤回成功：立即结算——发一条 `[INFO] 消息已丢弃。`，关闭该消息的格（异常路径下它是
    唤醒锚点时改发 `[WARNING] 消息可能未送达。`，不扣）；该消息从“等待中的用户输入”移除，
    用户输入原因按 [完整块与输出顺序](output-flow.md) 3.2.2.2 的结束条件收尾；不另发“已移除”回执。
  - 编号不存在、越界、消息已被 claim、宿主调用失败：回 `没有找到该排队消息：<编号>。`；
    不删台账、不发 `[INFO]`、不影响计数；已被 claim 的消息随后按正常 claim 走成功气泡。
  - 编号不是自然数：用法错误。
  - 自身不是普通消息：不开格、不触发零间隔；只通过被移除消息的终态关格。
    不中断当前 turn、不影响其它排队消息、不改变 `/esc` 语义。
- 编号：每条排队消息受理时分配稳定编号，单调递增、从 0 起、不复用；`list` 显示、`remove`
  使用同一编号。编号随 reset（`/new`/`/resume` 切换、主 agent 替换）作废并从 0 重新分配；
  `/esc` 和队列自然耗尽不作废、不重置，同一会话内旧编号不会指向新消息。
- 与 `/esc`：`/esc` 中断 turn 时清空 inbox，排队的消息和插话一样逐条 `[INFO] 消息已丢弃。`；
  run 结束（`running → idle`）时仍未被领取的排队消息同样由 core 撤回并逐条 `[INFO]`
  （见 [状态显示与转变时序](status-flow.md) §3.3）——idle 之后不留待发送的用户消息。
- 与 dsh-tui 的差异：dsh-tui 有排队预览（`⏳ 排队`）、Alt+↑ 取回、Esc dock；dsh-imi 用
  `list`/`remove` 和 `/esc` 的“中断 + 丢弃 + 逐条 `[INFO]`”替代。

### `/goal ...`、`/compact`

- 无会话时：`/goal` 用窗口设置建会话后投递；`/compact` 回 `请先发一条普通消息创建会话。`
- idle 手动压缩进行中：两者都回 `压缩进行中，先 /esc 取消压缩。`
- `/compact` 运行中回 `当前回合运行中，先 /esc 中断后再 /compact。`
- 空闲压缩中被 `/esc` 取消：回 `[已取消] 压缩已停止。`；命令自身的取消结果不再单独显示。
- `/esc` 取消压缩不丢弃已排队的普通消息；压缩结束后按普通 followup 处理。
- 空闲手动压缩期间收到普通消息：消息由 DSH maintenance latch 到压缩结束后处理；期间状态仍按最后状态气泡（通常 `idle`），该消息不构成 running 证据。压缩结束后按正常 anchor/claim 规则处理：消息成为新 run 的锚点或被领取，状态由新 run 的 idle 标记/计数证据决定（见 status-flow §1.2/§3.1）。
- `/goal` 的 running 行为按宿主命令。
- `/goal` 命令本身不算人类输入证据；宿主内部产生的 `source.kind=user` 也不算。
- 成功/失败输出原样显示宿主结果；没有输出时：
  - `/compact` 成功回 `上下文已压缩。`；失败回 `[错误] 命令执行失败。`
  - `/goal` 成功不额外发气泡；失败回 `[错误] 命令执行失败。`

### `/rewind [序号]`

- 无参数：列出**当前会话**里可回退的用户消息，最新在前，最多 10 条：

```text
可回退的消息：
0. 再提交一下
1. 把过时的命令从文档里全删掉
```

- 列表取当前会话**完整日志**（含继承前缀）的**真实用户输入**消息（`user/message` 且 source 为 user；不含宿主注入的上下文与通知消息）；切口为负（本轮第一条消息且其 `turn/start` 之前没有任何事件）的消息不可回退，不列出——较 dsh-tui `/rewind` 选中后才报错更友好，预过滤对齐 dsh-tui 树内的做法。真实 DSH 会话第一轮之前有内部上下文事件（agent-instructions / runtime-context 等），**第一条用户消息通常可回退**（语义为清空对话、从注入上下文后重新开始）；当前会话是分支时，其自有第一轮之前有继承历史，照常可回退。
- 列表满 10 条截断时，末尾加一行 `更早的消息用 /trees。`
- 每条一行预览（消息首个非空行，超长截断；无正文（如纯媒体）时显示 `（无正文）`）；没有可回退的消息回 `还没有可回退的消息。`。
- `/rewind <序号>`：回退到该消息**进入对话之前**：
  1. 保留它之前已完成的对话内容，这条消息及其所在步骤从新分支中丢弃；本轮第一条消息
     丢弃整轮（语义为清空对话、从注入上下文后重新开始），运行中追加的插话只丢弃插话
     所在步骤及之后、保留其前已完成的步骤。切口依据见研究文档
     [dsh-fork-api-and-inbox-claims](../research/dsh-fork-api-and-inbox-claims.md) §5；
  2. 创建**新分支**（复制历史得到的普通会话，出现在 `/sessions`），照 `/resume` 切换规则切换
     （旧会话 dispose，不删除）；新分支**不携带待领取输入**——继承历史里仍在排队的输入
     （含被回退的消息本身）被丢弃，不会在新分支复活；
  3. 回执一个状态气泡，随后紧随一个**输入框编辑气泡**：

```text
已回退到该消息之前。新会话 <id>；原会话保留，可用 /resume 切回。
```

```text
已删除输入框内容（可复制编辑）：
<原消息全文>
```

- **输入框编辑气泡**：独立气泡，首行固定引导 `已删除输入框内容（可复制编辑）：`，其后是被回退消息的**原文全文**；markdown 模式下引导行与原文之间空一行（渲染成两段）、原文不进代码块，plain 模式单换行；正文整体不做段落化改写（保持可长按复制编辑的原文）。它是 dsh-tui“把原话放回输入框供编辑重发”的 IM 替代。无 footer、不进 FIFO、走实时旁路（见 [完整块与输出顺序](output-flow.md) §3.3）；不进会话历史、模型看不到；不影响 running/idle 计数（无状态气泡）。a 行回退不产生输入框编辑气泡。
- 创建新分支失败回 `回退失败：<原因>。`，保留当前会话不切换。
- 无会话回 `请先发一条普通消息创建会话。`；运行中回 `当前回合运行中，先 /esc 中断后再 /rewind。`；压缩中回 `压缩进行中，先 /esc 取消压缩。`。
- 宿主缺少会话分叉接口（DSH 0.2.3-alpha.4 之前）：列表照常；执行回 `[错误] 请升级 DSH 后使用该命令。`。
- 序号越界回 `没有找到该消息：<n>。`；参数不是自然数回 `用法：/rewind <序号>；用 /rewind 查看列表。`。
- 新分支沿用当前会话的模型路由与 preset，并应用窗口的 permissionPreset（同新会话创建）；不改共享偏好。
- 与 dsh-tui 的差异：无选择器与确认页（列表+序号即两步）；原消息不回填输入框（改为输入框编辑气泡）；运行中拒绝而非自动取消回合。

### `/fork`

- 无参数；把当前会话**完整复制**为可恢复副本（快照），**不切换**前台，原会话与输出不受影响。
- 成功回：

```text
已分叉（<id>）——仍在原会话中。切换：/resume <id>
```

- 副本是普通会话，出现在 `/sessions`，可再被 `/resume` / `/fork` / `/rewind`。
- 副本**保留**待领取输入（对齐 dsh-tui 快照语义；`/fork` 仅 idle 可用，队列通常为空）。
- 副本沿用当前会话的模型路由与会话自己的 preset；不改共享偏好。
- 运行中回 `回合运行中，无法分叉会话。`；压缩中回 `压缩进行中，先 /esc 取消压缩。`；无会话回 `请先发一条普通消息创建会话。`。
- 宿主缺少会话分叉接口（DSH 0.2.3-alpha.4 之前）回 `[错误] 请升级 DSH 后使用该命令。`。
- 失败回 `分叉失败：<原因>。`，当前会话不受影响。
- 与 dsh-tui 的差异：不写副本标题、不提示 CLI 恢复命令（回执给 `/resume <id>`）。

### `/trees [abs <起> <止>|<起> <止>]`

- 只读查看**会话家族树**（家族定义见 [窗口与会话](window-and-sessions.md) §5.5）：上限 24 个会话，超出回 `会话家族过大（<N> 个会话），暂无法显示。`。
- 树的行 = 家族各会话的真实用户输入/assistant 消息与压缩行（用户行 = 真实用户输入，不含宿主注入的上下文与通知消息）：每个会话只显示自己的行（分叉前的历史显示在祖先分支上），按家族树深度优先、分支创建顺序排列；行号全局连续编号、从 0 起、与显示窗口无关，也是 `/tree` 的回退寻址坐标。assistant 行**始终显示**，也是 `/tree` 的回退目标；预览：有正文的行取首个非空行（超长截断），无正文的行显示**工具摘要**——该消息工具调用的工具名按调用顺序以「、」连接（如 `bash、read、read、grep`，重复如实保留），超长同样截断；既无正文也无工具调用的行预览 `（无正文）`。
- **当前行** = 当前会话日志中最后一条消息行。
- 三种写法：
  - `/trees`：当前行上下各 10 行，等于 `/trees -10 10`。
  - `/trees <起> <止>`（**相对**）：相对当前行的偏移，`0` 是当前行，负数在上方，正数在下方；正负号可省略，`+5` 与 `5` 相同。例如 `/trees 3 5` 是当前位置下方 3 行到 5 行，`/trees 0 10` 是当前行到下方 10 行，`/trees -5 -3` 是上方 5 行到 3 行。
  - `/trees abs <起> <止>`（**绝对**）：输出里的行号，同样可以带 `+` 号；`-1` 表示无穷大（到结尾）。例如 `/trees abs 0 -1` 是全部，`/trees abs 5 -1` 是行号 5 到结尾。`-1` 只适合用作 `<止>`：用作 `<起>` 时起点是无穷大，范围必然完全越界，回下面的参数错误。
- 两种带参数的写法都按原值要求 `止 ≥ 起`（`abs` 模式的 `-1` 视为无穷大）；不满足回用法错误（**不自动互换**——起止颠倒有歧义）：`/trees -5 -6`、`/trees abs 3 2`、`/trees abs -1 0` 都是用法错误。
- 满足后，范围与树有交集时两端各自收拢到树内：低于首行取首行，高于末行取末行；到达边界后不再继续打印（不回绕）。范围与树完全没有交集时（例如共 7 行时输入 `/trees abs 100 200`，或在末行输入 `/trees 3 5`），回 `参数错误，无可显示内容，当前有效树行编号为0-6。`，不显示任何行。树没有任何行时不报此错误，只输出首行和根会话行。
- 以下情况都回 `用法：/trees | /trees abs <起> <止> | /trees <起> <止>`：参数不是 0 个或 2 个（带 `abs` 时，`abs` 后必须恰好 2 个）；参数不是整数；`abs` 模式的参数不是自然数或 `-1`。
- 展示格式（示意；分支行显示短 id = 会话 id 前 8 位，不编号）：

```text
会话树（3 个会话）：
    a3f8c2d1 · ~/code/dsh-imi
      0  u 帮我看看 README 里的命令有没有过时
      1  a 我先对照命令目录检查了一遍，/whoami 和 /stop 已删除但 README 还提到
         c 已压缩 38 行早期对话
      ├ 分支 b7e4f21c（从 #1 后分叉）
        2  u 只改 README，别动 CHANGELOG
        3  a 已删除 README 中 /whoami 和 /stop 的引用
      └ 分支 c9f2a05e（从 #1 后分叉）· 当前
        4  u 把过时的命令从文档里全删掉
        5  a 已删除 /whoami、/stop、/cancel 的所有残留引用，共 3 处
        6  u 再提交一下 ◀
```

- 首行 `会话树（<N> 个会话）：`，随后根会话行（短 id · cwd）；`· 当前` 标当前分支；`◀` 标当前行。
- 每行一行预览（消息首个非空行，超长截断）；多行消息只显示首个非空行。
- **压缩行**：每次成功压缩（压缩事务正常结束且带摘要）显示一行，夹在该会话自有行之间的
  发生位置上，与行同缩进、标记 `c`、**不占行号、不可寻址、不可回退**；预览取压缩摘要的
  首个非空行（超长截断）。失败的压缩与工具结果修剪不显示。压缩行随其后紧邻的自有行一起
  显示或隐藏（其后没有自有行时跟随其前紧邻的自有行）。
- 窗口只显示区间内的行与**区间内出现自有行的分支**的分支头；缩进保留。分支头 `从 #N 后分叉` 引用的行号可能不在当前窗口内。
- markdown 模式下整棵树（含首行）放进一个 `text` 代码块发送，保留换行和缩进，不用空行分段；plain 模式按上面的格式原样发送。
- 当前会话的行取自命令执行时刻的 live 日志快照，其它分支读会话持久化；读取失败回 `[错误] 命令执行失败。`。
- 与 dsh-tui 的差异：行集合含用户/assistant 消息行与压缩行（dsh-tui 树还显示工具调用、中断/报错行）；压缩行不编号、不可回退；家族超限**报错**而非截断显示（有意，从简）。
- 只读：运行中、压缩中均可用；无会话回 `请先发一条普通消息创建会话。`；按实时命令发送，不带 footer，不与其它块合并。

### `/tree <行号>`

- 回退到树上的任意一行（含其它分支的行）；创建新分支并切换，原会话原样保留，新分支不携带待领取输入（同 `/rewind`）。行号是 `/trees` 输出里的编号（从 0 起）。
- 按行类型：
  - **u 行（用户消息）**：同 `/rewind`（回到该消息进入对话之前——保留其前已完成的对话
    内容，该消息及其所在步骤丢弃；本轮第一条消息丢整轮）；回执状态气泡 + 输入框编辑气泡，与 `/rewind` 完全同款：

```text
已回退到该消息之前。新会话 <id>；原会话保留，可用 /resume 切回。
```

```text
已删除输入框内容（可复制编辑）：
<原消息全文>
```

  - **a 行（assistant 消息）**：回退到**该回复之后**——新分支历史保留**这条回复所在的整步**（同一步里的工具调用和结果都保留），其后丢弃。回执（不产生输入框编辑气泡）：

```text
已回退到该回复之后。新会话 <id>；原会话保留，可用 /resume 切回。
```

- 切口落在哪、保留到哪、丢弃哪些的依据是研究文档
  [dsh-fork-api-and-inbox-claims](../research/dsh-fork-api-and-inbox-claims.md) §5
  （u 行 = 消息被领取之前；a 行 = 所在步骤结束）。本节的用户语义即规范。
- 切口为负（本轮第一条消息且其 `turn/start` 之前没有任何事件；真实会话几乎不可达，最小日志才会出现）的 u 行回 `不能回退到第一条消息之前。`。
- 新分支沿用当前会话的模型路由与该行所属会话的 preset，记录来源会话（`/trees` 家族缝合依据），并应用窗口的 permissionPreset（同新会话创建）。
- 无参数或参数不是自然数回 `用法：/tree <行号>；用 /trees 查看树。`；行号越界回 `没有找到该行：<n>。`。
- 运行中回 `当前回合运行中，先 /esc 中断后再 /tree。`；压缩中回 `压缩进行中，先 /esc 取消压缩。`；无会话回 `请先发一条普通消息创建会话。`。
- 宿主缺少会话分叉接口（DSH 0.2.3-alpha.4 之前）回 `[错误] 请升级 DSH 后使用该命令。`。
- 创建新分支失败回 `回退失败：<原因>。`，保留当前会话不切换。
- `/tree` 只做回退；切换到既有分支用 `/resume`（分支是普通会话，在 `/sessions` 里）。
- 与 dsh-tui 的差异：插话 u 行的切口保留插话前已完成的步骤（dsh-tui 丢整轮）；无树内菜单（单一动作）、无确认页（行号即选择）、无悬停预览；“从这分叉”与“切换到该分支”不实现（后者由 `/resume` 覆盖）。

### `/output-interval <秒>`

- 参数是非负数，可以带小数（如 `0.5`），不超过 86400 秒（24H）；其它写法回 `用法：/output-interval <秒>`。
- 成功回 `输出间隔：<秒>s`。
- `0` 立即发送；`>0` 按间隔合并。
- 即使秒数与当前值相同，也按本次设置重新处理 FIFO；FIFO 非空且生效 >0 时重新计时。
- 修改配置**不清除**临时零间隔；设置作用于当前窗口，并持久化到 `~/.dsh-imi/window.json`，启动时恢复。临时零间隔、目标 A 与 FIFO 处理见 [完整块与输出顺序](output-flow.md) 3.2。

### `/show-tools`、`/show-tools-result`、`/show-thinking`

- `/show-tools <正则> <行数>`：工具调用过滤；行数只对 bash 等命令类工具的命令行生效。
  - 默认 `.*`、1 行。
  - 无参数：显示当前设置，例如 `工具调用过滤：/.*/，命令行最多 1 行。`
  - 成功回 `工具调用过滤：/<正则>/，命令行最多 <n> 行。`
- `/show-tools-result <正则> <行数>`：结果与内容型输入工具（write、edit、apply_patch、todo_write、subagent、send_message、create_goal、update_goal）输入内容的过滤与行数预算，默认 3 行；只在对应调用可见时生效（见 [工具与渲染](tools-and-rendering.md)）。
  - 默认 `.*`、3 行；正则/行数缺失或非法时回 `用法：/show-tools-result <正则> <行数>`。
  - 无参数：显示当前设置，例如 `工具结果过滤：/.*/，最多 3 行。`
  - 成功回 `工具结果过滤：/<正则>/，最多 <n> 行。`
- `/show-thinking [on/off] [行数 [宽度]]`：
  - 默认 `on`、3 行、每行 80 字符。
  - 无参数：显示当前状态，例如 `思考：on，最多 3 行，每行 80 字符。`
  - `on`/`off` 后的行数可省略；省略时行数设为 3。带行数时必须是整数且 `>= -1`；超出安全整数范围的超大数同样回用法错误。
  - 行数后的宽度可省略（不能越过行数单独给出）；省略时宽度设为 80。宽度是思考段每行最多保留的字符数，超出部分截断并以 `...` 标记（`...` 不计入宽度）；合法值为安全整数且 `>= 1`，与 `textResultsLineWidth` 同口径。
  - 成功回 `思考：<on|off>，最多 <n> 行，每行 <w> 字符。`
  - 参数不是 `on`/`off`、行数非法或宽度非法时回 `用法：/show-thinking <on|off> [行数 [宽度]]`，保持旧设置。
  - 思考头显示思考的总行数：没有省略时是 `思考（共<总行数>行）`，行数限制导致省略时是 `思考（共<总行数>行，仅显示前<显示行数>行）`；思考末尾不追加表示省略的 `...`。格式示例见 [工具与渲染](tools-and-rendering.md) §8。
- 行数 `-1` = 不限制；`0` = 只显示头部，不显示内容；其它值必须是整数且 `>= -1`，否则回用法错误并保持旧设置；超出安全整数范围的超大数同样按用法错误处理（`-1` 已覆盖不限制，无需接受天文数字）。以上是行数口径；`/show-thinking` 的宽度只接受 `>= 1` 的整数（§3）。
- 正则按 JS 正则语法，区分大小写；语法是“最后一个空白字符前是正则，最后一段是整数”。
  没有整数或正则非法时回对应命令的用法（如 `用法：/show-tools <正则> <行数>`），
  保持旧设置。
- 只影响之后渲染的内容，不重写已发送气泡；设置持久化到 `~/.dsh-imi/window.json`，启动时恢复。
- 问卷提示和 `ask_user_question` 的调用/结果不使用 `/show-tools`/`/show-tools-result`；问卷走专用格式和指导气泡，见 [工具与渲染](tools-and-rendering.md) §12。
- 详见 [工具与渲染](tools-and-rendering.md)。

### `/show-compact-summary <行数>`

- 控制压缩结束气泡 `K_end` 保留的摘要行数；默认 `3`。`K_start`、`K_abort` 不受影响。
- 无参数：回当前值，例如 `压缩摘要：最多 3 行。`。
- 成功回 `压缩摘要：最多 <行数> 行。`。
- 行数必须是整数且 `>= -1`（超出安全整数范围的超大数回用法错误）：`-1` 不限制；`0` 只显示头部（`[压缩] 压缩已结束，当前ctx …`，不带“摘要：”）；`n` 保留前 `n` 行，超出时追加一行 `...`。不应用宽度截断。
- 压缩块是实时输出（不进入 FIFO、不带 footer）；触发时机与临时零间隔见 [完整块与输出顺序](output-flow.md) 2.6/3.2.2.5。
- 参数不是合法行数时回 `用法：/show-compact-summary <行数>`，保持旧设置。
- 不改变 `/compact` 本身的回执。
- 只影响当前窗口；设置持久化到 `~/.dsh-imi/window.json`，启动时恢复。

### `/show-subagent-result [on/off]`

- 控制是否显示子 agent 向主 agent 返回的结论；默认 `on`。
- 无参数：回当前值，例如 `子 agent 结论：on`。
- `on`/`off` 成功回 `子 agent 结论：on` / `子 agent 结论：off`。
- `on`：显示 `[子 agent]` + 结论（格式见 [工具与渲染](tools-and-rendering.md)）；`off`：不显示 `subagent-settled` 通知。off 不会隐藏唤醒本身；非用户唤醒仍会有一条 `[状态变更] 模型自动唤醒`。
- 参数不是 `on`/`off` 时回 `用法：/show-subagent-result <on|off>`，保持旧设置。
- 主 agent 向子 agent 发送消息、子 agent 工具调用属于 tool/call，不受本开关影响；
  子 agent 工具的 result 仍按工具规则显示。
- 只影响当前窗口；设置持久化到 `~/.dsh-imi/window.json`，启动时恢复。

### `/set-window-here`

- 唯一由 backend 处理的命令，核心不执行：`/help` 列出它，`/` 补全用的命令目录里也有它。
- 任何状态可用（agent 运行中、空闲、等待审批/问卷时都有效），优先级高于审批/问卷模态。
- 在哪个聊天发送，窗口就固定到哪里；固定后回实时气泡 `[窗口] 已固定在此处。`（不带 footer）。
- 识别规则：剔除 `@bot` 后整条消息去首尾空白后恰好是 `/set-window-here`；引用回复以正文识别；带参数/多余文字不算命令，按普通输入处理。
- 未固定时第一条有效消息自动固定窗口（无需本命令，无回执）；固定后其它聊天的消息被静默忽略。
- 固定不持久化：重启后回未固定状态；回执发送失败不影响固定结果。
- 详细规则（聊天级粒度、重启自愈、安全提醒）见 [消息与输入](messages-and-output.md) §1。

## 4. profile 与 backend 选择

```sh
dsh plugin --profile <profile-name> add <dsh-imi源码目录>
```

- 每次创建的是完整、内容相同的 profile。
- 之后只在各自 `cordis.patch.yml` 里写 `backend: <短名>` 和后端配置。
- `backend` 是短名，不是包名；决定实例化哪个 backend。内置短名：
  `qq`、`wechat`、`telegram`、`feishu`、`wecom`、`dingtalk`、`discord`、`slack`、`whatsapp`；具体配置见各自
  `backends/<短名>/README.md`。
- backend 专用配置和通用配置在同一个 `config` 下扁平排列。
- 同一 profile 可以用环境变量跑多个 bot 进程；不同 backend 用不同 profile。

示例：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: telegram
    botTokenEnv: DSH_IMI_TELEGRAM_BOT_TOKEN
    allowedUsers: []
    outboundQuote: none
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    toolSettleDelayMs: 500
    argsLineWidth: 150
    toolResultsLineWidth: 500
    textResultsLineWidth: 10000
    separator: '〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎'
    markdown: false
    outputIntervalSec: 0
```

## 5. 配置键与默认值

| 键 | 默认 | 说明 |
|---|---|---|
| `backend` | 必填 | backend 短名；缺失/未知时插件加载失败 |
| `allowedUsers` | `[]` | 空 = 不限制，除非该 backend 的文档另有说明；否则按该 backend 文档定义的用户标识匹配 |
| `outboundQuote` | `none` | `none` / `last-input` |
| `preset` | `standard`（名册默认） | 新会话的 preset 默认值；共享偏好 `agent-preset.json` 优先 |
| `provider` / `model` | DSH 默认 | 偏好缺失时的默认路由 |
| `reasoningEffort` | `max` | 偏好缺失时的默认推理强度 |
| `permissionPreset` | DSH 默认 | 偏好缺失时的默认权限 |
| `toolSettleDelayMs` | `500` | A/B 入 FIFO 前的等待窗口（B 入 FIFO 后到 flush 前仍可并入对应 result、A 已有工具段可回填；新 tool/call 只在 A 处于窗口时并入，见 [完整块与输出顺序](output-flow.md) §2）；`0` = 不等待；必须 >= 0 |
| `argsLineWidth` | `150` | call 侧单行最大字符数（bash 命令行、read/write/edit 路径、apply_patch 路径、通用参数）；正整数 >= 1 |
| `toolResultsLineWidth` | `500` | 工具结果/错误文本单行最大字符数（含 todo_write 清单、apply_patch patch 行等按结果规则渲染的输入内容）；正整数 >= 1 |
| `textResultsLineWidth` | `10000` | A/E 正文单行最大字符数；正整数 >= 1 |
| `separator` | `〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎` | 仅 plain 的段/块分隔行；单行字符串，允许空串（等价空行），不允许换行 |
| `markdown` | `false` | 是否启用 markdown 渲染；只影响 render 文本和拼接，不改变块/FIFO/footer 生成 |
| `outputIntervalSec` | `0` | 配置值；启动时若 `window.json` 有有效值则以其为准；0 立即，>0 聚合；临时零间隔期间按 0 生效；必须 >= 0 且 <= 86400（24H） |

- 未知键忽略；不打印警告。旧键 `toolArgMaxChars` 已删除，不再保留 alias；它作为未知键被忽略，宽度回退到 `argsLineWidth` 默认值。
- 数值越界/类型错误时插件加载失败，错误信息带键名。
- 三个宽度只限制单行长度，不改变行数；行数仍由 `/show-tools` 的 `maxArgLines`、`/show-tools-result` 的 `maxResultLines` 控制。
- `textResultsLineWidth` 只覆盖 A/E 的正文；思考段的宽度由 `/show-thinking` 的宽度参数控制（默认 80），不受本键影响；N 异步通知不截断；K 压缩摘要只按 `/show-compact-summary` 的行数截断，不应用宽度。
- backend 只读自己关心的键；core 忽略不认识的键。
- `/output-interval`、`/show-*` 属于窗口属性：修改后立即写入 `~/.dsh-imi/window.json`，启动时恢复；`/new`、`/resume` 不重新读取。
- 共享偏好持久化 model/effort/permission/preset；窗口属性持久化 output-interval/show-*；cwd 不持久化。

## 6. 共享偏好

```text
~/.dsh-imi/model.json        { provider, model }
~/.dsh-imi/effort.json       { reasoningEffort }
~/.dsh-imi/permission.json   { permissionPreset }
~/.dsh-imi/agent-preset.json { preset }
~/.dsh-imi/cua.json           { dangerFullAccess }
~/.dsh-imi/window.json       { outputIntervalSec, showTools, showToolsResult,
                               showThinking, showCompactSummary: { maxLines }, showSubagentResult }
```

- model/effort/permission/preset 用户级共享，只共享“下一次新会话的默认值”，不覆盖另一个进程的活动会话。
- 优先级：model/effort/permission/preset 为共享偏好 > profile 配置 > DSH 默认；窗口属性为 `window.json` > profile 配置/默认值。
- `cua.json` 只保存 `/cua danger-full-access` 开关（`dangerFullAccess`，布尔值，默认 `false`，与 Web 一致）；
  缺失或损坏按默认值处理。`/cua on|off` 与 `system-input` 不在偏好里：它们是 profile `cordis.patch.yml` 中
  `ui-cua` 行的配置（与 dsh web 同款）。
- `/model`、`/effort`、`/permission` 写偏好 + 窗口；有活动会话时按 running gate 应用。
- `/new` 重新读共享偏好；`/resume` 会话覆盖显示但不回写偏好；两者都不重读 `window.json`。
- `window.json` 是窗口属性，不是“下一次新会话默认值”：启动时读取并应用到当前窗口，命令修改立即写回；缺失/损坏字段逐项回退到 profile 配置或默认值。多个 bot 进程共享同一文件，运行中不跨进程同步，last-write-wins。
- cwd 不落偏好。
- 偏好文件不写密码、session id、cwd；preset 偏好的规则见 [Agent presets](agent-presets.md)。
- 偏好文件原地覆盖写入（best-effort）；损坏/缺字段时回退，不阻塞启动。
- 机器人密码只从环境变量读取，不写日志、不写偏好、不写窗口状态。

## 7. 错误与文案

- 命令参数错误、无会话、运行中拒绝、恢复失败、找不到会话等都要回一条实时错误。
- 宿主读取类命令（如 `/sessions`）失败时回 `[错误] 命令执行失败。`；`/status` 读取失败时字段用 `--`，不额外发错误气泡。
- `/rewind <序号>`、`/tree`、`/fork` 在宿主缺少会话分叉接口（DSH 0.2.3-alpha.4 之前）时回 `[错误] 请升级 DSH 后使用该命令。`；`/rewind` 列表与 `/trees` 查看不受影响。
- 除本文给出的固定文案外，不增加额外提示。
- 普通核心命令错误不创建会话、不修改偏好；`/goal` 会先按需建会话再投递，宿主/执行错误保留该会话，不回滚。
