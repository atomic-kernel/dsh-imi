# 状态显示与转变时序

> 请先阅读：[完整块与输出顺序](output-flow.md)。本文依赖其中的完整块、OutputFifo、flush 与临时零间隔模型，不重复定义这些概念。
> 本文定义用户如何从气泡判断 running/idle，以及 running→idle、idle→running 的可见时序一致性。
> footer 格式/指标见 [状态与底栏](status-footer.md)；消息分流、插话成功/未送达见 [输入、插话与 `/esc`](input-turn-control.md)。
> 事件依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)、[DSH 异步消息](../research/dsh-async-events.md)。

## 0. 需求核心目标

让用户知道当前是在运行还是停止。发生状态变更时，用户应能立即观测到（有状态变更气泡），或立即获得可推断的依据（没有状态变更气泡）。

本文的“实时”指：

1. 不经过 `output-interval` 聚合，不等待 FIFO timer；
2. 不以模型返回推理结果（例如一轮思考结束）为前提、不依赖可能长时间阻塞性工具调用返回结果（如 bash sleep）；状态事件到达就立即进入发送链。

判断基准是**最后一条状态气泡**所显示的状态；不带状态的气泡不参与判断。 这里的“可推断的依据”指 §3 中合格的普通用户消息（§3.1 的例外除外）/异步唤醒；审批/问卷提示、指导气泡只作操作指引。running→idle 必须由实时刷出的 idle 标记（idle footer 或 D）表达；idle→running 没有 running 状态变更气泡，由用户自己发送的消息，或新 run 的 running 气泡作为判断依据。发送链/backend 的物理延迟不算违反实时。

## 1. 状态证据

- **状态气泡**：带 footer 的完整块聚合气泡（footer 为 `running` 或 `idle`），以及 D。
- 手动压缩的 K 块带 `idle` footer 时也是状态气泡，只能表示当前状态；它不是 idle 标记，不参与 running→idle 转变、每 run 一个 idle 标记和 N/idle 推断。
- **run**：一次 running 区间，可包含 0..N 个 turn；每个 run 以 idle 标记收尾。
- **无状态气泡**：实时命令回复、审批/问卷提示、问卷指导气泡、错误、`[插话]`/`[已中断]`/`[已取消]`/`[发送失败]` 等状态提示。
- 审批/问卷提示和问卷指导气泡只作操作指引，不作为 running 证据；状态仍按最后状态气泡判断（见 §3）。
- **idle 标记**：`running → idle` 的 idle flush 产生的聚合气泡，或 D；它唯一表示 running→idle。可见的 idle 标记也称 idle 提示；手动压缩产生的 K 气泡不是 idle 标记。
- **running 气泡**：任何带 `running` footer 的状态气泡。

判定规则：

- 从最后一条消息往前找，跳过无状态气泡；第一条状态气泡的 footer 就是当前状态（D 直接表示 idle）。
- 没有状态气泡、也没有用户消息/异步唤醒证据时，视为未运行。
- 无状态气泡不改变 footer 状态，但 `[插话]`/未送达等提示会影响“普通消息是否触发 idle→running”的推断，见第 3 节。
- 例外：普通用户消息可能证明最后一条 idle 属于上一轮、后续还有新 run；见 3.1。否则 idle 标记就是当前状态。
- idle 标记必须实时发送（定义见第 0 节）；它是本轮 run 的最后一条状态气泡。
- idle→running 没有 running 状态变更气泡，由用户消息或新 run 的 running 气泡证明。

```text
running ── idle 标记（idle footer 或 D，实时） ──► idle
   ▲                                                 │
   │ 普通用户消息无插话成功 / 新 run 的 running 气泡  │
   └─────────────────────────────────────────────────┘
```

## 2. running → idle

- idle 标记是该 run 的最后一条状态气泡；该 run 之前产生的所有状态气泡必须排在 idle 标记之前。
- idle 标记之后、下一次 idle→running 之前，不应再出现 running footer 气泡。否则最后一条状态气泡会显示 running，与已停止矛盾。
- 如果 idle 后出现 running 气泡，只能解释为该 idle 已被唤醒（新 run 的输出），不能是旧 run 的补发。旧 run 的迟到块（例如 C）不能排到 idle 之后；实现必须保证旧 run 的完整块先于 idle 标记进入发送链。
- `[插话] 已进入当前回合` 不带状态，但只属于当前 run：它必须在当前 run 的 idle 标记之前，不能在 idle 之后补发。如果消息在当前 run 结束后（idle 之后）才被取走，它属于新 run，不再算插话成功，不发该气泡。
- 这里的“取走”指主 agent 领取该消息（下一步会带上它），不等待模型可见；同一 run 的后续 turn 仍算成功；run 已 idle 后领取不算成功（判定见 [输入、插话与 `/esc`](input-turn-control.md) §3.3）。领取后若最终没有进入模型，按未送达处理。
- 每个 run 恰好一个 idle 标记（发送成功时）：聚合气泡的 `idle` footer 或 D，二选一。
- 手动压缩的 K 块即使 footer 是 `idle`，也不是 idle 标记、不发 D；它不参与 N 的 idle 推断。
- 发送失败、reset/agent dispose 时不保证 idle 标记可见。

## 3. idle → running

idle→running 不发 running 气泡；由以下证据之一确认。

### 3.1 普通用户消息

> 本文的“正常路径”指 turn 正常结束（`completed`/`max-tokens`），且普通输入没有被丢弃/取消/切换；`error`/`abort`/`blocked` 属异常路径。

- 普通用户消息指会作为插话或 followup 投递给 agent 的输入；实时命令、审批/问卷等待期间的输入不算。**例外：idle 手动压缩期间收到的普通输入**不算，见下条。
- **idle 手动压缩期间**：`/compact` 命令本身是实时命令，不算普通用户消息；`/compact` 触发的手动压缩仍在运行时收到的普通消息，DSH 会先放入 inbox、等压缩结束后才启动 run。压缩期间状态仍按最后状态气泡（通常 `idle`）判断，该消息**不作为 idle→running 证据**；压缩结束、run 真正启动后，才由该 run 的状态气泡/后续输出体现。
- 出现 `[插话] 已进入当前回合`：消息已被当前 run 的下一步接收（claim），状态本来就是 running；不产生新的 idle→running。若随后被拒绝/重写而未进入模型，按未送达处理。成功气泡必须在当前 run 的 idle 标记之前（见第 2 节）。
- 最终没有插话成功，也没有 `未送达/未送入/拒绝` 提示：正常路径下消息会被一个 run 取走（空闲时立即开始新 run，运行中则属于后续 run）；如果期间已有其它唤醒，消息在该 run 中取走，不要求额外再起一个 run。因此后续会有一次 idle→running（由这条消息或其它唤醒触发）；用户可在新 run 的状态气泡出现前把状态判为 running。**例外：idle 手动压缩期间收到的消息**不适用本段：压缩期间仍按最后状态气泡判断；压缩结束后也只看该 run 的状态气泡/后续输出，不以消息本身为证据。成功气泡自身发送失败时本条不保证，以 `[发送失败]` 为准。例外：turn 因 error/abort 结束时，消息可能停泊在 inbox，要等下一次唤醒；此时不保证后续还有新 run，也不额外发成功/未送达提示，错误/中断气泡就是异常信号。`blocked` 的 pending 另见 §3.3 的 `消息可能未送达` 提示。
- 分支（均以正常路径、“最终没有插话成功、也没有未送达/拒绝提示”为前提）：
  - 发消息前最后一条状态气泡是 `idle`：消息开始新 run（idle→running）；之后的新 run 状态气泡到达前，以消息为 running 证据。idle 手动压缩期间除外，见本节上一条。
  - 发消息前最后一条状态气泡是 `running`：消息没有进入当前 run，属于后续 run（同一 run 的后续 turn 若取走它，会先发 `[插话]` 成功气泡，不属于本分支）；当前 run 的 idle 标记可能因发送延迟出现在消息之后，但那是上一轮的 idle，不是最终停止。消息之后的新 run 状态气泡才更新最终状态。
- 如果消息被明确告知未送达/拒绝，或消息是实时命令/审批/问卷等待期间的输入，或在 idle 手动压缩期间收到，则它不是 idle→running 证据，按最后状态气泡判断。

场景：A running → B 普通消息（无插话成功）→ C idle，且 A 与 C 之间没有其它 idle 标记。

- A 所在 run 是 R1；正常路径下 B 没有进入 R1，因此属于后续 run R2；error/abort 停泊的 B 不保证 R2。
- C 是 R1 的 idle 标记；C 仍表示 R1 已结束，但不是“B 没有生效”的证据，也不是最终停止。
- 正常路径下 B 保证 C 之后有一个 run R2（没有其它唤醒时由 B 唤醒；已有唤醒时 B 在 R2 中被取走）；R2 的第一条状态气泡（running 或新的 idle）决定最终显示。如果 B 是 error/abort 后停泊的消息，C 之后不保证有 R2，等下一次唤醒。
- 正常路径下，C 之后一定还有下一轮；C 本身仍是上一轮 R1 的 idle 标记，不是最终停止。
- 如果 B 最终插话成功（随后没有未送达/拒绝提示），则 B 属于 R1，C 是 R1 的最终 idle；B 不产生 R2。
- 如果 B 收到未送达/拒绝提示，则 B 不是证据；C 仍是 R1 的最终 idle（除非另有唤醒）。

### 3.2 异步消息唤醒

- job 完成通知（`tool-jobs`）、子 agent 结束（`subagent-settled`）、agent-message、team/webhook/schedule 等异步来源会以 `user/message` 的形式唤醒空闲 agent。
- 唤醒型 N 是普通完整块，带 `running` footer，由 `turn/start` 的临时零间隔立即发送；它出现在 idle 标记之后，证明 idle 已被唤醒。
- N 在 `step/start` 之后、该 step 的 `assistant/message` 之前进入 FIFO；来源过滤/格式见 [完整块与输出顺序](output-flow.md) §4 和 [工具与渲染](tools-and-rendering.md)。
- 如果异步来源被 `/show-subagent-result` off 隐藏、profile 没有挂对应通知（如 `tool-jobs`），或通知延迟到后续 step 才写入，则当时没有 N 作为 running 证据；只能等该 run 的其他状态气泡或下一个 idle 标记。
- N 在 idle 聚合气泡内时，按第 6 节的 N/idle 顺序推断。

### 3.3 不能静默丢消息

> 下文的“停泊”只指 turn 因 error/abort/blocked 结束、消息仍留在 inbox 且没有被丢弃；`/esc`、`/resume` 的 abort 是丢弃，按未送达提示处理，不属于停泊。blocked 停泊会发一条 `消息可能未送达`；error/abort 停泊不额外提示。

“没有插话成功 ⇒ 一定唤醒”依赖投递保证：

- 普通消息没有插话成功时，正常路径下必须保留并触发后续 idle→running；不能静默丢消息。turn 因 error/abort 结束时消息可能停泊，等下一次唤醒；错误/中断气泡即异常信号，不额外逐条提示。
- `turn/end` 为 `blocked` 且仍有 pending 投递时，core 发一条实时 `[发送失败] 消息可能未送达。`（不带 footer），不清理 pending；pending 之后仍可能在下次唤醒投递。每个 blocked turn 最多一条；claimed 的 `[发送失败] 消息未送达。` 仍按 §4 另发。
- 如果消息投递失败、被丢弃、取消或会话切换，视为最终未送达；只要窗口还能输出，就必须发未送达/拒绝提示。error/abort 停泊不算最终未送达，等下一次唤醒。
- 具体投递规则见 [输入、插话与 `/esc`](input-turn-control.md) §3。

## 4. idle 转变时的输出处理

`running → idle` 到达时，先强制恢复临时零间隔：清除所有原因、锚点和待发送目标，恢复配置值；无论 idle flush 是否含目标 A，原因都不恢复。pending 投递跟踪跨 idle 保留；claimed 未可见的输入按 §3.3 发一条通用未送达提示并删除其 delivery entry，不能静默清掉。然后：

1. 取消 A/B 的工具窗口定时器。
2. 关闭开放的 A/B；完整块进入 FIFO，不自动 flush。
3. 如果有异常开放的 B：记录 warning；取消 flush 定时器；以 `running` footer flush FIFO（FIFO 为空时这次 flush 是 no-op），然后发送 D，结束。
4. 否则取消 flush 定时器，以 `idle` footer flush FIFO；如果 FIFO 为空（没有任何块被 flush），发送 D，结束。

- D = `[状态变更] idle`，无 footer。
- 工具窗口与 idle 的先后：timer 先到则块已入 FIFO；idle 先到则取消 timer、drain；两种都只产生一个 idle 标记。
- 手动 `/compact` 可以在 idle 运行（没有 `running → idle`）：K_start/K_summary 仍按普通完整块 flush，footer 取当时 status（通常 `idle`）；它们不是 idle 标记、不发 D（见第 2 节）。
- 压缩异常停止（缺失 `compaction/end`）时，临时零间隔由下一条 `turn/start` 或 reset 兜底清除；running 中的压缩还可由 `running → idle` 清除，idle 手动压缩没有这个事件。
- idle 标记与异步 N 的顺序见第 6 节。

## 5. `turn/end` 与 idle 折叠

- `turn/end` 本身不 flush；这样最后一个 turn 的 idle 可以折进聚合 footer。
- 多 turn 连续运行时，上一 turn 的输出在下一 `turn/start` 的激活 flush 中及时发出，footer 为 `running`；turn 之间不产生 idle 标记。
- `turn/end` 时目标 A 已产生但未发送的处理见 [完整块与输出顺序](output-flow.md) §3.2.2.3；`running → idle` 会强制清除全部原因（第 4 节）。
- 没有 `turn/start` 的 idle 手动压缩不经过本节，也不触发第 4 节；K 块按普通完整块在生效 0 下 flush，不发 D。

## 6. 输出顺序与 N/idle 推断

块级顺序（完整块生成/关闭 → FIFO → flush → 发送链）由 [完整块与输出顺序](output-flow.md) §1 定义；本节只补状态边界与跨源顺序。

- D 在本轮 A/B/C/E/N/K_start/K_summary 之后。
- N 可以出现在 D 之后；那是新 run 的 N。
- N 与实时命令没有稳定先后。
- 实时命令可能插到待聚合正文之前；这是“不受 output-interval 限制”的取舍。
- 临时零间隔只改变 flush 时机，不改变生成/发送链顺序。

### 6.1 异步 N 与 idle 标记的顺序推断

定义：

- **idle 标记 M**：`running → idle` 的 idle flush 产生的气泡，或 D。
- idle 标记由触发事件决定，不由 footer 文本决定；带 `running` footer 的 A/B/C/E/N/K_start/K_summary 不是 idle 标记。
- 实时输出没有 footer，不构成 idle 标记；手动压缩产生、footer 恰好为 `idle` 的 K 块也不是 idle 标记。

对 N 而言：

- N 在 M 的气泡内、footer 上方：N 在 M **之前**；
- 否则按 N 所在气泡与 M 的发送链入队顺序比较；N 在 M **之后** ⇔ N 生成于 M 之后的 run。
- “之前/之后”是发送链入队顺序或气泡内相对 footer 的位置，不是用户实际读到的时间；发送链延迟不重排。

必须成立的推断：

1. **N 在最近的 idle 标记之后**：该 idle 对应的睡眠已经结束，N 生成于 running step；唤醒者类型不要求区分。
2. **N 在某个 idle 标记之前**（含 idle 气泡内、footer 上方）：N 已在该 idle 前被消费；该 idle 后若再醒来，唤醒者是新的 idle 后事件，不是这条 N。

为什么成立：N 在 `user/message` 回调同步入 FIFO；idle 先 drain + flush 再发 D，所以 idle 前产生的 N 只能在该 idle 标记之前，或在该 idle 气泡 footer 上方；idle 后产生的 N 必在后续 run。N 的归属按 `user/message` 到达时的 run 判定；DSH 同步广播保证旧 run 的 N 不会晚于 idle 回调。M2 气泡内的 N 对 M2 是之前、对上一个 idle M1 仍是之后，两条推断对应不同标记，不矛盾。

实现必须保持上述顺序（同步入队、idle 先 drain 再发 D、单发送链、状态监听同步、只处理当前会话/主 agent）；具体实现约束见 [输出状态机、FIFO 与发送链](../design/output-flow.md) §9。

## 7. 验收

- **最后状态**：idle 标记后到下一 run 前没有 running footer；idle 后出现 running 气泡只能来自新 run；旧 run 的迟到块（例如 C）不能晚于 idle 标记；N 按 `user/message` 到达时的 run 判定。
- **idle 强制恢复**：即使目标 A 尚未发送，idle 也清除全部原因、锚点、目标；idle flush 含目标 A 也不恢复原因。
- **turn/end 不 flush**：多 turn 连续运行时，上一 turn 的输出在下一 `turn/start` 的激活 flush 中发出、footer running；turn 之间不产生 idle 标记。
- **插话成功顺序**：`[插话] 已进入当前回合` 只出现在当前 run 的 idle 之前；同一 run 的后续 turn claim 仍成功；run 结束后（idle 之后）才取走的消息不发成功气泡，按新 run 处理；claim 后未进入模型按未送达处理。
- **用户消息证据**：正常路径下，A running → B 普通消息（无插话成功）→ C idle → R2 的 running 或新 idle；C 不是最终停止；B 有插话成功/未送达提示时不产生 R2 推断。error/abort 停泊的 B 不保证 R2。
- **idle 手动压缩期间的消息**：状态仍按最后状态气泡（通常 `idle`）；消息不作为 running 证据；压缩结束后才处理。
- **异步唤醒**：idle → job/subagent 完成 → 唤醒型 N 立即发送、footer running，排在 idle 标记之后。
- **N/idle 顺序**：N 在 idle 前进入 idle 聚合气泡时在 footer 上方、不发 D；已被 timer/用户输入/turn-start 等 flush 时排在 idle 标记之前；N 在下一个 idle 气泡 M2 里时，对 M2 是之前、对上一个 M1 是之后；带 running footer 的块和手动压缩的 idle footer K 块都不是 idle 标记。
- **手动压缩**：K 带 idle footer 但不是 idle 标记、不发 D；`/esc` 取消后由 `compaction/end` 恢复；缺失 end 由 turn/start/reset 兜底，running 中的压缩由 running→idle 兜底。
- **工具窗口竞争**：timer 与 idle 先后只产生一个 idle 标记；有可见异常 B 时用 running footer + D；若异常 B 都被 `/show-*` 过滤为空但还有 A 等可见块，仍用 running footer + D；若 drain 后没有可见块（FIFO 为空），只发 D。
- **发送链延迟**：C 排队时 B 到达并唤醒 R2，C 仍先于 R2 输出；前一条 `send` 未返回时 N 仍在正确发送链位置。
- **send 失败/reset/dispose**：不保证 idle 标记；成功气泡或未送达提示自身发送失败时，状态推断不保证。
- **投递异常可感知**：steer/followup 跨 idle 后 claim 再 pre-step reject，必须有一条通用 `[发送失败]`；`/esc`、`/resume` 多条排队也只发一条；已可见输入不发未送达。
- **blocked 停泊**：`turn/end` 为 blocked 且仍有 pending 时，发一条 `[发送失败] 消息可能未送达。`；pending 不清，后续唤醒仍可投递；claimed 的 `消息未送达` 单独一条。
- **交互提示失败**：交互仍 active 时，提示发送失败立即 fail-closed，只发通用 `[发送失败]`，不等到超时。

## 8. 范围与链接

- 块/FIFO/flush/临时零间隔/实时旁路：[完整块与输出顺序](output-flow.md)
- footer/指标：[状态与底栏](status-footer.md)
- 消息分流/插话成功/未送达：[输入、插话与 `/esc`](input-turn-control.md)
- 异步 N 来源/顺序：[DSH 异步消息](../research/dsh-async-events.md)
- 实现：[输出状态机、FIFO 与发送链](../design/output-flow.md) §1.3/§5.7/§9
