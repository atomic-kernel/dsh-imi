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
- 代码尚未按新设计实现；旧目录仍存在，只作迁移参考：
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

> 代码尚未按新设计实现；以下按 `docs/` 重写，不按旧代码推断。

### 核心/输入/会话

- [ ] 删除 adapter/ChannelAdapter；按 backend-contract 实现 backend 选择、start/stop/send 生命周期。
- [ ] 实现窗口/会话：启动无会话、首条非命令消息建会话；`/new` 运行中拒绝、空闲延迟创建；`/resume` 运行中先校验目标、再中断旧 turn 切换；失败保留当前；不回写偏好、不重放历史。
- [ ] 实现 `/sessions`、`/status` 固定输出。
- [ ] 实现输入分流：一条用户气泡一次输入；交互模态 > skills > 命令 > running 插话 > followup；`/xxx` 先 skills 再命令，未命中按普通文本。
- [ ] 实现 `/esc` 分层：审批拒绝、问卷首题取消/后续回上一题、running 中断 turn、空闲取消手动压缩、空闲无动作；有排队插话时中断 + 丢弃 + 列出。
- [ ] 实现插话成功气泡：真正被下一步取走时才发 `[插话] 已进入当前回合`；实时旁路、无 footer。
- [ ] 实现审批/问卷模态：普通输入暂停；合法答案 + `/esc`；问卷一题一泡、选项/自定义/多选逗号；无效重问。
- [ ] 实现命令 running gate：`/new`、`/model`、`/compact` 运行中拒绝；`/reasoning`、`/permission` 可改；skills/命令优先于插话。
- [ ] 实现共享偏好 `~/.dsh-imi`、`/new` 重读、`/resume` 不回写、cwd git root。

### 输出状态机

- [ ] 实现 A：取 reasoning/text；多 reasoning 合并为一块 + `thinkingMs`（dsh-tui 口径累计 reasoning 活跃时间，正文间隔不计，从 `stream` 重建；算不出省略）；tool-call 只预登记 `callId → name/args`（`sourceAId` 记来源 A）；A 吸收用 `tool/call` 自身的 `turn/step`；0.5s 窗口（`now = Date.now()`；`toolSettleDelayMs = 0` 时立即关闭），在超时/idle/`step/start`/`turn/start`/预登记未启动 result 到达时关闭；空块按 render trim 丢弃；整条 A 一个 footer。
- [ ] 实现 E：`assistant/attempt` 事件的 `stream`；独立完整块、不参与 0.5s、不吸收工具；普通 FIFO 块，参与 idle 聚合；0 立即、>0 聚合。
- [ ] 实现 B/C：未被 A 吸收的 call 独立 B（`toolSettleDelayMs = 0` 时立即关闭）；晚到/已关闭 result C；预登记但从未启动的 result 若来源 A 仍开放，先关来源 A 再发 C；孤立 result 只告警；result 按 `callId → owner.blockId` 回填；`/show-tools` 先过滤 call，call 不可见时 result 也不可见。
- [ ] 实现 K：K_start 总是显示；K_summary 在 `/show-compact` on 且摘要 render 非空时显示（不能只发前缀）；compactionZero 是布尔原因，从 start 到 end，不做 compactionId 配对；idle 手动压缩 K footer 取当前 status（通常 idle）但不是 idle 标记、不发 D；空闲 `/esc` 取消手动压缩（abort `/compact` 的命令 signal，取消结果不重复显示）；active `compaction/end` 清除，无 active 的 end 忽略；缺失 end 时下一条 `turn/start`、`running → idle` 或 reset 兜底。
- [ ] 实现 N：`user/message` 白名单 source；普通 FIFO 完整块，footer 在 flush 时生成；不绕过 FIFO、不恢复临时零间隔、不消耗目标 A；`job/settled` 不显示；`compact-checkpoint` 忽略；`subagent-settled` 受 `/show-subagent-result` 控制（默认 on）。
- [ ] 实现实时旁路：命令/skill、审批/问卷提示、错误、状态提示、发送失败不进 FIFO、**不带 footer**；`/output-interval` 与交互/压缩的 apply 是例外。
- [ ] 实现错误：统一固定文案 `[错误] 当前回合失败。`，不解析错误内容；同一个 turn 的错误只发一条（`turn/end` 无 step，不能按 step 比较），`agent/error` 与 `turn/end` error 先到先发；`agent/error` 立即实时发送，不缓存/不兜底；无 footer。

### FIFO/临时零间隔/reset

- [ ] 实现 OutputFifo：完整块无 footer 入队；生效 0 立即 flush；>0 一次性 timer 合并；flush 时一个 footer；最后一块指标 + 当前 ctx/status。
- [ ] 实现四类临时零间隔：userInputZero（`imi_core_input` 注册；pending/claimed/visible 锚点；目标 A 为所有等待输入可见或移除后的首条可发送 A）、turnZero（每个 `turn/start`，本 turn 首条可发送 A）、interactionZero（审批/问卷）、compactionZero（start→end）。
- [ ] 实现 targetGenerations/generation：旧目标失效不恢复；空目标跳过；claimed 遇 `turn/end` 按丢失移除，pending 保留；`/new`/`/resume`/idle 清理。
- [ ] 实现特殊 flush：用户输入/`turn/start`/interaction/compaction 激活 flush 不恢复；`step/start` 生效 0 flush、>0 ensure timer；idle 先 reset 再 drain，FIFO 非空折 idle footer，空发 D；异常开放 B → running flush + D。
- [ ] 实现发送链：单消费者按入队顺序 await `send`；失败插队首 `[发送失败] 消息未送达。`，不重试不递归；`closed` 后不再 send。
- [ ] 实现 reset：`/new`/`/resume`/agent 替换清 FIFO、开放块、四类原因、锚点/目标、call registry、metrics、lastError、interaction token；旧 timer/closed 防污染；SendChain 已入队旧消息先发完；agent 替换优先于压缩。

### 状态/渲染/测试

- [ ] 实现状态缓存、无 `[状态变更] running`、idle 提示、异常开放 B 告警、手动压缩 K 不算 idle 标记；idle 提示只保证本轮最后。
- [ ] 实现工具渲染：bash/read/write/edit + 通用 fallback；问卷工具不重复普通工具卡；bash 结果原样（不拆 stdout/stderr、不解析 exit code）、行数/截断；异步 N 的标签/20 行截断；`/show-tools` 只影响 render，`/show-tools-result` 在 call 可见后才生效；过滤不改块创建/窗口/目标/FIFO。
- [ ] 实现 `/show-tools`、`/show-tools-result`、`/show-thinking`、`/show-compact`、`/show-subagent-result`、`/output-interval`。
- [ ] 实现 tps/ttft/ctx 与底栏（`step/start`、`turn/end`、usage、stream、contextWindow）。
- [ ] 更新 fake-tui backend/app/protocol 路径和引用。
- [ ] 重写测试：核心/fake-tui 分开；覆盖一气泡一输入、命令/插话/followup 分流、插话成功气泡、`/esc` 分层（含取消空闲压缩）、`/new` 运行中拒绝、`/resume` 中断旧 turn/不重放、审批/问卷模态、A/B/C/E/K/N/D、0.5s/0（`toolSettleDelayMs`）、0/>0 FIFO、四类临时零间隔/目标 A、pending/claimed/visible、claimed 遇 `turn/end`、idle 手动压缩/缺失 end 后 `turn/start` 清除、K_summary 显示条件、`/show-*` render-only + call→result、预登记未启动 result 的 A→C 顺序、窗口 `Date.now()`、thinkingMs、错误先到先发/不重发、并发 send/backend FIFO/失败气泡、工具格式、footer 指标。
- [ ] 跑 `npm test` 并更新验证记录。

## 需求定义

- 本轮已按 dsh-tui + 简单优先把用户可见需求定义完，见 `docs/requirements/definitions.md`。
- 无用户可见行为未定；待补黄金验收样例（建议 `docs/requirements/acceptance.md`）。
- 审核重点：`/xxx` 先 skills 再命令；`/esc` 问卷后续题回上一题；`/resume` 运行中先校验目标、再中断旧 turn；审批只允许/拒绝；问卷不支持混合多选；异步展示六类；`/show-compact` 默认 off、`/show-subagent-result` 默认 on；footer 固定格式；A/B 的 0.5s 窗口（`toolSettleDelayMs`，默认 500ms）是需求，C/E 不受窗口影响。
- 输出边界：N/K 是普通 FIFO 完整块；实时命令/提示/错误无 footer；`/show-tools-result` 先过 `/show-tools`；窗口用处理时 `Date.now()`；空闲手动压缩 K 不算 idle 标记。
- 锚点边界：pending/claimed/visible；claimed 遇 `turn/end` 按丢失移除，pending 保留；claimed 未可见不能作为目标 A。

## 变更记录

- 2026-12-03：文档拆分为 requirements/design/research；补 AGENTS 迁移与重写 TODO。
- 2026-12-04：输出文档按 A/B/C/E/D、0.5s 窗口、idle 折叠、发送模型拆分到 requirements/design；移除 behavior。
- 2026-12-04：补 OutputFifo、0/>0 特殊 flush、turn/start flush、异步 job/subagent 通知研究（异步 N 后来收敛为普通 FIFO 块）。
- 2026-12-04：文档重排：design 只留原则/API/FIFO；其余改为 requirements；新增输入/插话/`/esc`、审批/问卷、需求定义记录；删除 `/stop`、`/cancel`、`/whoami`；补 dsh-tui 输入/会话调研；完成剩余需求定义。
- 2026-12-05：同步临时零间隔、目标 A/锚点、审批问答临时 0、idle 强制恢复；异步 N 为普通 FIFO 完整块；发送使用核心单消费者发送链按入队顺序 await send（backend 仍保序）；非状态机内容引用现有 requirements/design 文档。
- 2026-12-05：输出流控边界收敛：claimed 遇 `turn/end` 按丢失、idle 异常 B 不变量、idle 标记改为按触发事件、空闲手动压缩不被 `/esc` 取消、K_summary 只认 active start、A 吸收直接用 `tool/call` 的 `turn/step`（CallRecord 不含坐标）、`/show-*` 仅影响 render（result 先过 `/show-tools`）、窗口用处理时 `Date.now()`、thinkingMs 按 dsh-tui 口径从 stream 重建；补 `dsh-compaction-events.md` 研究。
- 2026-12-05：AGENTS 实现 TODO 对照需求/设计重写；移除异步 N 旁路/status-only footer、实时旁路带 footer、并发 send 不等上一条、E 不参与 idle 折叠等旧描述。
- 2026-12-05：错误文本简化为同一 `turn/step` 先到先发；删除 `pendingError` 缓存和 `turn/start`/idle 兜底。
- 2026-12-05：压缩收尾统一到 `compaction/end`；summary 只显示 K_summary，不恢复 interval，end 才恢复。
- 2026-12-05：summary 去重改为不变量（DSH 保证同一 `compactionId` 至多一条，删除去重需求/状态）；thinkingMs 明确同一 message 的 reasoning 只显示一块，时长累计 reasoning 活跃区间（正文间隔不计，末段到最后一条 delta），只用 `assistant/message` 事件的 `data.stream` 的 `time0/dt` 重建。
- 2026-12-05：手动 idle 压缩缺失 end 的恢复点补齐：下一条主 agent `turn/start` 清残留 `compactionZero`（纯 idle 压缩没有 `running → idle`，idle 兜底不成立）；需求/设计/不变量/验收同步。
- 2026-12-05：需求压缩小节的恢复点改为抽象描述（`compaction/end`，或压缩被中断/退出：`/esc`、进程退出、出错），具体事件触发点（`turn/start`/idle/reset）只留在设计。
- 2026-12-05：补主 agent 识别：主 agent = 当前会话的 agent（一个进程只维护一个当前会话，旧会话切换后 dispose）；`agent/created` 只接受 `origin !== 'subagent'`，事件按 agent/session 身份过滤；子 agent 的 created 不触发 reset。
- 2026-12-05：明确“不做后台会话”：任何会话切换前必须停止当前会话（`/new` 运行中拒绝、`/resume` 先中断旧 turn），旧会话 dispose；记为与 dsh-tui park 行为的有意差异（需求/架构/定义记录同步）。
- 2026-12-05：错误文本简化为固定文案 `[错误] 当前回合失败。`，不解析 `error`/`reason`；删除 `formatAgentError`/`formatTurnError` 和空文本兜底分支，只保留 `turn/step` 先到先发去重。
- 2026-12-05：需求 3.2 层级整理：审批/问答、压缩都收进 3.2.2 临时零间隔（3.2.2.4/3.2.2.5），原因重叠/验收顺延为 3.2.2.6/3.2.2.7；更新所有 3.2.x 交叉引用。
- 2026-12-05：删除“迟到摘要/compactionId 配对”：DSH 保证 start→summary→end 顺序且一次压缩至多一条 summary；`compactionZero` 简化为布尔，summary 不再检查 active id，K_summary 只看 `/show-compact` 和摘要非空。
- 2026-12-05：修正差异：dsh-tui 空闲时 Esc/Ctrl+C 可取消手动压缩，dsh-imi 跟随；`/esc` 分层加入“取消空闲手动压缩”，abort `/compact` 命令 signal，压缩自身结果不重复显示，`compaction/end` 收尾。（证据见 research/dsh-tui-input-sessions.md §3）
- 2026-12-05：输出流双文档复核：错误去重改按 turn（`turn/end` 无 step）；`compaction/end` 仅 active 时清除、无 active 忽略；补齐缺失 end 的 `running → idle`/`turn/start`/reset 恢复；修正 `assistant/message`/`assistant/attempt` 的 `data.stream` 路径、C 的 `/show-tools` 门控、B 的 render 门控/result 字段/B 顺序依据；补“预登记未启动 result 先关来源 A 再发 C”的 A→C 顺序；重写压缩小节、统一 interval timer 取当前 status，并整理 3.2.2 交叉引用。
