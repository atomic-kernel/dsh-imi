# 需求定义记录（待审核）

> 本轮按“参考 dsh-tui、尽可能简单、复杂的不做”把剩余需求定义完了。
> 用户可见行为已经写进各需求文档；下面是对照表，方便直接审核。
> 本文件是审阅快照，不是规范；与各需求文档冲突时以需求文档为准。
> 若无异议，本文件可以只保留“明确不做”和“验收待补”。

## 1. 本轮定义

### 输入与命令

- 斜杠输入先查**核心命令**（含 `/skills`），再查可调用 skill；命中即执行；都未命中才按普通文本处理。
- `/skills` 无参数，列可调用 skills；不需要会话。
- `/<skill名>` 按普通用户输入投递：无会话建会话，空闲 followup，运行中 steer；成功不额外发实时气泡，输出走正常 A/B/C；slash 行算人类证据。
- `/whoami` 删除；不扩展 backend 身份接口。
- 未注册 `/xxx` 不报错，running 时当插话，空闲时当 followup。
- `/stop`、`/cancel` 删除，统一 `/esc`。
- `/preset [id|status]`：查看/切换官方 agent preset（standard/ptc/minimal/cordis）；运行中拒绝；已开始的会话锁定，只保存下一次默认；默认值持久化到 `~/.dsh-imi/agent-preset.json`。
- profile 可用 `@deepseek-harness-imi/dsh-imi/preset-patch` 行按 dsh-tui 同形配置替换 preset 内 row config；从 dsh-tui 迁移只改 `name`。
- 不额外实现 plan UI/命令；`/plan` 不是核心命令，按普通消息。官方 preset 自带的 plan mode 工具/提示按 preset 组成可用。

### 窗口固定（/set-window-here）

- 启动后首条有效输入自动固定窗口（不需要命令、无回执）；固定后只有本窗口的输入有效，其它聊天静默忽略（不回复、不提示、不进 core）。
- `/set-window-here`：唯一 backend 命令，任何聊天可用，固定/切换窗口并回 `[窗口] 已固定在此处。`；任何状态可用（含等待审批/问卷——有意优先于模态，解决输出串到别的聊天框的问题）。
- 识别：剔 `@bot` 后整条（trim）恰为命令；引用回复以正文识别；带参数/多余文字不算命令，按普通输入处理。
- 固定是聊天级（非用户级）、不持久化（重启后重新首条固定）；回执失败不回滚固定。
- 命令受 allowedUsers 约束；名单为空时任何能驱动 bot 的聊天成员都可抢窗口（安全提醒见 [消息与输入](messages-and-output.md) §1）。
- 不做：被忽略输入的提示、旧窗口迁出通知、按用户路由、固定持久化。

### `/esc`

- 一次 `/esc` = 按一次 Esc 键，分层：审批 > 问卷 > 中断 turn > 取消 idle 手动压缩 > 无动作。
- 审批：拒绝，回 `[审批] 已拒绝。`
- 问卷第一页：取消整批，回 `[问卷] 已取消。`
- 问卷后续页：返回上一页，回 `[问卷] 回到第 <n> 题。` 并重发上一页。
- running：中断当前 turn；不单独回执，回合结束时输出回合结束提示（用户取消是 `[INFO: 回合已中断]`）。
- 有未领取的消息：中断 + 清空 inbox（所有还没被领取的消息，含尚未被领取的唤醒锚点）+ 每条丢失的消息各一条提示（`[INFO] 消息已丢弃。`；那条是唤醒锚点时为 `[WARNING] 消息可能未送达。`）（不要求列出内容）。
- idle 且手动压缩中：取消压缩，回 `[已取消] 压缩已停止。`；之后 `/new`、`/resume`、`/compact` 可立即执行，不等待 `compaction/end`。
- idle 其它：静默无动作。

### 会话

- `/new` 运行中拒绝：`当前回合运行中，先 /esc 中断后再 /new。`
- `/new`、`/resume`、`/compact` 在 idle 手动压缩中拒绝：`压缩进行中，先 /esc 取消压缩。`
- `/new` 成功：`已准备新会话，下一条会创建会话的输入将在 <cwd> 新建。`
- `/resume` 先检查目标可用；目标=当前不切换；实际切换时先 abort/释放当前会话，再加载目标；加载失败不回退旧会话。
- `/resume` 成功：`已恢复会话 <id>。`
- 找不到：`没有找到会话：<参数>。`
- 被占用：`会话正被其他窗口或进程使用：<id>。`
- 加载失败：`恢复会话失败：<原因>。`；如果旧 turn 刚被中断，追加 `当前回合已中断。`
- `/sessions`：最近 10 个，最近在前，`* 1. <id> · <cwd>`；无会话 `没有可恢复的会话。`
- `/status`：固定 `session/cwd/model/effort/permission/status/ctx` 行；无会话只有
  `session: none` + `next: ...`。

### 插话

- running、无交互、非命令 → steer。
- 被下一步取走（claim）时发 `[插话] 已进入当前回合`；提交/排队不发。同一 run 的后续 turn 仍算成功；压缩结束后的 run 领取 latch 的消息时，第 2 条起同样成功。该成功气泡同时是 running-only 状态气泡（兼消息终态），不是 run 起始标记，不额外开 run 计数格。
- 同步拒绝：`[插话] 未送入：<原因>`；它是该消息的首个终态，关闭计数格，不是 running 状态气泡。
- 任何普通消息在可见前丢失都必须发提示，只有两条：`[INFO] 消息已丢弃。`（当作没发送，关闭计数格；投递失败、被丢弃或被撤回时用，每条消息各发一条）；`[WARNING] 消息可能未送达。`（不扣，计数此后不保证；唤醒锚点被丢弃或被撤回、已领取但没进入模型时用）（同步 steer 拒绝见 `[插话] 未送入`，不在此列）；只有窗口完全不能输出时才只记日志。
- run 结束（`running → idle`）时还没被领取的消息由 core 代用户撤回，每条发一条 `[INFO] 消息已丢弃。`（唤醒锚点为 `[WARNING]`），不留到下一次唤醒；见 [状态显示与转变时序](status-flow.md) §3.3。
- 只有发送通道失败才用 `[发送失败] 消息未送达。`（UB）。

### 审批

- 只支持 `允许` / `拒绝`；不支持 always。
- 提示固定三行：`[审批] <工具>`、`原因：...`、`回复：允许 / 拒绝；/esc 拒绝`。
- 精确匹配 `允许` 或 `拒绝`；其它回 `无效回复...` 并重发提示。
- 不设超时；等待回答、`/esc`、宿主取消或切换。

### 问卷

- 一页一题（一泡），选项从 1 编号；提示固定为 `[问卷] (<n>/<N>) <问题>` + 选项 + `/reply <自定义回答>`，不受 `/show-tools`/`/show-tools-result` 影响，不显示普通工具卡。
- 只接受：选项序号（多选逗号分隔，如 `1,2,3`）、`/reply <自定义回答>`、`/esc`。
- 单选必须恰好一个序号；选项文字不再直接作为答案；自定义答案必须用 `/reply`。
- 其它输入（包括普通文本、命令/skill、空 `/reply`、`1,2 文字`）回一条指导气泡，不重发题目、不送 agent。
- 第一页 `/esc` 取消整批；后续页 `/esc` 返回上一页并重发上一页。
- 不支持“选中若干项 + 自定义”的混合多选。
- 与 dsh-tui 的差异：自定义答案必须用 `/reply`，选项只认序号、不认选项文字；问卷提示不显示普通工具卡，也不受 `/show-*` 影响。
- 不设超时；等待回答、`/esc`、宿主取消或切换。

### 输出与工具

- A/B 的工具窗口是需求：`toolSettleDelayMs` 默认 500ms；A 即使没有 tool-call 也启动，B 有自己的窗口，0 表示不等待；C/E 不受窗口影响。有别的输出要先发出时（其它块入 FIFO、非 interval 定时器的 flush），窗口提前结束。详见 [完整块与输出顺序](output-flow.md)。
- 临时零间隔：用户消息、每个 `turn/start`、审批/问卷展示期间生效 interval 临时 0；用户消息持续到模型可见后首条可发送 A，`turn/start` 持续到该 turn 首条 A，审批/问卷持续到交互结束；`idle` 强制恢复（idle 标记/状态显示见 [状态显示与转变时序](status-flow.md)）；`/output-interval` 修改配置不清除临时零间隔。详见 [完整块与输出顺序](output-flow.md) 3.2。
- 独立结果：`[工具结果] <工具名>(callId: <callId>)` + 结果；错误在头部后加 `[dsh错误：工具失败]` 标记。
- 尝试：首行固定 `[WARNING: 非完整块] assistant/attempt`，其后复用 A 的思考/正文渲染；不显示 `[尝试]`、不合并。
- 异步：展示 `tool-jobs` / `subagent-settled` / `agent-message` / `team-message` /
  `webhook` / `schedule`，标签 `[任务]` / `[子 agent]` / `[agent]` / `[team]` /
  `[webhook]` / `[schedule]`；最多 20 行；不去重、不扩展来源；N 是普通 FIFO 完整块，
  footer 在 flush 时生成。该白名单只决定 N 的内容/展示，不是状态证据的完备清单；非用户唤醒由自动唤醒标记表示，不依赖可见 N。
- `/show-subagent-result` 默认 on，控制 `[子 agent]` 结论；主 agent→子 agent 的消息/工具调用
  仍是 tool/call，不受影响。off 只隐藏结论，不隐藏唤醒；非用户唤醒每个 run 立即发 `[状态变更] 模型自动唤醒`，不受本开关影响。
- `/show-compact-summary <行数>` 默认 3 行（-1 不限制）；压缩块 K_start、K_end、K_abort 都是实时输出，不进入 FIFO、不带 footer，K_start、K_end 带当前 ctx，K_end 另带最多 N 行摘要。压缩期间（`compaction/start` 到 `compaction/summary` 或 `compaction/end` 先到者）生效 interval 临时为 0，结束后恢复。
- 思考：`[思考] · 12s` + 文本；整数秒、>=1s 显示；默认 on、3 行；按 dsh-tui 活跃区间口径用 data.stream 重建，接受少量偏差。
- bash：剥离末尾状态行（exit 0 不显示），按 `[stderr]` 行拆 stdout/stderr；默认 3 行预算，两路各 `ceil(N/2)` 并互相借额度。
- read/write/edit：路径 + 结果文本；write/edit 用 `meta.diffs` 显示 `-`/`+` 行（write 新建无 diff）。
- glob/grep：调用头显示 pattern（+ path / include）；结果优先用结构化 meta 渲染路径或 `line: text` 行，截断时追加 `... (N total)`。
- present：调用头显示文件数；结果优先用 `Presented` 绝对路径，按位置配对参数里的 description。
- job_output/job_kill/job_list：调用头只显示 job id/列表；job_output 末尾 `[status: ...]` 作为预算外状态行，job_kill/job_list 保持宿主文本。
- 通用工具：不显示时长；错误只显示 `name: code — detail`。
- footer 固定为：
  `ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s`
  缺失分别用 `--/-- (--%)`、`-- tps`、`ttft --`；tps 整数、ttft 1 位小数。
- 回合结束提示：`turn/end` 不是 `completed` 时输出一个完整块——用户取消 `[INFO: 回合已中断]`；`max-tokens` 是 `[WARNING: maxTokens超限，回合已中断]`；其它是 `[WARNING: 未知错误，回合已中断]` 加 reason 原始 JSON；不解析错误内容。
- `/goal`、`/compact` 失败且宿主无输出：`[错误] 命令执行失败。`；成功无输出时 `/goal` 不发，`/compact` 回 `上下文已压缩。`。
- 发送通道失败：`[发送失败] 消息未送达。`，无 footer，不递归；可能排在之后已发出的输出后面。

### 状态显示

- 状态判定以计数为准：每条普通用户消息开一个格，每个自动唤醒标记开一个格；idle 标记或消息的首个终态（成功/未送入/`[INFO]`；普通消息投递前的 skill/命令失败 `[错误]`）关格；每条 `[INFO]` 关闭它对应那条消息的格；`[WARNING] 消息可能未送达。` 不扣，出现后计数不保证。count > 0 ⇒ running；count = 0 ⇒ 没有未结算消息/自动标记，按最后一条状态气泡回扫（正常单 agent、无切换路径下为 idle；`/resume` 等切换后见 status-flow §1.3 caveat）。`[插话]` 成功是 running 状态气泡兼消息终态，不额外开 run 格。
- idle 手动压缩期间收到的普通消息：消息等待压缩结束；该消息不开关计数格、不算 running 证据；压缩结束后再处理。
- running→idle 用 idle 标记（idle footer 或 D）；idle→running 用户唤醒不发用户起始气泡，非用户唤醒发 `[状态变更] 模型自动唤醒`；后续非锚点 claim 的 `[插话]` 成功是补充 running 证据，但不是起始气泡。
- 正常路径下，普通消息最终没有成功时，一定有一条丢失提示，或者由所在 run 的 idle 标记结算；run 结束时还没被领取的消息由 core 撤回并逐条发 `[INFO] 消息已丢弃。`，idle 之后不留未领取的普通消息。
- `[插话] 已进入当前回合` 覆盖同一 run 的后续 turn、latch 第 2 条起等所有“非唤醒锚点被 claim”的消息；唤醒锚点不发成功，其终态是 run 的 idle 标记。成功必须在 idle 标记之前；它同时是 running-only 状态气泡，但不额外开 run 格。
- 异步 job/subagent 等唤醒：非用户 `idle→running` 时发 `[状态变更] 模型自动唤醒`，无 footer、不显示具体工具/事件；它不撤回之后才到的 N，N 的展示仍按白名单/`/show-*`。见 [状态显示与转变时序](status-flow.md) §3.4。
- 多消息时哪条是唤醒锚点见 status-flow §1.1；用户消息与自动唤醒并发时，归因由实现定义，以计数平衡为约束（status-flow §3.4）。

详见 [状态显示与转变时序](status-flow.md)。

### 配置

- 配置键/defaults 固定为 [命令与配置](commands-and-config.md) 第 5 节。
- `/output-interval`、`/show-*` 属于窗口属性，持久化到 `~/.dsh-imi/window.json`，启动时恢复。
- 未知配置键忽略；数值越界导致插件加载失败。
- 偏好持久化 model/effort/permission/preset；窗口属性持久化到 window.json。

### 失败提示与未定义行为

- 规范定义见 [需求文档 · 失败提示与未定义行为](README.md#失败提示与未定义行为)。
- 摘要：UB 按原因判定，不按“看起来像失败”的文案判定。发送通道 false/throw、未捕获异常、设计不变量被破坏才算 UB；命令错误、审批拒绝、问卷取消/指导、预期输入丢弃/未送达、blocked、turn error 等都不是 UB。
- `[发送失败] 消息未送达。` 只表示发送通道失败，`[ERROR] dsh-imi内部异常` 只表示 core 事件处理出现未捕获异常，两者是 UB 可见标志；`[INFO] 消息已丢弃。`、`[WARNING] 消息可能未送达。`、回合结束提示、`[错误] 命令执行失败。` 都不是 UB。
- UB 可先于提示发生，但发生后只要窗口还能输出，必须在有限时间内出现异常提示；UB 之后行为/顺序/状态/恢复均不承诺。

## 2. 明确不做（保持简单）

- 不做审批 always / 审批理由输入。
- 不做混合多选（已选 + 自定义）。
- 不做一条气泡回答多题。
- 不做 conversation 历史重放、session 标题、后台会话面板。
- 不做后台会话：任何切换前先停止当前会话（`/new` 运行中拒绝、`/resume` 先中断旧 turn），旧会话 dispose；这是有意与 dsh-tui 的 park 行为不同。
- 不做工具时长；不做富卡片/行号视图；bash 只按文本约定拆分 stdout/stderr 和末尾状态行。
- 不做异步通知去重、来源扩展、生成式摘要。
- 不做 `/whoami`、backend bot 身份接口。
- 不额外实现 plan UI/命令；`/plan` 不是核心命令，按普通消息。官方 preset 自带的 plan mode 工具/提示按 preset 组成可用。
- 不做 preset picker；只支持 `/preset <id>` 列表/切换。内置官方四个 preset，不包含 dsh-tui 的 liangshen。
- 不做交互超时。

## 3. 仍未定

- 无用户可见行为未定。
- 验收黄金样例待补（建议 `docs/requirements/acceptance.md`），不影响开始实现。

## 4. 审核重点

1. `/xxx` 先核心命令（含 `/skills`）再 skill，找不到当普通输入；`/skills` 只列表。
2. `/esc` 在问卷后续页是“返回上一页”，不是取消整批。
3. `/resume` 先检查目标可用；实际切换时 abort/释放旧会话再加载，加载失败不回退；不 park、不重放历史；任何切换都不留后台会话。
4. 审批只支持允许/拒绝。
5. 问卷只接受序号/`/reply`/`/esc`，不支持选项文字、混合多选；问卷不显示工具卡，不受 `/show-*` 影响。
6. 异步展示六类，不去重。
7. footer 固定格式和 `--` 占位。
8. `/show-compact-summary` 默认 3 行、`/show-subagent-result` 默认 on。
9. A/B 的工具窗口（`toolSettleDelayMs`，默认 500ms）是需求，不是可删的实现细节；C/E 不受窗口影响。
10. 正常路径下，没有成功的普通消息必须被某个 run 领取，不能静默丢弃；run 结束时还没被领取的消息由 core 撤回并逐条发 `[INFO] 消息已丢弃。`，不留到下一次唤醒。`[插话]` 成功覆盖非唤醒锚点的领取，必须在 idle 标记之前；它同时是 running-only 状态气泡，但不额外开 run 格；唤醒锚点不发成功。
11. N 白名单只是内容策略；非用户唤醒由自动唤醒标记表示，不能把白名单当成完整唤醒清单。自动唤醒标记只表示唤醒，不显示工具/source/job id；之后才到的 N/用户消息仍按各自规则显示，不撤回标记；已发出的标记不因后来的 steer 取消。
12. `/set-window-here` 是 backend 命令：首条输入自动固定、其它窗口静默忽略、模态期间可用、`/help` 不列、带参数不算命令；有意优先于审批/问卷模态。
