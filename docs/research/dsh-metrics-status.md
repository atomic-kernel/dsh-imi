# dsh-tui 指标与状态研究

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. tps

- dsh-tui 底栏的 tps 是 **turn 级**：`Σ outputTokens ÷ Σ(首 token → assistant/message 结算时间)`；只算 output，reasoning 已包含在 output 里，不算 input/cache。
- 每个 step 先算：`decodeMs = assistant/message.time - firstTokenTime`，`tps = usage.outputTokens / (decodeMs/1000)`；turn 结束时把所有 step 的 output/decode 累加。
- 流式中的 tps 用本地 token 估算；`elapsed > 500ms` 才更新；turn 无可靠样本时回滚上一 turn 的 tps。
- 不是滚动平均；`avg60/mean/p95` 只在 hover 明细里。
- dsh-tui 默认底栏**不显示 tps**（`tps: false`）。

## 2. ttft

- 只在 `/trace` 显示，底栏没有；**按 step**，不是按 turn。
- `ttft = 该 step 首条 stream record 时间 − step/start 时间`。
- dsh-tui 用“首条 record”（通常是 `block-start`），比“首个非空 token”略早；DSH 官方 sessionStats 用首个非空 delta。
- `stream` 由 `assistant/message` / `assistant/attempt` 的 `data.stream` 展开，`time0 + dt` 重建每条 record 的时间。
- 重试时 first-wins，ttft 包含重试/backoff 的等待。

## 3. ctx

- 底栏的 ctx 是 `used / contextWindow`，不是 input/output。
- `used` 优先取 `contextPressure` 投影的 `projectedTokens ?? pressureTokens`；投影缺席时回退到最近一次请求的 `input + cacheRead + cacheWrite`。
- `pressureTokens` 是最近一次请求的 prompt 大小（不含 output）；`projectedTokens` 是压缩后的启发式重估。
- `contextWindow` 来自最新路由的 `request/context.contextWindow`。
- 读取入口分两层：
  - `ctx.tokenMeter.contextPressure(session)` 只返回 `pressureTokens`/`contextWindow`（`DSH/node_modules/@deepseek-ai/dsh-token-meter/src/index.ts:122-131`），**拿不到 `projectedTokens`**。
  - `projectedTokens` 只在 `contextPressure` 投影的 wire view 里（`DSH/node_modules/@deepseek-ai/dsh-token-meter/src/usage-projection.ts:67-75,160-211`）。消费端用 `ctx.sessionProjections.snapshot(session, ['contextPressure'])` 同步读取（`DSH/node_modules/@deepseek-ai/dsh-session-projection/src/index.ts:514-525`）：返回 `{ asOfSeq, values }`（`.../dsh-session-projection/lib/types/index.d.ts:141-146`），`values.contextPressure` 同时含 `pressureTokens`/`projectedTokens`/`contextWindow`；`snapshot` 是同步的、按需折叠历史。也可用 `onChanged`（`.../dsh-session-projection/src/index.ts:473-481`）缓存最新 wire view。不能只靠上面的便捷方法。
- `request/context` 只在路由元数据变化时 append：`previousContext = session.requestContext()`，provider/model/contextWindow/systemPromptUpdate 全相同就不发（`DSH/node_modules/@deepseek-ai/dsh-agent-loop/src/agent.ts:723-728`，编译产物 `lib/index.js:1087-1088`）；`Session.requestContext()` 会折叠会话历史（`.../dsh-session/lib/index.js:1708-1714`）。因此 attach/resume 到同一路由的既有会话后，不能等待新的 `request/context` 来补 `contextWindow`；`used`/`window` 应从 `contextPressure` 投影的 wire view 取（`window` 同样在 wire view 里）。
- 百分比 = `min(999, used/window*100)`；<10 保留 1 位小数，否则取整。
- 非 compact 格式是 `13k/64k (19.5%)`，compact 是 `19.5% (13k/64k)`。
- 压缩后：走投影会立刻下降；只靠 usage 的旧值会虚高，直到下一次请求。

## 4. status 与事件顺序

- 核心事件顺序、`turn/end` 与 `agent/status idle` 的先后，以 [事件序列](dsh-agent-event-sequence.md) 为准；本文不重复展开。
- 对底栏相关的结论：看到最终 `assistant/message` 时 status 仍是 `running`；`turn/end` 早于 `agent/status idle`。
- dsh-tui 的 footer 是全局 StatusLine，不是消息的一部分；transcript 最后一行是 `turn/end` 追加的 `turn-summary`（用 outcome，不用 running/idle），所以它不存在“最后 footer 卡 running”。
