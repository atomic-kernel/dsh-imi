# 完整块与输出顺序

> 本文定义配置值 `outputIntervalSec`、临时零间隔、完整块、OutputFifo、flush、footer 与异步通知的对外行为。
> 事件顺序依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)；异步消息依据见 [DSH 异步消息](../research/dsh-async-events.md)。
> 工具文本格式见 [工具与渲染](tools-and-rendering.md)；footer 与指标见 [状态与底栏](status-footer.md)。

## 1. 输出总览

```text
完整块 -> OutputFifo -> flush -> 一个 footer -> imi_backend_send()
```

- 完整块进入 FIFO 时**不带指标 footer**；A/B/C/E 的 footer 只在 flush 时生成一次。
- 异步 N 末尾带 status-only footer `running`，不含 ctx/tps/ttft；它在 N 生成时确定。
- `outputIntervalSec` 是 `/output-interval` 设置的**配置值**；`effectiveOutputIntervalSec` 是实际生效值：临时零间隔期间为 0，否则等于配置值。
- 生效 interval = 0：每个完整块立即 flush，等价于单元素 FIFO。
- 生效 interval > 0：FIFO 非空时启动一次性定时器，到点把当前 FIFO 合并成一个气泡发送。
- 合并按 FIFO 顺序，块之间用空行分隔；空块不入队。
- 一次 flush 只调用一次 `imi_backend_send()`；backend 负责物理分段，footer 放在最后一条物理气泡。
- 实时命令、异步通知、状态提示不进入 OutputFifo，直接调用 `imi_backend_send()`。
- **发送顺序**：核心不维护发送队列，也不等待上一条 `send`；所有输出按事件顺序直接调用 `send`。backend 内部 FIFO 保证物理气泡顺序 == `send` 调用顺序（见 [backend 合同](../design/backend-contract.md)）。
- A/B/C/E 的指标 footer 状态在 flush 时确定；N 的 status-only footer 在 N 生成时确定；不修改已经发出的文本。

## 2. 完整块

### 2.1 A：assistant 正文块

- 取 `assistant/message` 的 reasoning/text。
- 同一 message 的多个 reasoning block 合并为一个思考段，并带一个思考时长；多个 text block 按顺序合并为正文。
- 展示顺序：思考段在前，正文在后，被吸收的工具段按发生顺序追加在正文后。
- `assistant/message` 里的 tool-call block **不直接渲染**，只用于预登记 `callId → name/args`。
- A 创建时启动 0.5s 窗口（`toolSettleDelayMs`，默认 500ms）；即使没有 tool-call 也启动。
- 窗口内到达的、同一 turn/step 的 `tool/call` 及其 `tool/result` 追加到 A。
- A 在以下任一情况关闭：
  - `running → idle`
  - 下一个 `step/start`
  - 下一个 `turn/start`
  - 0.5s 超时
- `turn/end` 不触发提前关闭。
- `toolSettleDelayMs = 0`：A 不等待，立即关闭；工具调用全部走 B。
- A 没有 reasoning/text，也没有吸收到工具段时不发送。
- A 内可以包含工具段，但整条 A 只有一个指标 footer（在 flush 时生成）。
- A 可能是临时零间隔的**目标 A**；目标语义见 3.2.2。

### 2.2 B：独立工具调用块

- 未被 A 吸收的 `tool/call` 各自成为 B。
- B 创建时启动自己的 0.5s 窗口；对应结果在窗口内返回则并入 B，B 立即关闭。
- 窗口到期仍无结果：B 只带调用信息关闭；结果之后按 C 发送。
- 多个 B 按 `tool/call` 发生顺序输出；每个 call 独立成块。
- B 不修改已经发出的 A/B。

### 2.3 C：独立工具结果

- C 是“`callId` 有记录，但没有可接收的开放 A/B”的 `tool/result`；包括对应 A/B 已关闭，以及预登记后从未启动。
- C 立即成为完整块。
- **孤立 result**：`callId` 查不到记录，或 result 没有 `callId` 时，不发送气泡，只记录 warning。
- 孤立 result 不会触发 A 的提前关闭。

### 2.4 E：assistant/attempt

- 从 `assistant/attempt.stream` 取 reasoning/text。
- 有内容时立即作为独立块发送；没有可见内容时跳过。
- E 不等待 0.5s、不吸收工具、不单独折 idle。
- 在生效 interval > 0 时，E 和其他完整块一样进入 OutputFifo，可能被聚合；聚合 footer 仍可由 idle 触发，但 E 本身不单独承担 idle 折叠。
- E 不参与目标 A，也不改变临时零间隔原因。

## 3. OutputFifo 与 flush

### 3.1 普通 interval flush

- `effectiveOutputIntervalSec > 0` 时，FIFO 第一次非空启动一次性定时器。
- 到点 flush 当前 FIFO；如果之后又有新块，重新启动定时器。
- 普通 interval flush 的 footer 为 `running`（除非 flush 由 idle 触发）。
- `effectiveOutputIntervalSec = 0` 时没有 interval 定时器，每个完整块关闭后立即 flush。

### 3.2 `/output-interval`、用户消息与临时零间隔

#### 3.2.1 `/output-interval`

- `/output-interval <sec>` 只修改配置值 `outputIntervalSec`；**不清除**临时零间隔、目标 A/锚点或审批/问答原因。
- 设置后按当时的 `effectiveOutputIntervalSec` 处理 FIFO：
  - 生效 interval = 0：取消 interval 定时器并立即 flush 当前 FIFO（footer 取当时 status）；仍在 0.5s 窗口里的 A/B 不是完整块，不强制关闭；
  - 生效 interval > 0：取消旧 interval 定时器；不立即 flush；FIFO 非空时按新间隔启动一次性定时器。
- 临时零间隔结束后使用修改后的配置值；`/output-interval` 本身不改变临时零间隔的恢复条件。
- 该命令本身走实时输出，不进入 FIFO；它是实时命令里会按生效 interval 处理 FIFO 的例外。
- 实时命令不触发 3.2.2；审批/问答回答不触发 3.2.2，按 3.2.3 处理。
- 只影响当前窗口，不持久化。

#### 3.2.2 临时零间隔

触发：

- 用户**非命令消息**（普通消息、运行中的插话/steer）经 `imi_core_input()` 作为非命令消息处理时；
- 主 agent 的每个 `turn/start`。

触发时：

1. 使上一轮的目标 A 失效（旧目标即使后来发送也不恢复）；仍在等待的用户消息锚点继续有效；
2. 取消现有 interval 定时器；flush 当前 FIFO：用户消息用当时 status，`turn/start` 用 `running`；这次 **激活 flush 不恢复** 临时零间隔，即使 FIFO 里有 A；
3. 进入临时零间隔：`effectiveOutputIntervalSec = 0`，直到目标 A 进入发送序列，或 `running → idle` 强制恢复。

目标 A 与锚点：

- 锚点定义：
  - 用户消息：该消息被 agent 领取并写成 `user/message` 的事件，即真正进入 agent/step 的时刻；不是 `imi_core_input()` 到达的时刻。
  - `turn/start`：该事件本身。
- 目标 A = 在最近触发锚点、最近一次已发生的用户消息锚点和所有仍在等待的用户消息锚点之后产生的、第一条最终作为完整块进入发送序列的 `assistant/message` A 块；它在关闭并进入发送序列时，清除目标原因；如果还有其它临时零间隔原因（如 3.2.3 交互），继续保持 0，否则恢复配置值。
- 用户消息的临时零间隔从 `imi_core_input()` 开始；如果消息排队/插话、尚未被 agent 领取，继续保持 0，直到该消息的 `user/message` 锚点之后的第一条可发送 A 发出（或被更新的触发/idle 强制恢复取代）。
- 触发到锚点之间产生的 A 不算目标；触发前已在 FIFO 或仍在 0.5s 窗口里的 A 也不算。它们会因临时零间隔立即发送，但不恢复。
- 目标 A 为空/丢弃时，继续等锚点之后的下一条可发送 A。
- 新的触发会更新最近触发锚点与目标：旧目标 A 不再恢复；仍在等待的用户消息锚点继续有效，目标 A 必须晚于它们。
- 用户消息在进入 agent 前被取消/丢弃时，其锚点失效；目标 A 不再等待它。
- 会话切换（`/new`、`/resume`）或主 agent 替换时，清除临时零间隔、锚点和目标 A。
- `running → idle` 时强制恢复：清除所有临时零间隔原因（目标 A、待进入锚点、3.2.3 交互原因），恢复配置值，不必等目标 A；idle flush 仍按 3.4 执行。

临时零间隔期间：

- 所有完整块按 0 立即 flush；A/B 的 0.5s 窗口不被强制关闭。
- 异步 N、D、实时命令/错误、状态提示、FIFO 中已有的 A 发送，都不恢复。
- 目标 A 被 flush 包含时（单独或与其他块聚合）即算发送；目标原因在发送序列之后清除并重算生效值。
- 清除目标原因后重新计算：还有其它原因则继续 0；否则恢复配置值，并在 FIFO 非空时启动一次性定时器。恢复不改变已经发出的气泡。
- 配置值本来就是 0 时，临时零间隔没有额外效果；仍按目标规则清理状态。

触发交集：

- 用户消息和 `turn/start` 可能连续发生。每次触发都 flush 一次（空 flush 是 no-op）并更新目标；最终目标 A 必须晚于最近触发锚点、最近已发生的用户消息锚点和所有仍在等待的用户消息锚点。
- 用户消息的锚点是它真正进入 agent 的 `user/message`，可能晚于触发；在它进入前产生/发送的 A 不算目标，临时零间隔保持 0。
- 异步消息唤醒产生 `turn/start` 时，N 不恢复；新 turn 的第一条可发送 A 作为目标 A，发送后清除目标原因。
- 用户插话时，插话触发即进入临时零间隔；插话实际进入 agent 前产生的 A 不算目标，插话锚点之后的第一条可发送 A 作为目标 A，发送后清除目标原因。
- `turn/start` 的激活 flush 不能恢复上一轮的目标 A；上一轮 A 会被立即发出，但新 turn 仍等待自己的目标 A。
- 因此每个 turn 的第一条可发送 A（非空、实际发送）总是立即发送；同一 turn 中后续 A 才按配置 interval 聚合。

验收至少覆盖：

- `/output-interval 0` 立即 flush FIFO，后续完整块立即发送；仍在 0.5s 窗口的 A/B 不强制关闭；修改配置不清除临时零间隔。
- 用户消息的临时零间隔从 `imi_core_input()` 开始，持续到该消息写成 `user/message` 之后的第一条可发送 A；排队/插话期间不恢复。
- 触发与锚点之间、FIFO 中已有、N/D/命令回复的 A 都不恢复。
- `turn/start` 后持续到该 turn 的第一条可发送 A；异步唤醒场景 N 不恢复。
- 用户消息与 `turn/start` 连续发生时，目标 A 必须晚于最近触发锚点、最近已发生的用户消息锚点和仍在等待的用户消息锚点；旧目标不恢复。
- 用户消息在进入 agent 前被取消/丢弃时，其锚点失效，不阻塞目标 A。
- 目标 A 为空/丢弃时，继续等锚点之后的下一条可发送 A。
- idle 时强制恢复，即使目标 A 尚未发送。

#### 3.2.3 审批/问答期间

- 审批/问卷提示真正展示、需要用户输入时，进入交互临时零间隔：
  - 取消 interval 定时器；
  - flush 当前 FIFO（footer 取当时 status）；
  - `effectiveOutputIntervalSec = 0`；
  - 交互提示本身仍走实时输出，不进入 FIFO。
- 该原因不设置目标 A，也不依赖 `assistant/message`。
- 交互临时零间隔同样不强制关闭仍在 0.5s 窗口里的 A/B；它们关闭后按生效 0 立即 flush。
- 交互结束（回答、取消、超时、fail-closed）后：
  - 清除交互原因；
  - 重新计算生效 interval：如果还有用户消息/`turn/start` 的临时零间隔，继续保持 0；否则恢复配置值；
  - 生效 interval = 0 时 flush FIFO；生效 >0 且 FIFO 非空时启动一次性定时器；
  - 回答本身不触发 3.2.2。
- 多个临时零间隔原因可以叠加：只要有一个原因为 0，`effectiveOutputIntervalSec` 就为 0。
- `running → idle` 时强制恢复会清除交互原因。
- 交互提示、排队、超时与 `/esc` 规则见 [审批与问卷](interactions.md)；一次只处理一个交互。

验收至少覆盖：

- 审批/问答开始时 flush FIFO 并进入 0；交互结束后清除交互原因，无其它原因时恢复配置值。
- 交互期间用户消息/`turn/start` 目标 A 仍未发送时，交互结束不恢复，继续 0 到目标 A。
- 目标 A 在交互期间发送后，目标原因清除，但交互原因继续 0 到交互结束。
- `/output-interval` 在临时零间隔期间修改配置，不清除临时零间隔；结束后使用新配置值。

### 3.3 `turn/start`

- 每个主 agent 的 `turn/start` 都触发 3.2.2 的临时零间隔：
  - 先把上一 turn 的 FIFO 以 `running` footer flush；这次激活 flush 不恢复临时零间隔；
  - 目标 A 为本次 `turn/start` 锚点之后的第一条可发送 A；它发送后清除目标原因，无其它原因时恢复配置值。
- `turn/end` 本身不 flush；这样最后一个 turn 的 idle 可以折进聚合 footer。
- 多 turn 运行中，上一 turn 的输出在下一 turn 开始时及时发出。
- 如果 `turn/start` 由异步消息唤醒，N 不恢复；新 turn 的第一条可发送 A 作为目标 A。
- `step/start` 在生效 interval >0 时只关闭 A/B 入 FIFO，允许一个 turn 内跨 step 聚合；生效 interval =0（配置为 0 或临时零间隔）时边界块立即 flush。

### 3.4 idle

`running → idle` 到达时：

1. 取消 A/B 的 0.5s 定时器。
2. 关闭开放的 A/B；完整块进入 FIFO，**不自动 flush**。
3. 如果有异常开放的 B：
   - 记录 warning；
   - 取消 flush 定时器；
   - 以 `running` footer flush FIFO；
   - 发送 D，结束。
4. 否则取消 flush 定时器，以 `idle` footer flush FIFO。
5. 如果 FIFO 为空（没有任何块被 flush），发送 D。

- D = `[状态变更] idle`，无 footer。
- 正常情况下 idle 时不应有开放 B；出现时按异常路径处理，B 不会拿到 idle footer。
- 没有异常开放 B 时：A 非空或 FIFO 已有完整块 -> 聚合 footer 为 idle，不发 D；FIFO 为空 -> 发 D。
- 有异常开放 B 时：不折 idle，running flush 后发 D。
- 每个 run 恰好一个 idle 提示：聚合 footer = idle 或 D，二选一。
- `running → idle` 时强制恢复临时零间隔：清除用户消息/`turn/start` 目标 A、待进入锚点和审批/问答原因，恢复配置值；即使 idle flush 不含目标 A 也一样。

### 3.5 实时命令

- `/status`、审批/问卷提示、错误文本等实时输出不进入 OutputFifo，直接调用 `imi_backend_send()`。
- 实时输出带自己的 footer，状态取当时值。
- 实时输出不 flush 待聚合 FIFO；它可能插到待聚合正文前面。例外：`/output-interval` 会按生效 interval 处理 FIFO（见 3.2.1）；审批/问答提示按 3.2.3 进入交互临时零间隔。
- 实时命令不触发、不恢复 3.2.2 的临时零间隔，也不消耗目标 A；审批/问答提示按 3.2.3 单独处理。

### 3.6 状态提示、压缩摘要、错误与发送失败

- 以下实时旁路提示不进入 FIFO、不带 footer、不参与 A/B/C/E/D 的聚合或顺序判定：
  - `[插话] 已进入当前回合`、`[插话] 未送达...`、`[插话] 未送入...`；
  - `/esc` 确认、审批/问卷外的状态提示；
  - `[压缩摘要]` + 摘要全文（`/show-compact` 为 on 时；默认 off）；
  - `[发送失败] 消息未送达。`。
- 压缩摘要全文由宿主提供；过长由 backend 分段，不做二次摘要；`/compact` 回执不受 `/show-compact` 影响。
- 这些提示的具体触发与文案见 [输入、插话与 `/esc`](input-turn-control.md)、[审批与问卷](interactions.md)、[命令与配置](commands-and-config.md)、[状态与底栏](status-footer.md)。
- `turn/end` 只有 `error` 原因发一条带 footer 的 `[错误] <文本>`；文本为空时用 `[错误] 当前回合失败。`；`aborted`、`max-tokens`、`blocked` 不额外发气泡。
- 发送失败：核心记日志并直接调用 `send` 发 `[发送失败] 消息未送达。`；不带 footer；可能排在之后已发出的输出后面；自身失败只记日志，不递归、不重试、不重放。
- 长文本由 backend 拆成多条物理气泡；footer 放在最后一条物理气泡。
- 审批/问卷提示发送失败：核心按 fail-closed 结束，不等超时。
- 状态提示不改变临时零间隔原因，也不消耗目标 A。

## 4. 异步消息 N

异步消息是核心 turn 文法之外的旁路输出，记为 **N**。

### 4.1 来源

- 展示 `user/message` 中这些 source：
  - `tool-jobs`：后台任务完成通知
  - `subagent-settled`：子 agent 完成；仅当 `/show-subagent-result` 为 on（默认 on）时显示
  - `agent-message`：子 agent 发来的消息
  - `team-message`、`webhook`、`schedule`：团队/外部/定时通知
- 不展示：
  - `user`：用户输入已由 backend 展示
  - `user-approval`：审批策略提示
  - `agent-instructions`、`runtime-context`、`time-context`、`skill-catalog` 等内部上下文
- **不展示 `job/settled`**：它是 log-only 终态记录；后台任务完成应展示 `tool-jobs` 通知。前台工具的完成已由 `tool/result` 展示。
- 展示源以 `user/message` 为准，不重复发送 `agent/inbox/spliced.inserted` 中的同一条消息。
- 格式、标签、20 行截断和 `/show-subagent-result` 规则见 [工具与渲染](tools-and-rendering.md) 的异步通知部分。

### 4.2 输出规则

- N 立即调用 `imi_backend_send()`，**不进 OutputFifo**。
- N 末尾固定追加 **status-only footer** `running`（如 `\n\n· running`），不含 ctx/tps/ttft；该状态是 N 生成时的快照，不是投递/阅读时的实时状态。
- N 不参与 A/B/C/E/D 的判定，不触发、不恢复临时零间隔，不消耗目标 A，不触发 idle 折叠。
- N 不改变 FIFO、interval timer 或目标 A；中间发送 N 不会导致临时零间隔恢复。
- N 可以在 turn 运行时到达，也可以出现在 D 之后；D 只保证是本轮 turn 输出的最后一条。
- N 文本最多 20 行，超出追加 `…`；文本为空时不发送，也不单独发送 footer。
- 不建议把 N 和待聚合正文合并；它是 out-of-band 通知，需要及时显示。
- 不显示 `job/settled`；若 profile 未挂 `dsh-tool-jobs`，就没有面向模型的 job 完成通知，不要伪造。

## 5. 顺序

- 完整块的生成顺序 -> OutputFifo 顺序 -> flush 顺序 -> `send` 调用顺序；物理顺序由 backend FIFO 保证。
- A/B/C/E 的输出顺序由关闭和 flush 决定；D 在本轮 A/B/C/E 之后。
- 异步 N 与 A/B/C/E 没有稳定先后；它可能插到待聚合正文前面，也可能出现在 D 之后。N 与 idle 标记之间的顺序推断见 5.1。
- 临时零间隔只改变 flush 时机，不改变 A/B/C/E/N/D 的生成顺序和发送调用顺序。
- 实时命令可能插到待聚合正文之前；这是“不受 output-interval 限制”的取舍。

### 5.1 异步 N 与 idle 标记的顺序推断

定义：

- **idle 标记**：生成时 `status = idle` 的气泡。典型的是 idle footer 的 flush 气泡或 D（`[状态变更] idle`）；idle 时生成的实时输出 footer 也是 idle 快照，可按同样规则使用。
- 带 `running` footer 的 A/B/C/E **不是** idle 标记。
- 对 N 而言，“之前/之后”指**`send` 调用顺序**，也就是事件发生顺序；不是用户实际读到的时间。核心允许并发 `send`，但 backend 必须按调用顺序保序（见 [backend 合同](../design/backend-contract.md)）。

必须成立的推断：

1. **N 在最近的 idle 标记之后**：该 idle 标记对应的睡眠已经结束；N 生成时模型处于 running step。唤醒者可能是 N、用户消息、另一条异步消息或其他唤醒源；本需求不要求区分。
2. **N 在某个 idle 标记之前**：N 属于更早的 run；由于 N 由 `user/message` 渲染，其消息在该 run 已被 claim/消费，N 不可能唤醒这个更晚的 idle。该 idle 之后若再醒来，唤醒者是 idle 之后的新事件，不是这条 N。

补充说明：

- 每个 idle 标记之后的第一条 N 是“可能唤醒该 idle”的唯一候选；同一 run 内的后续 N 不可能唤醒它。
- 但第一条 N 到达前也可能已有 user 消息唤醒，所以“候选”不等于因果证明。
- 若某个 run 结束没有产生 idle 标记（例如连续 `turn/start`），则不存在可供推断的睡眠边界；N 只表示当时 running。

为保证上述推断，后续实现不得破坏：

1. N 只从 `user/message` 渲染，不从 `agent/inbox/spliced.inserted` 渲染；异步 `user/message` 只在 running step 内产生。
2. idle 标记和 N 都在各自事件回调里**同步**调用 `send`；不得 `await` 后再发送。
3. 所有输出（A/B/C/E、D、N、实时命令/错误、状态提示）都直接调用 `send`；调用顺序即事件顺序；N/D 不绕过 backend 发送序列，也不在核心重排。
4. backend 必须按 `send` 调用顺序发送；一次 `send` 拆成多条物理气泡时也必须保序。
5. `agent/status` / `session/event` 监听保持同步；`agent/status` 使用 `{ prepend: true }`，避免其他 listener 在 idle 回调里重入 `followup()` 导致 idle 标记晚发送。
6. 只处理当前活动会话和主 agent；`/new`、`/resume`、agent 替换时必须清理旧会话的定时器、开放块、临时零间隔、目标 A/锚点、审批/问答原因和待 flush 内容；旧会话/旧 agent 的事件不能进入新会话的输出顺序。
7. `running` footer 在 N 生成时确定，不在 `send` 时重读；投递延迟不改变气泡顺序。
8. idle 判定必须区分 idle footer/D 与 running footer；不要把 running footer 的 A/B/C/E 当作 idle 标记。

验收至少覆盖：

- idle 标记之后出现 N，顺序不变；
- N 之后出现新的 idle 标记，顺序不变；
- 带 running footer 的 A/B/C/E 不被当作 idle 标记；
- 前一条 `send` 未完成时，N 仍按调用顺序排在 idle 标记之后（物理顺序由 backend 保证）；
- 慢 `send`/失败气泡不改变正常气泡的调用顺序，失败气泡不重放。

## 6. 范围与链接

- 工具文本格式、异步通知标签/20 行截断、`/show-subagent-result` 见 [工具与渲染](tools-and-rendering.md)。
- 底栏格式、tps/ttft/ctx、`/show-compact` 输出见 [状态与底栏](status-footer.md) 和 [命令与配置](commands-and-config.md)。
- `/output-interval`、`/show-*` 命令参数与默认值见 [命令与配置](commands-and-config.md)。
- 插话成功/未送达、`/esc` 确认见 [输入、插话与 `/esc`](input-turn-control.md)。
- 审批/问卷的提示、答案、超时、`/esc` 见 [审批与问卷](interactions.md)。
- 发送并发、backend FIFO、失败语义见 [backend 合同](../design/backend-contract.md)。
- OutputFifo、定时器、目标 A、临时零间隔、异步 source 的具体实现见 [输出状态机、FIFO 与发送](../design/output-flow.md)。
