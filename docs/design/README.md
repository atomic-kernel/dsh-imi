# 设计文档

> 设计基线只保留四块：设计原则/边界、core↔backend API、事件队列与处理循环、媒体（图片 / 文件）。
> 模块级实现设计（数据结构、接口、算法）写入 `docs/impl/`，不进入设计基线；唯一例外是
> [媒体](media.md) §3.2 的核心内部接口——它们是 core↔DSH 附件服务的边界类型，与合同类型配套。
> 旧版《输出状态机、FIFO 与发送链》的语义核心（§5/§7/§8/§9/§10/§13/§14/§15/§18）
> 逐节承接在 [impl/output-semantics.md](../impl/output-semantics.md)。
> 最终行为在 [requirements](../requirements/README.md)，DSH/dsh-tui 事实在 [research](../research/README.md)。
>
> requirements 中出现的旧设计章节号（如「设计文档 §15/§16」「§5.5」）指向 git
> 历史 `e6838fe^` 的旧版《输出状态机、FIFO 与发送链》，requirements 冻结不改；
> 其中 ctx 指标的读取入口（sessionProjections → tokenMeter → 最近成功 usage 的
> 回退链）由 M3 的 `docs/impl/` 模块实现设计承接。

## 文档

- [架构与设计原则](architecture.md)：定位、原则、进程/窗口边界、职责、安全与限制。
- [backend 合同](backend-contract.md)：backend 导出的三个函数、注入的 input 回调、核心命令目录、过滤、引用、输出点、串行发送语义、窗口固定与 backend 自有命令（§15）。
- [事件队列与处理循环](output-flow.md)：单一事件队列、单串行处理循环、send actor、交互事件化、逐条丢失提示、唤醒归因、宿主行为假设；状态显示/idle 标记的需求见 [status-flow](../requirements/status-flow.md)。
- [媒体](media.md)：图片 / 文件的数据流、核心内部接口、暂存文件规则、正文抽图、失败语义、决策记录；合同条款在 backend-contract §16。

## 原则

- 一个进程只加载一个 backend 实现、只创建一个实例。
- 只有气泡过界（文字 / 图片 / 文件部件），依赖方向单向（core → backend，`input` / `stage` 注入）：核心不知道平台 message id、sender、群/私聊、输出点；只知道自己的 DSH `UserMessage` id（输出流控用）；backend 不知道 DSH 会话/命令语义、不直接读写文件系统，只可静态读取核心命令目录做输入补全（唯一例外：backend 自有命令 `/set-window-here`，见 backend-contract §15）。
- 用户可见行为默认照 dsh-tui；无法映射到 IM 的行为先确认，不自行发明。
- 需求只写最终用户可见行为，不写事件名、timer、数据结构或算法。
- 输出使用 `assistant/message`（非流式）；完整块进入 FIFO 时不带指标 footer，footer 在 flush 时生成一次、放在气泡末尾；异步 N 与压缩开始/摘要块都是普通完整块。一条逻辑消息只有一个 footer；backend 不感知 footer，它看到的只是 Bubble。
- 唤醒状态基线：用户唤醒不发用户起始气泡，非用户唤醒每个 run 发即时自动唤醒标记；用户侧用未结算消息计数判断 running/idle。
- core 是单一 FIFO 事件队列 + 单串行处理循环：所有刺激源只入队不改状态，loop 是唯一状态变更者；handler 只允许 await 进程内宿主调用，永不 await 平台发送。
- 所有输出走同一个 send actor；`send` 调用顺序 = 气泡顺序，物理顺序由 core 的串行调用合同保证。（唯一例外：backend 自发的 `/set-window-here` 固定回执，不经 send actor、不产生核心事件；它与 send 在 backend 内部串行点合流，见 backend-contract §15。）
- 模型侧工具/提示词由 DSH agent preset 提供；core 只负责选择/持久化 preset 和解析 preset-patch 行，不复制 preset 内容。
- 验证策略：行为验收可复现——L4 黑盒测试在进程内启动真实 DSH 与 dsh-imi 核心，`manual` backend 扮演 IM 侧、`ManualModelAdapter` 扮演模型侧（`tests/l4`），不依赖 IM 账号或模型服务。
- 异常从简：异常场景处理尽可能简单、设计简约，不影响正常场景；只要求用户知道有异常存在，不要求解释具体异常或提供复杂补救；requirements 明确规定的预期错误文案和交互 fail-closed 仍按需求执行。UB 按原因判定（发送通道失败、未捕获异常、不变量破坏），不是所有失败文案都进入 UB。
- 事件文法以 [DSH 单 Agent 事件序列](../research/dsh-agent-event-sequence.md) 为准。
