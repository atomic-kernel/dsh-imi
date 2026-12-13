# 命令与配置

> 本文只写用户可用的命令、running 时的行为、配置键和偏好语义。
> 输入分流、插话、`/esc` 见 [输入、插话与 `/esc`](input-turn-control.md)。

## 1. 命令表

```text
/help
/new [路径]
/resume <序号|id>
/sessions
/status
/model [provider/model]
/models
/effort <effort>
/permission [名称]
/preset [id|status]
/esc
/skills
/goal ...
/compact
/output-interval <秒>
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] [行数]
/show-compact-summary <行数>
/show-subagent-result [on/off]
/set-window-here
```

- `/stop`、`/cancel`、`/whoami` 已删除。
- `/set-window-here` 是唯一由 backend 处理的命令（不是核心命令）：`/help` 不列出；在哪个聊天发送就把窗口固定到哪里并回 `[窗口] 已固定在此处。`；详见 [消息与输入](messages-and-output.md) §1 与本文 §3。
- 一次用户气泡最多处理一条核心命令或一个 skill 调用；核心命令本身不作为 agent user message；skill 调用按普通用户输入投递。
- 命令/skill 名语法：`/` + 小写字母开头、可含小写字母/数字/`_`/`-`，后面必须是空白或结束。
- 斜杠输入先查核心命令（含 `/skills`），再查可调用 skill；命中即执行。都未命中时按普通文本处理：
  running 时是插话，空闲时是 followup。
- 前导空白后的 `/status` 不是命令；引用/正文以 `>` 开头也不是命令。
- 等待审批/问卷时，除 `/esc` 外的命令/skill 无效，不执行，也不当普通消息（例外：`/set-window-here` 由 backend 处理，模态期间同样有效）；问卷等待时还接受选项序号和 `/reply <自定义回答>`，其它输入回指导气泡。
- 无参数命令（`/help`、`/skills`、`/sessions`、`/status`、`/esc`、`/compact`）忽略多余参数；
  带参数命令按各自规则解析。`/set-window-here` 例外：带参数/多余文字时**不是**命令，
  按普通输入处理（不忽略参数）。
- `/reply` 不是核心命令：只在问卷等待时作为自定义回答语法；问卷之外，审批等待时按无效审批答案处理，其它场景按普通斜杠输入处理（先核心命令再 skill）。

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
| `/esc` | 允许 | 分层中断，见 input-turn-control |
| `/skills` | 允许 | 实时输出；不需要会话 |
| `/goal` | 按宿主命令 | 无会话时建会话后投递 |
| `/compact` | **拒绝** | 运行中不压缩 |
| `/output-interval` | 允许 | 实时命令；切换模式可能立即发送 |
| `/show-*` | 允许 | 影响之后渲染的内容 |
| `/show-compact-summary` | 允许 | 控制压缩结束气泡 `K_end` 保留的摘要行数；窗口级 |
| `/show-subagent-result` | 允许 | 控制子 agent 结论通知；窗口级 |
| `/set-window-here` | 允许 | backend 命令，不进 core；固定/切换输出窗口，模态期间同样有效 |
| 未注册 `/xxx` | 先找核心命令/skill；都未命中按普通消息 | 不报“未知命令” |

- 核心命令优先于插话；可调用 skill 按普通输入走插话/followup，不按核心命令执行。核心命令被拒绝时回错误，不退化成插话。
- 等待审批/问卷时，上表命令不适用：审批只接受 `允许`/`拒绝` 和 `/esc`；问卷只接受选项序号、`/reply <自定义回答>` 和 `/esc`（例外：`/set-window-here` 由 backend 处理，模态期间同样有效，见 §3）。
- idle 手动压缩进行中：`/new`、`/resume`、`/goal`、`/compact`、`/preset` 都拒绝，回 `压缩进行中，先 /esc 取消压缩。`；不取消压缩、不等待 `compaction/end`。`/esc` 取消压缩后该 gate 立即清除，不等 end；迟到的 end 忽略。
- `/resume` 目标=当前会话时不中断、不 reset；上表的“先中断旧 turn”只适用于实际切换。校验失败保留当前会话；实际切换时先 abort、释放旧会话，再加载目标；加载失败不回退旧会话。

## 3. 各命令

- 命令回复：dsh-imi 生成的多行列表（`/help`、`/status`、`/sessions`、`/models`、`/skills`、`/preset`）在 markdown 下用空行连接；宿主透传的 `result.text`（`/goal`、`/compact`）原样显示，不做段落化或改写。

### `/help`

- 输出固定格式：

```text
可用命令：
/help — 显示帮助
/new [路径] — 准备新会话
/resume <序号|id> — 恢复会话
/sessions — 列出最近会话
/status — 显示窗口和会话状态
/model [provider/model] — 查看/切换模型
/models — 列出可用模型
/effort <effort> — 设置推理强度
/permission [名称] — 查看/切换权限
/preset [id|status] — 查看/切换 Agent preset
/esc — 中断/取消当前交互或回合
/skills — 列出可用 skills
/goal ... — 透传宿主 goal 命令
/compact — 压缩上下文
/output-interval <秒> — 设置输出聚合间隔
/show-tools <正则> <行数> — 工具调用过滤/命令行行数
/show-tools-result <正则> <行数> — 工具结果过滤/行数
/show-thinking [on/off] [行数] — 思考显示/行数
/show-compact-summary <行数> — 压缩摘要行数
/show-subagent-result [on/off] — 子 agent 结论显示
```

- 帮助内容按实时命令发送，不带 footer；不做额外装饰。
- `/set-window-here` 是 backend 命令，不在 `/help` 输出中。

### `/skills`

- 无参数，忽略多余参数；列出可调用的（user-invocable）skills。
- 不需要会话；运行中允许；实时输出，不带 footer。
- 格式：

```text
可用 skills：
/<name> — <description>
```

- 没有 description 时只显示 `/<name>`；没有可调用 skill 时回 `没有可用的 skills。`
- 不列核心命令；命令列表见 `/help`。

### skills

- `/xxx` 命中可调用 skill 时，按普通用户输入投递；`/xxx` 后面的文本作为 skill 参数。
- skill 的列表/可用性由 DSH 宿主提供；dsh-imi 不维护第二份 skill 配置。
- 无会话时用窗口设置建会话再投递；空闲时 followup，运行中 steer。
- 成功投递后不额外发 skill 成功气泡；后续输出走正常 A/B/C/FIFO/footer；作为 steer 时仍按普通插话发 `[插话] 已进入当前回合`；slash 行算人类输入证据。
- 找不到/不可调用 skill 时按普通消息处理。
- 找到但无法加载/投递 skill 时回 `[错误] skill 执行失败：<原因>`；模型执行中的失败走正常回合错误，不额外包装。
- 等待审批/问卷时 skill 不生效。

### `/new [路径]`

- 运行中回 `当前回合运行中，先 /esc 中断后再 /new。`
- idle 手动压缩进行中回 `压缩进行中，先 /esc 取消压缩。`
- 路径不存在时递归创建（`mkdir -p`）；创建失败或目标不是目录回 `目录不存在：<路径>`。开头 `~` / `~/` 展开到 home。
- 成功回 `已准备新会话，下一条会创建会话的输入将在 <cwd> 新建。`
- 详见 [窗口与会话](window-and-sessions.md)。

### `/resume <序号|id>`

- 无参数回 `用法：/resume <序号|id>；用 /sessions 查看列表。`
- 空闲手动压缩进行中回 `压缩进行中，先 /esc 取消压缩。`
- 成功回 `已恢复会话 <id>。`
- 找不到回 `没有找到会话：<参数>。`
- 被占用回 `会话正被其他窗口或进程使用：<id>。`
- 校验失败保留当前会话并回错误；实际切换时先 abort、释放旧会话，再加载目标。
- 加载失败回 `恢复会话失败：<原因>。`；如果旧 turn 刚被中断，后面追加
  `当前回合已中断。`；不回退旧会话。
- 运行中先中断旧 turn；不重放历史；详见 [窗口与会话](window-and-sessions.md)。

### `/sessions`

- 最近 10 个，最近使用在前；`*` 标记当前会话。
- 格式：`* 1. <完整 session id> · <cwd>`；无会话回 `没有可恢复的会话。`
- 不显示标题/时间/token；详见 [窗口与会话](window-and-sessions.md)。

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

### `/esc`

- 一次 `/esc` = 按一次 Esc 键，分层处理。
- 审批中 = 拒绝；问卷中 = 第一页取消整批、后续页返回上一页；running = 中断当前 turn；
  idle 且手动压缩中 = 取消压缩；idle 其它 = 无动作。
- 详见 [输入、插话与 `/esc`](input-turn-control.md)。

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

### `/output-interval <秒>`

- 参数是非负数，可以带小数（如 `0.5`），不超过 86400 秒（24H）；其它写法回 `用法：/output-interval <秒>`。
- 成功回 `输出间隔：<秒>s`。
- `0` 立即发送；`>0` 按间隔合并。
- 即使秒数与当前值相同，也按本次设置重新处理 FIFO；FIFO 非空且生效 >0 时重新计时。
- 修改配置**不清除**临时零间隔；设置作用于当前窗口，并持久化到 `~/.dsh-imi/window.json`，启动时恢复。临时零间隔、目标 A 与 FIFO 处理见 [完整块与输出顺序](output-flow.md) 3.2。

### `/show-tools`、`/show-tools-result`、`/show-thinking`

- `/show-tools <正则> <行数>`：工具调用过滤；行数只对 bash 命令行生效。
  - 默认 `.*`、1 行。
  - 无参数：显示当前设置，例如 `工具调用过滤：/.*/，命令行最多 1 行。`
  - 成功回 `工具调用过滤：/<正则>/，命令行最多 <n> 行。`
- `/show-tools-result <正则> <行数>`：结果过滤/行数；只在对应调用可见时生效（见 [工具与渲染](tools-and-rendering.md)）。
  - 默认 `.*`、3 行；正则/行数缺失或非法时回 `用法：/show-tools-result <正则> <行数>`。
  - 无参数：显示当前设置，例如 `工具结果过滤：/.*/，最多 3 行。`
  - 成功回 `工具结果过滤：/<正则>/，最多 <n> 行。`
- `/show-thinking [on/off] [行数]`：
  - 默认 `on`、3 行。
  - 无参数：显示当前状态，例如 `思考：on，最多 3 行。`
  - `on`/`off` 后的行数可省略；省略时行数设为 3。带行数时必须是整数且 `>= -1`。
  - 成功回 `思考：<on|off>，最多 <n> 行。`
  - 参数不是 `on`/`off`、或行数非法时回 `用法：/show-thinking <on|off> [行数]`，保持旧设置。
- 行数 `-1` = 不限制；`0` = 只显示头部，不显示内容；其它值必须是整数且 `>= -1`，否则回用法错误并保持旧设置。
- 正则按 JS 正则语法，区分大小写；语法是“最后一个空格前是正则，最后一段是整数”。
  没有整数或正则非法时回对应命令的用法（如 `用法：/show-tools <正则> <行数>`），
  保持旧设置。
- 只影响之后渲染的内容，不重写已发送气泡；设置持久化到 `~/.dsh-imi/window.json`，启动时恢复。
- 问卷提示和 `ask_user_question` 的调用/结果不使用 `/show-tools`/`/show-tools-result`；问卷走专用格式和指导气泡，见 [工具与渲染](tools-and-rendering.md) §12。
- 详见 [工具与渲染](tools-and-rendering.md)。

### `/show-compact-summary <行数>`

- 控制压缩结束气泡 `K_end` 保留的摘要行数；默认 `3`。`K_start`、`K_abort` 不受影响。
- 无参数：回当前值，例如 `压缩摘要：最多 3 行。`。
- 成功回 `压缩摘要：最多 <行数> 行。`。
- 行数必须是整数且 `>= -1`：`-1` 不限制；`0` 只显示头部（`[压缩] 压缩已结束，当前ctx …`，不带“摘要：”）；`n` 保留前 `n` 行，超出时追加一行 `...`。不应用宽度截断。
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

- 唯一由 backend 处理的命令，core 不感知：`/help` 不列出，`/` 补全由 backend 自行附加。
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
  `fake-tui`、`qq`、`wechat`、`telegram`、`feishu`、`wecom`、`dingtalk`、`discord`、`slack`、`whatsapp`；具体配置见各自
  `backends/<短名>/docs/README.md`。
- backend 专用配置和通用配置在同一个 `config` 下扁平排列。
- 同一 profile 可以用环境变量跑多个 bot 进程；不同 backend 用不同 profile。

示例：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: fake-tui
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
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
| `server` | 必填（fake-tui） | fake-tui 聊天服务地址 |
| `usernameEnv` | `DSH_IMI_USERNAME` | bot 用户名环境变量名 |
| `passwordEnv` | `DSH_IMI_PASSWORD` | bot 密码环境变量名 |
| `allowedUsers` | `[]` | 空 = 不限制；否则按用户名白名单 |
| `outboundQuote` | `none` | `none` / `last-input` |
| `preset` | `standard`（名册默认） | 新会话的 preset 默认值；共享偏好 `agent-preset.json` 优先 |
| `provider` / `model` | DSH 默认 | 偏好缺失时的默认路由 |
| `reasoningEffort` | `max` | 偏好缺失时的默认推理强度 |
| `permissionPreset` | DSH 默认 | 偏好缺失时的默认权限 |
| `toolSettleDelayMs` | `500` | 工具合并窗口；`0` = 不等待；必须 >= 0 |
| `argsLineWidth` | `150` | call 侧单行最大字符数（bash 命令行、read/write/edit 路径、通用参数）；正整数 >= 1 |
| `toolResultsLineWidth` | `500` | 工具结果/错误文本单行最大字符数；正整数 >= 1 |
| `textResultsLineWidth` | `10000` | A/E 思考与正文单行最大字符数；正整数 >= 1 |
| `separator` | `〰︎〰︎ .｡oO ( 🐳 ) 〰︎〰︎` | 仅 plain 的段/块分隔行；单行字符串，允许空串（等价空行），不允许换行 |
| `markdown` | `false` | 是否启用 markdown 渲染；只影响 render 文本和拼接，不改变块/FIFO/footer 生成 |
| `outputIntervalSec` | `0` | 配置值；启动时若 `window.json` 有有效值则以其为准；0 立即，>0 聚合；临时零间隔期间按 0 生效；必须 >= 0 且 <= 86400（24H） |

- 未知键忽略；不打印警告。旧键 `toolArgMaxChars` 已删除，不再保留 alias；它作为未知键被忽略，宽度回退到 `argsLineWidth` 默认值。
- 数值越界/类型错误时插件加载失败，错误信息带键名。
- 三个宽度只限制单行长度，不改变行数；行数仍由 `/show-tools` 的 `maxArgLines`、`/show-tools-result` 的 `maxResultLines` 控制。
- `textResultsLineWidth` 只覆盖 A/E 的思考与正文；N 异步通知不截断；K 压缩摘要只按 `/show-compact-summary` 的行数截断，不应用宽度。
- backend 只读自己关心的键；core 忽略不认识的键。
- `/output-interval`、`/show-*` 属于窗口属性：修改后立即写入 `~/.dsh-imi/window.json`，启动时恢复；`/new`、`/resume` 不重新读取。
- 共享偏好持久化 model/effort/permission/preset；窗口属性持久化 output-interval/show-*；cwd 不持久化。

## 6. 共享偏好

```text
~/.dsh-imi/model.json        { provider, model }
~/.dsh-imi/effort.json       { reasoningEffort }
~/.dsh-imi/permission.json   { permissionPreset }
~/.dsh-imi/agent-preset.json { preset }
~/.dsh-imi/window.json       { outputIntervalSec, showTools, showToolsResult,
                               showThinking, showCompactSummary: { maxLines }, showSubagentResult }
```

- model/effort/permission/preset 用户级共享，只共享“下一次新会话的默认值”，不覆盖另一个进程的活动会话。
- 优先级：model/effort/permission/preset 为共享偏好 > profile 配置 > DSH 默认；窗口属性为 `window.json` > profile 配置/默认值。
- `/model`、`/effort`、`/permission` 写偏好 + 窗口；有活动会话时按 running gate 应用。
- `/new` 重新读共享偏好；`/resume` 会话覆盖显示但不回写偏好；两者都不重读 `window.json`。
- `window.json` 是窗口属性，不是“下一次新会话默认值”：启动时读取并应用到当前窗口，命令修改立即写回；缺失/损坏字段逐项回退到 profile 配置或默认值。多个 bot 进程共享同一文件，运行中不跨进程同步，last-write-wins。
- cwd 不落偏好。
- 偏好文件不写密码、session id、cwd；preset 偏好的规则见 [Agent presets](agent-presets.md)。
- 偏好文件原子写入；损坏/缺字段时回退，不阻塞启动。
- 机器人密码只从环境变量读取，不写日志、不写偏好、不写窗口状态。

## 7. 错误与文案

- 命令参数错误、无会话、运行中拒绝、恢复失败、找不到会话等都要回一条实时错误。
- 宿主读取类命令（如 `/sessions`）失败时回 `[错误] 命令执行失败。`；`/status` 读取失败时字段用 `--`，不额外发错误气泡。
- 除本文给出的固定文案外，不增加额外提示。
- 普通核心命令错误不创建会话、不修改偏好；`/goal` 和 `/<skill名>` 会先按需建会话再投递，宿主/执行错误保留该会话，不回滚。
