# `/pending`：回合运行中排队消息（实现设计）

> 依据：[命令与配置](../requirements/commands-and-config.md) `/pending` 节（解析、门禁、三个子命令、
> 编号、文案）、[输入、插话与 `/esc`](../requirements/input-turn-control.md) §2/§3.3/§6、
> [状态显示与转变时序](../requirements/status-flow.md) §1.1/§1.2/§3.3/§7「排队消息」条、
> [完整块与输出顺序](../requirements/output-flow.md) §3.2.2.2 例外条款/§3.2.2.3/§3.3。
> 已拍板：文案 `[排队消息] 已拉起新回合`；`/pending` 条目计入「等待中的用户输入」；宿主缺
> `ctx.agents.turnBoundaryOf` 时恒拒绝。
> 纪律：零 DSH import；事件循环是唯一状态变更者；listener 只入队；loop 永不 await 平台发送。
> 不新增事件类型、气泡种类、状态规则、flush 类型、临时零间隔原因——`/pending` 完全搭现有轨道。

## 1. 目标与边界

新增核心命令 `/pending [add <消息内容> | list | remove <编号>]`：回合运行中把一条消息以 followup
排到当前回合之后（dsh-tui 的 Tab）、列出未 claim 的排队消息、按稳定编号撤回。`/pending [add]`
产生的消息是**普通用户消息**（开计数格、进投递台账、按既有规则 claim/丢失、被非锚点 claim 时发成功气泡），
**唯一例外**是不触发用户输入临时零间隔。实现上只有四件事：命令与解析、in-turn 门禁、投递路径的
「排队」变体、台账的两个只读/结算方法加一个 `pending` 标记字段。

**不做**：`/pending clear`（`/esc` 已覆盖）；排队预览气泡、Alt+↑ 取回、dock；新事件/新气泡种类/
新零间隔原因；重放/重试/恢复；从宿主 `inbox.nextTurn` 反查列表（台账是唯一权威）；空闲时排队
（自动唤醒）；按「当前队列顺序」编号；`remove` 等 `agent/inbox/discarded` 事件再结算；`remove`
成功另发回执；对 DSH 把 steer 改投 next-turn 的宿主内部重分类做识别（见 §3.11，按来源选后无需识别）。

## 2. 逐文件改动清单

### 2.1 `src/input/slash.ts` — 解析

```ts
/** /pending 参数（args 已 trim）。 */
export type PendingArgs =
  | { kind: 'add'; text: string }
  | { kind: 'list' }
  | { kind: 'remove'; no: number }

/** 空 → null（用法错误）；首 token 是 list / remove / add 按子命令，否则整个参数是消息内容。
 *  list 忽略多余参数；remove 恰好一个编号类自然数（parseIndexToken，不接受 -1）；
 *  add 去掉 `add` 与紧跟的一个空白后 trim 为正文，空 → null。消息内容不再二次解析。 */
export function parsePendingArgs(args: string): PendingArgs | null
```

实现（放在 `parseIndexToken` 之后，与其它命令解析同组）：

```ts
export function parsePendingArgs(args: string): PendingArgs | null {
  if (args === '') return null
  const cut = args.search(/\s/u)
  const head = cut === -1 ? args : args.slice(0, cut)
  const rest = cut === -1 ? '' : args.slice(cut + 1)
  if (head === 'list') return { kind: 'list' }
  if (head === 'remove') {
    const tokens = rest.trim().split(/\s+/u).filter(token => token !== '')
    if (tokens.length !== 1) return null
    const no = parseIndexToken(tokens[0])
    return no === null ? null : { kind: 'remove', no }
  }
  if (head === 'add') {
    const text = rest.trim()
    return text === '' ? null : { kind: 'add', text }
  }
  return { kind: 'add', text: args }
}
```

- 职责：参数语法全部在 input 层收敛（与 `parseSessionsWindow` 同向）；handler 只消费判别联合。
- 编号复用 `parseIndexToken`（自然数、拒绝 `-1`、超大数归用法错误），不新写数字解析。
- `add` 只去掉**一个**空白再 trim：`/pending add   a  b` → `a  b`（内部空白保留，两端 trim）。

### 2.2 `src/session/controller.ts` — in-turn 门禁

```ts
// SessionController 接口，isRunning 之后：
/** /pending 门禁：存在开放回合——agent.status === 'running' 且
 *  ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq !== null。
 *  读取失败、宿主无该投影、返回 undefined 一律按 false（与 isRunning 的「失败按 running」方向相反）。 */
inTurn(): boolean
```

实现（`isRunning` 之后，返回对象里紧随 `isRunning`）：

```ts
function inTurn(): boolean {
  if (state.active === null) return false
  const agent = state.active.agent
  // gate 用：状态读取失败按「不在回合内」保守拒绝。
  return safe(() => {
    if (agent.status !== 'running') return false
    const boundary = ctx.agents.turnBoundaryOf(agent.session)
    return boundary !== undefined && boundary.openTurnStartSeq !== null
  }, false)
}
```

- 职责：宿主读取归 controller（`isRunning`/`statusFields` 同类）；commands 只问布尔。
- 宿主缺 `turnBoundaryOf`：调用抛 `TypeError` → `safe` 回 `false`，无需单独 feature-detect 分支；
  `presets/index.ts` 的 `sessionStarted` 已用同一投影。`host.ts` 把返回类型声明为
  `TurnBoundary | undefined`，故显式判 `boundary !== undefined`（不能写 `?.openTurnStartSeq !== null`——
  `undefined?.x` 得 `undefined`，会误判为开放）。
- 覆盖：空闲、无会话、idle 手动压缩（status idle）、turn 间隙与退场窗口（status running 但
  `openTurnStartSeq === null`）全部拒绝；等待审批/问卷由 `handleOne` 第 0 步拦截，与本门禁无关。

### 2.3 `src/output/delivery.ts` — 台账字段与只读列表

```ts
/** /pending 排队标记（不可变）：稳定编号（machine 分配）与正文。 */
export interface PendingMark {
  readonly no: number
  readonly text: string
}

export interface LedgerEntry {
  claimed: boolean
  /** 登记时按 steer + running 置位，claim 时清零；inputDeliveryFailed 据此选失败文案。 */
  steer: boolean
  /** 仅 /pending 排队消息有；onClaimed 据此选成功文案。 */
  pending?: PendingMark
}

/** 尚未 claim 的排队消息，编号升序（Map 迭代序 = 登记序 = 编号序，条目只删不重插）。 */
export function pendingList(ledger: Ledger): PendingMark[]
```

- 保留 `steer` 布尔不动（claim 时清零、供失败文案）；`pending` 标记不可变，`onClaimed` 据此选成功文案。
  不引入投递位置字段：成功气泡按来源选（§3.8）。
- `pendingList` 与 `firstPendingId`/`hasPending` 同为 ledger 纯函数；返回副本，不暴露内部对象。

### 2.4 `src/output/machine.ts` — `inputBegin` 选项、`pendingList`、`removePending`、`onClaimed`、计数器

**`MachineState` 新增**（`idSeq` 旁）：

```ts
/** 下一条 /pending 排队消息的编号；只在 resetOutputState 清零（/esc 与自然耗尽不清）。 */
pendingSeq: number
```

**`Core` 接口**（`inputBegin` 签名变更 + 两个新方法；选项类型导出供 delivery.ts 复用）：

```ts
/** inputBegin 选项：steer = 投到 next-step，否则 next-turn；
 *  queued = /pending 排队消息——登记稳定编号与正文，并跳过用户输入原因与 restart。 */
export interface InputBeginOptions {
  steer?: boolean
  queued?: { text: string }
}

export interface Core {
  // …
  inputBegin(id: string, options?: InputBeginOptions): boolean
  /** 尚未 claim 的 /pending 排队消息，编号升序。 */
  pendingList(): ReadonlyArray<PendingMark>
  /** /pending remove：从宿主 inbox 撤回编号 no 的未 claim 排队消息并当场结算
   *  （[INFO]，唤醒锚点为 [WARNING]）。编号不存在 / 已 claim / 宿主未撤回或抛错 → false，不碰台账、不提示。 */
  removePending(no: number): boolean
  // …
}
```

**`inputBegin`**（`machine.ts:1102`）：

```ts
function inputBegin(machine: MachineState, id: string, options: InputBeginOptions = {}): boolean {
  if (machine.closed) return false
  if (machine.delivery.entries.has(id)) {
    machine.deps.logger.warn('inputBegin: duplicate message id')
    return true
  }
  const steer = options.steer === true
  // 排队消息不进入当前回合：不开用户输入原因、不 restart（restart 会 cancelTimer 后重新 ensureTimer，
  // 即重置聚合定时器 deadline，让每次 /pending add 把当前回合的输出再推迟一个间隔）。
  // 零间隔由它被 claim 时新回合的 turn/start 原因触发（output-flow §3.2.2.3）。
  const pending = options.queued === undefined ? undefined : { no: machine.pendingSeq++, text: options.queued.text }
  register(machine.delivery, id, {
    claimed: false,
    steer: steer && machine.status === 'running',
    pending,
  })
  if (pending === undefined) {
    noteUser(machine.zero)
    restart(flushView(machine))
  }
  return true
}
```

- 编号在 `register` 的同一表达式里由 `pendingSeq++` 分配：编号只有一个来源。

**`onClaimed`**（`machine.ts:998`，只换文案选择，顺带收窄类型）：

```ts
function onClaimed(machine: MachineState, message: { id: string }) {
  const looked = claim(machine.delivery, message.id)
  if (!looked.found) return
  const entry = looked.entry
  if (entry === undefined || entry.claimed) return // 重复 claim：no-op，不得二次发成功气泡
  entry.claimed = true
  entry.steer = false // claim 后不再用插话失败文案
  if (message.id === machine.runAnchor) return
  // 成功气泡按来源选文案（input-turn-control §3.3）：只有 /pending 排队的消息用 [排队消息]。
  enqueue(machine, entry.pending !== undefined ? FOLLOWUP_OK_TEXT : STEER_OK_TEXT)
}
```

**撤回公共体 + `removePending`**（`withdrawUnclaimed` 旁，`machine.ts:562`）：

```ts
/** 从宿主 inbox 撤回一条未 claim 的消息并当场结算（withdrawUnclaimed 与 removePending 共用）。
 *  宿主删除成功会同步 emit agent/inbox/discarded，这里当场结算，晚到的 discarded 因条目已删而 no-op。
 *  宿主未撤回（false）或抛错 → false，不碰台账。 */
function withdrawOne(machine: MachineState, id: string): boolean {
  const withdraw = machine.deps.withdraw
  if (withdraw === undefined) return false
  let removed = false
  try {
    removed = withdraw(id)
  } catch (error) {
    machine.deps.logger.warn('withdraw failed', { id, error: error instanceof Error ? error.message : String(error) })
    return false
  }
  if (!removed) return false
  reportDiscard(machine, id)
  return true
}

function withdrawUnclaimed(machine: MachineState): void {
  for (const [id, entry] of [...machine.delivery.entries]) {
    if (entry.claimed) continue
    withdrawOne(machine, id)
  }
}

/** /pending remove：按稳定编号定位未 claim 的排队条目 → withdrawOne（成功即 reportDiscard：
 *  删台账、settleUser、按 runAnchor 选 [INFO]/[WARNING]）。三种失败共用 false。 */
function removePending(machine: MachineState, no: number): boolean {
  for (const [id, entry] of machine.delivery.entries) {
    if (entry.pending === undefined || entry.pending.no !== no || entry.claimed) continue
    return withdrawOne(machine, id)
  }
  return false
}
```

**`resetOutputState`**（`machine.ts:1166`，`machine.zero = zeroClearAll()` 旁加一行）：

```ts
  machine.pendingSeq = 0 // 排队编号随台账一起作废（/esc、自然耗尽不经 reset，编号继续）
```

**`createMachine` 返回对象**新增两项；`machine` 初始状态 `pendingSeq: 0`；`texts` 导入 `FOLLOWUP_OK_TEXT`；
`delivery.js` 导入 `pendingList as ledgerPendingList, type PendingMark`：

```ts
    pendingList: () => ledgerPendingList(machine.delivery),
    removePending: (no) => removePending(machine, no),
```

- `inspect()` 不改：测试经 `pendingList()`/成功文案即可断言编号与 `pending` 标记。
- `reportDiscard`/`settleUser`/`failClaimed`/`failAll`/`onStatus`/`withdrawUnclaimed` 语义零改动；
  `/pending` 条目在台账里就自动计入 `ledgerSize === 0` 判据（「等待中的用户输入」）。

### 2.5 `src/output/texts.ts`

```ts
/** /pending 排队消息被非锚点 claim 时的成功气泡（input-turn-control §3.3；按来源选，不按投递位置）。 */
export const FOLLOWUP_OK_TEXT = '[排队消息] 已拉起新回合'
```

紧跟 `STEER_OK_TEXT`。两种成功文案是同一类气泡（running-only 状态气泡、消息终态、只关自己的格）。

### 2.6 `src/input/delivery.ts` — 三条路径共用代码

```ts
import type { InputBeginOptions } from '../output/machine.js'

export interface DeliveryDeps {
  session: {
    currentAgent(): (DeliveryAgent & { status: string }) | null
    ensureSession(): Promise<DeliveryAgent & { status: string }>
  }
  output: {
    inputBegin(id: string, options?: InputBeginOptions): boolean
    noteDirectWake(id: string): void
    clearDirectWake(id: string): void
    inputDeliveryFailed(id: string, reason: string): void
  }
  logger: Logger
  isClosed: () => boolean
}

/** 投递路径（input 层概念）。 */
type DeliveryPath = 'steer' | 'wake' | 'queued'

export function makeUserMessage(text: string): UserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/** 台账登记：路径 → inputBegin 选项（queued 带正文，machine 据此跳过用户输入原因与 restart）。 */
function inputBeginFor(deps: DeliveryDeps, message: UserMessage, path: DeliveryPath): boolean {
  if (path === 'queued') {
    return deps.output.inputBegin(message.id, { steer: false, queued: { text: message.content[0].text } })
  }
  return deps.output.inputBegin(message.id, { steer: path === 'steer' })
}

/**
 * 宿主投递（调用点保证同步段内）：路径 steer → agent.steer；wake/queued → agent.followup。
 * 宿主同步抛错 → inputDeliveryFailed（steer 用「投递失败」，followup 用「会话不可用」）。
 * @returns 是否投递成功
 */
function deliverNow(deps: DeliveryDeps, agent: DeliveryAgent, message: UserMessage, path: DeliveryPath): boolean {
  const { output, logger } = deps
  if (path === 'steer') {
    try {
      agent.steer(message)
    } catch (error) {
      logger.warn('[dsh-imi:input] steer failed: %o', error)
      output.inputDeliveryFailed(message.id, '投递失败')
      return false
    }
    return true
  }
  if (path === 'wake') output.noteDirectWake(message.id)
  let delivered = true
  try {
    agent.followup(message)
  } catch (error) {
    logger.warn('[dsh-imi:input] followup failed: %o', error)
    output.inputDeliveryFailed(message.id, '会话不可用')
    delivered = false
  }
  if (path === 'wake' && agent.status === 'idle') output.clearDirectWake(message.id)
  return delivered
}

/**
 * /pending add：把消息排到 next-turn（commands-and-config `/pending`）。同步；agent 由 inTurn 门禁
 * 保证存在，缺失按失败。
 * @returns 同步投递是否成功（false = 未登记或宿主抛错，失败提示已由 machine 发出）
 */
export function deliverQueued(deps: DeliveryDeps, text: string): boolean {
  const agent = deps.session.currentAgent()
  if (agent === null) return false
  const message = makeUserMessage(text)
  // ---- 同一同步段：从这里到投递结束禁止 await ----
  return inputBeginFor(deps, message, 'queued') && deliverNow(deps, agent, message, 'queued')
}

export async function deliverMessage(deps: DeliveryDeps, text: string): Promise<void> {
  const agent = deps.session.currentAgent()
  const message = makeUserMessage(text)

  if (agent !== null) {
    const path: DeliveryPath = agent.status === 'running' ? 'steer' : 'wake'
    // ---- 同一同步段：从这里到投递结束禁止 await ----
    if (inputBeginFor(deps, message, path)) deliverNow(deps, agent, message, path)
    return
  }

  if (!inputBeginFor(deps, message, 'wake')) return
  let created: DeliveryAgent
  try {
    created = await deps.session.ensureSession()
  } catch (error) {
    deps.logger.warn('[dsh-imi:input] ensureSession failed: %o', error)
    deps.output.inputDeliveryFailed(message.id, '会话不可用')
    return
  }
  if (deps.isClosed()) return
  // ---- 同一同步段：从这里到投递结束禁止 await ----
  deliverNow(deps, created, message, 'wake')
}
```

- 把原 `deliverMessage` 内联的两段「登记 + 调宿主」提成 `inputBeginFor`/`deliverNow` 两个单一职责函数；
  三条路径（steer / wake / queued）只在 `DeliveryPath` 上分叉，不再复制 try/catch 与唤醒记账
  （`DeliveryPath` 是 input 层的投递路径：steer / wake / queued）。
- `deliverMessage` 的对外形状与行为不变（`Promise<void>`；steer 推导、`noteDirectWake`/
  `clearDirectWake` 时机、失败文案逐字保留）。排队路径**不**走 `deliverMessage`：它必须同步返回
  成功与否给 handler（§3.5）。
- 零 DSH import：`InputBeginOptions` 是 `import type`。

### 2.7 `src/input/index.ts` — 装配

```ts
// InputControllerDeps.output：
output: Pick<Core, 'inputBegin' | 'noteDirectWake' | 'clearDirectWake'
  | 'inputDeliveryFailed' | 'sendRealtime' | 'currentCtx' | 'pendingList' | 'removePending'>

// required 表追加三项：
['session.inTurn', session?.inTurn], ['output.pendingList', output?.pendingList], ['output.removePending', output?.removePending],

// deps 对象只建一次（handleOne 与 deliverQueued 共用）：
const deliveryDeps = { session, output, logger, isClosed: () => closed }
const commands = createCommands({ /* … */, deliverQueued: text => deliverQueued(deliveryDeps, text) })
// handleOne 末尾：await deliverMessage(deliveryDeps, text)
```

- commands 不需要知道投递依赖；`deliverQueued` 在 composition 处绑定，`CommandsDeps.output` 只需
  `pendingList`/`removePending`。

### 2.8 `src/input/commands.ts` — handler

```ts
// CommandsDeps：
output: Pick<Core, 'sendRealtime' | 'currentCtx' | 'pendingList' | 'removePending'>
/** /pending add 的排队投递（index.ts 绑定 delivery.ts 的 deliverQueued）；返回同步投递是否成功。 */
deliverQueued: (text: string) => boolean

// 列表格式化（rewindListText 旁；list 与 add 受理回复共用）：
/** /pending 列表：每行 `<编号>. <正文首行预览>`；空 → PENDING_EMPTY。markdown 下走 reply 默认段落化（同 /rewind 列表）。 */
function pendingListText(items: ReadonlyArray<PendingMark>): string {
  return items.length === 0 ? T.PENDING_EMPTY : items.map(item => `${item.no}. ${previewOf(item.text)}`).join('\n')
}

// handlers 表（esc 之后）——全程同步，不 await；门禁先于解析（与 /rewind、/tree、/model、/preset 一致）：
pending(raw) {
  if (!session.inTurn()) {
    reply(T.PENDING_NOT_RUNNING)
    return
  }
  const args = parsePendingArgs(raw.trim())
  if (args === null) {
    reply(T.PENDING_USAGE)
    return
  }
  switch (args.kind) {
    case 'list':
      reply(pendingListText(output.pendingList()))
      return
    case 'remove':
      // 成功时 [INFO] 由 machine 发出，不另回执；失败三种共用一条文案。
      if (!output.removePending(args.no)) reply(T.pendingNotFound(args.no))
      return
    case 'add': {
      // 同步段：门禁 → 登记 → 投递 → 列表回复；投递失败时 machine 已发 [INFO]，不回列表。
      if (!deliverQueued(args.text)) return
      reply(pendingListText(output.pendingList()))
    }
  }
},
```

- imports：`parsePendingArgs`（`./slash.js`）、`previewOf`（`../session/family.js`，该模块已被引用）、
  `import type { PendingMark }`（`../output/delivery.js`，与 `Core.pendingList()` 同一类型，不再内联）。
- 头注释「24 条核心命令」→「25 条」，并补一句唯一例外（`/pending [add]` 经 `deliverQueued`
  产生排队消息）。
- 门禁先于解析（lead 评审 2026-12-17）：与 `/rewind`、`/tree`、`/model`、`/preset` 一致——门禁拒绝时
  不检查参数，无会话时 `/pending`（无参）回门禁文案而非用法；用法错误用例在 in-turn 下才会到达。

### 2.9 `src/input/texts.ts` / `src/input/command-catalog.ts`

```ts
// texts.ts 末尾新段：
export const PENDING_USAGE = '用法：/pending [add <消息内容> | list | remove <编号>]'
export const PENDING_NOT_RUNNING = '当前没有运行中的回合；/pending 在回合运行中排队。'
export const PENDING_EMPTY = '当前没有排队的消息。'
export const pendingNotFound = (no: number): string => `没有找到该排队消息：${no}。`

// command-catalog.ts，esc 之后（即 /help 顺序）：
{ name: 'pending', usage: '[add <消息内容> | list | remove <编号>]', description: '回合运行中排队、查看、撤回排队消息' },
```

`/help` 行由 `helpLine` 自动生成：`/pending [add <消息内容> | list | remove <编号>] — 回合运行中排队、查看、撤回排队消息`。

## 3. 关键决策与被否方案

1. **pending 分支同时跳过 `noteUser` 和 `restart`**。`restart`（`flush.ts:107`）先 `cancelTimer` 再
   `ensureTimer`，后者在没有 timer 时以「现在 + 生效值」重新武装——即重置 deadline。保留它会让每次
   `/pending add` 把当前回合已聚合的 FIFO 再推迟一个间隔，违反「当前回合输出仍按配置间隔聚合」。
   tmp_req §3.1「restart 可保留」不成立。跳过的钥匙是具名选项 `queued`，调用点（`inputBeginFor`）可见。
2. **具名选项 `queued: { text }`，不用 `pending: true` 布尔**。例外要在 `inputBegin` 调用点可见，
   且需要携带正文；编号由 machine 的 `pendingSeq` 分配（单一来源），handler 经 `pendingList()` 拿到编号，
   `inputBegin` 不必改返回值。
3. **`removePending(no): boolean`**。三种失败（编号不存在 / 已 claim / 宿主未撤回或抛错）对用户只有
   一句话「没有找到该排队消息」，枚举结果类型是死重量；成功路径与 `withdrawUnclaimed` 共用新提的
   `withdrawOne`（提取公共代码），结算复用 `reportDiscard`（删台账、`settleUser`、`runAnchor` 选文案）；
   晚到的 `agent/inbox/discarded` 因条目已删自然 no-op，不等事件再结算。
4. **计数器只在 `resetOutputState` 清零**。编号必须稳定：`/esc` 清 inbox 后同一会话继续用，旧编号不能
   指向新消息；自然耗尽同样不重置。reset 对应 `/new`/`/resume` 切换、主 agent 替换（attach/disposed/
   close），台账整体作废，编号随之作废——与「编号随 reset 作废并从 0 重新分配」一致。
5. **不在 `commands.ts` 直接调 `agent.followup`**。投递位置推导、失败文案、直接唤醒记账是 `delivery.ts`
   的单一职责，普通输入与排队输入共用 `inputBeginFor`/`deliverNow`；commands 只消费「成功与否」。
6. **`list` 无表头**。需求只定义「每行 `<编号>. <正文>`」与空态文案；`add` 受理回复复用同一格式化函数，
   每次排队都带一行表头是噪声；`/rewind` 有表头因为它是选择器，`/pending list` 是队列快照。
7. **排队投递独立成同步函数 `deliverQueued(deps, text): boolean`，而不是给 `deliverMessage` 加
   `{ queued }` 选项返回 `Promise<boolean>`**。handler 全程不得 await（门禁 → 登记 → 投递 → 回复必须在
   同一同步段，中间不能让 `claimed`/`turn/end` 事件插入），而 `async` 函数的结果只能经 Promise 读到；
   排队路径天然同步（有 agent、无 `ensureSession`）。
8. **成功气泡按来源选（`pending` 标记），不按投递位置**。lead 裁决（2026-12-17）：`[排队消息] 已拉起新回合`
   只给 `/pending` 来源；其它非锚点消息（steer、压缩/维护 latch 第 2 条起等）仍是 `[插话] 已进入当前回合`。
   被否：`placement` 由 `steer` 选项推导——会让不用 `/pending` 的用户在 latch 场景看到文案变化。
   因此不引入 `placement` 字段，既有测试的成功文案期望不变（`output-delivery` 另加一条守卫：非排队
   followup 被非锚点 claim 仍 `STEER_OK_TEXT`）。
9. **`inTurn()` 用 `safe(…, false)`，与 `isRunning()` 方向相反**。门禁必须保守：读不到就拒绝。缺
   `turnBoundaryOf` 时 `TypeError` 被 `safe` 吞成 `false`，不需要兼容分支。被否：缺投影时退化为
   `status === 'running'`（会把 turn 间隙放进来，且与「失败按 running」的兜底混用）。
10. **`pendingList()` 返回 `{ no, text }` 原始数据，`previewOf` 格式化放 `commands.ts`**。machine 只
    产出固定文案；带用户内容的列表格式化归 input 层（`rewindListText`/`sessionsText` 同类）。
11. **abort re-kick 改投的消息不是边缘**。按来源选后，DSH 在 abort 窗口内部改投 next-turn 的消息仍按
    `[插话]` 显示（它不是 `/pending` 来源），不需要识别宿主内部重分类；status-flow §3.1 已写明。
12. **`deliverQueued` 经 index.ts 绑定注入，而不是把 `CommandsDeps.output` 的 Pick 扩到四个 input 方法**。
    commands 不该拿到 `noteDirectWake` 等投递内部面。

其它已否（与 tmp_req §4 一致，不赘述）：全局替换成功气泡文案；仅用 `status === 'running'` 门禁；
`list`/`remove` 当普通消息或开格；等 `discarded` 再结算；另发「已移除」回执；顺序编号；从
`inbox.nextTurn` 反查；空闲也允许；受理即触发零间隔；受理不回执或另发确认文案；`/pending clear`。

## 4. 状态与计数走查

受理链（全程同步，loop 的 `await handleInput` 在 handler 返回后才续）：

```text
inbound '/pending add A'
 → handleOne：interactions 非 active → parseSlash 命中 pending → commands.run
 → pending：session.inTurn() 为真 → parsePendingArgs → { add, 'A' }
 → deliverQueued：currentAgent → makeUserMessage
    → inputBeginFor → Core.inputBegin(id, { steer:false, queued:{ text:'A' } })
        register { claimed:false, steer:false, pending:{ no, text } }
        跳过 noteUser / restart                                   ← 唯一的新分支
    → deliverNow：agent.followup(message)   （同步抛错 → inputDeliveryFailed → [INFO]，返回 false）
 → true → reply(pendingListText(output.pendingList()))             （sendRealtime，不 await）
```

逐场景（tmp_req §2.8 的表）：

| 场景 | 代码路径 | 气泡 | 计数 | 复用情况 |
|---|---|---|---|---|
| `/pending [add]` 受理 | §2.8 handler → `deliverQueued` → `inputBegin(queued)` 跳过 noteUser/restart → `agent.followup` | 列表回复（实时） | +1 | `inputBegin` 的 closed/duplicate 守卫、`register` 原样 |
| 运行中被 claim（非锚点） | `agent/inbox/claimed` → `onClaimed`：置 claimed、清 steer；`id ≠ runAnchor` → 有 `pending` 标记 → `FOLLOWUP_OK_TEXT` | `[排队消息] 已拉起新回合` | −1 | `onClaimed` 原路径，只换文案选择 |
| claim 开新回合 | `turn/start` → `onTurnStart`：`noteTurn` + 激活 flush | 新回合首条非空 A 立即发 | — | 零间隔原因集合不变 |
| abort re-kick 成为锚点 | `onStatus(running)`：`direct` 为空 → `firstPendingId` → `runAnchor` | 无成功气泡；该 run 的 idle 标记 | 由 idle 标记 −1 | 原路径 |
| claim 后未进入模型 | `onAssistantMessage` → `failClaimed` | `[WARNING]`，不扣 | — | 原路径 |
| `/esc` | `runEsc` → `agent.cancel` → 宿主同步 emit `discarded`×N → `onDiscarded` → `reportDiscard` → `settleUser` | 每条 `[INFO]` | 每条 −1 | 原路径；`pendingSeq` 不动 |
| `/resume`/切换 reset | `resetOutputState` → `failAll` + `pendingSeq = 0` | 每条 `[INFO]` | 每条 −1 | 原路径 + 清零 |
| `running → idle` 仍未领取 | `onStatus(idle)` → `withdrawUnclaimed` → `withdrawOne` → `reportDiscard`（在清 `runAnchor` 之前） | 每条 `[INFO]`（锚点 `[WARNING]`），先于 idle 标记 | 每条 −1 | 原路径 |
| 同步投递失败 | `deliverNow` catch → `inputDeliveryFailed`（`steer:false` → `DISCARD_TEXT`；删台账；`settleUser`）→ `deliverQueued` 返回 false → 不回列表 | `[INFO]` | −1 | 原路径；编号已消耗 |
| `/pending remove` 成功 | `removePending` → `withdrawOne` → `deps.withdraw` → `inbox.remove`（宿主同步 emit `discarded`）→ `reportDiscard`（删台账、`settleUser`、`runAnchor ? WARN : INFO`）→ 晚到 `discarded` no-op | `[INFO]` | −1 | 与 `withdrawUnclaimed` 同一 `withdrawOne` |
| remove 三种失败 | 编号不存在（循环不命中）/ 已 claim（`continue`）/ `withdraw` 返回 false 或抛错（catch）→ `false` → `reply(pendingNotFound)` | 实时错误 | 无 | — |
| `/pending list` | `pendingList(ledger)` → `pendingListText` → `reply` | 实时回复 | 无 | `reply` 默认段落化 |

确认：

- **无新增状态**：只有 `MachineState.pendingSeq`（一个计数器）与台账条目的 `pending` 一个字段；
  没有新的 `zero` 原因、没有新的气泡种类、没有新的 flush 类型。
- **「等待中的用户输入」**：`settleUser`/`adoptTargets` 以 `ledgerSize === 0` 判定，`/pending` 条目在
  台账里就天然计入；`remove` 成功后 `reportDiscard` → `settleUser` 按 3.2.2.2 的结束条件收尾
  （无等待输入、无可见锚点、无目标 A 时结束）。不需要额外 `restart`：生效 0 期间 FIFO 必空、timer
  已取消，原因清除后生效值回到配置值也无需武装，下一个块入队由 `pump` 启动 timer。
- **计数平衡**（status-flow §1.2）：受理 +1；非锚点 claim 成功气泡 −1；锚点由 idle 标记 −1；
  `/esc`/idle 撤回/remove/同步失败各一条 `[INFO]` −1；`[WARNING]` 不扣。

## 5. 测试计划

### 5.1 单测

- **解析**（`tests/input-slash.test.mjs`，`parsePendingArgs`）：`''`→null；`list`/`list x y`→list；
  `remove 0`/`remove +3`→remove；`remove`/`remove -1`/`remove 1 2`/`remove x`→null；`add`→null；
  `add hello`→add `hello`；`add list`→add `list`；`add remove 1`→add `remove 1`；`add /esc`→add `/esc`；
  `hello world`/`/esc`→add 原文；`add   a  b`→`a  b`；`add\nfoo`→`foo`。
- **handler**（`tests/input-gate.test.mjs` + `tests/input-texts.test.mjs`，`input-helpers.mjs` 桩加
  `session.inTurn`、`output.pendingList`、`output.removePending`、state `inTurn`/`pendingList`/
  `removePendingResult`）：门禁先于解析——无会话 `/pending`（无参）→ `PENDING_NOT_RUNNING` 而非用法、
  无 `inputBegin`/`followup`；用法错误用例在 in-turn 下跑（`/pending`、`/pending add`、`/pending remove -1`）；
  `list` 格式化（含 `previewOf` 首行/截断；空 → `PENDING_EMPTY`）；
  `add` 成功 → `followup` 一次 + 列表回复；`add` 投递失败（`followupThrows`）→ `[INFO]` 一条、无回复；
  `remove` 成功无回复、失败回 `没有找到该排队消息：1。`；`/help` 字节级（`golden-texts.mjs` 的
  `helpText()` 与 `input-texts.test.mjs` 的 HELP 各加 `/pending` 行）；`input-gate` 的命令清单加
  `['pending', '']`（该清单本就漏了 `models`，标题数字不必较真）。
- **门禁**（`tests/session-controller.test.mjs`，`session-helpers.mjs` 的 ctx.agents 可注入
  `turnBoundaryOf`）：无 active → false；status idle → false；running + `openTurnStartSeq` 为数 → true；
  running + null → false；`turnBoundaryOf` 抛错 → false；`ctx.agents` 无 `turnBoundaryOf` → false。
- **台账**（`tests/output-delivery.test.mjs`）：`inputBegin({ steer:false, queued:{text} })` 登记
  `steer:false`、`pending.no` 0,1,2…；`pendingList()` 升序、排除已 claim 与非排队条目；`onClaimed`：
  有 `pending` 标记 → `FOLLOWUP_OK_TEXT`，否则（steer 或非排队 followup）→ `STEER_OK_TEXT`，锚点 → 无；
  `resetOutputState` 后编号回到 0，`discarded`/idle 后编号继续。
- **`inputBegin(queued)` 不动 FIFO**（`tests/output-zero.test.mjs` 或 `output-fifo.test.mjs`，
  `createHarness({ outputIntervalSec: 2 })`）：A 入 FIFO（timer 到 t0+2s）→ advance 1s →
  `inputBegin(id, { steer:false, queued:{text} })` → `inspect().fifo.length` 不变、`zero.user === undefined`
  → 再 advance 1s 到原 deadline → 已 flush（若 restart 则 deadline 变 t0+3s、此时未 flush）。
- **`removePending`**（同文件）：成功 → `withdrawn` 含 id、恰一条 `DISCARD_TEXT`、`pendingList()` 为空、
  返回 true，随后 `discarded(id)` 不再发提示；编号不存在 → false 无输出；已 claim → false；
  `withdraw` 返回 false → false、台账不变；`withdraw` 抛错 → false、warn、台账不变；锚点（running→idle
  时 `withdraw` 返回 false，再自动唤醒使排队条目成为 `firstPendingId` 锚点）→ `WARN_TEXT`。
  结束用户原因：普通输入可见后 `turn/end`（`hasVisible=false`）而排队条目未 claim 使原因保留，
  `removePending` 后 `settleUser` 结束原因（「最后一条等待输入且无目标 A」在 machine 层验证——从真实
  handler 走不到：`turn/end` 后即 turn 间隙，门禁先拒绝）。
- **投递**（`tests/input-delivery.test.mjs`）：running agent + `deliverQueued` →
  `['inputBegin', 'followup']`，options `{ steer:false, queued:{ text } }`，无 `noteDirectWake`/
  `clearDirectWake`/`steer`，返回 true；`followupThrows` → `inputDeliveryFailed(id,'会话不可用')`，返回 false；
  无 agent → false；既有三条 `deliverMessage` 路径的调用序断言全部不变。
- **既有测试的期望变更**（均为命令表扩充的直接后果）：`/help` 字节级清单
  （`tests/helpers/golden-texts.mjs`、`tests/input-texts.test.mjs`）加 `/pending` 行；
  `tests/input-gate.test.mjs` 命令清单加 `['pending', '']`，interaction active 用例加 `/pending add x`。
  成功气泡按来源选后，`output-delivery`/`output-probes`/`output-idle-status` 的既有成功文案期望不变
  （`output-delivery` 另加一条守卫：非排队 followup 被非锚点 claim 仍 `STEER_OK_TEXT`）。

### 5.2 验收（新文件 `tests/acceptance/input-pending.test.mjs`；对照 status-flow §7「排队消息」条）

需补 fake（`tests/helpers/acceptance-host.mjs`）：`ctx.agents.turnBoundaryOf(session)` 按 fake session
events 计算投影——`turn/start` 置 `openTurnStartSeq = seq`、`turn/end` 置 null，`lastTurn` = 最近
`turn/start` 的 turn（与 `presets/index.ts` 的 fallback 等价，`/preset` 验收应保持不变）。由此
`finishTurn(agent, 'completed', { idle: false })` 就是「turn 间隙」：status 仍 running 但门禁拒绝。

- 受理：running 中 `/pending add A` → 回 `0. A`；`/pending add B` → `0. A\n1. B`；无成功气泡；
  `inspect().delivery.size` +2；`agent.followupCalls` 两条、`inbox.nextTurn` 两条。
- 拉起：`finishTurn(idle:false)` → `turnStart` → `claimNext` 取到 A → `[排队消息] 已拉起新回合`，
  再 turn → B 同；最后 idle → D；按 +1/+1/+1 −1 −1 −1 归零。
- idle 撤回：M 唤醒、add A/B、claim M、`finishTurn('error')`（idle）→ 两条 `[INFO]` 先于 D，
  `nextTurn` 清空，count 归零。
- remove：成功 → 恰一条 `[INFO]`、无回复；`list` 只剩 `0. A`（编号不变）；`remove 5` / 已 claim 的
  `remove 0` / `remove -1`（用法）/`remove x`（用法）→ 实时错误、无 `[INFO]`、count 不变。
- 门禁：无会话 `/pending list` → 门禁文案且不建会话；idle；手动压缩（`compactMode:'hang'`）；
  turn 间隙（`idle:false`）；审批/问卷等待 → 由 interactions 消费（单测 `input-gate` 的 interaction
  active 用例加 `/pending add x`，分流第 0 步拦截）。
- 解析：`/pending add list` → `0. list`；`/pending list extra` 忽略；`/pending add` 与 `/pending` → 用法；
  `/pending add /esc` → `0. /esc`（`/esc` 不执行）。
- 同步投递失败：把 `h.agent.followup` 换成抛错 → 恰一条 `[INFO]`、不回列表；下一 turn `/pending add C`
  → `1. C`（编号已消耗）。
- 聚合不中断：`outputIntervalSec: 2`，A 入 FIFO 后 `/pending add X` 不 flush、不重置 timer（到原
  deadline 即 flush）；X 在新 turn 被 claim → `turn/start` 激活 flush → `[排队消息]`。
- `/esc` 不清编号：add A → `/esc` → `[INFO]` + 回合结束提示；新 run 中 `/pending add C` → `1. C`。
- steer 仍 `[插话]`（排队期间插入一条普通消息：claim 后 `[插话]`，排队消息在新回合 `[排队消息]`）；
  压缩 latch 第 2 条起的 followup → 仍是 `[插话]`（不是 `/pending` 来源，见 §3.8）：由
  `output-idle-status` 的非锚点 followup 用例覆盖（期望保持 `STEER_OK_TEXT`）。

### 5.3 L4（可选，真实 DSH）

`/pending add` 后让 turn 正常结束：`hasPending` 自动开新 turn，出现 `[排队消息]`；`inbox.remove` 的
同步 `discarded` 不产生第二条提示。

黑盒契约已同步（代码检视 2026-12-17）：`tests/l4/lib/predicates.mjs` 加 `FOLLOWUP_OK`，
`isSteerOk` 改名 `isSuccessBubble`（同时匹配两条成功文案），`isRunningBubble`/`oracle.mjs` 的终态与
running 判定同步认两条文案；`index.mjs`、`status-flow.test.mjs`、lib 自测同步改名。

## 6. 文档改动（只列要点）

- `docs/impl/output-semantics.md`：§7.1 加例外——`inputBegin(queued)` 不调 `noteUser`/`restart`，
  排队条目仍在台账里参与 `ledgerSize === 0` 判定；§10.4/§15 #10 补台账字段（`steer` claim 时清零、
  `pending` 标记）、`withdrawOne` 公共体与 `removePending`；§13 reset 清
  `pendingSeq`；§15 #9 与 `:454` 附近「`[插话]` 成功」措辞改为「成功气泡（按来源选：`/pending` 排队 →
  `[排队消息]`，其余 → `[插话]`）」；§15 #10「claim 时非 anchor 发成功」补文案选择规则。
- `docs/research/evidence-index.md`：Tab → `inbox.next-turn`（`plugin.js:15113`、`:14391`、
  `:2102-2112`、`:2732`；`chunk-IGTC5ICZ.js:3829-3843`）；`ctx.agents.turnBoundaryOf` 投影
  （`dsh-agent/src/projection.ts`；自 0.2.1-rc.2 提供，见 upgrade-guide）；`next-turn` 只在 turn 首个
  preStep claim，故 `turn/start` 先于 `claimed`（`dsh-agent-loop/src/agent.ts:171-190,289-293`；
  `inbox.ts:108-113`）。
- 顺带（可选）：`docs/impl/m3-machine-events.md` §1 的 Core 接口清单补 `pendingList`/`removePending`；
  `CHANGELOG.md` 加 `/pending`（README 已含）。
