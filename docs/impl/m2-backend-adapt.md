# M2：backend 合同适配（实现设计）

> 依据 [backend 合同](../design/backend-contract.md)（下称「新合同」）与 AGENTS.md TODO 1/2/5。
> 目标：11 个 backend（fake-tui、qq、wechat、telegram、feishu、wecom、dingtalk、discord、
> slack、whatsapp、manual）从旧合同（反向 import 核心端口 + backend 自建 FIFO 发送队列）
> 迁移到新合同（start 注入 `{ logger, input }`；send 由 core 串行调用，backend 退化为顺序
> async 函数）。本文是 Wave 1 的工作草稿，评审后归档。

## 1. 新旧合同差异表

| 维度 | 旧合同 | 新合同 | 对 backend 的改动 |
| --- | --- | --- | --- |
| 入站通道 | backend `import { imi_core_input } from '../../../src/port.mjs'`，核心用 `bindCoreInput` 绑定 | `imi_backend_start(config, context)` 注入 `context.input`，backend 保存引用 | 删反向 import；start 校验并保存 `input` |
| start context | `{ logger }`，缺 logger 抛错 | `{ logger, input }`，缺任一 fail-fast | start 增加 input 校验（在配置校验之前） |
| 入站回调语义 | `imi_core_input` 永不 reject、未绑定 warn | 合同 §2：async、有限时间 settle、永不 reject、保序、内部禁止调 send | runtime 的 `callCore` 包装不变（本来就吞错），只是引用来源变了 |
| send 调用方式 | core 可并发调用；backend 自建 FIFO 队列 + 单消费者 pump 保序 | core 保证严格串行（上次 settle 后才发起下次）；backend 写朴素顺序 async | 删 queue/pump/pumping；send 立即派发一次 deliver，逐段发送 |
| 跨调用保序 | backend 义务（队列 + 快照） | core 义务 | 删排序机制；调用序即气泡序 |
| 分段 / footer | backend 义务 | 不变 | 无改动（segmentText 等原样保留） |
| 有限时间返回 | item deadline + timer | 不变 | 保留 timer/deadline/AbortController |
| 失败返回 false 不抛 | backend 义务 | 不变 | 无改动 |
| 无输出点 false | backend 义务 | 不变 | 无改动 |
| stop settle 在途 send | 队列 splice + settle false | 不变，但「在途」只剩一条（串行合同） | stop 只需 settle 当前 item；排队项不存在了 |
| send 内调 input | 禁止 | 不变 | 无改动（入站始终走独立事件回调） |
| 启动时序 | startup gate：start 前 core 先 bind 端口 | core 事件循环先运行，start 期间入站可安全调 `input()` | backend 不感知，删除对 gate 的依赖描述 |

新合同明确不改的：导出函数名（三个）、配置解析、入站过滤/引用拼装/输出点规则、平台
分段长度、各 backend 的重连/重试策略（backend 内部实现自由）。

## 2. 通用改法（11 个 backend 一致的样板）

### 2.1 index.mjs：start 签名与 input 注入

每个 backend 的 `index.mjs` 头部删除：

```js
import { imi_core_input } from '../../../src/port.mjs'   // 删除
```

start 的校验段统一为（各 backend 复制这段小样板，不建共享抽象——铁律 1）：

```js
export async function imi_backend_start(config, context) {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  // ...原有 already-started 守卫、配置解析、runtime 组装
  const next = createRuntime({
    config: parsed,
    logger,
    sendInput: input,      // 原来传 imi_core_input
    ...
  })
}
```

校验顺序：logger → input → already-started → 配置。context 校验先于配置校验，
因为「合同错误」优先于「配置错误」（合同 §11）；现有测试断言的 logger 报错信息
保持原样，新增同款 input 报错信息。

### 2.2 runtime.mjs：send 串行化（删 FIFO 队列）

所有带队列的 backend（fake-tui、qq、wechat、telegram、feishu、wecom、dingtalk、
discord、slack、whatsapp）共用同一形态的改造，以现有代码为准做**等价搬移**：

**删除**：`const queue = []`、`pumping` 标志、`pump()`、`pumpLoop()`（以及 whatsapp 的
`pumpGeneration` 传参、fake-tui 的 `pumpDone`）。排队项的 `queue.splice(0)` 循环
（stop 时清队列）一并删除——串行合同下不存在排队项。

**保留**：item 结构（`{ text, target, deadline, settled, resolve, controller, timer }`）、
deadline timer、`settleItem`/`settle`、`deliver`/`sendChunk`（含分段、限流重试、
per-chat 预算、被动回复额度等平台逻辑）、target/quote 在同步段快照的语义。

**send 改为立即派发**（返回 promise 的形状不变，core 侧 `await` 无感知）：

```js
function send(text) {
  if (/* 未 start / 已 stop / 无输出点 */) return Promise.resolve(false)
  if (typeof text !== 'string' || text.trim() === '') return Promise.resolve(false)

  const target = { /* 同步快照，与旧实现一致 */ }
  const deadline = now() + sendTimeoutMs
  let resolve
  const promise = new Promise((done) => { resolve = done })
  const item = { text, target, deadline, settled: false, resolve, controller: new AbortController(), timer: null }
  item.timer = setTimeout(() => { /* 超时 settle false，与旧实现一致 */ }, sendTimeoutMs)
  item.timer.unref?.()

  currentItem = item                       // 原来是 queue.push(item)
  void dispatchItem(item)                  // 原来是 pump()
  return promise
}

async function dispatchItem(item) {        // 即原 pumpLoop 的单次循环体
  let ok = false
  try {
    await deliver(item)
    ok = !stopped && !item.settled
  } catch (error) {
    if (!item.settled && !stopped) log('warn', `send failed (...)`)
  } finally {
    if (currentItem === item) currentItem = null
    settleItem(item, ok)
  }
}
```

要点：

- **串行下的顺序**：core 逐次 await，`send` 的同步段完成快照与派发，调用序 = 派发序
  = 物理气泡序，无需任何排序机制。若 core 违约并发调用，行为是「并行派发、各自
  deadline 兜底」，不做专门防护（可靠性归 core，铁律 1/2）。
- **stop settle 在途 send**：各 backend 现有 stop 里的「abort currentItem + settle false
  + splice 队列」删掉 splice 后原样保留。abort 让 SDK 请求立刻 reject；timer 兜底
  SDK 不理 abort 的情况；`settleItem` 幂等。
- **stop 是否等待在途 send**：与各 backend 现状保持一致（qq/wecom/… 原本就不等，
  fake-tui 原本 `await pumpDone`——改为 `await` 在途 dispatch 的 promise，因为其
  client.stop() 同步 reject 全部挂起请求，必然有限时间 settle）。

### 2.3 文档改法

每个 backend 只改 `docs/README.md` 与 `docs/protocol.md` 中 grep 命中的段落：

- 「内部 FIFO 单消费者；并发 send 的物理气泡顺序等于调用顺序」→「core 串行调用
  send（上次 settle 后才发起下次）；send 为顺序 async：分段 → 逐条发送 → boolean，
  调用序即气泡序」。
- 「入内部 FIFO」→「按输出点分段顺序发送」。
- `imi_core_input(text)` 表述 → `input(text)`（start 注入的核心回调）。
- 「反向 import src/port.mjs」类句子 →「不 import 任何核心模块；start 由 context
  注入 logger/input」。
- stop 行里「清空队列」→「settle 在途 send 为 false」。

`docs/analysis.md`、`design.md`、`code-review.md`、`design-review.md` 是历史设计记录，
不改（评审快照）。

### 2.4 测试改法

- **fake core 装配**：走 `index.mjs` 的用例从「依赖真实 port / bindCoreInput」改为
  `imi_backend_start(config, { logger, input: fakeInput })`（fake-tui 的
  backend-port-integration 是唯一用真实 port 的，改为注入 fake input，脱离 src/port.mjs）。
- **index 测试**：所有传 `{ logger }` 的 start 调用补 `input`；新增「缺 input
  fail-fast」断言（报错文案与 logger 同款）。
- **删并发用例**：`Promise.all([send, send])`、并发保序、in-flight 期间入队不丢、
  「pump 跳过 deadline 已 settle 的排队项」等队列语义用例，改写为串行等价：
  顺序两次 `await send`，断言气泡顺序与分段连续。
- **补两个用例**（fake-tui 必须有，其余有测试的 backend 顺带，多数已有 stop-settle
  用例只需微调）：
  1. send 串行下顺序保持：两条逻辑消息逐次 await，物理气泡 `A1 A2 B` 顺序正确。
  2. stop settle 在途 send：挂起 SDK 调用 → stop → 在途 send promise 变 false，
     后续 send false。
- 不跑全量 `npm test`；每个 backend 改完跑 `node --test backends/<b>/tests/*.test.mjs`。

## 3. 逐 backend 改法

| backend | start 改动 | 删反向 import | send 串行化改造点 | 测试/文档 |
| --- | --- | --- | --- | --- |
| **fake-tui** | 校验 input；`sendInput: input` | index.mjs:6 | runtime：删 queue/pump/pumpDone；`deliverItem` 立即派发（保留 30s SEND_DEADLINE、分段、outboundQuote 快照）；stop `await` 在途 dispatch | port-integration 改 fake input；send 并发用例改串行；README/protocol 两处 |
| **qq** | 同上（start 有 starting 守卫，保留） | index.mjs:3 | 删 queue/pumping/pumpPromise/pump；`callWithDeadline`、被动 msgId 额度（buildTarget 逐 chunk）原样搬进 dispatchItem；stop 不等在途（原注释保留） | runtime-send 并发用例改串行；index.test 补 input |
| **wechat** | 同上 | index.mjs:6 | 删 queue/pump/pumpLoop；stop 的 currentItem abort+settle 保留，删 splice | runtime-outbound 并发/stop 用例微调；index-shape 补 input |
| **telegram** | 同上 | index.mjs:6 | 删 queue/pump/pumpLoop；awaitBudget/sendChunk（限流重试、per-chat 预算）不动；stop 删 splice | runtime-send 并发用例改串行；index.test 补 input |
| **feishu** | 同上 | index.mjs:6 | 删出站 queue/pump；**入站 pendingInbound 队列保留**（入站保序是新合同 §2 的义务）；stop 删出站 splice | runtime-send 队列用例改串行；index.test 补 input |
| **wecom** | 同上（经 createRuntimeSlot） | index.mjs:6 | 删 queue/pump；stop 保留 currentItem settle、删 splice；slot 逻辑不动 | runtime-send 三个队列语义用例改写；index.test 补 input |
| **dingtalk** | 同上 | index.mjs:6 | 删 queue/pump；sessionWebhook 过期/超时检查不动；stop 删 splice | runtime-send 并发用例改串行；index.test 补 input |
| **discord** | 同上（含 stopped-during-start 守卫） | index.mjs:6 | 删 queue/pump；429 单次重试、unref timer 实现不动；send 的 try/catch 派发保留 | runtime-send 并发/burst 用例改串行；index.test 补 input |
| **slack** | 同上 | index.mjs:7 | 删 queue/pump；sanitize/429 重试不动；stop 删 splice | runtime-send 并发用例改串行；index.test 补 input |
| **whatsapp** | 同上 | index.mjs:6 | 删 queue/pumping/pump/pumpGeneration 传参；`failPendingSends` 只剩 currentItem；`onItemDeadline`（damage 连接）保留；dispatch 时快照 session+generation | runtime-send 并发/队列超时用例改写；index.test 补 input |
| **manual** | 校验并保存 input；新增 `getInput()` 测试访问器 | index.mjs:8 及 re-export | 无队列（本来就没有） | README 重写装配段；根 tests/l4/harness.mjs 改用 `getInput()`（M1 合并前该 harness 无法运行，属预期接缝） |

## 4. 边界与不做的事

- 不改 `src/`（核心侧 M1 并行）：`src/port.mjs` 的删除、lifecycle 传 input、startup
  gate 移除都归 M1。M2 草稿在 M1 未合并时，根级 core 测试（foundation-port、l4 等）
  会红，属预期接缝，由 lead 在合并后跑全量验证。
- `tests/l4/harness.mjs` 是 manual backend 的直接消费者（import 了被删的
  `imi_core_input` re-export），做最小同步：改用 `getInput()`；其可运行性依赖 M1
  传 input，记录于 findings。
- 不新建共享抽象层（如公共「context 校验」模块）：各 backend 复制 6 行样板。
- 各 backend 的可靠性机制（重连、限流重试、deadline、被动额度）一律保留——它们是
  平台约束，不是为并发 send 准备的。
- stop 不做「等待所有在途 SDK 调用真正结束」的强保证：settle false 即满足合同
  （「有限时间以 false settle」），僵尸请求由 deadline timer 兜底。

## 5. 测试结果（草稿自验）

逐 backend `node --test backends/<b>/tests/*.test.mjs`（120s 上限）：

| backend | tests | pass | fail |
| --- | --- | --- | --- |
| fake-tui | 46 | 46 | 0 |
| qq | 68 | 68 | 0 |
| wechat | 55 | 55 | 0 |
| telegram | 90 | 90 | 0 |
| feishu | 80 | 80 | 0 |
| wecom | 87 | 87 | 0 |
| dingtalk | 97 | 97 | 0 |
| discord | 93 | 93 | 0 |
| slack | 105 | 105 | 0 |
| whatsapp | 76 | 76 | 0 |
| manual | —（无测试目录；由 l4 harness 消费） | | |

`grep -rn "port.mjs|imi_core_input|bindCoreInput" backends/` 归零。全量 `npm test`
留待 lead 在 M1+M2 合并后执行。

## 6. 评审关注点

1. 串行合同下 `currentItem` 只有一个槽位——core 违约并发时的行为是否可接受
   （设计立场：可接受，不做防护）。
2. fake-tui stop `await` 在途 send 与其余 backend「不等」的不一致是否保留
   （立场：保留各自现状，最小 diff）。
3. manual 的 `getInput()` 是测试专用导出，超出「三个导出」约束——manual 本就是
   test-only backend（已有 bindSink/isStarted 先例）。
