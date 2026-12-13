# M1：核心事件骨架（实现设计）

> 依据设计基线 [output-flow](../design/output-flow.md)（下称「flow」）与
> [backend 合同](../design/backend-contract.md)（下称「合同」）。
> Wave 1 / M1 范围：事件队列 + 处理循环 + send actor 骨架 + lifecycle 装配改造；
> 语义事件化（host/tick/marker 生产者、交互 fail-closed 事件化）留给 Wave 2（M3/M4）。
> 本文是实现级文档：数据形状、接口、删除清单、接缝。行为语义以 requirements 为准。

## 1. 模块清单

| 文件 | 职责 |
| --- | --- |
| `src/events/queue.mjs` | 单一 FIFO 事件队列（notify 式异步队列） |
| `src/events/loop.mjs` | 常驻单串行处理循环（逐事件 dispatch + catch 隔离） |
| `src/events/send-actor.mjs` | 发送 actor（串行调用 backend send，结果以 `Sent` 事件回队） |
| `src/lifecycle.mjs`（改） | 装配：事件队列/loop 先于 backend.start；input 回调注入 |
| `src/index.mjs`（改） | composition root：新增三个 events 工厂，删 `bindCoreInput` |
| `src/output/machine.mjs`（改） | send chain → send actor；deps 新增 `pushEvent` |
| `src/output/send-chain.mjs`（删） | 被 send-actor.mjs 取代 |
| `src/port.mjs`（删，待 M2 完成后执行） | 端口模块，被 start 注入取代 |

零 DSH import 不变；三个新模块只依赖 logger 注入与 `output/texts.mjs` 的固定文案。

## 2. 事件类型（五类，discriminated by `type`）

事件是 plain object，字段从简；「发生时刻现场」的信息在入队时快照（flow §2）。
队列与循环不校验形状（生产者按本文构造，dispatch 负责解释）；**没有**优先级、
背压、事件过滤层——过滤仍在各 handler 内做。

| type | 形状 | 生产者 | M1 状态 |
| --- | --- | --- | --- |
| `inbound` | `{ type:'inbound', text }` | lifecycle 的 input 回调（backend 注入） | **M1 生效**：dispatch → `input.handleInput(text)` |
| `host` | `{ type:'host', name, args }`（`name` 如 `'agent/status'`；`args` 为监听回调参数数组，原样携带 session/agent 事件对象） | machine.wire / interactions.wire 监听 | **仅形状**：Wave 2 M3 改为入队（暂不生产） |
| `tick` | `{ type:'tick', kind, id }`（`kind` 如 `'flush'`/`'tool'`；`id` 定位到具体 timer/window） | machine 内 timer 到点 | **仅形状**：Wave 2（timer 回调只入队） |
| `sent` | `{ type:'sent', seq, ok }` | send actor 完成回调 | **M1 生效**：事件已回队；dispatch 消费接口 Wave 2 提供（当前空实现） |
| `marker` | `{ type:'marker', marker }`（`marker` 如 `'PromoteInteraction'`） | interactions 请求登记后 | **仅形状**：M4 交互提升（批量丢弃括号曾用此形状，2026-12-12 已移除） |

设计说明：`host` 事件 `name+args` 而非拆散字段——宿主事件种类多且 M1 不解释，
拆散是过度设计；Wave 2 M3 按消费需要再决定是否细化（记入 findings 候选）。

## 3. 队列接口（`createEventQueue`）

```js
const queue = createEventQueue()
queue.push(event)            // 入队；close 后静默 no-op（迟到事件合同）
await queue.next()           // 取一个事件；队列空则 park（无轮询无 sleep）
const dropped = queue.close() // 关闭：唤醒等待者(null)、返回并丢弃剩余事件
queue.closed                 // boolean
```

- **notify 式**：`push` 直接 resolve 等待中的取数 promise；没有等待者时入数组。
  `next()` 在有存货时同步 resolve（`Promise.resolve(events.shift())`）。
- **null 是退出信号**：`close()` 把 park 中的 `next()` 唤醒为 `null`，循环据此退出。
  事件对象永不为 null，`next()` 在 close 后恒返回 `null`。
- **丢弃可见**：`close()` 返回被丢弃的事件数组，调用方 warn 一条总数（flow §4）。
- 无上限、无优先级、无背压、无去重（flow §1）。

## 4. 处理循环（`createEventLoop`）

```js
const loop = createEventLoop({ queue, dispatch, notifyError, logger })
const loopDone = loop.loop()  // 启动常驻任务；双启动同步 throw
loop.isRunning()              // boolean（测试/调试）
```

骨架（`run()`）：

```js
for (;;) {
  const event = await queue.next()
  if (event === null) break
  try { await dispatch(event) }        // sync/async handler 均可
  catch (error) {                      // 逐事件隔离：一个坏事件不杀死循环
    logger.warn(`... dispatch failed: ${reason}`)
    notifyError(ERROR_TEXT)            // 一条通用错误提示给 send actor
  }
}
```

- **catch 隔离**（flow §4）：dispatch 同步抛错或 async reject 都被捕获；warn +
  `notifyError(ERROR_TEXT)`（文案 `[ERROR] dsh-imi内部异常`；2026-12-13 前是 `[错误] 当前回合失败。`）。
- **错误提示不走事件队列**：错误处理本身也是输出（经 send actor），入队会制造
  反馈循环（错误事件 → handler 失败 → 再入队）。`notifyError` 由 lifecycle 提供，
  当前实现为 `machine.sendRealtime(ERROR_TEXT)`（close 后安全跳过）。
- **退出**：queue close → `next()` 得 null → 循环退出，`loopDone` resolve。
  lifecycle 在 shutdown 时 await 它，保证无在途 handler。
- `loop()` 的双启动守卫是**同步 throw**（async 函数体内 throw 只会产生 rejected
  promise，守不住同步调用点）——所以 `loop()` 是普通函数，内部调 async `run()`。

## 5. send actor（`createSendActor`，由 createSendChain 改造）

```js
const actor = createSendActor({ send, pushEvent, logger })
const { seq, promise } = actor.enqueue(text)  // seq：全局递增序号；close 后 seq=0
actor.close()                                  // 排队项以 false settle 并回送事件
actor.closed                                   // boolean
```

与旧 send chain 的差异（其余语义不变）：

1. **`enqueue` 返回 `{ seq, promise }`**：seq 供「哪个交互 token 在等哪个序号」
   （flow §6，Wave 2 使用）；`promise` resolve boolean，**仅供测试/调试断言**，
   业务逻辑不 await 它（machine.enqueue 内部取 `.promise` 维持旧返回形状）。
2. **完成结果以 `{ type:'sent', seq, ok }` 回队**（`pushEvent` 注入），不再只是
   resolve promise。消费在 Wave 2（M1 事件已流动，dispatch 空实现）。
3. 失败补偿气泡（`[发送失败] 消息未送达。`）**仍插 actor 队首**、`failure: true`
   标记防递归、自身失败只记日志——全部保持旧语义；补偿项 **seq=0 且不发事件**
   （无人等待它，也不该消耗交互序号空间）。
4. close：排队项以 false settle 并回送 `sent(seq,false)` 事件（晚到结果语义，
   消费端按 token 状态忽略）；在途项 settle 不受影响，事件照常回送。
   close 后 enqueue 返回 `{ seq: 0, promise: resolved false }`。
5. 串行合同（合同 §1 send）：pump 循环保证上次 settle 后才发起下次调用。

## 6. lifecycle 装配（startup gate 删除）

新装配顺序（flow §4 / 合同 §10）：

```js
backend = await modules.loadBackend(...)
events  = modules.createEventQueue()
machine = createMachine({ ..., send, pushEvent: (ev) => events.push(ev), ... })
session/interactions/input = ...（不变）
machine.wire(ctx); interactions.wire()
loopDone = loop.loop()                        // 装配完成：loop 已启动
await backend.imi_backend_start(raw, { logger, input: inputCallback })
```

- **input 回调**（合同 §2）：同步函数，`(text) => { events.push({type:'inbound',
  text}) }`——首个 await 前同步入队（保序义务）、永不 reject、非字符串 warn+忽略、
  shutdown 后迟到调用 no-op（queue closed）。`await input(text)` 合同兼容
  （同步函数返回 undefined，await 立即 settle）。
- **start 期间的早到入站**：只入队，排在队列头按序处理——取代 startup gate 的
  pending 数组 + ready 标志 + drain。backend.start 失败的清理路径会 await loop
  退出，在途的那条 inbound 会被完整处理（不是丢弃；旧 gate 是丢弃 pending）。
- **shutdown 顺序**：`events.close()`（丢弃剩余事件 + warn 总数）→ await loopDone
  （在途 handler 完成）→ input.close → machine.closeOutput → interactions.reset →
  unwire → backend.stop → session.release（其余与旧序一致，去掉 unbind）。
- 模块工厂：`REQUIRED_FACTORIES` 删 `bindCoreInput`，增 `createEventQueue` /
  `createEventLoop`（composition root 在 index.mjs 注入真实实现，测试可注入 fake）。
- **dispatch 表（M1 最小骨架）**：`inbound` → `input.handleInput(text)`（M1 接缝，
  行为不变）；`sent`/`host`/`tick`/`marker` → 空实现（`undefined`），TODO(Wave 2)。

## 7. 旧机制删除清单

| 项 | M1 处置 |
| --- | --- |
| `src/port.mjs`（bind/unbind 端口 + `imi_core_input`） | **删除**（M1 完成；在并行 M2 完成 11 个 backend 去 port 引用后执行，核心侧与 backends 侧引用均归零） |
| startup gate（pending 数组 + ready 标志 + drain + `dropped N queued input` 警告） | **删除**（M1 完成；被队列早到入队语义取代） |
| `bindCoreInput` 工厂、lifecycle 的 unbind 步骤、`tests/foundation-port.test.mjs` | **删除**（M1 完成；input 回调由 `imi_backend_start(config, {logger,input})` 注入） |
| `src/output/send-chain.mjs` + `tests/output-send-chain.test.mjs` | **删除**（M1 完成；被 `src/events/send-actor.mjs` + `tests/events-send-actor.test.mjs` 取代，用例等价迁移 + 新增 seq/事件断言） |
| input controller 内部串行 tail（`src/input/index.mjs` 的 `tail` promise 链） | **保留至 Wave 2 M4**（骨架先行、行为不变：loop 串行 dispatch 保证了到达序，tail 暂时只是冗余的二次串行化，删除是 Wave 2 的语义迁移） |
| machine.wire 的 host 监听直调 handler | **保留至 Wave 2 M3**（M1 暂不改入队；`agent/status` prepend 语义不动） |
| machine 内 flush timer 直调 `flush()` | **保留至 Wave 2**（tick 事件形状已定，暂不生产） |
| 交互「await sendRealtime → isInteractionActive 重查」模式 | **保留至 Wave 2**（`Sent` 事件已回队，消费接口留空） |

## 8. 与现有模块的接缝

- **machine.mjs**：`deps` 新增必填 `pushEvent`（`REQUIRED_FNS` 校验）；
  `machine.chain` 换为 send actor；`machine.enqueue` 内部取 `.promise`，对外
  （`sendRealtime`）返回形状不变——input/interactions 的 `await sendRealtime`
  调用点零改动。
- **lifecycle.mjs**：见 §6。`dispatchInput`/`dispatchInput` 的 catch 包装删除
  （loop 的逐事件 catch 取代，且新增可见 ERROR_TEXT 提示——旧路径只 warn）。
- **index.mjs**：MODULES 增 `createEventQueue`/`createEventLoop`，删 `bindCoreInput`。
- **tests**：`output-helpers.mjs`、`helpers/acceptance-machine.mjs`、
  `helpers/acceptance-host.mjs`、`session-switch.test.mjs` 的 `createMachine` 调用点
  加 `pushEvent: () => {}`（M1 无消费断言需求）；`foundation-lifecycle.test.mjs`
  重写（真实 events 模块 + 新装配/关闭序断言）。
- **backend（M2 并行）**：`imi_backend_start(config, {logger, input})` 注入；
  core 侧不再有 `imi_core_input` 可 import。`backends/manual` 的 re-export 与
  `tests/l4/harness.mjs` 的改造归 M2。

## 9. 测试

新增（`tests/events-*.test.mjs`，22 例，含评审补充 3 例）：

- queue：FIFO 顺序、park/notify 唤醒、close 唤醒 null + 丢弃返回、close 后 push
  no-op、close 幂等；**评审补充 2 例**：push 只唤醒一个等待者（另一个继续 park）、
  close 唤醒全部等待者为 null（双等待者边角）；
- loop：逐事件顺序 + close 退出、同步抛错/异步 reject 隔离（warn + 一条
  ERROR_TEXT + 循环继续）、async handler await 定序、close 后在途 handler 完成再
  退出、双启动同步 throw、构造 fail-fast；
- send actor：enqueue 顺序 + 每序号 Sent 事件、false 补偿插队首且补偿项无事件、
  FAIL_TEXT 失败不递归、throw 按 false 补偿、close settle false + 事件回送 + 在途
  保留结果 + close 后 enqueue seq=0、构造 fail-fast；**评审补充 1 例**：补偿气泡排在
  失败消息之后入队的消息之前（插队首 vs 后续入队项的顺序）；

改写：`foundation-lifecycle.test.mjs`（装配序、start 期间入站按序处理、非字符串
input 回调、迟到 no-op、shutdown 丢弃计数、失败清理含在途事件完成、shutdown 固定
序/幂等/容错）；`foundation-imports.test.mjs`（events 骨架文件守卫取代旧
「no src/events.mjs」守卫）。

结果：**全量 `npm test` 全绿**——1576 tests / 1575 pass / 1 skip / 0 fail
（基线 1563/1562/1；净增 13：+22 events 用例（含评审补充 3 例）、+1 lifecycle 用例、
-7 port 用例、-5 send-chain 用例，M2 的 backend 适配另计）。`npm run test:l4` 依赖
M2 已完成的 manual `getInput()` 改造，本轮未跑（l4 需要真实 dsh 环境，归 lead 验证）。

## 10. 已知边界 / 后续（Wave 2 输入）

- `sent` 事件消费接口空实现（`dispatchEvent` default 分支）——Wave 2 交互事件化
  时补「token 在等哪个序号」台账与 fail-closed 逻辑。
- `host`/`tick`/`marker` 无生产者——M3 批量丢弃与 timer 入队化时接入。
- input tail 串行与 loop 串行的双保险冗余——M4 删除 tail 时以全量测试为证。
- l4（`npm run test:l4`）依赖 manual backend 的 `getInput()`（M2 已改造）；
  l4 套件需要真实 dsh 环境，归 lead 验证。
