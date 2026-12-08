# 研究文档

> 这些是 DSH / dsh-tui 的行为研究，不是 dsh-imi 的需求或设计。
> 最终需求见 [requirements](../requirements/README.md)，最终设计见 [design](../design/README.md)。

版本：DSH 0.2.2-rc.5；dsh-tui 0.20.2。

`dsh-agent-event-sequence.md` 是核心主线：turn/step/tool 的文法、配对和顺序。其他文件是专题补充；与主线冲突时以主线为准。

路径缩写：

- `DSH` = `/usr/local/lib/node_modules/@deepseek-ai/dsh`
- `TUI` = `~/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui`

## 研究文件

- [事件序列](dsh-agent-event-sequence.md)（核心）：单 Agent 的核心事件文法、tool/step/turn 配对、`agent/status` 顺序、稳定打印与源码证明。
- [异步消息](dsh-async-events.md)：`job/settled` 与 `tool-jobs` 通知、subagent/inbox splice、异步事件的顺序边界。
- [压缩、inbox 通知与错误事件](dsh-compaction-events.md)：`compaction/*` 顺序与 payload、idle 手动压缩、`agent/inbox/claimed/discarded`、`agent/error`。
- [窗口与偏好](dsh-tui-window-prefs.md)：进程/偏好/会话三层、启动与 resume、空会话、默认 cwd、多窗口。
- [输入、插话、Esc 与会话切换](dsh-tui-input-sessions.md)：Enter/steer/followup、插话确认点、Esc 分层、`/new`/`/resume`、运行中命令 gate。
- [assistant 输出通道](dsh-output-channels.md)：durable `assistant/message` / `assistant/attempt`、live `agent/assistant-stream`、信息差、per-step 语义。
- [思考显示与计时](dsh-tui-thinking.md)：思考边界、多 reasoning block 合并、复活计时、回放。
- [工具显示](dsh-tui-tools.md)：presenter/card、bash/read/write/edit、通用 fallback、工具生命周期、并行。
- [指标与状态](dsh-metrics-status.md)：tps、ttft、ctx、status 事件顺序。
- [证据索引](evidence-index.md)：所有关键路径和行号。

## 外部 IM 协议调研

真实 backend 的第三方协议调研放在各 backend 目录，不混入 DSH/dsh-tui 研究：

- [QQ Bot 协议](../../backends/qq/docs/protocol.md)
- [微信 iLink 协议](../../backends/wechat/docs/protocol.md)
- [Telegram Bot API 协议](../../backends/telegram/docs/protocol.md)
- [飞书企业自建应用协议](../../backends/feishu/docs/protocol.md)

## 使用原则

- 研究文档可以包含“dsh-tui 有但 dsh-imi 不用”的行为；不要把它当需求。
- 具体到 dsh-imi 的取舍写在 `docs/design`。
- 引用代码时保留路径和行号；路径以本机安装版本为准。
