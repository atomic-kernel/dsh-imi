# 设计文档

> 这些是实现和维护用的设计说明，不是用户需求。
> 对外行为见 [requirements](../requirements/README.md)；DSH/dsh-tui 研究见 [research](../research/README.md)。

## 文档

- [架构](architecture.md)：进程边界、core/backend 分离、两个接口、生命周期。
- [backend 合同](backend-contract.md)：backend 实现导出的函数、过滤、引用、输出点、发送语义。
- [核心设计](core.md)：窗口、会话、命令、偏好、审批/问答。
- [数据结构](data-structures.md)：窗口状态、偏好、输出块、call registry、发送链、状态快照。
- [输出状态机、FIFO 与发送链](output-flow.md)：A/B/C/E/D、OutputFifo、异步 N、0.5s 窗口、单消费者发送链。
- [工具渲染](tool-rendering.md)：bash/read/write/edit/问卷/子 agent 与通用 fallback。
- [未决问题](open-questions.md)：实现前需要统一确认的边界。

## 铁律

- 一个进程只加载一个 backend 实现、只创建一个实例。
- backend 生命周期与插件/窗口一致：启动一次 `start`，退出一次 `stop`；运行时只重复调用 `send` / `imi_core_input`。
- 只有文本过界：核心不知道 message id、sender、群/私聊、输出点；backend 不知道 DSH 会话/命令。
- 输出使用 `assistant/message`（非流式）；接受一个 step 的延迟，不引入 live stream 作为主输出。
- 完整块进入 OutputFifo 时不带 footer；footer 只在 flush 时生成一次。
- 0 模式每块立即 flush；>0 模式合并 FIFO，一个聚合气泡一个 footer。
- A 是唯一可以吸收 idle 的块；>0 下 idle 折进聚合 footer；异常开放 B 必须 running 刷出后再发 D。
- D 只保证是本轮 turn 输出最后；异步 N 可以之后出现。
- 异步 N 不进 FIFO、不带 footer；事件事实见 [DSH 异步消息](../research/dsh-async-events.md)。
- 所有输出走同一个单消费者发送链；`send` 调用顺序 = 气泡顺序。
- 事件文法以 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md) 为准。
