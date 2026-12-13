# dsh-tui 思考显示与计时研究

> 研究记录，基于 DSH 0.2.2-rc.5 / dsh-tui 0.20.2。路径缩写见 [README](README.md)。
> **版本适用**：以下内容对 dsh-tui 0.21.2 也适用（2026-12-13 复核，行为结论全部成立）。
> 文中 TUI 路径是 0.20.2 的 `lib/types/*.js`；0.21.x 已打包为 `lib/bundle/chunks/*.js`，对应位置只列在文末「版本差异」。
> 本文只描述 DSH/dsh-tui 的行为，不是 dsh-imi 的设计；最终设计见 [design](../design/README.md)。

## 1. reasoning 来源

1. **live**：`agent/assistant-stream` 的 `reasoning-delta` → dsh-tui 自己的 `assistant.delta { kind: 'reasoning', text }` → 追加到 reasoning 行。
2. **结算/回放**：`assistant/message` 的 `message.content` 中 `type === 'reasoning'` 的 block；覆盖/重建思考行。
3. **旧日志兼容**：`assistant/chunk`（0.1.5 前的 durable 事件）；rc.5 不再实时发。

dsh-tui 的 translator 用 `deltaOf` 只保留 `kind/text`，丢掉 block index；所以同一 step 内多个 reasoning block 在 live 视图里会合并成一行。

## 2. 思考结束的判定

优先级：

1. **第一个非空 `text-delta`**：立刻 `settleLiveReasoning('first text token')`，这是主要 live 边界。
2. **tool call**：`applyToolCall` 里也会 `settleLiveReasoning('tool call')`；正常顺序下 `assistant/message` 已经先封口，所以通常是 no-op。
3. **`assistant/message` 结算**：backstop；如果没有 text/tool 触发，就在这里封口。
4. **`turn/end`**：`settleStreaming()` 折叠所有已封口但未折叠的 reasoning 行。
   **不是靠 `idle`**。

多个 thinking block：

- 同一 step：live 合并成一行；结算时 `reasoningText = blocks.filter(reasoning).join('')` 写回该行。
- 跨 step：每个 step 新开一行，`sealedReasoning` 保存本 turn 已封口的行。
- 同一 step 先 text 后又有 reasoning：会“复活”已封口的行，`reasoningStart = Date.now() - durationMs` 反向回填，时长继续累计，不会开第二行。

## 3. 思考时长

- 起点：`ensureReasoning()` 创建行时 `reasoningStart = Date.now()`；复活时用 `Date.now() - durationMs` 回填。
- 终点：`settleLiveReasoning()` / `applyAssistantMessage` backstop / `settleStreaming()` 里 `Date.now() - reasoningStart`，写入 `durationMs`。
- **不是事件时间戳**：dsh-tui 用本地 wall clock；事件时间只用于 TPS/首 token 统计。
- 显示：`durationMs >= 1000` 才显示 `思考 · 12s`；live 是 spinner + `思考…`；`/resume` 回放重建的行没有 `durationMs`，所以历史不显示思考时长。
- 折叠：`thinkingFold: preview | full`；full 会一直展开到 turn 结束。

多个 reasoning block 合并到一行时，时长规则：

- **连续的 reasoning block**：从第一个 reasoning delta 到第一个 text/tool delta，整段算作这一行；期间没有 text 间隔。
- **reasoning → text → reasoning**：第一次 settle 记 `d1`；复活同一行时 `reasoningStart = now - d1`；第二次 settle 得到 `d1 + 第二段 reasoning 时间`。**中间的 text 间隔不计入**。
- 因此一行的 `⚓ 思考 · xxmxxs` 确实可能包含多个 reasoning block / 段的时间；已经显示过时长的行被复活后，下一次结算的时长会变长，不会新开一行。
- 显示上 live 阶段通常回到 spinner + `思考…`，下一次 settle 才显示新的累计时长。

证据：`TUI/lib/types/channel/projection.js:26-31,235-263,403-410,503-545,598-611,962-972`、`TUI/lib/types/components/messages/AssistantThinkingMessage.js:30,49-56`。

---

## 版本差异（dsh-tui 0.21.2）

> 结论不变，不重写正文。`projection.js` 的实现在 `TUI/lib/bundle/chunks/chunk-BROQAF2F.js`，
> `AssistantThinkingMessage.js` 在 `chunks/chunk-6BW6ZVPB.js`，`settings/definitions.js` 在 `chunks/chunk-PQKH6H3W.js`。

| 原引用 | 0.21.2 | 行为 |
|---|---|---|
| `projection.js:26-31`（`reasoningStart`） | `chunk-BROQAF2F.js:5770` | 不变 |
| `projection.js:235-263`（`ensureReasoning`，复活回填） | `:5901-5914` | `reasoningStart = Date.now() - (reasoning.durationMs ?? 0)`（`:5910`）；新建行 `Date.now()`（`:5914`） |
| `projection.js:403-410`（`settleLiveReasoning` / `settleStreaming`） | `:5925-5928` / `:5936` | `durationMs = Math.max(0, Date.now() - reasoningStart)` |
| `projection.js:503-545`（live 边界：首个 text / tool call） | `:6027`（`"first text token"`）、`:6296`、`:6337`（`"tool call"`） | 不变 |
| `projection.js:598-611`（`assistant/message` backstop） | `:6167-6172` | 封口后 “expanded until turn/end” |
| `projection.js:962-972`（`turn/end` → `settleStreaming`） | `:6406` | 不变；**不是靠 `idle`** 仍成立 |
| `AssistantThinkingMessage.js:30,49-56`（`>= 1000ms` 才显示） | `chunk-6BW6ZVPB.js:1576` | `durationMs >= 1e3 ? \` · ${formatDuration(durationMs)}\` : ""` |
| `settings/definitions.js:505-518`（`thinkingFold`） | `chunk-PQKH6H3W.js:570,818` | `Schema.union(["preview", "full"]).default("preview")`；`:5930,6169` `thinkingOpen = thinkingFold === "full"` |

新增（不影响本文结论）：live `reasoning-delta` 旁多了 `reasoning-tokens` delta，写入 `row.reasoningTokens`（`:6062-6065`）。
