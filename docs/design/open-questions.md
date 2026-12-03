# 未决问题

> 这些是实现前需要统一确认的设计边界，不阻塞文档结构；不要把它们当成已定行为。
> 当前进展/迁移 TODO 见仓库根 `AGENTS.md`。

1. **bash stdout/stderr 分离**：DSH bash 的 `tool/result` 是否保留 stdout/stderr 分离字段？如果只有合并文本，`[stderr]` 段需要降级或从原始输出解析。
2. **0.5s 窗口粒度**：按每个 `assistant/message` 的工具批次共享，还是每个 tool-call 独立计时？thinking/text 是否跟工具一起等待？
3. **快慢结果排序**：多个 tool-call 中 A 慢、B 快时，气泡内是严格按 call 顺序（A 无结果、B 有结果），还是先排快结果？
4. **`/show-tools` / `/show-tools-result` 语义**：默认正则/行数；是否累积过滤；是否持久化；bash 结果行数一半 stdout、一半 stderr 时一边为空怎么分配。
5. **`/show-thinking`**：默认 on/off；行数默认；是截断前 N 行还是后 N 行；是否影响工具结果。
6. **文件工具格式**：read 是否保留 `N: text` 行号；write 显示写入内容还是结果摘要；edit 的 diff 格式/上下文行数。
7. **问卷/子 agent 格式**：问卷工具是否完全抑制普通 tool 卡；子 agent 的哪些工具名需要专卡，输出摘要怎么截断。
8. **tps/ttft 粒度**：footer 用 step 级还是 turn 级；ttft 用首条 record 还是首个 token；合并 FIFO 气泡用哪一块的指标。
9. **YAML 键名/默认值**：`toolSettleDelayMs`、`toolArgMaxChars`、`outputIntervalSec` 以及 show 配置的最终键名和默认值。
10. **`assistant/attempt`**：是否总是显示；没有 reasoning/text 时是否只发错误提示；是否参与 tps/ttft。
11. **工具结果晚到**：0.5s 窗口结束后结果块是否单独发；输出间隔 FIFO 是否允许把调用块和晚到结果再次合并。
