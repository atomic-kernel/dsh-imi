# M3：输出状态机语义事件化（实现设计）

> 依据设计基线 [output-flow](../design/output-flow.md)（下称「flow」）与
> [M1 事件骨架](m1-event-queue.md)（下称「M1」）。
> Wave 2 / M3 范围：machine 的刺激源从「host 监听直调 + timer 直调」改为
> 「全部入队、loop 消费」；`dispatchEvent` 落地 host/tick/sent 三类消费。
> 交互 fail-closed 事件化、input tail 删除归 M4（BeginLoss/EndLoss marker 曾归 M4，2026-12-12 已移除）。
> 本文是实现级文档：事件载荷、消费接口、等价性论证、删除清单、测试。

## 1. 范围与不动项

**改**：`src/output/machine.mjs`（wire 监听入队、timer 入队、事件消费接口）、
`src/output/fifo.mjs`（ensureTimer 回调入队）、`src/lifecycle.mjs`（dispatchEvent
落地三类消费 + assertRuntimePieces 扩展）、四个测试接缝（§7）。

**不动**（形状冻结，M4 从消费侧接）：

- machine 对外接口：`inputBegin` / `inputDeliveryFailed` / `noteDirectWake` /
  `clearDirectWake` /
  `onInteractionStart` / `onInteractionEnd` / `isInteractionActive` /
  `sendRealtime` / `attachMainAgent` / `resetOutputState` / `closeOutput`；
  （2026-12-17 起 `/pending` 增补，见 [pending-command](pending-command.md) §2.4：`inputBegin` 的选项
  类型为 `InputBeginOptions { steer?, queued?: { text } }`，新增只读 `pendingList()` 与结算
  `removePending(no)`；两者都是同步消费方法，不走事件。）
- `src/input/`、`src/interactions/`、`src/session/` 业务逻辑；
- 交互「await sendRealtime → isInteractionActive 重查」模式（M4 的活，原文保留）。

## 2. 事件生产（machine 侧，全部只入队）

### 2.1 host 监听入队（wire 的 5 个监听）

```js
// wire 内：每个监听只做一件事——构造 {type:'host', name, args} 并 pushEvent。
// args 是监听回调参数数组，原样携带（M1 §2 形状）。
on('session/event',       (…args) => pushEvent({ type:'host', name:'session/event', args }))
on('agent/inbox/claimed', (…args) => pushEvent({ type:'host', name:'agent/inbox/claimed', args }))
on('agent/inbox/discarded',(…args) => pushEvent({ type:'host', name:'agent/inbox/discarded', args }))
on('agent/disposed',      (…args) => pushEvent({ type:'host', name:'agent/disposed', args }))
// agent/status 保持 prepend 注册（入队序保证，flow §3/§8）；
// 唤醒归因快照：翻转事件入队时快照 directWake 槽值（flow §7）。
on('agent/status', ({ agent, status }) => pushEvent({
  type: 'host', name: 'agent/status', args: [{ agent, status }],
  wake: machine.directWake, // 入队时快照；消费时不回查可能已清的槽
}), { prepend: true })
```

- **prepend 注册时机不变**：wire 内仍是先注册 4 个普通监听（`agent/error` 2026-12-13 起不再监听）、`agent/status`
  prepend 插到链最前；保证 idle 翻转先于其它 listener 同步 followup 产生的
  嵌套 running **入队**（flow §3）。
- **过滤从 listener 移到 handler**（任务书）：旧 listener 的
  `agent !== mainAgent` / `session !== mainAgent.session` 判断原样搬进
  `handleHostEvent`，语义不变——非 main 事件照常入队、消费时被忽略。
  入队侧零过滤（M1 §2「队列不过滤」纪律）。
- `wake` 是 host 事件的**可选载荷字段**，仅 `agent/status` 生产；值为
  `string | null`（槽值浅拷贝）。

### 2.2 timer 到点入队

| timer | 旧回调 | 新回调 | tick 事件 |
| --- | --- | --- | --- |
| A/B 工具窗 deadline | `emitClose(machine, block)` | 入队 | `{type:'tick', kind:'tool', id: block.id}` |
| flush timer | `flush(machine, machine.status)` | 入队 | `{type:'tick', kind:'flush'}`（单 timer，无需 id） |

- **tool**：`id` 用 `block.id`（machine 自增，全局唯一且稳定）。消费时在
  `openBlocks` 中按 id 查找：查不到（已被 closeBlock 移除或 reset 清空）即
  迟到 tick，no-op——「closed 标志的 no-op 防御」保留于 `closeBlock` 的
  `if (block.closed) return null`，本层再加 openBlocks 查找防御。
- **flush**：`ensureTimer` 回调内**同步清 `fifo.timer = null` 后入队**
  （fire 点清槽的时机不变，pump 才能设新 timer）；handle 校验
  （`machine.fifo.timer !== handle` 则 no-op）原样保留，拦截被 cancel 的迟到
  fire。消费走 `flushFifo(machine)`（只发 FIFO 已有块；默认参数 `footerStatus = machine.status`）。
- `ensureTimer(machine, sec, onFire)` 的 `onFire` 参数删除（唯一调用点 pump
  的回调就是 tick 入队）。

## 3. 事件消费（machine 暴露三个方法）

```js
machine.handleHostEvent(event)   // event = {type:'host', name, args, wake?}
machine.handleTick(event)        // event = {type:'tick', kind, id?}
machine.onSent(seq, ok)          // M3 空实现 + TODO(M4)
```

`handleHostEvent` 按 `name` 分发到原 onSessionEvent / onStatus / onClaimed /
onDiscarded / resetOutputState，先做 mainAgent/main session
过滤（§2.1）；`onStatus` 的唤醒归因改用**事件载荷快照 `event.wake`** 而非现查
槽位，同时保留「翻转即消费」的清槽（防残留：快照是入队时真相，清槽杜绝同一
唤醒被两次翻转消费）。`handleTick` 按 §2.2 消费。三个方法均为同步 handler
（machine 无 await 需求，纪律 3 天然满足）。

设计说明：事件对象整体入参而非拆散 `name, args`——wake 载荷随事件流动，
签名不用为单一事件种类加参数；lifecycle 的 dispatchEvent 解释 `type`，
machine 解释 `name`（host 语义的 owner），分界与 M1 一致。

## 4. dispatchEvent（lifecycle 落地）

M3 落地时的形状（`marker` 与 `interactions.onSent` 行是 M4 并行接入后的最终状态）：

```js
function dispatchEvent(event) {
  switch (event?.type) {
    case 'inbound':
      if (closed) return undefined
      return input.handleInput(event.text)
    case 'host':
      if (closed) return undefined
      return machine.handleHostEvent(event)
    case 'tick':
      if (closed) return undefined
      return machine.handleTick(event)
    case 'sent': {
      if (closed) return undefined
      machine.onSent(event.seq, event.ok)          // M3 空钩子（保留：machine 侧消费口）
      return interactions.onSent(event.seq, event.ok) // M4 交互 fail-closed
    }
    case 'marker': {                                 // M4：当前只剩 PromoteInteraction（批量丢弃括号已于 2026-12-12 移除）
      if (closed) return undefined
      if (event.marker === 'PromoteInteraction') return interactions.pump()
      return undefined
    }
    default:
      return undefined
  }
}
```

- `closed` guard 对齐 inbound 的既有语义（shutdown 置位后 in-flight 事件丢弃，
  与队列 close 丢弃一致）。
- `assertRuntimePieces` 的 machine 校验列表增 `handleHostEvent` / `handleTick` /
  `onSent` / `sendRealtimeSeq`（interactions 列表增 `onSent` 归 M4）。
- machine.onSent 的空钩子保留为 machine 侧消费口：M4 的 fail-closed 在
  interactions.onSent（其台账记 `sendRealtimeSeq` 的 seq），machine 自身在 M3
  范围内对 Sent 无动作。

## 5. seq 通路（与 M4 的共享接缝）

machine 新增 additive 方法：

```js
machine.sendRealtimeSeq(text) -> { seq, promise }
```

- 正常路径：`machine.chain.enqueue(text)` 原样转发（seq 与 sendRealtime 同一
  序号空间，全局递增）；
- closed：warn 一条后返回 `{ seq: 0, promise: Promise.resolve(false) }`
  （对齐 send actor close 后语义；seq 0 = 未入队/无人等，消费端视为无对应）；
- `sendRealtime(text) -> Promise<boolean>` 形状不动（内部取 `.promise`），
  interactions/input 的既有 `await sendRealtime` 调用点零改动。
  M4 的 token↔seq 台账记此 seq，与回队的 `{type:'sent',seq,ok}` 对号。

内部 `enqueue` 保持模块私有名，抽为 `sendRealtimeSeq` 的薄壳（closed 检查 +
chain.enqueue 只写一份）。

## 6. 等价性论证（逐条对应任务书不变量）

1. **入队序 = 因果序 = 处理序**（flow §3 构造性保证）。所有 host 事件在
   emit 点同步入队；timer 在 fire 点同步入队。唯一状态变更点是 loop 的
   dispatch（生产）。
2. **每 run 恰一个 idle 标记 / 成功气泡先于 idle / N 不排到 idle 后**：
   agent/status prepend 不变；idle 翻转入队先于嵌套 running 入队；
   claimed/discarded 入队序随 emit 点。消费序复制旧同步栈序。
3. **A/B/C/E/N 块序与 FIFO 序**（K 是实时输出，不进 FIFO）：session/event 入队在 session broadcast 的
   同步点，消费按入队序逐条处理——等价于旧的同步逐条直调。
4. **tool/flush timer 的 fire 与消费之间无状态窗口**：machine 的 host/tick
   消费 handler 全同步（无 await），fire 入队到消费之间不会有其它事件插入
   处理（loop 串行；真实时钟下 fire 宏任务排队晚于当前微任务链）。旧行为
   「A flush 时 clearTimeout 取消 T1」的等价性：T1 fire 只能发生在 A 处理所
   在微任务链之后（若之前，则 tick 先入队先消费=旧行为 fire 先 flush），
   两种时序下可见行为都与旧直调一致。
5. **flush(footerStatus) 主体不变**：splice FIFO → joinSections + footer →
   actor.enqueue 原样；只是 timer 路径先入队再执行。footerStatus 取消费时
   `machine.status`（默认参数），由入队序保证等于 fire 时的 status（fire 后
   才入队的 status 翻转排在 tick 之后消费）。
6. **turn/start 激活 flush 上一 turn 输出**：host 事件消费路径原样。
7. **/output-interval 设置后回复在 flush 后入队**：setOutputInterval 直调路径
   不变（Core 接口，非 host 事件）。

保守原则执行点：宁可保持旧行为——`onStatus` 清真实槽、ensureTimer fire 点清
`fifo.timer`、closeBlock closed 防御、`enqueue after close` warn，全部保留。

## 7. 测试接缝（单测/验收没有 loop）

`createMachine` 的 `pushEvent` 依赖在真实运行时指向事件队列；单测与 L1/L2
验收没有事件循环。新增共享同步泵 `tests/helpers/machine-event-pump.mjs`：

```js
const pump = createMachineEventPump()
pump.attach(machine) // 或构造时传
pushEvent: (event) => pump.push(event)
```

- **同步 drain**：`push` 内若未在 drain 中则同步逐条
  `handleHostEvent/handleTick/onSent`（与 lifecycle dispatchEvent 的
  host/tick/sent 分发一致——两处分发以注释互相锚定）。machine handler 全
  同步 → drain 在 listener/timer 回调的同一同步栈内完成 →
  **「emit 后立即 inspect」的既有断言模式零改动**。
  （M4 落地后泵扩展了 `sent` 的 `interactions.onSent` 与 `marker` 分支，
  与 lifecycle 保持同步锚定。）
- 嵌套事件（handler 内再 push）只入队、由外层 while 继续消费（FIFO 语义与
  真实 loop 一致，避免递归）。
- **错误传播保持旧行为**：drain 不吞错（同步函数非 async），handler 抛错沿
  ctx.dispatch 调用栈传播——acceptance 的 `ctx.errors` 断言（fakeCtx dispatch
  捕获）与 output 单测的错误传播语义完全不变。
- 接入点：`tests/output-helpers.mjs`、`tests/helpers/acceptance-machine.mjs`、
  `tests/helpers/acceptance-host.mjs`、`tests/session-switch.test.mjs`。

## 8. 删除清单（M3 执行）

| 项 | 处置 |
| --- | --- |
| machine.wire 的 host 监听直调 handler | **删除**（§2.1 入队化；过滤移入 handleHostEvent） |
| startWindow 的 `emitClose` 直调 timer 回调 | **删除**（§2.2 tick 入队） |
| ensureTimer 的 flush 直调回调（onFire 参数） | **删除**（§2.2 tick 入队） |
| `machine.enqueue` 的 closed 分支与 `chain.enqueue` 调用 | **合并**入 sendRealtimeSeq（消除重复，sendRealtime 形状不变） |
| 「handler 同步完成」旧约束相关注释（machine 头注「单实例、同步 handler」等） | **清理**（loop 是唯一变更者，同步性不再是被要求的约束而是事实；保留「同步 handler」的事实描述中仍准确的部分） |
| queue.mjs/loop.mjs 头部「host/tick Wave 2 生产」注释 | **更新**（M3 已生产；marker 仍 M4） |
| 交互 await+isInteractionActive 重查模式 | **保留**（M4） |

## 9. 测试

新增 `tests/output-machine-events.test.mjs`（13 例，M3 接缝与不变量断言）：

- 5 个 host 监听只入队（pushEvent 收到 `{type:'host',name,args}`，args 原样）；
  emit 后、消费前 machine 状态与输出完全静止（listener 只入队纪律）；
- agent/status 事件载荷带 `wake` 快照：入队时快照、消费时不回查
  （入队后槽被清，消费仍用快照值命中 direct 唤醒）；无快照 wake 保持
  fallback 归因（AUTOWake 气泡）；
- agent/status prepend：嵌套 running（idle 回调里同步 followup）后入队，
  消费序 idle 先（每 run 恰一个 idle 标记）；
- mainAgent/main session 过滤移到 handler：非 main 的 host 事件入队但消费
  no-op（无 idle 标记、无块状态变化）；
- tool tick：deadline 到点入队、消费 emitClose；迟到 tick（块已 closed）no-op；
- flush tick：到点入队、消费 flushFifo（内容 + footer 状态）；空 FIFO 迟到
  flush tick no-op；
- setOutputInterval（/output-interval）零间隔即 flush 不变；
- 消费序 = 入队序（成功气泡先于 idle，idle 恰一条）；
- onSent(seq,ok) 空钩子可调用无异常；sendRealtimeSeq 返回 {seq,promise}、
  closed 后 {seq:0,promise:false}、sendRealtime 形状不变。

改写：`tests/foundation-lifecycle.test.mjs`（fake machine 增
handleHostEvent/handleTick/onSent/sendRealtimeSeq + host/tick/sent 分发用例）、
`tests/output-helpers.mjs`、`tests/helpers/acceptance-machine.mjs`、
`tests/helpers/acceptance-host.mjs`、`tests/session-switch.test.mjs`
（pushEvent 接同步泵）。等价性以 L1/L2 既有用例全量重跑全绿为证（§6 不变量
逐条由既有用例覆盖：idle 标记、成功气泡、N 块序、turn/start flush、
/output-interval）。

结果：**全量 `npm test` 全绿**——1604 tests / 1603 pass / 1 skip / 0 fail
（基线 1576/1575/1；净增 28：M3 +13 output-machine-events，M4 的 input/
interactions/session 用例另计 +15；两模块并行落地后合并终验）。

## 10. 已知边界 / M4 交接（已落地）

- `onSent` 空钩子——M4 已在 dispatchEvent 的 sent case 接
  `interactions.onSent`（fail-closed 台账），machine 侧钩子保留（本模块
  范围内 machine 对 Sent 无动作）。
- `marker` 事件——M4 已生产并消费（当前只剩 `PromoteInteraction`；批量丢弃括号 2026-12-12 已移除）。
- `sendRealtimeSeq` 的 seq 0 约定（closed/补偿项）已被 M4 消费侧采纳。
- 测试泵与 lifecycle dispatchEvent 的双分发表（测试环境无 loop 的权衡），
  以注释锚定，漂移由 foundation-lifecycle 的分发用例兜底；M4 扩展
  （sent/marker）已同步两处。
