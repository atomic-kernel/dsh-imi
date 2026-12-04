# 状态与底栏

> 本文定义 `outputIntervalSec = 0` 和 `> 0` 时的状态气泡、footer 和指标。
> 异步消息依据见 [DSH 异步消息](../research/dsh-async-events.md)。

## 1. 底栏格式

普通正文/工具/结果/attempt 气泡带底栏：

```text
ctx xxk/xxk(xx%) · running/idle · xx tps · ttft xxs
```

- footer 属于 **flush 产生的气泡**，不是单个 A/B/C/E 块的固有字段。
- `outputIntervalSec = 0`：每个完整块单独 flush，footer 属于该块气泡。
- `outputIntervalSec > 0`：多个完整块合并成一个聚合气泡，只保留一个 footer。
- D（`[状态变更] idle`）不带 footer。
- 异步 N（job/subagent/agent/team/webhook/schedule 通知）不带 footer。
- 一个气泡只有一个 footer；A 内吸收的工具段不单独出 footer。

## 2. 状态语义

- 只关注主 agent：`agent.session.header.origin !== 'subagent'`。
- 单 agent 的 `agent/status` 严格交替；保留 `if (status === last) return` 兜底。
- `agent/created` 重新钉主 agent 实例；插件晚加载时用 `agent.status` seed 当前状态。
- 不再发送 `[状态变更] running` 气泡。
- 每个 run 恰好一个 idle 提示：**聚合 footer = idle** 或 **D**，二选一。
- `running → idle` 到达时先关闭开放 A/B、再 flush FIFO；FIFO 为空才发 D。
- 正常情况下 idle 时不应存在未关闭的 B。若出现：
  - 先关闭 B 的 timer，以 `running` footer 刷出；
  - 再发 D；
  - 记录 warning。
  - B 不会拿到 idle footer。
- 如果 A 和 B/C 同时开放（异常），不折 A；全部以 running 关闭，再发 D。
- D 只保证是本轮 turn 输出的最后一条；异步 N 可以出现在 D 之后。

## 3. footer 状态

### 3.1 `outputIntervalSec = 0`

| 块 | 关闭/发送时机 | footer status |
|---|---|---|
| A | idle | `idle` |
| A | 下一个 `step/start` / `turn/start` / 0.5s 超时 | `running` |
| B | 结果返回 / 0.5s 超时 | `running` |
| C | 立即发送 | `running` |
| E | 立即发送 | `running` |
| D | idle 且 FIFO 为空 | 无 footer |
| N | 异步到达 | 无 footer |

- 0 模式下每个块立即 flush，所以 B/C/E 不会在 idle 时留在 FIFO 里；正常不会拿到 idle footer。
- 如果 idle 时 B 还开放，按异常路径：A/B 都以 running 刷出，再发 D；A 也不折 idle。

### 3.2 `outputIntervalSec > 0`

| flush 场景 | footer status |
|---|---|
| 普通 interval flush | `running`（agent 正在运行） |
| 用户消息后 flush | 当前 status（通常 `running`） |
| 下一个 `turn/start` flush 上一 turn | `running` |
| 用户消息后的 one-shot `flushNext` | 当前 status（通常 `running`） |
| idle 且没有异常开放 B | `idle` |
| idle 且有异常开放 B | 先以 `running` flush，再发 D |
| 实时命令/审批/问卷/错误 | 自己的 footer，取当时状态 |
| D | 无 footer |
| N | 无 footer |

- 聚合 footer 是气泡级，不是块级；因此聚合里即使只有 B/C/E，idle 时也可以成为聚合 footer。
- 但如果 **B 还没关闭**，它是异常，不属于正常聚合内容；必须 running flush + D。
- 0 模式的“只有 A 能折 idle”是块级规则；>0 的 idle 是聚合气泡级规则，两者不矛盾。

## 4. 事件顺序

正常 turn：

```text
assistant/message -> tool/call -> tool/result -> step/end -> turn/end -> agent/status idle
```

- `turn/end` 恒早于 `agent/status idle`；最终正文 flush 时状态可能仍是 running。
- 如果 `turn/start` 在 idle 前出现，说明还有下一个 turn；先 flush 上一 turn，footer running。
- 如果 idle 随后出现，再 flush 当前 FIFO；footer idle。
- 因此可能出现：

```text
聚合 footer: running
D: [状态变更] idle
```

或：

```text
D 不存在
聚合 footer: idle
```

这是合法的。
- 异步 N 不在这条文法内；它可以在任意位置出现，D 之后也可以。

## 5. tps

```text
tps = Σ outputTokens / Σ(decodeMs / 1000)
decodeMs = assistant/message.event.time - firstTokenTime
```

- 只算 output；reasoning 已包含在 output；不算 input/cache。
- 不是滚动平均。
- 每个 step 可单独算；turn 结束累加。
- 只用 `assistant/message` + `data.stream` 时，结算后才能算最终值；没有流式实时 tps。
- `firstTokenTime`：`data.stream` 展开后首个 token 型 record 的时间。

## 6. ttft

dsh-tui 的 `/trace` 口径是 step 级：

```text
ttft = firstStreamRecordTime - step/start.time
```

- **dsh-imi 按 dsh-tui**：t1 取该 step 的首条 stream record，通常是 `block-start`，不是首个 token。
- DSH 官方 sessionStats 用首个非空 delta；dsh-imi 不采用这个口径。
- `step/start` 是 t0；失败 attempt 用 `assistant/attempt.stream`。
- 只在 step 结算后可精确计算。
- 重试的等待会算进 ttft：从 `step/start` 到最终成功 attempt 的首条 stream record。

## 7. ctx

```text
ctx = used / contextWindow
used = contextPressure.projectedTokens ?? contextPressure.pressureTokens
       ?? (usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens)
contextWindow = request/context.contextWindow
percent = min(999, used / window * 100)
```

- 优先 `sessionProjections` 的 `contextPressure`；压缩后能立刻下降。
- 回退到最近一次请求的 usage；压缩后会虚高到下一次请求。
- 格式：非 compact `13k/64k (19.5%)`，与 `ctx xxk/xxk(xx%)` 一致。
- 分母来自最新路由的 contextWindow，不是 output 上限。

## 8. 每个气泡的指标

- `outputIntervalSec = 0`：A 用该 step 的 ttft/tps；B/C/E 用当前/最近值。
- `outputIntervalSec > 0`：聚合气泡用聚合中最后一个块的指标 + 当前 ctx/status。
- D：无 footer。
- N：无 footer。
- 指标算不出来时显示 `--`，不伪造。

## 9. 数据来源

| 指标 | 来源 |
|---|---|
| tps | `assistant/message.data.usage.outputTokens` + stream 时间 |
| ttft | `step/start.event.time` + stream 首条 record 时间（通常 `block-start`） |
| ctx used | `sessionProjections.contextPressure` 或 usage |
| ctx window | `request/context.data.contextWindow` |
| status | `agent/status` + 主 agent 过滤 |

## 10. 限制

- 只用 assistant/message 时，拿不到流式过程中的实时 tps/ttft；只在结算后计算。
- 失败/中止 attempt 需要 `assistant/attempt` 才能算 ttft/半截内容。
- 压缩后的真实占用依赖投影；只靠 usage 会虚高到下一次请求。
- 重试的等待会算进 ttft（从 step/start 到最终成功 attempt 的首条 stream record）。
- 异步 N 不参与指标；它没有 footer。
- 异步 N 可能让 D 不再是全局最后一条；D 只保证本轮 turn 输出最后。

研究细节见 [research/metrics](../research/dsh-metrics-status.md)、[research/evidence](../research/evidence-index.md)、[事件序列](../research/dsh-agent-event-sequence.md) 和 [异步消息](../research/dsh-async-events.md)。
