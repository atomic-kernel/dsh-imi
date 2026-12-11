# 状态显示与转变时序

> 请先阅读：[完整块与输出顺序](output-flow.md)。本文依赖其中的完整块、OutputFifo、flush 与临时零间隔模型，不重复定义这些概念。
> 本文定义用户如何从气泡判断 running/idle，以及 running→idle、idle→running 的可见时序一致性。
> footer 格式/指标见 [状态与底栏](status-footer.md)；消息分流、插话成功/未送达见 [输入、插话与 `/esc`](input-turn-control.md)。
> 事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)、[DSH 异步消息](../research/dsh-async-events.md)。
> UB（按原因判定：发送通道失败、未捕获异常、不变量破坏）出现后按 [需求总原则 · 失败提示与未定义行为](README.md#失败提示与未定义行为) 处理；本文后续状态保证不再适用。预期错误文案（命令错误、丢弃/未送达、blocked、turn error 等）不是 UB。

## 0. 需求核心目标

让用户在**有限时间内**知道感知到单板的运行状态，通过观测到新弹出的状态气泡，或者推断（通过自身输入消息和引用逻辑计数关系，见下文）。

合同化表述：

用户从 T0 开始观测当前状态；开始观测时具备完整消息历史记录，等待`有限时间p`后到达 T1，期间用户不进行任何输入/操作：
1. T0–T1 之间，若 T0.5 时刻弹出状态气泡（见下文），用户可以推断 [ T0.5 - p, T0.5 ]之间某时刻发生了状态变化，或者那时的状态，即气泡所指示的状态变更/所处状态。
2. T0–T1 之间未发生任何可观测变更时，用户可推断状态仍为 T0 时刻的状态（运行或停止）。

“有限时间”指：能覆盖所有实时时长的时间 —— 此为抽象表述，从人类视角看可能就是1-2s

实时：
1. 用户输入消息 -> core_input()
2. backend_send() -> 出气泡
3. 运行非阻塞&&非无限循环的js代码（可以认为运行dsh的机器无限快）
4. 有限个实时时长叠加，结果仍是实时的

非实时：
1. 等待模型推理结果（如一轮思考结束）
2. 等待可能阻塞性工具的调用结果返回，如bash sleep
3. 等待非0 `output-interval` 聚合
4. 用户输入->打印 `[插话]` 成功气泡：它要等模型当前这一轮思考结束，可能很久

---

## 1. 状态证据

### 1.1 状态气泡

- **状态气泡**：带 footer 的完整块聚合气泡（footer 为 `running` 或 `idle`）、D、自动唤醒标记，以及 `[插话] 已进入当前回合`（running-only，兼消息终态）。
- **自动唤醒标记**：`[状态变更] 模型自动唤醒`，无 footer、无指标、不进 FIFO；只在**非用户** `idle → running` 时发，每个自动 run 至多一条；即时、无条件、不被 `/show-*` 过滤、不被可见 footer/N/`[插话]` 成功取消。
- **D**：`[状态变更] idle`，无 footer。
- **idle 标记**：`running → idle` 的 idle flush 产生的聚合气泡（带 `idle` footer），或 D。它唯一表示 running→idle；手动压缩产生的 K 气泡带 `idle` footer 时也不是 idle 标记。
- **running 气泡**：任何带 `running` footer 的状态气泡、自动唤醒标记，以及 `[插话]` 成功。
- **`[插话]` 成功**：`[插话] 已进入当前回合`，running-only 状态气泡（兼消息终态），无 footer、不进 FIFO；不额外开 run 格，只关闭该消息自己的格；必须在 run 的 idle 标记之前。
- **无状态气泡**：实时命令回复、审批/问卷提示、问卷指导气泡、错误、`[插话] 未送入`、`[已中断]`/`[已取消]`/`[发送失败]`/`[消息]` 已丢弃/未送达/可能未送达 等状态提示。它们不构成 idle 标记；其中 `[插话] 未送入`、`[消息]` 已丢弃/未送达、普通消息投递前的 skill/命令失败 `[错误]` 会关闭对应消息或该批消息的计数格，其它提示不影响计数。
- **唤醒锚点（wakeEvidence）**：唤醒本次 run 的那条 core 普通用户消息。直接用户唤醒取 core `followup/steer` 调用栈内观察到 `idle→running` 的消息；latched/abort re-kick 取翻转时 core 台账 pending 中按到达顺序最早的一条普通用户消息；自动唤醒没有用户唤醒锚点。

没有任何固定的唤醒标记窗口、arm/cancel、“run 开始时已有合格用户消息则抑制”的规则。

### 1.2 计数规则（用户侧）

```text
count 初始为 0。

+1：我发出一条普通用户消息（实时命令、审批回答、问卷回答不算）；可见手动压缩期间发出的消息按压缩期间计数例外推迟开格。
+1：出现一条 [状态变更] 模型自动唤醒。
-1：出现一个 idle 标记（idle footer 聚合气泡或 D）。
-1：某条普通用户消息的首个终态：
      [插话] 已进入当前回合 / [插话] 未送入：<原因> /
      [消息] 已丢弃。 / [消息] 未送达。 /
      普通消息投递前 skill/命令失败的 [错误]
批量：每个该批未结算普通消息各 -1（一条提示关闭全部）

count > 0 ⇒ running
count = 0 ⇒ 没有未结算消息/自动标记；按 §1.3 回扫最后一条状态气泡
            正常单 agent、无切换路径下为 idle；切换/reset 后见 §1.3 caveat
```

约束：

- **停泊/未结算 pending 例外**：见 §3.3；该例外下 idle 后仍有 pending 时，不承诺仅凭气泡/count 推断 running/idle。
- **唤醒锚点不通过 `[插话]` 成功关闭**：它的终态是所在 run 的 idle 标记。锚点消息自己开一格，run 的 idle 标记关它。
- **`[插话]` 成功不是 run 计数格**：它是 running 状态气泡兼消息终态，只关闭该消息自己的格，不额外开 run 格；idle 标记仍关闭锚点/自动标记格。
- **非唤醒锚点消息**被 run 领取时，claim 时发 `[插话] 已进入当前回合`，关闭该消息的格子。覆盖 steer、维护/压缩 latch 的第 2 条起、parked steer、跨 idle 被新 run 领取的非锚点消息。
- **结局去重**：每条消息在发送时开格；若它在成为唤醒锚点前被丢弃/未送达，该终态关闭它，不构成双扣。成为锚点后，close 是该 run 的 idle 标记；锚点的丢弃/未送达属异常路径，不重复扣，状态推断不保证异常路径。成功之后到达的 `[消息] 未送达。` 只是纠正通知，不再扣 count。
- **批量提示**：一次 `/esc`、`/resume`、切换或 claimed 批量未可见产生的单条 `[消息] 已丢弃。`/`[消息] 未送达。`，关闭该批全部未结算普通消息的计数格（已由成功/锚点关闭的除外）；用户不需要按条数匹配。批量提示不是 idle 标记。
- **skill 失败**：`/<skill名>` 是普通消息；若它在**投递前**因 skill/命令失败收到 `[错误] ...`（`[错误] 命令执行失败。`/skill 错误），该错误是它的首个终态，关闭计数格。run 内的 skill 失败不在此列（消息已投递，计数格由 run 的 idle 标记关闭）；`[错误] 当前回合失败。` 是 turn error，绝不作为消息终态；核心命令错误没有开格，也不影响计数。
- **旧 idle 标记**：无论显示多晚，每个 idle 标记关一个已开的 run 格子；用户不需要知道它属于哪个 run，只要总数平衡。
- **压缩期间计数例外（原文“压缩 A”）**：可见手动压缩（`compaction/start..end`）期间，K 块不是 idle 标记，也不开关计数格；期间收到的普通消息在压缩结束后的翻转（成为锚点）或领取（非锚点成功）时刻才开/关。压缩期间状态仍按最后状态气泡（通常 `idle`）。
- **零并发稳态**可退化为一句：我发的每条未插话消息欠一个 idle 标记；新的 idle 标记还掉最老的一笔欠账；还有欠账（或有在途消息）⇒ running；没有 ⇒ idle。
- **scope**：计数保证的作用域 = 当前可见窗口（单人 DM 或群聊）。多用户 DM 时，来自不可见 run 的 idle 标记可能造成负计数（窗口固定后输出点不再串台，见 [消息与输入](messages-and-output.md) §1）；单窗口模型不保证跨用户计数，以当前窗口可见状态为准。

### 1.3 判定规则

- 从最后一条消息往前找，跳过无状态气泡；第一条状态气泡表示当前状态（footer / D / 自动唤醒标记 / `[插话]` 成功）；D 直接表示 idle，自动唤醒标记直接表示 running。
- 但有未结算的普通用户消息或自动唤醒标记时，以计数为准：`count > 0` 即 running，即使最后一条状态气泡是旧的 D（停泊 pending 例外见 §3.3）。
- 没有状态气泡、也没有未结算消息/异步唤醒证据时，视为未运行。
- 无状态气泡不改变 footer 状态，但 `[插话] 未送入`/未送达等提示会关闭对应消息的计数。
- idle 标记必须在有限时间内进入发送链；它是本轮 run 的最后一条状态气泡。
- idle→running 正常不发用户起始气泡；用户唤醒由未结算消息/计数证明，非用户唤醒由自动唤醒标记证明；后续非锚点 claim 的 `[插话]` 成功是 running 状态气泡，但不是起始气泡。
- 上述保证只针对单个 agent、无切换场景。`/resume` 等切换后旧 agent 的 idle 事件可能被过滤/丢弃；切换后不保证最后状态气泡与 `/status` 一致，以 `/status` 或新 run 的输出为准。

```text
running ── idle 标记（idle footer 或 D，有限时间内） ──► idle
   ▲                                                 │
   │ 普通用户消息（开 count 格）/ 自动唤醒标记 / 可见 N / [插话] 成功 │
   └─────────────────────────────────────────────────┘
```

---

## 2. running → idle

- idle 标记是该 run 的最后一条状态气泡；该 run 之前产生的所有状态气泡必须排在 idle 标记之前。
- idle 标记之后、下一次 idle→running 之前，不应再出现 running 状态气泡（含 `[插话]` 成功）。否则最后一条状态气泡会显示 running，与已停止矛盾。
- 如果 idle 后出现 running 状态气泡（带 `running` footer 的聚合气泡、自动唤醒标记或 `[插话]` 成功），只能解释为该 idle 已被唤醒（新 run 的输出、自动唤醒标记、新 run 的 claim），不能是旧 run 的补发。旧 run 的迟到块（例如 C）不能排到 idle 之后；实现必须保证旧 run 的完整块先于 idle 标记进入发送链。C 只覆盖 `turn/end` 之前到达的 `tool/result`；`turn/end` 之后到达的 result 按孤立 result 处理，不产生 C。
- `[插话] 已进入当前回合` 是 running-only 状态气泡，但只属于当前 run：它必须在当前 run 的 idle 标记之前，不能在 idle 之后补发。如果消息在当前 run 结束后（idle 之后）才被取走，它属于新 run；此时是否发成功取决于它是不是新 run 的唤醒锚点（见 §3.1），成功时作为新 run 的 running 状态气泡。
- 这里的“取走”指主 agent 领取该消息（下一步会带上它），不等待模型可见；同一 run 的后续 turn 仍算成功；run 已 idle 后领取不算旧 run 的成功，按新 run 的唤醒锚点规则判断。
- 每个 run 恰好一个 idle 标记（发送成功时）：聚合气泡的 `idle` footer 或 D，二选一。它关闭该 run 的唤醒锚点格子或自动唤醒标记格子；`[插话]` 成功不关闭 run 格子。
- 手动压缩的 K 块即使 footer 是 `idle`，也不是 idle 标记、不关闭 run 格子；它不参与计数。
- 发送失败、reset/agent dispose 时不保证 idle 标记可见；计数也不保证。idle footer 聚合气泡发送失败时不改发 D，只走通用 `[发送失败]`；该 run 无可见 idle 标记。

---

## 3. idle → running

idle→running 正常不发用户起始气泡；至少要有一个可观测证据：

- 用户自己发送的合格普通消息（开一个计数格；用户唤醒不发用户起始气泡）；
- 可见的 running footer 气泡（可见 N/A/K_start 等）；
- 非用户唤醒的自动唤醒标记；
- 可见的 `[插话] 已进入当前回合`（非锚点 claim；running-only 状态气泡，兼消息终态，只作补充，不替代前两项）；
- 以上都没有时，用户消息的在途/未结算状态按 δ 容差视为“running 即将开始”，但异常路径不保证。

### 3.1 普通用户消息

- 普通用户消息指会作为插话或 followup 投递给 agent 的输入；实时命令、审批/问卷等待期间的输入不算。**例外：idle 手动压缩期间收到的普通输入**按压缩期间计数例外处理，压缩期间不作为 running 证据。
- 普通用户消息在用户侧计数开一个格；core 只登记投递锚点/唤醒锚点。可见手动压缩期间发出的消息按压缩期间计数例外推迟到压缩结束后的翻转/领取时刻开格。用户唤醒不发任何起始气泡。用户消息本身是“我已发出、尚未结算”的证据，不是位置证据；旧 idle 标记的显示顺序不影响计数。
- **唤醒锚点**：直接用户唤醒时，core 在 `followup/steer` 调用栈内观察到 `idle→running` 的那条消息；latched/abort re-kick 时取翻转时 pending 中按到达顺序最早的一条普通用户消息。锚点不通过 `[插话]` 成功关闭，它的终态是所在 run 的 idle 标记。
- **非锚点消息**：被当前 run 的后续 turn 领取、被压缩结束后的 run 领取、parked 后被新 run 领取、或作为 steer 进入运行中 run 时，claim 时发 `[插话] 已进入当前回合`，关闭该消息的计数格。成功气泡必须在 run 的 idle 标记之前，同时是 running-only 状态气泡（见 §1.1），不额外开 run 格。
- **多消息**：M1 唤醒、M2 steer；M1 是锚点（无成功，idle 关闭），M2 成功关闭。M1 的 run 结束后 M2 才投递时，M2 自己成为新 run 的锚点（无成功，D 关闭）。
- **压缩/维护**：压缩期间消息不开关计数格；压缩结束后，按到达顺序最早的一条 pending 普通消息成为锚点（若有用户唤醒），其余被领取时发成功；由自动 run 领取的非锚点消息发成功。
- **abort re-kick**：`/esc` 清 inbox 后、turn/end 前到达的消息可能被 `steer` 重分类为 next-turn + latch；re-kick 后它成为新 run 的锚点（无成功，idle 关闭），或非锚点时成功关闭。这里不需要条件用户标记；归因/anchor 规则覆盖。
- **失败/丢弃**：投递失败、被丢弃、取消或会话切换时发 `[消息] 已丢弃。`/`[消息] 未送达。`（同步 steer 拒绝见 `[插话] 未送入`，不在此列），作为该消息的终态关闭计数；不能静默丢消息。锚点被丢弃/未送达属于异常路径，不保证计数。
- **δ 容差**：消息在途时，用户可把它视为“δ 内开始 running”；δ 是入站投递延迟，不是出站显示延迟。异常路径不保证。
- `[插话]` 成功的 running 读数仅在气泡到达后有效；发送/claim 那一刻的状态证据仍是未结算消息/δ。

### 3.2 异步消息唤醒

- job 完成通知（`tool-jobs`）、子 agent 结束（`subagent-settled`）、agent-message、team/webhook/schedule 等异步来源，在 DSH 选择唤醒时，会以 `user/message` 的形式唤醒空闲 agent；但 DSH 也可能不唤醒（quiet、唤醒预算耗尽、driver 退休竞态、awaited/teardown 等），这些是 DSH 的投递策略/已知竞态，dsh-imi 不补偿，等下一次唤醒/输入。
- 唤醒型 N 是普通完整块，带 `running` footer，由 `turn/start` 的临时零间隔立即发送；它出现在 idle 标记之后，证明 idle 已被唤醒。
- 非用户唤醒同时会发一条 `[状态变更] 模型自动唤醒`；它即时、不等待 N、不被 N/可见 footer/`[插话]` 成功取消。N 的展示仍由 source 白名单和 `/show-*` 决定；白名单只是内容策略，不是状态证据的完备性保证。
- N 被 `/show-subagent-result` off 隐藏、render 为空、source 不在 N 白名单时，自动唤醒标记仍然存在；这是它作为非用户唤醒证据的意义。
- profile 没有挂对应来源时，该来源不会产生消息；不能据此推断“不会有唤醒”。goal 自动轮次、命令内部唤醒、第三方 source 等非用户唤醒同样按 §3.4 处理（无 core pending 时发自动标记；有 pending 时合并用户优先）。
- 用户消息与异步消息同时 pending 时，归因取用户优先：用户消息成为唤醒锚点，自动唤醒标记可能漏打；这是文档化限制，状态计数不受影响。

### 3.3 不能静默丢消息

> 下文的“停泊”只指 turn 因 error/abort/blocked 结束、消息仍留在 inbox 且没有被丢弃；`/esc`、`/resume` 的 abort 是丢弃，按 `[消息] 已丢弃。` 处理，不属于停泊。blocked 停泊会发一条 `[消息] 可能未送达。`；error/abort 停泊不额外提示。

- **停泊/未结算 pending 例外**：`running → idle` 后如果仍有普通消息处于 pending（blocked/error/abort 停泊，或任何未消费的 followup/steer），idle 标记只结束当前 run，不代表这些消息已结算。此时不承诺仅凭气泡/count 推断 running/idle；以 `/status` 或下一次 run 的输出为准。`[消息] 可能未送达。` 不是终态，不关闭计数格、不清 pending；不新增停泊格、补发或额外状态气泡。
- 普通消息没有插话成功时，正常路径下必须保留并触发后续 idle→running；不能静默丢消息。turn 因 error/abort 结束时消息可能停泊，等下一次唤醒；错误/中断气泡即异常信号，不额外逐条提示。
- `turn/end` 为 `blocked` 且仍有 pending 投递时，core 发一条实时 `[消息] 可能未送达。`（不带 footer），不清理 pending；pending 之后仍可能在下次唤醒投递。每个 blocked turn 最多一条；claimed 的 `[消息] 未送达。` 另按 [完整块与输出顺序](output-flow.md) §3.2.2.2 处理。
- 如果消息投递失败、被丢弃、取消或会话切换，视为最终未送达：被丢弃/取消/切换用 `[消息] 已丢弃。`，投递失败用 `[消息] 未送达。`（同步 steer 拒绝见 `[插话] 未送入`，不在此列）；只要窗口还能输出就必须发提示。error/abort 停泊不算最终未送达，等下一次唤醒。
- 具体投递规则见 [输入、插话与 `/esc`](input-turn-control.md) §3。

### 3.4 自动唤醒标记

自动唤醒标记是 `[状态变更] 模型自动唤醒`，无 footer、无指标、不进 FIFO；它是 running 状态气泡，不是 N，也不是 idle 标记；它不替代 `[插话]` 成功，也不被 `[插话]` 成功取消。

判断方式：

- 每个非用户 `idle → running` 立即发一条；每个 run 至多一条。
- 归因用排除法：翻转发生在 core **普通用户输入投递路径**（`noteDirectWake` 覆盖的 `followup/steer`）调用栈内，或翻转时 delivery 里有 core 台账消息（未 claimed/discarded）→ 用户唤醒；否则自动唤醒。命令内部/宿主内部唤醒（`/goal`、goal round、`source.kind=user` 的内部消息等）本身不是用户输入证据：无 core 台账 pending 消息时按自动唤醒；有 pending 时按“合并唤醒用户优先”（下一条），可能漏打自动标记。
- 合并唤醒取用户优先：用户消息存在时归因用户，可能漏打自动标记；这是文档化限制，不影响状态计数。
- 不等待模型首个 token 或 `assistant/message`；不因可见 footer、N、`[插话]` 成功、`/show-*` 或后续 steer 取消。已发出的标记不撤回。
- 后续可见 N/A/K_start 仍照常展示；自动标记与它们可以并存，不重复发第二条。
- 标记自身发送失败按通用发送失败处理（补一条 `[发送失败]`，不递归/重试）；状态推断不保证。
- 自动标记只表示“非用户唤醒已经发生”，不显示具体工具、source、job id 或内容；不依赖 source 枚举，未知/未来 source 同样适用。

---

## 4. idle 转变时的输出处理

`running → idle` 到达时：

1. 直接强制恢复临时零间隔：清除所有原因、锚点和待发送目标，恢复配置值；无论 idle flush 是否含目标 A，原因都不恢复。
2. pending 投递跟踪跨 idle 保留；claimed 未可见的输入按 [完整块与输出顺序](output-flow.md) §3.2.2.2 发一条 `[消息] 未送达。` 并删除其 delivery entry，不能静默清掉。
3. 取消 A/B 的工具窗口定时器。
4. 关闭开放的 A/B；完整块进入 FIFO，不自动 flush。
5. 如果有异常开放的 B：记录 warning；取消 flush 定时器；以 `running` footer flush FIFO（FIFO 为空时这次 flush 是 no-op），然后发送 D，结束。
6. 否则取消 flush 定时器，以 `idle` footer flush FIFO；如果 FIFO 为空（没有任何块被 flush），发送 D，结束。

- D = `[状态变更] idle`，无 footer。
- idle 标记（idle footer 气泡或 D）关闭该 run 的唤醒锚点格子或自动唤醒标记格子；计数相应减一。
- 工具窗口与 idle 的先后：timer 先到则块已入 FIFO；idle 先到则取消 timer、drain；两种都只产生一个 idle 标记。
- 手动 `/compact` 可以在 idle 运行（没有 `running → idle`）：K_start/K_summary 仍按普通完整块 flush，footer 取当时 status（通常 `idle`）；它们不是 idle 标记、不开关计数格、不发 D。
- 压缩异常停止（缺失 `compaction/end`）时，临时零间隔由下一条 `turn/start` 或 reset 兜底清除；running 中的压缩还可由 `running → idle` 清除，idle 手动压缩没有这个事件。
- idle 标记与异步 N 的顺序见第 6 节。

---

## 5. `turn/end` 与 idle 折叠

- `turn/end` 本身不 flush；这样最后一个 turn 的 idle 可以折进聚合 footer。
- 多 turn 连续运行时，上一 turn 的输出在下一 `turn/start` 的激活 flush 中及时发出，footer 为 `running`；turn 之间不产生 idle 标记。
- `turn/end` 时目标 A 已产生但未发送的处理见 [完整块与输出顺序](output-flow.md) §3.2.2.3；`running → idle` 会强制清除全部原因（第 4 节）。
- 没有 `turn/start` 的 idle 手动压缩不经过本节，也不触发第 4 节；K 块按普通完整块在生效 0 下 flush，不发 D。

---

## 6. 输出顺序与 N/idle 推断

块级顺序（完整块生成/关闭 → FIFO → flush → 发送链）由 [完整块与输出顺序](output-flow.md) §1 定义；本节只补状态边界与跨源顺序。

- 自动唤醒标记在本 run 的 A/B/C/E/N/K_start/K_summary 之前；它绕过 FIFO、直接进发送链，由 `idle→running` 触发，不参与聚合。
- `[插话]` 成功走旁路，与 FIFO 完整块没有固定先后；它总在本 run 翻转之后（claim 发生在 run 内）、本 run idle 标记之前。
- D 在本轮 A/B/C/E/N/K_start/K_summary 之后；自动唤醒标记在 D 之前。
- N 可以出现在 D 之后；那是新 run 的 N；N 也可以出现在自动唤醒标记之后，标记不撤回。
- N 与实时命令、`[插话]` 成功没有稳定先后。
- 实时命令可能插到待聚合正文之前；这是“不受 output-interval 限制”的取舍。
- 临时零间隔只改变 flush 时机，不改变生成/发送链顺序。

### 6.1 异步 N 与 idle 标记的顺序推断

定义：

- **idle 标记 M**：`running → idle` 的 idle flush 产生的气泡，或 D。
- idle 标记由触发事件决定，不由 footer 文本决定；带 `running` footer 的 A/B/C/E/N/K_start/K_summary 不是 idle 标记。
- 实时输出没有 footer，不构成 idle 标记；自动唤醒标记也走旁路、无 footer，但它是 running 状态气泡，不是 idle 标记；`[插话]` 成功同样无 footer，是 running 状态气泡，不是 idle 标记；手动压缩产生、footer 恰好为 `idle` 的 K 块也不是 idle 标记。

对 N 而言：

- N 在 M 的气泡内、footer 上方：N 在 M **之前**；
- 否则按 N 所在气泡与 M 的发送链入队顺序比较；N 在 M **之后** ⇔ N 生成于 M 之后的 run。
- “之前/之后”是发送链入队顺序或气泡内相对 footer 的位置，不是用户实际读到的时间；发送链延迟不重排。

必须成立的推断：

1. **N 在最近的 idle 标记之后**：该 idle 对应的睡眠已经结束，N 生成于 running step；唤醒者类型不要求区分。
2. **N 在某个 idle 标记之前**（含 idle 气泡内、footer 上方）：N 已在该 idle 前被消费；该 idle 后若再醒来，唤醒者是新的 idle 后事件，不是这条 N。

为什么成立：N 在 `user/message` 回调同步入 FIFO；idle 先 drain + flush 再发 D，所以 idle 前产生的 N 只能在该 idle 标记之前，或在该 idle 气泡 footer 上方；idle 后产生的 N 必在后续 run。N 的归属按 `user/message` 到达时的 run 判定；DSH 同步广播保证旧 run 的 N 不会晚于 idle 回调。

### 6.2 自动唤醒标记与 N/idle 的顺序

- 自动唤醒标记只在一个自动 run 开始时发；它出现在该 run 的 idle 标记之前、该 run 的模型输出气泡之前（可能已在流式生成，但还没有 running footer 气泡）。
- 自动唤醒标记之后才 flush 的 N 属于同一 run 或后续 run；标记不回退、不撤回。
- 自动唤醒标记不是 N，也不参与 N 与 idle 标记的推断；标记之后的 N 仍按 `user/message` 到达时的 run 判定。
- 一个自动 run 最多一条标记；可见 N/A/K_start 的 running footer 与标记可以并存，不再有“取消标记”的规则。

---

## 7. 验收

- **稳态用户唤醒零噪声**：idle、无 pending、无压缩、无自动唤醒；用户发 M 唤醒 run；无用户起始标记、无自动标记；M 是唤醒锚点；run 的 idle 标记关闭；长 run 期间没有新 idle ⇒ running，快 run 有新 idle ⇒ idle。
- **T0–T5**：前提：M 在 T0–T4 期间仍在 backend→core 入站途中，尚未进入 core 台账（未 `inputBegin`）；否则 T2 会按 §3.4 归因为用户唤醒，不会出现自动标记。序列 `M(T0) → D0(T1) → 自动标记(T2) → D(T3) → M 投递唤醒(T4) → A(T5)`：旧 run 的 opener 与 D0 互相抵消；自动标记与 D 互相抵消；M 的 +1 在 T3 后仍未结算 ⇒ running；T4 的 run 不需要用户气泡。T2 的自动标记证明 T2 不是 M 唤醒；T3 的 D 属于自动 run。
- **停泊/未结算 pending 例外**：blocked/error/abort 停泊或任何未消费的 followup/steer 在 idle 后仍 pending 时，idle 标记只结束当前 run；不承诺仅凭气泡/count 推断 running/idle，以 `/status` 或下一次 run 为准；`[消息] 可能未送达。` 不关格、不清 pending；不新增停泊格/补发/额外状态气泡。pending 之后被 claim 时按 anchor/成功规则结算，不回顾旧状态推断。
- **S1/S2（旧 D 延迟）**：旧 run 的 opener 与 D0 抵消；S1 长 run：M 的 +1 仍未结算 ⇒ running；S2 快空 run：M 的 +1 被 D1 关闭 ⇒ 0 ⇒ idle。计数不需要知道 D0/D1 属于哪个 run；旧 D 延迟由总量消化。
- **多消息 latch**：M1、M2 在压缩期间 latch；压缩结束 run 启动；M1=唤醒锚点（无成功，idle 关闭），M2 claim 时成功关闭；count 0，无假 pending。
- **parked steer**：M 作为 steer 后 turn error/blocked 停泊；新 run 领取时，若 M 不是该 run 的唤醒锚点 → 成功关闭；若 M 是该 run 的唤醒锚点（abort re-kick）→ 无成功，idle 关闭。
- **merged pending**：用户优先，M 为唤醒锚点、无自动标记；状态正确；自动标签漏打是文档化限制。
- **压缩期间计数例外**：K 可见期间计数不因消息增加；压缩结束后锚点/成功才开关；K 块不是 idle 标记、不发 D。
- **abort re-kick**：`/esc` 后到达的 M 被重分类为 next-turn；re-kick run 以 M 为唤醒锚点时无成功、idle 关闭；非锚点时成功关闭；不额外发用户起始标记。
- **自动唤醒标记**：自发/隐藏 subagent/goal/命令内部/未知 source 的 run 都即时发一条 `[状态变更] 模型自动唤醒`；不被 `/show-*` 过滤、不被可见 footer/N/`[插话]` 成功取消；每个 run 至多一条。
- **合并唤醒**：用户消息存在时归因用户、漏自动标记；状态计数不受影响。
- **结局去重**：success 后 `[消息] 未送达。` 只通知不扣；anchor 的 `已丢弃/未送达` 属异常，不保证计数。
- **压缩异常**：缺失 `compaction/end` 时由 turn/start/reset 兜底；不把压缩 0 带进后续 turn。
- **旧 D/物理延迟**：计数不依赖 D 的显示顺序；idle 标记显示失败时状态推断不保证。
- **多用户 DM**：scope = 当前可见窗口；不可见 run 的 idle 标记可能造成负计数，按单窗口取舍不保证（窗口固定后输出点不再串台，见 [消息与输入](messages-and-output.md) §1）。
- **发送链延迟**：C 排队时 B 到达并唤醒 R2，C 仍先于 R2 输出；前一条 `send` 未返回时 N 仍在正确发送链位置。
- **投递异常可感知**：steer/followup 跨 idle 后 claim 再 pre-step reject，必须有一条 `[消息] 未送达。`；`/esc`、`/resume` 多条排队丢弃只发一条 `[消息] 已丢弃。`，该条关闭该批全部未结算消息；已可见输入不发未送达。
- **blocked 停泊**：`turn/end` 为 blocked 且仍有 pending 时，发一条 `[消息] 可能未送达。`；pending 不清，后续唤醒仍可投递；claimed 的 `[消息] 未送达。` 单独一条。停泊后 idle 的状态推断按 §3.3 例外处理，不承诺。
- **成功先于 idle / anchor 不发成功**：非 anchor 的 claim 成功必须先于该 run 的 idle 标记；anchor 不发成功，由 idle 标记关闭。`[插话]` 成功同时是 running-only 状态气泡，但不额外开 run 格；它只关闭该消息自己的格。
- **`[插话]` 成功作为状态气泡**：非 anchor claim 成功后，`[插话]` 成功可被当作最后一条 running 状态气泡；它必须在 run 的 idle 标记之前，idle 后出现的成功属于新 run；正常路径 opener 格仍未结，count>0，回扫与计数结论一致；异常/切换路径沿用 caveat。与自动标记可并存，不被 `/show-*` 过滤，无 footer。
- **`[插话] 未送入` 关格**：同步 steer 拒绝发 `[插话] 未送入：<原因>`，它是该消息的首个终态，关闭计数格；不是 running 状态气泡。
- **`/resume` 运行中切换**：reset 后 count=0，但最后一条状态气泡可能仍是旧会话的 running footer；不保证最后状态气泡与 `/status` 一致，以 `/status` 或新 run 输出为准（本模型不新增 count=0 优先级规则）。
- **负计数与 reset**：`count < 0` 按跨窗口异常处理，以最后状态气泡为准且不保证；`/new`、`/resume` reset 时 count 归零，旧未结算按丢弃处理。
- **输出/状态边界不变量**：每 run 一个 idle 标记、成功先于 idle、N/idle 顺序、工具窗口竞争等验收见设计文档 §15/§16。
- **send 失败/reset/dispose**：不保证 idle 标记；成功气泡或未送达提示自身发送失败时，状态推断不保证。
- **交互提示失败**：交互仍 active 时，提示发送失败立即 fail-closed；这是发送通道失败（UB），只可能有通用 `[发送失败]`。

## 8. 范围与链接

- 块/FIFO/flush/临时零间隔/实时旁路：[完整块与输出顺序](output-flow.md)
- footer/指标：[状态与底栏](status-footer.md)
- 消息分流/插话成功/未送达：[输入、插话与 `/esc`](input-turn-control.md)
- 异步 N 来源/顺序：[DSH 异步消息](../research/dsh-async-events.md)
- 实现：[输出状态机、FIFO 与发送链](../design/output-flow.md) §6/§10.4/§12/§15
- 已评估备选：条件静默、run id、每 run 起始标记；它们保留在设计文档的“已评估备选”小节，不进入默认路径。
