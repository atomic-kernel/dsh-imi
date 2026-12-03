# 设计文档

> 这些是实现和维护用的设计说明，不是用户需求。
> 对外行为见 [requirements](../requirements/README.md)；DSH/dsh-tui 研究见 [research](../research/README.md)。

## 文档

- [架构](architecture.md)：进程边界、core/backend 分离、两个接口、生命周期。
- [backend 合同](backend-contract.md)：backend 实现导出的函数、过滤、引用、输出点、发送语义。
- [核心设计](core.md)：窗口、会话、命令、偏好、审批/问答。
- [数据结构](data-structures.md)：窗口状态、偏好、工具调用、FIFO、状态快照。
- [消息流水线](message-pipeline.md)：assistant/message → 完整块 → 0.5s 工具窗口 → output-interval FIFO → 发送。
- [工具渲染](tool-rendering.md)：bash/read/write/edit/问卷/子 agent 与通用 fallback。
- [指标与状态](metrics-status.md)：tps、ttft、ctx、footer、状态串行化。
- [未决问题](open-questions.md)：实现前需要统一确认的边界。

## 铁律

- 一个进程只加载一个 backend 实现、只创建一个实例。
- backend 生命周期与插件/窗口一致：启动一次 `start`，退出一次 `stop`；运行时只重复调用 `send` / `imi_core_input`。
- 只有文本过界：核心不知道 message id、sender、群/私聊、输出点；backend 不知道 DSH 会话/命令。
- 输出使用 `assistant/message`（非流式）；接受一个 step 的延迟，不引入 live stream 作为主输出。
- FIFO 里只放已经渲染好的完整文本；半截块留在生产者缓冲区。
- footer 在发送时读取当前状态和指标；状态变更和正文发送走同一个串行队列。
