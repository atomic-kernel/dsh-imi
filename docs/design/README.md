# 设计文档

> 设计基线只保留三块：设计原则/边界、core↔backend API、FIFO/流控。
> 已评估备选写在 [输出流控](output-flow.md) 末尾，不进入实现基线；最终行为在 [requirements](../requirements/README.md)，DSH/dsh-tui 事实在 [research](../research/README.md)。

## 文档

- [架构与设计原则](architecture.md)：定位、原则、进程/窗口边界、职责、安全与限制。
- [backend 合同](backend-contract.md)：backend 导出的函数、核心命令目录、过滤、引用、输出点、发送语义。
- [输出流控](output-flow.md)：完整块、工具窗口（默认 500ms）、OutputFifo、临时零间隔/目标 A（含压缩）、idle 折叠、N 与压缩开始/摘要块、自动唤醒标记/唤醒锚点、单消费者发送链；状态显示/idle 标记的需求见 [status-flow](../requirements/status-flow.md)。

## 原则

- 一个进程只加载一个 backend 实现、只创建一个实例。
- 只有文本过界：核心不知道平台 message id、sender、群/私聊、输出点；只知道自己的 DSH `UserMessage` id（输出流控用）；backend 不知道 DSH 会话/命令语义，只可静态读取核心命令目录做输入补全。
- 用户可见行为默认照 dsh-tui；无法映射到 IM 的行为先确认，不自行发明。
- 需求只写最终用户可见行为，不写事件名、timer、数据结构或算法。
- 输出使用 `assistant/message`（非流式）；完整块进入 FIFO 时不带指标 footer，footer 在 flush 时生成一次；异步 N 与压缩开始/摘要块都是普通完整块。一条逻辑消息只有一个 footer，backend 分段不得拆开 footer，最后一条物理气泡承载 footer。
- 唤醒状态基线：用户唤醒不发用户起始气泡，非用户唤醒每个 run 发即时自动唤醒标记；用户侧用未结算消息计数判断 running/idle。
- 所有输出走同一个单消费者发送链；`send` 调用顺序 = 气泡顺序，物理顺序由 backend 队列保证。
- 模型侧工具/提示词由 DSH agent preset 提供；core 只负责选择/持久化 preset 和解析 preset-patch 行，不复制 preset 内容。
- 异常从简：异常场景处理尽可能简单、设计简约，不影响正常场景；只要求用户知道有异常存在，不要求解释具体异常或提供复杂补救；requirements 明确规定的预期错误文案和交互 fail-closed 仍按需求执行。UB 按原因判定（发送通道失败、未捕获异常、不变量破坏），不是所有失败文案都进入 UB。
- 事件文法以 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md) 为准。
