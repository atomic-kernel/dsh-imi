# feishu backend 设计

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 由 runtime 逐部件发送（§13：文字分段、媒体流式上传、失败原位占位）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法。
>
> **媒体与引用（2026-12-20 追加）**：图片 / 文件的收发与「引用带图」的设计在 [§13](#13-媒体与引用设计2026-12-20-追加)（事实依据见
> [研究 §9](../research/feishu.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)）。§13 已实现：§1「不支持」里的「入站富文本 `post`、图片、文件」
> 与 §4.4 第 2 步的 `message_type === 'text'` 限制随之作废；§4.5 的引用拼装由 §13.5 取代；实现与伪码的偏离见 §13.12。

> 状态：设计稿（第 2 版，已按审核意见修订）；实现与测试另起。依据：[backend 合同](../../../../docs/design/backend-contract.md)、
> [backends/README.md](../../../README.md)、[平台调研](../research/feishu.md)（引用记号 `[S n]` 沿用调研文档）。
> 文中标「SDK 源码」的事实，来自本仓库已安装的 `@larksuiteoapi/node-sdk@1.73.0`
> （`node_modules/@larksuiteoapi/node-sdk/lib/index.js`），官方文档没有明说。

## 0. 关键取舍

1. **用官方 SDK**，在 `imi_backend_start` 内部动态 `import()`；用户必须手动安装，未安装时 `start` 给出安装命令后失败。
2. **事件 handler 是同步函数**：去重、入队后立即返回，任何网络调用都不在 handler 里 `await`。
   SDK 在 handler 返回的 Promise 结束后才发 ACK（SDK 源码），所以这是满足「3 秒内确认」的唯一可靠办法。
3. **入站用一条 Promise 链保序**：机器人身份的等待和引用回读都是异步的，后到的消息必须排在前一条之后才调用 `input`。
4. **`markdown: true` 时用富文本 `post` 的 `md` 节点发送**，否则用 `text`。两者走同一个发送接口，只有请求体不同。
5. **`start` 不等待网络**：调用 `ws.start()` 后立即返回，只因配置错误抛错（合同 §1、§11）。连接状态通过 SDK 的
   回调记日志；机器人身份在第一次需要时读取，入站流程先等它。

## 1. 目标与范围

支持：

- **私聊**（`chat_type: p2p`）：用户发给机器人的全部文本消息。
- **群聊**（`chat_type: group`）：只有平台 `mentions` 列表里包含机器人的消息；`@所有人`、只 @ 别人不算。
- **引用 / 回复**：事件只带 `parent_id` / `root_id`，backend 回读被引用消息，拼成 `> ` 引用块；回读失败时只送正文。
- **话题**（带 `thread_id` 的消息）：每个话题是一个独立窗口；输出用 reply + `reply_in_thread` 留在话题内。
- **`/set-window-here`**：任何聊天（含话题）里都能固定或重固定窗口，并发回执。
- **Markdown**：核心配置 `markdown: true` 时按 Markdown 发送（§8.3）。
- **Lark 国际版**：`domain: lark`。

不支持（列入用户 README 的「限制」）：

- 入站语音、视频、表情、卡片、合并转发：一律忽略，不调用 `input`（文本、图片、文件、富文本见 §13）。用户发来的这类消息不会被处理。
- 卡片消息、卡片回调、流式更新、消息编辑与撤回、表情回应。
- 非话题聊天里的「出站引用」（回复最后一条输入）：普通聊天的输出直接发到聊天，不引用用户消息。
- 命令联想 / 补全（飞书没有机器人侧的补全接口）。
- 多账号：一个进程一个应用。
- 持久化：固定窗口与去重集合只在内存里，进程重启即丢。

## 2. 接入路线：官方 SDK，延迟导入

**选择**：`@larksuiteoapi/node-sdk`，不用自己解析 protobuf 帧。

理由：

- 自己实现长连接要写 endpoint 发现、WebSocket 握手、protobuf 帧编解码、分片重组、ping/pong、ACK、重连状态机、
  tenant token 获取与刷新，并且需要 `protobufjs`——而本任务不允许新增依赖。
- SDK 已经把上面这些做完了，backend 只需要：构造 `Client` / `EventDispatcher` / `WSClient`，注册一个 handler。
- SDK 已在 `devDependencies`（1.73.0），测试注入 fake，不碰真实平台。

代价与约束：

- SDK 不能进 `dependencies`（核心测试 `tests/foundation-profile.test.mjs` 要求它不在其中），所以**用户必须手动安装**。
  模块顶层不能出现对它的静态 import；唯一的引用是 `imi_backend_start` 里的 `await import('@larksuiteoapi/node-sdk')`。
  导入失败时 `start` 抛错，错误信息里带安装命令（§7）。
- SDK 内部用 `console` 打日志，合同禁止 backend 用 `console`；而且 SDK 在换取 token 的请求失败时会把原始
  `AxiosError` 交给它的 logger，该对象的 `config.data` 含明文 `app_secret`（SDK 源码）。因此 backend 给
  `Client` / `EventDispatcher` / `WSClient` 都传一个**静默 logger**，SDK 自己的日志全部丢弃；连接状态由 backend
  通过 `onReady` / `onError` / `onReconnecting` / `onReconnected` 回调自己记录。
  静默 logger 必须是**带有 `error`、`warn`、`info`、`debug`、`trace` 五个空方法的对象**，不能写成 `{}`：
  SDK 的 `Client` 与 `EventDispatcher` 构造函数会立刻调用 `this.logger.info(...)`，`{}` 会让构造抛出 `TypeError`。
  也不能靠 `loggerLevel: fatal` 来静默：这两个构造函数写成 `params.loggerLevel || LoggerLevel.info`，
  `fatal` 的数值是 0，会被当成没传。

从 SDK 源码确认、设计依赖的行为：

| 行为 | 对设计的影响 |
|---|---|
| 收到一个事件帧后，SDK `await` 我们注册的 handler，**然后**才发送 ACK；handler 抛错时 ACK 带 `code: 500` | handler 必须同步返回且不抛错（§4.2） |
| 每个 WebSocket 帧各自触发一次 handler，SDK **不**串行化 | 到达顺序要由 backend 自己保证（§4.3） |
| handler 收到的是 `header` 与 `event` 字段**扁平合并**后的对象（`data.message`、`data.sender`、`data.event_id`…） | 入站解析直接读 `event.message` / `event.sender` |
| `Client` 与 `WSClient` 的 `domain` 只认 SDK 导出的 `Domain` 枚举值；`formatDomain` 对其它值原样返回，请求会打到相对地址 | 配置里的 `feishu` / `lark` 必须先映射成 `sdk.Domain.Feishu` / `sdk.Domain.Lark`（§4.1、§6） |
| `ws.start()` 立即返回，连接成功后触发 `onReady`；App ID 格式不对时只打日志、不报错，此后不会有任何回调 | 不能以 `ws.start()` 的返回判断是否连上；凭据问题由机器人身份的读取暴露（§4.3） |
| HTTP 2xx 时 API 调用返回响应体 `{ code, msg, data }`；HTTP 4xx/429 时抛 `AxiosError`（`error.response.status`、`error.response.data.code`） | 发送失败有两种形状，要统一识别（§5.4） |
| `close({ force: true })` 同步关闭连接并停止重连 | `stop` 直接调用即可 |
| 断线后按服务端下发的间隔自动重连；不可重试的错误或重试耗尽时触发 `onError` | 运行期重连不需要 backend 做任何事，只需记日志 |

## 3. 模块划分

```text
backends/feishu/
├─ src/
│  ├─ index.ts      合同导出：三个函数；校验 context、延迟导入 SDK、持有唯一的 runtime 实例
│  ├─ config.ts     配置解析：校验 backend 键、从环境变量读凭据
│  ├─ inbound.ts    纯函数：入站事件的过滤与加工（解析、@ 判定、剔除 @bot、引用块）
│  ├─ outbound.ts   纯函数：出站请求体（text / post 两种）、分段上限、发送失败分类
│  ├─ util.ts       几个共用的小工具：安全取字段、非空字符串、错误原因
│  └─ runtime.ts    有状态部分：连接、事件 handler、保序管道、机器人身份、固定窗口、去重、发送节奏与超时、回执
├─ login/
│  └─ check.ts      凭据检查脚本（编译为 check.js）
└─ tests/
   ├─ helpers.ts    fake SDK 与事件构造器
   ├─ inbound.test.ts / outbound.test.ts / config.test.ts / login-check.test.ts
   ├─ runtime.test.ts
   └─ index.test.ts
```

| 文件 | 职责 | 导出 |
|---|---|---|
| `index.ts` | `imi_backend_start`：校验 `context.logger` / `context.input`（缺则抛错）→ 拒绝二次启动 → `parseConfig` → 动态导入 SDK（失败则抛带安装命令的错误）→ `createRuntime(...)` → `runtime.start()`；任一步失败都保证不留下 runtime。`imi_backend_stop`：清空实例并 `stop()`。`imi_backend_send`：没有实例时返回 `false`，否则转给 `runtime.send(text)` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（仅此三个） |
| `config.ts` | 读取 §6 的全部键，非法值抛出带键名的错误；凭据只从环境变量读 | `parseConfig(raw, env)` → 冻结的配置对象；`type BackendConfig` |
| `inbound.ts` | `parseInbound(event, botOpenId, allowedUsers)`：过滤并产出一条入站消息；`stripMentions`：剔除机器人的占位符、保留他人 `@`、还原 `@所有人`；`quoteBlock(item)`：把回读到的消息变成 `> ` 行 | `parseInbound`、`stripMentions`、`quoteBlock`、`type Inbound` |
| `outbound.ts` | `messageBody(chunk, markdown)`：生成 `msg_type` + `content`；`classifyFailure(errorOrBody)`：从两种失败形状里取出 `code` / `msg` 并判断是否限流；`CHUNK_MAX_BYTES` | `messageBody`、`classifyFailure`、`CHUNK_MAX_BYTES` |
| `util.ts` | `inbound.ts`、`outbound.ts`、`runtime.ts` 共用的小工具 | `isRecord`、`prop`、`nonEmpty`、`numOf`、`reasonOf` |
| `runtime.ts` | `createRuntime({ config, logger, input, sdk })` → `{ start, stop, send }`。`sdk` 由调用方传入（真实 SDK 或 fake），本文件不导入 SDK | `createRuntime`、`type Runtime` |

不建的抽象：没有「平台接口」接口层，`runtime.ts` 直接调用 `sdk.client.im.v1.message.*`；
没有事件系统或状态机，连接、入站、发送都是顺序代码。

## 4. 入站数据流

### 4.1 连接与事件形态

`runtime.start()` 只做同步或立即返回的操作，不等待任何网络结果：

1. 映射域名：`domain = config.domain === 'lark' ? sdk.Domain.Lark : sdk.Domain.Feishu`。
2. `client = new sdk.Client({ appId, appSecret, domain, logger: SILENT_LOGGER })`。token 的获取与刷新由 SDK 负责。
3. `dispatcher = new sdk.EventDispatcher({ logger: SILENT_LOGGER }).register({ 'im.message.receive_v1': onReceive })`。
4. `ws = new sdk.WSClient({ appId, appSecret, domain, logger: SILENT_LOGGER, handshakeTimeoutMs: connectTimeoutMs,
   wsConfig: { pingTimeout: 10 }, onReady, onError, onReconnecting, onReconnected })`，
   然后 `ws.start({ eventDispatcher: dispatcher })`。
   `handshakeTimeoutMs` 让卡住的握手在有限时间内失败并进入 SDK 的重连流程；`pingTimeout`（秒）让半开连接
   在收不到任何帧时被主动断开重连，而不是一直假在线。
5. 标记为已启动，返回。

`start` 返回之后，连接与凭据的状态只通过日志体现（§9）：

- `onReady`：记 info「飞书长连接已就绪」，并提示「收不到消息时请在开发者后台选择长连接并订阅
  `im.message.receive_v1`」。用户 README 的「启动与验证」让用户查看这条日志。
- `onReconnecting`：记 warn。`onReconnected`：记 info。
- `onError`（SDK 已放弃重连）：记 warn，提示需要重启 dsh。

backend 不自建重连或恢复逻辑。机器人身份不在 `start` 里读取，见 §4.3。

只订阅 `im.message.receive_v1`。其它事件即使到达，SDK 找不到 handler 也会直接 ACK，不会引发重推。

### 4.2 handler：同步返回，保证 3 秒内确认

```ts
function onReceive(event: unknown): undefined {
  try {
    if (stopped) return
    const messageId = event?.message?.message_id
    if (typeof messageId !== 'string' || messageId === '') return
    if (!rememberSeen(messageId)) return          // 重复投递
    chain = chain.then(() => deliver(event))       // 按到达顺序排队
  } catch (error) {
    logger.warn(`处理事件失败：${reasonOf(error)}`)
  }
  return undefined
}
```

- handler 内没有任何 `await`：去重、入队都是同步的，整个函数在毫秒内返回，SDK 随即发送 ACK。
  等待机器人身份、解析、引用回读、`input`、回执发送都发生在 handler 返回之后的 `deliver` 里。
- handler 自身出错只记日志，不向外抛：SDK 会把抛错的 handler 的 ACK 标成 `code: 500`，平台如何对待这种 ACK
  没有文档，不去冒险。

**按 `message_id` 去重**（官方要求以 `message_id` 去重，不要依赖 `event_id` [S35]）：

- `rememberSeen` 在入队**之前**同步执行，直接读 `message.message_id`：重复投递可能紧跟在首次之后到达，
  那时首条消息可能还在等机器人身份或引用回读。
- 集合只在内存里，保留最近 1000 个 id（`Set` + 超出时删最旧的）。不持久化：只有没能在 3 秒内 ACK 时平台才会
  重推（间隔 15 秒、5 分钟、1 小时、6 小时 [S39]），而同步 handler 几乎不会触发重推；进程崩溃导致的重推
  发生在重启之后，那时窗口也未固定，重复一次输入是可接受的代价。

### 4.3 保序管道与机器人身份

`chain` 是一条 Promise 链：每条通过去重的事件按到达顺序追加一个 `deliver`。`deliver` 依次执行：

1. `await identity()` 取机器人身份；取不到则放弃本条消息。
2. `parseInbound`：过滤并解析；被拒绝的消息丢弃（白名单外的记一条 info）。
3. 正文不是 `/set-window-here` 且带引用时，回读被引用消息（限时 2 秒，§4.5）。命令用不上引用块，跳过回读，
   回执也就不会被回读拖延。正文为空时这条消息是否有效取决于引用，所以回读提前到固定窗口之前（只读 API、
   不下载、不留暂存文件）：引用没有内容就不算有效输入，不固定窗口，静默丢弃。
4. 调用同步的 `dispatch`（§4.6）。

- SDK 不保证 handler 的执行顺序，`input` 的调用顺序完全由这条链决定：先到的消息先 `dispatch`。
- 没有引用的消息也要排在前一条消息的 `deliver` 完成之后，这是保序的代价；身份已读到、回读限时 2 秒，
  所以最坏情况下一条无引用消息会晚 2 秒进入核心。
- `deliver` 永不 reject（内部 catch 后记日志），链不会断。
- `stop()` 不等待链排空：`deliver` 在每次 `await` 之后、`dispatch` 开头都检查 `stopped`，停止后不再调用 `input`。

**机器人身份的读取**。`botOpenId` 来自 `client.request({ url: '/open-apis/bot/v3/info', method: 'GET' })`
响应里的 `bot.open_id`，群聊的 @ 判定必须用它。它在第一次需要时读取，而不是在 `start` 里：

- 入站的 `deliver` 先 `await identity()`；已经读到时它立即返回。出站的 `send` 不需要等它：窗口只可能在身份
  读到之后才固定，`send` 走到发送时身份必然已经缓存。
- 还没读到时发起一次读取（限时 `connectTimeoutMs`），成功后缓存。入站消息在保序管道里逐条处理，所以读取
  不会并发，不需要合并正在进行的读取。
- 读取失败：每次失败的读取记**一条** warn，形如
  `读取机器人身份失败：code 10014 app secret invalid。请运行 node dist/backends/feishu/login/check.js 检查
  App ID / App Secret、应用是否已发布、是否已添加机器人能力`。日志以「读取机器人身份失败」开头并带平台返回的
  `code` / `msg`，用户能直接看出是身份读取出了问题、该做什么。
  这次失败的行为：正在处理的那条入站消息记完日志后**丢弃**（不调用 `input`）。
  不做定时重试；下一条入站消息或下一次 `send` 会再试，网络恢复后自动恢复，凭据错误则每次都给出同一条提示。
- `stop` 引起的中止不记日志。

### 4.4 过滤（`parseInbound`，纯函数）

按顺序，任一不满足即拒绝：

1. `event.message` 与 `event.sender` 是对象。
2. `message.message_type` ∈ {`text`, `post`, `image`, `file`}（§13.3）。其它类型不支持。
3. `sender.sender_type === 'user'`。机器人（包括本机器人）发出的消息、系统事件由此排除。
4. `sender.sender_id.open_id`、`message.chat_id`、`message.message_id` 都是非空字符串。
5. `chat_type === 'p2p'`，或 `chat_type === 'group'` 且 `message.mentions` 中存在一项满足
   `id.open_id === botOpenId`。`@所有人` 的 mention 没有 `id`，自然不满足。
   取值既不是 `p2p` 也不是 `group` 时按群处理（要求 @）：调研指出 `DH` 的代码还处理了取值 `topic`，但官方事件
   文档里没有这个取值（未确认）；按群处理是最保守的选择，即使出现也不会把整群消息都放进核心。
6. `allowedUsers` 为空，或包含该 `open_id`。
7. 解析 `message.content`（JSON 字符串）得到 `text`，用 `stripMentions` 处理后 `trim()` 非空；为空时要有媒体或引用（只 @bot 回复一条消息）。

`stripMentions`：飞书把 @ 替换成占位符 `@_user_N`，身份在 `mentions[].key` 里 [S43]。

- 机器人对应的占位符删除（所有出现）；其他人的占位符替换成 `@名字`（事件带 `name`），没有名字时保留原占位符。
- `@所有人` 的占位符（`key` 为 `@_all`，或 `mentioned_type` 为 `all` [S7]）固定替换成 `@所有人`。
- 替换按占位符长度降序进行，避免 `@_user_1` 吃掉 `@_user_10` 的前缀。
- 私聊消息没有 `mentions`，函数原样返回。

产出 `Inbound = { chatId, threadId: string | null, messageId, rootId: string | null, text, quoteId: string | null }`；
`threadId` 取自 `message.thread_id`，`rootId` 取自 `message.root_id`，没有就是 `null`。

### 4.5 引用拼装

- `quoteId`：优先 `message.parent_id`，否则 `root_id`（且不等于 `message_id` 本身）。
- 话题里的每条消息 `parent_id` 与 `root_id` 都指向话题根消息 [S48]，所以**话题内的每条输入都会带上根消息的引用块**。
  这是平台数据决定的，文档里要写明。
- 回读：`client.im.v1.message.get({ path: { message_id } })`，限时 2 秒，取 `data.items[0]`。
  用 `quoteBlock` 把其中 `body.content`（`text` 类型的 JSON）的每一行变成 `> ` 开头，超过 2000 字符截断并加 `…`，
  末尾补一个换行。被引用消息不是 `text`（例如图片）：不拼引用块，也不记日志，这是正常情况。已删除、无权限
  或超时：记一条 warn（带错误码，并提示回读被引用消息需要读消息权限，参考实现申请的是
  `im:message:readonly`），不拼引用块。
- 交给核心的文本：`引用块 + 正文`。正文已经剔除过 `@bot`；引用块里的内容不做 mention 处理，其中的 `@bot`
  占位符原样保留。用户手打的 `> ` 开头的行属于正文，原样保留。

### 4.6 窗口固定与 `/set-window-here`（`dispatch`，同步）

窗口身份 = `{ chatId, threadId }`，同群的不同话题是不同窗口。

```ts
function dispatch(inbound: Inbound, quote: string): void {
  if (stopped) return
  const target = { chatId: inbound.chatId, threadId: inbound.threadId }
  if (inbound.text === '/set-window-here') {           // 引用拼装之前的正文，trim 后精确相等
    pin = target
    routeMessageId = inbound.rootId ?? inbound.messageId
    void sendReceipt(target, routeMessageId)
    return                                              // 不调用 input
  }
  if (pin !== null && !sameWindow(pin, target)) return  // 其它聊天：静默忽略
  if (pin === null) pin = target                        // 首条有效输入自动固定，不发回执
  routeMessageId = inbound.rootId ?? inbound.messageId
  void input(quote + inbound.text)                      // 同步入队；附 catch 以防万一
}
```

- 命令在 `allowedUsers` 过滤之后识别（`parseInbound` 已经过滤），不在白名单的用户发的命令被忽略。
- 群里的命令同样需要真正 @ 机器人，和普通输入一样。
- 带参数、多余文字、换行的都不是命令，原样交给 `input`。
- `routeMessageId` 是话题的路由锚点：**话题根消息的 id**（事件带 `root_id` 时），事件没带 `root_id` 时用消息本身。
  发送接口不能以 `thread_id` 为目标 [S36]，参考实现在话题内一律 reply 到根消息并带 `reply_in_thread: true`
  [S5][S9]。每次进入 `input` 的消息都会更新它，刚固定时的命令消息也会设置它；普通聊天不使用它。
- 普通输入从不移动固定窗口；只有 bootstrap 和命令两处写入 `pin`。

## 5. 出站数据流

### 5.1 `send` 的主干

```ts
async function send(text: string): Promise<boolean> {
  if (stopped || pin === null) return false
  if (typeof text !== 'string') return false
  const target = snapshot()                       // pin + routeMessageId，只在开始时读一次
  const deadline = now() + sendTimeoutMs          // 一条逻辑消息的总预算
  for (const chunk of segmentText(text, CHUNK_MAX_BYTES, utf8ByteLength)) {
    if (stopped) return false
    if (!(await deliverChunk(target, chunk, deadline, 3))) return false
  }
  return true
}
```

- 输出点在 `send` 开始时同步读取一次：重新固定后，在途的 `send` 仍发往旧窗口，之后的 `send` 发往新窗口。
- 没有输出点（未固定）、未 `start`、已 `stop`：返回 `false`。
- 空字符串：分段结果是空数组，一条都不发，返回 `true`。核心在 `send` 返回 `false` 后会补发
  `[发送失败] 消息未送达。`（`src/events/send-actor.ts`），把「没东西可发」报成失败会误导用户。
- 非字符串参数返回 `false`。
- 分段用共享模块 `backends/shared/src/segment.ts`，按 UTF-8 字节计，不拆代理对与 CRLF，footer 落在最后一段。
- `send` 的调用栈内不调用 `input`：入站只从 `onReceive` → `chain` 这条路径进入。

### 5.2 发往哪里：路由列表

每个物理消息按顺序尝试一组路由，第一条成功即止（限流失败不换路由，见 §5.4）：

| 窗口 | 路由 |
|---|---|
| 普通聊天（`threadId` 为空） | `message.create`：`params.receive_id_type = 'chat_id'`，`data.receive_id = chatId` |
| 话题 | ① `message.reply`：`path.message_id = routeMessageId`（话题根消息），`data.reply_in_thread = true`；② 平台明确拒绝（返回错误码，且不是限流）时退到 `message.create`，发到群主时间线 |

话题的回退是有意的降级：锚点消息被撤回时 reply 会被平台拒绝；若直接返回 `false`，核心补发的 `[发送失败]` 同样
发不出去，用户在话题里什么都看不到。退到主时间线至少让输出可见，同时记一条 warn 说明「输出落到了话题之外」。
只有平台明确拒绝时才回退：网络错误或超时意味着平台可能已经收到了那次回复，再发一条会造成重复，所以直接
返回 `false`。

两种路由的请求体都由 `messageBody(chunk, markdown)` 生成（§8.3），`content` 是 JSON 字符串。

### 5.3 发送节奏（回复预算 5 QPS）

预算：向同一用户 5 QPS、向同一群组 5 QPS（群内所有机器人共享）[S36]；另有按应用 1000 次/分钟、50 次/秒的
总限制 [S37]。超出时平台返回 `230020` 或 HTTP 429 [S36][S37]。

控制节奏的办法只有一条规则：**向同一个 `chat_id` 的两次发送之间至少间隔 `sendIntervalMs`（默认 250 毫秒）**，
也就是 backend 自己最多 4 条/秒，给群内其它机器人和平台的计数窗口留余量。`send` 的物理分片和固定回执
共用这份记录，因为它们可能同时发往同一个群；私聊的 `chat_id` 与用户一一对应，所以同一用户的预算也由同一个
键覆盖。节奏等待受 `send` 的总预算约束。

实现是**预留时段**：`pace(chatId)` 在入口处同步算出本次的发送时刻——取「当前时刻」与「该聊天上一个预留时刻
加 `sendIntervalMs`」中较晚的一个——把它记为该聊天新的预留时刻，然后才等待到那一刻。在途的 `send` 与回执
可能同时进入节奏控制，这样做它们会拿到两个不同的时刻；如果先等待再记录，两者会算出同一个等待时间、
同时被唤醒，最小间隔就失效了。

### 5.4 一个物理消息的发送：`deliverChunk`

```ts
async function deliverChunk(chatId, routes, chunk, deadline, maxAttempts): Promise<boolean> {
  for (const route of routes) {
    for (let attempt = 1; ; attempt += 1) {
      if (stopped) return false
      await pace(chatId, deadline)                      // 同步预留时段，再等到那一刻
      const remaining = deadline - now()
      if (stopped || remaining <= 0) return false
      let failure: Failure
      try {
        const body = await bounded(call(route, chunk), remaining)   // 剩余预算内没有结果 → 超时
        if (body.code === 0) return true
        failure = classifyFailure(body)                 // HTTP 200 但 code ≠ 0
      } catch (error) {
        if (stopped) return false                       // stop 触发的中止
        if (isTimeout(error)) { logger.warn('发送超时'); return false }
        failure = classifyFailure(error)                // HTTP 4xx/429 或网络错误
      }
      if (failure.rateLimited) {
        if (attempt >= maxAttempts) return false        // 限流耗尽：直接失败，不换路由
        await bounded(sleep(500), deadline - now())     // 等 500 毫秒再试
        continue
      }
      if (failure.code === null) return false            // 网络错误：平台可能已收到，不换路由
      break                                             // 平台明确拒绝：换下一条路由
    }
  }
  return false
}
```

- `maxAttempts`：`send` 传 3，固定回执传 1（§5.6）。
- 换路由的条件：只有平台明确拒绝（失败带有平台错误码，且不是限流）才换下一条路由。网络错误（没有错误码）
  和超时直接返回 `false`：平台可能已经收到了那次发送，换路由重发会造成重复消息。
- `classifyFailure` 统一两种失败形状：HTTP 2xx 的响应体 `{ code, msg }`，以及抛出的错误
  （`error.response.status === 429`，或 `error.response.data.code`）。**限流**指 `code` 为 `230020`、`99991400`
  或 HTTP 状态 429。`230006` 是「未启用机器人能力」[S36]，不是限流，不重试；日志里附带
  「请在开发者后台添加机器人能力」的提示。

遇到限流时的处理就是上面这一条规则：500 毫秒后重试，至多共 3 次，全部受剩余预算约束。重试耗尽后直接返回
`false`，不落到下一条路由：限流说明的是发送太频繁，不是回复锚点失效，退到主时间线既解决不了限流，还会把
分片发到话题之外。失败后由核心补发 `[发送失败]`。不做更长的退避，也不读取 `x-ogw-ratelimit-reset`：
在 `send` 的有限时间里，等得再久也只是把整条输出管道堵住。

只有限流这种「平台明确没有发出」的失败才重试；超时和网络错误不重试，避免平台其实已收到时产生重复消息。
因此不需要 `uuid` 幂等键。

`bounded(promise, ms)`：`promise`、超时、`stop` 信号三者取先到者；超时与 `stop` 都以一个内部错误结束等待，
调用方据此返回 `false`。它用在机器人身份读取、API 调用和两处等待（节奏、限流）上。

### 5.5 `stop`

```ts
function stop(): void {
  stopped = true
  resolveStop()                          // 在途的 bounded(...) 立即结束等待
  ws?.close({ force: true })             // 同步：断开连接并停止 SDK 重连
}
```

- 之后 `onReceive` 直接返回，`deliver` 与 `dispatch` 都检查 `stopped`，所以不再调用 `input`。
- 在途或排队中的 `send`：都停在某个 `bounded(...)` 或下一次循环检查上，立即以 `false` 结束，不需要
  `stop` 等待它们。飞书的 HTTP 请求无法取消，被放弃的请求可能在平台侧完成，这是可接受的。
- 在途的机器人身份读取、固定回执：同样立即结束，不记日志；没有排队中的回执需要处理。
- `stop` 不触碰固定窗口和核心状态；重复调用无效果。

### 5.6 固定回执

`sendReceipt(target, routeMessageId)` 在 `dispatch` 里以 `void` 调用，不等待：

- 文本固定为 `[窗口] 已固定在此处。`（本 backend 自己复制一份，不建共享常量）。没有 footer，不经过核心。
- 目标与普通输出一致：话题里 reply 到 `routeMessageId` 并带 `reply_in_thread`，普通聊天 `create` 到该聊天。
  回执只有这一条路由，不回退到主时间线。
- 发送走同一个 `deliverChunk`，`maxAttempts` 为 1：同样的节奏与超时（预算为 `sendTimeoutMs`），但**不重试**，
  遇到限流也不重试，与 `backends/README.md` §4「回执不重试」一致。
- 失败或超时只记一条 warn「固定回执未能送达；窗口已固定」，不回滚固定。
- 回执不与在途的 `send` 串行：两者可能同时调用平台 API，先后顺序不做保证；同一聊天内由预留时段保证间隔。

## 6. 配置

backend 从核心传来的扁平配置对象里读下面的键；凭据只从环境变量读，不进 YAML、日志或任何文件。

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `appIdEnv` | 可选 | `DSH_IMI_FEISHU_APP_ID` | 存放 App ID 的环境变量名 |
| `appSecretEnv` | 可选 | `DSH_IMI_FEISHU_APP_SECRET` | 存放 App Secret 的环境变量名 |
| `domain` | 可选 | `feishu` | `feishu`（open.feishu.cn）或 `lark`（open.larksuite.com）。传入 SDK 前映射为 `sdk.Domain.Feishu` / `sdk.Domain.Lark`（§2） |
| `allowedUsers` | 可选 | `[]` | 允许使用的发送者 `open_id` 列表；空表示不限制。为空时任何能联系到机器人的人都可以用 `/set-window-here` 抢走窗口，生产环境建议配置 |
| `connectTimeoutMs` | 可选 | `15000` | 读取机器人身份、WebSocket 握手各自的上限（正整数） |
| `sendTimeoutMs` | 可选 | `30000` | 一条逻辑消息（含全部分片、节奏等待与限流重试）的总预算；固定回执用同一口径（正整数） |
| `sendIntervalMs` | 可选 | `250` | 向同一聊天连续发送的最小间隔（≥ 0 的整数） |
| `markdown` | 可选 | `false` | 核心配置键；核心负责校验，backend 只判断 `=== true` 来决定发送格式 |

校验规则：`domain` 只接受两个取值；`allowedUsers` 必须是字符串数组（去首尾空白、去重）；数值键必须是
对应范围的整数；`appIdEnv` / `appSecretEnv` 必须是非空字符串。任一不满足时 `start` 抛出带键名的错误。
指定环境变量缺失或为空时 `start` 抛出带变量名的错误。App ID 必须符合长连接要求的形状（`cli_` 加 16 位十六进制，
SDK 源码里 `ws.start()` 用同一规则校验），否则 `start` 抛错：SDK 遇到不合形状的 App ID 只打一条日志就静默返回，
在这里报错能让用户立刻知道问题所在。其它键（核心键与未知键）忽略。

与旧版相比删掉的键：`outboundQuote`（非话题聊天不再做引用回复）、`stateFile`（去重不再持久化）。

## 7. 登录

飞书机器人没有「用户登录」：凭据就是企业自建应用的 App ID / App Secret，程序用它换取 `tenant_access_token`，
不需要用户授权 [S40][S41]。注册步骤（创建企业自建应用、添加机器人能力、选择长连接、订阅
`im.message.receive_v1`、申请权限、发布版本、把机器人加入群或私聊）属于用户 README 的内容。下面只列影响设计的约束：

- **先启动 dsh，再在后台保存订阅方式**：后台保存「使用长连接接收事件」时必须有客户端在线 [S39]。backend 的
  `start` 不等待连接，这对 backend 没有额外要求，但 README 的步骤必须按这个顺序写；「启动与验证」一节让用户
  查看 §4.1 的「飞书长连接已就绪」日志。
- **SDK 需要用户手动安装**：在已安装的 dsh-imi 包目录执行
  `npm install --include=dev --no-save --no-package-lock @larksuiteoapi/node-sdk@1.73.0`；`start` 在 SDK 缺失时的
  错误信息里带这条命令。
- **`login/check.ts`（编译为 `check.js`）不依赖 SDK**：它用 Node 内置 `fetch` 调用换 token 与读机器人信息这两个
  接口，输出脱敏的 App ID、机器人名称与 `open_id`，不打印 token 与 secret，失败时退出码为 1。不依赖 SDK 的理由：
  它要在 SDK 安装之前也能用来排查凭据问题，而且 backend 读取机器人身份失败时的日志会提示运行它（§4.3）。
  `login/` 下不另设 README，步骤只写在 backend 的 README 里。
- **不做扫码创建应用**。平台提供扫码创建应用的设备流 [S51][S17]，本设计不采用：扫码只能代替创建应用、添加能力、
  申请权限、添加事件这几步，事件订阅方式仍要在后台手动选择，应用很可能仍需发布版本（调研未确认），所以用户
  无论如何都要去后台；扫码流程依赖 SDK 的 `registerApp`，而 SDK 恰恰是用户此时可能还没安装的；扫码创建后的
  应用状态也没有确认过的来源。

## 8. 平台限制的应对

### 8.1 单条消息长度

官方只限制请求体大小：`text` 150 KB、`post` 30 KB [S36]；超出返回 `230025`。请求体是 JSON 字符串，正文里的
字符会被转义：换行、引号、反斜杠变成两个字符（体积最多膨胀一倍），其它控制字符写成 `\uXXXX`（六倍），
非 ASCII 字符原样保留；官方也提醒含样式标签时实际消息体更长 [S36]。

每个物理消息的正文上限取 **14 000 字节（UTF-8）**。前提是模型输出里换行、引号、反斜杠占多数、其它控制字符
很少：这时请求体不超过约 28 KB，加上 `post` 的结构开销仍在 30 KB 以内。控制字符密集的文本会超过 30 KB，
平台以 `230025` 拒绝，本条 `send` 返回 `false`、日志里有错误码，核心补发 `[发送失败]`；backend 不为这种情况
再按转义后的长度分段。这个上限对 `text` 与 `post` 共用，省去按格式区分；14 KB 已经是一条很长的气泡。
`markdown: true` 时，分片边界可能落在一个代码块或表格中间，相邻两条 `post` 各自渲染，边界处的格式会不完整；
这是已知限制，只影响超过 14 KB 的单条输出。

### 8.2 回复预算

见 §5.3、§5.4：同一聊天最小间隔 `sendIntervalMs`；`send` 遇到限流在 500 毫秒后重试，至多 3 次，受
`sendTimeoutMs` 约束，仍失败返回 `false`；固定回执不重试。用户 README 的「回复预算」一节写明：飞书不区分
主动发送与被动回复，群组额度由群内所有机器人共享；`/show-tools`、`/output-interval` 可以减少气泡数量；
额度无法自行提升 [S37]。

### 8.3 Markdown

核心配置 `markdown` 决定核心输出的形状：`false` 时输出纯文本；`true` 时核心输出 Markdown（`**粗体**`、
行内与围栏代码、`---` 分隔、列表等），段落之间用空行分隔（`src/output/format.ts`）。

backend 的对应关系：

| `markdown` | 消息类型 | 请求体 `content` | 效果 |
|---|---|---|---|
| `false`（默认） | `text` | `JSON.stringify({ text: chunk })` | 原样显示，不渲染 Markdown |
| `true` | `post` | `JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: chunk }]] } })` | 按 CommonMark 0.31 + GFM 渲染 [S42] |

选择 `post` 的 `md` 节点而不是卡片，理由：

- 官方推荐用它发送 Markdown 内容 [S42]；语法是标准 CommonMark + GFM，与核心输出的写法一致。
- 它和 `text` 走完全相同的发送接口、路由、节奏与额度，发送流程不需要为 Markdown 做任何额外处理。
- 卡片（`interactive` + `markdown` 组件）是另一套语法与转义规则（`<` 要写成 `&#60;` 等 [S44]）、有 200 个
  组件的上限、标题与表格只在 JSON 2.0 可用、旧客户端不渲染列表与代码块 [S44]；它的优势是可原地更新，
  适合流式输出，而本 backend 不做流式更新。

需要让用户知道的限制（写进 README）：`post` 的 `md` 节点不支持 Setext 标题、缩进代码块、原始 HTML、
邮箱自动链接 [S42]；部分样式需要较新的客户端；单个换行通常按软换行处理 [S42]。显示不理想时把
`markdown` 设为 `false` 即可回到纯文本。`text` 模式下飞书会解释少量标签（`<at …>`、`[文本](链接)`
[S42]），核心输出里若恰好出现这些写法会被平台当作标签处理，backend 不做转义。

## 9. 错误处理

尺度：记日志、返回 `false`；只有配置错误才让插件加载失败。不自建重试框架或恢复机制。日志只用
`logger.info` / `logger.warn`（核心的 `BackendLogger` 只有这两级），前缀 `[dsh-imi:backend:feishu]`，
不打印凭据、token 和消息正文。

| 失败路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context.logger` 或 `context.input` 缺失 | `start` 抛错 | 插件加载失败 |
| 配置键非法、环境变量缺失 | `start` 抛错，信息含键名或变量名 | 插件加载失败 |
| SDK 未安装 | `start` 抛错，信息含 §7 的安装命令 | 插件加载失败 |
| SDK 对象构造失败（例如 SDK 版本不兼容） | `start` 抛错 | 插件加载失败 |
| 长连接迟迟未建立（网络不通、代理拦截 WebSocket、App ID 格式不对） | `start` 照常返回；SDK 自动重试；没有回调时不会有任何日志，凭据或 App ID 的问题由下一行的身份读取报出 | 日志；期间不会有回复 |
| 运行中断线 | SDK 自动重连；`onReconnecting` 记 warn，`onReconnected` 记 info | 日志；断线期间发的消息不会有回复 |
| SDK 放弃重连 | `onError` 记 warn，提示重启 dsh | 日志；此后不再有回复 |
| 读取机器人身份失败（App Secret 错、应用未发布、未添加机器人能力、网络不通） | 记 warn，带平台 `code` / `msg`，提示运行 `login/check.js`；本次入站消息丢弃；下一条消息再读 | 日志；没有回复 |
| 事件 handler 内部异常 | 记 warn，照常同步返回（ACK 正常） | 日志 |
| 发送者不在白名单 | 忽略，记 info 并带上其 `open_id`，方便管理员填写白名单 | 日志 |
| 引用回读失败或超时 | 记 warn（含错误码与所需权限），只送正文 | 日志；模型看不到被引用的内容 |
| 发送被平台拒绝（非限流） | 记 warn；话题窗口退到主时间线再试一次；否则返回 `false` | 核心补发 `[发送失败]`；日志 |
| 发送遇到限流 | 500 毫秒后重试，至多 3 次；耗尽后直接返回 `false`，不换路由 | 核心补发 `[发送失败]`；日志 |
| 发送遇到网络错误或超时 | 记 warn，返回 `false`，不重试，也不换路由 | 核心补发 `[发送失败]`；日志 |
| 错误码 `230006` | 记 warn 并提示「请在开发者后台添加机器人能力」，返回 `false` | 同上 |
| 固定回执发送失败、超时或被限流 | 记 warn，不重试、不回滚固定 | 日志；窗口已固定但没有回执 |
| `stop` 时在途的身份读取、`send` 或回执 | 以 `false` 结束或直接放弃，不记日志 | — |
| 消息体超长（`230025`）等其它平台错误 | 按普通发送失败处理 | 同「发送被平台拒绝」 |

## 10. 调研中「未确认」事项的取舍

| 未确认事项 | 取舍 | 出错时用户怎样知道 |
|---|---|---|
| SDK 的传递依赖是否导致 pnpm 拒绝安装 | 不在文档里解释原因，只把它当作给定约束：SDK 不进 `dependencies`，用户手动安装 | 未安装时 `start` 报出安装命令 |
| `post` 的 `md` 节点遇到不支持语法时的显示效果 | 采用 `post`；README 列出不支持的语法并建议显示异常时关闭 `markdown` | 用户看到渲染异常的气泡；backend 无法检测 |
| 事件 `chat_type` 是否会出现 `topic` | 只认 `p2p` / `group`；其它取值按群处理（要求 @） | 若出现新取值，话题消息需要 @ 才会被处理，不会整群放行 |
| 旧版 token 接口何时下线 | 交给 SDK 处理，不在 backend 里换 token | SDK 升级即可修复；表现为读取机器人身份失败并记日志 |
| SDK 的握手与重连缺陷（参考实现曾打补丁） | 传入 `handshakeTimeoutMs` 与 `wsConfig.pingTimeout`；连接失败由 SDK 重试、回调记日志 | 日志；断线期间没有回复 |
| 话题内发言是否必须 reply 到根消息并带 `reply_in_thread: true` | 按参考实现 reply 到根消息（`root_id`）并带上该参数 [S5][S9]；事件没带 `root_id` 时 reply 到消息本身 | reply 失败时退到主时间线并记 warn；列为真机验证项 |
| `230025`、`230034`、`300305` 等错误码的准确含义 | 不针对单个错误码写分支，统一按平台拒绝处理并记 `code` | 日志里有错误码 |
| `230006` 被参考实现当作限流 | 按官方定义当作配置错误，不重试，日志带提示 | 日志 |
| 是否存在未公开的被动回复配额 | 节奏控制在 5 QPS 以内，不依赖配额 | 若被限流，按限流路径处理 |
| 回读被引用消息需要哪个权限 | 按 `DH` 的做法申请 `im:message:readonly`（它把这项列为可选权限 [S16]）；读不到就降级 | 日志 warn；该条输入没有引用块 |
| 扫码创建的应用是否仍需发布 | 不做扫码创建 | — |
| 卡片回调能否走长连接、`lark_md` 的定位、事件时间单位、机器人撤回窗口、上传上限 | 与本设计无关（不用卡片、不撤回、不传文件、不读时间戳） | — |

## 11. 测试计划

全部测试用注入的 fake 平台替身，不访问真实飞书；写成 `tests/*.test.ts`，用 `node:test` 与
`node:assert/strict`，时间相关的行为用 `node:test` 的 `mock.timers` 推进。旧的 `.mjs` 测试随实现一并替换。

**fake SDK**（`tests/helpers.ts`）：形状与真实 SDK 一致——`Domain`（含 `Feishu`、`Lark` 两个成员的对象）、
`Client`（`request` 返回机器人信息；`im.v1.message.create` / `reply` / `get` 记录参数并按脚本返回响应体或抛错）、
`EventDispatcher`（`register` 保存 handler）、`WSClient`（保存构造参数；`start` 立即返回，`onReady` 等回调
按脚本触发或不触发；`close` 记录调用）。`emit(event)` 调用已注册的 handler 并返回其返回值。
另有一组事件构造器：私聊文本、群里 @ 机器人、带 `parent_id`、带 `thread_id` / `root_id` 等。

对应 `backends/README.md` §6：

| 要求 | 测法 |
|---|---|
| 入站过滤：私聊、群里真正 @bot、bot 自己的消息、非白名单用户、没有正文的消息；剔除 @bot 后为空 | 逐类 `emit`，断言 fake `input` 收到的调用列表；`@所有人`、只 @ 他人、`sender_type: bot`、不支持的 `message_type`、没有媒体和引用的空白正文、只 @bot 且没有引用均为空，只 @bot 回复一条消息 → `input([], quote)`；`@bot hello @other` 得到 `hello @Other`；正文里的 `@_all` 变成 `@所有人`；同时出现 `@_user_1` 与 `@_user_10` 时后者不被前者的替换破坏 |
| 引用拼装 | `parent_id` 存在时 fake `get` 返回一段文本，断言 `input` 收到 `> 引用\n> 第二行\n正文`；`get` 抛错或挂起时只收到正文且有 warn；先发带引用的 A 再发普通的 B，`input` 顺序为 A、B；引用与群内 @bot 同时出现时，引用块里的 `@bot` 占位符原样保留，正文里的被剔除；只 @bot 回复一条消息 → `input([], quote)`，引用回读为 null（撤回 / 卡片）时不 `input` 也不固定窗口 |
| 窗口固定 | 首条有效消息后，其它聊天的消息不再产生 `input`；`/set-window-here` 从私聊、群、另一个话题发来时都重新固定并发一条回执；`/set-window-here foo`、`> /set-window-here`、多行文本都原样进入 `input`；非白名单用户的命令被忽略 |
| 回执 | 文本与目标正确（普通聊天 `create`，话题 `reply` 到根消息且 `reply_in_thread: true`）；fake 返回错误或限流时只调用一次、只记 warn，固定结果不变，`send` 能发往新窗口 |
| 发送 | 两次 `send` 的物理消息按调用顺序排列；三倍上限的文本被切成三段，拼接后与原文相同，最后一行完整落在最后一段；没有输出点、未 `start`、已 `stop` 时返回 `false`；响应体 `code ≠ 0`、抛网络错误、挂起超过 `sendTimeoutMs` 都返回 `false` 且不抛异常；空字符串返回 `true` 且不调用平台 |
| `stop` 之后 | `emit` 不再产生 `input`；在途 `send`（fake 挂起）在 `stop` 后立即以 `false` 结束；`close` 被调用 |
| `send` 调用栈内不调用 `input` | 在没有入站事件时调用 `send`，断言 fake `input` 未被调用；事件在 `send` 期间到达时，`input` 的调用来自 `emit` 之后的微任务而非 `send` 的栈（用一个在 `send` 期间置位的标记断言） |

补充的测试（本设计特有）：

- **同步 ACK**：对带引用的事件 `emit`，返回值是 `undefined` 而不是 Promise；此时机器人身份与 `message.get` 都
  还没有被请求。
- **去重**：同一 `message_id` 发两次只产生一次 `input`，包括首次还在等机器人身份或引用回读时到达的重复。
- **机器人身份**：`start` 不请求机器人身份；读取失败时每条被放弃的消息各记一条带 `login/check.js` 提示的 warn，
  下一条消息会再读；读取成功后不再重复请求；读取挂起超过 `connectTimeoutMs` 按失败处理。
- **节奏与限流**：连续发送的间隔不小于 `sendIntervalMs`；在途的 `send` 与回执同时进入节奏控制时，两次平台调用
  的间隔仍不小于 `sendIntervalMs`；首次返回 `230020` 随后成功时 `send` 为 `true` 且共调用两次、间隔约 500 毫秒；
  持续返回 `230020` 或抛 HTTP 429 时为 `false`，且话题窗口不会落到 `create`；`230006` 不重试且 warn 含提示。
- **话题路由**：固定在话题后 `send` 走 `reply`，锚点是事件的 `root_id`，并带 `reply_in_thread: true`；事件没带
  `root_id` 时锚点是消息本身；`reply` 被平台拒绝时退到 `create`，遇到网络错误或超时不回退。
- **Markdown**：`markdown: true` 时 `msg_type` 为 `post`，`content` 解析后是单个 `md` 节点；`false` 时为 `text`。
- **配置**：每个键的默认值、非法值报错、环境变量缺失报错、App ID 形状不符报错、`allowedUsers` 去重。
- **启动**：`start` 在调用 `ws.start()` 后立即返回，fake 不触发任何回调时也能启动成功；SDK 构造参数里 `logger`
  是带有 `error`、`warn`、`info`、`debug`、`trace` 五个空方法的对象，`domain` 等于 `sdk.Domain.Feishu`
  （`domain: lark` 时等于 `sdk.Domain.Lark`）；`onReady`、`onReconnecting`、`onReconnected`、`onError` 各记一条
  对应级别的日志。
- **合同表面**（`index.test.ts`）：模块只有三个导出；缺 `context` 时抛错；缺凭据时抛错；未 `start` 时 `send`
  返回 `false`、`stop` 无效果。另有一条源码级检查：`src/*.ts` 里没有对 `@larksuiteoapi/node-sdk` 的静态
  `import`，只允许 `import(...)`。「SDK 未安装」的报错分支需要伪装模块解析才能触发，不做自动化测试，
  由代码审阅覆盖。

真机验证（不进自动化）：私聊、群内 @、引用、话题内收发（包括事件没带 `root_id` 时回复到话题内非根消息）、
`/set-window-here`、`markdown` 两种格式的显示效果、14 KB 引号密集的文本在 `text` 与 `post` 两种格式下发送。

## 12. 与公共约定不一致之处

### 12.1 与 `backends/README.md` / 合同

没有不一致。`start` 调用 `ws.start()` 后即返回，只因配置错误抛错，网络与凭据问题都在后台记日志（合同 §1、§11）；
三个导出、`input` 的调用顺序与次数、`send` 的有限时间与返回值、`stop` 的行为、`/set-window-here` 的识别 /
放行 / 回执规则（回执只发送一次，不重试）都按合同与 README 实现。

### 12.2 与旧版实现（`src/*.mjs`）的差异

供实现者参考，旧文件在实现阶段整体替换：

- Markdown 从「不支持」变为按 `markdown` 配置切换 `text` / `post`。
- 分段上限从 9000 字符改为 14 000 字节，并改用共享的 `segment.ts`。
- 删除 `outboundQuote`、`stateFile` 两个配置键与对应的状态文件模块；去重只保留内存集合。
- 删除 `send` 与回执共用的串行链：README 允许回执与在途的 `send` 并发，两者只通过预留时段协调。
- 话题的路由锚点改为话题根消息（事件的 `root_id`），不再取最新一条输入。
- 固定回执只尝试一次、不回退到主时间线、不在限流时重试。
- `start` 不再等待长连接就绪，也不在启动时读取机器人身份；身份在第一次需要时读取。
- 入站解析从 handler 移到保序管道里，handler 只做去重和入队。旧版 handler 也是同步返回的，但只是实现上的巧合；
  新版把它写成明确规则（§4.2），并用「返回值不是 Promise」的测试固定下来。
- `230006` 不再按限流重试。
- 空字符串的 `send` 返回 `true` 而不是 `false`。

## 13. 媒体与引用设计（2026-12-20 追加）

> 状态：已实现（2026-12-20）。lead 已拍板的 6 条列在 §13.1，不再讨论；实现与伪码的偏离见 §13.12。事实依据是
> [研究 §9](../research/feishu.md#9-媒体与引用开放平台事实与参考2026-12-20-补查)（下文沿用 `[S*n*]` 编号；`SDK` 指
> `node_modules/@larksuiteoapi/node-sdk@1.73.0/lib/index.js` 的行号）。合同条款：[backend 合同 §1 / §2 / §5 / §6 / §16](../../../../docs/design/backend-contract.md)；
> 总设计 [media.md §4.1 / §5.4 / §6](../../../../docs/design/media.md)。组织方式与 [telegram §11](../../telegram/docs/design/telegram.md#11-媒体与引用设计2026-12-20-追加)
> 对齐，便于对照；本节只写 feishu 特有的部分，§0～§12 的文字收发路径不变。

### 13.1 已定（lead 拍板）

1. **一条消息一次 `input`，不合并**；`post` 富文本里的 text / img 段按出现顺序成为同一气泡的部件（飞书原生的交错形态，直接映射）。
2. **入站**：`image`（`image_key`）→ `im.messageResource.get`（`type: 'image'`）→ 字节 → `{ type:'image', data, mediaType? }`（mime 从响应头
   取，取不到留空由核心嗅探）；`file`（`file_key`）→ 同 API `type: 'file'` → 流 → `context.stage(name, stream)` → `{ type:'file', path, name }`；
   `post` 里的 `img` 同 image；`interactive` 卡片、`audio` / `media` / `sticker` / `share_chat` 等整条忽略，不进输入（拍板点 3；被引用消息是卡片时 quote 为 `[]`）。
3. **引用**：沿用现有方式（`parent_id` → `root_id` → `message.get` 回读）；被引用消息的 `image_key` / `file_key` 同样下载进 quote 气泡。
4. **出站**：image → 上传 `im/v1/images`（`image_type: 'message'`）→ `image_key` → `msg_type: 'image'` 单发；file → 上传 `im/v1/files`
   （`file_type` 按扩展名映射，未知用 `stream`）→ `file_key` → `msg_type: 'file'` 单发；text 照常。飞书 image / file 消息没有 caption，
   **不合并**；失败原位占位 `[图片 未发送]` / `[文件 <name> 未发送]` 继续、返回 `true`。**流式上传**（研究 §9.5 已验证 SDK + `fs.ReadStream` 是真流式）。
5. **过滤**（`allowedUsers`、窗口、mention）全部通过后再下载。
6. **不做**：合并转发展开、语音、卡片、重试、断点、清理。

### 13.2 模块与类型

| 文件 | 改动 |
|---|---|
| `src/inbound.ts` | `parseInbound` 接受 `text` / `post` / `image` / `file`；新增 `MediaRef`、`Seg`、`contentSegments()`、`postSegments()`；`quoteText(item)` 改为 `quoteSegments(item)`（返回段：文字在前、媒体引用在后）；`Inbound` 新增 `segments`；丢弃条件从 `text === ''` 改为 `segments.length === 0`（文字段全空且没有媒体）；拒绝原因 `'not-text'` → `'unsupported'`、`'empty-text'` → `'empty'` |
| `src/outbound.ts` | `MessageBody.msg_type` 扩为 `'text' \| 'post' \| 'image' \| 'file'`（`outbound.ts:12-15`）；新增 `mediaBody(kind, key)`、`fileTypeFor(name)`；`CHUNK_MAX_BYTES`、`classifyFailure`、`describeFailure`、`hintFor` 不变 |
| `src/runtime.ts` | `Runtime.send(text)` → `send(bubble)`；`createRuntime` 多一个 `stage`；SDK 表面多 `messageResource.get` / `image.create` / `file.create`；`Route.call` 的入参从 `string` 改为 `MessageBody`；`deliver` 拆为「同步放行」+「回读 / 下载」+ `callCore`；新增 `bubbleOf` / `load` / `openResource` / `fetchResource` / `sendMedia` / `upload` / `failureOf`；`stop()` 销毁 `active` 里的在途流 |
| `src/index.ts` | `createRuntime({ …, stage })`（`index.ts:51`，`stage` 从 context 取出后校验）；`imi_backend_send(bubble)` 直接 `runtime.send(bubble)`（`:71-72`），删掉 `bubbleToText` 的 import |
| `backends/shared/src/bubble.ts` | 不变（`mediaPlaceholder(part)` 已导出，`bubble.ts:15-17`） |
| `src/config.ts` | 不变 |

类型（`inbound.ts`）：

```ts
/** 一条消息里需要下载的媒体：来自 image / file 消息，或 post 的 img 节点。 */
export interface MediaRef { kind: 'image' | 'file'; key: string; name?: string }
/** 消息按出现顺序切成的段：文字或媒体引用。 */
export type Seg = { kind: 'text'; text: string } | MediaRef
export interface Inbound {
  readonly chatId: string
  readonly threadId: string | null
  readonly messageId: string
  readonly rootId: string | null
  /** 文字段以 \n 连接、已剔除 @bot、已 trim：只供命令识别与空判。 */
  readonly text: string
  /** 按出现顺序的段（文字段与媒体引用交错）；空数组不会出现。 */
  readonly segments: readonly Seg[]
  readonly quoteId: string | null
}
/** 回读到的被引用消息变成段：文字段（非空时，已按今天的规则截到 2000 字符）在前，媒体引用在后；撤回 / 不支持的类型 / 没有内容 → null。 */
export function quoteSegments(item: unknown): readonly Seg[] | null   // 替代 quoteText
```

类型（`runtime.ts`）：

```ts
import type { Readable } from 'node:stream'
export interface LarkResource { getReadableStream(): Readable; headers: Record<string, unknown> }   // SDK lib/index.js:67748-67767
export interface LarkClient {
  request(payload: { url: string; method: string }): Promise<unknown>
  im: {
    v1: {
      message: LarkMessageApi
      messageResource: { get(args: unknown): Promise<LarkResource> }   // :67724-67768
      image: { create(args: unknown): Promise<unknown> }               // :67439-67455
      file: { create(args: unknown): Promise<unknown> }                // :67691-67707
    }
  }
}
export interface Runtime { start(): void; stop(): void; send(bubble: unknown): Promise<boolean> }
```

`createRuntime` 的参数多一个 `stage: StageFn`（`import type { StageFn } from '../../../src/backends.js'`）。fake SDK 与真实 SDK 都满足上面的结构类型。

新增常量（`runtime.ts` / `outbound.ts`，与 §5.3 同样不做成配置）：

| 常量 | 值 | 说明 |
|---|---|---|
| `DOWNLOAD_TIMEOUT_MS` | 60 000 | 单个入站资源的「响应头 + 正文流」总上界（`bounded` 覆盖响应头，计时器覆盖正文，同一个截止时间） |
| `UPLOAD_IMAGE_MAX_BYTES` / `UPLOAD_FILE_MAX_BYTES` | 10 MiB / 30 MiB | 平台上限 [S60][S61]；`stat` 超限或为 0 直接占位，不发请求 |
| `MEDIA_TIMEOUT_MS` | 60 000 | 单次上传（`image.create` / `file.create`）的 `bounded` 上界，取 `min(剩余预算, MEDIA_TIMEOUT_MS)` |
| `MEDIA_BUDGET_MS` | 60 000 | 每个媒体部件给本次 `send` 追加的预算（§13.6，拍板点 1） |
| `ERROR_BODY_MAX_BYTES` | 16 KiB | 4xx 的错误体（一个流）最多读这么多来取 `code` / `msg` |
| `QUOTE_TIMEOUT_MS` / `SEND_ATTEMPTS` / `RATE_LIMIT_WAIT_MS` | 2 000 / 3 / 500 | 不变 |

### 13.3 入站：消息形状 → 段 → 气泡

`parseInbound` 的前 6 步只有第 2 步变：`message_type` ∈ {`text`, `post`, `image`, `file`}，其它类型（含卡片 `interactive`）拒绝 `'unsupported'`
（`audio` / `media` / `sticker` / `share_chat` / `share_user` / `merge_forward` / `system`）。第 7 步改为：

```ts
const segments = contentSegments(message.message_type, message.content, mentions, botOpenId)
const quoteId = quoteIdOf(message, messageId) // 没有段但有引用时放行：引用有没有内容要到 runtime 回读后才知道
if (segments.length === 0 && quoteId === null) return { ok: false, reason: 'empty', senderId }
const text = joinText(segments)          // 文字段以 \n 连接；只有媒体时为 ''
```

`contentSegments(type, content, mentions, botOpenId)`：`content` 是 JSON 字符串（或已解析对象），解析失败 → `[]`。

| `message_type` | 规则 |
|---|---|
| `text` | `{ text }` → `stripMentions(text).trim()`，空则 `[]`（同今天） |
| `image` | `image_key` 非空 → `[{ kind:'image', key: image_key }]`，否则 `[]` |
| `file` | `file_key` 非空 → `[{ kind:'file', key: file_key, name: file_name ?? 'file' }]`，否则 `[]` |
| `post` | `postSegments(parsed, mentions, botOpenId)`，见下 |

**`postSegments`**（研究 §9.2 的结构；事件里 `title` / `content` 在顶层，回读可能包一层语言）：

1. 解包：`parsed.content` 是数组 → 用 `parsed`；否则依次看 `parsed.zh_cn` / `parsed.en_us` / `parsed.ja_jp`，再用第一个「值是对象且其 `content`
   是数组」的属性；都没有 → `[]`。
2. `title` 非空 → 第一段文字。
3. 逐段落（`content[]` 的每一项是一个节点数组），段内按顺序处理节点，段结束则结束当前文字段：

   | `tag` | 处理 |
   |---|---|
   | `text` / `md` / `code_block` | `text` 字段追加到当前文字段（`code_block` 不加围栏；`md` 的 Markdown 源码就是文字） |
   | `a` | `href` 非空 → `[text](href)`，否则 `text`（与 text 消息入站的链接形态一致，拍板点 4） |
   | `at` | 原样追加 `user_id`（`@_user_N` 占位符，之后由 `stripMentions` 处理：机器人删除、他人变 `@名字`） |
   | `img` | `image_key` 非空 → 结束当前文字段，推入 `{ kind:'image', key: image_key }`；`image_key` 为空则跳过 |
   | 其它（`media` / `emotion` / `hr` / 未知） | 有字符串 `text` 则追加，否则跳过 |

4. 每个文字段 `stripMentions(...).trim()`，空段丢弃（群里「只 @bot + 一张图」的文字段剔空后只剩图片）。

| 消息形状 | `segments` | `input` 的气泡 | 备注 |
|---|---|---|---|
| 纯文本 | `[text]` | `[text]` | 与今天相同 |
| 私聊纯图片 | `[image]` | `[image]` | 纯图片是有效输入（合同 §5） |
| 私聊纯文件 | `[file]` | `[file]`（`path` 来自 `stage`，`name` 来自 `file_name`） | |
| post：`[看这个]` `[img]` | `[text, image]` | `[text, image]` | 图前文字在前 |
| post：`[img]` `[是什么]` | `[image, text]` | `[image, text]` | 媒体开头的气泡：`bubble[0]` 不是 text |
| post：`[img]` `[img]` | `[image, image]` | `[image, image]` | 两张分别下载，一张失败只占位该张 |
| post：`标题` + `第一段` + `第二段` | `[text, text, text]` | `[text('标题\n第一段\n第二段')]` | 相邻文字段以 `\n` 合并成一个部件 |
| post：同段落 `[text, img, text]` | `[text, image, text]` | `[text, image, text]` | 官方要求 img 独占段落，这里不依赖 |
| 群里 `@bot` + 图（post：`[at]` `[img]`） | `[image]` | `[image]` | `at` 剔空；`mentionsBot` 靠事件 `mentions[]`，规则不变 |
| 群里 `image` / `file` 消息 | — | 忽略（`'not-addressed'`） | 这两类消息没有文字也没有 `mentions`，平台数据决定 |
| 卡片（`interactive`）；`sticker` / `audio` / `media` / `share_*` / `merge_forward` | — | 忽略 | `'unsupported'`（拍板点 3） |
| 文字恰为 `/set-window-here`（post 可带图） | `text === '/set-window-here'` | 不调 `input`，媒体不下载 | §13.4 同步段截获 |
| 任一媒体下载失败 | 该段 → 占位文字 | 占位与相邻文字合并（`[text('看这个\n[图片: 平台不支持下载]')]`） | 原因只进日志 |

`text`（文字段以 `\n` 连接）只用于两件事：`/set-window-here` 的精确比较（`看这个\n/set-window-here` 不是命令）与空判。

### 13.4 入站：保序链、过滤顺序与下载

保序链（`chain`，§4.3）不变：`onReceive` 同步入队，`deliver` 在链上逐条执行。变的是 `deliver` 内部的顺序——下载是异步的，而合同 §16
要求 **全部过滤通过之后才能 `stage`**，所以把今天 `dispatch` 的前半（命令识别、窗口过滤、固定、`routeMessageId`）挪到下载之前，
仍是 `deliver` 里第一个 `await identity()` 之后的同步段：

```ts
async function deliver(event: unknown): Promise<void> {
  const openId = await identity()
  if (openId === null || stopped) return
  const parsed = parseInbound(event, openId, config.allowedUsers)          // allowedUsers 在这里过滤
  if (!parsed.ok) { if (parsed.reason === 'not-allowed') log(...); return }
  const inbound = parsed.inbound
  const target: Window = { chatId: inbound.chatId, threadId: inbound.threadId }
  // ---- 同步段：与今天 dispatch 的前半相同，媒体不下载 ----
  if (inbound.text === SET_WINDOW_HERE) {                                   // 引用拼装之前的正文
    pin = target; routeMessageId = anchorOf(inbound); sendReceipt(target, routeMessageId); return
  }
  if (pin !== null && !sameWindow(pin, target)) return                       // 其它聊天：静默忽略，不回读
  // 正文为空的消息是否有效取决于引用：先回读（只读 API，不下载、不留暂存文件），没有内容就不固定窗口
  let quoted: readonly Seg[] | null = null
  if (inbound.segments.length === 0) {
    quoted = await loadQuote(inbound.quoteId)                                // parseInbound 保证此时 quoteId 非 null
    if (quoted === null) return                                              // 撤回 / 卡片 / 回读失败，或 stop 中途打断
  }
  if (pin === null) pin = target                                             // 首条有效输入自动固定
  routeMessageId = anchorOf(inbound)
  // ---- 全部过滤通过后才回读、下载（合同 §16）----
  quoted ??= inbound.quoteId === null ? null : await loadQuote(inbound.quoteId) // 正文非空的消息在这里才回读
  if (stopped) return
  const bubble = await bubbleOf(inbound.segments, inbound.messageId)
  const quote = quoted === null ? [] : await bubbleOf(quoted, inbound.quoteId!)
  if (stopped || (bubble.length === 0 && quote.length === 0)) return
  callCore(bubble, quote.length === 0 ? undefined : quote)
}
```

- `loadQuote`（§4.5）不变：`message.get` 限时 2 秒，取 `data.items[0]`，改调 `quoteSegments`；失败 / 超时 / `code !== 0` 的日志也不变。
- 下载失败的部件留在气泡里当占位文字，所以 `bubble.length === 0` 只在 `stop` 中途打断、或只 `@bot` 回复一条消息（正文空、引用有内容）时出现；后者靠 quote 进核心。

**段 → 气泡**：

```ts
/** 按段的顺序产部件：文字段原样；媒体段下载；任一失败只让该段变成一行占位文字，与前面的文字合并。 */
async function bubbleOf(segs: readonly Seg[], messageId: string): Promise<Bubble> {
  const parts: BubblePart[] = []
  for (const seg of segs) {
    if (stopped) break
    if (seg.kind === 'text') { pushText(parts, seg.text); continue }
    try { parts.push(await load(seg, messageId)) }
    catch (error) { warn(`inbound ${seg.kind} download failed (${reasonOf(error)})`); pushText(parts, downloadPlaceholder(seg)) }
  }
  return parts
}
function pushText(parts: BubblePart[], text: string): void {          // 不出现连续 text（合同 §16）
  const last = parts.at(-1)
  if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: `${last.text}\n${text}` }
  else parts.push({ type: 'text', text })
}
function downloadPlaceholder(seg: MediaRef): string {
  return seg.kind === 'image' ? '[图片: 平台不支持下载]' : `[文件 ${seg.name ?? '未命名'}: 平台不支持下载]`
}
```

**下载 → 部件**：

```ts
async function load(ref: MediaRef, messageId: string): Promise<BubblePart> {
  const { stream, contentType } = await openResource(messageId, ref)
  if (ref.kind === 'image') {
    // 图片整读，字节进内存可接受（media.md §4.1）；不设本地上限，受平台 100 MB 与 DSH 单图上限约束（拍板点 2）
    const chunks: Uint8Array[] = []
    for await (const chunk of stream) chunks.push(chunk)
    return { type: 'image', data: concat(chunks), ...(contentType === '' ? {} : { mediaType: contentType }) }
  }
  const path = await stage(ref.name ?? 'file', stream)                  // 下载流原样交核心落盘，不聚合
  return { type: 'file', path, ...(ref.name === undefined ? {} : { name: ref.name }) }
}

/** 打开一个资源流：bounded 覆盖响应头，计时器覆盖正文（同一个截止时间）；stop() 或超时都 destroy(带 Error)。 */
async function openResource(messageId: string, ref: MediaRef): Promise<{ stream: Readable; contentType: string }> {
  const deadline = Date.now() + DOWNLOAD_TIMEOUT_MS
  let resource: LarkResource
  try {
    resource = await bounded(client.im.v1.messageResource.get({ path: { message_id: messageId, file_key: ref.key }, params: { type: ref.kind } }), DOWNLOAD_TIMEOUT_MS)
  } catch (error) {
    if (error instanceof WaitAbort && error.reason === 'stopped') throw error
    throw await failureOf(error)                                          // 4xx 的错误体是流：读完取 code / msg
  }
  const stream = resource.getReadableStream()
  stream.on('error', () => {})                                              // 同 §13.7：destroy(带 Error) 不能变成未处理的 error 事件
  active.add(stream)                                                        // stop() 时统一 destroy
  const timer = setTimeout(() => stream.destroy(new Error(`下载超过 ${DOWNLOAD_TIMEOUT_MS} 毫秒未完成`)), Math.max(0, deadline - Date.now()))
  timer.unref()
  stream.once('close', () => { active.delete(stream); clearTimeout(timer) })
  return { stream, contentType: mediaTypeOf(resource.headers) }
}
```

- `mediaTypeOf(headers)`：`String(headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()`；空串则省略 `mediaType`，核心按魔数嗅探。
- 正文超时 / `stop()`：`stream.destroy(new Error(…))` 让 `for await` 抛错、或让 `stage` 以流错误 reject（合同 §16：核心不留半写文件）
  → `load` 抛 → 占位；之后 `deliver` 的 `stopped` 检查保证不再 `input`。**必须带 Error**：不带 Error 的 `destroy()` 不会让等待方结束（研究 §9.5）。
- `stage` reject（磁盘满、核心已关闭）与平台下载失败同一条路径：`load` 抛 → 占位。
- `stop()`：`for (const stream of active) stream.destroy(new Error('stopped'))`，与 `stopController.abort()` 一起做；在途下载随之中止。
- 下载不重试（包括限流）；`234037`（> 100 MB）、`99991672` / `234009`（权限）、`230110`（已撤回）等都只是占位 + 日志里的错误码与提示。

**`failureOf(error)`**（`runtime.ts`，约 12 行）：把一次平台调用的失败归一成 `Error`，日志只打 `reasonOf(error)`——`error.response.data` 是
`Readable`（`responseType: 'stream'` 的 4xx）时最多读 16 KiB、`JSON.parse` 后包成 `PlatformFailure(classifyFailure({ response: { status, data } }))`
（不是 JSON 时原文作 `message`），读完错误体也释放了连接；其它错误（`WaitAbort`、`AxiosError`、`stat` 的 `ENOENT`）原样返回。
`class PlatformFailure extends Error { constructor(readonly failure: Failure) { super(describeFailure(failure) + hintFor(failure)) } }`
同时用于「HTTP 2xx 但 `code !== 0`」，日志里因此有 `code 234037 …` 这样的错误码与 `hintFor` 的排查提示，与 §5.4 一致。

### 13.5 入站：引用带图

- `quoteId` 的取法不变：`parent_id` 优先，否则 `root_id`（且不等于消息本身）。话题里每条消息都会带根消息的引用（§4.5）。
- `quoteSegments(items[0])`：`item` 不是对象或 `deleted === true` → `null`；`msg_type` ∉ {text, post, image, file} → `null`（不记日志，
  与今天「被引用消息不是文本」相同）；`body.content` 走 §13.3 的 `contentSegments(msg_type, content, [], '')`（**引用不做 mention 剔除**，合同 §6，
  所以 `mentions` 传空）；文字段以 `\n` 连接后沿用今天的 2000 字符截断与尾部空行清理（`inbound.ts:144-179` 的逻辑搬进新函数），作为唯一的
  文字段放在前面，媒体引用跟在后面；既无文字也无媒体 → `null`。
- 下载用**被引用消息的 `message_id`**（`file_key` 必须与 `message_id` 匹配 [S59]）：`bubbleOf(quoted, inbound.quoteId)`。
- 结果形状：引用纯文字 → `input(正文, [text])`；引用一张图 → `input(正文, [image])`；引用 post「看这个 + 图」→ `[text, image]`；引用文件 →
  `[file]`；引用里的媒体下载失败 → quote 里一行占位（模型看到 `> [图片: 平台不支持下载]`）；引用卡片 → `quote` 为 `[]`；引用 `merge_forward` /
  `audio` 等 → `quote` 为 `[]`。
- 引用里的媒体是**被引用消息**的内容，不与本条消息的媒体合并；两者各自下载、各占气泡里的部件。

### 13.6 出站：`send(bubble)` 逐部件

签名改为 `send(bubble: unknown): Promise<boolean>`；形状检查 `!Array.isArray(bubble)` → `false`，`bubble.length === 0` → `true`
（对应今天的空字符串）。输出点快照与 §5.1 相同，多了媒体预算：

```ts
const mediaCount = bubble.filter((part) => part?.type !== 'text').length
const deadline = Date.now() + config.sendTimeoutMs + MEDIA_BUDGET_MS * mediaCount      // 拍板点 1
for (const part of bubble) {
  if (stopped) return false
  if (part.type === 'text') {
    for (const chunk of segmentText(part.text, CHUNK_MAX_BYTES, utf8ByteLength)) {
      if (!(await deliverChunk(target.chatId, routesFor(target, messageBody(chunk, config.markdown), true), deadline, SEND_ATTEMPTS, '发送失败'))) return false
    }
    continue
  }
  const outcome = await sendMedia(part, target, deadline)                 // 'sent' | 'placeholder' | 'gave-up'
  if (outcome === 'gave-up') return false
  if (outcome === 'placeholder'
      && !(await deliverChunk(target.chatId, routesFor(target, messageBody(mediaPlaceholder(part), config.markdown), true), deadline, SEND_ATTEMPTS, '占位发送失败'))) return false
}
return true
```

- **不合并**：飞书 image / file 消息没有文字字段 [S63]，所以每个媒体部件各成一条物理消息，前后的 text 部件各自按 §8.1 分段发送；
  `[text, image, text, file]` → `text`、`image`、`text`、`file` 四条，顺序不变。媒体开头或结尾的气泡不需要特例（footer 是最后一个 text 部件，
  media.md §5.3）。
- `Route.call` 的入参改为 `MessageBody`：`routesFor(target, body, withFallback)` 对 `text` / `post` / `image` / `file` 一视同仁——
  `message.create({ params, data: { receive_id, ...body } })`，话题里 `message.reply({ path, data: { ...body, reply_in_thread: true } })`，
  回退规则与 §5.2 相同（`reply` 接口接受同一组 `msg_type`，研究 §9.4）。`deliverChunk` 少一个 `chunk` 参数：`route.call(body)`。
- 每条物理消息（文字段、图片、文件、占位）发前都过 `pace(chatId)`（§5.3）；上传本身不是发消息，不计入节奏。
- 固定回执 `sendReceipt` 改传 `messageBody(WINDOW_REPLY_TEXT, config.markdown)`，其余不变。
- `send` 的调用栈内不调用 `input`：入站只从 `onReceive` → `chain` 进入（§5.1）。

### 13.7 出站：上传

```ts
async function sendMedia(part: Exclude<BubblePart, { type: 'text' }>, target: Target, deadline: number): Promise<'sent' | 'placeholder' | 'gave-up'> {
  let stream: Readable | null = null
  try {
    const { size } = await stat(part.path)                                 // node:fs/promises；ENOENT 等直接抛 → 占位，不发请求
    const limit = part.type === 'image' ? UPLOAD_IMAGE_MAX_BYTES : UPLOAD_FILE_MAX_BYTES
    if (size === 0) throw new Error('file is empty')                        // 平台不允许 0 字节
    if (size > limit) throw new Error(`file is ${size} bytes, Feishu accepts at most ${limit}`)
    const name = part.name ?? basename(part.path)
    stream = createReadStream(part.path)
    stream.on('error', () => {})                                            // 见下：destroy(带 Error) 不能变成未处理的 error 事件
    active.add(stream); stream.once('close', () => active.delete(stream))
    const key = await upload(part.type, stream, name, Math.min(deadline - Date.now(), MEDIA_TIMEOUT_MS))
    const body = mediaBody(part.type, key)                                  // { msg_type: 'image' | 'file', content }
    return (await deliverChunk(target.chatId, routesFor(target, body, true), deadline, SEND_ATTEMPTS, '发送失败')) ? 'sent' : 'gave-up'
  } catch (error) {
    if (error instanceof WaitAbort) {
      if (error.reason === 'stopped') return 'gave-up'                      // 只有 stop → 整体 false
      warn(`媒体上传超过 ${MEDIA_TIMEOUT_MS} 毫秒仍未完成`)                   // 单次上传超时 → 与平台失败同样占位继续
      return 'placeholder'
    }
    warn(`send ${part.type} ${part.path} failed (${reasonOf(error)}); sending a placeholder instead`)   // PlatformFailure 的 message 含 code 与提示
    return 'placeholder'
  } finally {
    stream?.destroy(new Error('upload finished'))                           // 已结束时是空操作；中途放弃时让请求随之中止（研究 §9.5）
  }
}

/** 上传一次，不重试：返回 image_key / file_key。 */
async function upload(kind: 'image' | 'file', stream: Readable, name: string, timeoutMs: number): Promise<string> {
  const data = kind === 'image' ? { image_type: 'message', image: stream } : { file_type: fileTypeFor(name), file_name: name, file: stream }
  let body: unknown
  try {
    body = await bounded((kind === 'image' ? client.im.v1.image : client.im.v1.file).create({ data }), timeoutMs)
  } catch (error) {
    if (error instanceof WaitAbort && error.reason === 'stopped') throw error
    throw await failureOf(error)                                   // 4xx：错误体取 code（§13.12 第 3 条）
  }
  // SDK 返回响应体的 data（{ image_key } / { file_key }，顶层、无 code）；2xx 但 code ≠ 0 时没有 data，SDK 返回 null（§13.12 第 1 条）
  const keyField = kind === 'image' ? 'image_key' : 'file_key'
  const code = numOf(prop(body, 'code'))
  if (code !== null && code !== 0) throw new PlatformFailure(classifyFailure(body))
  const key = nonEmpty(prop(prop(body, 'data'), keyField)) ?? nonEmpty(prop(body, keyField))
  if (key === null) throw new Error(`上传没有返回 ${keyField}`)
  return key
}
```

- **流式**：`image` / `file` 字段传 `fs.createReadStream(path)`（SDK 类型就是 `Buffer | fs.ReadStream`）。SDK 的 `formatPayload` 会把 `data`
  复制成普通对象，axios 据此构造 `form-data` 实例并把流当作文件部件，`Content-Length` 来自 `fs.stat`，字节在 socket 排空时逐块读出——
  研究 §9.5 的源码路径与慢生产者实测都证实没有任何聚合；**不能把 `form-data` 包的实例传给 SDK**（会被拆散，请求体错误），也不传 `Buffer`（整读）。
- **取消**：SDK 的 typed API 不透传 axios 的 `timeout` / `signal`，所以放弃上传的办法是 `stream.destroy(new Error())`：axios 在 body 流的
  `error` 上 `req.destroy(err)`（研究 §9.5）。`finally` 统一做；`stop()` 也会对 `active` 里的流做同样的事。创建流之后立刻挂一个**空的
  `error` 监听**：SDK 要先拿到 tenant token 才把 `data` 交给 axios（`formatPayload`，`lib/index.js:100754-100760`），在那之前 form-data 的
  监听还没挂上，此时 `stop()` 或截止触发的 `destroy(new Error())` 会变成未处理的 `error` 事件把进程打崩。
- `fileTypeFor(name)`（`outbound.ts`）：`extname(name).toLowerCase()` 为 `.pdf` / `.doc` / `.xls` / `.ppt` 时映射到 `pdf` / `doc` / `xls` / `ppt`，
  **其它一律 `stream`**（含 `.docx` / `.xlsx` / `.pptx` / `.mp4` / `.opus`）：按 `mp4` / `opus` 上传就必须以 `media` / `audio` 发送，否则 `230055`
  [S65]，而本 backend 只发 `msg_type: 'file'`。
- `mediaBody(kind, key)`（`outbound.ts`）：`kind === 'image'` → `{ msg_type: 'image', content: JSON.stringify({ image_key: key }) }`，
  否则 `{ msg_type: 'file', content: JSON.stringify({ file_key: key }) }`。
- 上传成功后的那条 image / file 消息走普通 `deliverChunk`：限流按 §5.4 重试，话题窗口回退到主时间线；它发不出去 → `'gave-up'` → `send`
  返回 `false`（与文字段失败同级；上传得到的 key 作废）。
- 上传被平台拒绝（`234006` 超限、`234011` 图片格式、`234039` 分辨率、`234007` 未启用机器人、`99991672` 缺权限）→ 记 warn（带错误码与提示）→ 占位。
- 图片部件的 `path` 不带 `mediaType`（合同 §16）：不探测、不转码，格式由平台判定；`.svg` 之类会被 `234011` 拒绝 → 占位。

### 13.8 失败表

| 方向 | 场景 | 行为 | 用户 / 模型看到 |
|---|---|---|---|
| 入站 | `messageResource.get` 4xx：`234037` > 100 MB、`99991672` / `234009` 权限、`234003` key 与消息不匹配、`234043` 合并转发 / 卡片资源、`230110` 已撤回 | 读完错误体取 `code`，记 warn（含 `hintFor`），该段占位 | 模型看到 `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]`；日志有错误码 |
| 入站 | 下载的网络错误、超过 60 s（响应头或正文） | 同上 | 同上 |
| 入站 | `stage` reject（磁盘满、核心已关闭） | 同上；核心不留半写文件 | 同上 |
| 入站 | `post` 里某张 `img` 下载失败 | 只占位该张，其它段与文字照常 | 占位文字落在原位 |
| 入站 | `sticker` / `audio` / `media` / `share_*` / `merge_forward`；卡片（`interactive`） | 整条忽略 | 无 |
| 入站 | 群里 `image` / `file` 消息（无 `mentions`） | `'not-addressed'`，忽略 | 无 |
| 入站 | 引用的媒体下载失败 | quote 里一行占位文字 | 模型看到 `> [图片: 平台不支持下载]` |
| 入站 | 被引用消息已撤回（`deleted`）或类型不支持 | `quote` 为 `[]`，不记日志 | 模型只看到正文 |
| 入站 | `stop` 时在途下载 | `destroy`，不再 `input`；已 `stage` 的文件由核心 shutdown 时随进程目录删除 | 无 |
| 出站 | `stat` 读不到（ENOENT）、0 字节、超过 10 MB / 30 MB | 占位，不发请求 | `[图片 未发送]` / `[文件 <name> 未发送]`；日志 warn |
| 出站 | 上传被平台拒绝（`234006` / `234011` / `234039` / `234007` / `99991672`） | 记 warn（错误码 + 提示），占位继续，`send` 返回 `true` | 同上 |
| 出站 | 上传超时（60 s）、网络错误 | 记 warn，占位继续 | 同上 |
| 出站 | 上传被限流（`230020` / 429） | 不重试，占位继续 | 同上 |
| 出站 | 上传成功但 image / file 消息发不出去（平台拒绝且无路由可退、网络错误、限流耗尽） | `send` 返回 `false` | `[发送失败] 消息未送达。` |
| 出站 | 占位文字自身发送失败、任何文字段失败 | `send` 返回 `false` | 同上 |
| 出站 | `stop` 或截止时在途上传 | `stream.destroy(new Error())`，请求中止，`send` 以 `false` 结束 | 无 |

### 13.9 测试清单

**`tests/helpers.ts` 的扩展**（fake 仍不碰网络与磁盘）：

- `createFakeSdk` 的 `Client.im.v1` 新增 `messageResource.get`（记录 `{ message_id, file_key, type }`，按脚本
  `resources?: Record<'<message_id>/<file_key>', { chunks: Uint8Array[]; contentType?: string } | Error>` 返回
  `{ getReadableStream: () => Readable.from(chunks), headers: { 'content-type': contentType ?? 'application/octet-stream' } }`，默认两个 chunk 的
  `image/png`，用来证明流式透传）；`image.create` / `file.create`（记录 `data`，**`for await` 消费 `data.image` / `data.file`** 并统计字节数与 chunk 数，
  存进 `state.uploads: Array<{ kind, name?, bytes, chunks, stream: boolean }>`；按脚本 `onUpload?: (call) => unknown` 返回
  `{ code: 0, msg: 'ok', data: { image_key: 'img_fake' } }` / `{ code: 0, data: { file_key: 'file_fake' } }` 或抛错）。`state` 新增 `resources`、`uploads`。
- `startHarness` 多一个 `stage?: StageFn` 注入：默认 fake `stage` 收集 `{ name, chunks: Uint8Array[] }` 进 `stageCalls`，返回
  `/fake/inbound/<n>-<name>`；`Harness` 新增 `bubbles: Bubble[]` / `quotes: Bubble[]` 记录原始气泡（现有 `inputs` / `quotes` 的文本形式保留，由它们经
  `bubbleToText` 派生）。
- 事件构造器新增 `imageEvent({ imageKey })`、`fileEvent({ fileKey, fileName })`、`postEvent({ paragraphs, title, mentions })`；
  `receiveEvent` 的 `content` 可直接传入对象。`onGet` 的默认返回补 `msg_type: 'text'`、`deleted: false`。
- 下载链多了几层 `await`：`flush()` 默认轮数够用时不动；不够的用例用 `harness.nextInput()`（`input` 被调用时 resolve）等待。

| 文件 | 用例 |
|---|---|
| `inbound.test.ts` | §13.3 表格逐行：`text` → `[text]`；`image` → `[{kind:'image', key}]`，`image_key` 空 → `'empty'`；`file` → `[{kind:'file', key, name}]`，`file_name` 缺省 `'file'`；post 顶层与 `zh_cn` 包装两种形状解析结果相同；`title` 成第一段；`[text, img]` / `[img, text]` / `[text, img, text]` 的段顺序；相邻两段文字在 `text` 里以 `\n` 相连；`a` 有 `href` → `[text](href)`、无 `href` → `text`；`at` 的 `@_user_1` 在群里被剔除、`@_user_2` 变 `@名字`；`media` / `emotion` / `hr` 跳过；未知 `tag` 有 `text` 则取；卡片 / `audio` / `sticker` / `merge_forward` → `'unsupported'`；群里 `image` 消息 → `'not-addressed'`；`quoteSegments`：`deleted: true` → `null`，卡片 → `null`，`msg_type: 'image'` → `[image]`，post → 文字 + 媒体，2000 字符截断保留，`merge_forward` → `null` |
| `runtime.test.ts`（入站） | 私聊图片 → `input([{ type:'image', data, mediaType: 'image/png' }])`，字节等于 fake 的两个 chunk 拼接；私聊文件 → `stageCalls[0]` 有 2 个 chunk、`name` 为 `file_name`、`input` 在 `stage` resolve 之后才调用、气泡为 `[{ type:'file', path, name }]`；`[text, img]` → `[text, image]`；两张图第二张失败 → `[image, text('[图片: 平台不支持下载]')]`；`resources` 脚本抛 AxiosError（`response.data` 是含 `{"code":234037}` 的流）→ 占位且 warn 含 `234037`；下载正文挂起超过 60 s → 占位；`stage` reject → 占位；引用图片 → `quotes[0]` 为 `[image]`，`resources` 记录的 `message_id` 是 `parent_id`；引用 post → `[text, image]`；引用已撤回 / 卡片 → `quotes[0]` 为 `undefined` 且无 warn；只 @bot 回复一条消息 → `bubbles[0]` 为 `[]`、`quotes[0]` 非空且固定窗口，引用回读为 null → 不 `input` 也不固定窗口；两条消息第一条带文件且下载被 deferred 卡住、第二条纯文本 → `input` 顺序仍是到达序；非白名单用户、其它窗口、`/set-window-here` + 图片 → `resources` 调用为空；`stop` 时在途下载 → 流被 `destroy`、不再 `input` |
| `runtime.test.ts`（出站） | `[text, image, text, file]` → 四条物理消息：`text`、`msg_type: 'image'` + `image_key`、`text`、`msg_type: 'file'` + `file_key`，顺序不变；`uploads[0]` 的 `stream` 为 true、`bytes` 等于测试文件（`helpers.ts` 自身路径）的 `stat` 大小、`chunks > 1`；`file_name` 等于 `name`，`file_type`：`.pdf` → `pdf`、`.mp4` → `stream`、无扩展名 → `stream`；`image.create` 抛 AxiosError → `msg_type: 'text'` 的 `[图片 未发送]` 且 `send` 为 `true`；`code: 234006` → 占位且 warn 含 `234006`；`stat` ENOENT → 占位且 `uploads` 为空；超过 30 MB（用 `stat` 的 fake 或一个大稀疏文件）→ 占位且 `uploads` 为空；上传挂起超过 `MEDIA_TIMEOUT_MS` → 占位且流被 `destroy`（fake 记录的流 `errored` 为 `upload finished`）；话题窗口：image 消息走 `reply` 且 `reply_in_thread: true`；截止时间随媒体数增加（虚拟时钟推进 60 s 后带一个媒体的在途 `send` 仍未放弃）；`stop` 中止在途上传；`send([])` → `true`，`send('x')` → `false`；现有文字用例全部保留 |
| `outbound.test.ts` | `mediaBody('image', k)` / `mediaBody('file', k)` 的 JSON；`fileTypeFor` 的四个扩展名与 `stream` 回退；`messageBody` 不变 |
| `index.test.ts` | 缺 `stage` 抛错（已有）；`createRuntime` 收到 `stage`；`imi_backend_send` 对非数组返回 `false` |

真机验证（不入 `node --test`）：私聊发图片 / GIF / PDF / 30 MB 文件；发「文字 + 图片」的富文本；回复一张图问「这是什么」；群里 `@bot` + 图
（富文本）；群里只发一张图（确认不触发）；`/pending add 看看这个` + 图；模型输出 `![](/tmp/x.png)` 与 `present` 一个 20 MB 文件；慢链路上传
30 MB 文件不被 30 s 预算截断。

### 13.10 已拍板（lead，2026-12-20）

1. **媒体的时间预算**：`MEDIA_BUDGET_MS = 60 s` / 媒体部件（在 `sendTimeoutMs` 之外追加）+ `MEDIA_TIMEOUT_MS = 60 s` / 次上传（§13.2 表），与 telegram 一致。
   否决的备选：维持单一 `sendTimeoutMs`（默认 30 s）——慢链路上 30 MB 必然超时成 `[文件 … 未发送]`。
2. **入站图片不设本地 cap**：删去 `IMAGE_MAX_BYTES`，整读交给 DSH 兜底（单图 50 MiB 由 DSH 拒绝 → 核心占位 `[图片 #k: 未入库]`）；平台上限 100 MB。
   否决的备选：本地 50 MiB cap——多一个常量与一条中止路径。
3. **卡片整条忽略**：不做 `cardText`，`interactive` 与 `sticker` 同列拒绝 `'unsupported'`；被引用消息是卡片时 quote 为 `[]`（回读逻辑不变，取不到文字 / 媒体就没有 quote）。
   否决的备选：最小 `cardText`（标题 + 一层文本组件，约 25 行）。
4. **post 的 `a` 节点**：`[text](href)`（与 text 消息入站的链接形态一致，保留链接）。否决的备选：只取 `text`（dsh-im 做法），模型看不到 URL。
5. **群里的 `image` / `file` 消息没有 `mentions`**：不触发（平台限制，README 已注明）；post 里的 @bot 照现有规则剔除。

### 13.11 不做什么

- 合并转发（`merge_forward`）展开、语音 / 视频 / 表情包 / 群名片 / 个人名片的收发、卡片按钮与回调。
- Range 分片下载（≥ 100 MB 的文件直接占位）、断点续传、重试、进度、清理。
- 出站 `post` + `img` 节点的图文合并（研究 §9.7 备选记录）、把图片扩展名的 `file` 部件升级成 `image`（media.md §5.2 允许，但 `present` 的
  语义是「作为文件交付」）、mp4 / opus 按类型上传（要以 `media` / `audio` 发送，本 backend 不发这两类）。
- 入站 `post` 的 `media`（视频）节点、`emotion`、`hr`；`code_block` 不加围栏；`md` 的 Markdown 原样交给核心。
- 入站图片的格式 / 尺寸校验——交给核心 / DSH；出站图片的转码（TIFF / HEIC 由平台转 JPG）。
- 通过 `httpInstance` 注入自定义 axios 实例来设 `timeout` / `maxBodyLength`（`stream.destroy` 已足够取消；大小由 `stat` 预检）。

### 13.12 实现偏离

实现与上文伪码的差异（均已与 lead 对齐）：

1. **§13.7 `upload()` 的返回体**：SDK 的 `image.create` / `file.create` 返回的是响应体的 `data` 字段（`lib/index.js:67454` / `:67706` 的
   `return res?.data`，其中 `res` 已被默认 `httpInstance` 的响应拦截器换成响应体），即顶层 `{ image_key }` / `{ file_key }`、没有 `code`；
   2xx 但 `code ≠ 0` 时没有 `data`，SDK 返回 `null`（fake axios adapter 实测，2026-12-20）。伪码的 `numOf(prop(body, 'code')) !== 0` 会让每次上传
   都抛错 → 全部占位。实现读 `body?.data?.<key> ?? body?.<key>`（兼容包装形），两者都没有则抛「上传没有返回 image_key / file_key」→ 占位。
   §13.7 的伪码已按实现改写；研究 §9.4「与实测不符」一句已勘误。
2. **上传超时的归属**：伪码把 `WaitAbort` 一律归为 `'gave-up'`，与 §13.8 / §13.9 自相矛盾。实现按合同 §1 与 telegram 的做法：单次上传超时
   （`MEDIA_TIMEOUT_MS`）→ 占位继续、`send` 仍为 `true`；只有 `stop()` → `'gave-up'`；总预算耗尽时后续占位 / 文字的 `deliverChunk` 在
   `remaining <= 0` 上自然返回 `false`，不特判。
3. **`failureOf` 同时用于上传**：上传的 4xx 也经 `failureOf` 归一（`response.data` 是流就读完取 `code`，是对象就直接 `classifyFailure`），
   日志里因此有 `code 234006 …` 而不是 axios 的「Request failed with status code 400」；没有平台错误码时原样返回原错误。
4. **拍板点 2 / 3 的落地**：删 `IMAGE_MAX_BYTES`（常量表、§13.4 伪码、§13.8 一行、§13.9 一条测试）；删 `cardText`，`interactive` 在 `parseInbound`
   第 2 步直接 `'unsupported'`，`quoteSegments` 对卡片返回 `null`。§13.1 / §13.2 / §13.3 / §13.8 / §13.9 已同步修改。
5. **`deliverChunk` 的超时日志**用实际预算（`sendTimeoutMs + MEDIA_BUDGET_MS × 媒体数`）而不是写死 `sendTimeoutMs`：多一个 `budgetMs` 参数，
   回执传 `sendTimeoutMs`。
6. **`MediaRef.name`**：file 消息在 `contentSegments` 里就缺省成 `'file'`，`load` 里的 `?? 'file'` 只是类型上的兜底。
7. **测试替身**：fake 的「挂起正文」用普通 `Readable`（`gatedStream` / `stallingStream`）而不是 `Readable.from(async generator)`——后者被
   `destroy(带 Error)` 时会等 `generator.return()`，挂起中的 generator 让 `'error'` 永远发不出来，`for await` 也就不会抛（真实 SDK 返回的是
   axios 的 `IncomingMessage`，没有这个问题）。fake 的上传先按脚本决定结果、再消费流，结果同样在流读完后才返回。
   出站上传用例在断言前用 `waitFor`（`setImmediate` 条件轮询）代替固定轮数的 `flush`：`stat` 与文件流是真实 I/O，全量测试并行跑时
   十轮 `setImmediate` 不够。
8. **§13.9 的「超过 30 MB」测试**用 `os.tmpdir()` 里的稀疏文件（`truncate` 到 31 MiB，测试结束即删）；只有测试写磁盘，backend 运行时不写。
9. **下载顺序**：实现先回读并下载 quote，再下载正文（§13.4 伪码相反）；两者都在 `stopped` 时直接返回，行为等价。`stop()` 以普通 `Error('stopped')` 销毁在途流，`bubbleOf` 对 `stopped` 不记 warn。
