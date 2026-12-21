# dsh-imi 文档

> 文档只描述当前设计和最终行为，不记录废弃方案。
> 协作与编码原则见仓库根 [AGENTS.md](../AGENTS.md)。

## 怎么读

1. 先看 [需求](requirements/README.md)：用户能看到的行为、命令、输出、失败提示；各专用工具的渲染规则在 [requirements/tools/](requirements/tools/) 下一工具一文件。
2. 再看 [设计](design/README.md)：只保留设计原则/边界、core↔backend API、事件队列与处理循环、媒体（图片 / 文件）。
3. 需要理解 DSH/dsh-tui 为什么这么设计，再看 [研究](research/README.md)。
4. fake-tui 的本地服务见 [backends/fake-tui/README.md](../backends/fake-tui/README.md)。
5. 全部 backend 的公共约定（目录布局、构建与测试、`/set-window-here` 的规则）见 [backends/README.md](../backends/README.md)。
6. 真实 IM backend 见 [QQ](../backends/qq/README.md) / [WeChat](../backends/wechat/README.md) /
   [Telegram](../backends/telegram/README.md) / [Feishu](../backends/feishu/README.md) /
   [企业微信](../backends/wecom/README.md) / [钉钉](../backends/dingtalk/README.md) /
   [Discord](../backends/discord/README.md) / [Slack](../backends/slack/README.md) /
   [WhatsApp](../backends/whatsapp/README.md)；
   登录步骤与凭据检查脚本的用法写在各自的 README 里，平台调研与设计在各自的 `docs/research/`、`docs/design/`。

## 目录

```text
docs/
├─ README.md                 本索引
├─ requirements/             用户可见的最终行为
│  ├─ window-and-sessions.md
│  ├─ input-turn-control.md
│  ├─ interactions.md
│  ├─ messages-and-output.md
│  ├─ media.md
│  ├─ output-flow.md
│  ├─ status-flow.md
│  ├─ status-footer.md
│  ├─ tools-and-rendering.md
│  ├─ tools/                 按工具一文件：各专用工具的渲染规则
│  ├─ commands-and-config.md
│  ├─ agent-presets.md
│  └─ definitions.md
├─ design/                   设计基线四块
│  ├─ architecture.md        设计原则/边界
│  ├─ backend-contract.md    core↔backend API
│  ├─ output-flow.md         事件队列与处理循环/send actor/交互事件化
│  └─ media.md               图片 / 文件：数据流、接口、暂存文件、抽图、决策记录
└─ research/                 DSH/dsh-tui 行为研究
   ├─ dsh-agent-event-sequence.md
   ├─ dsh-attachments.md
   ├─ dsh-async-events.md
   ├─ dsh-compaction-events.md
   ├─ dsh-tui-input-sessions.md
   ├─ dsh-tui-window-prefs.md
   ├─ dsh-output-channels.md
   ├─ dsh-tui-thinking.md
   ├─ dsh-tui-tools.md
   ├─ dsh-metrics-status.md
   ├─ dsh-tui-presets.md
   ├─ dsh-tui-tree-fork-rewind.md
   └─ evidence-index.md
```

## 分类原则

| 类型 | 放什么 | 不放什么 |
|---|---|---|
| requirements | 用户能看到什么、何时看到、失败看到什么；命令、配置、交互、输出格式；output-flow 的临时零间隔/目标 A、status-flow 的 running/idle 与 idle 标记时序约束 | 事件名、timer、call registry、数据结构、算法；例外：output-flow/status-flow 可引用 DSH 事件名、生效 interval 与时序约束，具体数据结构/timer/算法仍只在 design |
| design | 设计原则/进程边界、core↔backend API、事件队列/处理循环、媒体（图片 / 文件）；备选方案单独标注 | 用户可见格式、迁移进度、历史方案 |
| research | DSH/dsh-tui 的实测行为、代码证据 | dsh-imi 的最终取舍 |
| AGENTS.md | 协作与编码原则 | 长期设计说明 |

## 核心约束

- 一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个前台窗口 = 最多一个会话（切换时旧会话 dispose，不并存）。
- 窗口固定在聊天上：启动后首条有效输入固定，之后仅 `/set-window-here`（唯一 backend 命令）可切换；其它聊天的输入静默忽略（见 [requirements/messages-and-output](requirements/messages-and-output.md)）。
- 一次用户气泡 = 一次 input 回调 = 一次 dsh-tui 输入框 Enter 提交 = 一次 dsh-web 对话框发送（含图片 / 文件时也一样）。
- 一次 `/esc` = 按一次 Esc 键：审批/问卷 > 中断 turn > 取消 idle 手动压缩 > 无动作，分层处理。
- 用户可见行为默认照 dsh-tui；无法映射到 IM 的行为先记录到需求定义记录，不自行发明。
- 完整块进入 FIFO 不带指标 footer；B 进入 FIFO 后到随后的 flush 前（或所属 step/turn 终结，先到者）仍可并入对应 tool/result，A 已有工具段的 result 同样回填，新 tool/call 只在 A 处于工具窗口时并入（A 进入 FIFO 即截止，输出块顺序与事件到达顺序一致），块的渲染文本在 flush 时定稿生成——生效 interval == 0 时入 FIFO 立即 flush，对外行为不变；footer 只在 flush 时生成一次；异步 N 与回合结束提示是普通 FIFO 完整块；压缩块 K 与非预期工具事件提示走实时旁路（无 footer）；压缩零间隔从 `compaction/start` 到 `compaction/summary` 或 `compaction/end` 先到者。
- 状态判定以未结算计数为准（单个 agent、无切换场景；`/resume` 等切换后不保证，以 `/status` 或新 run 输出为准）：每条普通用户消息、每个自动唤醒标记各开一个待结算项；idle 标记或消息首个终态（成功/未送入/`[INFO] 消息已丢弃。`）结算；每条 `[INFO]` 关闭它对应那条消息的格；`[WARNING] 消息可能未送达。` 不扣，出现后计数不保证；还有待结算项 ⇒ running。running→idle 用 idle 标记；用户唤醒不发起始气泡，非用户唤醒发即时 `[状态变更] 模型自动唤醒`。N 白名单只是内容策略，不是唤醒来源的完整清单。

## 输出文档

- 对外行为：[完整块与输出顺序](requirements/output-flow.md)、[状态显示与转变时序](requirements/status-flow.md)、[状态与底栏](requirements/status-footer.md)。
- 内部实现：[事件队列与处理循环](design/output-flow.md)。
- 事件依据：[DSH 单 Agent 事件序列](research/dsh-agent-event-sequence.md)、[DSH 异步消息](research/dsh-async-events.md)、[DSH 压缩、inbox 与错误事件](research/dsh-compaction-events.md)、[dsh-tui 输入/会话](research/dsh-tui-input-sessions.md)。
