# M4：输入/命令/切换流程事件化（实现设计）

> 依据设计基线 [output-flow](../design/output-flow.md)（下称「flow」），
> 模块实现设计 [m1-event-queue](./m1-event-queue.md)（下称「M1」）、
> [m3-machine-events](./m3-machine-events.md)（下称「M3」）。
> Wave 2 / M4 范围：input 串行 tail 删除、交互事件化（Sent 通路）、
> 批量丢弃 BeginLoss/EndLoss 标记（2026-12-12 已移除，见 §4）、命令/compact await 审计、唤醒归因配合。
> 本文是实现级文档：接口、删除清单、接缝、测试。行为语义以 requirements 为准。

## 1. 模块清单

| 文件 | 改动 |
| --- | --- |
| `src/input/index.mjs` | 删 `tail` 串行链与「单条异常隔离」模板；`handleInput` 改 async 直通 |
| `src/input/esc.mjs` | `/esc` 丢弃括号：直调 begin/end → 入队 BeginLoss/EndLoss marker（2026-12-12 已移除：不再发确认气泡、不再入队 marker，丢失提示逐条） |
| `src/input/commands.mjs` | deps 增 `pushEvent`（esc 转发）；await 审计结论：无违规 |
| `src/interactions/index.mjs` | `sendBubble` 的「await sendRealtime → 重查 active」改为「投递取 seq → 台账 → `onSent` 消费」 |
| `src/session/controller.mjs` | `switchSyncSegment`/`release` 的 batch 直调 → marker 入队（2026-12-12 已移除：reset 的 `failAll()` 逐条发提示） |
| `src/lifecycle.mjs` | dispatchEvent：`sent` 接 interactions 消费、`marker` 分发到 machine（2026-12-12 起只剩 `PromoteInteraction`，分发到 interactions.pump）；`assertRuntimePieces` interactions 增 `onSent`；input/session 装配注入 `pushEvent` |
| `src/index.mjs` | 不变（lifecycle 闭包注入，无新模块） |
| `tests/helpers/machine-event-pump.mjs`（共享，M3 建立） | marker case + interactions.onSent 消费（两处分发表注释锚定） |
| `tests/helpers/acceptance-host.mjs`（共享，M3 建立） | input/session 构造点注入 pushEvent；pump 绑 interactions |
| `tests/interactions-helpers.mjs` | fake machine 增 `sendRealtimeSeq`；Sent 事件回发 sink 接 interactions.onSent |
| 新 `tests/interactions-events.test.mjs` | Sent 事件驱动 fail-closed 等价性（任务书第 6 条） |
| 新 `tests/input-tail.test.mjs` | tail 删除等价性（入队序、异常隔离、并发续体） |

## 2. input 串行 tail 删除（范围 1）

M1 §7 预告的迁移。loop 串行 dispatch 已保证到达序；`src/input/index.mjs` 的
`tail = safe.then(...)` 链是旧的二次串行化，删除后 `handleInput` 成为普通
async 函数：

```js
async function handleInput(text) {
  if (closed) return
  if (typeof text !== 'string') { warn; return }   // 非字符串 warn+忽略（不变）
  if (text.trim() === '') return
  return handleOne(text)                            // 异常由 loop 逐事件 catch 上收
}
```

- **异常隔离上移**：旧模板的 `catch → warn + reply(ERROR_COMMAND)` 删除；
  dispatch 抛错由 loop catch（warn + notifyError → send actor 直送一条
  ERROR_TEXT）。文案从 `ERROR_COMMAND`（命令执行失败）变为 `ERROR_TEXT`
  （dsh-imi内部异常）——单条输入处理失败的用户可见提示文案变化，语义等价
  （一条通用错误气泡），记 findings 候选供 lead 裁决。
- `handleOne` 里的交互失败 catch（`interaction failed` → reply ERROR_COMMAND）
  **保留**：它不是「重查 active」模式，是交互分流层的普通 try/catch
  （interactions.handleInput 自身是同步状态变更，无 await 平台发送后重查）。
- `closed` 检查、非字符串/空文本检查不变。M1 findings「start 失败路径在途
  inbound 完整处理」语义顺延。

### 2.1 等价性（入队序承接到达序）

- 单测直接 `await handleInput(text)`：`handleOne` 是 async 函数，await 到其
  返回——与旧 tail 链最终 settle 行为一致（旧链同样在 handleOne 完成后
  resolve）。**FIFO 语义**（慢命令阻塞后续）在生产由 loop 保证（inbound
  事件逐个 await），单测 `tests/input-queue.test.mjs` 的 FIFO 用例由
  「command handler await 期间第二条 handleInput 不进入」的事实证明：删除
  tail 后第一条 promise 未 resolve 前调用第二条，第二条会并发进入 handleOne
  ——**单测旧断言依赖的是调用方顺序 await**（`await handleInput(a)` 后才
  `handleInput(b)`），因此行为不变；「真实并发」由 `tests/input-tail.test.mjs`
  新增用例按 loop 语义（顺序 await）驱动验证。

## 3. 交互事件化（范围 2，核心）

### 3.1 新接口形状

`createInteractions` 返回对象新增（M3 消息约定的接缝）：

```js
interactions.onSent(seq, ok)   // sent 事件消费（loop dispatchEvent 调用）
```

machine 依赖列表 `MACHINE_METHODS` 增 `'sendRealtimeSeq'`（M3 已在 machine
上提供：`(text) => { seq, promise }`，seq 与 sendRealtime 同一序号空间，
closed 时 `{ seq: 0, promise: false }`）。

### 3.2 台账与投递

state 新增 `sentWaits: Map<seq, entry>`（投递时记录「哪个 entry 在等哪个
seq」，flow §6 的 (token, seq) 台账）。`sendBubble` 从 await 改为投递：

```js
function sendBubble(entry, text) {
  let seq = 0
  try {
    seq = machine.sendRealtimeSeq(text).seq
  } catch (error) {
    warn('sendRealtimeSeq threw', error)
  }
  if (seq === 0) {
    settleEntry(entry, outcomeFor(entry, 'fail'))   // close/throw：fail-closed 不悬挂
    return false
  }
  state.sentWaits.set(seq, entry)
  return true                                        // 结果经 Sent 事件回队
}
```

- 台账键是 seq：一个 entry 多次投递（初始提示、指导、翻页、重发）在 Map 里
  占多个键、指向同一 entry——`onSent` 按事件到达时的 entry 状态判定。
- **`onSent(seq, ok)` 消费规则**（lifecycle sent case 在
  `machine.onSent(event.seq, event.ok)` 之后调用，M3 约定顺序）：

```js
function onSent(seq, ok) {
  const entry = state.sentWaits.get(seq)
  if (entry === undefined) return            // 无人等待（答案气泡、footer 等普通输出）
  state.sentWaits.delete(seq)
  if (entry.settled) return                  // 答案已生效 / reset / abort：晚到结果忽略
  if (ok === true && entry.token !== null && machine.isInteractionActive(entry.token)) {
    return                                    // 正常路径：等待用户答案
  }
  settleEntry(entry, outcomeFor(entry, 'fail'))  // ok!==true 或 token 失效：fail-closed
}
```

- 判定条件有意比 flow §6 字面（active ∧ ok===false）宽半档：token 失效
  （F9：外部清 token 后发送成功）同样 fail-closed——与旧代码等价（旧
  sendBubble 在 await 后先查 token active 再看 ok）。findings 候选。
- **答案先 → 答案生效**：inbound 事件先于 sent 事件 dispatch。答案
  settleEntry 置 settled；随后 `onSent` 命中 settled 忽略。**Sent(false) 先
  → fail-closed**：sent 事件先 dispatch → settleEntry；随后答案 inbound 的
  handleInput 分流为「无交互，返回 false」变普通输入。以入队序构造确定结果。
- **旧 `gen`/`epoch` 删除**：epoch 失效在途 await 的机制失去对象（无 await
  续体），reset 直接置 settled、晚到 onSent 忽略；gen 的 stale 判定是旧
  「真竞态」的产物——flow §6 明确「从真竞态变为全序下的事件比较」，事件
  世界里旧提示的晚到失败不再被忽略、按字面 fail-closed（对应 L1 竞态用例
  的语义迁移，见 §8a 与 findings）。
- **条件性后续投递**（F10 回退确认失败→旧代码不再发 prompt）：事件世界无
  同步失败知识，后续 prompt 照常入队；失败事件到达时 fail-close，后续
  prompt 的成功事件命中 settled 被忽略（用户多看到一条已投递气泡）。
  findings 候选。

### 3.3 pump 适配（共享文件，与 M3 协调）

`tests/helpers/machine-event-pump.mjs` 的 dispatch 增（与 lifecycle
dispatchEvent 两处以注释锚定）：

```js
if (event.type === 'marker') {                        // 2026-12-12 起：BeginLoss/EndLoss 已移除
  if (event.marker === 'PromoteInteraction') return interactions?.pump()
  return undefined
}
if (event.type === 'sent') {
  machine.onSent(event.seq, event.ok)
  return interactions?.onSent(event.seq, event.ok)   // 可选绑定
}
```

- attach 形状扩展为 `attach(machine, interactions)`（第二参数可选——
  output-only harness 不绑）。drain 内的 dispatch 顺序 = lifecycle 的
  sent case 顺序（machine 先、interactions 后）。
- M3 已声明不再改此文件，M4 拥有该文件后续演进。

### 3.4 reset 的晚到 sent 防护

reset 置全部 entry settled；晚到 `onSent` 命中 settled → 忽略。台账
`sentWaits` 在 reset 时不必清（按值判定，settled entry 的 seq 消费即删），
但为干净起见 reset 末尾 `sentWaits.clear()`——防止 close 后的 seq 泄漏
  无意义（close 后无新事件）。简单优先：清。

### 3.5 测试迁移（`tests/interactions-queue.test.mjs` 等）

fake machine 的 `sendRealtime` 不再是异步链——改为记录 sendPlan，由测试
显式驱动 sent 事件（`h.pump.sent(seq, ok)` 或直接 `interactions.onSent`）。
两类驱动模式：

1. **即时成功**：sendPlan 出队后同步 `onSent(seq, true)`（默认路径，大多数
   用例不变语义）；
2. **deferred/失败**：测试控制 resolve 时点，驱动 `onSent(seq, ok)`。

迁移后 `sendLog` 的 hostPending 等旧断言删除（await 模式专属），顺序断言
（end → confirm → next start）改为事件序断言。具体：harness 的
`machine.sendRealtime` → `sendRealtimeSeq`（记录 + 返回 `{seq, promise}`），
测试用 `h.driveSent()` 消费 sendPlan（或手动）。`interactions-helpers.mjs`
是测试基建（非 tests/l4、非验收快照），允许改造；`sendLog`/`trackHostPromise`
 等 await 时代断言的用例改写为事件等价断言。

## 4. 批量丢弃括号 marker（范围 3）

> 〔2026-12-12 起已移除：丢失提示改为每条被丢弃的消息各发一条，
> `BeginLoss`/`EndLoss` marker、machine 的 `beginInputLossBatch`/`endInputLossBatch`
> 以及 input/session controller 的 `pushEvent` 依赖一并删除。本节保留为 M4 当时的实现记录。〕

marker 事件（M1 §2 形状）：`{ type: 'marker', marker: 'BeginLoss' | 'EndLoss' }`。

**生产者**（三个调用点，全部从直调 machine.begin/endInputLossBatch 改为
入队）：

| 调用点 | 文件 | 时机 |
| --- | --- | --- |
| `/esc` 丢弃排队 | `src/input/esc.mjs` | 确认气泡之后、`agent.cancel` 之前入队 Begin；cancel 返回后入队 End |
| 切换前同步段 | `src/session/controller.mjs` `switchSyncSegment` | `resetOutputState` 直调（同步、非 batch）→ 入队 Begin → cancel → 入队 End |
| release 同步段 | `src/session/controller.mjs` `release` | 同上 |

**消费者**（lifecycle dispatchEvent，M3 领地的分发风格一致）：

```js
case 'marker':
  if (closed) return undefined
  if (event.marker === 'BeginLoss') return machine.beginInputLossBatch()
  if (event.marker === 'EndLoss') return machine.endInputLossBatch()
  return undefined
```

- 生产纪律（flow §7）：调用宿主 API（cancel/dispose）**前后**入队 marker；
  括号内宿主同步 emit 的 discarded 事件（`agent/inbox/discarded` host 事件）
  在队列里位于 Begin/End 之间——由 machine 的 lossBatch 状态合并，EndLoss
  处理时发一条丢失提示（批内含唤醒锚点为 WARN_TEXT，否则 DISCARD_TEXT）。**宿主假设 #2 依然成立**（同步 emit），marker
  只是保证「括号内有没有 await 都不再重要」的队列化包装。
- **切换同步段纪律保持**：`resetOutputState`（直接同步调用，非事件）先于
  任何 await——这是 session 切换的 reset-first 纪律，不由 marker 承载
  （resetOutputState 是同步方法调用，M4 不改其性质）。任务书「切换流程的
  同步段纪律（reset 先于任何 await）保持」以此满足。
- **旧单测等价性**：`input-esc.test.mjs` 的 call-sequence 断言
  （sendRealtime → beginInputLossBatch → cancel → endInputLossBatch）
  需适配 marker 异步消费：`beginInputLossBatch` 的直调变 marker 入队 + 泵
  消费，断言改为「确认气泡入 send actor 后，marker 消费先于 cancel 的
  discarded host 事件消费」……不，单测驱动的是直调 controller（无 loop），
  走 pump：`createHost` 的 fake output 需暴露 marker 消费。做法：
  `input-helpers.mjs` 的 fake output 增加对 marker 的支持——pushEvent 闭包
  同步消费 marker（直调 begin/endInputLossBatch），保持单测断言形状不变。
  详见 §7 测试适配。

## 5. 命令/compact 的 await 审计（范围 4/5）

逐文件扫描结果（M4 范围内唯一合法 await = 进程内宿主调用）：

| 文件 | await 点 | 处置 |
| --- | --- | --- |
| `commands.mjs` | skills.list/get、listSessions、prepareNew、resume、llm.listModels、setModel/setReasoning/setPermission、presetList/setPreset、setOutputInterval、settings 持久化、commands.execute(goal) | 全部是宿主调用 await，**保持** |
| `commands.mjs` reply | `void Promise.resolve(output.sendRealtime(value)).catch()` | 已是 void 投递，**保持**（sendRealtime 的 promise 无人 await） |
| `compact.mjs` | start 内 `ctx.commands.execute` 同步调用 + `Promise.resolve(pending).then(settle)` | 启动即返回 + settle 异步结算，**保持**；compactNow 前无 await（`compact.start()` 是同步函数，首个 await 前完成 compaction/start append）不变 |
| `delivery.mjs` | `ensureSession`（无 agent 路径） | 宿主调用 await，**保持**；有 agent 路径同步段纪律不变 |
| `esc.mjs` | 无 | marker 化（§4） |
| `session/controller.mjs` | resolveNewDirectory、agents.create/resume、dispose、precheck、mru、settings 写入 | 全部宿主调用 await，**保持**；唯一长 await 定位不变 |

结论：input/commands/compact 内**无 await 平台发送**的违规点（reply 走
void 投递、machine.sendRealtime 内部投 send actor）。审计通过，无需改代码。
compactNow 前无 await 纪律：`/compact` handler 同步调用 `compact.start()`，
start 内 `ctx.commands.execute` 同步调用（首个 await 前 append
compaction/start），保持。

## 6. 唤醒归因配合（范围 4）

- `input/delivery.mjs` 的 `noteDirectWake`/`clearDirectWake` 调用（现有接口
  不动）保持。
- 确认翻转事件快照由 M3 侧入队时携带（machine.wire 的 agent/status 监听
  `wake: machine.directWake` 快照，已落地）。
- M4 侧零改动（配合即「不动」）。

## 7. lifecycle 装配与共享测试基建

### 7.1 lifecycle.mjs（sent case + assertRuntimePieces + pushEvent 注入）

```js
// interactions 装配不变，随后：
interactions = modules.createInteractions({ ctx, machine, getMainAgent, logger })
input = modules.createInputController({ ctx, logger, session, output: machine,
  interactions, presentation, pushEvent })     // 新增 pushEvent（marker 生产）
session = createSessionController({ ctx, config: core, output: machine, presets, pushEvent })
```

- **marker 生产走事件队列**（flow §7 纪律 1：发生点入队）。input 与
  session 的 pushEvent 注入是同一 `events.push`（lifecycle 闭包持有）。
- sent case：`machine.onSent(...)` 后加 `interactions.onSent(event.seq, event.ok)`
  （M3 消息约定：machine 先、interactions 后——interactions fail-closed 会
  调 machine.onInteractionEnd，改 machine 状态；若反过来，machine 的
  onInteractionEnd 在 sent 消费点之后执行，顺序仍由 loop 保证一致性，但
  M3 约定的顺序保持 interactions 在后，等价于旧代码的 settle 顺序：
  end token → host resolve/reject → confirm → pump）。
- assertRuntimePieces interactions 列表增 `'onSent'`（与 M3 的 machine 列表
  扩展并排、互不重叠）。
- dispatchEvent 的 marker case（§4）。inbound/host/tick/sent 的 M3 行文
  不动。

### 7.2 acceptance-host.mjs（共享，M3 建立后 M4 扩展）

- `createSessionController`/`createInputController` 构造点传 `pushEvent: pump.push`。
- pump 绑定：`pump.attach(machine)` → `pump.attach(machine, interactions)`。
- interactions/input 构造顺序不变（input 需 interactions 先建——lifecycle
  同序）。
- fake host 的 agent.cancel 依然是同步 emit discarded（宿主假设 #2），
  marker 括号在 pump 内同步消费——等价 loop 的串行消费。

## 8. 等价性验证清单（任务书第 6 条，写进测试）

1. **答案与 Sent 先后按入队序**（interactions-events 新用例）：
   - 答案先入队 → 答案生效（settle allowed），随后的 sent(false) 忽略；
   - sent(false) 先入队 → fail-closed（cancelled/ASK_CANCELLED），随后答案
     走普通输入分流（`isActive()` false）。
2. **`/esc` 确认气泡先于丢失提示**（input-esc 适配 + 既有验收）〔2026-12-12 起作废：`/esc` 不再发确认气泡、不再有 marker 括号；丢失提示逐条，见 §4〕：
   确认气泡投 send actor 在 marker Begin 之前，丢失提示在 EndLoss
   消费时发出——pump 内同步顺序断言。
3. **`/output-interval` 回复在 flush 后**（既有验收）：
   `await session.setOutputInterval`（宿主调用）后 reply 投递——flush
   由 timer 的 tick 事件驱动（M3 领地），M4 断言保持既有验收不动。
4. **切换期间输入排队**（session-switch 验收既有 + lifecycle 事件化用例）：
   切换 handler 的长 await 期间到达的 inbound 只排队，处理在切换完成
   后——lifecycle 事件化测试（真实 loop + fake 慢命令）驱动验证。

## 8a. 新测试文件

- `tests/interactions-events.test.mjs`（9 例）：§3 事件驱动的交互用例（Sent
  通路、台账、答案/sent 先后、seq=0 同步失败、reset 晚到、幂等、事件序）。
- `tests/input-tail.test.mjs`（4 例，真实 queue+loop+input）：tail 删除后的
  FIFO/异常隔离上移/切换期间输入排队/close 丢弃。
- 验收新增：`/esc` 多条排队 steer 合并一条 DISCARD 且确认在前（2026-12-12 起改为逐条 DISCARD、无确认气泡）
  （input-esc）；`/output-interval` 切 0 时命令 dispatch 栈内 flush 先于回复
  （input-commands）。lifecycle 的 marker/sent 分发序并入
  foundation-lifecycle 既有用例。

## 8b. 旧用例的语义迁移记录（均绿）

| 旧用例 | 迁移 |
| --- | --- |
| 竞态：问卷翻页后旧提示晚到 false → stale 忽略 | 改写为 Sent(false) 按入队序 fail-closed（findings 候选 2） |
| input-queue 三个「并发两次调用」FIFO 用例 | 改为顺序驱动（loop 语义由 input-tail 新文件真实验证） |
| F11 settle 顺序断言 | 事件序断言（含 Sent 回发） |
| interactions 工厂校验 machine.sendRealtime | sendRealtimeSeq |

## 9. 删除清单

| 项 | 处置 |
| --- | --- |
| `src/input/index.mjs` `tail` promise 链 + 单条异常隔离模板 | **删**（loop 逐事件 catch 承接） |
| `src/interactions/index.mjs` `sendBubble` await + active 重查 + `gen`/`epoch` | **删**（Sent 事件 + 台账承接） |
| `src/input/esc.mjs`、`src/session/controller.mjs` 直调 begin/endInputLossBatch | **改**为 marker 入队（2026-12-12 起连 marker 一起移除，改为逐条丢失提示） |
| `interactions-helpers.mjs` 的 `trackHostPromise`/`sendLog.hostPending` 等 await 时代断言 | **改写**为事件序断言 |
| `esc.mjs`/`commands.mjs` 的 `output` 依赖、input 工厂的 `begin/endInputLossBatch` 必需校验 | **删**（marker 化后 input 层不再触碰 loss batch，审核清理） |

## 10. 与 M3 的接缝协议（已协调，消息记录）

- machine.sendRealtimeSeq / machine.onSent / handleHostEvent / handleTick：
  M3 提供，M4 只消费。
- dispatchEvent sent case：`machine.onSent(seq, ok)` 之后
  `interactions.onSent(seq, ok)`；marker case 归 M4。inbound 的 M1 行文
  （closed guard + input.handleInput）不动。
- machine-event-pump.mjs / acceptance-host.mjs：M3 建立主体，M4 扩展
  marker + interactions 绑定；M3 已确认不再碰。
- 双方独立文件（machine.mjs M3 / interactions,input,session M4）互不改。
