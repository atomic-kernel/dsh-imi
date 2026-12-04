# 未决问题

> 这些是实现前需要统一确认的设计边界，不阻塞文档结构；不要把它们当成已定行为。
> 当前进展/迁移 TODO 见仓库根 `AGENTS.md`。
> 已决的完整块、OutputFifo、0.5s、idle 折叠见 [output-flow](output-flow.md)。

1. **bash stdout/stderr 拆分策略**：已确认 durable `tool/result.meta` 只有 `cwd`，text 是 `stdout + [stderr] + exit markers` 的合并文本。需要定：保留合并文本，还是按 `\n[stderr]\n` marker 启发式拆分；按行数限制时两边如何分配。
2. **`/show-tools` / `/show-tools-result` 语义**：默认正则/行数；是否累积过滤；是否持久化；bash 结果行数一半 stdout、一半 stderr 时一边为空怎么分配。
3. **`/show-thinking`**：默认 on/off；行数默认；是截断前 N 行还是后 N 行；是否影响工具结果。
4. **文件工具格式**：read 是否保留 `N: text` 行号；write 显示写入内容还是结果摘要；edit 的 diff 格式/上下文行数。
5. **问卷/子 agent 格式**：问卷工具是否完全抑制普通 tool 卡；子 agent 的哪些工具名需要专卡，输出摘要怎么截断。
6. **聚合 footer 指标**：>0 聚合气泡使用最后一块的 step 指标 + 当前 ctx/status；是否需要 turn 级累计 tps，待确认。ttft 已定为 dsh-tui 口径：`step/start` 到首条 stream record（通常 `block-start`）。
7. **YAML 键名/默认值**：`toolSettleDelayMs`、`toolArgMaxChars`、`outputIntervalSec` 以及 show 配置的最终键名和默认值。
8. **`assistant/attempt` 的可见格式**：E 块是否加失败/中止标记、如何截断、是否合并同一 step 的多次 attempt。生命周期固定为独立即时块；>0 下作为普通完整块进 FIFO。
9. **异步通知的可见格式**：
   - `subagent-settled` / `agent-message` 的 closing message 截断到多少行/字符；
   - `tool-jobs` 与 `subagent-settled` 对同一个 subagent job 是否可能重复，如何按 `senderSessionId`/job id 去重；
   - 标签文案（`[job]` / `[子 agent]` / `[agent]` / `[team]` / `[webhook]` / `[schedule]`）；
   - 是否扩展 `goal` / `subagent-report` / `coordinator` 等 source。
