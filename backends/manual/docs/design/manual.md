# manual backend 设计

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote?)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 经 `backends/shared/src/bubble.ts` 的 `bubbleToText` 降级发送（媒体暂以占位文本代替，不记日志）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法；真实媒体收发在本 backend 的媒体阶段实现时更新。

> 状态：已通过设计审核（审核意见已并入本文），并已按本文实现 `backends/manual/src/index.ts`
> （编译成 `dist/backends/manual/src/index.js`）。本文只做设计，不含实现代码。

manual 不是 IM 平台的 backend：**测试进程本身就是 backend**。它没有平台连接、账号和
消息协议，存在的唯一目的是让核心的 L4 测试（`npm run test:l4`）能在一个进程里驱动
整个核心。因此本设计中"连接方式 / 登录 / 回复预算 / Markdown / 平台限长"一律不适用，
重点在模块划分、导出的行为和测试计划。

## 0. 梳理结果

没有平台调研文档。以下是依据现有实现（`src/index.mjs`、`README.md`）、L4 框架
（`tests/l4/harness.mjs`、`README.md`、`TEST-PLAN.md`、`window-session.test.mjs`）、
`backends/README.md` 与 `docs/design/backend-contract.md` 梳理出的事实，是后面各节的依据。

### 0.1 现有实现

- 模块级单例状态，共 6 个导出：合同三函数 `imi_backend_start` / `imi_backend_stop` /
  `imi_backend_send`，以及测试访问器 `bindSink`、`getInput`、`isStarted`。**没有其它导出**，
  所以需要保留的额外导出就是这三个访问器。
- 测试进程扮演平台的两端：
  - 入站：harness 用 `getInput()` 取到 manual 包装过的 input 回调，调用它提交用户气泡；
  - 出站：harness 用 `bindSink(handler)` 绑定一个处理函数（下称 sink），manual 把每条
    `imi_backend_send(text)` 和窗口回执都交给它。
- 现有实现的出站是一条串行链（send 与回执共用）。这一点与 `backends/README.md` §4
  冲突，取舍见 §10。

### 0.2 L4 怎样使用 manual

- `tests/l4/harness.mjs` 第 21 行：`import { bindSink, getInput, isStarted } from
  '../../dist/backends/manual/src/index.js'`。这是工作区里未提交的修改（原来是 `index.mjs`）；
  在 manual 重写并编译出 `index.js` 之前，L4 无法加载。
- 启动：`bootProfile` 在同一进程内启动真实 DSH profile（`backend: manual`）。核心经
  `src/backends.ts` 的加载表按 `dist/backends/manual/src/index.js` 加载 manual，调用
  `imi_backend_start(config, { logger, input })`。随后 harness 检查 `isStarted() === true`
  （否则报 "manual backend did not start"），再绑定 sink。L4 profile 不传任何 manual 配置键。
- sink 处理函数（harness 第 98–110 行）：调用时**同步**把文本记入 `h.bubbles` 并交给状态
  oracle；没有 `setSendHandler` 时返回 `true`，否则返回 `(await sendHandler(text)) !== false`。
  测试用 `setSendHandler` 让 send 返回 `false`（核心随即发出固定的
  `[发送失败] 消息未送达。`，见 `send-control.test.mjs`）或返回挂起的 Promise（模拟慢平台）。
- 提交输入：`h.input(text)` / `h.say(text)` → `getInput()`（不是函数则报错）→ `await submit(text)`。
- `close()`：先解绑 sink，再关闭 profile；核心在 shutdown 中调用 `imi_backend_stop()`。
- L4 在同一进程里顺序地 start / close 多次，所以 manual 必须支持 stop 之后再次 start，
  且每次都是全新状态。
- **模块实例只有一个**：harness 的 `bindSink` 能作用于核心加载的那份 manual，前提是两侧
  导入的是同一个模块实例。这依赖以下条件，破坏任何一条都会让 L4 报 "manual backend did
  not start"：
  - dsh 从仓库路径加载插件（`scripts/setup-profile.mjs`：
    `dsh plugin --profile <p> add <repoRoot>`），核心的 `dist/src/backends.js` 由此解析出
    `dist/backends/manual/src/index.js`；
  - Node 使用默认的真实路径解析：不启用保留符号链接的选项（`--preserve-symlinks`），也不使用
    给 import 地址加缓存后缀的加载器；
  - 两侧的文件名同步为 `index.js`（核心加载表与 harness 的 import）；
  - L4 profile 已禁用热更新（`tests/l4/profile.mjs` 里 `hmr` 为 `disabled`），启动发生在同一
    进程内（`tests/l4/boot.mjs`），不会出现第二份模块实例。

### 0.3 L4 对 `/set-window-here` 的期望

来自 `tests/l4/window-session.test.mjs`（3 个用例）与 `tests/l4/README.md` §2：

1. 首条 `say` 自动固定窗口，**没有回执**：之后 `h.bubbles` 里不出现 `[窗口]`。
2. `h.input('/set-window-here')` 之后，恰有一条文本**逐字等于** `[窗口] 已固定在此处。` 的气泡，
   没有 footer（`footerStatus === null`）；模型请求数不变（不进核心）；等待中的审批不被取消，
   之后的 `允许` 仍然生效。
3. 再次执行命令仍然回执（共 2 条）。
4. `/set-window-here extra arg` 与 `/set-window-here\nsecond line` 不是命令：没有回执，
   模型收到原文。
5. L4 README §2：固定之前 `imi_backend_send` 一律返回 `false`；`h.bubbles` 里的文本与
   `imi_backend_send` 的参数逐字一致（零变换）；回执这类 backend 自发的输出也出现在
   `h.bubbles` 里。
6. L4 README §6.7 与 TEST-PLAN §2：manual 只有一个窗口，多窗口路由、多聊天过滤、
   `allowedUsers`、引用、附件、平台分段在 L4 中**不可测**，属于各 backend 的单测。

L4 用例不涉及"回执与在途 send 的先后"（`window-session.test.mjs` 没有用 `setSendHandler`）。
但 `TEST-PLAN.md` F8 P1-3 写的是"在途 send 完成后再回执"，且注明"按 manual README 行为
断言；若实现与需求冲突，报告"——该用例尚未实现，见 §10。

### 0.4 必须保持的行为（实现依据）

以下逐条来自现有实现与 `backends/manual/README.md`，重写后必须逐条成立。有意改变的是
第 14 条和第 16 条（见 §10）。

导出与装配：

1. 导出恰好是六个：`imi_backend_start`、`imi_backend_stop`、`imi_backend_send`、`bindSink`、
   `getInput`、`isStarted`。三个访问器的签名与语义不变。
2. `bindSink(handler)`：`handler` 必须是函数或 `null`，否则抛 `TypeError`。返回一个幂等的
   解绑函数；它只在"当前绑定的仍是同一个 `handler`"时才清除，所以旧的解绑函数不会误清除
   之后的新绑定。
3. sink 的返回值：**只有显式的 `false` 算失败**；`undefined`、`true` 及其它值都算成功；
   可以返回 Promise；抛错或 reject 算失败。
4. `getInput()`：start 之前和 stop 之后返回 `null`；start 之后返回一个可调用的包装函数。
   调用它就是提交一条用户气泡，返回值是核心 input 的返回值（harness 会 `await` 它）；
   提交命令时返回 `undefined`。
5. `isStarted()`：start 成功后为 `true`，stop 之后为 `false`。
6. `imi_backend_start(config, context)`：`context.logger` 缺失或没有 `warn` 方法，或
   `context.input` 不是函数，**立即抛 `Error`**，让插件加载失败，且不改变任何状态；
   已经 start 时再次调用抛错。
   stop 之后可以再次 start，新的一次是全新状态（窗口未固定）。
7. `imi_backend_stop()`：幂等，未 start 时调用是无操作。之后 `getInput()` 为 `null`，
   之前拿到的包装函数变成空操作（不再调用核心 input，也不发回执）；之后的 `send` 返回
   `false`；在途的 `send` 在有限时间内以 `false` 结束。

入站：

8. 没有过滤层：harness 提交的每个值至多调用一次核心 input，**原样、同步、按提交顺序**。
   空字符串也是合法输入，原样转发。非字符串也原样交给核心（核心会 warn 并忽略），但不会
   触发自动固定。
9. 命令识别：仅当提交的是字符串，且 `trim()` 之后恰好等于 `/set-window-here`。带参数、
   多一行、大小写不同、以 `> ` 开头的行都不算命令，原样交给核心。
10. 命令被截获：不调用核心 input；固定窗口（重复执行也一样）；向 sink 发一条
    `[窗口] 已固定在此处。`。
11. 自动固定：窗口未固定时，第一条非命令的**字符串**输入静默固定窗口（不发回执），然后交给
    核心。空字符串同样触发自动固定；实现里不加非空判断。
12. 只有一个窗口：不存在"其它聊天"，所以没有窗口过滤这一步；所有输入和输出来去同一个窗口。

出站：

13. `imi_backend_send(text)` 在以下情况返回 `false` 且不记日志：未 start、已 stop、窗口未固定、
    未绑定 sink；参数不是字符串，或 `trim()` 之后为空。
14. 发送就是把 `text` 原样作为**一条**物理消息交给 sink，不分段、不改写。sink 成功返回 `true`；
    sink 返回 `false`、抛错或超过 `sendTimeoutMs` 时返回 `false` 并记一条 warn。`send` 不抛异常。
    （现有实现对 sink 返回 `false` 只返回 `false`、不记日志；本设计改为也记一条 warn，符合
    合同 §11"发送失败……都记录"。这是第二处有意改动，见 §10。）
15. 回执：文本固定为 `[窗口] 已固定在此处。`；不经过核心，没有 footer；只发一次，不重试。
    未绑定 sink、sink 返回 `false`、抛错或超时，都只记一条 warn，不回滚已经完成的固定。
16. （现有实现）回执与 `send` 共用一条串行链，回执排在在途 send 之后、之后的 send 之前。
    **本设计改为按 `backends/README.md` §4 直接发送，不与在途 send 串行**，理由见 §10。
17. `send` 的调用栈内不调用核心 input。
18. 日志全部经 `context.logger.warn`，前缀 `[dsh-imi:backend:manual]`；日志调用本身抛错不
    影响 backend。核心 input 抛错时记一条 warn 并吞掉，包装函数返回 `undefined`。抛出或 reject
    的值无法转成字符串时（例如 `Object.create(null)`），日志里的原因记为固定的 `unknown error`；
    报告错误这件事本身不能抛错。

配置：

19. `sendTimeoutMs`、`replyTimeoutMs` 是可选的测试用参数：默认 30000，`replyTimeoutMs` 的默认值
    等于 `sendTimeoutMs`；不是正整数，或超过 2147483647（Node 定时器能接受的最大延时，再大
    会溢出成 1 毫秒）时，回退到默认值，不让加载失败。L4 profile 不设置它们。

## 1. 目标与范围

支持：

- 文本原样进出：harness 提交什么，核心就收到什么；核心要发什么，sink 就收到什么。
- 一个隐式窗口，含 `/set-window-here` 的截获、固定与回执（`backends/README.md` §4）。
- 通过 sink 的返回值表达发送失败，通过挂起的 Promise 表达慢平台，通过超时参数表达平台无响应。
- stop 之后再次 start（L4 顺序循环需要）。

不支持（也不模拟）：私聊 / 群聊 / 话题 / 引用 / 附件 / `@bot` / `allowedUsers` / 多窗口 /
分段 / Markdown / 限流与回复预算。`backend-contract.md` §14 的非目标在 manual 里同样是非目标。

## 2. 模块划分

`src/` 下只有一个文件 `index.ts`，没有 `login/`，不 import 任何模块（因此天然
满足"没有平台 SDK 也能 import"）。文件内按关注点分成六段：

| 段 | 内容 | 导出 |
|---|---|---|
| 常量 | `TAG`、`SEND_TIMEOUT_MS`、`SET_WINDOW_HERE`、`WINDOW_REPLY_TEXT` | — |
| 模块状态 | `sink`（跨生命周期存在，由 harness 绑定）；`runtime`（每次 start 新建，stop 时丢弃） | — |
| 测试访问器 | sink 的绑定与读取、运行态的读取 | `bindSink`、`isStarted`、`getInput` |
| 入站 | `runtime.input`：截获命令 → 自动固定 → 调用核心 input | — |
| 出站 | `deliver`：带截止时间和 stop 信号的 sink 交付，`send` 与回执共用 | — |
| 合同导出 | 生命周期与发送 | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send` |

不拆成多个文件的理由：六段共用同一对模块变量，内部函数都很小，唯一的共用点是 `deliver`
（`send` 与回执两个调用方）；拆开后要么需要一个专门的状态模块，要么需要层层传参，换不来
任何独立复用。合同类型（`BackendLogger`、`BackendContext`）在文件内按结构声明，不从核心
`src/backends.ts` import：backend 不得依赖核心模块。

运行态的形状（示意，非实现）：

```ts
interface Runtime {
  logger: BackendLogger
  input: (text: unknown) => unknown     // 入站包装函数，即 getInput() 的返回值；非字符串原样透传
  pinned: boolean                       // 输出点：窗口是否已固定
  sendTimeoutMs: number
  replyTimeoutMs: number
  stoppedSignal: Promise<void>          // stop 时 settle
  stop: () => void                      // settle stoppedSignal
}
```

核心注入的 input 只被 `input` 这个闭包捕获（start 时创建），不单独保存在运行态里。窗口只有
一个，所以固定状态是一个布尔值 `pinned`，不需要字符串键。

`bindSink` 的参数类型是 `((text: string) => boolean | void | Promise<boolean | void>) | null`，
运行时只以 `=== false` 判定失败（§0.4 第 3 条）。

用"一个 `runtime` 对象"而不是一组模块变量：`start` 只需新建一个对象，`stop` 只需把它丢掉，
"每次 start 都是全新状态"和"旧包装函数在 stop 后失效"不需要靠逐个重置变量来保证；
`send` 在入口处取一次 `runtime`，之后只读这个快照，对应 `backends/README.md` §4 输出点规则里
的"`send` 在开始执行时读取"。

## 3. 入站数据流

连接方式：不适用，没有连接。事件形态：harness 的一次 `getInput()(text)` 调用就是一条"平台事件"。

`runtime.input(text)` 是顺序的直白代码，没有任何异步环节：

1. **stop 守卫**：这个 `runtime` 已不是当前运行态（已 stop）→ 直接返回 `undefined`。
   对应合同"`stop` 返回后不再调用 `input`"。
2. **命令截获**：`text` 是字符串且 `text.trim() === '/set-window-here'` →
   `pinned = true`，调用 `deliver(rt, 'window reply', '[窗口] 已固定在此处。', rt.replyTimeoutMs)`
   且不等待其结果，返回 `undefined`。核心 input 不被调用。
3. **自动固定**：`text` 是字符串 → `pinned = true`（已经固定时是无操作），不发回执。
4. **交给核心**：同步调用核心注入的 input 并返回它的返回值；它抛错时记 warn 并返回 `undefined`。

`@bot` 判定、`allowedUsers` 过滤、剔除 `@bot`、引用拼装、附件过滤：都不适用，没有对应的概念，
所以也没有对应代码。窗口过滤：只有一个窗口，"其它聊天的消息静默忽略"这一步不可达。

### manual 怎样理解"窗口"

沿用现有实现的模型，不引入新概念：**窗口就是 harness 提交输入的那条唯一隐式通道**。它没有
聊天、话题或发送者维度，也不可能有两个，所以运行态里只需要一个布尔值 `pinned`：`false`
表示未固定（没有输出点），`true` 表示固定在这一个窗口上。`pinned` 决定 `send` 能否成功。
`backends/README.md` §4 的规则逐条对应如下：

| 规则 | manual 的做法 |
|---|---|
| 识别：去掉首尾空白后恰好是命令 | `typeof text === 'string' && text.trim() === '/set-window-here'` |
| 引用回复 + 命令也算命令 | 不适用（没有引用）；`> /set-window-here` 是普通文本，不算命令 |
| 带参数 / 多余文字 / 换行不算命令 | 精确相等不成立，按普通输入交给核心 |
| 截获发生在 `allowedUsers` 过滤之后 | 不适用（没有 `allowedUsers`）；截获是入站的第二步 |
| 任何聊天里的命令都执行，先于窗口过滤 | 只有一个窗口，任何一次命令提交都把 `pinned` 置为 `true` |
| 未固定时，第一条会调用 `input` 的消息自动固定，不发回执 | 第一条非命令的字符串输入先固定再交给核心；harness 提交的字符串都算有效，空字符串也算 |
| 固定后其它聊天的消息静默忽略 | 不可达（没有其它聊天） |
| 输出点只在内存，重启后为空 | `pinned` 只在 `runtime` 里；stop 后随 `runtime` 丢弃，新的 start 从未固定开始 |

## 4. 出站数据流

输出点是 `runtime.pinned`。sink（harness 绑定的处理函数）就是 manual 的"平台发送 API"，
`send` 与回执都经它发出，方式一致。

### `deliver`（`send` 与回执共用）

把一条文本交给 sink 并在有限时间内得出结果，永不 reject：

- 在入口处读取当前绑定的 sink 并保存引用，然后**在微任务里**调用 `handler(text)`。所以 sink
  不在 `send` 或入站包装函数的同步调用栈上执行；回执可能与在途的 `send` 同时调用 sink。
- `send` 的入口判空与 `deliver` 保存 sink 引用是两次读取，但它们在同一段同步代码里完成，
  两者之间没有窗口。之后的解绑不影响已经开始的交付，它仍然调用保存下来的处理函数。
- 三方竞赛：sink 的结果（返回 `false` 或抛错记为 `failed`）、`stoppedSignal`（记为 `stopped`）、
  截止时间（记为 `timeout`）。
- sink 返回的 Promise，其 rejection 处理器在调用 sink 的同时就挂上，不等竞赛结果。所以竞赛
  落败（超时或 stop）之后 sink 才 reject，也不会成为未处理的拒绝。
- `ok` 返回 `true`；`stopped` 返回 `false` 且不记日志（stop 中断是正常现象）；其它返回 `false`
  并记一条 warn，形如 `send failed (<原因>)`、`send timeout`、`window reply failed (<原因>)`、
  `window reply timeout`。
- 竞赛结束后清除计时器。截止时间一定会到来，所以 `deliver` 一定返回；没有挂起的计时器残留。

### `imi_backend_send(text)`

1. 入口处取 `runtime` 快照。未 start、已 stop、窗口未固定、未绑定 sink → 返回 `false`。
2. 参数不是字符串或 `trim()` 后为空 → 返回 `false`。
3. `return deliver(rt, 'send', text, rt.sendTimeoutMs)`。

不分段：manual 没有单条长度上限，一条逻辑消息就是一条物理气泡。L4 要求 `h.bubbles` 的文本与
`send` 的参数逐字一致，所以这里**有意不使用** `shared/src/segment.ts`。

### 回执

在入站截获命令时调用 `deliver(rt, 'window reply', '[窗口] 已固定在此处。', rt.replyTimeoutMs)`，
不等待结果。按 `backends/README.md` §4：回执由入站处理直接发送，**不与在途的 `send` 串行**，
带自己的超时，失败只记日志，不回滚固定。回执文本是 manual 自己的一份拷贝，不建共享常量。

### `imi_backend_stop()`

把 `runtime` 置空并 settle `stoppedSignal`。此后：

- `getInput()` 返回 `null`，旧的包装函数因 stop 守卫而成为空操作；
- 新的 `send` 立即返回 `false`，不会调用 sink；
- 在途的 `send`：竞赛由 `stoppedSignal` 胜出，在 stop 之后的微任务里以 `false` 结束。`stop`
  不需要等待它（没有队列需要排空）；
- 在途的回执：同样被 `stoppedSignal` 结束，不记日志，即"放弃仍在发送中的回执"；没有排队中的
  回执需要处理。

## 5. 配置

manual 只读两个键，都是可选的测试用参数，没有凭据：

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `sendTimeoutMs` | 否 | `30000` | 一次 `send` 从调用到返回 `false` 的最长时间（含 sink 挂起） |
| `replyTimeoutMs` | 否 | 等于 `sendTimeoutMs` | 窗口回执的最长等待时间，超时只记日志 |

两个键按 unknown 读取，用"是正整数且不超过 2147483647"校验（这是 Node 定时器能接受的最大
延时，再大会溢出成 1 毫秒），否则回退到默认值，不让插件加载失败。L4 profile 不设置它们，
所以 L4 中永远是默认值。

## 6. 登录

不适用。没有账号、凭据和扫码，不需要 `login/` 目录。

## 7. 平台限制的应对

- 单条消息长度上限：不适用，不分段（见 §4）。
- 回复预算：不适用，没有额度，不需要控制发送节奏。
- Markdown：不适用。是否渲染 Markdown 由核心配置 `markdown` 决定，与 backend 无关；
  manual 只原样转发文本。

## 8. 错误处理

尺度是"让用户知道有异常即可"，不做重试或恢复。

| 场景 | 行为 |
|---|---|
| `start` 时缺 `logger`、缺 `input`、或已经 start | 抛 `Error`（插件加载失败），状态不变 |
| `bindSink` 收到既不是函数也不是 `null` 的值 | 抛 `TypeError`（harness 的编程错误） |
| 核心 input 抛错 | 记一条 warn，包装函数返回 `undefined` |
| 回执：未绑定 sink / sink 返回 `false` / 抛错 / 超时 | 记一条 warn，固定保留，不重试 |
| `send`：未 start / 已 stop / 未固定 / 未绑定 sink / 空或非字符串参数 | 返回 `false`，不记日志（正常瞬态或测试装配问题） |
| `send`：sink 返回 `false` / 抛错 / 超时 | 返回 `false`，记一条 warn |
| `send` 或回执被 `stop` 中断 | `send` 返回 `false`，不记日志 |
| 配置键不是正整数或超过定时器上限 | 回退默认值 |
| `logger.warn` 自身抛错 | 吞掉，不影响 backend |
| 抛出或 reject 的值无法转成字符串 | 日志里的原因记为 `unknown error`，其余行为不变 |

## 9. 测试计划

测试放在 `backends/manual/tests/backend.test.ts`（不编译，由 `npm test` 经 tsx 直接运行源码）。
manual 的方向与其它 backend 相反：不是往 backend 里注入一个假平台，而是 harness 本身就是
平台。所以替身是三样注入物：

- **假平台发送端**：`bindSink` 注入的处理函数。它记录收到的文本，并按用例脚本返回 `true`、
  `undefined`、`false`、抛错或永不 settle 的 Promise；
- **假核心**：`imi_backend_start` 注入的 `input`，记录到达的文本与顺序，可配置为抛错；
- **记录型 logger**：收集 warn，用来断言"失败只记日志"。

状态是模块级单例，用例在文件内串行运行，每个用例在 `t.after` 里 stop 并解绑。
对应 `backends/README.md` §6 的每一条：

| §6 条目 | manual 的测法 |
|---|---|
| 入站过滤（私聊、`@bot`、bot 自己的消息、非白名单、无正文） | 不适用。替代用例：多行文本、空字符串、`> ` 开头的行都原样到达假核心，每次提交恰好一次，顺序等于提交顺序，且在提交调用返回前已到达；非字符串输入（`null`、对象）原样到达假核心，且不触发自动固定（之后的 `send` 仍为 `false`） |
| 引用拼装 | 不适用。替代用例：`> /set-window-here` 原样到达假核心，不产生回执 |
| 窗口固定 | 首条输入前 `send` 为 `false`、首条输入后为 `true` 且没有回执；首条输入是空字符串时同样自动固定（之后的 `send` 为 `true`）；`/set-window-here`（含首尾空白）固定并发回执，重复执行仍回执，假核心没有收到命令；带参数、多一行、大小写不同的文本都到达假核心且无回执。"其它聊天被忽略"不可达，不测 |
| 回执 | 文本逐字等于 `[窗口] 已固定在此处。`、发往当前绑定的 sink、只发一次；sink 未绑定 / 返回 `false` / 抛错 / 超时各记一条 warn，之后 `send` 仍为 `true`（固定未回滚）；在途 send 挂起时回执立即发出（不串行）；stop 后在途回执被放弃且不记日志 |
| 发送 | 多次调用按顺序到达 sink，每次一条、文本原样（用超长多行文本验证不分段）；未 start、已 stop、未固定、未绑定 sink、空或非字符串参数都返回 `false`；sink 返回 `false`、抛错、挂起超过 `sendTimeoutMs` 时返回 `false`、不抛异常并各记一条 warn，之后的 `send` 仍正常；`undefined`、`0`、`null` 等一切非 `false` 的值都算成功；sink 在 `send` 入口之后、微任务之前被解绑时仍调用原处理函数；sink 在超时之后才 reject 时不触发 `unhandledRejection` |
| `stop` | 之后 `getInput()` 为 `null`，缓存的包装函数不再调用假核心也不再回执，`send` 返回 `false`；sink 永不 settle 的在途 `send` 在很短时间内以 `false` 结束 |
| `send` 不调用 `input` | sink 执行时检查"是否仍处于 `send` 的同步调用栈内"，断言为否；假核心没有被 `send` 触发 |

另外覆盖 manual 特有的部分：`bindSink` 对非法参数抛 `TypeError`、解绑幂等且旧解绑不清除新
绑定；`getInput` / `isStarted` 在 start 前后的取值；包装函数的返回值就是核心 input 的返回值，
命令返回 `undefined`；`start` 的三种失败都不改变状态；stop 后再次 start 从未固定开始；配置键
非法时回退默认值（例如 `replyTimeoutMs` 非法时回退到很短的 `sendTimeoutMs`，观察回执在该时间
内超时；`sendTimeoutMs` 超过定时器上限时不会变成 1 毫秒）；核心 input 抛错只记日志，抛出或
reject 无法转成字符串的值时 `send`、回执、包装函数三个路径都不受影响；`logger.warn` 自身抛错时
`send` 仍返回 `false`、固定保留；未 start 时调用 `stop` 是无操作。

验收：`npm run test:l4` 不改动任何用例即可全部通过，重点是 `window-session.test.mjs`
（含命令的 3 个用例）、`send-control.test.mjs`（sink 返回 `false`）和 `interactions.test.mjs`
（`[审批]` 提示发送失败）。

## 10. 不一致之处与取舍

### 与 `backends/README.md` / 合同的关系

设计满足 `backends/README.md` 中与 manual 相关的全部条款和合同的硬性约束。硬性约束在
manual 中的落点：

| 约束 | 落点 |
|---|---|
| 三个导出函数 | §2 |
| `input` 在同步段入队、保持到达顺序；一次气泡只调用一次 | §3 第 4 步：包装函数同步调用核心 input，一次提交至多一次调用 |
| `send` 有限时间返回；失败返回 `false` 不抛异常；没有输出点返回 `false` | §4：`deliver` 的截止时间，`send` 的前置检查 |
| `stop` 后不再调用 `input`；在途 `send` 以 `false` 结束 | §3 第 1 步的 stop 守卫；§4 的 `stoppedSignal` |
| `send` 的调用栈内不调用 `input` | §4：`send` 只经过 `deliver`，不触及核心 input |
| 没有 SDK 也能 import | §2：`index.ts` 不 import 任何模块 |

以下是 manual 天然的例外，均为"没有对应概念"而非违反：

- §4 的窗口过滤、`allowedUsers`、`@bot`、引用：不可达，见 §3 的对照表。
- §2 的 `docs/research/`、`login/`：不存在。`README.md` 面向 harness 的开发者而非平台用户，
  §7 的八段式大部分不适用，保留现有的简短形式。
- §5 的共享分段模块：不使用，见 §4。
- 合同 §0 写"同一进程内不重新 `start`"；manual 允许 stop 之后再次 start（L4 顺序循环需要），
  但同样拒绝在运行中重复 start。
- 合同之外多导出了 `bindSink`、`getInput`、`isStarted`。核心的加载校验只检查三个合同导出，
  多出的导出不影响加载；它们是 L4 harness 的依赖，必须保留。

### 关键取舍：回执不与在途 `send` 串行（改变了现有行为）

现有实现让 `send` 与回执共用一条串行链，`backends/manual/README.md` 也这样写。本设计改为按
`backends/README.md` §4 直接发送，理由：

1. `backends/README.md` §4 明确规定"回执不与在途的 `send` 串行……先后顺序不做保证"，
   且它比现有 manual 实现（提交 `2d47d38`）更晚定稿；合同 §1 也说明 backend 不需要自建发送队列。
2. 更简单：去掉串行链、队列项、`settled` 标记和排空逻辑，源码从 280 行降到约 200 行（含注释）。
3. 更稳：串行链下，sink 挂起的在途 send 会让回执延迟到 `sendTimeoutMs`（30 秒）之后，
   超过 L4 `bubbles.waitFor` 的默认超时（15 秒）。

对 L4 的影响：没有。`window-session.test.mjs` 的 3 个命令用例在两种做法下都通过，它们不断言
回执与在途 send 的先后。

审核已确认：已实现的 L4 用例按本设计重写后都能通过。`tests/l4/TEST-PLAN.md` F8 P1-3 里
"在途 send 完成后再回执"的措辞是按旧的串行做法写的，由 lead 处理；本 backend 的实现不修改
`tests/` 目录。

### 第二处有意改动：`send` 遇 sink 返回 `false` 也记 warn

现有实现对 sink 显式返回 `false` 只返回 `false`、不记日志，只在抛错与超时时记 warn。本设计
统一为三种失败都记一条 warn：合同 §11 要求发送失败都要记录，而返回 `false` 与抛错对核心
来说是同一种结果（核心发出固定的发送失败气泡），没有理由区别对待。对 L4 没有影响。

### README 的更新计划

`backends/manual/README.md` 面向编写核心测试的开发者，按 `backends/README.md` §7 的八项顺序
组织，其中登录、回复预算、Markdown 三项写明不适用。除修正现有内容外，补上：

- import 路径改为 `src/index.js`；删去"共用串行链""stop 等待排空"两段，改为"回执直接发送，
  不与在途 send 串行"；
- 使用前需要先执行 `npm run build` 生成 `src/index.js`；
- `isStarted()` 的用途：测试工具用它判定启动成功；
- `bindSink` 返回的解绑函数是幂等的；
- sink 不在 `send` 的同步调用栈内执行，回执可能与在途的 `send` 并发调用 sink；
- 永不结束的 sink 会让 `send` 在超时后返回 `false` 并记一条 warn。

### 文件改动（已按此完成）

- 新增 `src/index.ts`，删除 `src/index.mjs`（否则它会作为死代码被打包）。
- 新增 `tests/backend.test.ts`（28 个用例），删除 `tests/backend-window.test.mjs`（它 import 的
  `index.mjs` 已不存在；`.mjs` 也不在 `npm test` 的 `backends/*/tests/*.test.ts` 通配范围内）。
- 按上文更新 `README.md`。没有新增 `login/`，没有改动核心的 `src/`、`docs/`、`package.json`、
  `tests/` 和其它 backend 的目录。
