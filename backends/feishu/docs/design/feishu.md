# feishu backend 设计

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

- 入站富文本 `post`、图片、文件、语音、卡片、合并转发：一律忽略，不调用 `input`。用户发来的带格式消息不会被处理。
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
   回执也就不会被回读拖延。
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
  `读取机器人身份失败：code 10014 app secret invalid。请运行 node backends/feishu/login/check.js 检查
  App ID / App Secret、应用是否已发布、是否已添加机器人能力`。日志以「读取机器人身份失败」开头并带平台返回的
  `code` / `msg`，用户能直接看出是身份读取出了问题、该做什么。
  这次失败的行为：正在处理的那条入站消息记完日志后**丢弃**（不调用 `input`）。
  不做定时重试；下一条入站消息或下一次 `send` 会再试，网络恢复后自动恢复，凭据错误则每次都给出同一条提示。
- `stop` 引起的中止不记日志。

### 4.4 过滤（`parseInbound`，纯函数）

按顺序，任一不满足即拒绝：

1. `event.message` 与 `event.sender` 是对象。
2. `message.message_type === 'text'`。其它类型（含 `post`）不支持。
3. `sender.sender_type === 'user'`。机器人（包括本机器人）发出的消息、系统事件由此排除。
4. `sender.sender_id.open_id`、`message.chat_id`、`message.message_id` 都是非空字符串。
5. `chat_type === 'p2p'`，或 `chat_type === 'group'` 且 `message.mentions` 中存在一项满足
   `id.open_id === botOpenId`。`@所有人` 的 mention 没有 `id`，自然不满足。
   取值既不是 `p2p` 也不是 `group` 时按群处理（要求 @）：调研指出 `DH` 的代码还处理了取值 `topic`，但官方事件
   文档里没有这个取值（未确认）；按群处理是最保守的选择，即使出现也不会把整群消息都放进核心。
6. `allowedUsers` 为空，或包含该 `open_id`。
7. 解析 `message.content`（JSON 字符串）得到 `text`，用 `stripMentions` 处理后 `trim()` 非空。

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
| 入站过滤：私聊、群里真正 @bot、bot 自己的消息、非白名单用户、没有正文的消息；剔除 @bot 后为空 | 逐类 `emit`，断言 fake `input` 收到的调用列表；`@所有人`、只 @ 他人、`sender_type: bot`、`message_type: image/post`、空白正文、只 @bot 均为空；`@bot hello @other` 得到 `hello @Other`；正文里的 `@_all` 变成 `@所有人`；同时出现 `@_user_1` 与 `@_user_10` 时后者不被前者的替换破坏 |
| 引用拼装 | `parent_id` 存在时 fake `get` 返回一段文本，断言 `input` 收到 `> 引用\n> 第二行\n正文`；`get` 抛错或挂起时只收到正文且有 warn；先发带引用的 A 再发普通的 B，`input` 顺序为 A、B；引用与群内 @bot 同时出现时，引用块里的 `@bot` 占位符原样保留，正文里的被剔除 |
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
