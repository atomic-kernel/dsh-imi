# DSH 分叉接口与 inbox 领取（切点锚定）

> 按 DSH dsh-v0.4.0-alpha.1（`DSH` = /tmp/dsh-tag，git tag dsh-v0.4.0-alpha.1 的 checkout）与
> dsh-tui v0.21.3（`TUI` = /tmp/dsh-TUI，git tag v0.21.3 的 checkout）核验（2026-12-24）：§2-§7
> 结论成立；§1 的低层 seed 路径已移除（§8.1），上层是唯一分叉路径。行号对应 tag
> checkout 的 TS 源码，逐一验证；版本沿革经 /tmp/deepseek-harness（全量 clone）git 考古核对。
> 本文记录 dsh-imi 回退/分叉切点规则的宿主事实：分叉的两层接口、各切点位置宿主自动补的
> 闭合事件、inbox 领取事件的位置不变量、压缩事件相对领取的位置。只记录 DSH 事实；
> dsh-imi 的取舍在 requirements/design。本机日志实测见 §6（只读探测）。
> 事件文法（turn/step/message）见 [事件序列](dsh-agent-event-sequence.md)；压缩事务见
> [压缩、inbox 通知与错误事件](dsh-compaction-events.md)。

## 1. 分叉接口：两层

| 层 | 入口 | 谁拼子会话日志 |
|---|---|---|
| 低层（已移除，§8.1） | `ctx.agents.create({ sessionId, … })`——传 `seed` / `inheritedEventCount` / `parentSource` / `meta.isSeeded` 抛 `AGENT_INVALID_OPTIONS`（`DSH/packages/core/agent/src/index.ts:165-170`） | （历史形态）调用方（seed = 父日志前缀 + 调用方自己的事件；宿主只在缺标记时补 `session/end-seed{inherited:true}`，`DSH/packages/core/session-store/src/index.ts:277-281`） |
| 上层（唯一路径） | `data.fork(childId, { at, meta, signal })` + `ctx.agents.createFromData(data, { agentOptions, setup })` | 宿主（`buildForkSeed`） |

- `data.fork`：`at` 为包含端点的源事件 seq，子会话继承 `[0..at]`；内部经 `buildForkCreation`
  （`DSH/packages/core/session-data/src/data.ts:323-364`）调用 `buildForkSeed`，再经绑定的 `sessionData`
  服务创建（持久化变体 `DSH/packages/session/session-data-persisted/src/data.ts:84-87`）。`at` 不是该数据的
  事件时抛 `SessionForkError{code:'INVALID_BOUNDARY'}`（`data.ts:331-349`，其中读开数据 `at ≥
  persistedEventCount` 的拒绝见 `:337-343`）；`buildForkSeed` 自身不做范围检查。
- 数据来源：当前会话 `session.readonlyView()`；其它会话 `ctx.sessionData.open(id, { mode: 'read' })`。
  只读数据的共享父前缀以 `persistedEventCount` 为界（读时修复的 closer 不会被共享，
  `data.ts:229-231`）。
- `parentSource`：jsonl 后端在创建时把完整子日志写入子 artifact
  （`DSH/packages/session/session-persistence-jsonl/src/index.ts:486-531`）。
- DSH 自身的分叉命令走上层（`DSH/packages/api/session-controller/src/commands.ts:312-327`）；
  dsh-tui v0.21.3 走低层自拼 seed（`TUI/src/dsh-adapter/compat/liveSession.ts:145-146` 的
  "Never calls `sessions.fork()`" 指 v0.2.3-alpha.3 已移除的旧 `ctx.sessions.fork`；TUI 的
  `agents.create` 调用点见 `TUI/src/dsh-adapter/channel/session-rewind.ts:109`、
  `session-fork.ts:81`——该路径已随低层 seed 的移除而失效，§8.1）。
- 版本：`data.fork` 自 v0.2.3-alpha.3 引入（升级指南
  `DSH/docs/upgrade-guide/v0.2.3-alpha.3/session-construction-data/guide.zh.md:32`
  要求以 `readonlyView().fork(childId, { at })` + `ctx.agents.createFromData` 替换旧
  `ctx.sessions.fork`）；但 `agents.createFromData` 自 v0.2.3-alpha.4 才进 registry（alpha.3 的
  `AgentRegistry` 只有 `create`/`resume`，git 考古核对），且 `Session.readEvents` 同样 alpha.4 才有——
  **上层接口集与异步读自 v0.2.3-alpha.4 齐**；更早版本只有低层（其 `snapshotEvents` 等同步读
  已带 `@deprecated` 标记，无 `readEvents`）。完整沿革见 §8.1。

## 2. 各切点位置宿主自动补的内容

`buildForkSeed(events, at)`（`DSH/packages/core/session/src/fork.ts:21-30`）= 前缀 +
`session/end-seed{inherited:true}` + `openTurnClosers(prefix, {kind:'forked'})`
（`DSH/packages/core/session/src/repair.ts:53-98`）：

| 切点位置 | 宿主在标记之后追加 |
|---|---|
| 轮已闭合（两轮之间 / 日志末尾且轮闭合） | 无 |
| 轮开着、step 之外（`turn/start` 后、`step/end` 后、自动压缩前后） | `turn/end{reason:'forked'}` |
| step 内、模型回复之前 | `step/end` + `turn/end{forked}` |
| step 内、回复之后且存在无结果的工具调用 | 每个无结果调用一条错误 `tool/result`（`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`，`repair.ts:105-198`）+ `step/end` + `turn/end{forked}` |

- 任意已存在事件 seq 都是合法 `at`：对一份真实日志的每个 seq 构造并用宿主
  `validateSessionLog` 校验，全部通过（§6）。
- `sessionData.fork` 不检查切点是否落在压缩事务中间（`compaction/start` 与
  `compaction/end` 之间）——切点合法性由调用方的切口规则保证。

## 3. inbox 领取事件

- 两类 `agent/inbox/spliced`：**入队**（`inserted:[消息]`，可撤回：`/pending` 丢弃、`/esc`
  清空、pre-step 拒绝）与**领取**（`removedCount:N`、`inserted` 为空数组、无 `outcome`；消息交给
  step，用户侧无法再撤回）。带 `outcome`（如 `canceled`）的是取消丢弃。领取事件**不记录被
  领取消息的身份**（`DSH/packages/core/agent-loop/src/inbox.ts:280-316`——事件只含
  `{target,start,removedCount?,inserted}`，被移除的消息只返回给调用方）。
- 领取是 `preStep` 的第一条写入（`DSH/packages/core/agent-loop/src/agent.ts:295`）；pre-step
  waterfall（自动压缩在此注册，`agent.ts:303`）与 `step/start`（`agent.ts:353`）都在其后。
- **位置不变量**：领取事件簇总是紧跟在最近的 `turn/start` 或 `step/end` 之后——从边界到
  领取之间是同步代码，别的事件插不进来。唯一例外窗口：轮准备结束时的 `agent/turn-stopping`
  serial（`agent.ts:384`）是一个 await，期间两类事件可能落在边界与领取簇之间：到达的
  入队事件，以及 `dsh-workspace-changes` 监听者（`DSH/packages/deliverables/workspace-changes/src/index.ts:154-156`）
  写入的 `workspace/changes` 事件——它在 `turn/end` 提交前记录本轮文件变更
  （`DSH/packages/deliverables/workspace-changes/src/recorder.ts:379` 的 `session.append('workspace/changes', …)`）。
  本机日志两类均 0 例（§6）；§5 的两段式锚定扫描对它们鲁棒（切点最多上移几条模型不可见
  的事件）。
- **fork 继承 inbox 队列**：inbox 是由 `agent/inbox/spliced` 事件折叠出来的会话投影
  （`DSH/packages/core/agent-loop/src/inbox.ts:46-91,94-129`），子会话从继承前缀重建队列；
  `session/end-seed{inherited}` 只清未结清的 claim，**不清队列**（`inbox.ts:113-118`，
  注释原话 "A fork inherits its parent's queue"）。因此切口下方仍在排队的输入会在子会话
  复活为待领取——回退语义要求由调用方在 setup 里 `agent.inbox.clear()` 清掉（dsh-tui 的
  rewind 同款；/fork 快照有意不清，见 [dsh-tui 树研究](dsh-tui-tree-fork-rewind.md) §1/§3）。
- 一步的领取可能产生两条记录：先清空 `next-step`、再取一条 `next-turn`
  （`inbox.ts:203-204`）；一条记录也可一次取走多条消息。
- `user/message`（用户消息）与 `assistant/message` 都在 step 内写入
  （`agent.ts:454-463` / `:518-532,578-587`）；一个成功 step 最多一条 `assistant/message`
  （[事件序列](dsh-agent-event-sequence.md) §2）。

## 4. 压缩事件相对领取的位置

- 自动压缩（压力/模型切换）注册在 `agent/pre-step`
  （`DSH/packages/compaction/compaction-basic/src/index.ts:192-228`），在 pre-step waterfall 里运行：
  **领取之后、`step/start` 之前**。
- 手动 `/compact` 在 idle 维护任务里运行，事件落在两轮之间（`compaction/start` 的 `turn`
  为 `null`；非 idle 拒绝：compactNow→runMaintenance 与 busy 拒绝见
  `DSH/packages/compaction/compaction-basic/src/index.ts:541-596`，独立括号（owner 为 `null`）
  见 `DSH/packages/compaction/compaction-basic/src/region.ts:76-78`）。
- 工具结果修剪（`compaction/prune` + 替换 `tool/result`）是独立事务，不属于 start/end 对。
- 推论：切在领取之前的 u 行切口会整体丢弃其后的自动压缩（子分支下一步按压力自动重压缩）；
  两轮之间的手动压缩在切口之前、保留。

## 5. 切点锚定的机械事实

- 用户消息与其领取的相对位置固定：入队 →（领取，紧跟 `turn/start` 或 `step/end`）→
  `step/start` → `user/message`。因此「该消息被领取之前」的最后一个稳定位置就是：
  本轮第一步 → `turn/start` 之前；其后的 step → 上一个 `step/end`。
- 锚定扫描（两段式）：从 u 行所在 step 的 `step/start` 向上，**先找到第一个领取型事件**——
  这一段会跨过领取簇与 `step/start` 之间的事件（该 step 的 pre-step 自动压缩、waterfall
  期间到达的入队，见 §4）；再从该领取事件向上**跳过整段相邻领取事件**，停在第一个非领取
  事件上——正常情况即 `turn/start` 或 `step/end`（`turn-stopping` 窗口混入事件时是混入
  事件，切点最多上移几条模型不可见的事件）。该事件是 `turn/start` 时再往前一个事件。
  无压缩、无混入时等价于：插话切在上一个 `step/end`（含）、本轮第一条消息切在
  `turn/start` 之前。
- assistant 消息行与其所在 step 一一对应；`step/end` 处所有工具调用已结清
  （[事件序列](dsh-agent-event-sequence.md) §4.6），切在该处不会产生悬空工具调用。
- 本机验证：按上述锚定构造 `buildForkSeed` 并用 `validateSessionLog` 校验全部通过；
  宿主对 a 行切口（轮未闭合时）补 `turn/end{forked}`、对首条消息切口不补任何事件（§6）。

## 6. 本机日志实测（只读探测，2026-12-24）

- 语料：`~/.dsh/sessions` 下 165+ 个 v4 会话日志（随会话增长，数字为探测时点值）。
- 口径：u 行 = `user/message` 且 `source.kind === 'user'`（真实用户输入）。全量
  `user/message` 大部分是宿主注入的 time-context / agent-instructions / runtime-context /
  skill-catalog / subagent-settled / agent-message 等上下文与通知（评审复核 182 个日志共
  2528 条，其中真实用户 428 条），它们不进 u 行；其中 agent-instructions 类不经领取、由
  runtime-context 投影直写——领取锚定只对真实用户行成立。
- 领取位置：350 条真实用户消息（u 行）全部在 step 内（345 条本轮第一步、5 条轮中插话）；
  每条 u 行的 gap（`turn/start`/`step/end` 到 `step/start` 之间）首事件 100% 是领取事件，
  簇内只有领取事件（41 个双领取簇）；边界与领取簇之间 0 事件。
- 切口校验：对每条 u/a 行按 §5 锚定构造 `buildForkSeed` 并用 `dsh-session-store` 的
  `validateSessionLog` 校验，全部通过；宿主追加内容与 §2 表一致（first-msg → 无、
  steer → `turn/end[forked]`）。评审又对全部日志的全部 seq 做了全量构造校验（38958 次）
  全部通过——「任意已存在事件 seq 都是合法 `at`」成立。
- 无正文的 assistant 消息（无 text 块）约占一半——`/trees` a 行预览需要工具摘要。
- step 与 a 行一一对应：没有任何 step 含 2 条 `assistant/message`；插话消息全部排在
  step 执行期间的工具事件之间入队、在其后第一个 step 开头被领取。

## 7. 证据锚点汇总

| 事实 | 位置 |
|---|---|
| CreateAgentOptions（低层已无 seed 语义）/ agents.create / createFromData | `DSH/packages/core/agent/src/index.ts:78-84,374-383,406-423` |
| data.fork / buildForkCreation / INVALID_BOUNDARY / parentSource / 只读边界 | `DSH/packages/core/session-data/src/data.ts:151-159,229-231,286-301,323-364` |
| 持久化数据的 fork | `DSH/packages/session/session-data-persisted/src/data.ts:84-87`、`src/index.ts:29-48` |
| jsonl 创建时写入完整子日志 | `DSH/packages/session/session-persistence-jsonl/src/index.ts:486-531` |
| buildForkSeed / openTurnClosers / 合成错误工具结果 | `DSH/packages/core/session/src/fork.ts:21-30`、`src/repair.ts:53-98,105-198` |
| 继承标记构造规则（仅构造器与 buildForkSeed 可创建） | `DSH/packages/core/session/src/validation.ts:410-472`、`DSH/packages/core/session-store/src/index.ts:270-281` |
| claim() / mutate / spliced 事件形状（不含被领取消息身份） | `DSH/packages/core/agent-loop/src/inbox.ts:201-206,280-316` |
| preStep：领取（:295）→ waterfall（:303）→ step/start（:353） | `DSH/packages/core/agent-loop/src/agent.ts:295,303,353` |
| turn-stopping await 窗口及其监听者 | `DSH/packages/core/agent-loop/src/agent.ts:384`；`DSH/packages/deliverables/workspace-changes/src/index.ts:154-156` |
| 自动压缩入口（pre-step waterfall）与 compactNow | `DSH/packages/compaction/compaction-basic/src/index.ts:192-228,541-596` |
| 手动压缩 idle / busy 拒绝 | `DSH/packages/compaction/compaction-basic/src/index.ts:541-596`（compactNow→runMaintenance）；`DSH/packages/compaction/compaction-basic/src/region.ts:76-78`（owner 为 null → 独立括号） |
| DSH 自身分叉命令走 fork+createFromData | `DSH/packages/api/session-controller/src/commands.ts:312-327` |
| dsh-tui 自拼 seed、不走 fork | `TUI/src/dsh-adapter/compat/liveSession.ts:145-146`；调用点 `TUI/src/dsh-adapter/channel/session-rewind.ts:109`、`session-fork.ts:81` |
| 上层接口引入版本 | `DSH/docs/upgrade-guide/v0.2.3-alpha.3/session-construction-data/guide.zh.md:32`、`session-data-package/guide.zh.md:22,39-41` |
| 用户/assistant 消息在 step 内写入 | `DSH/packages/core/agent-loop/src/agent.ts:454-463,518-532,578-587` |

## 8. 版本沿革

> §1-§7 按 v0.4.0-alpha.1 复核：§2-§7 成立；§1 的低层 seed 路径自 v0.3.0-rc.4 起移除。
> 本节记录接口沿革与设计注意点；版本事实经 /tmp/deepseek-harness git 考古
> （git show/tag --contains）与 docs/upgrade-guide/ 逐版本指南核对。

### 8.1 接口沿革

- **上层接口自 v0.2.3-alpha.3 引入、v0.2.3-alpha.4 齐**：`data.fork`
  （`readonlyView().fork(childId, { at })`）自 v0.2.3-alpha.3 取代旧 `ctx.sessions.fork`
  （升级指南 `DSH/docs/upgrade-guide/v0.2.3-alpha.3/session-construction-data/guide.zh.md:32`、
  `session-data-package/guide.zh.md:22,39-41`）；但 `agents.createFromData` 自 v0.2.3-alpha.4 才进
  AgentRegistry（git 考古：alpha.3 的 registry 只有 `create`/`resume`，alpha.4 出现
  `createFromData`），`Session.readEvents` 同为 alpha.4 才有——上层接口集与异步读自
  v0.2.3-alpha.4 齐。v0.2.2-rc.5 及更早只有低层。
- **低层 seed 路径自 v0.3.0-rc.4 移除**：`ctx.agents.create()` 拒绝 `seed` / `inheritedEventCount` /
  `parentSource` / `meta.isSeeded`，抛 `AGENT_INVALID_OPTIONS`
  （`DSH/packages/core/agent/src/index.ts:165-170`；迁移指南
  `DSH/docs/upgrade-guide/v0.3.0-rc.4/agent-factory-start/guide.zh.md:12-14`）。上层 `data.fork` +
  `createFromData` 是 ≥ 0.3.0-rc.4 分叉的**唯一**路径——自拼 seed 的实现在这些版本上不可用
  （dsh-imi 现行 /rewind /tree /fork 即受此影响）。
- **`createFromData` 的 `mode` 字段自 v0.3.0-rc.4 删除**：`mode:'restore'` 抛
  `AGENT_INVALID_OPTIONS`（`DSH/packages/core/agent/src/index.ts:409-411`），旧 `mode:'create'`
  仍被运行时接受；两版统一省略或传 `mode:'create'`。官方迁移配方见
  `DSH/docs/upgrade-guide/v0.3.0-rc.4/agent-factory-start/guide.zh.md:22-23`。
- **`INVALID_BOUNDARY` 拒绝未存储边界自 v0.4.0-alpha.1**：读开数据的 `at ≥ persistedEventCount`
  时拒绝（`DSH/packages/core/session-data/src/data.ts:337-343`；git 考古："fork only at stored
  events" 修复仅含于 dsh-v0.4.0-alpha.1，此前实现把共享前缀截断到 `persistedEventCount` 而不
  拒绝）。对 dsh-imi 无影响：切口锚点都是存储事件，且 live 视图无 `persistedEventCount`。
- `SessionForkOptions` 自 v0.4.0-alpha.1 新增可选 `signal`，fork 时前转给子创建
  （`DSH/packages/core/session-data/src/data.ts:157-158`）。
- turn-stopping 监听者现共 3 个：`dsh-workspace-changes`
  （`DSH/packages/deliverables/workspace-changes/src/index.ts:154-156`）与 2 个实验包
  hooks-claude-code（`DSH/packages/experimental/hooks-claude-code/src/index.ts:284`）、
  hooks-codex（`DSH/packages/experimental/hooks-codex/src/index.ts:271`）；实验包不在 base
  bundle，默认装配下 §3 不变量成立。

### 8.2 设计注意点

- **两步失败窗口**：`data.fork()` 在 resolve 时即把完整子日志写入存储；随后 `createFromData`
  失败会留下一个孤儿子会话（宿主自己的命令也留有 TODO，
  `DSH/packages/api/session-controller/src/commands.ts:329`）。按异常从简接受，不做清理。
- `Session.ownEvents()` / `isOwnSeq()`（`DSH/packages/core/session-store/src/index.ts:343-350`）
  挂在 live Session 上且属 deprecated 同步读路径（`@deprecated`，"new calls are
  prohibited"），对 persistence 读的树无用，不采用。
- v0.4.0 base bundle 默认挂 `session-data-persisted` 与 `session-query-sqlite`
  （`DSH/packages/bundle/base/cordis.patch.yml:161-162,178-179`）；`ctx.sessionQuery` 的
  observeSession 可一次拿到事件与可 fork 数据，但与 persistence 读取对树 1:1 等价且引入新
  错误面，不采用。
