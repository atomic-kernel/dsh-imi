# dingtalk backend 设计

> 状态：设计稿第 2 版，已按审核意见修订（删除 `botName` 配置键、统一 Webhook 缺失的处理、连接循环挂 catch、
> 补全 SDK 的 console 输出、补子域用例、压缩篇幅）；实现与测试另起。凭据环境变量改名与群聊里剔除 @机器人 的变更见
> [`dingtalk-env-credentials.md`](dingtalk-env-credentials.md)，本文的相关章节已按它同步。依据：[backend 合同](../../../../docs/design/backend-contract.md)、
> [backends/README.md](../../../README.md)、[平台调研](../research/dingtalk.md)（引用记号 `[S n]` 沿用调研文档）。
> 文中标「SDK 源码」的事实来自本仓库已安装的 `dingtalk-stream@2.1.4`（`node_modules/dingtalk-stream/dist/client.mjs`、
> `constants.mjs`）；标「Python SDK」的事实来自官方
> [`chatbot.py`](https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-python/main/dingtalk_stream/chatbot.py)
> （2026-12-17 读取）。平台事实以调研文档为准。

## 0. 关键取舍

用官方 SDK 建立连接、重连自己写（§2）；出站只走 `sessionWebhook`，不带 access token（§5.2）；发送不限速、
不重试（§5.3）；`markdown: true` 时按钉钉的 Markdown 类型发送，正文不改写（§8.3）；`start` 不等待连接（§4.1）。
理由都写在对应的章节里。
## 1. 目标与范围

支持：

- **私聊**（`conversationType` 为 `1`）：用户发给机器人的全部文本消息。
- **群聊**（`conversationType` 为 `2`）：只有平台字段 `isInAtList === true` 的消息（§4.3）。
- **引用 / 回复**：回调里带有被引用消息的内容时，拼成 `> ` 引用块；字段是钉钉未公开的运行时字段，不存在时只送正文（§4.4）。
- **`/set-window-here`**：任何聊天里发来的命令都能固定或重新固定窗口，并发回执；但群聊消息必须 @机器人，
  而剔除 `@机器人` 文本依赖可选的环境变量 `DSH_IMI_DINGTALK_USER_NAME`（§4.3）：设置了它，群里的 `@机器人 /set-window-here`
  会被识别成命令；未设置时，命令能否在群聊里被识别取决于平台是否把名称留在正文里，用户 README 推荐在私聊里发送。
- **Markdown**：核心配置 `markdown: true` 时按 Markdown 类型发送（§8.3）。

不支持（写进用户 README 的「限制」）：

- 入站的图片、文件、语音、视频、富文本（`richText`，即使含文字）：一律忽略，不调用 `input`。
- 互动卡片、卡片回调、流式更新、消息编辑与撤回、表情回应。
- 出站时 @ 用户、「出站引用」（回复最后一条输入）。
- 话题：钉钉的机器人回调里没有话题维度。
- 命令联想 / 补全、多账号。
- 持久化：固定窗口与去重集合只在内存里，进程重启即丢。

## 2. 接入：官方 SDK，延迟导入

**选择**：用 `new DWClient(...)` 建立 Stream 连接、接收机器人回调，不用内置 `WebSocket` 自己实现协议。

理由：

- 自己实现要写网关地址发现、`SYSTEM` 帧的 `ping` 应答、回调 ACK 帧、连接保活与重连，这些帧格式只在 SDK 源码里
  [S33]；而重连照样要自己写（见下表），自己实现并不省事，还要独自承担协议写错的风险。
- SDK 已是仓库依赖，不需要新增任何包；它只做连接这一件事，backend 要绕开的只有下表几处，每处一两行代码。

从 SDK 源码（2.1.4）确认、设计依赖的行为：

| SDK 行为 | backend 的应对 |
|---|---|
| `connect()` 在构造出 WebSocket 后立刻 resolve，早于 socket 打开；`connected` 只在 `open` 事件里置为 `true` | 以轮询 `client.connected === true` 为准 |
| `autoReconnect` 默认开启：socket 关闭后 1 秒重连，但重连的 `connect()` 失败时没有 `catch`（未处理的 rejection 会让进程退出），失败后也不再重试；服务端发来 `SYSTEM` 帧的 `disconnect` 时只把 `connected` 置为 `false`，socket 不关闭，不会触发重连 | 传 `autoReconnect: false`，重连由 §4.1 的循环负责 |
| `getEndpoint()` 用的 axios 请求没有超时，`connect()` 无法取消 | 每次尝试都限时；超时就丢弃这个 client，下一次尝试用新的 client（§4.1） |
| `debug: true` 时 `getEndpoint()` 会把含 `clientSecret` 的配置打印到控制台 | 固定传 `debug: false` |
| 收到 `CALLBACK` 帧只触发监听器，不自动 ACK；`socketCallBackResponse(messageId, result)` 才发送 ACK | 回调里先 ACK，再处理（§4.1） |
| `registerCallbackListener(topic, cb)` 把订阅写进配置，随 `connect()` 一次性上报 | 先注册监听器，再 `connect()` |
| 自己用 `console` 打印日志，没有可注入的 logger：连接成功时 `connect success`（info）、断开时 `Disconnecting.`（info）、socket 出错时 `ERROR <错误>`（warn）、心跳超时时 `TERMINATE SOCKET …`（error） | 不处理；用户 README 把这几种列全。`debug: false` 时它们不含凭据 |

模块顶层不出现对 SDK 的静态 import。`runtime.ts` 不认识 SDK，只接收一个满足下述形状的对象，测试传入 fake：

```ts
interface StreamClient {
  connected: boolean
  registerCallbackListener(topic: string, listener: (message: unknown) => void): unknown
  connect(): Promise<void>
  disconnect(): void
  socketCallBackResponse(messageId: string, result: unknown): void
}
interface StreamSdk { DWClient: new (options: StreamClientOptions) => StreamClient; TOPIC_ROBOT: string }
```

## 3. 模块划分

```text
backends/dingtalk/
├─ src/
│  ├─ index.ts      合同导出：三个函数；校验 context、解析配置、延迟导入 SDK、持有唯一的 runtime
│  ├─ config.ts     配置解析：校验 backend 键、从环境变量读凭据与机器人名称
│  ├─ inbound.ts    纯函数：回调载荷的过滤与加工（会话类型、@ 判定、剔除 @名字、引用块）
│  ├─ outbound.ts   纯函数：出站请求体、分段上限、Webhook 地址校验、发送结果的分类
│  ├─ util.ts       共用的小工具：非空字符串、对象判断、错误原因
│  └─ runtime.ts    有状态部分：连接循环、回调处理、白名单、去重、固定窗口、发送、回执、停止
├─ login/
│  └─ check.ts      凭据检查脚本（编译为 check.js）
└─ tests/
   ├─ helpers.ts    fake SDK、fake fetch、回调载荷构造器
   ├─ inbound.test.ts / outbound.test.ts / config.test.ts / login-check.test.ts
   ├─ runtime.test.ts
   └─ index.test.ts
```

| 文件 | 职责 | 导出 |
|---|---|---|
| `index.ts` | `imi_backend_start`：校验 `context.logger` / `context.input`（缺则抛错）→ 拒绝二次启动 → `parseConfig` → `await import('dingtalk-stream')`（失败则抛出带安装提示的错误）→ `createRuntime(...)` → `runtime.start()`；任何一步失败都不留下 runtime。`imi_backend_stop`：清空实例并调用 `stop()`。`imi_backend_send`：没有实例时返回 `false`，否则转给 `runtime.send(text)` | `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`（仅此三个） |
| `config.ts` | 读取 §6 的全部键与环境变量；非法值抛出带键名或变量名的错误，错误信息不含凭据的值 | `parseConfig(raw, env)`、`DEFAULT_CLIENT_ID_ENV`、`DEFAULT_CLIENT_SECRET_ENV`、`USER_NAME_ENV`、`type BackendConfig` |
| `inbound.ts` | `parseInbound(message, botName)`：按平台规则过滤回调载荷并产出一条入站消息，设置了机器人名称（`botName` 非 `null`）时先剔除群聊正文里的 `@名字`；`stripBotMention(text, botName)`：剔除规则本身；`quoteBlock(message)`：把被引用的消息变成 `> ` 行 | `parseInbound`、`stripBotMention`、`quoteBlock`、`type Inbound` |
| `outbound.ts` | `messageBody(chunk, markdown)`：生成 `msgtype` 与正文；`normalizeWebhook(url)`：校验并规范化 Webhook 地址（缺失也在这里拒绝）；`classifyResponse(status, body)`：把平台响应归为成功或带原因的失败；`CHUNK_MAX` | `messageBody`、`normalizeWebhook`、`classifyResponse`、`CHUNK_MAX` |
| `util.ts` | 各模块共用的小工具与平台常量 | `isRecord`、`nonEmpty`、`numOf`、`prop`、`reasonOf`、`TOPIC_ROBOT` |
| `runtime.ts` | `createRuntime({ config, logger, input, sdk, fetchImpl })` → `{ start, stop, send }`。连接循环、白名单过滤、可被 `stop` 中断的等待都在这里。不导入 SDK，也不直接使用全局 `fetch` | `createRuntime`、`type Runtime` |

不建的抽象：没有「平台接口」层，`runtime.ts` 直接构造 SDK 的 client、直接调用 `fetch`；没有事件系统或状态机，
连接、入站、发送都是顺序代码。旧版的 `src/*.mjs` 在实现阶段整体替换。

## 4. 入站数据流

### 4.1 连接与回调

`runtime.start()` 只做同步的事：标记为运行中，然后以 `void` 启动 `connectionLoop()`，不等待它：

```ts
async function connectionLoop(): Promise<void> {
  let failures = 0
  while (!stopped) {
    let client: StreamClient | undefined
    try {
      client = new sdk.DWClient({ clientId, clientSecret, autoReconnect: false, keepAlive: true, debug: false })
      current = client
      client.registerCallbackListener(sdk.TOPIC_ROBOT, (message) => onCallback(client, message))
      let failure: unknown = undefined                                 // connect() 的 rejection
      const deadline = now() + connectTimeoutMs
      client.connect().then(
        () => { if (client !== current) client.disconnect() },          // 被放弃的尝试迟到的 socket：关掉
        (error) => { failure = error },
      )
      await waitUntil(deadline, () => client.connected || failure !== undefined)   // 每 POLL_MS 轮询一次
      if (failure !== undefined) throw failure
      failures = 0
      logger.info(`${TAG} 钉钉 Stream 已连接`)
      await waitUntil(Infinity, () => !client.connected)                // 断线、服务端要求断开、stop 都在这里结束
      if (!stopped) logger.warn(`${TAG} 钉钉 Stream 连接断开，1 秒后重连`)
    } catch (error) {
      if (!stopped) logger.warn(`${TAG} 钉钉 Stream 连接失败：${connectReason(error)}；${delayOf(failures)} 毫秒后重试`)
    }
    if (client !== undefined && current === client) current = null
    client?.disconnect()                                               // 清理本次的 socket（可能还不存在）
    if (stopped) break
    await sleep(delayOf(failures))                                     // 可被 stop 中断
    failures += 1
  }
}
```

- 循环以 `void connectionLoop().catch((error) => logger.warn(...))` 启动：`try` 之外的 `disconnect()`、`sleep()`
  一旦抛出，也只记一条 warn，不会成为让进程退出的未处理 rejection。
- 构造 client、注册监听器、调用 `connect()` 都在 `try` 里：这一段的异常按连接失败处理，记日志后重试。
- `waitUntil(deadline, predicate)` 每 `POLL_MS`（500 毫秒）检查一次；超过 deadline 抛超时错误，`stop` 时抛停止错误。
  它只读 SDK 公开的 `connected` 字段，不碰 SDK 内部的 socket。
- **每次尝试用一个新的 client**。SDK 的 `connect()` 取消不了：超时的那次以后才拿到 socket 时，我们只看 `current`，
  不会把它当成有效连接；它的监听器在 `onCallback` 里被忽略，socket 由上面挂的 `disconnect()` 关闭。这样不需要跟踪
  「在途的 connect」。
- 重试间隔 `RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]`，之后固定 30 秒；连接成功过一次就从头开始。
  连接失败**一律重试**，不区分是不是凭据错误：网关对错误凭据返回什么形态没有来源，凭据只能在启动时由环境变量给出，
  进程内改不了，用户修正后本来就要重启 dsh；持续出现的 `连接失败：HTTP 401` 日志足以让人发现问题。
- `keepAlive: true`：SDK 每 8 秒发一次 WebSocket ping，收不到 pong 就断开 socket，半开的连接因此会被发现（SDK 源码）。
- `connectReason(error)` 只取 HTTP 状态码或错误对象的 `code` / `name`（限安全字符），不读 `message`：
  SDK 的连接错误来自 axios，不把原始错误对象写进日志。
- `sleep` 与 `waitUntil` 在 `stop` 时立即结束，循环随之退出。

`onCallback(client, message)` 在 SDK 的事件监听器里同步执行，整段包在 `try/catch` 里，任何异常只记一条 warn：

1. `stopped` 或 `client !== current`：直接返回（被放弃的 client 迟到的回调）。
2. ACK：`client.socketCallBackResponse(message.headers.messageId, { success: true })`，与参考实现相同 [S9]。
   SDK 注释说明服务端收不到响应会重推（约 60 秒，未经官方文档确认），所以 ACK 在最前面。
3. `data` 是 JSON 字符串就 `JSON.parse`，是对象就直接用；其它情况返回。解析失败也返回（ACK 已发）。
4. `data.errorMessage` 是非空字符串：记一条 warn「钉钉返回错误信息：…」并返回。用量超限时回调没有正文、只带这个
   字段 [S20][S26]，记下来管理员才知道原因。
5. `data.msgId` 存在且已经见过：返回。去重集合只在内存里，保留最近 1000 个 `msgId`（`Set` + 超出时删最旧的），
   用来兜住 ACK 丢失后的重推；进程重启后集合为空，那时窗口也未固定，重推的消息成为第一条输入，可以接受。
6. `inbound = parseInbound(data, config.botName)`；为 `null` 就返回。群聊正文里的 `@名字` 在这一步剔除（§4.3）。
7. `allowedUsers` 非空且不包含 `inbound.senderId`（消息没有发送者 id 时同样算）：记一条 info 并带上发送者 id，然后返回。
   `senderStaffId` 没有别的途径可以查到，管理员靠这条日志填写名单。
8. `webhook = normalizeWebhook(inbound.webhook)`；`sessionWebhook` 缺失或不是可信地址时它返回 `null`，记一条 warn 并返回。
   缺失与不可信只在这一处处理。
9. `dispatch(inbound, webhook)`。

整个过程没有 `await`：从收到回调到调用 `input` 是同步的，SDK 按帧的顺序触发监听器，所以 `input` 的调用顺序就是消息
到达顺序，`stop()` 也不可能插在两者之间。

### 4.2 过滤与加工（`parseInbound`，纯函数）

按顺序，任一不满足即返回 `null`：

1. `message` 是对象；`conversationType` 转成字符串后是 `1` 或 `2`（取值可能是字符串或数字）。
2. 群聊要求 `isInAtList === true`（§4.3）。
3. `msgtype === 'text'` 且 `text.content` 是字符串。其它类型不支持。
4. 发送者 id = `senderStaffId`，缺失时用 `senderId`（都是去首尾空白后的非空字符串）。`senderId` 等于 `chatbotUserId`
   的消息是机器人自己发的，丢弃。
5. 群聊且设置了机器人名称（`botName` 非 `null`）时，先从正文里剔除所有命中的 `@名字`（§4.3）；然后去掉首尾空白，
   结果为空就丢弃（只 @ 不说话、只发表情）。
6. `conversationId` 是非空字符串：它是窗口的身份，没有它就无法归属窗口。

产出 `Inbound = { conversationId, senderId, body, quote, webhook, expiresAt }`。`senderId` 是第 4 步得到的发送者 id，
两个 id 都没有时为 `null`，白名单检查在 `onCallback` 里做（§4.1）。`webhook` 是回调里的 `sessionWebhook` 原值（可能是
空串），由 `normalizeWebhook` 校验。`expiresAt` 取自 `sessionWebhookExpiredTime`（毫秒时间戳），是数字或数字字符串就
转成数字，否则为 `null`（未知）。`body` 是按第 5 步处理后的正文，`quote` 是引用块（没有引用时为空串），交给核心的
文本是 `quote + body`。

不在入站检查 Webhook 是否已过期：本机时钟偏差可能造成误判，过期检查放在发送前（§5.1），结果只是 `send` 返回 `false`。

### 4.3 群聊里 @机器人 的判定与剔除

**判定**：`conversationType` 为 `2` 且 `isInAtList === true`。这是官方字段 [S19][S20]，也是参考实现用的字段 [S11]。
不扫描正文里的 `@` 字样，也不使用 `atUsers`（它在 Stream 模式下是否带 `staffId` 未确认，而且它说明的是「被 @ 的人」，
不是「是否 @ 了机器人」）。`@所有人` 时 `isInAtList` 的取值没有来源；如果平台把它置为 `true`，机器人会响应。

**剔除**：回调的字段里没有机器人自己的名字 [S19][S20]，所以名称由可选的环境变量 `DSH_IMI_DINGTALK_USER_NAME` 给出
（§6），它没有对应的配置键。设置了名称时，只在群聊里执行，规则如下（变更设计见
[`dingtalk-env-credentials.md`](dingtalk-env-credentials.md) §3）：按字面匹配 `@名字`，大小写敏感；`@名字` 的前面不能
紧跟字母、数字、汉字或下划线，后面必须是文本结尾或空白字符；删除所有命中的片段，保留其他人的 @，再去掉正文首尾的
空白；剔除后正文为空的消息丢弃（§4.2 第 5 步）。未设置、留空或名称与实际不一致时不剔除任何 `@` 文本，只去掉首尾空白：
名称没有任何途径可以校验，写错只是不剔除，启动和运行不受影响。引用块里的内容不做剔除。参考实现不剔除 [S11]。
群聊 @机器人 时 `text.content` 的实际形态没有来源（官方样例在抓取时被截断）：如果平台把 `@机器人名称` 留在正文里而
名称没有设置或不一致，它会进入模型看到的文本，紧跟在 @ 后面的 `/set-window-here` 也不会被识别成命令。
§11 的真机验证第 1 项用来确认这一点。

### 4.4 引用拼装

官方文档的回调字段表里没有引用相关字段。参考实现依赖两个运行时字段：`text.isReplyMsg === true` 表示引用回复，
`text.repliedMsg` 是被引用消息的快照 [S11]。本设计按这两个字段处理，**字段不存在就当没有引用**：

- `text.isReplyMsg === true` 且 `text.repliedMsg.content` 存在时才尝试；`content` 可能是对象、JSON 字符串或普通字符串
  （参考实现的测试夹具显示：私聊是对象，群聊是 JSON 字符串），先归一化成对象或普通字符串。
- 取文本的顺序：`content.text`（字符串）→ `content.richText` 数组里每个条目的 `text` 或 `text.content` 字符串 →
  都没有就没有引用块。不下载附件，不调用任何接口去读取被引用的消息。
- `quoteBlock`：换行统一为 `\n`，超过 2000 个 UTF-16 单元截断（不拆开代理对）并加 `…`，去掉末尾空行，每行前面加
  `> `，末尾补一个换行。
- 交给核心的文本是 `quote + body`；引用块里的内容不做任何处理；用户手打的 `> ` 开头的行属于正文。

### 4.5 窗口固定与 `/set-window-here`（`dispatch`，同步）

窗口身份就是 `conversationId`（私聊和群聊都是）。每个窗口带一个回复目标 `{ webhook, expiresAt }`，来自该窗口里
最新一条被接受的消息。

```ts
function dispatch(inbound: Inbound, webhook: string): void {
  if (stopped) return
  const target = { webhook, expiresAt: inbound.expiresAt }
  if (inbound.body === '/set-window-here') {              // 剔除 @名字（仅设置了名称时）并去掉首尾空白之后、拼引用之前的正文
    pin = { conversationId: inbound.conversationId, target }
    void sendReceipt(target)
    return                                                // 不调用 input
  }
  if (pin !== null && pin.conversationId !== inbound.conversationId) return   // 其它聊天：静默忽略
  if (pin === null) pin = { conversationId: inbound.conversationId, target }  // 首条有效输入自动固定，不发回执
  pin.target = target                                     // 每条被接受的消息都刷新回复目标
  void input(inbound.quote + inbound.body)
}
```

- 命令在 `allowedUsers` 过滤之后识别，不在白名单的用户发的命令同样被忽略；群里的命令也需要 @机器人（否则在
  `parseInbound` 就被过滤）。`parseInbound` 先剔除 `@机器人` 文本（仅当设置了名称，§4.3），`dispatch` 再识别命令，
  所以设置了名称时群里的 `@机器人 /set-window-here` 会被识别；未设置时只有正文本身恰好是命令才被识别。
- 带参数、多余文字、换行的都不是命令，原样交给 `input`；引用另一条消息、正文恰好是命令的也算命令。
- 普通输入从不移动固定窗口；只有自动固定和命令两处写入 `pin`。固定之后，其它聊天的消息不调用 `input`、不回复、
  不刷新回复目标。
- `input` 返回的 Promise 挂一个 `catch`（合同保证它不 reject，这只是以防万一）。

## 5. 出站数据流

### 5.1 `send` 的主干

```ts
async function send(text: string): Promise<boolean> {
  if (stopped || pin === null) return false               // 未 start、已 stop、没有输出点
  if (typeof text !== 'string') return false
  const target = pin.target                               // 只在开始时读取一次
  const deadline = now() + sendTimeoutMs                  // 一条逻辑消息的总预算
  for (const chunk of segmentText(text, CHUNK_MAX)) {
    if (stopped) return false
    if (target.expiresAt !== null && target.expiresAt <= now()) {
      logger.warn(`${TAG} 会话 Webhook 已过期，消息未发送；在窗口里发一条新消息即可恢复`)
      return false
    }
    const result = await post(target.webhook, messageBody(chunk, markdown), deadline)
    if (result !== 'ok') { logger.warn(`${TAG} 发送失败：${result}`); return false }
  }
  return true
}
```

- 输出点在 `send` 开始时同步读取：重新固定之后，在途的 `send` 仍发往旧窗口，之后的 `send` 发往新窗口。
- 分段用共享模块 `backends/shared/src/segment.ts` 的 `segmentText(text, CHUNK_MAX)`，按 UTF-16 单元计（§8.1）。
- 空字符串分段后是空数组，一条都不发，返回 `true`。核心在 `send` 返回 `false` 时会补发 `[发送失败] 消息未送达。`，
  把「没东西可发」报成失败会误导用户。
- `send` 的调用栈内不调用 `input`：入站只从 `onCallback` 这一条路径进入。

### 5.2 回复途径：`sessionWebhook`

两条途径里选择入站回调带的 `sessionWebhook`，不使用主动发送接口：

| | `sessionWebhook`（选择） | 主动发送接口 |
|---|---|---|
| 凭据与请求 | 地址里的 `session` 参数就是凭据；私聊与群聊是同一个 POST | 需要 access token；`robotCode`、群聊的 `openConversationId`、单聊的 `userId` 是否能直接从回调拿到都未确认 [S29]；私聊与群聊是两个接口 |
| 权限 | 无 | 需要申请「企业内机器人发消息权限」[S29] |
| 时效 | 会过期 | 不过期 |

参考实现在 Webhook 被拒后降级到主动发送 [S11]，本设计不做：那样要把两条途径的全部假设都带上，而它只在 Webhook
过期这一种情况下有用。

**凭据与时效的处理**：

- Client ID / Client Secret 只用于 Stream 连接（§4.1），运行中不会过期。被网关拒绝时按连接失败重试并记日志；
  修正凭据后需要重启 dsh。
- 回复地址随窗口里每一条被接受的消息（包括 `/set-window-here` 本身）换成新的。`sessionWebhookExpiredTime` 与
  `createAt` 的差在官方样例里约 90 分钟 [S19]，实现以字段值为准。
- 发送前发现地址已过期：不发请求，`send` 返回 `false`，记一条 warn（§5.1）。
- 平台拒绝（地址实际已失效、回复条数达到限制等）：`send` 返回 `false`，warn 里带状态码或错误码。地址过期后的错误
  形态、每个地址能回复多少条，都没有来源，所以不针对具体的码做分支。
- 不获取、不缓存 access token。

**不带 access token 的依据**：官方 Python SDK 的 `reply_text` / `reply_markdown` 向 `sessionWebhook` 发送时只带
`Content-Type` 和 `Accept`（Python SDK）。参考实现额外带了 `x-acs-dingtalk-access-token` [S10]，两种做法不一致，
是否必需**未确认**。本设计跟随官方 SDK 不带；如果真机上每条回复都以 HTTP 401 / 403 失败，日志会直接显示出来，
届时再加上 token 的获取与缓存。这是 §11 的第二项真机验证。

**请求**（与 Python SDK 相同）：

```http
POST <sessionWebhook>
Content-Type: application/json

纯文本：{"msgtype":"text","text":{"content":"..."}}
Markdown：{"msgtype":"markdown","markdown":{"title":"DSH","text":"..."}}
```

- `normalizeWebhook(url)`：缺失、不是 `https:`、主机名不是 `dingtalk.com` 也不以 `.dingtalk.com` 结尾、带用户名密码、
  端口不是 443 的地址都返回 `null`；通过时去掉 hash、保留查询串。主机名按「等于或以 `.dingtalk.com` 结尾」判断，
  `evil-dingtalk.com`、`dingtalk.com.evil.example` 都不通过。地址来自平台的回调，这道检查只是不让消息内容被发往别处；
  不校验路径（样例与参考实现夹具的路径并不相同 [S19][S18]）。
- `fetch(url, { method: 'POST', redirect: 'error', signal })`：`signal` 来自一个 `AbortController`，剩余预算用完
  （由一个 `setTimeout` 定时器触发，不用 `AbortSignal.timeout`，这样测试可以用假计时器推进）或 `stop()` 时中止。
  `redirect: 'error'` 避免请求被转发到别处。超时、网络错误、`stop` 都让这次请求结束。
- 不发送 `at` 字段。

**`classifyResponse(status, body)`**：

| 情况 | 结果 |
|---|---|
| 2xx，响应体为空或不是 JSON | `ok` |
| 2xx，JSON 里 `errcode` 或 `code` 存在且不等于 0 | `rejected:<code>` |
| 非 2xx | `http:<status>` |
| 请求抛出异常 | `TimeoutError` → `timeout`；`stop` 引起的中止 → `stopped`；其它 → `network:<错误名>` |

限流与内容过长都落在 `rejected:<code>` 或 `http:<status>` 里：日志中有平台的码，`send` 返回 `false`。

### 5.3 发送节奏与回复预算

- **不做本地限速。** 平台只给出了 `send.too.fast`、`send.byToken.tooFast`、`too.many.group` / `too.many.people` 这类
  限流错误码，没有数字 [S28][S29]；参考实现通过 Webhook 发送文字时也没有限速 [S10]。自定义机器人的「每分钟 20 条」
  不能套用到企业内部机器人 [S30]。
- **遇到限流错误码**：与其它平台拒绝一样处理——warn 里记下错误码，`send` 返回 `false`，不等待、不重试。
  平台没有给出要等多久，等待和重试都只是猜测，还会占用 `send` 的有限时间。核心随后补发的 `[发送失败]` 也可能被限流，
  同样只记日志。
- 用户 README 的「回复预算」一节写明：额度没有公开数字；日志出现限流错误码时，用 `/output-interval` 等核心命令减少
  气泡数量；用量超限（错误码 `20001`）需要联系组织管理员 [S20][S26]。
- 一条逻辑消息的多个分段逐条发送，上一条成功后才发下一条。固定回执与在途的 `send` 可能同时调用平台 API（§5.5）。

### 5.4 `stop`

`stop()` 同步做三件事：标记 `stopped`、中止停止信号（在途的 fetch、`sleep`、`waitUntil` 立即结束）、
对当前 client 调用 `disconnect()`（同步关闭 socket，循环在下一次检查时退出）。

- 之后 `onCallback` 直接返回，`dispatch` 开头检查 `stopped`，所以不再调用 `input`。
- 在途的 `send`：`post` 以 `stopped` 结束，`send` 返回 `false`，不记日志。被放弃的请求可能在平台一侧完成，可以接受。
- 在途的固定回执：同样立即结束，不记日志。没有排队中的回执。
- `stop` 不等待连接循环：它停在 `sleep` / `waitUntil` 里，两者都已立即结束。被放弃的 `connect()` 迟到 settle 时，
  §4.1 挂上的处理会关掉它的 socket；它的 rejection 已被处理，不会成为未处理的 rejection。
- 已知局限：`stop` 时如果 SDK 的 `connect()` 还在请求网关地址，这个请求没有超时，本 backend 无法取消它；
  进程要等它结束才会退出（网络正常时很快，网络不通时要等到系统的网络超时）。
- 不触碰固定窗口和核心状态；重复调用没有效果。

### 5.5 固定回执

`sendReceipt(target)` 在 `dispatch` 里以 `void` 调用，不等待：

- 文本固定为 `[窗口] 已固定在此处。`（本 backend 自己复制一份，不建共享常量）。没有 footer，不经过核心。
- 发到命令所在聊天的 Webhook（命令消息自带的地址），按纯文本发送，与 `markdown` 配置无关。
- 发送走与 `send` 相同的 `post`，预算为 `sendTimeoutMs`，**只发送一次**：失败、超时、被限流都只记一条 warn
  「固定回执未能送达；窗口已固定」，不重试、不回滚固定。`backends/README.md` §4 允许在限流时按平台给出的等待时间
  再发一次，但平台没有给出等待时间，所以不重试。
- 回执不与在途的 `send` 串行，两者同时发送时的先后顺序不做保证。

## 6. 配置

backend 从核心传来的扁平配置对象里读下面的键。凭据只从环境变量读，不进 YAML、日志或任何文件。

| 键 | 必填 | 默认值 | 含义 |
|---|---|---|---|
| `clientIdEnv` | 可选 | `DSH_IMI_DINGTALK_ID` | 存放 Client ID 的环境变量名 |
| `clientSecretEnv` | 可选 | `DSH_IMI_DINGTALK_SECRET` | 存放 Client Secret 的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的发送者 id 列表，按 `senderStaffId` 匹配，缺失时按 `senderId`；空表示不限制。为空时任何能联系到机器人的人都可以用 `/set-window-here` 抢走窗口，生产环境建议配置 |
| `connectTimeoutMs` | 可选 | `15000` | 一次连接尝试（换取网关地址到 socket 打开）的上限 |
| `sendTimeoutMs` | 可选 | `30000` | 一条逻辑消息（含全部分段）的总预算；固定回执用同一口径 |
| `markdown` | 可选 | `false` | 核心配置键，核心负责校验；backend 只判断 `=== true` 来决定发送格式 |

校验规则：两个 `*Env` 必须是非空字符串；指定的环境变量缺失或为空时 `start` 抛出带变量名的错误；`allowedUsers`
必须是字符串数组（去首尾空白、去重、空项报错）；两个超时键必须是不超过 2 147 483 647 的正整数（`setTimeout` 的上限，
超过后计时会溢出）。任一不满足时 `start` 抛出带键名的错误。其它键（核心键与未知键）忽略。

环境变量 `DSH_IMI_DINGTALK_USER_NAME`（可选，没有对应的配置键）：机器人在钉钉里的显示名，只用于从群聊正文里剔除
`@名字`（§4.3）。读取时去掉首尾空白，结果为空（包括未设置）时视为未设置；此外不做任何校验，任何取值都不会让
`start` 失败。旧的环境变量名 `DSH_IMI_DINGTALK_CLIENT_ID` / `DSH_IMI_DINGTALK_CLIENT_SECRET` 不再读取，也不做回退。

与旧版实现相比删掉的键：`apiBaseUrl`（不再获取 access token）、`outboundQuote`（不做出站引用）。

硬编码常量（不放配置）：`CHUNK_MAX = 4000`、`POLL_MS = 500`、`RETRY_DELAYS_MS = [1000, 2000, 5000, 10000, 30000]`、
引用块上限 2000、去重集合上限 1000、Markdown 标题 `DSH`、日志前缀 `[dsh-imi:backend:dingtalk]`。

## 7. 登录

钉钉企业内部应用机器人没有「用户登录」，也不需要扫码：凭据就是应用的 Client ID / Client Secret，Stream 连接直接使用
这一对凭据 [S26]。用户要做的步骤（写进用户 README）：

1. 取得开发者权限：管理员在钉钉管理后台添加子管理员，或者成员提交申请、等待管理员审批 [S24]。
2. 在开发者后台创建企业内部应用 [S22]。
3. 添加「机器人」能力，消息接收模式选 **Stream 模式**，保存机器人 [S21]。
4. 发布应用版本，在待发布内容里勾选机器人、设置可见范围；未发布时企业内其他成员看不到这个机器人，回调里也拿不到
   `senderStaffId` [S23][S20]。
5. 在「凭证与基础信息」取得 Client ID 与 Client Secret，写入环境变量
   `DSH_IMI_DINGTALK_ID` / `DSH_IMI_DINGTALK_SECRET`。
6. 把机器人加进群，或者直接私聊 [S23]。

`login/` 下只有一个脚本 `check.ts`（编译为 `check.js`），**需要**，因为 `start` 按合同不在凭据错误时失败（§4.1：后台
重试并记日志），启动前或排障时需要一个直接的办法确认凭据。它做这些事：

- 用 Node 内置的 `fetch` 向 `https://api.dingtalk.com/v1.0/gateway/connections/open` 发送与 SDK 建连时相同的请求体
  （`clientId`、`clientSecret`、`ua`、`subscriptions`，形状来自 SDK 源码 [S33]）——这是 backend 建立连接的第一步，
  不打开 WebSocket。
- 响应里有 `endpoint` 和 `ticket` 就输出 `OK`（Client ID 脱敏显示）并退出码 0；否则输出 HTTP 状态码和响应里的
  `code` / `message` 字段，退出码 1。输出前把可能出现的 Client Secret 替换掉；不打印 `ticket` 与 `endpoint`。
- 凭据默认读与 backend 相同的两个环境变量，可用参数覆盖；不依赖 SDK，不写任何文件。
- 用户 README 的「启动与验证」里提到它：日志里持续出现连接失败时先运行它。

不做扫码创建应用：参考实现的 `/app/registration/*` 接口没有官方文档 [S14]，而创建应用、选择 Stream 模式、发布版本
这几步本来就要在后台完成。

## 8. 平台限制的应对

### 8.1 单条消息长度

官方只有「消息内容太长」的错误码，没有数字 [S28][S29]。每个物理消息的上限取 **4000 个 UTF-16 单元**，纯文本与
Markdown 共用：

- 4000 是唯一有实际使用依据的数字：参考实现通过同一个 Webhook 途径发送文字时就按它分段 [S10]。
- Markdown 没有可依据的数字（参考实现的 1000 字符用于主动发送接口 [S10]，途径不同），所以不另立第二个数字。
- 超出平台实际上限时，平台以内容过长拒绝，`send` 返回 `false`，日志里有错误码；届时只需调低 `CHUNK_MAX` 这一处。
- 分段由共享模块完成：拼接后与原文相同，不拆开代理对与 CRLF，优先在换行处切分，最后一行（footer）整体落在最后一段。
- `markdown: true` 时，分段边界可能落在代码块或表格中间，相邻两条消息各自渲染，边界处的格式会不完整。这是已知限制，
  只影响超过 4000 个单元的单条输出。

### 8.2 回复预算

见 §5.2、§5.3：回复地址随窗口里的新消息刷新；不做本地限速；限流错误码只记录、返回 `false`；固定回执不重试。
额度无法自行提升，官方给出的办法只有升级或购买增购包 [S20][S26]。

### 8.3 Markdown

核心配置 `markdown` 决定核心输出的形状：`false` 时输出纯文本，`true` 时输出 Markdown。backend 的对应关系：

| `markdown` | 消息类型 | 请求体 | 效果 |
|---|---|---|---|
| `false`（默认） | `text` | `{"msgtype":"text","text":{"content":<分段>}}` | 原样显示，不渲染 Markdown |
| `true` | `markdown` | `{"msgtype":"markdown","markdown":{"title":"DSH","text":<分段>}}` | 按钉钉支持的 Markdown 子集渲染 |

- `title` 与 `text` 嵌套在 `markdown` 对象下，这是官方 Python SDK `reply_markdown` 的写法（Python SDK）；官方文档的
  参数表没有标明嵌套层级 [S20]，以 SDK 为准。`title` 是会话列表里透出的预览文字 [S20]，这里固定为 `DSH`。
- 开启方法：在 profile 的配置里设 `markdown: true`。核心只从配置读取这个键（`src/window/display-prefs.ts`），没有运行时
  切换它的命令；修改后重启 dsh 生效。
- **未确认的部分**（调研 [S20]）：钉钉支持哪些 Markdown 元素，官方页面上的清单是图片，没能读取；只能确认换行的写法
  与标准 Markdown 不同——换行要写成「`\n` 前后各两个空格」，空格要写成 `&nbsp;` 等实体 [S31]。
- **保守的做法**：backend 把核心的输出原样放进 `text`，不做任何改写。核心输出的段落之间是空行，标题、列表、表格、
  代码块内的单个换行在钉钉里如何显示没有来源，所以不猜测、不转换；改写可能破坏代码块与表格。README 写明：
  显示不理想时把 `markdown` 设为 `false`，纯文本按原样显示。§11 把两种格式的显示效果列为真机验证项。
- `text` 类型不会渲染 Markdown；纯文本里的 `**`、`#` 等标记会原样显示，不做转义。

## 9. 错误处理

尺度：记日志、返回 `false`；只有配置错误和 SDK 加载失败才让插件加载失败。不自建重试框架，唯一的重试是 §4.1 的
连接循环。日志只用 `logger.info` / `logger.warn`（核心的 `BackendLogger` 只有这两级），前缀 `[dsh-imi:backend:dingtalk]`，
不打印凭据、Webhook 地址、`ticket` 和消息正文。

| 失败路径 | 行为 | 用户怎样知道 |
|---|---|---|
| `context.logger` 或 `context.input` 缺失 | `start` 抛错 | 插件加载失败 |
| 配置键非法、环境变量缺失 | `start` 抛错，信息含键名或变量名 | 插件加载失败 |
| `DSH_IMI_DINGTALK_USER_NAME` 未设置、留空或与实际名称不一致 | 不剔除 `@名字`，不记日志（§4.3） | 群聊正文里的 `@机器人名称` 留在模型看到的文本里，与未设置时相同 |
| `dingtalk-stream` 加载失败或没有 `DWClient` / `TOPIC_ROBOT` 导出 | `start` 抛错，提示在 dsh-imi 包目录执行 `npm install` | 插件加载失败 |
| 同一进程第二次 `start` | `start` 抛错 | 插件加载失败 |
| 连接迟迟建立不起来（网络不通、凭据错误、代理拦截 WebSocket） | `start` 照常返回；循环按 1 / 2 / 5 / 10 / 30 秒重试，每次记 warn（带 HTTP 状态或错误码）；凭据问题可运行 `login/check.js` 确认 | 日志；期间发消息没有回复 |
| 运行中断线 | 循环发现后 1 秒重连，记 warn；连上后记 info | 日志；断线期间发的消息没有回复 |
| 连接循环意外退出 | 记一条 warn | 日志 |
| 回调里带 `errorMessage`（用量超限等） | 记 warn 并带上该文字，不处理这条消息 | 日志 |
| 回调内容不是合法 JSON、缺少必需字段 | 丢弃，不记日志 | — |
| `sessionWebhook` 缺失或不是可信的钉钉地址 | 记 warn，丢弃这条消息 | 日志 |
| 发送者不在白名单 | 忽略，记 info 并带上发送者 id，方便管理员填写名单 | 日志 |
| Webhook 地址在发送前已过期 | 不发请求，`send` 返回 `false`，warn 提示在窗口里发一条新消息 | 日志 |
| 发送被平台拒绝（含限流、内容过长） | 记 warn（带状态码或错误码），`send` 返回 `false`，不重试 | 核心补发 `[发送失败]`；日志 |
| 发送遇到网络错误或超时 | 记 warn，`send` 返回 `false`，不重试 | 同上 |
| 固定回执发送失败、超时或被限流 | 记 warn，不重试、不回滚固定 | 日志；窗口已固定但没有回执 |
| ACK 发送失败 | 记 warn，照常处理这条消息（重推由去重兜住） | 日志 |
| 回调处理内部异常 | 记 warn，不向 SDK 抛出 | 日志 |
| `stop` 时在途的 `send` 或回执 | 立即以 `false` 结束或直接放弃，不记日志 | — |

## 10. 调研中「未确认」事项的取舍

| 未确认事项 | 取舍 | 出错时用户怎样知道 |
|---|---|---|
| `sessionWebhook` 是否必须带 access token | 跟随官方 Python SDK，不带（§5.2） | 若必须，每条回复都以 HTTP 401 / 403 失败，日志与 §11 的验证项会显示出来 |
| 每个 `sessionWebhook` 能回复多少条、过期后的错误形态 | 不针对具体的码做分支；被拒就返回 `false` | 日志里有状态码或错误码 |
| 单条消息长度上限 | 4000 个 UTF-16 单元（§8.1） | 内容过长时 `send` 返回 `false`，日志带错误码 |
| 限流的频率数字、限流后要等多久 | 不限速、不等待、不重试（§5.3） | 日志里的限流错误码；核心的 `[发送失败]` |
| 群聊正文是否包含 `@机器人名称` | 设置了 `DSH_IMI_DINGTALK_USER_NAME` 时按名称剔除；未设置时不剔除，只去掉首尾空白（§4.3） | 未设置或名称不一致时，若正文包含这个名字，模型看到的文本里会多出它；紧跟其后的命令不被识别 |
| `@所有人` 时 `isInAtList` 的取值 | 按字段值处理，为 `true` 就响应 | 机器人会响应 @所有人 |
| `atUsers` 里是否有 `staffId` | 不使用 `atUsers` | 无影响 |
| 引用字段 `isReplyMsg` / `repliedMsg` 是否总会出现 | 字段存在才拼引用块，否则只送正文（§4.4） | 引用内容不会进入模型，日志无异常 |
| 钉钉 Markdown 支持哪些元素、换行如何显示 | 原样发送，不改写（§8.3） | 显示不理想时把 `markdown` 设为 `false` |
| 网关对错误凭据返回什么 | 不区分认证错误，统一退避重试（§4.1） | 持续出现的连接失败日志；`login/check.js` |
| 回调 ACK 的重推间隔（SDK 注释里的 60 秒） | 收到回调立即 ACK，`msgId` 去重兜底 | 无影响 |
| 机器人 Stream 模式是否需要在后台「验证连接通道」 | backend 不涉及；README 提示收不到消息时到后台检查一次 | 收不到任何回复 |
| `robotCode` 是否等于 Client ID；用量超限的额度与价格 | 不使用主动发送接口；用量超限只把 `errorMessage` 记进日志 | 日志；需要联系管理员 |

## 11. 测试计划

全部测试用注入的 fake 平台替身，不访问真实钉钉；写成 `tests/*.test.ts`，用 `node:test` 与 `node:assert/strict`，
时间相关的行为（轮询、重试间隔、超时）用 `node:test` 的 `mock.timers` 推进。旧的 `.mjs` 测试随实现一并替换。

**fake SDK**（`tests/helpers.ts`）：`TOPIC_ROBOT` 为固定值；`DWClient` 是一个 fake 类，记录构造参数，`connected`
由测试设置，`connect()` 按脚本立即 resolve / reject / 挂起，`registerCallbackListener` 保存监听器，`disconnect` /
`socketCallBackResponse` 记录调用。`emit(payload)` 用保存的监听器投递一条回调（`{ headers: { messageId }, data }`，
`data` 可为字符串或对象）。另有一组载荷构造器：私聊文本、群里 @机器人、带引用、非文本类型等。
**fake fetch**：记录请求的 URL、请求体与 `signal`，按脚本返回响应或抛错。

对应 `backends/README.md` §6：

| 要求 | 测法 |
|---|---|
| 入站过滤：私聊、群里真正 @bot、bot 自己的消息、非白名单用户、没有正文的消息；正文为空 | 逐类 `emit`，断言 fake `input` 收到的调用列表。私聊文本进入；群聊 `isInAtList` 为 `true` 才进入，为 `false` 或缺失不进入；`senderId` 等于 `chatbotUserId`、`msgtype` 为 `picture` / `richText`、空白正文均为空；非白名单用户为空且记 info。未设置机器人名称时群聊正文里的 `@` 文本原样保留，只写 `@机器人` 的消息照常进入；设置了名称时命中的 `@名字` 被剔除、其他人的 `@` 保留，只 `@机器人` 不说话的消息为空且不固定窗口 |
| 引用拼装 | `isReplyMsg: true` 且 `repliedMsg.content` 为对象、JSON 字符串、`richText` 数组时，`input` 收到 `> 引用\n正文`；字段缺失或 `isReplyMsg` 为 `false` 时只收到正文；引用块里的 `@` 原样保留（设置了名称时正文里的 `@名字` 被剔除）；超过 2000 单元截断且不拆开代理对 |
| 窗口固定 | 首条有效消息后，另一个 `conversationId` 的消息不再产生 `input`；`/set-window-here` 从私聊、群聊、另一个群发来时都重新固定并发一条回执；设置了名称时群里的 `@名字 /set-window-here` 也被识别为命令并发回执，名称不匹配时它按普通输入处理、启动不受影响；`/set-window-here foo`、`> /set-window-here`、多行文本都原样进入 `input`；非白名单用户的命令被忽略；引用另一条消息并发送该命令时识别为命令 |
| 回执 | 文本为 `[窗口] 已固定在此处。`，发到命令消息的 Webhook，请求体是 `text` 类型；fake 返回错误或挂起时只发送一次、只记 warn，窗口仍已固定，随后的 `send` 发往新窗口 |
| 发送 | 两次 `send` 的物理消息按调用顺序排列，上一条完成前不发起下一条；三倍上限的文本被切成三段，拼接后与原文相同，最后一行完整落在最后一段；没有输出点、未 `start`、已 `stop` 时返回 `false`；非 2xx、2xx 但 `errcode` 不为 0、网络错误、挂起超过 `sendTimeoutMs` 都返回 `false` 且不抛异常；发送前地址已过期时不调用平台并返回 `false`；空字符串返回 `true` 且不调用平台 |
| `stop` 之后 | `emit` 不再产生 `input`；在途的 `send`（fake fetch 挂起）在 `stop` 后立即以 `false` 结束；`disconnect` 被调用 |
| `send` 调用栈内不调用 `input` | 没有入站回调时调用 `send`，断言 fake `input` 未被调用；在 `send` 期间 `emit` 一条消息，断言 `input` 的调用发生在监听器里（用一个在 `send` 期间置位的标记） |

本设计特有的测试：

- **ACK 与顺序**：`emit` 后先记录到 `socketCallBackResponse`（参数是 `headers.messageId` 与 `{ success: true }`），然后才是
  `input`；`data` 不是合法 JSON 时也 ACK 且不调用 `input`；监听器内部抛错时被吞掉并记 warn。
- **去重**：同一个 `msgId` 投递两次只产生一次 `input`。
- **回复目标刷新**：窗口里第二条消息带新的 Webhook，随后的 `send` 发往新地址；其它聊天的消息不改变目标。
- **连接循环**：`start` 在 fake `connect()` 挂起时立即返回；监听器在 `connect()` 之前注册；`connect()` 前两次 reject、
  第三次 resolve 后 `connected` 置为 `true` 时，重试间隔为 1 秒、2 秒，连上后记 info；`connected` 变回 `false` 后
  1 秒内再次 `connect()`；`connect()` 挂起超过 `connectTimeoutMs` 时放弃这个 client 并新建一个，迟到的 resolve 触发
  对旧 client 的 `disconnect`，旧 client 的回调被忽略；构造参数里 `autoReconnect` 为 `false`、`debug` 为 `false`；
  循环外的 `disconnect()` 抛错时只记 warn，没有未处理的 rejection。
- **Webhook 校验**：`http://`、`evil-dingtalk.com`、`dingtalk.com.evil.example`、带用户名密码、端口 80 的地址被拒绝，
  缺失返回 `null`；`https://oapi.dingtalk.com/...` 通过并保留查询串、去掉 hash。
- **Markdown**：`markdown: true` 时请求体是 `msgtype: 'markdown'` 且 `markdown.text` 等于分段；`false` 时是
  `msgtype: 'text'`。
- **日志安全**：连接失败、发送失败的日志文本里不出现 Client Secret、Webhook 地址与 `ticket`。
- **配置**：每个键的默认值、默认的环境变量名、非法值报错、环境变量缺失报错、`allowedUsers` 去重、错误信息里不含凭据的值；
  `DSH_IMI_DINGTALK_USER_NAME` 去掉首尾空白、空白视为未设置、任何取值都不报错。
- **剔除 @机器人**（`stripBotMention` 与设置了名称的 `parseInbound`）：删除所有命中的 `@名字`；后面紧跟字母、数字、
  汉字、下划线或标点，以及前面紧跟字母、数字、汉字、下划线时都不算命中；全角空格、不间断空格、窄空格、换行都算作
  后面的空白；名字里的正则特殊字符按字面处理，大小写敏感；只在群聊执行。
- **凭据检查脚本**：fake fetch 返回带 `endpoint` / `ticket` 的响应时退出码 0；返回错误状态或不带这两个字段时退出码 1，
  输出里有状态码与 `code`；输出里不出现 Secret 与 `ticket`。
- **合同表面**（`index.test.ts`）：模块只有三个导出；缺 `context` 时抛错；缺凭据时抛错；未 `start` 时 `send` 返回 `false`、
  `stop` 无效果。另有一条源码级检查：`src/*.ts` 里没有对 `dingtalk-stream` 的静态 `import`，只允许 `import(...)`。
  「SDK 未安装」的报错分支需要伪装模块解析才能触发，不做自动化测试，由代码审阅覆盖。

真机验证（不进自动化）：

1. 群聊 @机器人 发一条文本，记录 `text.content` 的实际形态（是否含 `@机器人名称`，名称后面跟的是什么字符）；若含，
   设置 `DSH_IMI_DINGTALK_USER_NAME` 验证剔除效果，并补一条真实形态的测试夹具。
2. 不带 access token 的回复能否成功；失败时记下 HTTP 状态码与响应体。
3. `markdown` 两种格式下的显示效果：段落、列表、表格、代码块、单个换行。
4. 超过 4000 个单元的纯文本与 Markdown 是否被平台接受。
5. 私聊与群聊里的引用回复是否带有 `isReplyMsg` / `repliedMsg`。
6. 断网后恢复，日志出现连接失败、重连、已连接。
7. `/set-window-here` 的回执、在另一个聊天重新固定、其它聊天的消息被忽略。

## 12. 与公共约定不一致之处

- **剔除 @机器人（合同 §5）只在设置了 `DSH_IMI_DINGTALK_USER_NAME` 时实现**：回调不带机器人名称，未设置时正文按
  平台下发的原样处理，只去掉首尾空白（§4.3）。已写进用户 README 的「限制」。
- **固定回执不在限流时重试**：README §4 允许「按平台给出的等待时间再发一次」，平台没有给出等待时间。
- **SDK 自己向 `console` 打印日志**（§2 表格末行列出的四种）：合同 §11 要求 backend 不用 `console` 代替 logger；
  backend 自己的日志全部走 `context.logger`，SDK 的输出无法关闭，README 说明。

其余按合同与 README 实现：三个导出、`input` 的调用次数与顺序、`send` 的有限时间与返回值、`stop` 的行为、
`/set-window-here` 的识别 / 放行 / 回执规则；认证失败同样重试（合同 §4），只是不区分认证错误（§4.1）。

与旧版实现（`src/*.mjs`）的差异：回复不再获取 access token（删 `apiBaseUrl`）；Markdown 按 `markdown` 配置切换类型；
分段改用共享的 `segment.ts`；连接循环每次尝试新建 client，认证错误不再停止重试；不再剔除开头的 `@词`；回执可以与
在途的 `send` 同时发送；入站不再因为 Webhook 已过期而丢弃消息；空字符串的 `send` 返回 `true`；新增 `login/check.ts`。
