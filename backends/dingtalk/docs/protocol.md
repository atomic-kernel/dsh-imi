# 钉钉（DingTalk）backend 协议

> 本文描述 `backends/dingtalk` 实际使用的钉钉协议面：Stream Mode 连接、机器人回调、
> ACK、access token 与被动 `sessionWebhook` 文本回复。用户配置与行为见
> [README.md](README.md)；设计和取舍见 [design.md](design.md)。

## 1. 接入模式

- 平台侧：钉钉**企业内部应用** + 机器人能力，消息接收方式为 **Stream 模式**。
- 客户端：`dingtalk-stream@2.1.4` 的 `DWClient` 主动连接钉钉的 WSS gateway，不需要
  公网回调地址、域名或 HTTPS 证书。
- 机器人消息 topic：`TOPIC_ROBOT = /v1.0/im/bot/messages/get`。
- 凭据：Client ID（AppKey）/ Client Secret（AppSecret），只从环境变量读取。
- 首版只处理**纯文本**；不订阅卡片 topic，不做 AI Card、流式编辑、媒体、主动 API。

## 2. SDK 生命周期

```js
const { DWClient, TOPIC_ROBOT } = await import('dingtalk-stream')
const client = new DWClient({
  clientId,
  clientSecret,
  autoReconnect: false, // 由 backend 的单层连接循环负责重连
  keepAlive: true,      // 8s ping，半死连接会被 terminate
  debug: false,         // debug 会打印含 clientSecret 的 config
})
client.registerCallbackListener(TOPIC_ROBOT, onCallback)
await client.connect()
```

要点：

- `registerCallbackListener` **必须在 `connect()` 前调用**：SDK 把 topic 加入
  `config.subscriptions`，在换取 gateway endpoint 时一次性上报；connect 后注册不生效。
- `connect()` 内部先 `POST https://api.dingtalk.com/v1.0/gateway/connections/open`
  换取 `endpoint + ticket`，再连接 `wss://<endpoint>?ticket=...`。
- `connect()` 在 WebSocket `open` 之前就 resolve，所以必须继续等待
  `client.connected === true`（或 `socket.readyState === 1`）才算 ready。
- SDK 不自动 ACK 机器人回调；业务 listener 必须自己调用
  `client.socketCallBackResponse(messageId, { success: true })`。
- `client.disconnect()` 先置 `userDisconnect = true` 再关闭 socket，是同步方法。
- listener 跨重连保留（同一个 client）。

## 3. 回调信封与 ACK

Stream 下推给 listener 的对象：

```json
{
  "specVersion": "1.0",
  "type": "CALLBACK",
  "headers": {
    "messageId": "stream-callback-id",
    "topic": "/v1.0/im/bot/messages/get",
    "contentType": "application/json"
  },
  "data": "{\"msgId\":\"...\",\"conversationType\":\"1\",...}"
}
```

- `headers.messageId` 是 **Stream 传输层 id**，不是业务 `msgId`；两者用途不同。
- `data` 通常是 JSON **字符串**，也兼容直接是对象。
- ACK 顺序：`started/stopped` 检查后**立即** ACK，然后才 `JSON.parse` / 过滤 / 调 core。
  服务端约 60s 收不到响应会重推；坏 JSON 也先 ACK 再丢弃。
- ACK body 固定 `{ success: true }`；ACK 抛错只记 warn，不阻塞后续处理。
- 重复回调靠业务 `msgId` 内存去重兜底。

## 4. 入站字段

| 字段 | 类型 | 用途 |
|---|---|---|
| `msgId` | string | 业务消息 id；必填；内存 LRU 1000 去重 |
| `conversationType` | string/number | `"1"` 私聊 / `"2"` 群聊 |
| `isInAtList` | boolean | 群聊是否 @ 了机器人；群聊必须 `=== true` |
| `senderStaffId` | string | 企业内部发送者 id；白名单首选 |
| `senderId` | string | 发送者 id；`senderStaffId` 缺失时兜底 |
| `senderNick` | string | 昵称；首版不使用 |
| `chatbotUserId` | string | 机器人自己的用户 id；防御性自消息过滤 |
| `conversationId` | string | 群聊会话 id；**群窗口身份**（路由维度，群聊必须非空） |
| `conversationTitle` | string | 群名；首版不使用 |
| `sessionWebhook` | string | 被动回复地址；必填且必须可信 |
| `sessionWebhookExpiredTime` | number | webhook 过期时间（毫秒时间戳） |
| `msgtype` | string | 只接受 `text`（大小写归一化） |
| `text.content` | string | 正文 |
| `text.isReplyMsg` | boolean | 是否引用回复；严格 `=== true` |
| `text.repliedMsg` | object | 引用消息快照（运行时字段） |

`repliedMsg` 常见形态：

```json
{
  "msgType": "text",
  "content": "{\"text\":\"被引用的内容\"}",
  "senderNick": "张三",
  "msgId": "quoted-msg-id"
}
```

`content` 可能是对象、JSON 字符串或普通字符串；`richText` 的文本条目可能在
`content.richText[].text` / `.text.content` / `.content`。

## 5. 过滤顺序

1. 对象/数组检查；`msgId` 非空；发送者 id（`senderStaffId` 或 `senderId`）非空。
2. `chatbotUserId` 等于发送者 id → 自消息，丢弃。
3. `conversationType` 归一化为 `"1"` / `"2"`，其他丢弃。
4. 群聊且 `isInAtList !== true` → 丢弃；不扫描正文 `@`。
5. `msgtype` 非 `text` → 丢弃（`picture`/`file`/`richText`/`voice`/`video` 等）。
6. `text.content` 不是字符串 → 丢弃。
7. 群聊剔除开头一个 mention token；`trim()` 后为空 → 丢弃。
8. 群聊缺 `conversationId` → 记 warn 丢弃（没有窗口路由身份，不 pin/不调 core/不回执）。
9. 白名单（非空时）不包含 sender → 丢弃；**白名单先于命令截获**。
10. `sessionWebhook` 缺失/不可信 → 丢弃。
11. `sessionWebhookExpiredTime` 已知过期 → 丢弃；缺失/非法按未知处理。
    （10/11 在命令截获**之前**：无法投递的消息不能成为输出点。）
12. `msgId` 已 seen → 丢弃。
13. 记住 `msgId`，按 `body`（剔 @、trim、引用拼装前）判断 `/set-window-here`：
    - 命中 → 把窗口固定/重固定到该聊天，经串行点发回执，**不调用 core**；
    - 未命中 → 窗口过滤（未固定 bootstrap 固定；其它窗口静默忽略；固定窗口
      刷新 `sessionWebhook` 目标后同步调用一次 core）。

## 6. 群聊 @ 与 mention 剔除

- 私聊：所有 `text` 消息都算 addressed。
- 群聊：只看 `isInAtList === true`；`@all`/字段缺失的行为需真机确认。
- 剔除：`/^\s*@[^\s@]+\s*/u`，只删**开头一个** `@非空白串` 及其后空白。
  - `@机器人 你好` → `你好`
  - `@a @b hi` → `@b hi`（只删第一个）
  - `你好 @机器人` → 不变（后置 mention 保留）
  - 引用块里的 `@` 不删，正文中的其他用户 `@` 不全局替换。
- 平台没有稳定的机器人显示名，这是启发式；README/真机矩阵记录该偏差。

## 7. 引用拼装

仅当 `text.isReplyMsg === true` 且 `text.repliedMsg` 是对象时处理。

1. 归一化 `repliedMsg.content`：
   - 对象 → 直接用；
   - 字符串且看起来是 JSON（以 `{`/`[` 开头）→ 尝试 `JSON.parse`，得到对象则用；
   - 解析失败/不是 JSON → 包成 `{ text: 原字符串 }`。
2. 取文本优先级：
   1. `content.text` 非空字符串；
   2. `content.richText` 数组中的文本条目（`entry` 字符串 / `entry.text` /
      `entry.text.content` / `type=text` 的 `entry.content`），按 `\n` 连接；
   3. `content.summary` / `content.title`；
   4. 都没有 → 省略引用块（纯附件/卡片）。
3. CRLF → `\n`；超过 2000 UTF-16 截断并保留代理对边界，尾部加 `…`。
4. 去掉尾部空行；每行前加 `> `，块尾追加一个 `\n`。
5. 先剔除正文的 @bot，再拼引用；正文为空则不进 core。命令匹配用拼装前的 `body`，
   不用拼好引用块的 `text`。

示例：

```text
> 被引用的第一行
> 被引用的第二行
用户本次正文
```

## 8. 输出点（固定窗口）与命令截获

窗口身份（pin）与发送目标分开：

| 项 | 内容 |
|---|---|
| `windowPin` | 群聊 `group:${conversationId}`；私聊 `dm:${senderId}`（`senderStaffId` 优先值） |
| `windowTarget` | 固定窗口最近一条被接受入站消息的 `{ webhook, expiresAt }` |

- 唯一写入点：启动后首条有效输入（bootstrap）或 `/set-window-here` 命令。普通输入
  **不再移动**输出点；固定窗口的新入站消息只刷新 `windowTarget`（sessionWebhook 按
  消息发放、会过期），其它窗口的消息既不进 core 也不刷新目标。
- 命令匹配：`body`（剔 @、trim 后、引用拼装之前）恰为 `/set-window-here`。平台引用块
  不阻碍识别；用户手打 `> ` 行属于正文、不被剥离；带参数/多行/大小写不同都按普通
  输入走。命令在任何聊天都放行（先于窗口过滤），同窗口 no-op 重固定也回执。
- 回执：固定文本 `[窗口] 已固定在此处。`，发到命令所在聊天（= 新固定窗口）；走与
  `send` 相同的内部串行点，自身 deadline 从 op 开始执行时起算，并与 stop 信号 race；
  超时/失败只记日志，不重试、不回滚固定。回执不引用命令消息（本 backend 无出站引用）。
- 入站时 `sessionWebhookExpiredTime` 已知过期 → 丢弃；`expiresAt = null` 表示未知，
  发送时仍尝试。
- 发送前/每个分段前检查过期：已知过期直接失败（`false`），不发 HTTP。
- 没有固定窗口时 `send` 返回 `false`；发送本身不移动输出点。不持久化；进程重启后等
  第一条有效入站；`stop` 清空 pin/target。
- 重固定瞬间在途 send 仍送达旧窗口（target 在 `send()` 同步段快照），已入队未派发
  的气泡送达新窗口；不召回、不重发。

## 9. access token

```http
POST https://api.dingtalk.com/v1.0/oauth2/accessToken
Content-Type: application/json

{"appKey":"<clientId>","appSecret":"<clientSecret>"}
```

响应：

```json
{"accessToken":"...","expireIn":7200}
```

- token 缓存在内存；有效期取 `expireIn ?? expiresIn` 秒，提前 60s 刷新，最小 TTL 1000ms。
- 单进程单 bot 一个缓存槽；不并发取 token（send 串行调用）。
- 调用 webhook 时带 header：`x-acs-dingtalk-access-token: <accessToken>`。
- HTTP 401/403 清空缓存；当前消息仍失败，不重试；下一次 `send` 重新取。
- token 不落盘、不打印；错误信息不包含 token/secret。

## 10. sessionWebhook 文本回复

URL 校验：

- 必须 `https:`；
- host 为 `dingtalk.com` 或子域（如 `oapi.dingtalk.com`）；
- 不允许 username/password；
- 端口为空或 `443`；
- 去掉 hash，保留 query（session ticket 在 query 中，永不打印完整 URL）。

请求：

```http
POST <sessionWebhook>
Content-Type: application/json
x-acs-dingtalk-access-token: <accessToken>

{"msgtype":"text","text":{"content":"..."}}
```

- 不发送 `at` 字段，不做 Markdown，不出站引用，不跟随重定向（`redirect: 'error'`）。
- 响应判定：
  - 非 2xx → 失败（记录 status / 安全 providerCode）；
  - 2xx 空 body / 非 JSON → 视为成功（避免空 body 误判）；
  - 2xx JSON 且 `errcode` 或 `code` 存在且非 0 → 业务拒绝，失败；
  - 其他 2xx → 成功。
- 失败不重试、不降级主动 API；由 core 发固定失败气泡。
- 不做 `groupMessages/send`、`oToMessages/batchSend` 等主动 robot API。

## 11. 文本分段

- 上限硬编码 **4000 个 UTF-16 单元**（官方字节上限未确认，4000 是保守值）。
- 无损：`chunks.join('') === input`，不 trim、不丢字符。
- 不拆代理对、不拆 CRLF；优先在换行处切；最后一行（footer）放得下就整体保留。
- 单行超过 4000 才硬切；每段切完必须前进，避免死循环。
- 同一逻辑消息的所有分段连续发送，不插入其他 `send`。

## 12. 连接与重连

- SDK `autoReconnect:false`；backend 用一层 `while + 退避` 负责初始连接与运行期恢复。
- 正常时每 5s 检查 `streamIsOpen`：
  - `client.connected === true` → open；
  - `client.connected === false` → closed（优先于 `socket.readyState`，覆盖 SDK
    `SYSTEM disconnect`）；
  - `connected` 未知时才回退 `socket.readyState === 1`。
- 断线来源：socket close、`SYSTEM disconnect`、keepAlive `terminate()`、服务端重启。
- 失败退避：`1s / 3s / 5s / 10s / 30s`，成功后归零；测试可注入。
- 认证错误（HTTP 401/403）记 error 后停止重试，修 env 后重启。
- 同一 client 最多一个在途 `connect()`；超时/abort 后迟到 settle 只做一次
  `disconnect()` 清理，不接管连接、不进入业务。
- SDK `connect()` 不可取消：如果底层请求永久悬挂，backend 会等它 settle 后才发起
  下一次尝试（stop 仍可取消等待并返回）。这是已知边界。
- `stop`：置位 `stopped`、resolve stop 信号（放弃在途回执并 abort 其请求）、abort
  循环/退避、settle 在途 send 为 false、清 pin/target、disconnect，最后 await 内部
  串行链排空。链上排队的 send op 以 false settle，排队的回执 op 直接跳过；返回后回调
  入口直接返回，不 ACK、不调 core、不回执。

## 13. 错误分类与安全

- 连接错误只提取安全 `code` / HTTP `status` / `auth`；不打印原始 SDK/axios error。
- API 错误码：`TIMEOUT`、`ABORTED`、`NETWORK_ERROR`、`HTTP_ERROR`、`SEND_REJECTED`、
  `INVALID_RESPONSE`、`INVALID_BASE_URL`、`INVALID_SESSION_WEBHOOK`。
- `providerCode` 只保留 `/^-?[A-Za-z0-9_.:-]{1,160}$/` 或安全整数。
- 日志前缀 `[dsh-imi:backend:dingtalk]`；不打印 secret、token、完整 webhook URL、
  消息正文、完整发送者 id。
- SDK 显式 `debug:false`；SDK 自身仍有少量 connect/socket console 日志，backend 不接管。
- 配置错误（缺凭据、非法 `allowedUsers`/timeout/URL、`outboundQuote: last-input`）
  在 `start` 直接抛；网络错误不会让 `start` 失败，由后台循环重试。
