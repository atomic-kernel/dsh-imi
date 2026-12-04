# 状态与底栏

> 本文只写用户看到的状态、footer 和指标定义；不写事件字段、timer 或数据结构。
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
- `outputIntervalSec = 0`：每个完整块单独发送，footer 属于该块气泡。
- `outputIntervalSec > 0`：多个完整块合并成一个聚合气泡，只保留一个 footer。
- 一个气泡只有一个 footer；助手气泡里吸收的工具段不单独出 footer。
- idle 提示（`[状态变更] idle`）没有 footer。
- 异步通知没有 footer。
- 压缩摘要（`[压缩摘要]`）没有 footer。
- 插话成功/未送达/失败、`/esc` 确认等状态提示没有 footer。
- `[发送失败] 消息未送达。` 没有 footer。
- 实时命令/审批/问卷/错误文本有自己的 footer，状态取发送时值。

## 2. 状态语义

- 只关注主 agent；子 agent 的运行状态不进入底栏。
- 不再发送 `[状态变更] running` 气泡。
- 每个 run 恰好一个 idle 提示：**聚合 footer = idle** 或 **`[状态变更] idle`**，二选一。
- 运行中收到 idle 时：
  1. 先关闭待发送的正文/工具内容；
  2. 没有未关闭的工具调用时，把待聚合内容以 idle footer 发出；队列为空则发 idle 提示；
  3. 有未关闭的工具调用属于异常：先以 running footer 刷出，再发 idle 提示，并记警告；
  4. 工具调用不会拿到 idle footer。
- 如果助手正文和工具同时待发送（异常），不把助手正文折成 idle；全部以 running 刷出后
  再发 idle 提示。
- idle 提示只保证是本轮 turn 输出的最后一条；异步通知可以出现在它之后。

## 3. footer 状态

### 3.1 `outputIntervalSec = 0`

| 场景 | footer 状态 |
|---|---|
| 助手正文在 idle 时关闭 | `idle` |
| 助手正文在下一个 step/turn 或工具窗口超时时关闭 | `running` |
| 工具调用气泡 | `running` |
| 独立工具结果 | `running` |
| 失败/中止的尝试 | `running` |
| idle 提示 | 无 footer |
| 异步通知 | 无 footer |

- 0 模式下每个块立即发送；正常不会把工具/结果留到 idle。
- 如果 idle 时还有未关闭工具调用，按异常路径处理：全部以 running 刷出，再发 idle 提示；
  助手正文也不折 idle。

### 3.2 `outputIntervalSec > 0`

| 场景 | footer 状态 |
|---|---|
| 普通间隔发送 | `running` |
| 用户消息后立即发送 | 当前状态（通常 running） |
| 下一个 turn 开始时发送上一 turn | `running` |
| 用户消息后的下一条完整块立即发送 | 当前状态（通常 running） |
| idle 且没有异常未关闭工具 | `idle` |
| idle 且有异常未关闭工具 | 先以 `running` 发送，再发 idle 提示 |
| 实时命令/审批/问卷/错误 | 自己的 footer，取发送时状态 |
| idle 提示 | 无 footer |
| 异步通知 | 无 footer |

- 聚合 footer 是气泡级，不是块级；聚合里只有工具/结果/尝试时，idle 也可以成为聚合 footer。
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

- `outputIntervalSec = 0`：
  - 助手正文使用该 step 的 ttft、当前 turn 级 tps；
  - 工具/结果/尝试使用当前或最近值；
  - 算不出来显示 `--`。
- `outputIntervalSec > 0`：
  - 聚合气泡使用当前 turn 级 tps、最近 step 的 ttft、当前 ctx/status；
  - ttft 取聚合中最后一个块的 step，tps 取 turn 级累计；
  - 算不出来显示 `--`。
- idle 提示和异步通知没有指标。
- 指标缺失时不能伪造。

## 9. 限制

- 只用结算后的模型消息时，拿不到流式过程中的实时 tps/ttft。
- 失败/中止的尝试需要单独处理才能显示半截内容和 ttft。
- 压缩后的真实占用依赖上下文投影；只靠 usage 会虚高到下一次请求。
- 异步通知不参与指标；它没有 footer。
- 异步通知可能让 idle 提示不再是全局最后一条；idle 只保证本轮 turn 输出最后。

## 10. 相关

- [完整块与输出顺序](output-flow.md)
- [工具与渲染](tools-and-rendering.md)
- [dsh-tui 指标与状态研究](../research/dsh-metrics-status.md)
- [事件序列](../research/dsh-agent-event-sequence.md)
