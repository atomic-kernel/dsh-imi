# 需求文档

> 面向用户和维护者的最终行为说明。只描述当前设计，不记录废弃方案。
> 内部实现见 [design](../design/README.md)，研究记录见 [research](../research/README.md)。

- [窗口与会话](window-and-sessions.md)
- [消息与输入](messages-and-output.md)
- [完整块与输出顺序](output-flow.md)
- [状态与底栏](status-footer.md)
- [工具与渲染](tools-and-rendering.md)
- [命令与配置](commands-and-config.md)

## 总原则

- 一个 dsh 进程 = 一个 bot 账号 = 一个窗口 = 一个 backend 实例。
- dsh-imi 只做界面/窗口；agent、工具、会话、权限由 DSH 宿主提供。
- 模型只看到纯文本；消息来源、聊天框、输出点由 backend 维护。
- 窗口设置和共享偏好分开：偏好只做下一次新会话的默认值。
- 输出支持 `outputIntervalSec = 0`（立即）和 `> 0`（聚合）；异步通知走旁路，不带 footer。
