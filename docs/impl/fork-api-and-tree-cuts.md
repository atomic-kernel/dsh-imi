# 分叉接口切换与切口规则（`/rewind`、`/fork`、`/trees`、`/tree` 实现设计）

> 状态：已评审定稿（评审意见已并入；§9 的 live 读 gated 回退为用户拍板的 B 定案）。
> 行为依据：[commands-and-config](../requirements/commands-and-config.md) §3 的 `/rewind`、`/fork`、`/trees`、`/tree` 四节与 §7；
> [window-and-sessions](../requirements/window-and-sessions.md) §5.5；对照表 [definitions](../requirements/definitions.md)。
> 机械依据：[dsh-fork-api-and-inbox-claims](../research/dsh-fork-api-and-inbox-claims.md) 全文
> （分叉两层接口、宿主自动补的闭合、领取事件位置不变量、两段式锚定扫描、§8 版本差异）。
> DSH 源码验证：0.3.0-rc.3（`git@github.com:deepseek-ai/deepseek-harness` tag `dsh-v0.3.0-rc.3`）与
> 0.4.0-alpha.1（`git@github.com:deepseek-ai/deepseek-harness`）两版都按源码核过接口形状；版本边界
> （分叉接口与 `Session.readEvents` 自 DSH 0.2.3-alpha.4 起）经 npm 实测，需求/研究文档已同步更正。
> 取代：现实现（`src/session/family.ts` 自拼 seed、`controller.ts` 的 `ctx.agents.create({seed})` 路径）与
> [trees-and-zero-based-numbering](trees-and-zero-based-numbering.md) 中「a 行预览 `（无正文）`」的断言
> （该文的编号/窗口/代码块设计仍有效，只作格式参照）。
> 本设计遵守仓库 [AGENTS.md](../../AGENTS.md) 三条设计原则；`deprecated API 一律不用`（见 §3 决策 14、§9）。

## 1. 范围与不动项

**范围**

- A. 分叉机制切换：`/rewind <n>`、`/tree`、`/fork` 创建新分支从「自拼 seed（`family.ts buildSeed` +
  `ctx.agents.create`）」改为宿主上层接口 `data.fork(childId, { at, meta })` +
  `ctx.agents.createFromData(data, { mode: 'create', agentOptions, setup })`；两版统一传
  `mode: 'create'`（0.3.0-rc.3 必填、0.4.0-alpha.1 忽略但接受）。宿主缺少该接口时三条执行命令回
  `[错误] 请升级 DSH 后使用该命令。`；`/rewind` 列表与 `/trees` 查看不受影响（见 §3 决策 1、3，
  live 读的 gated 回退见 §9.1 定案）。
- B. 切口规则重写：u 行 = 两段式领取锚定扫描（research §5）；a 行 = 切在其所在 step 的
  `step/end`；`/fork` = 整条日志末事件。宿主 `buildForkSeed`/`openTurnClosers` 取代 dsh-imi 的
  seed 构造与开轮闭合（`turnBoundary`/`rewindTarget`/`fullCopyTarget`/`buildSeed` 全删）。
- C. `/trees` 新增压缩行：每个 `compaction/summary` 事件一行、不占行号、不可寻址、窗口随其后
  （无后继随其前）紧邻的自有行；a 行无正文时预览改工具摘要。
- D. live 日志读取去 deprecated 化：`controller.ts` 的 `snapshotLiveEvents`（`session.snapshotEvents()`）
  改 `readEvents()`（异步）；`readEvents` 缺失（DSH < 0.2.3-alpha.4 的宿主）时 gated 回退
  `snapshotEvents()`（deprecated 例外，AGENTS.md 原则 4 的「运行时探测 + 老接口替代」，见 §9.1
  定案）；顺带删除 `machine.ts` 里 `ctx.sessionProjections.snapshot()` 的 deprecated 回退
  （§3 决策 14）。
- E. 上一轮已定的语义保持：`/rewind`、`/tree` 新分支不携带待领取输入（setup 里
  `agent.inbox.clear()`）；`/fork` 副本保留（不 clear）；fork meta 传 `parentSession` 与
  `agentPreset`；`data.fork()` resolve 即写存储、随后 `createFromData` 失败留下孤儿子会话，
  按异常从简接受、不做清理。

**不动项**

| 不动 | 说明 |
|---|---|
| 命令表、解析、gate | `/rewind`、`/fork`、`/trees`、`/tree` 的参数语法、running/压缩 gate、门禁先于解析全部不动；`slash.ts` 零改动 |
| `rows[i].line === i` 寻址不变量 | `/tree` 行号 = u/a 行下标；压缩行不占行号，寻址坐标不受影响 |
| 家族口径与树缝合 | `computeFamily`（祖先链 + 顶祖先全部后代、排除 subagent、上限 24、超限不读日志）、`buildTree` 的锚/分支头/DFS 顺序/缩进、`clampRange`/`resolveTreeWindow`、markdown `fence` 发送全部不动 |
| 切换段 | `executeBranchCreate` 的同步切换序（reset → cancel → 释放 → attach → permission → cwd/mru）保持现状 |
| u 行口径 | `user/message` 且 `source.kind === 'user'`（现状已如此） |
| 回执与编辑气泡 | `已回退到该消息之前/该回复之后。…`、输入框编辑气泡（raw）、`/fork` 回执全部不动 |
| preset / 路由拼装 | `liveRouteOptions`（当前会话路由）、`presetOptionsFor`（来源会话记录的 preset）、setup 三件事的组成不变 |
| `/sessions` 名称读取 | `readPersistedSession`（`ctx.sessionPersistence.open(id,'read')`）保留，继续服务 `/sessions` 名称与旧宿主 `/trees` 回退（§3 决策 3）；precheck 不动 |
| `inject` 声明 | 不新增必填注入；`sessionData` 经 `ctx.get('sessionData')` 可选访问（与 `/cua` 的 `configEditor` 同法） |
| backends | 零改动 |

## 2. 规格引用

| 项 | 规格（需求已定稿） |
|---|---|
| 分叉接口 | 回退/分叉（`/rewind <n>`、`/tree`、`/fork`）经宿主分叉接口（`data.fork` + `agents.createFromData`）创建新分支；宿主缺少该接口时三条执行命令回 `[错误] 请升级 DSH 后使用该命令。`，`/rewind` 列表与 `/trees` 查看不受影响 |
| u 行切口 | 回到该消息**进入对话之前**：保留其前已完成的对话内容，该消息及其所在步骤丢弃；本轮第一条消息丢整轮；插话只丢弃插话所在步骤及之后、保留其前已完成的步骤；切口依据 = 研究文档 §5（u 行 = 消息被领取之前） |
| a 行切口 | 回退到**该回复之后**：新分支保留这条回复所在的整步（同一步里的工具调用和结果都保留），其后丢弃；切口依据 = 研究文档 §5（a 行 = 所在步骤结束） |
| 切口为负 | 本轮第一条消息且其 `turn/start` 之前没有任何事件：`/rewind` 列表预过滤不列出；`/tree` 回 `不能回退到第一条消息之前。` |
| pending 语义 | `/rewind`、`/tree` 的新分支不携带待领取输入（被回退消息的入队事件在切口之下会复活为 pending，必须清）；`/fork` 副本保留（对齐 dsh-tui） |
| 分支属性 | 新分支是普通会话、出现在 `/sessions`；沿用当前会话的模型路由与该行所属会话的 preset，应用窗口 permissionPreset（同新会话创建），记录来源会话（家族缝合依据）；`/fork` 副本不应用（未激活）、不改共享偏好 |
| 压缩行 | 每次成功压缩（事务正常结束且带摘要）一行，夹在该会话自有行之间的发生位置上，与行同缩进、标记 `c`、不占行号、不可寻址、不可回退；预览取摘要首个非空行（超长截断）；失败的压缩与工具结果修剪不显示；窗口随其后紧邻的自有行（其后没有自有行时随其前紧邻的自有行） |
| a 行预览 | 有正文取首个非空行（超长截断）；无正文显示工具摘要（该消息工具调用的工具名按调用顺序以「、」连接，重复保留，超长截断）；既无正文也无工具调用 `（无正文）` |
| 行号 | 只覆盖 u/a 行、全局连续、从 0 起、与显示窗口无关；`/tree` 用它寻址 |
| 失败文案 | `回退失败：<原因>。` / `分叉失败：<原因>。`（创建失败保留当前会话）；`[错误] 命令执行失败。`（读取类失败）；除固定文案外不增加额外提示 |
| 家族上限 | 24 个会话，超出 `/trees` 报 `会话家族过大（<N> 个会话），暂无法显示。`；`/tree` 不拦截但行号来源不可用 |

## 3. 决策表

| # | 问题 | 决策 | 理由 |
|---|---|---|---|
| 1 | 能力探测的形状 | 运行时函数探测 `forkHostCapable()`：① 当前活动会话 `session.readonlyView()` 的返回值上 `fork` 是函数；② `ctx.agents.createFromData` 是函数；③ `ctx.get('sessionData')` 的返回值上 `open` 是函数。在 controller 的 `rewind()`/`forkSession()`/`treeRewind()` 顶部（noSession 守卫之后、参数/running 校验之前）调用，不做缓存 | 三者同一版本到达（npm 实测 0.2.3-alpha.4），探测「实际要调的成员」而非版本号最稳；一次探测覆盖三条命令，比分命令探测少分支。不缓存：探测是三个同步 `typeof` 检查，缓存反而引入失效问题。两点设计注记：③ 实际仅 `/tree` 需要（`/rewind`、`/fork` 的源是 live `readonlyView()`）——为「一次探测覆盖三条命令」而对 rewind/fork **有意收严**；核心 array data 的 `fork` 方法**存在但调用即抛 `SESSION_DATA_SERVICE_UNAVAILABLE`**（`dsh-session-data/src/data-array.ts`：array data 不实现 fork），① 的 typeof 挡不住它，真实 profile 里靠 ③ 组合挡住——这是有意设计，不是可修的 bug |
| 2 | 升级错误结果码 | results.ts 新码 `UPGRADE_REQUIRED: 'upgrade-required'`（构造函数 `upgradeRequired()`）+ texts.ts 新常量 `UPGRADE_REQUIRED`；`replyBranchResult`（rewind/tree）与 fork handler 的 switch 各加一个 case | 现有码无一表达「宿主能力缺失」（`unavailable` 是 preset 专用、`create-failed` 要求 reason）。沿用「controller 出结构化码、input 出文案」的分工 |
| 3 | 源数据获取路径 | 当前会话：live 一次读——`session.readEvents()`，缺失时 gated 回退 `session.snapshotEvents()`（deprecated 例外，仅 < 0.2.3-alpha.4 宿主可达）+ `session.readonlyView()` 留作 fork 源；其它家族成员：`ctx.sessionData.open(id, { mode: 'read' })` **一次打开**，`data.readEvents()` 喂 family 渲染、`data` 本身留作 `/tree` 回退的 fork 源；`sessionData` 缺失（旧宿主）时回退 `readPersistedSession`（渲染够用，fork 已被决策 1 拦截） | 一次打开同时满足渲染 + fork，避免「family 枚举 persistence 读一遍、回退时 sessionData 再开一遍」的双读；`readPersistedSession` 反正要为 `/sessions` 名称保留，回退只是复用。家族超限不 open（保持现有预算）。gated 回退保证旧宿主上 `/rewind` 列表与 `/trees` 的 live 部分照常（规格「查看不受影响」成立） |
| 4 | live/persistence 口径统一进 family.ts | 不统一「口径」只统一「形状」：controller 把两种来源都归一为 `readonly FamilyEvent[]`（`toFamilyEvents` 校验 seq = 下标）+ 每会话一个 `cut`（`inheritedEventCount`），喂给 family.ts 纯函数。`persistedEventCount` 不进 family.ts：切口合法性（0.4 起 `at ≥ persistedEventCount` 拒绝）是宿主在 `data.fork` 时的合同，dsh-imi 不预检 | 读开数据的内存修复 closer 只影响崩溃尾的 a 行（§6），按失败接受；把 `persistedEventCount` 塞进纯函数输入是为一个不可达分支加参数，过度设计 |
| 5 | family.ts 切口函数改造 | 删 `turnBoundary`/`rewindTarget`/`fullCopyTarget`/`buildSeed`/`RewindTarget`；新增 `userCutAt(events, seq): number`（两段式锚定）与 `assistantCutAt(events, seq): number`（前向 `step/end`），都返回 fork 的 `at`（含边界），`-1` = 不可回退；`/fork` 的 `at` 由 controller 直接取 `events.length - 1` | seed 构造与开轮闭合（合成 `turn/end{forked}`、错误工具结果）整体由宿主 `buildForkSeed` + `openTurnClosers` 接管（research §2 的表就是宿主行为）；切口计算保持纯函数、零 DSH import |
| 6 | u 行锚定扫描的起点 | 从 u 行消息事件自身向上扫（等价于研究文档的「从 `step/start` 向上」） | `step/start` 与 `user/message` 之间只会出现 `system/message`、runtime-context 注入与执行期间新到的**入队** splice，没有领取型事件（领取只发生在 preStep，先于 `step/start`，`agent.ts` 的 `turn()` 里 `preStep` 先于 `append('step/start')`）；少一次「先定位 step/start」的回扫 |
| 7 | 树模型数据结构 | `TreeModel` 加 `display: readonly TreeDisplayEntry[]`（u/a/c 渲染序）；`rows`（u/a）保持 `rows[i].line === i` 不变；`TreeDisplayEntry = TreeRowView | TreeCompactionView`，压缩行带 `followLine`（§5.1） | 寻址、窗口解析、`/tree` 寻址零改动；显示与寻址分列是需求「行号只覆盖 u/a」的直接表达 |
| 8 | 压缩行窗口跟随 | 每个压缩行在构造时算好 `followLine` = 同会话链上**其后第一个 u/a 节点**的行号，没有后继取**其前最后一个 u/a 节点**的行号；两者皆无则不进 `display`（不可见）。渲染期一个比较：`followLine` 在窗口内则显示 | 一字段 + 一次比较，是「随其后紧邻的自有行显示或隐藏」的最简实现；不引入「窗口裁剪两次扫」之类的机制 |
| 9 | 分支创建路径统一或分立 | 提取**一个**共用宿主调用段 `createChildViaFork({ source, childId, at, meta, agentOptions, setup })`（`data.fork` + `createFromData`）；`executeBranchCreate`（rewind/tree：create 前置 + 同步切换段 + attach）与 `forkSession`（快照：立即 dispose、不切换、不动 cwd/MRU）保持分立 | 共用的是「宿主两层调用 + 失败面」；两边的后续编排语义不同（切换 vs 快照），强行合并成一个带 flag 的函数反而复杂 |
| 10 | fork meta | `{ parentSession: <来源会话 id>, ...(agentPreset !== undefined ? { agentPreset } : {}) }`；**不传 cwd**，由 fork 默认继承源数据 `header.cwd`（`buildForkCreation` 合同）；不传 `origin`/`delegationDepth`（分支与普通会话无区别，definitions「明确不做」） | 消费面已有回退链（`state.cwd = header.cwd ?? sourceCwd`、`displayCwd` 的 workingDirectory 回退），源 header 缺 cwd 时无需覆盖钩子 |
| 11 | setup/agentOptions 拼装 | 沿现状：`agentOptions` = `liveRouteOptions()`（当前会话路由，effort 经 `effectiveEffort` 校验）?? `buildAgentOptions(state.settings)`；rewind/tree 的 setup = 钉路由（`agent.model.select`）→ `agent.inbox.clear()` → 挂 preset（`presetSetup`）；`/fork` 的 setup 只有 preset（不清 inbox——副本保留待领取输入；不重钉路由——整条日志已复制、路由记录无漂移） | 与本轮定稿第 4/5 条及现状逐字对齐 |
| 12 | a 行预览的计算位置 | `buildTree` 的自有行构造处：`preview = previewOf(fullText) || previewOf(toolNames.join('、'))`；`toolNames` 取 `assistant/message` 的 `data.message.content` 里 `type === 'tool-call'` 块的 `name`（按序、重复保留）；两者皆空 → `''`，渲染层落 `labels.noBody` | 预览是树模型的一部分（与行一起算好），渲染层只负责回退 `（无正文）`；`/rewind` 列表预览不动（u 行无工具摘要） |
| 13 | 压缩行的判定 | 每个 `event.seq > cut` 的 `compaction/summary` 事件一行；预览 `previewOf(textOfMessage(data.summary))`（`summary` 是 `ContentBlock[]`，同 text 块拼接口径） | 失败压缩（`compaction/end{error}`）没有 summary；`compaction/prune` 无 summary；research「同一 compactionId 最多一条 summary」——消费端无需去重状态，一个事件一行即「每次成功压缩一行」 |
| 14 | 其它 deprecated 依赖 | `machine.ts currentCtx` 删除 `sessionProjections.snapshot()` 回退（`host.ts` 的 `SessionProjectionsService.snapshot?` 成员同删）：`getProjections` 缺失时直接走 `tokenMeter`/`lastUsage` 回退链 | `snapshot` 在两版源码里都标 `@deprecated Use getProjections`；目标两版（0.3.0-rc.3、0.4.0-alpha.1）都有 `getProjections`，删除后行为不变。旧宿主 live 读的 `snapshotEvents` gated 回退是唯一 deprecated 例外（§9.1 定案，AGENTS.md 原则 4）；`sessionProjections.snapshot` 不做同款回退——它有 tokenMeter/lastUsage 的功能等价回退链，且两版目标宿主都有 `getProjections` |
| 15 | 探测与校验的次序 | controller 内：`noSession` → `upgradeRequired` 探测 → 参数（notFound）→ `isRunning` → 读取 → 寻址 → 切口 → 创建 | 探测是同步零 IO，先于参数校验让旧宿主上「序号越界」也回升级错误（同一根因一条文案）；input 层的 running/压缩 gate 本来就先于 controller |
| 16 | 两步失败窗口 | `data.fork()` resolve 即写存储（persistence 收到完整子日志），随后 `createFromData` 失败留下孤儿子会话：接受、不清理，映射 `create-failed` | 需求已定（research §8.2：宿主自己的命令同样留 TODO）；清理需要识别「孤儿」的启发式，属可靠性扩展，不做 |

## 4. 数据流

```text
/rewind <n>
  → input 层 gate（running/压缩）→ parseIndexToken
  → controller.rewind(n)
        noSession → upgradeRequired（探测）→ notFound(参数) → running
        → readLiveSource('rewind')              live：readEvents()（缺失 gated 回退 snapshotEvents）+ readonlyView()
              失败 → create-failed
        → rewindCandidates(events)              family.ts：预过滤 userCutAt < 0
        → items[n] 越界 → notFound
        → at = userCutAt(events, candidate.seq)   < 0 → first-message（防御，预过滤后不可达）
        → executeBranchCreate({ source(live view), at, preset, receipt:'message', restoreText })
              liveRouteOptions → isRunning 复核 → presetOptionsFor → isRunning 复核
              → createChildViaFork：view.fork(childId, { at, meta:{parentSession, agentPreset?} })
                    → ctx.agents.createFromData(child, { mode:'create', agentOptions, setup })
                    setup：钉路由 → inbox.clear → 挂 preset
              失败 → create-failed（保留当前会话）
              → 同步切换段（reset → cancel）→ dispose 旧 → attach 新
              → permissionPresets.set（窗口 preset）→ state.cwd/mru → ok
  → replyBranchResult：回执 + 输入框编辑气泡（raw）

/fork
  → controller.forkSession()
        noSession → upgradeRequired → running
        → readLiveSource('fork') → 失败 create-failed
        → at = events.length - 1（空日志 → 宿主 fork 抛 INVALID_BOUNDARY → 分叉失败：<原因>。）
        → 路由/preset 段（同上）→ createChildViaFork（setup 只挂 preset，不 clear）
        → handle.dispose()（立即释放；不切换、不动 cwd/MRU）→ ok({ id: childId })

/trees
  → controller.treeList()                     无能力探测（查看不受影响）
        noSession → readLiveSource('treeList') → 失败 error
        → loadFamilyTree(live)
              sessionPersistence.list() → members → computeFamily
              !tooLarge → 每个非当前成员 openMemberData(id)：
                    sessionData.open(id, { mode:'read' }) 一次打开
                    → data.readEvents() → FamilyEvent[]（渲染）
                    → data 留在 dataById（fork 源；/tree 用）
                    sessionData 缺失（旧宿主）→ readPersistedSession（渲染，dataById 无该成员）
              tooLarge → 不 open（预算保持）
        → tooLarge → family-too-large
        → buildTree（family.ts：u/a 行 + c 压缩行、followLine、display）
  → input 层 resolveTreeWindow → renderTreeText(model, window, TREE_LABELS) → reply(…, { fence: true })

/tree <行号>
  → controller.treeRewind(n)
        noSession → upgradeRequired → notFound(参数) → running
        → readLiveSource('treeRewind') → loadFamilyTree（同 /trees）
        → tooLarge → notFound（行号来源不可用）
        → model.rows[n]（undefined/line 不符 → notFound）
        → source = eventsById/dataById/headerOf(row.session)
        → at = row.kind === 'u' ? userCutAt : assistantCutAt（source events, row.seq）
              < 0 → first-message
        → executeBranchCreate（receipt 按 u/a；u 行带 restoreText）
```

## 5. 逐文件改动

### 5.1 `src/session/family.ts`

文件头注释改写：切口算法从「dsh-tui sessionTree.ts 逐行移植」改为「研究文档 §5 的锚定规则」；
删「seed 构造」字样。

**(1) 新增 data 视图与领取判定（模块私有）**：

```ts
/** agent/inbox/spliced 的 data 视图。 */
interface InboxSpliceData {
  removedCount?: unknown
  inserted?: unknown
  outcome?: unknown
}

/** compaction/summary 的 data 视图（summary: ContentBlock[]）。 */
interface CompactionSummaryData {
  summary?: unknown
}

/**
 * 领取型 splice（research §3）：inserted 为空数组、removedCount 为正数、无 outcome。
 * 入队（inserted 非空）与取消丢弃（outcome: 'canceled'）都不算。
 */
function isClaimEvent(event: FamilyEvent): boolean {
  if (event.type !== 'agent/inbox/spliced') return false
  const data = dataOf(event) as unknown as InboxSpliceData
  return Array.isArray(data.inserted) && data.inserted.length === 0
    && typeof data.removedCount === 'number' && data.removedCount > 0
    && data.outcome === undefined
}
```

**(2) 切口算法分节整体替换**（删 `turnBoundary`/`rewindTarget`/`RewindTarget`/`fullCopyTarget`/`buildSeed`）：

```ts
/**
 * u 行切口（research §5 两段式领取锚定扫描）：返回 fork 的 at（含边界），-1 = 切口为负（不可回退）。
 * 1) 从该消息事件向上找第一个领取型 agent/inbox/spliced——途中会跨过 step/start、
 *    pre-step 自动压缩（start/summary/checkpoint/end）、压缩 checkpoint user/message、
 *    step 执行期间新到的入队 splice、system/message 等非领取事件；
 * 2) 从该领取事件继续向上跳过整段相邻领取事件，停在第一个非领取事件上
 *    （正常是 turn/start 或 step/end；turn-stopping 窗口混入事件时是混入事件）；
 * 3) 停在 turn/start → at = seq - 1（丢整轮）；否则 at = seq（插话保留其前已完成的步骤）。
 * 扫到日志顶部没有非领取事件、或找不到领取事件 → -1。
 * 从消息自身起扫与研究文档「从 step/start 起」等价：领取只发生在 preStep（先于 step/start），
 * step/start 与 user/message 之间不会出现领取型事件。
 */
export function userCutAt(events: readonly FamilyEvent[], seq: number): number {
  let claim = -1
  for (let i = seq; i >= 0; i--) {
    if (isClaimEvent(events[i]!)) { claim = i; break }
  }
  if (claim < 0) return -1
  for (let i = claim - 1; i >= 0; i--) {
    const event = events[i]!
    if (isClaimEvent(event)) continue
    return event.type === 'turn/start' ? event.seq - 1 : event.seq
  }
  return -1
}

/**
 * a 行切口：该回复所在 step 的 step/end（含；同一步的工具调用与结果都保留）。
 * 从消息向前（seq 增大）找第一个 step/end——合法日志里它就是本步的结束；
 * 找不到（异常尾：开着的 step）回退日志末 seq，交由宿主 fork 校验/补闭合。
 */
export function assistantCutAt(events: readonly FamilyEvent[], seq: number): number {
  for (let i = seq + 1; i < events.length; i++) {
    if (events[i]!.type === 'step/end') return events[i]!.seq
  }
  return events.length - 1
}
```

**(3) 工具名摘要（模块私有）**：

```ts
/** assistant 消息 content 的 tool-call 块工具名（按调用顺序，重复保留）。 */
function toolNamesOf(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { type?: string }).type === 'tool-call') {
      const name = (block as { name?: unknown }).name
      if (typeof name === 'string' && name !== '') names.push(name)
    }
  }
  return names
}
```

**(4) `rewindCandidates` 的预过滤**：`if (turnBoundary(events, event.seq) < 0) continue` 改为
`if (userCutAt(events, event.seq) < 0) continue`（注释同步：切口为负 = 最小日志的本轮第一条消息）。

**(5) 树模型类型**：

```ts
/** 压缩行（/trees 专用）：不占行号、不可寻址；followLine = 跟随的自有行行号（窗口可见性）。 */
export interface TreeCompactionView {
  readonly kind: 'c'
  readonly depth: number
  readonly session: string
  readonly seq: number
  readonly preview: string
  readonly followLine: number
}

export type TreeDisplayEntry = TreeRowView | TreeCompactionView

export interface TreeModel {
  readonly currentId: string
  readonly count: number
  readonly rootId: string
  readonly rootCwd: string | null
  readonly totalRows: number
  readonly currentLine: number | null
  /** 可寻址行（u/a）：rows[i].line === i（/tree 寻址坐标）。 */
  readonly rows: readonly TreeRowView[]
  /** 渲染序显示项（u/a/c）；c 不占行号。 */
  readonly display: readonly TreeDisplayEntry[]
  /** 非根链的分支视图（sessionId → view）。 */
  readonly branches: ReadonlyMap<string, TreeBranchView>
}
```

**(6) `buildTree` 内部改造**（对外签名不变）：

- 每会话自有行 → 自有条目 `OwnEntry`：

```ts
type OwnEntry =
  | { kind: 'u' | 'a'; seq: number; preview: string; fullText: string }
  | { kind: 'c'; seq: number; preview: string }
```

  构造循环（`event.seq <= cut` 跳过保持）：
  - u 行：同现状（`previewOf(fullText)`）；
  - a 行：`preview = previewOf(fullText) || previewOf(toolNamesOf(data.message?.content).join('、'))`
    （两者皆空为 `''`，渲染层回退 `（无正文）`）；
  - **新增 c 行**：`event.type === 'compaction/summary'` →
    `preview = previewOf(textOfMessage((dataOf(event) as CompactionSummaryData).summary))`。
- `TreeNode` 的 `row` 字段改为 `entry: OwnEntry | null`（null = head 占位，同现状语义）；
  链构造、无行会话的 head 占位、fork 挂载、链深度、DFS 全部沿用（`node.row` 的读取点改读
  `node.entry`）。**两处判断只匹配 `kind === 'u' | 'a'` 的条目、排除 c 条目**——c 条目不是
  「已显示行」，不能作锚或 head 合成的依据；否则 `/fork` 的 cut 落在日志末、末尾恰是手动
  `/compact` 的 summary 时，`findAnchor` 会停在 c 条目上、`branch.anchorLine` 退化为 null、
  分支头丢「（从 #N 后分叉）」：
  - `findAnchor`：`node.entry !== null && node.entry.kind !== 'c' && node.entry.seq <= boundary`
    ——命中 c 条目时**继续向前**找最后一条 seq ≤ boundary 的 u/a 行；
  - head 合成：`first.entry !== null && first.entry.kind !== 'c'`——链首是 c 条目时不合成
    head（无锚分支挂到该 c 节点上，挂载位置与 head 等价）。
- DFS：u/a 节点赋 `line = rows.length` 并 push `rows`（同现状）；同时按访问序收集
  `(node, depth)` 到 `ordered` 列表。
- DFS 后一遍构造 `display`：`ordered` 里 u/a 节点 → `TreeRowView`（已建）；c 节点 →
  在**本会话链**（`chains.get(session)`）上向后找第一个 u/a 节点取其 `line` 作
  `followLine`，无后继取向前最后一个 u/a 节点的 `line`，两者皆无则**不进 display**。
  （会话自有节点在 DFS 序里连续——主干先于分支整段访问，链内前后查即显示序前后查。）
- `currentLine` 计算保持（最后一条 u/a 行），c 行不参与。

**(7) `renderTreeText` 改为遍历 `model.display`**：

```ts
export function renderTreeText(
  model: TreeModel,
  window: { start: number; end: number },
  labels: TreeLabels,
): string {
  const lines: string[] = [labels.header(model.count)]
  const rootCurrent = model.currentId === model.rootId
  lines.push(
    `    ${shortId(model.rootId)} · ${model.rootCwd ?? '--'}${rootCurrent ? ` ${labels.currentMark}` : ''}`,
  )
  const opened = new Set<string>()
  const openBranchOf = (entry: { session: string }): void => {
    const branch = model.branches.get(entry.session)
    if (branch === undefined || opened.has(entry.session)) return
    opened.add(entry.session)
    const indent = ' '.repeat(Math.max(4, 4 + 2 * branch.depth))
    const reference = branch.anchorLine !== null ? `（从 #${branch.anchorLine} 后分叉）` : ''
    lines.push(
      `${indent}${branch.last ? '└' : '├'} 分支 ${shortId(entry.session)}${reference}`
      + `${entry.session === model.currentId ? labels.currentMark : ''}`,
    )
  }
  for (const entry of model.display) {
    if (entry.kind === 'c') {
      // 压缩行：随其后（无后继随其前）紧邻的自有行；不占行号、不可寻址。
      if (entry.followLine < window.start || entry.followLine > window.end) continue
      openBranchOf(entry)
      lines.push(`${' '.repeat(6 + 2 * entry.depth)}   c ${entry.preview}`)
      continue
    }
    if (entry.line < window.start || entry.line > window.end) continue
    openBranchOf(entry)
    const preview = entry.preview !== '' ? entry.preview : labels.noBody
    lines.push(
      `${' '.repeat(6 + 2 * entry.depth)}${entry.line}  ${entry.kind} ${preview}`
      + `${entry.line === model.currentLine ? ` ${labels.cursor}` : ''}`,
    )
  }
  return lines.join('\n')
}
```

  与现状的差别：分支头在「该会话在窗口内的第一个显示项（含压缩行）」之前输出（分支的第一个显示项
  可能是 c 行——fork 子会话的自有事件可以从 pre-step 自动压缩开始）；c 行格式 = 行缩进 +
  3 空格（行号槽，对齐单行号位）+ `c ` + 预览。`（无正文）` 回退与 `◀`/`· 当前` 不变。

### 5.2 `src/host.ts`

**(1) `SessionRef`**：**保留** `snapshotEvents?(): unknown`（gated 回退用，注释改标
「deprecated 例外：仅 `readLiveSource` 的旧宿主回退调用」）；`events?: SessionEvent[]` 保留
（grep 确认 `src/presets/index.ts` 的 `sessionStarted` 是另一个消费者——`turnBoundaryOf` 缺失时
的 fake 回退路径；live 读不再用它）；新增：

```ts
  /** 完整日志（含继承前缀）的异步只读快照（宿主合同：范围在调用开始时冻结）。 */
  readEvents?(): Promise<readonly SessionEvent[]>
  /** fork 数据视图（宿主 ReadonlySessionData 的本地形状；live Session 与 read-open data 同形）。
   *  fork 能力（DSH ≥ 0.2.3-alpha.4）按方法存在性探测。 */
  readonlyView?(): unknown
```

  文件头与 `events` 的注释同步：live 快照改走 `readEvents()`，缺失时 gated 回退
  `snapshotEvents()`（deprecated 例外，仅 < 0.2.3-alpha.4 宿主可达）。

**(2) 新增 `SessionDataView` / `SessionDataServiceView`**（放 `SessionReadHandle` 附近）：

```ts
/** 宿主 ReadonlySessionData 的本地视图：live `readonlyView()` 与 `sessionData.open(id,{mode:'read'})`
 *  的返回同形。header 与 inheritedEventCount 用于家族成员；readEvents 喂 family；fork 是分叉源。 */
export interface SessionDataView {
  readonly header?: {
    id?: string
    cwd?: string
    parentSession?: string
    createdAt?: number
    origin?: string
    delegationDepth?: number
    agentPreset?: string
  }
  readonly inheritedEventCount?: number
  readEvents?(): Promise<readonly unknown[]>
  fork?(childId: string, options: { at: number; meta?: Record<string, unknown> }): Promise<unknown>
}

/** ctx.get('sessionData') 使用面（可选注入，同 /cua 的 configEditor 访问法）。 */
export interface SessionDataServiceView {
  open(id: string, options: { mode: 'read' }): Promise<unknown>
}
```

**(3) `AgentsService`** 新增：

```ts
  /** 宿主分叉接口上层（DSH ≥ 0.2.3-alpha.4）：data.fork 的返回交给它建 agent。
   *  0.3.0-rc.3 必填 mode:'create'；0.4.0-alpha.1 忽略但接受。 */
  createFromData?(data: unknown, options: {
    mode: 'create'
    agentOptions?: unknown
    setup?: unknown
  }): Promise<AgentHandle>
```

**(4) `SessionProjectionsService`**：删除 `snapshot?` 成员（决策 14）。

### 5.3 `src/session/results.ts`

`RESULT_CODES` 增加 `UPGRADE_REQUIRED: 'upgrade-required'`；联合类型增加
`| { code: 'upgrade-required' }`；新增构造函数：

```ts
/** /rewind <n>、/tree、/fork：宿主缺少会话分叉接口（data.fork + createFromData + sessionData）。 */
export function upgradeRequired(): SessionResult {
  return { code: RESULT_CODES.UPGRADE_REQUIRED }
}
```

### 5.4 `src/session/controller.ts`

**(1) 导入区**：`family.js` 的导入改为
`{ assistantCutAt, buildTree, clampRange, computeFamily, recordedPresetOf, rewindCandidates, userCutAt, type FamilyEvent, type FamilyMember, type SessionDataView, type TreeModel }`
（`buildSeed`/`fullCopyTarget`/`rewindTarget` 移除；`SessionDataView`/`SessionDataServiceView` 从
`../host.js` 导入）；`results.js` 导入增加 `upgradeRequired`。

**(2) 新增能力探测与 sessionData 访问**：

```ts
/** ctx.get('sessionData')（可选注入；/cua 的 configEditor 同法）。 */
function sessionDataOf(): SessionDataServiceView | undefined {
  return safe(() =>
    (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessionData')
      as SessionDataServiceView | undefined,
    undefined)
}

/** 宿主分叉接口（DSH ≥ 0.2.3-alpha.4）：live readonlyView().fork + agents.createFromData +
 *  sessionData.open 三者齐备。缺任一 → /rewind <n>、/tree、/fork 回 upgrade-required；
 *  /rewind 列表与 /trees 渲染不做此探测。 */
function forkHostCapable(): boolean {
  if (state.active === null) return false
  return safe(() => {
    const session = state.active!.agent.session as unknown as { readonlyView?: () => unknown }
    const view = typeof session.readonlyView === 'function'
      ? session.readonlyView() as SessionDataView | undefined
      : undefined
    return typeof view?.fork === 'function'
      && typeof ctx.agents.createFromData === 'function'
      && typeof sessionDataOf()?.open === 'function'
  }, false)
}
```

**(3) live 源读取（替换 `snapshotLiveEvents`，改异步）**：

```ts
/** live 源（含继承前缀）：readEvents()（非 deprecated 异步读）→ 缺失时 gated 回退 snapshotEvents()
 *  （deprecated 例外：AGENTS.md 原则 4 的「运行时探测 + 老接口替代」，仅 DSH < 0.2.3-alpha.4
 *  宿主可达；两版目标宿主都走新接口）+ readonlyView() 作 fork 数据源。读取失败抛错由调用方映射。 */
async function readLiveSource(label: string): Promise<{
  id: string
  events: FamilyEvent[]
  cut: number
  member: FamilyMember
  header: { agentPreset?: unknown } | undefined
  data: SessionDataView | undefined
}> {
  if (state.active === null) throw new Error(`${label}: no active session`)
  const id = currentSessionId()
  if (id === null) throw new Error(`${label}: no active session`)
  const agent = state.active.agent
  const session = agent.session as unknown as {
    readEvents?: () => Promise<readonly unknown[]>
    snapshotEvents?: () => unknown
    readonlyView?: () => unknown
  }
  // 读取链：readEvents()（新接口）→ snapshotEvents()（deprecated 例外，gated）。
  const raw = typeof session.readEvents === 'function'
    ? await session.readEvents()
    : safe(() => session.snapshotEvents?.(), undefined)
  if (!Array.isArray(raw)) throw new Error(`${label}: live session log unavailable`)
  const events = toFamilyEvents(raw, `${label}: live log`)
  const header = agent.session.header
  const data = typeof session.readonlyView === 'function'
    ? session.readonlyView() as SessionDataView | undefined
    : undefined
  return {
    id,
    events,
    cut: liveCutOf(agent),
    member: {
      id,
      // cwd 沿用现状 overlay 的 displayCwd() 口径（header → workingDirectory → state.cwd 回退链）：
      // 只取 header?.cwd 会在未物化/缺 cwd 时把根会话行 rootCwd 收窄成 '--'。
      cwd: displayCwd() ?? undefined,
      createdAt: header?.createdAt,
      parentSession: safeString(header?.parentSession) ?? undefined,
      origin: safeString(header?.origin) ?? undefined,
      delegationDepth: header?.delegationDepth,
      agentPreset: safeString(header?.agentPreset) ?? undefined,
    },
    header,
    data,
  }
}
```

  `toFamilyEvents` 与 `liveCutOf` 原样保留。调用点（`eventsOfRow` 的 live 分支、`listRewind`、
  `rewind`、`forkSession`、`treeList`、`treeRewind`）从同步 `snapshotLiveEvents(label)` 改
  `await readLiveSource(label)`（`eventsOfRow` 只取 `.events`）。

**(4) 家族成员一次打开（新增 `openMemberData`；`readPersistedSession` 原样保留）**：

```ts
/** 家族成员一次打开：sessionData 可用 → open('read')，readEvents 喂 family、返回的 data 留作
 *  /tree 的 fork 源（渲染与 fork 共用一次打开）；sessionData 缺失（旧宿主）→ readPersistedSession
 *  回退（渲染够用；fork 已被 forkHostCapable 拦截）。open 的读开数据是 open 时的快照、
 *  不持句柄，无需 close。失败抛错由调用方映射。 */
async function openMemberData(id: string): Promise<{
  events: FamilyEvent[]
  cut: number
  member: FamilyMember
  data: SessionDataView | undefined
}> {
  const sessionData = sessionDataOf()
  if (sessionData !== undefined && typeof sessionData.open === 'function') {
    const data = await sessionData.open(id, { mode: 'read' }) as SessionDataView
    const raw = typeof data.readEvents === 'function' ? await data.readEvents() : undefined
    if (!Array.isArray(raw)) throw new Error(`session "${id}" log unavailable`)
    const header = data.header
    const cut = typeof data.inheritedEventCount === 'number'
      && Number.isSafeInteger(data.inheritedEventCount) && data.inheritedEventCount >= 0
      ? data.inheritedEventCount : 0
    return {
      events: toFamilyEvents(raw, `session "${id}" log`),
      cut,
      member: {
        id,
        cwd: safeString(header?.cwd) ?? undefined,
        createdAt: header?.createdAt,
        parentSession: safeString(header?.parentSession) ?? undefined,
        origin: safeString(header?.origin) ?? undefined,
        delegationDepth: header?.delegationDepth,
        agentPreset: safeString(header?.agentPreset) ?? undefined,
      },
      data,
    }
  }
  const loaded = await readPersistedSession(id)
  return { events: loaded.events, cut: loaded.cut, member: loaded.member, data: undefined }
}
```

**(5) `FamilyLoad`/`loadFamilyTree`**：签名改 `loadFamilyTree(live: Awaited<ReturnType<typeof readLiveSource>>)`；
新增 `dataById: Map<string, SessionDataView | undefined>`（当前成员放 `live.data`）；成员循环里
`readPersistedSession(id)` 改 `openMemberData(id)`；「当前会话 overlay live header」一段改用
`live.member`（字段同构）；`!family.tooLarge` 预算保持。`headerOf` 语义不变（当前会话仍是
`state.active.agent.session.header`，成员来自各自 header）。

**(6) 共用宿主调用段 `createChildViaFork`（新增）**：

```ts
/**
 * 新分支的宿主两层调用（rewind/tree/fork 共用）：data.fork（resolve 即写存储）→
 * createFromData（mode:'create' 统一两版；0.4 忽略但接受）。失败抛错由调用方映射
 * create-failed——两步失败窗口（孤儿子会话）按需求接受，不做清理。
 */
async function createChildViaFork(args: {
  source: SessionDataView
  childId: string
  at: number
  meta: { parentSession: string; agentPreset?: string }
  agentOptions: Record<string, unknown>
  setup?: (agentCtx: unknown, agentView: unknown) => Promise<void> | void
}): Promise<AgentHandle> {
  const child = await args.source.fork!(args.childId, { at: args.at, meta: { ...args.meta } })
  return await ctx.agents.createFromData!(child, {
    mode: 'create',
    agentOptions: args.agentOptions,
    ...(args.setup !== undefined ? { setup: args.setup } : {}),
  })
}
```

**(7) `executeBranchCreate` 重写**（切换段之后与现状逐行相同）：

```ts
/**
 * rewind/tree 的执行序（与 /resume 的差别：create 前置）：路由/preset → 复核 running →
 * 宿主 fork + createFromData（失败保留旧会话，需求红线）→ 同步切换段（reset → cancel →
 * 释放）→ attach 新 → cwd/mru。旧会话 dispose 失败仅 warn（同现状）。
 */
async function executeBranchCreate(args: {
  source: { id: string; data: SessionDataView }
  at: number
  sourceCwd: string
  presetId: string | undefined
  receipt: 'message' | 'reply'
  restoreText: string | undefined
}): Promise<SessionResult> {
  const route = await liveRouteOptions()
  const agentOptions = route !== null ? route : await buildAgentOptions(state.settings)
  if (isRunning()) return running()
  const presetOptions = await presetOptionsFor(args.presetId)
  if (isRunning()) return running()
  const presetSetup = typeof presetOptions.setup === 'function'
    ? presetOptions.setup as (agentCtx: unknown, agent: unknown) => Promise<void> | void
    : undefined

  const childId = randomUUID()
  const setup = async (agentCtx: unknown, agentView: unknown): Promise<void> => {
    const agent = agentView as Agent
    // 1) 钉当前会话的模型路由：继承前缀里的 model 记录可能早于切口。
    if (route !== null) {
      try {
        agent.model.select(route)
      } catch (error_) {
        warn(`dsh-imi: re-pin route on branch failed: ${reasonOf(error_)}`)
      }
    }
    // 2) rewind 语义：清掉继承 inbox fold 恢复的 pending 输入（/fork 不走这里）。
    try {
      ;(agent as { inbox?: { clear?: () => void } }).inbox?.clear?.()
    } catch (error_) {
      warn(`dsh-imi: clear branch inbox failed: ${reasonOf(error_)}`)
    }
    // 3) 挂来源会话的 preset。
    if (presetSetup !== undefined) await presetSetup(agentCtx, agentView)
  }

  let handle: AgentHandle
  try {
    handle = await createChildViaFork({
      source: args.source.data,
      childId,
      at: args.at,
      meta: {
        parentSession: args.source.id,
        ...(presetOptions.agentPreset !== undefined ? { agentPreset: presetOptions.agentPreset as string } : {}),
      },
      agentOptions,
      setup,
    })
  } catch (error_) {
    warn(`dsh-imi: create branch session failed: ${reasonOf(error_)}`)
    return createFailed(reasonOf(error_))
  }

  // —— 以下与现状完全相同：同步切换段 → attach → permission → cwd/mru → ok
  const active = state.active
  if (active !== null) {
    switchSyncSegment(active.agent)
    state.active = null
    await disposeActive(active)
  }
  try {
    output.attachMainAgent(handle.agent)
  } catch (error_) {
    warn(`dsh-imi: attach branch agent failed: ${reasonOf(error_)}`)
    try { await handle.dispose?.() } catch (disposeError) {
      warn(`dsh-imi: dispose branch agent failed: ${reasonOf(disposeError)}`)
    }
    state.active = null
    return createFailed(reasonOf(error_))
  }
  if (state.settings.permission) {
    try {
      ctx.permissionPresets.set(handle.agent.session, state.settings.permission)
    } catch (error_) {
      warn(`dsh-imi: seed permission failed: ${reasonOf(error_)}`)
    }
  }
  const newId = safe(() => safeString(handle.agent.id) ?? safeString(handle.agent.session?.id), null) ?? childId
  state.active = { id: newId, handle, agent: handle.agent }
  state.cwd = safeString(safe(() => handle.agent.session.header.cwd, null)) ?? args.sourceCwd
  await mru.touch(newId).catch(() => {})
  return ok({
    id: newId,
    receipt: args.receipt,
    ...(args.restoreText !== undefined ? { restoreText: args.restoreText } : {}),
  })
}
```

**(8) `rewind` / `forkSession` / `treeList` / `treeRewind`**（骨架见 §4；要点）：

- `rewind`：`noSession` → `if (!forkHostCapable()) return upgradeRequired()` → 参数/running 守卫 →
  `readLiveSource('rewind')`（失败 `createFailed`）→ `rewindCandidates` → `notFound` →
  `at = userCutAt(events, candidate.seq)`（`< 0` 回 `firstMessage`，预过滤后防御）→
  `executeBranchCreate({ source: { id: sourceId, data: live.data }, at,
  sourceCwd: displayCwd() ?? state.cwd, presetId: recordedPresetOf(live.header, live.events),
  receipt: 'message', restoreText: candidate.fullText !== '' ? candidate.fullText : undefined })`。
- `forkSession`：`noSession` → `upgradeRequired` → `running` → `readLiveSource('fork')` →
  路由/preset 段（同 executeBranchCreate 前段）→ `createChildViaFork({ source: live.data, childId,
  at: live.events.length - 1, meta: { parentSession: sourceId, ...(agentPreset) }, agentOptions,
  ...(presetSetup !== undefined ? { setup: presetSetup } : {}) })`（失败 `createFailed`）→
  `handle.dispose()`（失败 warn）→ `ok({ id: childId })`。快照语义不变：不切换、不动 cwd、不 touch MRU。
  空日志时 `at = -1` → 宿主 fork 抛 `INVALID_BOUNDARY` → `分叉失败：<原因>。`（§6）。
- `treeList`：`noSession` → `readLiveSource('treeList')`（失败 `error`）→ `loadFamilyTree(live)`
  （失败 `error`）→ `tooLarge` → `buildTreeOf`。**无能力探测**。
- `treeRewind`：`noSession` → `upgradeRequired` → 参数/running → `readLiveSource('treeRewind')`
  （失败 `createFailed`）→ `loadFamilyTree`（失败 `createFailed`）→ `tooLarge → notFound` →
  `model.rows[lineNo]` 寻址（同现状）→
  `at = row.kind === 'u' ? userCutAt(sourceEvents, row.seq) : assistantCutAt(sourceEvents, row.seq)`
  （`< 0 → firstMessage`）→ `executeBranchCreate`（source = `{ id: row.session, data: dataById.get(row.session) }`，
  `data` 缺失 → `createFailed(CREATE_FAILED)` 防御；`sourceCwd`/`presetId`（`recordedPresetOf(load.headerOf(row.session), sourceEvents)`）/
  `receipt`/`restoreText` 与现状逐字段相同——`sourceCwd` 当前会话取 `displayCwd() ?? state.cwd`，
  其它分支取 `safeString(load.memberOf(row.session)?.cwd) ?? state.cwd`）。

### 5.5 `src/output/machine.ts`

`currentCtx`：删除 `sessionProjections.snapshot` 分支（决策 14）：

```ts
  // getProjections 是唯一投影来源（snapshot 已 deprecated，回退删除）；
  // 缺失 → undefined，走 tokenMeter / lastUsage fallback。
  const view = read(() => {
    const projections = ctx.sessionProjections
    if (typeof projections.getProjections === 'function') {
      return projections.getProjections(mainAgent.session, ['contextPressure'])
    }
    return undefined
  })?.values?.contextPressure
```

### 5.6 `src/input/texts.ts`、`src/input/commands.ts`

**texts.ts**（rewind/fork/tree 分节）：

```ts
export const UPGRADE_REQUIRED = '[错误] 请升级 DSH 后使用该命令。'
```

**commands.ts**：

- `replyBranchResult` 的 switch 增加：

```ts
      case 'upgrade-required':
        reply(T.UPGRADE_REQUIRED)
        return
```

- `fork` handler 的 switch 同样增加 `case 'upgrade-required': reply(T.UPGRADE_REQUIRED); return`。
- `trees` handler、`rewind` 列表路径零改动（`TreeModel.display` 由 `renderTreeText` 消费，
  handler 只用 `currentLine`/`totalRows`）。

### 5.7 文档

| 文件 | 改动 |
|---|---|
| `CHANGELOG.md` Unreleased | **变更**：① `/rewind <n>`、`/tree`、`/fork` 创建新分支改走 DSH 宿主分叉接口（`data.fork` + `agents.createFromData`），宿主缺少该接口（如 0.2.2-rc.5）时这三条执行命令回 `[错误] 请升级 DSH 后使用该命令。`，`/rewind` 列表与 `/trees` 查看不受影响。② u 行切口改按「消息被领取之前」锚定（插话回退保留其前已完成的步骤，本轮第一条丢整轮）；a 行切口 = 所在步骤的 `step/end`（保留整步的工具调用与结果）。③ `/trees` 新增压缩行：每次成功压缩一行、不占行号、不可回退，预览取摘要首个非空行，窗口随其后（无后继随其前）紧邻的自有行；a 行无正文时预览改工具名摘要（按调用顺序「、」连接）。**内部**：live 日志读取改 `Session.readEvents()`、删除 `sessionProjections.snapshot()` deprecated 回退；加本设计链接 |
| `README.md` / `README.en.md` | 「环境」一节（宿主版本支持声明，L60 附近）补一条 per-command 注记（`/pending` 的注记同款先例）：`/rewind <n>`、`/tree`、`/fork` 的分支创建依赖宿主分叉接口（`data.fork` + `agents.createFromData`），DSH 0.2.3-alpha.4 起提供，缺失时回 `[错误] 请升级 DSH 后使用该命令。`（`/rewind` 列表与 `/trees` 查看不依赖）；顺带说明现实现（自拼 seed 的低层路径）在 DSH ≥ 0.3.0-rc.4 上本就不可用（research §8.1），本变更是修复而非收窄 |
| `docs/impl/trees-and-zero-based-numbering.md` | 文首加一句：切口算法与 a 行预览已被 [fork-api-and-tree-cuts](fork-api-and-tree-cuts.md) 取代；编号/窗口/代码块部分仍有效 |

## 6. 边界与异常

| 场景 | 行为 |
|---|---|
| 宿主缺分叉接口（≤ 0.2.3-alpha.3，如 0.2.2-rc.5）+ `/rewind <n>` / `/tree` / `/fork` | `[错误] 请升级 DSH 后使用该命令。`（探测先于参数/running/读取） |
| 同上 + `/rewind`（列表） | live 读 gated 回退 `snapshotEvents`（旧宿主上存在）→ 列表照常（规格「查看不受影响」成立；§9.1 定案 B） |
| 同上 + `/trees` | 成员渲染走 `readPersistedSession` 回退 + live 部分 gated 回退 → 渲染照常 |
| a 行落在读开数据的内存修复 closer 上（崩溃会话的最后一步，`assistantCutAt` 前向扫到合成 `step/end`，0.4 起 `at ≥ persistedEventCount` 拒绝） | `data.fork` 抛 `INVALID_BOUNDARY` → `回退失败：<原因>。`（0.3.0-rc.3 截断共享前缀、可成功）。正常路径不可达（`/tree` 限 idle、live 会话轮已闭合；读开成员的崩溃尾只有从未 resume 过才出现），按异常从简接受 |
| `createFromData` 失败（`data.fork` 已 resolve） | 孤儿子会话留存（存储里多一条可 resume 的分支），不清理；回 `回退失败/分叉失败：<原因>。`（决策 16） |
| `/fork` 空日志（`at = -1`） | 宿主 fork 抛 `INVALID_BOUNDARY` → `分叉失败：<原因>。`（现状是「无 seed 的普通 create」，行为收窄；会话由首条消息创建、空日志几乎不可达，接受） |
| u 行扫描找不到领取事件 / 扫到日志顶 | `userCutAt = -1`：`/rewind` 列表预过滤不列出；`/tree` 回 `不能回退到第一条消息之前。` |
| turn-stopping 窗口混入事件（`workspace/changes`、迟到的入队）落在边界与领取簇之间 | 锚定停在混入事件，切点比理想边界多含几条模型不可见事件（research §3/§5 的既知偏差，接受；入队复活的 pending 由 setup `inbox.clear` 清掉） |
| 多条消息同一 step 被一次领取 | 回退任一条都切到同一领取边界（整步一起丢，符合「该消息及其所在步骤丢弃」） |
| live 读取期间事件追加（idle 竞态） | `at` 仍是已存在事件（日志只增不改写），子分支不含最新事件，接受 |
| `sessionData.open` 失败（corrupt → `SESSION_DATA_CORRUPT`、服务过期 → `SESSION_DATA_SERVICE_UNAVAILABLE`） | `treeList` 回 `[错误] 命令执行失败。`；`treeRewind` 回 `回退失败：<原因>。`（不区分具体原因） |
| 压缩行所在会话没有任何自有行 | 不进 `display`（不可见），不占行号 |
| 分支的第一个显示项是压缩行 | 分支头在该压缩行之前输出（决策 7/8 的自然结果） |
| markdown 下的 `/trees` | 树文本（含 c 行）整体仍进 `text` 代码块；错误/用法回复不进代码块 |

## 7. 测试计划

开发阶段依次 `npm run build`、`npm test`、`npm run test:l4`（本机真实 DSH 0.3.0-rc.3）。
单测的 fake 宿主按 §7.1 的合同更新；验收假宿主补「旧版无接口」变体。

### 7.1 单元测试（`tests/`）

**fake 宿主合同（`tests/session-helpers.ts`、`tests/session-rewind.test.ts` 的 makeEnv）**

- fake session（`RewindSession`/acceptance 的 `createFakeSession`）：**新宿主形态**提供
  `readEvents(): Promise<Event[]>`（返回副本）；新增
  `readonlyView(): { header; inheritedEventCount; readEvents; fork }`，其中 `fork(childId, { at, meta })`
  的假实现复刻宿主 `buildForkSeed` 形状：`events.slice(0, at + 1)` + `session/end-seed{inherited:true}`
  +（前缀停在开轮内时）合成 `step/end`/`turn/end{reason:'forked'}`，返回带
  `{ header: { id: childId, createdAt: 递增, cwd: meta.cwd ?? 源 cwd, parentSession, agentPreset },
  inheritedEventCount: at + 1, readEvents, events }` 的子数据视图。
  `at` 越界（≥ events.length，含空日志的 -1）或 `events[at].seq !== at` 时抛
  `INVALID_BOUNDARY`（宿主 `buildForkCreation` 同款合同，驱动 §6 的 `/fork` 空日志用例）。
- fake `ctx.agents`：`create`（首会话用，保留）之外新增
  `createFromData(data, { mode, agentOptions, setup })`：按 data 视图（events 快照、
  inheritedEventCount、header meta）构造 `FakeAgent` 并跑 `setup`；记录调用参数供断言。
- fake `ctx`：新增 `get(name)`（返回 fake `sessionData` 或 undefined）；fake `sessionData.open(id, {mode:'read'})`
  从 persisted Map 构造只读数据视图（events/cut/header + readEvents + fork）。
- 「旧宿主」变体（makeEnv 选项：fake ctx 的 `get` 缺失或返回 undefined、session 无
  `readonlyView`/`readEvents` 而提供 `snapshotEvents()`（旧宿主 live 读的 gated 回退路径）、
  agents 无 `createFromData`）：断言三条执行命令 `upgrade-required`，且 `/rewind` 列表照常
  （走 `snapshotEvents` 回退）。fake session 的 `events` 数组仍是 fake 自身的存储字段，
  不再是 live 读的回退合同。

| 文件 | 改动 |
|---|---|
| `tests/session-family.test.ts` | **删除** `turnBoundary`/`rewindTarget`/`fullCopyTarget`/`buildSeed` 的全部用例。**新增 `userCutAt`**：普通第一步（turn/start → claim → step/start → user）→ `turn/start.seq - 1`；插话（上一 `step/end` → claim → step/start → user）→ `step/end.seq`；pre-step 自动压缩夹在 claim 与 step/start 之间（start/summary/checkpoint/end 四事件）→ 仍锚到正确边界；双领取簇（next-step 清空 + next-turn 取一条相邻两条 splice）→ 停在簇上方第一个非领取事件；turn-stopping 混入（`workspace/changes` 与一条入队 splice 落在边界与簇之间）→ 切点 = 混入事件 seq；最小日志 `[turn/start, claim, step/start, user]` → -1；真实宿主形状（首轮前有 agent-instructions/runtime-context 事件）→ ≥ 0；多消息同 step（一次领取两条）→ 两条同切口；无领取事件 → -1。**新增 `assistantCutAt`**：单步 → 该步 `step/end`；多步轮的第 1 步 → 第 1 个前向 `step/end`；其后有工具事件/结果 → 仍取本步 `step/end`；无后续 `step/end`（开步异常尾）→ 日志末 seq。**`rewindCandidates`**：预过滤用例改 `userCutAt` 口径（-1 不列出）。**`buildTree`/`renderTreeText`**：压缩行用例（`compaction/summary` 事件 → c 项：预览取 summary 首个非空行、超长截断；`compaction/prune` 与 `compaction/end{error}` 不产生行；c 在 cut 之下不显示）；**锚查找排除 c：fork cut 落在 `compaction/summary` 之后（boundary = summary 的 seq）→ 锚仍引用其前最后一个 u/a 行、`（从 #N 后分叉）` 不退化**；`rows` 不含 c、行号连续；a 行无正文有 tool-call 块 → 预览 `bash、read、read`（重复保留）；无正文无工具 → `（无正文）`；c 的 `followLine`（后继自有行/末尾随前驱/无自有行不进 display）；分支第一个显示项是 c 行时分支头在 c 之前；窗口（`/trees abs`）只含 c 的跟随行 → c 显示，跟随行出窗 → c 隐藏；c 行缩进 = 行缩进 + 3 空格槽 |
| `tests/session-rewind.test.ts` | makeEnv 按上面的 fake 合同改造；`create` 侦察改 `createFromData` 侦察（记录 `data`/`options`）+ live view 的 `fork` 侦察（记录 `childId`/`at`/`meta`）。断言重写：`rewind(0)` → fork 收到 `{ at = 领取边界, meta = { parentSession: 源 id, agentPreset: 'minimal' } }`；`createFromData` 收到 `{ mode: 'create', agentOptions, setup }`；setup 顺序 select → inbox.clear → preset mount（现状断言保留）；子会话 events = 前缀 + 标记（+ mid-turn 合成 turn/end）与 `inheritedEventCount = at + 1`；`treeRewind` 的 u/a 行切口按新锚定断言（含插话行保留前步、跨分支行）；`forkSession`：fork `at = events.length - 1`、setup 只挂 preset（无 clear）、dispose 一次、不切换、`ok({ id })`；**空日志 `/fork`**（events 为空 → at = -1 → fake fork 抛 `INVALID_BOUNDARY`）→ `create-failed`（§6 该行为目前零层覆盖，此用例补上）；失败路径：`fork` 抛错 / `createFromData` 抛错 → `create-failed`（后者断言孤儿子会话留存于 persisted——不做清理）；**能力探测**：旧宿主变体 → 三方法 `upgrade-required`、`listRewind`/`treeList` 不受影响（sessionData 回退路径）；`rewind` 越界序号在旧宿主 → `upgrade-required`（次序断言） |
| `tests/session-controller.test.ts` | live 名称读取改 `readEvents` fake 形状（「live 不可得」用例置 `readEvents`/`snapshotEvents` 两面皆不可用）；其余（窗口/名称/MRU）不变 |
| `tests/output-probes.test.ts` 等含 `currentCtx` 的用例 | `projectionsApi` 选项与「仅有 snapshot」分支删除：默认 fake 直接实现 `getProjections`（返回值形状不变，footer 断言不变）；新增「无 getProjections → tokenMeter/lastUsage 回退」的既有断言保留 |
| `tests/input-helpers.ts`、`tests/input-gate.test.ts`、`tests/input-texts.test.ts` | 假 controller 结果表加 `upgrade-required`；文案断言加 `[错误] 请升级 DSH 后使用该命令。`（rewind/tree/fork 三处映射） |

### 7.2 验收测试（`tests/acceptance/`，假宿主黑盒）

| 文件 | 改动 |
|---|---|
| `tests/helpers/golden-texts.ts` | 新增固定文案常量 `UPGRADE_REQUIRED_TEXT = '[错误] 请升级 DSH 后使用该命令。'`；验收用例引用它而非内联（验收纪律：新固定文案进 golden-texts） |
| `tests/helpers/acceptance-context.ts` | `createFakeSession`：新增 `readEvents`（异步副本）+ `readonlyView`（含假 fork，形状同 §7.1）；`snapshotEvents` 保留（旧宿主变体的 gated 回退路径用）；`createAgent` 从 seed 构造的会话同样带 view |
| `tests/helpers/acceptance-host.ts` | fake `ctx.agents` 加 `createFromData`（从 data 视图建 FakeAgent、跑 setup）；fake ctx 加 `get('sessionData')`（open 读 persisted Map → 只读数据视图）；`createWindowHost` 增 `hostShape: 'pre-fork'` 选项（剔除 readonlyView/readEvents/createFromData/sessionData、保留 snapshotEvents，模拟 ≤0.2.3-alpha.3 宿主） |
| `session-family.test.ts` | 现有用例按新合同改写（回执/切换/家族树断言保持）；**新增**：① 插话回退保留前步（hold + 插话 + 两步后 `/rewind 0` → 新分支历史含第一步、不含插话步）；② 压缩行（`/compact` 后 `/trees`：`c <摘要首行>` 出现在正确位置、行号连续、`/tree <行号>` 不受影响、窗口裁剪时 c 随跟随行）；③ a 行工具摘要预览（无正文 assistant 消息 → `bash、read`；纯媒体/空 → `（无正文）`）；④ **旧宿主变体**：`/rewind <n>`、`/tree`、`/fork` → `[错误] 请升级 DSH 后使用该命令。`；`/trees` 渲染照常（成员走 persistence 回退 + live 走 gated `snapshotEvents` 回退）；`/rewind` 列表照常（同款 gated 回退——与真实旧宿主行为一致） |
| 其它（`session-switch`、`sessions-window` 等） | live 读取合同联动（`readEvents`）；行为断言不变 |

### 7.3 L4（真实 DSH，`tests/l4/`）

| 文件 | 改动 |
|---|---|
| `tree-fork-rewind.test.ts` | 文件头注释更新（切口 = 领取锚定；真实宿主首轮 turn/start 前有内部上下文事件 → 第一条可回退）。现有 4 个用例断言基本保持——「回退轮首消息」与「a 行保留整步」在新旧切口下 `at` 相同（轮首 = `turn/start.seq - 1`；a 行 = 本步 `step/end`），历史断言不变；`inheritedEventCount` 断言改为 `at + 1`（fork 合同）。**新增用例**：① **插话保留前步**：`chat(hold(), text('step two'))` → 第一条消息 → 等 pending → 第二条（插话）→ 手动 respond 第一条为 `toolCall` → `[插话]` 后轮继续 → `/rewind 0`（插话消息）→ 新分支续聊的请求历史**含**第一条消息与其回复、**不含**插话与其后步骤（旧语义会丢整轮）；② **压缩行打印**：一轮后 `/compact`（`h.model.compaction(text('压缩摘要行'))`）→ 再一轮 → `/trees abs 0 -1` 断言 `c 压缩摘要行` 夹在正确行之间、行号连续不含 c；窗口（`/trees abs`）裁剪时 c 随跟随行显隐；`/tree <u 行号>` 寻址不受 c 影响；③ **a 行预览**：`chat({ parts: [toolCall('bash', { command: 'echo x', description: '…' })] }, text('done'))` → `/trees` 的该 a 行预览为 `bash`（无正文）；④ `/fork` 副本可 resume 且历史完整（现有用例保留） |
| `TEST-PLAN.md` | 对应条目同步（新增三组用例、切口语义一句话） |

L4 不测升级错误（真实宿主 0.3.0-rc.3 具备接口）；该路径由验收假宿主覆盖。

## 8. 不变量

1. **切口只经宿主 `data.fork`。** dsh-imi 不自构 seed、不合成 `turn/end{forked}` 或错误工具结果；
   切口合法性（含 0.4 的 `persistedEventCount` 边界）由宿主在 fork 时裁决。
2. **`rows[i].line === i`。** `/tree` 行号 = u/a 行下标；压缩行不占行号、不可寻址、不可回退；
   `totalRows`、`resolveTreeWindow`、`currentLine` 口径不变。
3. **一次打开。** 家族成员的渲染事件与 fork 数据来自同一次 `sessionData.open(id, { mode:'read' })`；
   当前会话的 live 事件与 fork 数据来自同一个 `readonlyView()`（事件读 `readEvents()`）；
   家族超限时不 open 任何成员日志。
4. **目标宿主路径 deprecated 零调用。** `snapshotEvents`/`eventAt`/`ownEvents`/
   `sessionProjections.snapshot` 不出现在 `src/` 的目标宿主路径；唯一 deprecated 例外 =
   `readLiveSource` 的 gated `snapshotEvents` 回退（`readEvents` 缺失才可达，即 DSH <
   0.2.3-alpha.4 的旧宿主；AGENTS.md 原则 4）。live 读唯一入口 `readLiveSource`。
5. **能力探测只 gate 执行。** `/rewind` 列表、`/trees` 渲染路径不做 `forkHostCapable` 探测，
   只做读取失败映射（`error`/`create-failed`）。
6. **依赖方向不变。** `input` → `session`；`family.ts` 零 DSH import、不碰 ctx、不做 IO；
   `sessionData` 经 `ctx.get` 可选注入，`inject` 列表不变。

## 9. 定案记录

1. **`readEvents` 去 deprecated 化 × 旧宿主的 `/rewind` 列表与 `/trees` live 部分——选 B
   （gated 回退，用户拍板）。** `Session.readEvents()` 自 DSH 0.2.3-alpha.4 才存在（npm 实测：
   0.2.2-rc.5 与 0.2.3-alpha.3 的 Session 只有 deprecated 的 `snapshotEvents()`/`eventAt()`/
   `ownEvents()`，无 `readEvents`、也无 `events` 属性；0.2.3-alpha.4 起 `readEvents` 与分叉
   接口一起到位）。规格要求宿主缺分叉接口时「`/rewind` 列表与 `/trees` 查看不受影响」，而
   ≤0.2.3-alpha.3 的宿主上没有非 deprecated 的 live 读路径。曾评估三个选项：A 接受旧宿主上
   这两项失败（弃）；B `readEvents` 缺失时回退 `snapshotEvents()`（**采纳**）；C 把升级提示
   扩大到列表与 `/trees`（弃）。定案 B 即仓库 AGENTS.md 原则 4 的直接应用：运行时探测
   `readEvents` 是否存在（不判断版本号），存在走新接口、缺失以老接口 `snapshotEvents` 替代。
   正文按 B 收口：回退点集中在 `readLiveSource` 一处，仅旧宿主可达（不变量 4）。
