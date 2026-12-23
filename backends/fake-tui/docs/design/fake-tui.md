# fake-tui backend 设计

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 经 `backends/shared/src/bubble.ts` 的 `bubbleToText` 降级发送（媒体暂以占位文本代替，不记日志）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法；真实媒体收发在本 backend 的媒体阶段实现时更新。

> 状态：设计稿第 2 版，已按审核意见修订并实现（实现中的小调整已同步进来）。依据：[backend 合同](../../../../docs/design/backend-contract.md)、
> [backends/README.md](../../../README.md)、[现状梳理](../research/fake-tui.md)（下文「梳理 §n」指它）。
> 本文覆盖三部分的 TypeScript 重写：backend 本体（`src/`）、假聊天服务器（`app/chat-server/`）、
> 终端聊天客户端（`app/chat-tui/`）。

## 0. 关键取舍

1. **线协议模块保持原位，并新增一个共用的连接类。** `src/protocol/index.ts` 继续放「线上的东西」；
   新增 `src/protocol/connection.ts`（`ChatConnection`：一条 TCP 连接上的请求 / 响应与事件），
   backend、客户端、测试共用，替换现有的四份拷贝（梳理 §10 第 2 条）。
2. **backend 的连接写成一个顺序循环**：连接 → 登录 → 等待断开 → 退避重试；发送和回执直接发起请求，
   不再有内部串行链（§5、§6）。回执因此不与在途的 `send` 串行，符合 `backends/README.md` §4。
3. **协议只保留有使用方的请求和字段**，被引用消息在线上传全文而不是 60 字预览（§3）。
   核心测试用到的请求、事件和字段一个不动。
4. **服务器的消息全部放在内存里**，文件只用来持久化；种子数据改为服务器的 `--seed` 参数，
   删除 `app/scripts/`（§10）。
5. 删除 `outboundQuote`：核心不使用出站引用，它是旧 runtime 里最绕的一段状态（§16）。

## 1. 目标与范围

backend 支持：

- **私聊**：对端发给 bot 的全部非空白文本消息；不看 mention、不剔除、不 trim。
- **群聊**：只有服务器解析出的 `mentions` 包含 bot 的消息；正文剔除所有 `@bot`，保留其他人的 `@`。
- **引用**：消息带 `replyTo` 时，在正文前拼 `> ` 引用块；引用内容是被引用消息的全文。
- **`/set-window-here`**：任何聊天里都能固定或重新固定窗口，并直接发回执。

不支持：图片 / 文件 / 语音等非文本消息（协议里没有）、话题、编辑 / 撤回 / 表情回应、出站引用、
出站 @ 用户、Markdown 渲染（客户端按纯文本显示）、命令联想、多账号；固定窗口不持久化。

假聊天服务器和客户端的目标只有一个：让用户在没有真实 IM 账号时，用三个终端把「用户 ↔ bot」跑起来
（§13）。它们只用 Node 自带模块，不进入发布包。

## 2. 模块划分

```text
backends/fake-tui/
├─ src/                          backend 本体（随包发布）
│  ├─ index.ts                   合同导出：三个函数；持有唯一的 runtime
│  ├─ config.ts                  配置解析与校验
│  ├─ inbound.ts                 纯函数：剔除 @bot、引用块、白名单
│  ├─ client.ts                  连接循环：连接 → 登录 → 等待断开 → 退避重试
│  ├─ runtime.ts                 过滤、窗口固定、发送、回执、停止
│  └─ protocol/
│     ├─ index.ts                线协议：帧类型、编解码、限额、错误码、mention 语法、地址解析
│     └─ connection.ts           ChatConnection：一条 TCP 连接上的请求 / 响应与事件
├─ app/chat-server/src/
│  ├─ main.ts                    命令行入口：参数、--seed、启动、退出信号、运行日志
│  ├─ server.ts                  createChatServer：会话、认证、请求分发、事件广播
│  └─ store.ts                   账号 / 群 / 私聊 / 消息的内存状态与文件持久化
├─ app/chat-tui/src/
│  ├─ main.ts                    入口：参数、登录、终端读写、事件与动作的编排
│  ├─ keys.ts                    纯函数：按键 → 状态变更 + 动作
│  ├─ render.ts                  纯函数：状态 → 一屏文本
│  └─ term.ts                    纯函数：显示宽度、ANSI、按键序列解析
├─ README.md                     用户文档（新建，内容见 §13）
├─ docs/
│  ├─ research/fake-tui.md       现状梳理
│  └─ design/fake-tui.md         本文（线协议以 §3 为准）
└─ tests/                        *.test.ts（§14）
```

实现时删除全部 `.mjs`：`src/`、`app/`（含 `app/scripts/`）、`tests/`，以及被取代的 `docs/README.md` 和
`docs/protocol.md`。不需要 `login/` 目录。

| 文件 | 职责 | 导出 |
|---|---|---|
| `src/index.ts` | `imi_backend_start`：校验 `context.logger` / `context.input`（缺则抛错）→ 拒绝二次启动 → `parseConfig` → `createRuntime` → `start()`。`imi_backend_stop`：清空实例并 `stop()`。`imi_backend_send`：没有实例时返回 `false`，否则转给 `runtime.send(text)` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（仅此三个） |
| `src/config.ts` | 读取 §7 的键；非法值抛出带键名或变量名的错误 | `parseConfig(raw, env)`、`type BackendConfig` |
| `src/inbound.ts` | `stripMention(text, username)`：按与服务端相同的边界规则删除所有 `@username`；`quoteBlock(text)`：每行加 `> `、末尾补换行，没有引用时为空串；`isAllowed(allowedUsers, username)`；事件载荷的字段校验 `isGroupMessage` / `isDirectMessage` / `isConversation`（§5.2） | `stripMention`、`quoteBlock`、`isAllowed`、`isGroupMessage`、`isDirectMessage`、`isConversation` |
| `src/client.ts` | `createChatClient({ host, port, username, password, logger, onEvent })` → `{ start, stop, account, request }`（§5.1）。不认识 backend 语义 | `createChatClient`、`type ChatClient` |
| `src/runtime.ts` | `createRuntime({ config, logger, input, createClient, sendTimeoutMs })` → `{ start, stop, send }`。入站处理、固定窗口、发送、回执 | `createRuntime`、`type Runtime` |
| `src/protocol/index.ts` | 纯函数与常量，无 I/O：帧类型、`req`、`encode`、`createLineDecoder`、`ChatError`、`errorReason`（错误转成一行日志）、`isRecord`、`LIMITS`、`ERR`、`USERNAME_RE`、`MENTION_RE`、`mentionNames`、`isValidUsername`、`parseAddress`、`DEFAULT_HOST` / `DEFAULT_PORT` | 同左 |
| `src/protocol/connection.ts` | `ChatConnection`（§4.2）：TCP、按 `rid` 关联请求与响应、请求超时、事件与关闭回调 | `ChatConnection` |

- `src/**` 的模块顶层只有常量、类型、函数和类的定义：`node:net` 只是静态 import，连接在 `start()` 之后才建立；
  `process.env` 只在 `parseConfig` 里读。没有任何第三方依赖或平台 SDK。
- `app/` 的两个程序从 `src/protocol/` import 协议代码（相对路径 `../../../src/protocol/index.js`），
  依赖方向与现在相同：服务器、客户端 → 协议模块；backend 不 import `app/`。
- TypeScript 源文件按根 `tsconfig.build.json` 镜像编译到 `dist/backends/fake-tui/` 下的同名 `.js`，相对 import 一律写 `.js` 后缀、
  类型用 `import type`（`verbatimModuleSyntax`）。

不建的抽象：没有「平台接口」层，`runtime.ts` 直接调用 `client.request(...)`；没有事件系统或状态机；
`runtime.ts` 的入站和出站都是顺序代码。

## 3. 线协议的改动

传输、帧格式、`rid` 关联、事件推送方式都不变。下面是请求、事件和字段的改动；每一项的依据都是
「梳理 §7 列出的核心测试不用它」或「除了测试没有客户端用它」。

| 改动 | 理由 | 影响 |
|---|---|---|
| 删除 `auth.resume`、`auth.me`；登录响应不再返回 `token`，认证只绑定在连接上 | 没有客户端使用 token：backend 每次重连都重新登录，客户端不保存 token | 无。旧 `server.test.mjs` 里对应用例删除 |
| 删除 `groups.join`；`groups.list` 只返回自己的群 | 邀请即入群（bot 没有办法接受邀请，只能这样），`join` 只有种子脚本和测试在用 | 无。用户把 bot 拉进群的方式不变：在客户端里 `/invite dshbot` |
| 删除 `members.list`；`groups.open` 不再返回 `members` | 没有读取方；成员名单只在服务器内部用于解析 mention | L3 只读 `groups.open` 的 `messages`，不受影响 |
| 删除 `messages.mentionNames` | 只有测试在用；mention 解析由服务器在发送时完成 | 无 |
| 删除「群至少 2 人才能发消息」的规则和错误码 `GROUP_MIN_MEMBERS` | 人为规则，对联调没有帮助，还要多一个错误码 | 无。L3 在发送前已经邀请了 bot |
| `replyTo` 改为 `{ id, text }`，`text` 是被引用消息的**全文** | 60 字的单行预览让模型看到的引用残缺，也使 backend 的多行引用分支走不到；全文上线后服务器不再需要预览逻辑，显示时的截断归客户端。长度有界：`text` 是被引用那条消息自己的正文（不含它自己的引用，嵌套引用只取原文、不累积），不超过单条消息上限 4000 个单元，远低于单帧 1 MiB | backend 的引用块变为完整内容；客户端显示时自行压成一行 |
| 精简视图字段：`Account = { id, username, displayName }`；`Group = { id, name }`；`DirectConversation = { id, peer }`；消息去掉 `createdAt`，私聊消息去掉 `recipientId` 和 `kind`（`conversationId` 保留） | 被删字段没有读取方；列表按创建顺序返回，不再下发 `lastMessage` | L3 只读消息的 `senderUsername` 和 `text`，不受影响 |
| `messages.send`、`dm.send`、`groups.invite` 成功时只回 `ok: true`，不带数据；`group.joined` 的 data 去掉 `member` | 响应里的数据和 `member` 没有读取方（客户端发送后靠事件刷新） | 无 |
| `dm.open` 的入参去掉 `accountId`；`dm.send` 只接受 `{ conversationId, text, replyTo? }` | 没有客户端用 `username` 直接发私聊 | 无 |
| `presence.changed` 的 data 改为 `{ username, state }` | 只有这两个字段被读取（L3 用它等 bot 上线） | L3 不受影响 |
| 协议模块：`createLineDecoder` 去掉无人调用的 `reset`；删除只有服务器使用的 `ok` / `fail` / `evt`，服务器直接写带类型的帧对象；`parseMentionNames` 改名 `mentionNames`，`resolveMentions` 并入服务器（只有它用）；新增 `ChatError` 与 `connection.ts` | 减少只有单一使用方的导出；错误形状只有一处定义 | 核心测试只 import `createLineDecoder`、`encode`、`req`，名称与行为不变 |

改动后的协议一览：

```text
请求      auth.register { username, displayName, password }   → { account }，连接随即已认证
          auth.login    { username, password }                → { account }
          groups.list   {}                                   → { groups: Group[] }
          groups.create { name }                             → { group }，创建者入群
          groups.invite { groupId, username }                → 无数据，对方直接入群
          groups.open  { groupId, limit? }                   → { group, messages }
          messages.send { groupId, text, replyTo? }          → 无数据
          dm.list      {}                                   → { conversations: DirectConversation[] }
          dm.open      { conversationId } 或 { username }，可选 limit → { conversation, messages }
          dm.send      { conversationId, text, replyTo? }    → 无数据

事件      message.new      { message: GroupMessage }      群成员（含发送者）
          dm.message       { conversation, message }       私聊双方，peer 按接收者生成
          group.created    { group }                       群成员
          group.joined     { group }                       群成员
          presence.changed { username, state }             全部已认证连接

消息      Message       { id, senderId, senderUsername, senderName, text, replyTo: { id, text } | null }
          GroupMessage  = Message & { groupId, mentions: string[] }
          DirectMessage = Message & { conversationId }

错误码    BAD_FRAME BAD_REQUEST UNAUTHORIZED USERNAME_TAKEN USERNAME_INVALID CREDENTIALS
          NOT_FOUND NOT_MEMBER TEXT_INVALID GROUP_NAME_INVALID REPLY_INVALID INTERNAL
```

其余规则不变：用户名 `^[a-z][a-z0-9_-]{2,19}$`；文本 1–4000 个 UTF-16 单元；`@username` 由服务器按群成员解析成
`mentions`（去重、最多 20 个、非成员忽略）；`replyTo` 必须指向同一聊天里已存在的消息（`REPLY_INVALID`）；
非成员读写群或第三者读写私聊返回 `NOT_MEMBER`；不能和自己私聊（`BAD_REQUEST`）；历史默认 50 条、最多 200 条；
单帧上限 1 MiB；未文档化的请求返回 `BAD_REQUEST`。

## 4. 共用的两段代码

### 4.1 协议模块（`src/protocol/index.ts`）

- 帧类型 `ReqFrame` / `ResFrame` / `EvtFrame`，以及 §3 列出的数据类型，服务器、客户端、backend 共用同一组定义。
- `req(rid, type, data?)`、`encode(frame)`、`createLineDecoder(onFrame, maxLineBytes = LIMITS.frameMaxBytes)`：
  行为与现在相同（梳理 §3）。
- `ChatError extends Error { code }`：服务器用它抛出带错误码的请求错误；`ChatConnection` 用它表示
  `BAD_FRAME`、`TIMEOUT`、`CLOSED` 和服务器返回的错误码；backend 只把 `code` 和 `message` 写进日志。
- `LIMITS`、`ERR`、`USERNAME_RE`、`MENTION_RE`、`mentionNames(text)`、`isValidUsername`、`parseAddress`、
  `DEFAULT_HOST` / `DEFAULT_PORT`：与现在相同。`LIMITS.textMax` 同时是服务器的文本上限和 backend 的分段上限，
  两边不可能不一致。

### 4.2 `ChatConnection`（`src/protocol/connection.ts`）

```ts
export class ChatConnection {
  constructor(host: string, port: number, handlers: {
    onEvent(event: string, data: unknown): void
    onClose(reason: string): void
  })
  connect(): Promise<void>                                     // TCP 连上时 resolve；失败或被关闭时 reject
  request<T = unknown>(type: string, data?: unknown, timeoutMs = 10_000): Promise<T>
  close(reason?: string): void                                 // 幂等
}
```

- 一条连接一个 `pending` 表：`request` 先登记再写入，`rid` 递增；响应 `ok` 时 resolve `data`，否则 reject
  `ChatError(err.code, err.message)`；超过 `timeoutMs` reject `ChatError('TIMEOUT', …)`。
- `t === 'evt'` 的帧交给 `onEvent(frame.e, frame.data)`。
- `close(reason)`：销毁 socket，所有在途请求 reject `ChatError('CLOSED', reason)`，然后调用一次 `onClose(reason)`。
  对端断开、socket 出错、解码器抛出 `BAD_FRAME` 都走这里，调用方只需要处理 `onClose`。
- 每条连接最多两个回调，不做订阅列表。

## 5. 入站数据流

### 5.1 连接与登录（`client.ts`）

`start()` 同步标记运行并以 `void run().catch(...)` 启动下面的循环，不等待登录：

```ts
const RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]

async function run(): Promise<void> {
  let failures = 0
  while (running) {
    let resolveClosed = () => {}                        // 这条连接自己的「已关闭」信号
    const closed = new Promise<void>((resolve) => { resolveClosed = resolve })
    const connection = new ChatConnection(host, port, {
      onEvent: (event, data) => { if (running) onEvent(event, data) },
      onClose: () => { current = null; account = null; resolveClosed() },
    })
    current = connection
    try {
      await connection.connect()
      const { account: me } = await connection.request('auth.login', { username, password })
      account = me
      failures = 0
      // 记 info：已登录
      await closed                                     // 直到这条连接断开
    } catch (error) {
      // 记 warn：连接或登录失败，带错误码
    }
    if (running) { /* 记 warn：多少毫秒后重连 */ }
    connection.close()
    account = null
    if (!running) return
    await sleep(RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)])
    failures += 1
  }
}
```

- 每一轮都先为这条连接建立它自己的 `closed` Promise，再把它的 resolver 交给这条连接的 `onClose`；
  上一条连接迟到的回调只会 resolve 上一轮的 Promise，不会串到下一轮。
- 每次尝试是一条新的 `ChatConnection`；连接失败、登录失败（用户名或密码错误时服务器回 `CREDENTIALS`）、
  登录后的断线，都在同一个 `try` 之后汇合：记 warn，按 1 / 2 / 5 / 10 / 30 秒等待后重试，登录成功过一次就
  从头开始。不区分凭据错误：凭据只在启动时从环境变量读一次，改正后本来就要重启 dsh。
- `sleep` 用全局 `setTimeout` 包一层 Promise，`stop()` 时清除定时器并让它立即结束，这样测试可以用
  `mock.timers` 推进（`node:timers/promises` 的 `setTimeout` 不受 `mock.timers` 影响，不能用）。
- 对外的接口：

  ```ts
  interface ChatClient {
    start(): void
    stop(): void
    readonly account: Account | null                  // 未登录时为 null
    request<T>(type: string, data?: unknown, timeoutMs?: number): Promise<T>
  }
  ```

  未登录时 `request` 立即 reject `ChatError('NOT_READY', …)`，不等待重连。
- `stop()`：标记停止、结束重试等待、`current.close('stopped')`。在途请求随即以 `CLOSED` 失败，循环在下一次检查
  `running` 时退出；`stop()` 不等待循环。

### 5.2 从事件到 `input`（`runtime.ts`，同步）

事件的唯一入口是传给 client 的 `onEvent`，整段包在 `try/catch` 里，异常只记一条 warn。没有 `await`，
所以 `input` 的调用顺序就是消息到达顺序，`stop()` 也不可能插在中间。

```ts
function onEvent(event: string, data: unknown): void {
  const account = client.account
  if (!running || account === null) return
  if (event === 'message.new') onGroupMessage(account, data?.message)
  else if (event === 'dm.message') onDirectMessage(account, data)
}

function onGroupMessage(account: Account, message: GroupMessage): void {
  if (!isGroupMessage(message)) return
  if (message.senderId === account.id) return                        // bot 自己的消息（服务器也会广播给发送者）
  if (!isAllowed(config.allowedUsers, message.senderUsername)) return // 记 info
  if (!message.mentions.includes(account.id)) return                 // 只认服务器解析出的 mention 列表
  const body = stripMention(message.text, account.username).trim()
  if (body === '' && quotedText(message.replyTo?.text) === '') return // 只 @bot 不说话、也没有引用
  dispatch({ kind: 'group', groupId: message.groupId }, body, message.replyTo)
}

function onDirectMessage(account: Account, data: { conversation: DirectConversation; message: DirectMessage }): void {
  const { conversation, message } = data
  if (!isConversation(conversation) || !isDirectMessage(message)) return
  if (message.senderId === account.id) return
  if (!isAllowed(config.allowedUsers, message.senderUsername)) return
  const body = message.text                                          // 私聊不剔除、不 trim
  if (body.trim() === '' && quotedText(message.replyTo?.text) === '') return // 空白私聊且没有引用
  dispatch({ kind: 'dm', conversationId: conversation.id }, body, message.replyTo)
}

function dispatch(target: Target, body: string, replyTo: { id: string; text: string } | null): void {
  if (body.trim() === '/set-window-here') {        // 剔除 @bot 之后、拼引用之前的正文
    pin = target
    void sendReceipt(target)
    return                                         // 不调用 input
  }
  if (pin !== null && !sameTarget(pin, target)) return   // 其它聊天：静默忽略
  pin ??= target                                   // 首条有效输入自动固定，不发回执
  const quote = quotedText(replyTo?.text)          // 引用是独立的 quote 气泡（合同 §6），核心加 `> `；'' 时传 []
  callInput(body.trim() === '' ? [] : textBubble(body), quote === '' ? [] : textBubble(quote))
}
```

`Target` 是窗口身份：`{ kind: 'group', groupId }` 或 `{ kind: 'dm', conversationId }`。私聊 id 由两个账号 id 确定，
同一个私聊对 bot 来说永远是同一个窗口。字段校验按消息类型分开，因为两种消息的字段不同（§3）：
`isGroupMessage` 要求 `id`、`senderId`、`senderUsername`、`text`、`groupId` 是字符串，`mentions` 是字符串数组；
`isDirectMessage` 要求 `id`、`senderId`、`senderUsername`、`text` 是字符串（私聊消息没有 `mentions`）；
`isConversation` 要求会话的 `id` 是字符串。不通过的事件按「没有正文」丢弃。

要点：

- **`@bot` 判定**只看 `message.mentions`（服务器按群成员解析出的 accountId 列表）；正文里出现 `@dshbot` 字样
  但不在列表里的消息不算输入。只引用 / 回复 bot 而不 @ 的消息也不算。
- **剔除 `@bot`** 用 `MENTION_RE` 找出所有 `@username`，只删除用户名等于 bot 的那些，边界规则与服务器一致：
  `@dshbot2`、`foo@dshbot` 不删。其它用户的 `@` 保留。引用内容里的 `@bot` 不剔除（引用块在剔除之后才拼）。
- **`allowedUsers`** 非空时按 `senderUsername` 匹配；被拒绝的消息记一条 info 并带上用户名，不调用 `input`，
  也不参与窗口固定。
- **`/set-window-here`** 在白名单检查之后识别；群里也需要 @bot。带参数、换行、大小写不同的正文不是命令，
  原样交给 `input`；用户手打的 `> ` 开头的行属于正文；引用另一条消息而正文恰好是命令的也算命令。
- **窗口过滤**：固定之后，其它聊天的消息不调用 `input`、不回复、不记日志。普通输入从不移动窗口；
  写入 `pin` 的只有自动固定和命令两处。
- `input` 返回的 Promise 挂一个 `catch`（合同保证它不 reject，这里只是以防万一）；同步抛出也只记 warn。

## 6. 出站数据流

### 6.1 `send`

```ts
async function send(text: string): Promise<boolean> {
  if (!running || pin === null || typeof text !== 'string') return false
  if (text.trim() === '') return true                 // 没有东西可发，不算失败
  const target = pin                                  // 只在开始时读取一次
  const deadline = Date.now() + sendTimeoutMs         // 一条逻辑消息（全部分段）的总预算
  for (const chunk of segmentText(text, LIMITS.textMax)) {
    if (!running) return false
    const failure = await post(target, chunk, deadline)
    if (failure !== null) return false                // 记 warn，带错误码
  }
  return true
}

/** 发送一条物理消息；成功返回 null，失败返回带错误码的 ChatError。不记日志。 */
async function post(target: Target, text: string, deadline: number): Promise<ChatError | null> { … }
```

- 分段用共享模块 `segmentText(text, LIMITS.textMax)`：拼接后与原文相同，每段不超过 4000 个 UTF-16 单元，
  最后一行整体落在最后一段。backend 不带 `replyTo`。
- 分段逐条发送，上一条成功后才发下一条；任何一条失败即返回 `false`，后面的分段不再发送。
- `post` 把 `deadline` 换算成这次请求的超时（剩余预算用完就返回 `TIMEOUT` 错误），按窗口类型发起
  `messages.send` 或 `dm.send`；请求抛出的 `ChatError` 原样返回，其它异常包成 `REQUEST_FAILED`。
- 未 start、已 stop、没有输出点、非字符串参数时返回 `false`。未登录或断线中：`request` 立即以 `NOT_READY`
  失败，`send` 返回 `false` 并记 warn，不等待重连。
- 空字符串或只有空白的文本：服务器不接受空白消息，而核心在 `send` 返回 `false` 时会补发 `[发送失败]`，
  把「没东西可发」报成失败会误导用户，所以直接返回 `true`，不发起请求。
- 重新固定之后，在途的 `send` 仍发往旧窗口（`target` 在开始时读取），之后的 `send` 发往新窗口。
- `send` 的调用栈里没有任何调用 `input` 的路径；入站只从 `onEvent` 进入。

### 6.2 固定回执

```ts
function sendReceipt(target: Target): void {
  void post(target, '[窗口] 已固定在此处。', Date.now() + sendTimeoutMs).then((failure) => {
    if (failure !== null && running) { /* 记 warn：固定回执未能送达；窗口已固定 */ }
  })
}
```

- 文本每个 backend 各自复制一份。没有 footer，不经过核心，不产生核心事件。同一窗口重复执行命令也回执。
- 回执由 `dispatch` 直接发起，有自己的 `sendTimeoutMs` 预算，**不与在途的 `send` 串行**：`ChatConnection`
  允许并发请求，服务器逐个处理请求，两者可能同时在途，先后顺序不做保证。
- 只发送一次：失败或超时只记 warn，不重试、不回滚已经完成的固定。假服务器没有限流，`backends/README.md` §4
  允许的「限流时再发一次」用不上。
- `stop()` 关闭连接时，在途的回执以 `CLOSED` 失败；因为此时 `running` 已是 `false`，不记日志。没有排队中的回执。

### 6.3 `stop`

`stop()` 依次：标记 `running = false` → `client.stop()`（结束重试等待、关闭连接，在途请求立刻失败）。
重复调用没有效果。

- 之后 `onEvent` 直接返回，`send` 返回 `false`，不再调用 `input`。
- 在途的 `send`：请求以 `CLOSED` 失败，`send` 返回 `false`，不记日志。已被服务器接收的那一段可能已经发出，可以接受。
- 不触碰固定窗口和核心状态。

## 7. 配置

backend 从核心传来的扁平配置对象里读下面的键；凭据只从环境变量读，不进 YAML、日志或任何文件。

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `server` | 必填 | — | 假聊天服务器地址，`host:port`，例如 `127.0.0.1:7474` |
| `usernameEnv` | 可选 | `DSH_IMI_USERNAME` | 存放 bot 用户名的环境变量名 |
| `passwordEnv` | 可选 | `DSH_IMI_PASSWORD` | 存放 bot 密码的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许驱动 bot 的用户名列表；空表示不限制 |

校验规则（不满足时 `start` 抛出带键名或变量名的错误，信息里不含凭据的值）：

- `server` 必须是 `host:port`，端口 1–65535。
- `usernameEnv` / `passwordEnv` 必须是非空字符串；指定的环境变量缺失或为空时抛错。
- 用户名必须符合 `USERNAME_RE`（3–20 位，小写字母开头），与服务器注册时的规则相同；不符合时直接报错，
  免得用户只在日志里看到无休止的 `CREDENTIALS` 重试。
- `allowedUsers` 必须是字符串数组；每项去首尾空白后不能为空，重复项合并。

其它键（核心键与未知键）忽略。旧 profile 里的 `outboundQuote` 因此成为被忽略的未知键，不需要用户修改。

硬编码常量（不放配置）：`RETRY_DELAYS_MS`、`SEND_TIMEOUT_MS = 30000`（`send` 与回执共用；测试可注入）、
日志前缀 `[dsh-imi:backend:fake-tui]`。

## 8. 登录

没有真实平台的注册或扫码。bot 账号是假聊天服务器里的一个普通账号，用户名和密码由用户自己定，
放进 `DSH_IMI_USERNAME` / `DSH_IMI_PASSWORD` 两个环境变量。账号必须在 dsh 启动前已经存在：
backend 只登录、不注册。创建账号的两种办法（都写进用户 README）：

1. 服务器带 `--seed` 启动（数据目录里还没有账号时）：自动创建 `alice`、`bob`、`dshbot` 三个账号和一个
   三人都在的群「研发」，密码打印在服务器的启动输出里。
2. 客户端带 `--register --user <用户名> --display <显示名> --pass <密码>` 启动一次。

不需要 `login/` 目录：凭据是否正确，看 dsh 启动后的日志（`已登录：@dshbot`，或持续的 `CREDENTIALS`），
或者看服务器终端里的登录提示（§10）。

## 9. 平台限制的应对

- **单条消息长度**：服务器限制 4000 个 UTF-16 单元（`LIMITS.textMax`），backend 用同一个常量分段（§6.1）。
  超长输出的表现由共享分段模块决定：优先在换行处切分，footer 不被拆开。
- **回复预算**：假服务器没有发送频率或数量限制。backend 不限速、不重试：请求失败或超时（单条逻辑消息
  共 30 秒）就返回 `false`。bot 未登录或正在重连时，`send` 立即返回 `false`，断线期间的消息不会补发。
- **Markdown**：客户端按纯文本显示消息，不渲染 Markdown。保持核心配置 `markdown: false`（默认值），
  否则用户在客户端里看到的是带标记的源码。

## 10. 假聊天服务器

### 10.1 `store.ts`：内存状态 + 文件持久化

所有数据在启动时读进内存，运行中只读写内存；文件只用来在重启后恢复。

- 状态：账号（含 `salt` / `hash`，不对外）、群（成员 id 列表）、私聊（两个成员 id）、每个聊天一个消息数组。
- 接口全部同步：`register`、`verifyPassword`、`account` / `accountByUsername`、`createGroup`、`groupsOf`、
  `group`、`invite`、`ensureDirect`、`direct`、`directsOf`、`history(chatId, limit)`、
  `appendGroupMessage`、`appendDirectMessage`。群和私聊列表按创建顺序返回（客户端只在启动时排一次）。
  `replyTo` 的校验就是在该聊天的消息数组里查找，读历史就是取数组末尾的 `limit` 条，
  不再有整文件读取（梳理 §10 第 9 条）。
- 领域规则不满足时抛 `ChatError(code, message)`，例如 `USERNAME_TAKEN`、`GROUP_NAME_INVALID`、
  `TEXT_INVALID`、`REPLY_INVALID`、`NOT_MEMBER`、`NOT_FOUND`。
- 对外的账号、群、私聊视图按 §3 的形状生成，`salt` / `hash` 不会出现在任何响应或事件里。
- 密码仍然用 scrypt + 随机盐存储。
- 持久化：数据目录布局不变（`accounts.json`、`groups.json`、`directs.json`、`messages/<聊天id>.jsonl`）。
  账号 / 群 / 私聊在每次变动后用「临时文件 + rename」原子写；消息追加写。所有磁盘写入排在一条链上
  （`writes = writes.then(job)`），文件顺序因此与内存顺序一致；每个任务自己 `catch`，把错误报到日志，
  链不会因为一次失败而中断。请求的响应不等磁盘，但 `stop()` 会等这条链写完（§10.2）。
- 启动时 `accounts.json` 等文件损坏：拒绝启动并打印文件名；消息文件里损坏的行跳过。
- 因为所有变更都是同步的内存操作，不再需要 `mutationQueue`。

### 10.2 `server.ts`：`createChatServer({ host, port, dataDir, logger })`

返回值不变：`{ host, port, store, stop() }`。`port: 0` 取临时端口——核心的 L3 测试依赖这一点（梳理 §7）；
`store` 是 §10.1 的存储对象，`--seed` 通过它写入演示数据。

- 每条连接一个会话，记录已认证的账号；`online` 表按账号登记所有在线连接，同一账号可以有多条连接
  （例如 bot 用同一个账号开着客户端观察）。
- 收到的帧必须是 `req`：否则回 `BAD_FRAME` 并断开。解码错误同样回 `BAD_FRAME` 并断开。
- `handle(session, frame)` 是一个 `switch`：未认证的请求一律 `UNAUTHORIZED`；每个分支读取所需字段
  （缺失时 `BAD_REQUEST`）、调用 store、广播事件、回响应。`ChatError` 转成失败帧；其它异常记一条错误日志
  并回 `INTERNAL`。
- 广播规则不变：`message.new` 发给群的全部成员（含发送者），`dm.message` 发给私聊双方且 `peer` 按接收者生成，
  `group.created` / `group.joined` 发给群成员，`presence.changed` 在账号第一条连接登录时发 `online`、
  最后一条连接断开时发 `offline`。
- 一条连接换一个账号重新登录时，先从旧账号的在线表里移除，再登记新账号；以同一账号重复登录不做任何事。
- `stop()`：断开所有连接、关闭监听，然后等待 store 的写入链结束。等待有上限（5 秒）：链上的每个任务都自行
  `catch`，正常情况下瞬间结束；超过上限时记一条错误日志后返回，避免退出流程被卡住。重复调用没有效果。

### 10.3 `main.ts`：命令行

```text
node dist/backends/fake-tui/app/chat-server/src/main.js [--host 127.0.0.1] [--port 7474] [--data ./data] [--seed]
```

- 启动后打印：监听地址、数据目录、启动客户端的命令行；`--seed` 生效时打印创建的账号与密码。
- 运行中用 `console.log` 打印两件事：账号登录（`@dshbot 已登录`）和最后一条连接断开。用户据此确认 dsh
  已经连上并登录（§13 第 5 步），这是「验证已连通」最直接的信号。不打印消息内容。
- `Ctrl+C` / `SIGTERM`：`await server.stop()`（包含等待写入链写完，Ctrl+C 之前的最后几条消息不会丢）后退出；
  端口被占用或数据目录无法读取时打印原因，退出码 1。
- `--seed`：数据目录里没有账号时，创建 `alice`（爱丽丝，`pass1234`）、`bob`（鲍勃，`pass5678`）、
  `dshbot`（机器人，`botpass1234`）和群「研发」（三人都加入），并放入两条示例消息；数据目录里已经有任何账号时跳过，并提示用户换一个空的数据目录。监听建立之后再失败（例如写入演示数据出错）时先关闭监听再退出，进程不会挂着不退。
  它取代原来的 `app/scripts/seed-demo.mjs`：不需要再开四条连接走协议，直接调用 store。
- 命令行逻辑只在 `main.js` 被直接执行时运行（判断 `process.argv[1]`，与 `scripts/setup-profile.mjs` 相同的做法），
  `seedDemo(store)` 从 `main.ts` 导出，测试可以单独调用它。

## 11. 终端聊天客户端

```text
node dist/backends/fake-tui/app/chat-tui/src/main.js --server 127.0.0.1:7474 --user alice --pass pass1234
node dist/backends/fake-tui/app/chat-tui/src/main.js --register --user bob --display 鲍勃 --pass pass5678
```

- 去掉交互式询问用户名和密码：参数不全时打印用法并退出。这是本机的假账号，密码写在命令行里没有风险。
- `main.ts` 的启动顺序：解析参数 → `new ChatConnection(...)` → `connect()` →
  `auth.login`（或 `auth.register`）→ 进入全屏并切换 stdin 到原始模式 → 拉取群和私聊列表 → 打开列表里的
  第一个聊天。任何一步失败：打印原因，退出码 1。
- 连接断开（`onClose`）：恢复终端、打印 `连接断开：<原因>`，退出码 1。客户端不重连，重新运行即可。
  聊天界面出现之前的断开（例如服务器没有启动）由登录这一步报告：`登录失败：<原因>`，退出码 1。
  登录或注册被拒绝时先关闭连接再退出，否则打开着的连接会让进程一直不退出。

### 11.1 状态与模块

```ts
interface ViewState {
  me: Account
  server: string                 // host:port，显示在标题行
  chats: Chat[]                 // { kind: 'group', id, name } | { kind: 'dm', id, peer: Account }
  chatIndex: number             // 左侧列表的选中项
  current: Chat | null
  messages: Message[]           // 当前聊天的消息
  messageIndex: number          // 消息区的选中项
  replyTo: Message | null       // 按 r 选中的引用对象
  focus: 'chats' | 'messages' | 'input'
  input: string
  status: string                // 状态行
  statusLevel: 'info' | 'ok' | 'error'
}
```

| 文件 | 内容 |
|---|---|
| `main.ts` | 只做编排：创建 `ChatConnection`、把 stdin 的数据用 `parseKeys` 拆成按键后交给 `applyKey`、执行返回的动作（`open` / `submit` / `quit` / `render`）、处理事件、终端的全屏进入与退出、整屏绘制（同一轮多次变更合并成一次绘制）。聊天命令：`/dm <用户名>`、`/create <群名>`、`/invite <用户名>`、`/tui-help`（列出命令和按键；取名避开 DSH 的命令，其它以 `/` 开头的输入原样发给 bot，`/help` 能到达 bot） |
| `keys.ts` | `applyKey(state, key)`：与现在的规则相同——`Tab` 在列表 ↔ 消息区 ↔ 输入框之间切换，`↑↓` 移动选中项，`Enter` 在列表里打开聊天、在输入框发送，消息区按 `r` 引用选中的消息并把焦点移到输入框，`Esc` 取消引用，`Ctrl+U` 清空输入，`Ctrl+C` 退出，可打印字符追加到输入 |
| `render.ts` | `renderScreen(state, { columns, rows })`：返回恰好 `rows` 行、显示宽度恰好为 `columns` 的字符串数组。布局不变：标题行；左右分栏，左边是群和私聊两个分组的列表，右边是当前聊天的消息；状态行（出错时显示错误，引用中时提示 `Esc 取消`）；输入行 |
| `term.ts` | 纯函数：`displayWidth`（中文、emoji 算 2 列）、`fitLine`、`ansi` 颜色、`parseKeys`（方向键等转义序列解析成名字）。写 `process.stdout` 的三个函数移到 `main.ts` |

与现在不同的地方：

- **消息按宽度折行**：一条消息占多行，消息区显示能放下的最后几行。原来每条消息只占一行、超出部分截断，
  bot 的多行回复看不到全文。引用提示（`↳ 被引用消息`）压成一行显示。选中项仍然是一条消息而不是一行：
  上下方向键和 `r` 键按消息移动；选中的消息滚出可视区时不自动滚动，也不增加其它滚动功能。
- 群和私聊合并成一个 `chats` 列表，选中项只有一个下标；原来的 `applyGroups` / `applyDms` 合并逻辑不再需要。
- 事件到状态的映射：`message.new` 属于当前群、`dm.message` 属于当前私聊时追加到 `messages`；
  `dm.message` 属于列表里还没有的私聊、收到 `group.created` / `group.joined` 时更新 `chats`。
  普通消息不触发列表刷新，列表顺序在运行中保持稳定。
- 输入行只显示末尾能放下的部分，输入超过一行的宽度时仍然看得到正在输入的内容。
- 请求失败（发送失败、建群失败、被服务器拒绝等）在状态行显示原因，这是客户端唯一的异常提示方式。

## 12. 错误处理

尺度：backend 记日志、返回 `false`；只有配置错误让插件加载失败。日志只用 `logger.info` / `logger.warn`
（核心的 `BackendLogger` 只有这两级），前缀 `[dsh-imi:backend:fake-tui]`，不打印密码和消息正文。
服务器和客户端是独立进程：服务器把异常写到自己的终端并继续服务，客户端把原因写到状态行或终端后退出。
各失败路径的行为写在 §5、§6、§10、§11，这里只列用户从哪里知道出了问题：

- **插件加载失败**：`context` 缺失、配置错误（信息带键名或变量名）、同一进程第二次 `start`。
- **dsh 日志**：连接 / 登录失败与重试（带错误码，密码错误是 `CREDENTIALS`）、断线后重连并重新登录、
  发送失败（带错误码）、固定回执未送达、白名单拒绝（info，带用户名）。`stop` 引起的失败不记日志。
- **聊天窗口里**：核心补发的 `[发送失败]`（有一条消息没有送达）；窗口已经固定但没有回执。
- **服务器的终端**：启动失败的原因（端口被占用、数据文件损坏）与退出码；运行中的登录 / 断开提示；
  写文件失败和 `INTERNAL` 的错误日志（服务器照常运行）。
- **客户端的终端**：启动失败的原因与退出码；请求被拒绝的原因显示在状态行；连接断开时打印原因并退出。

## 13. 用户 README 的内容

`backends/fake-tui/README.md` 按公共约定的顺序写，面向想在本机联调的用户：

1. **简介与能力**：本地假聊天服务器 + 终端客户端 + 默认 backend；私聊、群聊（需要 @bot）、引用、
   `/set-window-here`；不支持图片、话题、Markdown 渲染。
2. **前置条件**：Node `^24.22.3 || >=26.13.1`；已经安装 dsh（`setup-profile` 会执行 `dsh plugin add`）；仓库源码目录
   （服务器和客户端不随 npm 包发布）；在仓库里执行 `npm install --include=dev && npm run build`——
   在 `NODE_ENV=production` 的环境里 npm 会跳过开发依赖，不加 `--include=dev` 就没有 TypeScript 编译器；
   不需要任何真实 IM 账号。
3. **创建账号**：见 §8 的两种办法。
4. **配置**：§7 的表，加一段 profile 的 YAML 示例（`backend: fake-tui`、`server`、两个 `*Env`、`allowedUsers`）。
5. **启动与验证**：先用一条一次性命令创建 profile（默认配置就是 fake-tui），再开三个终端：

   ```sh
   node scripts/setup-profile.mjs dsh-imi-fake-tui
   ```

   ```sh
   # 终端 1：假聊天服务器，创建演示账号和群「研发」
   node dist/backends/fake-tui/app/chat-server/src/main.js --seed
   # 终端 2：聊天客户端，扮演 alice
   node dist/backends/fake-tui/app/chat-tui/src/main.js --user alice --pass pass1234
   # 终端 3：dsh
   DSH_IMI_USERNAME=dshbot DSH_IMI_PASSWORD=botpass1234 dsh --profile dsh-imi-fake-tui
   ```

   验证连通分两步：
   - 群聊：服务器终端出现 `@dshbot 已登录`；在客户端的「研发」群里发 `@dshbot /help`，几秒内看到回复。
   - 私聊：在客户端输入 `/dm dshbot` 打开与 bot 的私聊，直接发 `/help`（私聊不需要 @），再发
     `/set-window-here`，应收到 `[窗口] 已固定在此处。`，之后的回复都出现在这个私聊里。

   环境变量：`DSH_IMI_USERNAME`、`DSH_IMI_PASSWORD`（或 `usernameEnv` / `passwordEnv` 指定的名字）。
6. **回复预算**：没有限制；bot 离线时消息不补发。
7. **Markdown**：客户端按纯文本显示，保持 `markdown: false`。
8. **限制与安全注意事项**：服务器只应监听回环地址，没有访问控制，账号密码是明文约定的演示值；
   `allowedUsers` 为空时任何能发消息的人都能用 `/set-window-here` 移动窗口；服务器重启后客户端需要重新启动；
   客户端按键表和聊天命令。

旧的 `docs/README.md` 和 `docs/protocol.md` 删除：用户需要知道的写进新的 `README.md`，线协议的完整说明
以本文 §3 为准。

## 14. 测试计划

全部写在 `backends/fake-tui/tests/*.test.ts`，用 `node:test` 与 `node:assert/strict`，不编译，由
`node --import tsx/esm --test backends/fake-tui/tests/*.test.ts` 运行。三类替身：

- **fake `ChatClient`**（`tests/helpers.ts`）：`request` 记录 `{ type, data, timeoutMs }` 后交给测试给的
  `onRequest` 脚本（成功、失败、挂起、按 `timeoutMs` 超时）；`emit(event, data)` 用创建 client 时传入的
  `onEvent` 投递事件；`account` 由测试设置；`stop()` 与真实客户端一致，立即让所有挂起的请求以 `CLOSED`
  失败（否则「`stop` 后在途的 `send` 以 `false` 结束」无法按真实行为验证）。runtime 测试用它，不碰网络。
- **真实服务器**：`createChatServer({ port: 0, dataDir: 临时目录 })`，每个用例结束前 `stop()`。
  需要走协议的测试用 `ChatConnection`，不再另写测试客户端。
- **时间**：重试间隔用 `mock.timers` 推进（循环里的等待用的是全局 `setTimeout`）；发送时限用注入的小
  `sendTimeoutMs` 或 `mock.timers.tick`。

### 14.1 backend：对应 `backends/README.md` §6

| 要求 | 测法 |
|---|---|
| 入站过滤：私聊、群里真正 @bot、bot 自己的消息、非白名单用户、没有正文的消息；剔除 @bot 后为空 | 逐类 `emit`，断言 fake `input` 收到的文本列表。私聊文本原样进入；群消息 `mentions` 含 bot id 才进入，不含或只引用 bot 不进入；`senderId` 等于 bot 的不进入；非白名单用户不进入且记 info；只 `@dshbot` 不说话且没有回复、空白私聊不进入，只 `@dshbot` 回复一条消息 → `input([], quote)`；`@dshbot2 foo@dshbot @dshbot ok` 进入后为 `@dshbot2 foo@dshbot  ok`；其它人的 `@` 保留 |
| 引用拼装 | 带 `replyTo` 的消息进入 `input` 时以 `> 引用\n` 开头（只 `@dshbot` 回复一条消息时正文为空，`input([], quote)`），多行引用每行都有 `> `；引用里的 `@dshbot` 保留；先剔除正文里的 @bot 再拼引用 |
| 窗口固定 | 首条有效消息后，另一个群或私聊的消息不再产生 `input`；被过滤掉的消息不固定窗口；`/set-window-here` 从群、私聊、另一个群发来时都重新固定；带参数、多行、大小写不同、手打 `> ` 行的都原样进入 `input`；引用另一条消息而正文是命令的算命令；非白名单用户的命令被忽略且窗口不变 |
| 回执 | 文本为 `[窗口] 已固定在此处。`，请求发到命令所在的群或私聊，不带 `replyTo`；fake 返回失败或挂起时只发一次、只记 warn，窗口仍已固定，随后的 `send` 发往新窗口；**在途 `send` 挂起时发来命令，回执请求立即发出，不排在它后面**；`stop` 后不再发出回执 |
| 发送 | 两次 `send` 的请求按调用顺序排列，上一条完成前不发起下一条；4000 单元一条请求，4001 单元两条且拼接后与原文相同，最后一行完整落在最后一段；没有输出点、未 `start`、已 `stop`、非字符串时返回 `false`；未登录（`NOT_READY`）、服务器拒绝、超时都返回 `false` 且不抛异常；第一条分段失败后不再发后面的分段；空白文本返回 `true` 且不发请求 |
| `stop` 之后 | `emit` 不再产生 `input`；在途的 `send`（请求挂起）在 `stop` 后立即以 `false` 结束；之后 `send` 返回 `false` |
| `send` 调用栈内不调用 `input` | 没有事件时调用 `send`，断言 `input` 未被调用；`send` 挂起期间 `emit` 一条消息，断言 `input` 是在事件回调里被调用的（`send` 的 Promise 仍未结束） |

本设计特有的测试：

- **`index.test.ts`**（合同表面）：模块只有三个导出；缺 `logger` / `input` 时抛出合同原文的错误；缺环境变量、
  配置非法时抛出带键名或变量名的错误，信息里不含密码；第二次 `start` 抛错；未 `start` 时 `send` 返回 `false`，
  `stop` 无效果；`start` 在服务器不可达时立即返回；**import 模块本身不建立任何连接**（import 前后
  `process.getActiveResourcesInfo()` 里没有新增的 TCP 句柄）。
- **`config.test.ts`**：默认值；每个键的非法值报错；环境变量缺失报错；用户名格式报错；`allowedUsers` 去空白、
  去重、空项报错；未知键被忽略。
- **`inbound.test.ts`**：`stripMention` 的边界用例；`quoteBlock` 的多行与空引用；`isAllowed`。
- **`runtime-lifecycle.test.ts`**：`start` 两次抛错、`stop` 幂等；`input` 同步抛出或返回 rejected Promise 时只记 warn。
- **`client.test.ts`**（真实服务器）：登录后 `account` 正确；未登录时 `request` 立即以 `NOT_READY` 失败；
  服务器重启后按重试间隔重新登录（`mock.timers` 推进 1 秒、2 秒）；密码错误时 warn 带 `CREDENTIALS` 且继续重试；
  `stop` 后不再重连、在途请求以 `CLOSED` 失败。
- **从旧测试移植的用例**（删除旧测试之前先移植）：多行气泡只产生一次 `input`（旧的 `backend-filter.test.mjs`
  「one user bubble produces exactly one core input」，放进 `runtime-inbound.test.ts`）；三个聊天连续发
  `/set-window-here` 后窗口是最后一个，三条回执各发往各自的聊天（旧的 `backend-window.test.mjs`
  「multiple commands」，放进 `runtime-window.test.ts`）；`replyTo` 指向早于历史窗口的消息时仍然有效
  （旧的 `server.test.mjs`，见 §14.3 持久化一条）。
- **`cli.test.ts`**（两个命令行程序作为真实进程）：登录或注册被服务器拒绝后，客户端进程以退出码 1 结束；
  数据目录里已经有账号时 `--seed` 跳过并给出提示，服务器照常运行，收到 Ctrl+C 后以退出码 0 结束。
- **`port-integration.test.ts`**（真实 `index` + 真实服务器 + 注入的 `input`）：用 `ChatConnection` 扮演 alice，
  在群里发 `@dshbot hello` 后 `input` 收到 `hello`；`imi_backend_send` 的消息出现在 alice 收到的 `message.new`
  里，且 `input` 的调用次数不变；`/set-window-here` 的回执出现在聊天里；`stop` 之后 `send` 返回 `false`。

### 14.2 协议与连接

- **`protocol.test.ts`**：`req` / `encode` 的输出；解码器处理分片、一帧多行、空行、`\r\n`；坏 JSON、超大帧抛
  `ChatError('BAD_FRAME')`；`mentionNames` 的去重、边界、上限；`parseAddress`；`isValidUsername`。
- **`connection.test.ts`**（对一个几行代码的原始 TCP 服务器）：请求与响应按 `rid` 关联，并发请求不串；
  事件帧到达 `onEvent`；超时 reject `TIMEOUT`；`close` 让在途请求以 `CLOSED` 失败且 `onClose` 只调用一次；
  对端断开、坏帧也走到 `onClose`。

### 14.3 服务器（`server.test.ts`，用 `ChatConnection`）

- 认证：注册即登录；重名 `USERNAME_TAKEN`；用户名不合法 `USERNAME_INVALID`；密码错误 `CREDENTIALS`；
  未认证的请求 `UNAUTHORIZED`；响应里没有 `salt` / `hash`。
- 群：建群者入群；邀请后对方入群并收到 `group.joined`；非成员打开群 `NOT_MEMBER`；群名为空
  `GROUP_NAME_INVALID`；邀请不存在的人 `NOT_FOUND`；`groups.list` 只有自己的群。
- 消息：`mentions` 解析成群成员的 id、非成员忽略；所有成员（含发送者）收到 `message.new`；空白和超过
  4000 单元的文本 `TEXT_INVALID`；`replyTo` 是被引用消息的全文；`replyTo` 指向不存在的消息 `REPLY_INVALID`；
  历史条数的默认值与上限。
- 私聊：双方看到同一个会话 id、各自的 `peer` 是对方；`dm.message` 发给双方；第三人读写 `NOT_MEMBER`；
  和自己私聊 `BAD_REQUEST`；不存在的人 `NOT_FOUND`。
- 帧：非 `req` 帧和坏 JSON 回 `BAD_FRAME` 并断开；未文档化的请求 `BAD_REQUEST`。
- 持久化：重启后账号、群、私聊、消息都在；`replyTo` 指向早于历史窗口的消息仍然有效。
- 种子数据：`seedDemo` 在空数据目录上创建三个账号和一个三人群，bot 在群里；已有账号时不改动任何数据。

### 14.4 客户端

- **`tui-keys.test.ts`**：按 `r` 引用并把焦点移到输入框，之后输入的 `r` 不再被当成引用键；`Tab` 循环切换焦点；
  `↑↓` 移动；`Esc` 取消引用；`Ctrl+U` 清空；`Enter` 在不同焦点下的动作；`Ctrl+C` 返回 `quit`。
- **`tui-render.test.ts`**：常见与窄屏尺寸下每行显示宽度恰好等于列数、行数恰好等于终端行数；长消息折成多行
  且不超出右栏；私聊标题与引用提示；空状态给出 `/dm`、`/create` 提示；`parseKeys` 对方向键、控制字符、
  中文的解析；`displayWidth` 对中文和 emoji 的计算。

`main.ts` 含终端读写和进程退出，不做自动化测试，由实现阶段的手动联调覆盖（§13 第 5 步）。

## 15. 与公共约定不一致之处、需要同步的文档

与合同、`backends/README.md` 没有冲突。两处它们没有规定、本设计做出了选择的地方：

- 空白文本的 `send` 返回 `true`（§6.1）。
- 固定回执不在限流时重发：假服务器没有限流（README §4 的「可以」在这里没有适用对象）。

本阶段不改、但实现时需要一起更新的文件（不在本次设计文档的改动范围内，列给审核者）：

| 文件 | 需要改什么 |
|---|---|
| `backends/fake-tui/docs/protocol.md` | 被 `README.md` 和本文 §3 取代，删除 |
| 根 `README.md`、`docs/design/architecture.md` | 指向 `backends/fake-tui/docs/README.md` 的链接已由集成阶段统一更新，本 backend 不处理 |
| `docs/requirements/commands-and-config.md:532,555` | 删除 `outboundQuote` 的示例和配置键说明 |
| `cordis.patch.yml:34`、`scripts/setup-profile.mjs`、`tests/helpers/acceptance-real-chain.mjs:77` | 可选：删除 `outboundQuote: none`；留着也只是被 backend 忽略的未知键 |

## 16. 与旧版的差异

沿用的做法见梳理 §9：NDJSON 帧、服务器解析 mention、backend 用同一条正则剔除 `@bot`、确定性的私聊 id、
命令的识别位置、私聊不 trim、服务器的认证与视图投影、原子写加追加写、客户端的纯函数按键与渲染。

其余都是简化，对应的问题与理由见梳理 §10 和本文 §0、§3：一个 `ChatConnection` 取代四份协议客户端；
连接循环取代回调嵌套与内部串行链；共享的 `segment.ts` 取代自带副本；删除 `outboundQuote`；协议只保留有使用方的
请求和字段；服务器消息全放内存、`stop()` 等写入完成；`--seed` 取代种子脚本；客户端消息折行、参数必须给全。
