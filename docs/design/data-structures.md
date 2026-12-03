# 数据结构

> 只列运行时对象和字段；不记录持久化历史。

## 窗口状态

```text
WindowState = {
  provider, model, reasoningEffort, permissionPreset,
  cwd,
  active: SessionHandle | null,
  pendingNew: boolean,
  agentStatus: 'idle' | 'running',
  mainAgent: Agent | null,
  outputIntervalSec,        // 0 = immediate
  toolSettleDelayMs,        // default 500
  toolArgMaxChars,          // default 100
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

## 工具调用与结果

```text
ToolCall = {
  callId, name,
  argsRaw, argsParsed,
  callTime,
  target,                  // 当前输出点，仅 backend 使用
  status: 'pending' | 'ok' | 'error',
  resultText, resultTime, error, meta,
}

ToolSettleBatch = {
  messageId/step,
  calls: ToolCall[],
  fastResults: Map<callId, Result>,
  deadline: timestamp,
  timer,
}
```

- `callId` 是工具调用和结果之间的唯一关联。
- `tool/result` 不带工具名；必须用 `callId` 回查。
- 一个 `assistant/message` 的多个 tool-call 共享一个 `ToolSettleBatch`。
- 结果超过窗口时，调用块先发；结果单独成一个结果块。

## 渲染块与 FIFO

```text
RenderedBlock = string   // 最终正文；不含 footer
FIFO = RenderedBlock[]
```

- FIFO 元素是已经渲染好的纯文本，不是结构化 block。
- 半截思考/文本留在生产者 buffer，完整后才 push。
- footer 不在 FIFO 里；发送时读取状态/指标后追加。
- 合并 FIFO 时按顺序拼接；一次 `imi_backend_send()`。

## 输出流水线

```text
OutputPipeline = {
  fifo: string[],
  intervalTimer,
  flushNext: boolean,        // 用户消息后的 one-shot 立即 flush
  sendChain: Promise,         // 单一串行发送链
  status: StatusSnapshot,
  metrics: MetricsSnapshot,
}
```

- `flushNext` 用于“用户消息后下一个完整块立即发”，不能只靠临时把 interval 设为 0。
- 所有正文、状态变更、实时命令都走同一个 `sendChain`；状态变更不进 output-interval FIFO，但不能绕过串行链。
- footer 在 `sendChain` 内、实际发送前构建。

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
  firstTokenTime, lastTokenTime, settlementTime,
}
```

- 状态只跟主 agent：`agent.session.header.origin !== 'subagent'`。
- 单 agent 的 `agent/status` 严格交替；保留 `if (status === last) return` 兜底。
- footer 使用发送时的状态和指标，不缓存到 FIFO 元素里。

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
| 0.5s tool settle | 等待工具结果合并到调用块 | 每个 assistant/message 批次一个 |
| output-interval | 定时合并 FIFO | 0 不启动；unref |
| interaction timeout | 审批/问卷超时 | 审批 cancelled，问卷空答案 |

## 不变量

1. 一个进程一个窗口、一个活动会话、一个 backend 实例。
2. FIFO 只含完整块；不会出现半截 token。
3. footer 的状态必须来自发送时的 `StatusSnapshot`。
4. 状态变更消息与正文发送串行化，不允许 stale footer 出现在状态变更之后。
5. 偏好只影响新会话/`/new`；`/resume` 会话优先且不回写偏好。
