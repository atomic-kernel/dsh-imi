# 需求文档

> 只写用户能看到什么、什么时候看到、失败看到什么。
> 不写事件名、timer、call registry、数据结构或算法；实现方式由实现者自由决定。
> 例外：[完整块与输出顺序](output-flow.md) 的临时零间隔/目标 A，以及 [状态显示与转变时序](status-flow.md) 的 running/idle 与 idle 标记时序，需要精确触发时机，允许写时序约束；具体数据结构、timer 和算法仍只在 design。
> 设计只保留 [原则/边界](../design/architecture.md)、[backend API](../design/backend-contract.md)、
> [FIFO/流控](../design/output-flow.md)；研究见 [research](../research/README.md)。

## 文档

- [窗口与会话](window-and-sessions.md)：启动、`/new`、`/resume`、`/sessions`、cwd、偏好。
- [输入、插话与 `/esc`](input-turn-control.md)：一气泡一输入、命令/插话/followup 分流、插话成功气泡、`/esc`。
- [审批与问卷](interactions.md)：模态、选项/自定义答案、多题、超时、`/esc`。
- [消息与输入](messages-and-output.md)：过滤、`@`、引用拼装、附件、回答引用。
- [完整块与输出顺序](output-flow.md)：正文/工具/尝试/异步通知/压缩开始与摘要块的生成、FIFO/flush、临时零间隔（含压缩）与目标 A、实时旁路。
- [状态显示与转变时序](status-flow.md)：最后状态气泡、idle 标记、running→idle / idle→running、用户消息/异步唤醒证据、D/N/顺序一致性。
- [状态与底栏](status-footer.md)：footer、tps/ttft/ctx、idle 提示、N 与压缩块指标。
- [工具与渲染](tools-and-rendering.md)：bash/read/write/edit/问卷/子 agent/通用 fallback。
- [命令与配置](commands-and-config.md)：命令表、running gate、参数、输出、profile/偏好。
- [需求定义记录](definitions.md)：本轮定义、明确不做、审核重点。

## 职责边界

- [完整块与输出顺序](output-flow.md)：块生成/flush/临时零间隔/实时旁路/错误去重；不写 footer 格式、渲染文本、命令语法、idle 标记/状态显示/顺序。
- [状态显示与转变时序](status-flow.md)：状态证据、idle 标记、running/idle 转变时序、D/N/用户消息顺序；依赖 output-flow，不重复定义块/FIFO/flush。
- [状态与底栏](status-footer.md)：footer 格式、状态显示、指标取值；发送时机关联 output-flow，idle 标记/状态证据关联 status-flow。
- [工具与渲染](tools-and-rendering.md)：渲染文本、截断、`/show-*` 的渲染效果；可见性/顺序/FIFO 关联 output-flow。
- [命令与配置](commands-and-config.md)：命令语法、默认值、回复、配置；输出行为关联 output-flow，渲染效果关联 tools-and-rendering。

## 总原则

- 一个 dsh 进程 = 一个 bot 账号 = 一个前台窗口 = 一个 backend 实例。
- dsh-imi 只做界面/窗口；agent、工具、会话、权限由 DSH 宿主提供。
- **一次用户气泡 = 一次 `imi_core_input()` = 一次 dsh-tui 输入框 Enter 提交。**
- **一次 `/esc` = 按一次 Esc 键**：交互面板 > 中断 turn > 取消 idle 手动压缩 > 无动作，分层处理。
- 用户可见行为默认照 dsh-tui；无法映射到 IM 的行为先记录到需求定义记录，不自行发明。
- 模型只看到纯文本；消息来源、聊天框、输出点由 backend 维护。
- 窗口设置和共享偏好分开：偏好只做下一次新会话的默认值。
- 输出行为（块/flush/临时零间隔）见 [完整块与输出顺序](output-flow.md)；状态显示/idle 顺序见 [状态显示与转变时序](status-flow.md)；footer/指标见 [状态与底栏](status-footer.md)；渲染见 [工具与渲染](tools-and-rendering.md)。
