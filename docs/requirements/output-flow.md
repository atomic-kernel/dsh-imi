# 完整块与输出顺序

> 本文定义 `outputIntervalSec = 0` 和 `> 0` 时的对外输出行为。
> 事件顺序依据见 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md)；异步消息依据见 [DSH 异步消息](../research/dsh-async-events.md)。

## 1. 输出总览

```text
完整块 -> OutputFifo -> flush -> 一个 footer -> imi_backend_send()
```

- 完整块进入 FIFO 时**不带 footer**；footer 只在 flush 时生成一次。
- `outputIntervalSec = 0`：每个完整块立即 flush，等价于单元素 FIFO。
- `outputIntervalSec > 0`：FIFO 非空时启动一次性定时器，到点把当前 FIFO 合并成一个气泡发送。
- 合并按 FIFO 顺序，块之间用空行分隔；空块不入队。
- 一次 flush 只调用一次 `imi_backend_send()`；backend 负责物理分段。
- 实时命令、异步通知不进入 OutputFifo，直接调用 `imi_backend_send()`。
- footer 状态在 flush 时确定；不修改已经 flush 的文本。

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
- A 内可以包含工具段，但整条 A 只有一个 footer（在 flush 时生成）。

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
- 在 `outputIntervalSec > 0` 时，E 和其他完整块一样进入 OutputFifo，可能被聚合；聚合 footer 仍可由 idle 触发，但 E 本身不单独承担 idle 折叠。

## 3. OutputFifo 与 flush

### 3.1 普通 interval flush

- `outputIntervalSec > 0` 时，FIFO 第一次非空启动一次性定时器。
- 到点 flush 当前 FIFO；如果之后又有新块，重新启动定时器。
- 普通 interval flush 的 footer 为 `running`（除非 flush 由 idle 触发）。
- `outputIntervalSec = 0` 时没有 interval 定时器，每个完整块关闭后立即 flush。

### 3.2 用户消息

- 用户发送**非实时命令**消息后：
  - 立即 flush 当前 FIFO；
  - 设置 one-shot `flushNext`：下一个完整块立即 flush，然后恢复 interval；
  - 不把 `outputIntervalSec` 永久改成 0。
- 用户消息不会关闭还在 0.5s 窗口里的 A/B；它们稍后关闭时再按上述规则处理。
- 实时命令不触发这个 flush。

### 3.3 `turn/start`

- 下一个 `turn/start` 到达时，先把上一 turn 的 FIFO 以 `running` footer flush，再处理新 turn。
- `turn/end` 本身不 flush；这样最后一个 turn 的 idle 可以折进聚合 footer。
- 多 turn 运行中，上一 turn 的输出在下一 turn 开始时及时发出。
- `step/start` 在 `> 0` 且没有 `flushNext` 时只关闭 A/B 入 FIFO，允许一个 turn 内跨 step 聚合；`= 0` 时边界块仍立即 flush。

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

### 3.5 实时命令

- `/status`、审批/问卷提示、错误文本等实时输出不进入 OutputFifo，直接调用 `imi_backend_send()`。
- 实时输出带自己的 footer，状态取当时值。
- 实时输出不 flush 待聚合 FIFO；它可能插到待聚合正文前面。
- 实时输出不消耗 `flushNext`。

### 3.6 错误与发送失败

- `turn/end` 只有 `error` 原因发一条带 footer 的 `[错误] <文本>`；文本为空时用
  `[错误] 当前回合失败。`；`aborted`、`max-tokens`、`blocked` 不额外发气泡。
- 发送失败：核心记日志并直接调用 `send` 发 `[发送失败] 消息未送达。`；不带 footer；
  可能排在之后已发出的输出后面；自身失败只记日志，不递归、不重试。
- 长文本由 backend 拆成多条物理气泡；footer 放在最后一条物理气泡。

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

### 4.2 输出规则

- N 立即调用 `imi_backend_send()`，**不进 OutputFifo**。
- N **不带 footer**，无论 `outputIntervalSec` 是 0 还是 >0。
- N 不参与 A/B/C/E/D 的判定，不影响 `flushNext`，不触发 idle 折叠。
- N 可以在 turn 运行时到达，也可以出现在 D 之后；D 只保证是本轮 turn 输出的最后一条。
- 不建议把 N 和待聚合正文合并；它是 out-of-band 通知，需要及时显示。
- 子 agent / agent 的 closing message 最多 20 行，超出追加 `…`；不做摘要。

### 4.3 压缩摘要

- 上下文压缩完成后，如果 `/show-compact` 为 on（默认 off），显示一条：

```text
[压缩摘要]
<摘要全文>
```

- 不带 footer、不进聚合队列、不参与 idle 判定；可以出现在任意位置。
- `/compact` 命令本身的回执 `上下文已压缩。` 不受此开关影响。
- 摘要全文由宿主提供；过长时由 backend 分段，不做摘要二次生成。

## 5. 顺序

- 完整块的生成顺序 -> OutputFifo 顺序 -> flush 顺序 -> `send` 调用顺序；物理顺序由 backend 队列保证。
- A/B/C/E 的输出顺序由关闭和 flush 决定；D 在本轮 A/B/C/E 之后。
- 异步 N 可以插入任意位置；它不保证与 turn 输出有稳定先后。
- 实时命令可能插到待聚合正文之前；这是“不受 output-interval 限制”的取舍。

## 6. 范围与链接

- 工具文本格式见 [工具与渲染](tools-and-rendering.md)。
- 底栏格式、tps/ttft/ctx 见 [状态与底栏](status-footer.md)。
- OutputFifo、定时器、异步 source 的具体实现见 [输出状态机、FIFO 与发送](../design/output-flow.md)。
