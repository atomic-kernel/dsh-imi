# 状态与底栏

> 本文只写 footer 格式、指标取值和 footer 状态；状态转变、idle 标记与顺序见 [状态显示与转变时序](status-flow.md)，块/flush/临时零间隔见 [完整块与输出顺序](output-flow.md)。
> 指标计算依据见 [dsh-tui 指标研究](../research/dsh-metrics-status.md) 和
> [事件序列](../research/dsh-agent-event-sequence.md)。

## 1. 底栏格式

普通正文/工具/结果/尝试气泡带底栏：

```text
ctx 13k/64k (20%) · running · 12 tps · ttft 0.8s
```

- 固定四个字段，用 ` · ` 分隔：ctx、状态、tps、ttft。
- 指标缺失：
  - ctx 缺失：`ctx --/-- (--%)`
  - tps 缺失：`-- tps`
  - ttft 缺失：`ttft --`
- 数值格式：
  - ctx 的 used/window：>= 1000 时 `Math.round(v/1000)k`，否则整数；
  - 百分比：`Math.round`，上限 999；
  - tps：整数（四舍五入）；
  - ttft：秒，保留 1 位小数。
- footer 属于**真正发出的气泡**，不是单个输出块的固有字段；作用域（0 模式单块/边界合并、>0 聚合）见 [完整块与输出顺序](output-flow.md) §1。
- 一个气泡只有一个 footer；助手气泡里吸收的工具段不单独出 footer。
- D（`[状态变更] idle`）没有 footer；如果 idle 提示是带 `idle` footer 的聚合气泡，则 footer 正常存在。
- N/K 是普通完整块，footer 随 flush 生成，不是 status-only footer；N 作为聚合最后一块时用 N 创建时的指标快照。`running → idle` 的 idle flush 聚合气泡（最后一块可以是 N/K/其它普通块）就是 idle 标记；手动压缩产生的 K 气泡不是。
- 目标 A 的 footer 仍按关闭/flush 场景取状态；临时零间隔不改变 footer 口径。
- 插话成功/未送达/失败、`/esc` 确认等状态提示没有 footer。
- `[发送失败] 消息未送达。` 没有 footer。
- 实时命令/审批/问卷提示、问卷指导气泡、错误文本**不带 footer**，状态不进入底栏；它们不构成 idle 标记。

## 2. 状态语义

- **D**：`[状态变更] idle`，独立状态气泡，无 footer、无指标、不进 FIFO。
- **idle 标记**：`running → idle` 的 idle flush 产生的聚合气泡，或 D；由触发事件决定，不由 footer 文本决定；手动压缩产生的 K 气泡不是。
- 手动压缩的 K 块即使 footer 是 `idle`，也只是普通状态气泡：可以显示当前 idle，但不是 idle 标记、不发 D、不参与每 run 一个 idle 标记的判定。
- **idle 提示**：发送成功的 idle 标记，可以是带 `idle` footer 的聚合气泡，也可以是 D。
- 只关注主 agent；子 agent 的运行状态不进入底栏。
- 不再发送 `[状态变更] running` 气泡。
- 每个 run 恰好一个 idle 标记（发送成功时；聚合 footer = idle 或 `[状态变更] idle`）；最后状态气泡、用户消息/异步唤醒作为状态证据的规则见 [状态显示与转变时序](status-flow.md)。
- idle 标记只保证是本轮输出的最后一条；异步通知可以出现在它之后。具体顺序见 status-flow.md §6。
- footer 状态取 idle 或 running 的规则见 §3；临时零间隔只改变发送时机，不改变 footer 口径。

## 3. footer 状态

footer 只表示该气泡 flush 时的状态；如何从最后一条状态气泡判断当前 running/idle、idle 标记与用户消息证据见 [状态显示与转变时序](status-flow.md) §1。

### 3.1 生效 interval = 0

| 场景 | footer 状态 |
|---|---|
| 助手正文在 idle 时关闭 | `idle` |
| 助手正文在下一个 step/turn 或工具窗口超时时关闭 | `running` |
| 工具调用气泡 | `running` |
| 独立工具结果 | `running` |
| 失败/中止的尝试 | `running` |
| D | 无 footer（D 不是完整块） |
| 异步通知 N | 与普通完整块相同 |
| 压缩块 K_start/K_summary | 与普通完整块相同 |

- 发送时机/边界合并见 [完整块与输出顺序](output-flow.md)；idle 标记与状态显示见 [状态显示与转变时序](status-flow.md)；本表只定 footer 状态。
- 如果 idle 时还有未关闭工具调用，按异常路径处理：全部以 running 刷出，再发 D；
  助手正文也不折 idle。如果这些 B 都被 `/show-*` 过滤为空，且没有其它可见块（A 等），则 drain 后 FIFO 为空，只发 D；否则仍先 running 刷出可见块，再发 D。
- 临时零间隔期间按生效 0 的规则发送；footer 仍按块/idle 场景取状态，不因临时零间隔改变。
- 审批/问答开始或结束时因临时零间隔触发的 FIFO flush，footer 取当时状态（通常 running）；交互提示本身走实时输出、不带 footer。

### 3.2 生效 interval > 0

| 场景 | footer 状态 |
|---|---|
| 普通间隔发送 | `running` |
| 用户消息后立即发送 | 当前状态（通常 running） |
| 下一个 turn 开始时发送上一 turn | `running` |
| 临时零间隔期间（用户消息/turn-start/审批问答） | 按块/idle 场景取状态（通常 `running`） |
| idle 且没有异常未关闭工具 | `idle` |
| idle 且有异常未关闭工具 | 先以 `running` 发送，再发 D；drain 后无可见块时只发 D |
| 实时命令/审批/问卷提示与指导气泡/错误 | 无 footer |
| D | 无 footer（D 不是完整块） |
| 异步通知 N | 与普通完整块相同 |
| 压缩块 K_start/K_summary | 与普通完整块相同 |

- 聚合 footer 是气泡级，不是块级；聚合里只有工具/结果/尝试时，idle 也可以成为聚合 footer。
- 临时零间隔期间按生效 interval = 0 的规则发送；footer 仍按块/idle 场景取状态，不因临时零间隔改变。
- 但工具调用还没关闭时，它是异常，不属于正常聚合内容；有可见 B 时必须 running 发送 + D；B 全被过滤且没有其它可见块时只发 D。
- 0 模式的“只有助手正文能折 idle”是块级规则；>0 的 idle 是聚合气泡级规则。

## 4. tps

- tps 按 **step 级**统计。这是有意简化：不做 turn 累计，和 dsh-tui 的 turn 级底栏不同。

```text
tps = outputTokens / (decodeMs / 1000)
decodeMs = 该 step 结算时间 - 该 step 首 token 时间
```

- 只算 output；reasoning 已包含在 output；不算 input/cache。
- 不是滚动平均；每个 step 结算后得到该 step 的 tps。
- 只用结算后的模型消息时，拿不到流式过程中的实时 tps；只在结算后计算。
- 失败/中止的 step 没有 token 结算时不计入；失败尝试的 token 也不计入。
- tps 显示整数（四舍五入），不显示小数。

## 5. ttft

- ttft 按 **step 级**统计，和 dsh-tui 的 `/trace` 口径一致：

```text
ttft = 该 step 首条流式记录时间 - step 开始时间
```

- 首条流式记录通常是 block-start，不是首个 token；这是 dsh-tui 口径。
- 重试时 first-wins：取该 step 最早的首条流式记录；重试等待会算进 ttft。
- 只在 step 结算后可精确计算。
- 显示为秒，保留 1 位小数；算不出来显示 `--`。

## 6. ctx

```text
ctx = used / contextWindow
percent = min(999, used / contextWindow * 100)
```

- `used` 优先取上下文占用投影；没有投影时回退到最近一次请求的 input + cacheRead + cacheWrite。
- `contextWindow` 取最新路由的上下文窗口，不是 output 上限。
- 压缩后应反映压缩后的占用；只靠 usage 会虚高到下一次请求。
- 格式示例：`13k/64k (20%)`；`k` 按四舍五入，百分比取整数，上限 999。

## 7. 每个气泡的指标

- 每个完整块在关闭/创建时快照 `BlockMetrics`（tps/ttft）。
- 生效 interval = 0：
  - 助手正文使用该 step 的 ttft/tps 快照；
  - 工具/结果/尝试/异步 N/压缩块 K_start/K_summary 使用创建时的当前或最近值；
  - 算不出来显示 `--`。
- 生效 interval > 0：
  - 聚合气泡的 tps/ttft 取聚合中**最后一个块**的指标快照；
  - ctx/status 取 flush 时的当前值；
  - 算不出来显示 `--`。
- 临时零间隔只改变发送时机，不改变指标口径。
- D 没有指标；idle 聚合气泡按上面的聚合规则取最后一块 tps/ttft + 当前 ctx/status。
- 指标缺失时不能伪造。

## 8. 限制

- 只用结算后的模型消息时，拿不到流式过程中的实时 tps/ttft。
- 失败/中止的尝试需要单独处理才能显示半截内容和 ttft。
- 压缩后的真实占用依赖上下文投影；只靠 usage 会虚高到下一次请求。

## 9. 相关

- [完整块与输出顺序](output-flow.md)
- [状态显示与转变时序](status-flow.md)
- [工具与渲染](tools-and-rendering.md)
- [dsh-tui 指标与状态研究](../research/dsh-metrics-status.md)
- [事件序列](../research/dsh-agent-event-sequence.md)
