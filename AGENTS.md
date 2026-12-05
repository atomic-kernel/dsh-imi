# AGENTS.md — 当前进展与实现 TODO

> 本文件只记录仓库当前进展、迁移状态和实现 TODO，不写长期设计。
> 设计以 `docs/design/` 为准，需求以 `docs/requirements/` 为准，研究以 `docs/research/` 为准。

## 当前状态

- 文档已按新结构迁移：
  - `docs/requirements/`：窗口/会话、输入/插话/`/esc`、审批/问卷、消息/输入、完整块/输出顺序、状态/底栏、工具/渲染、命令/配置、需求定义记录。
  - `docs/design/`：只保留设计原则/边界（architecture）、core↔backend API（backend-contract）、FIFO/流控（output-flow）。
  - `docs/research/`：DSH 单 Agent 事件序列、异步 job/subagent/inbox、压缩/inbox/error 事件、dsh-tui 输入/插话/Esc/会话切换、窗口、输出通道、思考、工具、指标/状态研究。
  - `backends/fake-tui/docs/`：fake-tui README 与协议。
- 旧的 `docs/behavior/` 已拆分进 requirements/design，不再保留。
- 代码尚未迁移，仍在旧位置：
  - `packages/dsh-imi/src/`（仍含旧 adapter）
  - `apps/chat-server/`、`apps/chat-tui/`
  - `packages/protocol/`
  - `test/`
  - `scripts/`
  - `profiles/bot/`
- 配置文件已按 backend 短名更新内容，但位置未迁移：
  - `packages/dsh-imi/cordis.patch.yml`
  - `profiles/bot/cordis.patch.yml`
- 旧 `packages/dsh-imi/README.md` 只是指向 `docs/requirements/README.md` 的短桩。

## 目标目录

```text
backends/
  fake-tui/
    docs/
    src/
    tests/
    app/
  <其它 backend>/
docs/                 # 后端无关文档
src/                  # 核心代码
tests/                # 后端无关测试
AGENTS.md
```

## 目录迁移 TODO

- [ ] 把核心代码从 `packages/dsh-imi/src/` 迁到根 `src/`，更新所有 import。
- [ ] 把 fake-tui backend 实现从 `packages/dsh-imi/src/adapters/` 迁到 `backends/fake-tui/src/`。
- [ ] 把 fake-tui 协议从 `packages/protocol/` 迁到 `backends/fake-tui/src/protocol/`，更新 server/TUI/backend import。
- [ ] 把 fake chat server/TUI 从 `apps/` 迁到 `backends/fake-tui/app/`。
- [ ] 把 fake-tui 脚本（seed-demo / probe-chat）迁到 `backends/fake-tui/app/scripts/`。
- [ ] 拆分测试：核心测试到根 `tests/`，fake-tui 测试到 `backends/fake-tui/tests/`。
- [ ] 迁移/重做 profile 模板与 `setup-bot-profile` 脚本。
- [ ] 更新根 `package.json`、脚本路径、profile 路径、`files`/`exports`。
- [ ] 迁移 `scripts/setup-bot-profile.mjs` 到新的 profile 生成流程。
- [ ] 清理旧 `profiles/bot/` 与旧 package 根 README 短桩（迁移完成后）。

## 代码重写 TODO

- [ ] 删除 adapter/ChannelAdapter；按 `docs/design/backend-contract.md` 实现 backend 选择与生命周期。
- [ ] 实现窗口/会话：启动无会话、第一条非命令消息建会话；`/new` 运行中拒绝、空闲延迟创建；`/resume` 运行中先中断旧 turn 再切换；`/resume` 不回写偏好、不重放历史；失败保留当前。
- [ ] 实现 `/sessions`、`/status` 的固定可读输出。
- [ ] 实现输入分流：一条用户气泡一次输入；交互模态 > skills > 命令 > 插话 > followup；`/xxx` 先找 skill，找不到才按普通文本。
- [ ] 实现 `/esc`：审批拒绝、问卷首题取消/后续回上一题、running 中断 turn、空闲无动作；有排队插话时中断 + 丢弃 + 列出。
- [ ] 实现插话成功气泡：只在消息真正被下一步取走时发 `[插话] 已进入当前回合`；不进 FIFO、无 footer。
- [ ] 实现审批/问卷模态：普通输入暂停；问卷一题一泡、选项/自定义/多选逗号；无效重问；只有 `/esc` 可用。
- [ ] 实现命令 running gate：`/new`、`/model`、`/compact` 运行中拒绝；`/reasoning`、`/permission` 可改；skills/命令优先于插话。
- [ ] 实现共享偏好 `~/.dsh-imi`、`/new` 重读、`/resume` 不回写、cwd git root。
- [ ] 实现 `assistant/message` A 块：多个 reasoning/text block 同泡，只取正文；tool-call 仅预登记。
- [ ] 实现 `assistant/attempt` E 块：独立即时补充块，不参与 0.5s；0 模式不参与 idle 折叠，>0 作为普通完整块进 FIFO。
- [ ] 实现 A 的 0.5s 窗口：吸收本 step 的 `tool/call`/`tool/result`；idle、step/start、turn/start 提前关闭；`toolSettleDelayMs`。
- [ ] 实现 B/C：窗口外 call 独立成块，晚到 result 独立成块；孤立 result 只告警不发气泡。
- [ ] 实现 OutputFifo：完整块无指标 footer 入队；生效 0 立即 flush；>0 一次性 interval timer 合并，flush 时加一个 footer。
- [ ] 实现临时零间隔：`configuredSec`/`effectiveSec`；用户消息从 `imi_core_input` 开始，锚点为 `user/message`，目标 A 发送后恢复；每个 `turn/start` 触发；审批/问卷展示期间触发、交互结束恢复；`idle` 强制恢复；`/output-interval` 不清除临时状态。
- [ ] 实现目标 A/锚点：pending anchors、generation、`targetGeneration`；旧目标失效不恢复；空目标跳过；`/new`/`/resume` 清理。
- [ ] 实现特殊 flush：用户消息/turn/start/交互开始激活 flush 不恢复；`step/start` 生效 0 flush、>0 确保 timer；idle 折 footer 或 D。
- [ ] 实现实时命令旁路：不进 FIFO、带自己的 footer、不 flush FIFO、不恢复临时零间隔、不消耗目标 A。
- [ ] 实现异步 N：`user/message` 白名单 source，绕过 FIFO，末尾 status-only `running` footer（无指标），不恢复临时零间隔；`job/settled` 不显示；`subagent-settled` 受 `/show-subagent-result` 控制（默认 on）。
- [ ] 实现以下沉/恢复：`/new`/`/resume` reset 清空 mainAgent pin、FIFO、开放块、锚点和交互原因；首次创建只 pin 不 reset；reset/idle 后旧交互 token 失效；不重放 resume 历史。
- [ ] 实现工具渲染：bash/read/write/edit/问卷/子 agent + 通用 fallback；bash 结果原样显示（不拆 stdout/stderr、不解析 exit code）、行数/截断；压缩摘要受 `/show-compact` 控制。
- [ ] 实现 `/show-tools`、`/show-tools-result`、`/show-thinking`、`/show-compact`、`/show-subagent-result`、`/output-interval`。
- [ ] 实现状态缓存、无 running 气泡、idle 只折聚合 footer、异常 B 告警、D 仅本轮最后。
- [ ] 实现发送：所有输出直接调用 `send`、不等待上一条；失败气泡不重放/不递归；异步 N/D 也直接 `send`。
- [ ] 实现 tps/ttft/ctx 计算与底栏（需 `step/start`、`turn/end`、usage、stream、contextWindow）。
- [ ] 全量工具显示：所有调用/结果都显示，不再提供“只看进度”的开关；孤立 result 只告警。
- [ ] 更新 fake-tui backend/app/protocol 的路径和引用。
- [ ] 重写测试：核心/fake-tui 分开；覆盖一气泡一输入、命令/插话/followup 分流、插话成功气泡、`/esc` 分层、`/new` 运行中拒绝、`/resume` 中断旧 turn/不重放、审批/问卷模态、`/show-compact`、`/show-subagent-result`、A/B/C/E/D/N、0.5s、0/>0 FIFO、临时零间隔/目标 A、用户锚点/插话延迟、审批问答临时 0、idle 强制恢复、N status-only/不恢复、并发 send/backend FIFO/失败气泡、工具格式、footer 指标。
- [ ] 跑 `npm test` 并更新验证记录。

## 需求定义

- 本轮已按 dsh-tui + 简单优先把用户可见需求定义完，见 `docs/requirements/definitions.md`。
- 无用户可见行为未定；待补黄金验收样例（建议 `docs/requirements/acceptance.md`）。
- 审核重点：`/xxx` 先 skills 再命令；`/esc` 问卷后续题回上一题；`/resume` 运行中先中断旧 turn；审批只允许/拒绝；问卷不支持混合多选；异步展示六类；`/show-compact` 默认 off、`/show-subagent-result` 默认 on；footer 固定格式；A/B 的 0.5s 窗口（`toolSettleDelayMs`，默认 500ms）是需求，C/E 不受窗口影响。

## 变更记录

- 2026-12-03：文档拆分为 requirements/design/research；补 AGENTS 迁移与重写 TODO。
- 2026-12-04：输出文档按 A/B/C/E/D、0.5s 窗口、idle 折叠、发送模型拆分到 requirements/design；移除 behavior。
- 2026-12-04：补 OutputFifo、0/>0 特殊 flush、turn/start flush、异步 N 旁路与 job/subagent 通知研究。
- 2026-12-04：文档重排：design 只留原则/API/FIFO；其余改为 requirements；新增输入/插话/`/esc`、审批/问卷、需求定义记录；删除 `/stop`、`/cancel`、`/whoami`；补 dsh-tui 输入/会话调研；完成剩余需求定义。
- 2026-12-05：同步临时零间隔、目标 A/锚点、审批问答临时 0、idle 强制恢复、N status-only footer；发送采用 backend FIFO 保序（核心不维护发送队列）；非状态机内容引用现有 requirements/design 文档。
- 2026-12-05：输出流控边界收敛：claimed 遇 `turn/end` 按丢失、idle 异常 B 不变量、idle 标记改为按触发事件、空闲手动压缩不被 `/esc` 取消、K_summary 只认 active start、CallRecord 预登记 `turn/step`、`/show-*` 仅影响 render、窗口用事件时间、thinkingMs 从 stream 计算；补 `dsh-compaction-events.md` 研究。
