# 研究文档

> 这些是 DSH / dsh-tui 的行为研究，不是 dsh-imi 的需求或设计。
> 最终需求见 [requirements](../requirements/README.md)，最终设计见 [design](../design/README.md)。

**基线版本：DSH dsh-v0.4.0-alpha.1；dsh-tui v0.21.3**（2026-12-24 全量复核）。各文行号对应该基线。

- 复核方法：DSH 按 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 仓库 tag `dsh-v0.4.0-alpha.1`
  的源码 checkout 核验；dsh-tui 按 [dsh-TUI](https://github.com/ccch1mneyyy/dsh-TUI) 仓库 tag `v0.21.3` 核验。
- 结论不成立或接口有变动的，在各文末「版本沿革」记录：该接口自 vX 引入 / 自 vX 起为 Y；
  **低于 DSH dsh-v0.2.2-rc.5 / dsh-tui v0.20.2 的版本不写、不分析**（dsh-imi 也不支持更早版本）。
- 兼容性事实（自拼 seed 不可用、mode 删除等）的版本分界见
  [分叉接口与 inbox 领取](dsh-fork-api-and-inbox-claims.md) 版本沿革一节。

`dsh-agent-event-sequence.md` 是核心主线：turn/step/tool 的文法、配对和顺序。其他文件是专题补充；与主线冲突时以主线为准。

路径缩写：

- `DSH` = deepseek-harness 仓库 tag `dsh-v0.4.0-alpha.1` 的 checkout（核验时位于 `/tmp/deepseek-harness`，
  复现：`git clone git@github.com:deepseek-ai/deepseek-harness.git && git checkout dsh-v0.4.0-alpha.1`）。
  包布局 `packages/<组>/<包>`，包名与 npm 发布名一致（如 `packages/core/agent-loop` = `@deepseek-ai/dsh-agent-loop`）。
- `TUI` = dsh-TUI 仓库 tag `v0.21.3` 的 checkout（核验时位于 `/tmp/dsh-TUI`，
  复现：`git clone git@github.com:ccch1mneyyy/dsh-TUI.git && git checkout v0.21.3`）。源码在 `src/`。
- 引用一律写**仓库 TS 源码位置**（`DSH/packages/…/src/文件.ts:行`、`TUI/src/文件.ts:行`），不写编译产物
  （`lib/`、bundle chunk）。随仓库 vendor 的依赖（cordis、schemastery 等）按仓库路径引用
  （`DSH/vendor/cordis/src/events.ts:行`）。

## 研究文件

- [事件序列](dsh-agent-event-sequence.md)（核心）：单 Agent 的核心事件文法、tool/step/turn 配对、`agent/status` 顺序、稳定打印与源码证明。
- [异步消息](dsh-async-events.md)：`job/settled` 与 `tool-jobs` 通知、subagent/inbox splice、异步事件的顺序边界。
- [压缩、inbox 通知与错误事件](dsh-compaction-events.md)：`compaction/*` 顺序与 payload、idle 手动压缩、`agent/inbox/claimed/discarded`、`agent/error`。
- [窗口与偏好](dsh-tui-window-prefs.md)：进程/偏好/会话三层、启动与 resume、空会话、默认 cwd、多窗口。
- [profile 插件的模块解析与兼容门](dsh-profile-resolution.md)：宿主依赖闭包 + Node 解析器拦截、`peerDependencies` 只作兼容门、豁免文件。
- [输入、插话、Esc 与会话切换](dsh-tui-input-sessions.md)：Enter/steer/followup、插话确认点、Esc 分层、`/new`/`/resume`、运行中命令 gate。
- [assistant 输出通道](dsh-output-channels.md)：durable `assistant/message` / `assistant/attempt`、live `agent/assistant-stream`、信息差、per-step 语义。
- [思考显示与计时](dsh-tui-thinking.md)：思考边界、多 reasoning block 合并、复活计时、回放。
- [工具显示](dsh-tui-tools.md)：presenter/card、bash/read/write/edit、通用 fallback、工具生命周期、并行。
- [指标与状态](dsh-metrics-status.md)：tps、ttft、ctx、status 事件顺序。
- [Agent preset](dsh-tui-presets.md)：官方名册来源与注册、preset-patch 行、`/preset` 与 `switchPreset`、`agentPresets` 服务面。
- [会话树、分叉与时间回溯](dsh-tui-tree-fork-rewind.md)：`/tree` / `/fork` / `/rewind` 的行为与实现：统一 create-with-seed 机制、切口算法（turnBoundary / rewindTarget / forkTarget）、三动作等价性、seed 构造与合成闭合、会话家族事实。
- [图片 / 文件附件](dsh-attachments.md)：DSH `ctx.attachments` 子系统——输入图片 / 输入文件 / 输出图片三条链路、会话日志里的 block 形状、官方 `experimental/im` 的入站出站做法、暂存与落盘细节，以及 dsh-imi 实现前的现状。
- [Computer Use（cua）栈](dsh-cua.md)：`cua.patch.yml` 的 7 行、`ui-cua` 的 volatile 开关、`blockSystemInput` 的确切语义、走 User Questions 的审批与超时、不询问的两个办法、config editor 的运行时写入规则。
- [分叉接口与 inbox 领取](dsh-fork-api-and-inbox-claims.md)：宿主分叉的两层接口（`data.fork` + `agents.createFromData`）、各切点位置宿主自动补的闭合事件、inbox 领取事件的位置不变量、压缩事件相对领取的位置。
- [证据索引](evidence-index.md)：所有关键路径和行号。

## 外部 IM 协议调研

真实 backend 的第三方协议调研放在各 backend 目录，不混入 DSH/dsh-tui 研究：

- [QQ 开放平台机器人接入调研](../../backends/qq/docs/research/qq.md)
- [微信个人号机器人（iLink 接口）接入调研](../../backends/wechat/docs/research/wechat.md)
- [Telegram Bot 接入方式调研](../../backends/telegram/docs/research/telegram.md)
- [飞书企业自建应用机器人接入调研](../../backends/feishu/docs/research/feishu.md)

## 使用原则

- **一切研究以 git clone 的 tag 源码为准**：引用一律锚定两个仓库的 tag checkout（含 `vendor/` 与 `apps/`，
  如 `DSH/vendor/cordis/…`、`DSH/apps/cli/package.json`）；本机安装树（尤其 `lib/` 编译产物）可能被手工
  修改过，不作引用依据。
- 研究文档可以包含“dsh-tui 有但 dsh-imi 不用”的行为；不要把它当需求。
- 具体到 dsh-imi 的取舍写在 `docs/design`。
- 引用代码时保留路径和行号；路径一律按基线 tag checkout（TS 源码），接口有变动的写进各文末「版本沿革」，
  同一引用不在正文写两份、不写旧版本位置。
