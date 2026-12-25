# dsh-tui 指标与状态研究

> 研究记录，按 DSH dsh-v0.4.0-alpha.1（`DSH` = /tmp/dsh-tag，git tag `dsh-v0.4.0-alpha.1` 的 checkout）与
> dsh-tui v0.21.3（`TUI` = /tmp/dsh-TUI，git tag `v0.21.3` 的 checkout）核验（2026-12-24）：turn 级 tps、
> per-step ttft、ctx 口径、status 顺序结论全部成立；`sessionProjections.snapshot()` 已 @deprecated
> （改用 `getProjections()`，见 §3 与文末版本沿革）。引用为 tag checkout 的 TS 源码位置，
> 行号在 checkout 内逐一验证。路径缩写见 [README](README.md)。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. tps

- dsh-tui 底栏的 tps 是 **turn 级**：`Σ outputTokens ÷ Σ(首 token → assistant/message 结算时间)`；只算 output，reasoning 已包含在 output 里，不算 input/cache。
- 每个 step 先算：`decodeMs = assistant/message.time - firstTokenTime`，`tps = usage.outputTokens / (decodeMs/1000)`；turn 结束时把所有 step 的 output/decode 累加。
- 流式中的 tps 用本地 token 估算；`elapsed > 500ms` 才更新；turn 无可靠样本时回滚上一 turn 的 tps。
- 不是滚动平均；`avg60/mean/p95` 只在 hover 明细里。
- dsh-tui 默认底栏**不显示 tps**（`tps: false`）。

证据：`TUI/src/channel/projection.ts:36,564-579`（流式估算，`MIN_TPS_DECODE_MS = 500`）、`:730-758`（结算 `decodeMs = event.time - firstTokenTime`、`tpsTurnDecodeMs += decodeMs`）、`:1088-1105`（turn 结束 `total / decodeMs`、无样本回滚 `tpsBeforeTurn`）、`TUI/src/tuiDisplayPrefs.ts:20-36`（默认底栏，`tps: false` 在 `:31`）、`TUI/src/screens/StatusMetrics.ts:662-680`（`avg60/mean/p95`）。

## 2. ttft

- 只在 `/trace` 显示，底栏没有；**按 step**，不是按 turn。
- `ttft = 该 step 首条 stream record 时间 − step/start 时间`。
- dsh-tui 用“首条 record”（通常是 `block-start`），比“首个非空 token”略早；DSH 官方 sessionStats 用首个非空 delta。
- `stream` 由 `assistant/message` / `assistant/attempt` 的 `data.stream` 展开（`expandAssistantStream`），`time0 + dt` 重建每条 record 的时间。
- 重试时 first-wins，ttft 包含重试/backoff 的等待。

证据：`TUI/src/dsh-adapter/trajectory/aggregate.ts:224-233`（`ttftMs += Math.max(0, slot.firstChunk - slot.startTime)`）、`TUI/src/dsh-adapter/trajectory/projection.ts:264-276`（durable `stream[0].time`，first-wins `slot.firstChunk ??=`）、`:434`（live 帧的 `firstChunk`）、`TUI/src/dsh-adapter/trajectory/guards.ts:188-205`（`readAssistantStream` → `expandAssistantStream`）。

## 3. ctx

- 底栏的 ctx 是 `used / contextWindow`，不是 input/output。
- `used` 优先取 `contextPressure` 投影的 `projectedTokens ?? pressureTokens`；投影缺席时回退到最近一次请求的 `input + cacheRead + cacheWrite`。
- `pressureTokens` 是最近一次请求的 prompt 大小（不含 output）；`projectedTokens` 是压缩后的启发式重估。
- `contextWindow` 来自最新路由的 `request/context.contextWindow`。
- 读取入口分两层：
  - `ctx.tokenMeter.contextPressure(session)` 只返回 `pressureTokens`/`contextWindow`（`DSH/packages/llm/token-meter/src/index.ts:121-127`），**拿不到 `projectedTokens`**。
  - `projectedTokens` 只在 `contextPressure` 投影的 wire view 里（`DSH/packages/llm/token-meter/src/usage-projection.ts:67-75,208-214`，公式 `Math.max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens)` 在 `:213`）。消费端用 `ctx.sessionProjections.getProjections(session, ['contextPressure'])` 同步读取（`DSH/packages/session/session-projection/src/index.ts:540-558`）：返回 `{ asOfSeq, values, meta, error? }`（`ProjectionSnapshot` 类型见 `:199-213`），`values.contextPressure` 同时含 `pressureTokens`/`projectedTokens`/`contextWindow`；读取是同步的、按需折叠历史，unit 的 `apply` 抛错不让读取失败（值停在它接受的前缀，`error` 报出）。也可用 `onChanged`（`.../session-projection/src/index.ts:495-503`）缓存最新 wire view：每个 driven event 内、每个 raw view 变化的 client-visible unit 各调一次，`seq` 是 driven event 的 seq。不能只靠上面的便捷方法。
- `request/context` 只在路由元数据变化时 append：`previousContext = session.requestContext()`，provider/model/contextWindow/systemPromptUpdate 全相同就不发（`DSH/packages/core/agent-loop/src/agent.ts:715-726`）；`Session.requestContext()` 折叠会话历史后返回最新值（`DSH/packages/core/session-store/src/index.ts:544-550`）。因此 attach/resume 到同一路由的既有会话后，不能等待新的 `request/context` 来补 `contextWindow`；`used`/`window` 应从 `contextPressure` 投影的 wire view 取（`window` 同样在 wire view 里）。
- 百分比 = `min(999, used/window*100)`；<10 保留 1 位小数，否则取整。
- 非 compact 格式是 `13k/64k (19.5%)`，compact 是 `19.5% (13k/64k)`。
- 压缩后：走投影会立刻下降；只靠 usage 的旧值会虚高，直到下一次请求。

证据（TUI 侧）：`TUI/src/dsh-adapter/context-occupancy.ts:171-173`（`projectedTokens ?? pressureTokens`）、`:233-253`（投影缺席回退 `input + cacheRead + cacheWrite`、window 回退 `request/context`）、`TUI/src/tuiDisplayPrefs.ts:280-292`（`min(999, …)`、小数位、compact/非 compact 格式）；DSH 文档 `DSH/docs/subsystems/token-meter.zh.md:58,77-90`。

## 4. status 与事件顺序

- 核心事件顺序、`turn/end` 与 `agent/status idle` 的先后，以 [事件序列](dsh-agent-event-sequence.md) 为准；本文不重复展开。
- 对底栏相关的结论：看到最终 `assistant/message` 时 status 仍是 `running`；`turn/end` 早于 `agent/status idle`。
- dsh-tui 的 footer 是全局 StatusLine，不是消息的一部分；transcript 最后一行是 `turn/end` 追加的 `turn-summary`（用 outcome，不用 running/idle，`TUI/src/channel/projection.ts:1157`），所以它不存在“最后 footer 卡 running”。

## 版本沿革

- `sessionProjections.snapshot()` 自 dsh-v0.3.0-alpha.1 起 @deprecated，改用 `getProjections()`（`:540-558`）：
  返回多出 `meta`（每个已注册 unit 的位置/状态，`index.ts:178-191`）和可选 `error`（unit 的 `apply` 抛错时不再让
  读取失败，值停在它接受的前缀）；`values.contextPressure` 的字段不变。`onChanged` 语义不变（每个 driven event
  一帧、每个 client-visible unit 的 raw view 变化时各调一次）；另有事件级 `onEventChanged()`（`:516-524`）。
