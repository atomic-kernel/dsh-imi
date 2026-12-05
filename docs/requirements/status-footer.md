# 状态与底栏

> 本文只写用户看到的状态、footer 和指标定义；不写事件字段、timer 或数据结构。
> 生效 interval 由配置值和临时零间隔共同决定；临时零间隔规则见 [完整块与输出顺序](output-flow.md) 3.2。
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
- footer 属于**真正发出的气泡**，不是单个输出块的固有字段。
- `outputIntervalSec` 是 `/output-interval` 设置的配置值；`effectiveOutputIntervalSec` 是实际生效值：临时零间隔期间为 0，否则等于配置值。
- 生效 interval = 0：每个完整块单独发送，footer 属于该块气泡。
- 生效 interval > 0：多个完整块合并成一个聚合气泡，只保留一个 footer。
- 临时零间隔期间生效 interval 视为 0，不改变配置值。
- 一个气泡只有一个 footer；助手气泡里吸收的工具段不单独出 footer。
- idle 提示（`[状态变更] idle`）没有 footer。
- 异步通知 N 是普通完整块，和其他块一样进入 OutputFifo；N 的 footer 在 flush 时生成，不是 N 生成时的 status-only footer。
- N 可以是聚合气泡的最后一块，这时 footer 使用 N 创建时的指标快照；N-only idle 时该聚合气泡就是 idle 提示，不发 D。
- 目标 A 的 footer 仍按关闭/flush 场景取状态；临时零间隔不改变 footer 口径。
- 压缩开始块 K_start 和压缩摘要块 K_summary 都是普通完整块，footer 在 flush 时生成；不是状态提示。
- 插话成功/未送达/失败、`/esc` 确认等状态提示没有 footer。
- `[发送失败] 消息未送达。` 没有 footer。
- 实时命令/审批/问卷/错误文本**不带 footer**，状态不进入底栏；它们不构成 idle 标记。

## 2. 状态语义

- 只关注主 agent；子 agent 的运行状态不进入底栏。
- 不再发送 `[状态变更] running` 气泡。
- N 参与普通完整块聚合；N-only idle 的聚合气泡是 idle 提示，不额外发 D。
- 每个 run 恰好一个 idle 提示：**聚合 footer = idle** 或 **`[状态变更] idle`**，二选一。
- 运行中收到 idle 时：
  1. 先关闭待发送的正文/工具内容；
  2. 没有未关闭的工具调用时，把待聚合内容以 idle footer 发出；队列为空则发 idle 提示；
  3. 有未关闭的工具调用属于异常：先以 running footer 刷出，再发 idle 提示，并记警告；
  4. 工具调用不会拿到 idle footer。
- 如果助手正文和工具同时待发送（异常），不把助手正文折成 idle；全部以 running 刷出后
  再发 idle 提示。
- idle 提示只保证是本轮 turn 输出的最后一条；异步通知可以出现在它之后。
- `running → idle` 时强制恢复临时零间隔：清除目标 A、待进入锚点和审批/问答原因，恢复配置值；即使 idle flush 不含目标 A 也一样。

## 3. footer 状态

### 3.1 生效 interval = 0

| 场景 | footer 状态 |
|---|---|
| 助手正文在 idle 时关闭 | `idle` |
| 助手正文在下一个 step/turn 或工具窗口超时时关闭 | `running` |
| 工具调用气泡 | `running` |
| 独立工具结果 | `running` |
| 失败/中止的尝试 | `running` |
| idle 提示 | 无 footer |
| 异步通知 N | flush 时按普通完整块生成 footer |
| 压缩块 K_start/K_summary | 与普通完整块相同，flush 时生成 footer |

- 0 模式下每个块立即发送；正常不会把工具/结果留到 idle。
- 如果 idle 时还有未关闭工具调用，按异常路径处理：全部以 running 刷出，再发 idle 提示；
  助手正文也不折 idle。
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
| idle 且有异常未关闭工具 | 先以 `running` 发送，再发 idle 提示 |
| 实时命令/审批/问卷/错误 | 无 footer |
| idle 提示 | 无 footer |
| 异步通知 N | 与普通完整块相同，flush 时生成 footer |
| 压缩块 K_start/K_summary | 与普通完整块相同，flush 时生成 footer |

- 聚合 footer 是气泡级，不是块级；聚合里只有工具/结果/尝试时，idle 也可以成为聚合 footer。
- 临时零间隔期间按生效 interval = 0 的规则发送；footer 仍按块/idle 场景取状态，不因临时零间隔改变。
- 但工具调用还没关闭时，它是异常，不属于正常聚合内容；必须 running 发送 + idle 提示。
- 0 模式的“只有助手正文能折 idle”是块级规则；>0 的 idle 是聚合气泡级规则。

## 4. 事件顺序（用户可见）

正常 turn 的用户可见顺序通常是：

```text
助手正文/工具 -> 工具结果 -> 尝试 -> … -> idle 提示
```

- 最后一个 turn 的正文可能在状态仍是 running 时发出；idle 可能随后以 footer 或
  `[状态变更] idle` 出现。
- 如果下一个 turn 已经开始，上一 turn 的内容先以 running footer 发出；idle 之后再处理。
- 因此可能出现：

```text
聚合 footer: running
[状态变更] idle
```

也可能是：

```text
聚合 footer: idle
（没有 idle 提示）
```

- 异步通知可以出现在任意位置，包括 idle 提示之后。
- 临时零间隔只改变发送时机，不改变用户可见顺序；N 与 idle 标记的调用顺序按事件顺序，物理顺序由 backend 保证。
- N 在 idle 聚合气泡中位于 footer 上方；带 `running` footer 的 N 不是 idle 标记，N-only idle 的 idle footer 才是。

## 5. tps

- tps 按 **turn 级**统计，和 dsh-tui 底栏一致：

```text
tps = Σ outputTokens / Σ(decodeMs / 1000)
decodeMs = 该 step 结算时间 - 该 step 首 token 时间
```

- 只算 output；reasoning 已包含在 output；不算 input/cache。
- 不是滚动平均；turn 结束时得到该 turn 的最终值。
- 只用结算后的模型消息时，拿不到流式过程中的实时 tps；只在结算后计算。
- 失败/中止的 step 没有 token 结算时不计入；失败尝试的 token 也不计入。
- tps 显示整数（四舍五入），不显示小数。

## 6. ttft

- ttft 按 **step 级**统计，和 dsh-tui 的 `/trace` 口径一致：

```text
ttft = 该 step 首条流式记录时间 - step 开始时间
```

- 首条流式记录通常是 block-start，不是首个 token；这是 dsh-tui 口径。
- 重试时 first-wins：取该 step 最早的首条流式记录；重试等待会算进 ttft。
- 只在 step 结算后可精确计算。
- 显示为秒，保留 1 位小数；算不出来显示 `--`。

## 7. ctx

```text
ctx = used / contextWindow
percent = min(999, used / contextWindow * 100)
```

- `used` 优先取上下文占用投影；没有投影时回退到最近一次请求的 input + cacheRead + cacheWrite。
- `contextWindow` 取最新路由的上下文窗口，不是 output 上限。
- 压缩后应反映压缩后的占用；只靠 usage 会虚高到下一次请求。
- 格式示例：`13k/64k (20%)`；`k` 按四舍五入，百分比取整数，上限 999。

## 8. 每个气泡的指标

- 每个完整块在关闭/创建时快照 `BlockMetrics`（turn/step/ttft/tps）；flush 时生成 footer。
- 生效 interval = 0：
  - 助手正文使用该 step 的 ttft/tps 快照；
  - 工具/结果/尝试/异步 N/压缩块 K_start/K_summary 使用创建时的当前或最近值；
  - 算不出来显示 `--`。
- 生效 interval > 0：
  - 聚合气泡的 tps/ttft 取聚合中**最后一个块**的指标快照；
  - ctx/status 取 flush 时的当前值；
  - 算不出来显示 `--`。
- 临时零间隔只改变发送时机，不改变指标口径。
- 目标 A 按关闭/flush 场景取指标，不因临时零间隔改变。
- idle 提示没有指标；N 与压缩块 K_start/K_summary 是普通完整块，参与 flush 指标，不单独带 status-only footer。
- 指标缺失时不能伪造。

## 9. 限制

- 只用结算后的模型消息时，拿不到流式过程中的实时 tps/ttft。
- 失败/中止的尝试需要单独处理才能显示半截内容和 ttft。
- 压缩后的真实占用依赖上下文投影；只靠 usage 会虚高到下一次请求。
- 异步 N 与压缩块是普通完整块，参与 flush 指标；它们没有独立的 status-only footer。
- 临时零间隔只改变发送时机，不改变指标口径；`running → idle` 会强制清除临时零间隔原因。
- 异步通知可能让 idle 提示不再是全局最后一条；idle 只保证本轮 turn 输出最后。

## 10. 相关

- [完整块与输出顺序](output-flow.md)
- [工具与渲染](tools-and-rendering.md)
- [dsh-tui 指标与状态研究](../research/dsh-metrics-status.md)
- [事件序列](../research/dsh-agent-event-sequence.md)
