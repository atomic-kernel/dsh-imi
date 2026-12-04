# 数据结构

> 只列运行时对象和字段；不记录持久化历史。
> 输出行为见 [output-flow](output-flow.md)，对外需求见 [requirements/output-flow](../requirements/output-flow.md)。

## 窗口状态

```text
WindowState = {
  provider, model, reasoningEffort, permissionPreset,
  cwd,
  active: SessionHandle | null,
  pendingNew: boolean,
  agentStatus: 'idle' | 'running',
  mainAgent: Agent | null,
  outputIntervalSec,        // 0 = 立即；>0 = 聚合间隔
  toolSettleDelayMs,        // A/B 吸收窗口，默认 500
  toolArgMaxChars,          // 默认 100
  showTools: ShowToolsConfig,
  showThinking: ShowThinkingConfig,
}
```

- 纯内存；进程退出即丢。
- 不持久化 sessionId、cwd、输出点。
- 窗口设置中的 model/effort/permission 由共享偏好 seed；`/new` 重新读取；`/resume` 会话覆盖。

## 共享偏好

```text
~/.dsh-imi/model.json        { provider, model }
~/.dsh-imi/effort.json       { reasoningEffort }
~/.dsh-imi/permission.json   { permissionPreset }
```

- 用户级共享，不按 bot 分 key。
- 原子写；读取失败/缺字段时回退 profile 配置，再回退 DSH 默认。
- 不写密码、sessionId、cwd。

## 输出块

```text
AssistantBlock A = {
  kind: 'assistant',
  turn, step,
  reasoningText, thinkingMs,
  text,
  toolSegments: ToolSegment[],
  deadline, timer, closed,
}

ToolBlock B = {
  kind: 'tool',
  callId, name, argsRaw, callTime,
  resultText, resultTime, isError, meta?,
  deadline, timer, closed,
}

ResultBlock C = {
  kind: 'result',
  callId, name?, argsRaw?,
  resultText, resultTime, isError, meta?,
  closed: false,
}

AttemptBlock E = {
  kind: 'attempt',
  turn, step,
  reasoningText, text,
  closed: false,            // 创建后立即 close，不进 openBlocks
}

AsyncNotice N = {
  kind: 'async',
  source,                   // tool-jobs | subagent-settled | agent-message | team-message | webhook | schedule
  text,
}

StatusBubble D = {
  kind: 'status',
  status: 'idle',
}

ToolSegment = {
  kind: 'call' | 'result',
  callId,
  name?, argsRaw?,
  resultText?, resultTime?, isError?, meta?,
}
```

- `openBlocks` 只包含 A/B，按创建顺序排列。
- C/E 创建后立即关闭；N/D 直接发送，不进入 `openBlocks`。
- A 是唯一可以吸收 idle 的**块**；在 >0 下 idle 也可以折进聚合 footer。
- A/B/C/E 进入 OutputFifo 时都不带 footer；N/D 不进入 FIFO。
- 一个 flush 气泡只有一个 footer；A 内 tool segment 不单独出 footer。

## callId 登记

```text
CallRecord = {
  callId, name, argsRaw, turn, step,
  owner: 'A' | 'B' | null,
}
```

- `assistant/message` 的 tool-call block 只用于预登记，不作为展示来源。
- `tool/call` 到达时绑定 owner；起 A/B 的定时器时同时记录 callId。
- `tool/result` 按 `data.message.source.callId ?? data.message.toolCallId` 回查。
- 记录保留到本轮结束，用于区分“可接收的结果”和“孤立 result”。
- 查不到记录或 result 没有 callId：只 `logger.warn`，不发气泡。

## OutputFifo 与 flush

```text
OutputFifo = {
  items: string[],           // 已渲染、无 footer
  flushTimer,                // interval > 0 的一次性定时器
  flushNext: boolean,        // 用户消息后的 one-shot
}

FlushState = {
  status: 'idle' | 'running',
  metrics: MetricsSnapshot,
}
```

- `items` 元素是完整块文本，不含 footer。
- interval 0：每个完整块关闭后立即 flush；没有 interval timer。
- interval >0：FIFO 第一次非空启动一次性定时器；flush 后如有新块再启动。
- `flushNext` 由用户非命令消息设置；下一个完整块立即 flush；在边界 drain 时如果命中了块，也要消费掉。
- `flush(status)` 取 `items.splice(0).join('\n\n')`，追加一个 footer 后入发送链。
- footer status 由 flush 参数决定；N/D 不调用 flush。
- `turn/start` flush 上一 turn；`step/start` 在 0 模式也 flush；idle 按规则 flush idle/running。

## 发送链

```text
SendChain = {
  queue: string[],
  pumping: boolean,
}
```

- 所有 A/B/C/E/D/N、命令回复、错误文本都进入同一个发送链。
- 元素是最终文本：A/B/C/E 带 flush footer；N/D 不带 footer；实时命令带自己的 footer。
- 单消费者：`pump` 一次只 `await` 一个 `imi_backend_send()`。
- 发送失败时记日志，并把失败气泡插到当前队首；不重放、不重试。

## 状态与指标

```text
StatusSnapshot = {
  status: 'idle' | 'running',
  mainAgent,
  lastStatus,
  lastTurnOutcome,
}

MetricsSnapshot = {
  ctxUsed, ctxWindow, ctxPercent,
  tps, ttft,
  lastStep, lastTurn,
  firstStreamRecordTime,   // ttft: 首条 record（通常 block-start）
  firstTokenTime, lastTokenTime, settlementTime,  // tps 用首 token
}
```

- 状态只跟主 agent：`agent.session.header.origin !== 'subagent'`。
- 单 agent 的 `agent/status` 严格交替；保留 `if (status === last) return` 兜底。
- footer 在 flush 时生成：0 模式是块级；>0 模式是聚合级。
- 0 模式下 A 由 idle 关闭时 footer idle；B/C/E 正常为 running。
- >0 模式下普通 flush 为 running，idle flush 为 idle；异常开放 B 以 running 刷出再发 D。
- N/D 无 footer。

## 会话归属

```text
sessionOwners: Map<sessionId, windowId>
```

- 进程内归属表 + `ctx.agents.get()` 防重复 resume。
- 跨进程由 DSH JSONL 写租约保护。
- 没有 WindowStore、没有 windows/<username>.json。

## 定时器

| 定时器 | 用途 | 注意 |
|---|---|---|
| A 0.5s settle | 吸收 assistant/message 窗口内的 tool/call/result | 每个 A 一个；idle/step/start/turn/start 取消 |
| B 0.5s settle | 等待独立 tool/call 的结果 | 每个 B 一个；result/timeout 关闭 |
| output-interval | 定时 flush FIFO | 每个空->非空窗口一个；one-shot |
| interaction timeout | 审批/问卷超时 | 审批 cancelled，问卷空答案 |

- `toolSettleDelayMs = 0`：A/B 不等待，创建时立即关闭。
- interval 0 不启动 output-interval 定时器；每个块立即 flush。
- 所有关闭都幂等；`closed` 标志防止 timer 和事件重复发送。

## 不变量

1. 一个进程一个窗口、一个活动会话、一个 backend 实例。
2. 完整块进 FIFO 不带 footer；footer 只在 flush 时生成一次。
3. interval 0 每块立即 flush；>0 每个定时窗口合并一次。
4. 每个 run 恰好一个 idle 提示：聚合 footer = idle 或 D，二选一。
5. 正常 idle 时没有开放 B；异常 B 以 running 刷出，再发 D。
6. D 是本轮 turn 输出最后；异步 N 可以之后出现。
7. N 不进 FIFO、不带 footer、不影响 `flushNext`/idle 折叠。
8. 所有发送串行；`send` 调用顺序 = 气泡顺序。
9. 查不到 callId 的 result 不产生气泡。
10. 偏好只影响新会话/`/new`；`/resume` 会话优先且不回写偏好。
