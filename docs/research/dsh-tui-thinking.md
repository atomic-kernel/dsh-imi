# dsh-tui 思考显示与计时研究

> 研究记录，按 dsh-tui v0.21.3（TUI = /tmp/dsh-TUI）与 DSH dsh-v0.4.0-alpha.1（DSH = /tmp/dsh-tag）核验（2026-12-24）；
> 行号对应各自 tag checkout。路径缩写见 [README](README.md)。
> 结论概述：reasoning 来源、思考结束判定、时长规则、显示阈值全部成立。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. reasoning 来源

1. **live**：`agent/assistant-stream` 的 `reasoning-delta`（`DSH/packages/llm/llm/src/types.ts:505`
   `StreamChunk`）→ dsh-tui 的 translator `deltaOf` 只保留 `kind/text`、丢掉 block index
   （`TUI/src/dsh-adapter/backend/translate.ts:218-231`）→ `assistant.delta { kind: 'reasoning', text }` →
   追加到 reasoning 行。所以同一 step 内多个 reasoning block 在 live 视图里会合并成一行。
2. **结算/回放**：`assistant/message` 的 `message.content` 中 `type === 'reasoning'` 的 block
   （`DSH/packages/llm/llm/src/types.ts:78,148`）；覆盖/重建思考行
   （`TUI/src/channel/projection.ts:641-659`）。
3. **旧日志兼容**：`assistant/chunk`（旧版遗留的 durable 逐 token 事件；现版 live 走瞬态帧，
   durable 记录压缩为整条消息）。`TUI/src/dsh-adapter/backend/translate.ts:552-568`

live 旁还有 `reasoning-tokens` delta（后端只报思考 token 估计数、无文本时）：
`TUI/src/agent/events.ts:272`（`{ kind: 'reasoning-tokens', estimated }`）、
`TUI/src/channel/projection.ts:554-561`（写入 `row.reasoningTokens`，后续到达的文本仍优先）。

## 2. 思考结束的判定

优先级：

1. **第一个非空 `text-delta`**：立刻 `settleLiveReasoning('first text token')`，这是主要 live 边界。
   `TUI/src/channel/projection.ts:513-515`
2. **tool call**：`applyToolCall` 里也会 `settleLiveReasoning('tool call')`；正常顺序下
   `assistant/message` 已经先封口，所以通常是 no-op。`:911,940`（另 `:988`）
3. **`assistant/message` 结算**：backstop；如果没有 text/tool 触发，就在这里封口（注释
   “Backstop fold … `full` mode keeps the block expanded until turn settle”）。
   `:714-724`
4. **`turn/end`**：`settleStreaming()` 折叠所有已封口但未折叠的 reasoning 行（`:1085`，
   在 `applyTurnEnd` `:1077` 内）。**不是靠 `idle`**。

多个 thinking block：

- 同一 step：live 合并成一行；结算时 `reasoningText = blocks.filter(reasoning).join('')`
  写回该行（`:641-644`）。
- 跨 step：每个 step 新开一行，`sealedReasoning` 保存本 turn 已封口的行（`:111`）。
- 同一 step 先 text 后又有 reasoning：会“复活”已封口的行（`ensureReasoning` 的 same-step
  revive 分支 `:346-361`），`reasoningStart = Date.now() - durationMs` 反向回填（`:359`），
  时长继续累计，不会开第二行。

## 3. 思考时长

- 起点：`ensureReasoning()` 创建行时 `reasoningStart = Date.now()`（`:363`）；复活时用
  `Date.now() - durationMs` 回填（`:359`）。
- 终点：`settleLiveReasoning()`（`:386-387`）/ `assistant/message` backstop（`:719`）/
  `settleStreaming()`（`:406`）里 `Date.now() - reasoningStart`，写入 `durationMs`。
- **不是事件时间戳**：dsh-tui 用本地 wall clock（`:112` 注释 "Wall-clock start"）；事件时间只用于
  TPS/首 token 统计。
- 显示：`durationMs >= 1000` 才显示 `思考 · 12s`；live 是 spinner + `思考…`；`/resume` 回放重建的行
  没有 `durationMs`，所以历史不显示思考时长。`TUI/src/components/messages/AssistantThinkingMessage.tsx:107-108`
- 折叠：`thinkingFold: preview | full`；full 会一直展开到 turn 结束。
  `TUI/src/settings/definitions.ts:542-553`；`thinkingOpen = thinkingFold === 'full'`
  （`projection.ts:389,405,721`）。

多个 reasoning block 合并到一行时，时长规则：

- **连续的 reasoning block**：从第一个 reasoning delta 到第一个 text/tool delta，整段算作这一行；期间没有 text 间隔。
- **reasoning → text → reasoning**：第一次 settle 记 `d1`；复活同一行时 `reasoningStart = now - d1`；第二次 settle 得到 `d1 + 第二段 reasoning 时间`。**中间的 text 间隔不计入**。
- 因此一行的 `⚓ 思考 · xxmxxs` 确实可能包含多个 reasoning block / 段的时间；已经显示过时长的行被复活后，下一次结算的时长会变长，不会新开一行。
- 显示上 live 阶段通常回到 spinner + `思考…`，下一次 settle 才显示新的累计时长。

证据：`TUI/src/channel/projection.ts:111-113,343-410,513-515,641-659,714-724,911-940,1077-1085`、
`TUI/src/components/messages/AssistantThinkingMessage.tsx:107-108`。
