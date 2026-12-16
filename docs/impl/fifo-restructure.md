# OutputFifo 结构化改造：A/B 迁移-定稿设计（最终方案）

> 状态：已定稿。行为规范：[完整块与输出顺序](../requirements/output-flow.md) 当前版；
> 本设计遵守仓库 [AGENTS.md](../../AGENTS.md) 三条设计原则（简单优雅自洽不过度设计 / 异常从简 / 公共代码·SOLID·单一职责）。
> 取代 [输出语义参考](output-semantics.md) 中与之冲突的小节（见其文首标注）；事件架构（队列/loop/send actor）零改动。

## 0. 目标与硬约束

- **目标**：FIFO 不存渲染文本，存结构化块数据；A/B 进入 FIFO 后、随后的 flush 前（或所属 step/turn 终结，先到者）**result 仍可回填**（B 并入对应 result、A 已有工具段回填）；**新 tool/call 只在 A 处于工具窗口时并入**（A 进入 FIFO 即截止，无论因窗口到期还是保序收入）；块文本在 flush 时定稿生成。动机：输出块顺序与事件到达顺序一致——FIFO 居留 A 并入的 call 会渲染在 A 的入队位置、越过更早入队的块（如 N），该形态被本设计禁止。
- **硬约束**：生效 interval == 0 时对外无可见变更。构造性证明：新旧 call 谓词的差异仅在「FIFO 居留未定稿的 A」状态上取值；不变量 13（生效 0 时任何事件处理结束时 FIFO 恒为空）保证该状态在生效 0 下不可见——A 一旦入 FIFO 在同一 handler 内即被 flush 定稿；已声明的竞态边界（deadline 已过、块尚未进入 FIFO 的间隙）两变体均发生在 A 尚在 window 时，两谓词同值。
- **设计拍板**（需求已定稿）：吸收范围仅同 turn/step；`/show-*` 生效时机 = 实现定义，本设计选择 §3.3 所述；B 收到 result 立即入 FIFO（0 间隔「结果到达即发」锚点）；乱序结果兜底保留。

## 1. 三方汇总决策记录

| 决策点 | 最终选择 | 来源与理由 |
|---|---|---|
| 容器结构 | 两段数组 `window[]` + `fifo[]` | 三方一致；单容器+标志方案被两方独立否决（前缀切分/跳过破坏发送序，比两数组复杂） |
| C/E/N/回合结束提示定稿 | **创建时渲染 + 空早退 + 条件 drain**（该路径代码零改动） | 空 C/N 若入 FIFO 会无条件触发保序 drain，0 间隔下改变 A/B 划分（A 提前 flush → 后续 call 建 B）；需求 carve-out：C/E/N/回合结束提示创建时判空 |
| A/B 定稿 | flush 时渲染（唯一渲染点） | 三方一致 |
| FIFO 项表示 | sealed 项 = `FifoItem {id, text, metrics}`；live 项 = 块引用 | metrics 在块上已冻结，live 项不存副本；判别用 `item.block` 字段显式存在性（防 `'text' in item` 陷阱） |
| deadline 门控 | **删除**（吸收不看时钟；窗口只由 timer 驱动） | 需求字面（result 回填截止 = flush / step 终结） |
| **call 并入域** | **仅 `window`**：A 入 FIFO 即截止 call 并入（覆盖 enterFifo/drainWindow 全部路径，成员资格即判据）；result 回填域不变（window/FIFO 均可，判 owner done） | 需求 §1「吸收截止」拆分——防 FIFO 居留 A 的 call 回插越过更早入队块；0 间隔结构性等价（FIFO 居留为零）；已评估否决的替代：入 FIFO 冻结 segments（需旁路对账表）、块上 callClosed 标志（第二事实源）、deadline 时钟门（破坏 §6 #15 已声明边界）、逐迁移点枚举截止（补丁清单，新增入队路径会漏） |
| 现行三条关闭路径 | ①call turn/step 不匹配关 A → 删（死路径：step/start 先行已迁移 A）；②③过期 result 关 owner+C → 删（需求取消） | ①为死路径；②③与 result 回填截止规则冲突 |
| B 收 result | 按容器分支：window 中 → 回填 + 先兜底迁移更早窗口块 + 迁移入 FIFO；已在 FIFO → **仅回填** | 防 FIFO 居留 B 重复入队 |
| step/end 警告 | **双容器扫描**：window 的 B 置 `unfinished` + 逐块迁移；FIFO 中的 B 仅置 `unfinished` | 只扫 window 会漏 FIFO 居留者 |
| hadB（idle 分支） | 只看 `window` | 两方一致（与现行 openBlocks 判定等价） |
| calls 登记 owner | `Map<callId, {name, block} \| null>`（块引用替代 ownerId 数字） | 路由直接判 `block.done`，免两容器查找 |
| 全空 flush | 返回 false（idle 分支的 D 语义不丢）；`clearSentTargets` 只收实际入发送链的块 id；空 A 走 `clearEmptyTarget` | idle 分支依赖 flush 返回 false ⟺ 未入队；空目标 A 不得误清原因 |
| pump / drain 约束 | pump 只 `flushFifo` 不动窗口；`drainWindow` 静默迁移（边界统一结算）；step/end 逐块 `enterFifo`（逐气泡） | 两条路径 pump 约束相反，须各自立测试锚点 |
| 模块划分 | 新增 `flush.ts` 定稿管道（窄视图注入，可独立单测；实现时若注入面过宽可并回 machine.ts） | 单一职责：定稿管道独立成文件 |
| 改动面 | 核心全在 machine.ts + flush.ts（新）+ blocks.ts 类型收窄；zero/fifo/render/calls/metrics 及 events/interactions/session/send-actor 零改动 | flushFifo 等机制原在 machine.ts，fifo.ts 仅 helpers |

## 2. 数据模型

### 2.1 块状态机

```text
A/B（可吸收块）：  born ──启动窗口──► window ──迁移──► queued ──flush──► done
                    │（toolSettleDelayMs=0 时无窗口段）│
                    └──────────── 直接 queued ────────┘
C/E/N/回合结束提示： born ──创建时渲染判空──► queued(sealed) ──flush──► done
任意块：            window/queued ──reset──► done（静默丢弃，不出文本）
```

| 状态 | 定义（容器成员资格 + done 标志导出） | 不变量 |
|---|---|---|
| `window` | 在 `window[]` 数组中 | 只含 A/B；每块恰一个待决 tick；**A 的 call 并入资格开启**（成员资格即判据）；result 回填资格与容器无关；任一时刻窗口块的创建时间晚于所有 FIFO 块（§3.2 结构推论） |
| `queued` | 在 `fifo[]` 中，`done === false` | B 可并入对应 result、A 已有工具段可回填（判 owner done 与 stepEnded，到 flush 或 step/turn 终结先到者）；**新 tool/call 不并入 FIFO 居留的 A**；sealed 项内容创建时已冻结；**位置入队时固定，回填只改内容** |
| `done` | 不在任何容器中 | 终态；不再渲染/修改；`calls` 登记仍可指向它（供迟到结果取工具名、路由判 C） |

删除的旧机制：`closed` 标志、`deadline` 时钟比对（吸收判定）、`FifoItem` 对 A/B 的覆盖、`finalize/close` 对 A/B 的封口仪式、`ownerId` 数字登记。「B 关闭连带更早 B」例外**保留**，改名为「B 因 result 迁移时先迁移更早的窗口块」（§3.2 规则 4）。

### 2.2 容器与数据结构

| 结构 | 类型 | 顺序语义 | 说明 |
|---|---|---|---|
| `window` | `Block[]` | append 序 = 创建序 | 工具窗口中的 A/B；每块一个 timer 句柄 |
| `fifo` | `Array<FifoItem \| Block>` | append 序 = 创建序 | sealed 项 `{id, text, metrics}`（emit 产物）；live 项 = 块引用 |
| `calls` | `Map<callId, {name, block} \| null>` | — | `null` = 问卷哨兵；idle/reset 清空，`turn/end` 不清（给迟到结果保留工具名） |
| 块体 | blocks.ts 现有形状 + `done: boolean` | — | `metrics` 创建时快照；A 的 `segments` 仅在 A 居留 window 时写入（call 并入窗口期），B 的 `result/unfinished` 是回填写入点 |

无优先级队列、无代数标记、无脏标志：两个数组 + 一个 Map + 一个布尔。

## 3. 关键机制

### 3.1 吸收路由（tool/call 与 tool/result，全同步）

**tool/call**：

1. `ask_user_question` → calls 登记哨兵 `null`，返回（不建段/不建 B）。
2. `stepEnded(turn, step)` → 非预期工具调用（实时旁路 WARNING；登记名供后续结果用）。
3. 在 `window` 中找 `kind==='assistant'` 且 turn/step 匹配的 A（**FIFO 居留的 A 不参与——A 入 FIFO 即截止 call 并入**，`findWindowAssistant` 查找域仅 window；文法下同 step 至多一个 A）。
4. 命中 → `A.segments.push(...)`；`calls.set(callId, {name, block: A})`——仅 window 命中（无 deadline 检查；deadline 已过、迁移 tick 未消费时 A 仍在 window，照常并入——需求 §3.3 已声明的竞态边界）。
5. 未命中 → 创建 B；`toolSettleDelayMs === 0` → 直接 `enterFifo(B)`；否则入 `window` 启动 tick。

**tool/result**：

1. 无 `callId` → 非预期结果（旁路）。
2. 问卷哨兵 → 删登记，静默。
3. `stepEnded(turn, step)` → 非预期结果（消费登记；这同时实现「step/turn 终结即截止吸收」——**无 per-block 截止标志**，由 stepEnded 前置过滤 + scope 匹配闭包导出）。
4. `takeCall` 未命中（无登记/重复）→ 非预期结果。
5. `{name, block}` 命中：
   - `block.done` → 创建 C（先 `drainWindow()` 保序，再入队）；
   - block 是 A → 按 callId 找 segment 回填 result（A 留在原容器不迁移）；
   - block 是 B → `block.result = result`；
     - B 在 `window` → 先 `drainWindow(创建序早于 B 的窗口块)`（乱序兜底）→ `enterFifo(B)`（「B 收到 result 立即入 FIFO」锚点）；
     - B 在 `fifo` → **仅回填**（防重复入队）。

### 3.2 入 FIFO 与保序

两个入口原语（纪律与旧 pushItem / 裸 push 一致）：

- `enterFifo(b)`：`fifo.push(b); pump()`——单块入队，立刻结算（生效 0 即入即 flush）。
- `drainWindow(upto?)`：把窗口块（全部或创建序早于 `upto` 的前缀）**静默**迁入 FIFO（取消各自 timer，不 pump）——批量迁移，由调用边界统一结算。

FIFO 顺序 = 创建顺序，由四条规则合成：

1. 窗口到期序 = 创建序（同一 `toolSettleDelayMs`，tick 按序消费）；
2. C/E/N/提示入队前 `drainWindow()`（保序规则原文；**空 sealed 项创建时早退、不触发 drain**）；
3. 非 interval-timer 的 flush 前 `drainWindow()`；
4. B 因 result 入队前迁移更早窗口块（乱序兜底；文法下结果按模型调用序到达，本条为空操作）。

结构推论（归纳自 1–4）：任一时刻窗口块的创建时间晚于所有 FIFO 块 ⇒ interval-timer flush 只发 FIFO 天然只发走「创建序前缀」。

### 3.3 flush 定稿流程（A/B 的唯一渲染点）

```text
flush(footerStatus)：            # 非 interval-timer 的完整 flush
  drainWindow()
  return flushFifo(footerStatus)

flushFifo(footerStatus)：         # interval tick 直调（不动窗口）
  cancelTimer()
  if fifo 空 → return false
  batch = fifo.splice(0)；prefs = prefsSnapshot()     # A/B 取 flush 时偏好（实现定义的拍板）
  sent = []
  for item of batch:
    text = item.block ? render(item.block, prefs) : item.text   # live 渲染 / sealed 缓存
    if text.trim() === '':
      if item 是 A → clearEmptyTarget(item.block.id)  # 空目标清理在 flush（需求 §3.2.2.2）
      item.block && (item.block.done = true)
      continue                                       # 空块不进发送链
    item.block && (item.block.done = true)           # 定稿先于文本使用置位
    sent.push({ id, text, metrics })                 # sealed 用项内 metrics；live 用块上快照
  if sent 空 → return false                           # 全空：零气泡、零 footer、零清因
  enqueue(joinSections(texts, prefs) + footerSeparator + footer(footerStatus, currentCtx(), sent.last.metrics))
  clearSentTargets(Set(sent.map(→id)))               # 只收实际入发送链的 id，enqueue 之后
  return true
```

- sealed 项（C/E/N/提示）的渲染与空判定在**创建时**（emit：`finalize → 空早退 → 条件 drain → pushItem`，现行路径零改动）；上表对 sealed 项只是透传缓存文本。
- footer 口径：status 取本次 flush 指定值；ctx 取 flush 时读数；tps/ttft 取**最后一个渲染非空块**的创建时快照（空块不决定指标）。
- `/show-*` 生效时机（实现定义拍板）：A/B 在 flush 时取整批统一快照；C/E/N 在创建时（结构决定）。代价：A/B 入队后 flush 前修改 `/show-*` 会改其渲染——需求已明确不锁定。

### 3.4 pump / restart（生效 interval 统一行为）

```text
pump()：    # enterFifo 之后
  生效 0  → cancelTimer；fifo 非空则 flushFifo()      # 不动窗口（窗口块按自己的触发入队）
  生效 >0 → fifo 非空则 ensureTimer()

restart()： # 原因/配置变化（inputBegin、交互起止、压缩起止、/output-interval、生效值变 0）
  cancelTimer
  生效 0  → flush()                    # drainWindow + flushFifo
  生效 >0 → fifo 非空则 ensureTimer()  # 不 flush 不 drain；FIFO 中 B 可并入 result、A 段可回填；新 call 不并入 FIFO 居留 A
```

**约束**（两条 pump 方向相反，须各自测试锚定）：
- `pump()` 只 `flushFifo`，**永不 drain 窗口**（否则 0 间隔下块 A 自己入 FIFO 的 pump 会连带封掉并行 B，破坏现行「A/B 自己关闭后也走到这里」防线）；
- `drainWindow()` 静默迁移，**不逐块 pump**（边界一次收入多块合并为一次 flush——需求点名的 step/start、turn/start、idle 三边界）；
- `step/end` 警告逐块 `enterFifo`（**逐块 pump**，0 间隔下逐气泡——现行行为，step/end 不在合并边界清单内）。

### 3.5 step/end（无结果 B 的警告行）

```text
onStepEnd：
  progress.ended = true（匹配时）
  for b of window 中的 B（按创建序）：b.unfinished = true；enterFifo(b)   # 逐块
  for b of fifo 中的 B（turn/step 匹配、无 result、!done）：b.unfinished = true   # 仅标记
```

render 已支持 `unfinished` → 固定一行 `[WARNING：非预期未结束工具调用] <名>(callId: <id>)`（不受 `/show-*` 影响）。未观察到 step/end 漂到 turn/start / idle 的 B 照常随 flush 定稿（idle 时 FIFO 居留 B 不在 hadB 判定内，走 idle footer 分支，渲染 call-only 卡）。

### 3.6 边界处理（与现行代码形状一一对应，差异只在「迁移代替 close」）

| 边界 | 处理 |
|---|---|
| `step/start` | progress 更新 → warnIfOpenB → `drainWindow()`（静默）→ 生效 0 则 `flush('running')` 一次合并，否则 `pump()` → `beginStep`（drain 之后，保持旧序） |
| `turn/start` | compaction 兜底清位 → noteTurn → warnIfOpenB → `drainWindow()` → `flush('running')`（激活 flush，无条件） |
| `turn/end` | progress.ended → failClaimed → reason ≠ completed 时 emit 回合结束提示（= drainWindow + enterFifo(sealed)）→ zero 记账；calls 不清 |
| `running→idle` | 强制清 zero/锚点 → steer 清零 → failClaimed → withdrawUnclaimed → 取消窗口 timer + `drainWindow()` → **hadB = window 中存在 B** → calls 清 → hadB ? `flush('running')` + D : `flush('idle')`‖D |
| `idle→running` | 无动作（idle 时两容器已空，结构性保证） |
| 交互 start/end | `restart()`（start 的 0 路径 drain+flush，提示排旧聚合之后）；end 重算生效值 |
| 压缩 start/summary/end | start：置位 + `restart()` + K_start；summary：清位 + 暂存 + `restart()`；end：有暂存 K_end（自身不 flush）、无暂存清位 + `restart()` + K_abort |
| reset/切换/disposed | 两容器块全部置 done、取消 timer、清空；`failAll()` 逐条 INFO；zero/calls/metrics/progress 清；configuredSec/chain/closed 保留 |
| `/output-interval` | `configuredSec = sec` → `restart()`；不清原因 |

### 3.7 目标 A / zero 接缝

zero.ts、delivery.ts **零改动**；接缝只挪一处：空 A 的目标清理从 close 时移到 flush 时（§3.3）。目标在 A 创建时判定（adoptTargets 不变）；flush 后按实际入发送链的块 id 清因；被动清因不单独 pump（不变量原样）。

## 4. 与事件循环 / send actor 的接口（零变化）

消费：`HostEvent`（session/event 13 kind + agent/status(wake 快照) + inbox/claimed/discarded + agent/disposed）、`TickEvent`（tool：消费时块不在 window 则 no-op；flush：fire 点清计时槽是记账例外）、`Sent(seq, ok)`（machine 钩子透传）。生产：timer → `pushEvent(tick)`；输出 → `sendActor.enqueue(text)`（一次 flush 恰一条逻辑消息；旁路输出直 enqueue）。handler 全同步（纪律 3 天然满足）；`sendRealtime` promise 语义、交互 Sent 配对面、Core 冻结面（18+5 方法）全部不动。

## 5. 不变量（13 条，替代 output-semantics §15 中冲突项）

1. **单定稿点**：A/B 的渲染文本只在 `flushFifo` 生成一次；done 块不再被渲染或修改（K/非预期旁路在各自事件时渲染，不经 FIFO）。
2. **FIFO 顺序 = 创建序**：位置入队时固定，吸收/回填只改内容；结构推论：窗口块创建时间晚于所有 FIFO 块；**推论（顺序一致性）**：任何 call 的渲染位置 = 所属块的入队位置（写入点只有 A 的段与 B 两处，段只在 window 期写入）——晚于块 M 入 FIFO 的 call，其内容不出现在 M 之前。
3. **吸收资格闭包（双截止点）**：call 并入需同 turn/step 且 **A ∈ window**（入 FIFO 即截止，覆盖 enterFifo/drainWindow 全部路径；window ⊆ !done，done 判据被蕴含）；result 回填需 callId 配对且 owner 未 done（window/FIFO 均可，截止 = flush 定稿 ∨ step/turn 终结，先到者）；问卷哨兵不变；stepEnded 过滤在前。
4. **B 收到 result 立即入 FIFO**（先迁移更早窗口块）；A 不因 result 迁移；**迁移调用点一律以 window 成员资格为卫**（closed 删除后的唯一防线）。
5. **step/end 双容器扫描**：该 step 无结果的 B 定稿为警告行（window 者逐块迁移，FIFO 者仅标记）。
6. **窗口语义**：窗口 tick 只驱动入 FIFO 时机，**window 成员资格同时是 call 并入资格**（result 回填资格不看窗口，判 owner done）；无 deadline 检查（门是结构成员资格，不是时刻）；迟到 tick no-op（window 成员资格为卫）。
7. **单气泡**：一次 flush 至多一次 enqueue；空块不进发送链；全空零输出、零 footer、零清因。
8. **footer 口径**：status 取本次 flush 指定值；ctx 取 flush 时读数；tps/ttft 取最后一个非空块快照。
9. **pump 只 flushFifo**，不动窗口；`drainWindow` 静默；step/end 逐块 enterFifo（两条 pump 约束相反）。
10. **flushFifo 返回 false ⟺ 未入队**（含全空）——idle 分支的 D 语义依赖此条。
11. **清因路由**：`clearSentTargets` 只收实际入发送链的块 id；空 A 走 `clearEmptyTarget`（同 turn 内继续等下一 A）。
12. **C/E/N 创建即定稿**：emit 渲染 + 空早退（不触发保序 drain）+ 条件 drain + pushItem——该路径代码零改动。
13. **0 间隔塌缩**：生效 0 时每个块入 FIFO 后于同一事件 handler 内 flush；**任何事件处理结束时 FIFO 恒为空**（可测锚点）。

## 6. 0 间隔等价性核对表（= 验收用例清单）

| # | 场景 | 新行为 | 与现行对照 |
|---|---|---|---|
| 1 | B 窗口内收 result | 回填 → 兜底迁移 → enterFifo → 立即 flush（call+result 同卡，无 callId） | ✓ 同刻同容同序 |
| 2 | B 窗口到期无 result | tick → enterFifo → 立即 flush（call-only + callId） | ✓ |
| 3 | A 窗口到期 | tick → enterFifo → 立即 flush（缺结果段标 callId）；其后 result → C | ✓ |
| 4 | step/start | 静默 drain → flush('running') 一次合并 | ✓ |
| 5 | turn/start | drain → 激活 flush | ✓ |
| 6 | idle | §3.6 序列；hadB 只看 window | ✓ |
| 7 | step/end 警告 | window B 逐块 unfinished + enterFifo（逐气泡） | ✓ |
| 8 | 空块 / 全空 | 空判定：A/B 在 flush、sealed 在创建（早退不触发 drain）；全空零输出 | ✓（P0-1 修复后，空 C/N 不触发 drain） |
| 9 | 乱序结果 | B₂ result → 先迁 B₁ → enterFifo(B₂) → 一次 flush [B₁(callId), B₂(完整)] | ✓ |
| 10 | reset/切换 | 两容器置 done 丢弃 + failAll；已入发送链的气泡发完 | ✓ |
| 11 | 交互 restart | start → drain+flush → 提示排后 | ✓ |
| 12 | 压缩 start | 置位 → restart → K_start 排旧聚合后 | ✓ |
| 13 | toolSettleDelayMs=0 | 创建即 enterFifo → 立即定稿 → 后续 call 建 B → result 时 B 已 done → C | ✓（需求 §2.1 末条逐句对应） |
| 14 | turn/end 非 completed | 提示 = drain + enterFifo → 立即 flush，排本回合输出后 | ✓ |
| 15 | **deadline 已过、块尚未进入 FIFO 的间隙到达的工具事件（call 或 result）** | 并入原块、完整呈现为一块（result 到达则回填段，call 到达则追加段） | **已知边界**（result 变体：回填资格随 flush 截止；call 变体：A 尚在 window（迁移由 tick 驱动非时钟），并入资格仍在；需求验收条已声明；两个变体均显式用例固定） |
| 16 | call turn/step 不匹配时 A 居留 | 不迁移 A；实际不可达（step/start 先行已迁移），异常乱序仅 warn | ✓（亚窗口级时移，进验证计划） |

## 7. 风险与验证计划（TODO 5）

**最脆弱点**：FIFO 常驻可变 + `done` 单防线——任何绕过吸收路由直接改块的后门都会静默破坏定稿语义（缓解：不变量 1/3 直接断言「flush 后投递 result 必产 C、原块文本不变」）。

**验证计划**：

1. **0 间隔构造性等价**：§6 表 16 行逐条为验收用例；不变量 13（handler 结束 FIFO 恒空）作为全局断言挂进现有 0 间隔套件；表 #15/#16 两个已声明边界用 fake clock / 乱序入队显式固定。
2. **>0 间隔新行为正向用例**：B 在 FIFO 中收 result（完整呈现、无 callId）；A 已有工具段的 result 在 FIFO 居留期回填；flush 后到达的 result → C（callId 标注）；A 入 FIFO 后到达的同 step call 建独立 B（**防回插**：输出 [A, N, B]，A 无该段——两种 A 入 FIFO 成因各一条：窗口到期 / N 到触发保序收入）；`toolSettleDelayMs=0` + >0：A 无段随 flush 发送、call 各建独立 B、result 在 B 定稿前回填完整卡；`/show-*` 在聚合等待期修改对 live 项的影响；`0→>0` 切换后 FIFO 中 B 的 result 并入恢复。回归点名核对 `tests/l4/output-format-footer.test.mjs:124`（全仓唯一 delay=0 + interval>0 的变更路径用例）。
3. **测试重写范围**：`inspect().fifo` 形状从文本项改为结构化项牵动 output-blocks / output-fifo / output-window / output-boundaries 及 acceptance 的 FIFO 文本断言；断言模式从「FIFO 里的文本」改为「结构化块 + done 标志 + flush 输出文本」。
4. **逐条不变量锚点**：§5 的 13 条各至少一个直接断言（flush.ts 可独立单测）。
5. **footer 精度**：最后一个非空块决定 tps/ttft；尾部空块（被过滤 B/N）不改变指标——专项用例钉死。

## 8. 模块划分

```text
src/output/
  blocks.ts    块形状 + 纯构造器；删 finalize/FinalizeDeps 对 A/B 的角色（保留供 sealed emit）；
               块体加 done: boolean
  flush.ts     新增：定稿管道（drainWindow / enterFifo / pump / restart / flush / flushFifo）；
               窄视图注入（fifo/zero/render/prefsSnapshot/footer/currentCtx/enqueue/清因钩子），
               可独立单测；注入面过宽时可并回 machine.ts
  calls.ts     ownerId → 块引用
  machine.ts   事件 handler + 边界 + Core 冻结接口（剔除定稿细节后显著缩小）
  render.ts / fifo.ts / zero.ts / delivery.ts / metrics.ts / stream.ts / format.ts /
  footer.ts / texts.ts / truncate.ts   不变
```

改动面全集：machine.ts + flush.ts（新）+ blocks.ts（类型）+ calls.ts（owner 表示）+ 测试。事件、交互、会话、发送链零改动。
