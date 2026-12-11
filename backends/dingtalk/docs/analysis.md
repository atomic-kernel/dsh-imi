# 钉钉（DingTalk）backend 调研

> 本文是 `backends/dingtalk` 的接入手册与取舍记录，只覆盖「文本 IM 网关」需要的部分：
> Stream Mode 连接、入站回调、过滤/引用、被动回复、生命周期，以及映射到 dsh-imi
> backend 合同的结论。
>
> - 参考实现：[`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im)（commit `9642128`，2026-12-08），只读参考，
>   本文不复制其会话、命令、审批、AI Card、文件/图片业务层。
> - 平台 SDK：`dingtalk-stream@2.1.4`（参考仓库 `package.json:120`）。
> - dsh-imi 合同：[backend-contract.md](../../../docs/design/backend-contract.md)；
>   架构边界：[architecture.md](../../../docs/design/architecture.md)。
> - 结论先说：`protocolMode = stream`（钉钉 Stream Mode，backend 主动出站 WSS，
>   不需要公网回调地址/证书）。

## 1. 结论摘要

- **接入方式**：钉钉企业内部应用 + 机器人能力 + **Stream 模式**。backend 用
  `DWClient` 向钉钉网关换取 WSS endpoint/ticket，主动建立长连接；机器人消息通过
  `TOPIC_ROBOT = /v1.0/im/bot/messages/get` 回调推送。
- **凭据**：`clientId`（AppKey）+ `clientSecret`（AppSecret），只从环境变量读取；
  调用 OpenAPI 前用 `v1.0/oauth2/accessToken` 换取 access token。
- **入站**：`response.data` 是 JSON 字符串（偶发对象），关键字段 `msgId`、
  `conversationType`、`isInAtList`、`senderStaffId`、`conversationId`、
  `sessionWebhook`、`sessionWebhookExpiredTime`、`msgtype`、`text.content`、
  `text.isReplyMsg` / `text.repliedMsg`。
- **群聊 @ 判定**：只用平台字段 `isInAtList === true`，不扫描正文里的 `@` 字样。
- **出站**：首版只用入站回调里的 `sessionWebhook` 做被动文本回复；请求带
  `x-acs-dingtalk-access-token`，body 为 `{ msgtype: 'text', text: { content } }`。
  主动 robot API（`groupMessages/send`、`oToMessages/batchSend`）首版不做。
- **首版范围**：纯文本；一条用户气泡一次 `imi_core_input`；引用拼成每行 `> `；
  `allowedUsers` 过滤；单进程单 bot；不落盘 output point；内存去重；失败返回 false。
- **关键风险**：`sessionWebhook` 有时效，长任务结束回复可能过期；群聊回调正文可能
  带 `@机器人` 字样且没有稳定的机器人显示名；`repliedMsg` 是运行时字段而非 SDK
  类型；`senderStaffId` 对外部联系人可能缺失；官方文本字节上限/限流错误码需要真机确认。

## 2. Stream Mode 接入模式

### 2.1 为什么选 Stream 模式

钉钉机器人有两种常见接入：

1. **Webhook 模式**：需要公网可达的 HTTP(S) 回调地址，处理签名/加解密；适合服务端部署。
2. **Stream 模式**：backend 主动向钉钉网关建立 WSS 长连接，钉钉通过连接下发回调；
   不需要公网 IP、域名、HTTPS 证书或内网穿透。

dsh-imi 是本机/内网进程（与 dsh 同进程），Stream 模式明显更合适：启动只需出站网络，
一个进程一个 bot，退出即断开。

参考实现的首版路径就是 Stream：`dingtalk-runtime.mjs:97-110` 懒加载
`dingtalk-stream`，`dingtalk-runtime.mjs:223-383` 建立客户端、注册监听、连接和监控。
工商/组织侧前置：在钉钉开发者后台创建**企业内部应用**，添加「机器人」能力，消息接收
方式选 **Stream 模式**，发布应用并把机器人加入群/私聊。

### 2.2 SDK 版本与职责

`dingtalk-stream@2.1.4` 的关键 API（以 2.1.4 的 `dist/client.d.ts`、
`dist/client.mjs`、`dist/constants.d.ts` 为准）：

| API | 职责 |
|---|---|
| `DWClient({ clientId, clientSecret, keepAlive?, debug?, autoReconnect?, ... })` | Stream 客户端；`clientId/clientSecret` 必填。`autoReconnect` 默认 `true`，`keepAlive` 默认 `false`。 |
| `client.connect()` | 先 `POST https://api.dingtalk.com/v1.0/gateway/connections/open`（body 含 `clientId/clientSecret/subscriptions`）换 `endpoint + ticket`，再连 `wss://<endpoint>?ticket=...`。 |
| `client.disconnect()` | 置 `userDisconnect = true`，关闭 socket；之后 SDK 不再自动重连。 |
| `registerCallbackListener(topic, listener)` | 注册 `CALLBACK` 订阅（`{type:'CALLBACK', topic}`）并挂 EventEmitter 监听；**必须在 `connect()` 前调用**，因为订阅列表在换 endpoint 时一次性上报。 |
| `socketCallBackResponse(messageId, result)` | 向服务端回 ACK：`{ code:200, headers:{ messageId }, data: JSON.stringify({ response: result }) }`。用于避免服务端在约 60 秒内重推同一条回调。 |
| `TOPIC_ROBOT` | 常量 `'/v1.0/im/bot/messages/get'`，机器人消息回调 topic。 |
| `TOPIC_CARD` | 常量 `'/v1.0/card/instances/callback'`，卡片回调；首版不用。 |

几个容易踩的点（都已在参考实现/测试中体现）：

- **`connect()` resolve 不代表 socket 已 OPEN**。SDK 的 `_connect()` 在挂好
  `open/message/close` 监听后就 resolve；参考实现因此轮询 `client.connected === true
  || client.socket.readyState === 1`（`dingtalk-runtime.mjs:32-34`、`:57-73`），并在
  `:425-448` 的测试里覆盖了「OPEN 但 SDK `registered` 仍为 false」的情况。
- **SDK 不替你 ACK 机器人回调**。`onCallback()` 只是 `emit(topic, message)`；业务
  listener 必须自己调 `socketCallBackResponse()`。参考实现在进入异步处理前先 ACK：
  `dingtalk-runtime.mjs:294-303`。
- **初始连接失败 SDK 不会自动重试**。`autoReconnect` 只处理「已经建过 socket、随后
  close」的情况（close handler 里 1 秒后 `connect()`）。初始 `connect()` 失败需要
  backend 自己的最朴素重试。
- **`keepAlive`** 打开后 SDK 每 8 秒发 WS ping；连续没有 pong 会 `terminate()`，
  随后触发上面的 close→1 秒重连。建议首版打开，避免半死连接。
- **ACK 必须在处理前**。服务端约 60 秒收不到响应会重推；如果先跑 Harness 再 ACK，
  同一条消息会被重复投递。ACK 的 `headers.messageId` 是**Stream 传输层 id**，不是
  业务 `msgId`；两者都要用，但用途不同。

官方 SDK 示例也展示了同样的顺序：`registerCallbackListener(TOPIC_ROBOT, ...)` →
处理消息 → `socketCallBackResponse(res.headers.messageId, result.data)`。参考实现
把 ACK 提前到了业务处理之前，是更适合「先入 core 再异步回复」的顺序。

### 2.3 回调信封与 ACK

Stream 下推给 listener 的对象形状：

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

- `data` 绝大多数是 **JSON 字符串**；参考实现兼容 `response.data` 直接是对象的情况
  （`dingtalk-runtime.mjs:318-321`）。
- `data` 解析失败：ACK 照做，然后记 warn 丢弃；不能因为坏包中断连接。
- ACK body 用 `{ success: true }` 即可（参考实现 `dingtalk-runtime.mjs:282`、
  `:299`）；服务端只关心「有响应」。
- ACK 抛错（socket 已断）时记 warn，不阻塞后续处理；重复回调靠 `msgId` 去重兜底。

## 3. 凭据与 access token

### 3.1 clientId / clientSecret

- 来源：钉钉开发者后台 → 企业内部应用 → 凭证与基础信息。`Client ID` 即 AppKey，
  `Client Secret` 即 AppSecret。
- dsh-imi 只从环境变量读取；建议变量名（可用配置改名）：

```sh
export DSH_IMI_DINGTALK_CLIENT_ID='dingxxxxxxxx'
export DSH_IMI_DINGTALK_CLIENT_SECRET='xxxxxxxxxxxxxxxx'
```

- 不写配置、不写磁盘、不打印；错误信息只允许出现变量名，不出现值。`start` 时缺失
  直接抛错，让插件加载失败。
- 参考实现把 secret 放凭据存储并要求 `secretRef`（`config-store.mjs:64-76`、
  `:109-124`）；这是桌面端多 bot 管理方案，**dsh-imi 不采用**，只保留单 bot 环境变量。

### 3.2 access token

被动回复 `sessionWebhook` 也需要 access token：

```http
POST https://api.dingtalk.com/v1.0/oauth2/accessToken
Content-Type: application/json

{"appKey":"<clientId>","appSecret":"<clientSecret>"}
```

响应（参考实现 `dingtalk-api.mjs:441-469`）：

```json
{"accessToken":"...","expireIn":7200}
```

- 缓存到 `expireIn - 60` 秒；同一 clientId 的并发请求合并（参考实现用
  `tokenRequests`/`reactionTokenRequests`，dsh-imi 只需要一个普通请求队列）。
- 调用业务 API 时带 header：`x-acs-dingtalk-access-token: <accessToken>`。
- token 只放内存；`stop` 后运行时销毁即可，不需要落盘。
- 401/403 等鉴权失败：首版不重试当前消息；清掉缓存，让下一次 `send` 重新取 token。
  错误信息不包含 secret/token。

## 4. 入站

### 4.1 机器人回调字段

`data` 解析后的典型机器人消息（字段来自 SDK `RobotMessageBase` 类型 + 参考实现
运行时字段）：

| 字段 | 类型 | 用途 | 证据/备注 |
|---|---|---|---|
| `msgId` | string | 业务消息 id，去重 | SDK 类型；参考 `dingtalk-bridge.mjs:615` |
| `conversationType` | string（也见 number） | `"1"` 私聊 / `"2"` 群聊 | SDK 类型为 string；参考统一 `String()`，测试同时覆盖 `2`（`dingtalk-bridge.test.mjs:3083`） |
| `conversationId` | string | 群聊/私聊会话 id；主动 API 的 `openConversationId` 来源 | SDK 类型 |
| `conversationTitle` | string | 群名，可选日志 | 参考运行时字段 |
| `senderStaffId` | string | 企业内部发送者 staffId；白名单首选 | SDK 类型；参考 `dingtalk-bridge.mjs:183-185` |
| `senderId` | string | 发送者 id；`senderStaffId` 缺失时兜底 | SDK 类型 |
| `senderNick` | string | 发送者昵称 | SDK 类型 |
| `chatbotUserId` | string | 机器人自己的用户 id；可用于自消息过滤 | SDK 类型 |
| `robotCode` | string | 机器人 code；主动 API 使用 | SDK 类型 |
| `isInAtList` | boolean | 群聊里机器人是否在被 @ 列表中 | **SDK 类型未列出**；参考实现按运行时字段使用（`dingtalk-bridge.mjs:640`） |
| `atUsers` | array | 被 @ 的用户列表（`dingtalkId`/`staffId` 等） | 运行时字段，参考实现未用；官方示例/文档可见 |
| `sessionWebhook` | string | 被动回复地址 | SDK 类型 |
| `sessionWebhookExpiredTime` | number | webhook 过期时间（毫秒时间戳） | SDK 类型；参考实现未使用 |
| `msgtype` | string | `text` / `picture` / `file` / `richText` / ... | SDK 类型 |
| `text.content` | string | 文本正文 | SDK 类型 |
| `text.isReplyMsg` | boolean | 是否引用回复 | 运行时字段，SDK 类型未列出 |
| `text.repliedMsg` | object | 引用消息快照 | 运行时字段；参考注释称 undocumented（`dingtalk-bridge.test.mjs:64`） |
| `createAt` | number | 创建时间（毫秒） | SDK 类型 |

首版只处理 `msgtype === 'text'`。`picture`/`file`/`voice`/`video`/`richText` 等
没有纯文本正文的消息直接忽略；即使带 `text` 字段也不把它们混入正文。

### 4.2 过滤顺序（建议实现）

回调 listener 同步执行，顺序固定：

1. 立即 `socketCallBackResponse(headers.messageId, { success: true })`（try/catch）。
2. `data`：字符串则 `JSON.parse`，对象则直接用；非对象/解析失败 → warn + 丢弃。
3. 缺少 `msgId` 或发送者标识（`senderStaffId ?? senderId`）→ 丢弃。
4. `conversationType` 归一化为字符串；只接受 `"1"`（私聊）和 `"2"`（群聊）。
5. 自消息/系统消息：发送者 id 等于 `chatbotUserId`（若提供）→ 丢弃。机器人 topic
   正常只下发用户消息，这一步是防御。
6. 群聊并要求 `isInAtList === true`；否则丢弃，不扫描正文。
7. `msgtype !== 'text'` → 丢弃。
8. `text.content` 必须是字符串；群聊先剔除 `@bot`（见 4.4），再 `trim()`。
9. 正文为空（只 @、只有空白）→ 丢弃。
10. `allowedUsers` 非空时按发送者 id 过滤；拒绝的消息不移动输出点。
11. `sessionWebhook` 必须通过可信 URL 校验且未过期；否则丢弃（dsh-imi 取舍，见 4.7）。
12. `msgId` 去重；重复 → 丢弃。
13. 更新输出点（`sessionWebhook` + 过期时间 + 最近 `msgId`），**然后**同步调用
    `void imi_core_input(text)`。

第 13 步必须是同步的：过滤/拼装完成后直接调用 core，中间没有 `await`。这样
`stop()` 不可能在「已检查 stopped」和「调用 core」之间插入，满足「stop 返回后不再
调用 core」；也不需要入站队列。`imi_core_input` 返回的 Promise 只挂 `.catch(log)`，
不 await。

### 4.3 群聊 @ 判定

- 私聊（`conversationType === "1"`）：所有文本消息都算 addressed。
- 群聊（`conversationType === "2"`）：**只认 `isInAtList === true`**。
- 不能用「正文包含 `@机器人`」冒充 mention；正文里的 `@` 字符串只用于后续剔除。
- 参考实现全部使用这个判定：`dingtalk-bridge.mjs:640`、`:1094`、`:1307`、
  `:1609`，测试在 `dingtalk-bridge.test.mjs:1741-1771`。
- `isInAtList` 是运行时字段，不在 SDK `RobotMessageBase` 类型里，但参考实现和第三方
  实现都依赖它（QwenPaw `handler.py:481`）。真机需确认：
  - @all 时 `isInAtList` 是否为 true（若是，首版会响应 @all，见风险/未决问题）；
  - 是否会出现「机器人在 at 列表但 `isInAtList` 缺失」的兼容字段。

### 4.4 剔除 `@bot`

这是钉钉与 Telegram/Slack 最大的差异：**平台没有在回调里给出稳定的「机器人显示名」**，
`atUsers` 通常只有 id。参考实现直接把 `text.content` 原样交给 Harness，不剔除
（`dingtalk-bridge.mjs:355-410`、`:1899-1901`）；第三方 StaffDeck 观察到「正文可能
包含 @ token」，采用「群聊 + `isInAtList` 时删掉开头第一个 `@非空白串`」的做法
（`backend/app/channels/adapters/dingtalk.py:163-173`）。两种做法都有真实项目在用，
说明该字段形态不完全统一。

dsh-imi 首版建议：

- 仅当 `conversationType === "2"` 且 `isInAtList === true` 时处理；
- 用 `/^\s*@[^\s@]+\s*/u` 删除**一个**开头的 mention token，再 `trim()`；
- 删除后为空 → 不调用 core；
- 引用块里的 `@` 不做剔除；
- 不做全局 `replace(/@.../g)`，避免误删正文里其他用户的 `@`。

限制与风险：

- 如果机器人 mention 不在正文开头（用户先写了文字再 @），不会被剔除；
- 如果正文第一个 token 是其他用户的 `@`，可能被误删。由于群消息只有 @bot 才会下发，
  且用户通常先 @ 机器人，首版接受这个概率；
- 如果平台下发的 `text.content` 本来就不含 mention，这个正则不会命中，是无害的；
- 若真机发现正文确实带机器人昵称且位置不固定，可增加可选配置 `botName`（按
  `@<botName>` 边界删除）作为兜底，但这属于首版之后的增强。

**这是与合同「群里剔除 bot 的 mention（所有出现）」的已知偏差，必须在 README/协议文档
里写清楚，并在真机验证后再决定是否加 `botName`。**

### 4.5 `allowedUsers`

- 配置为字符串数组；空数组 = 不限制。
- 匹配字段：`senderStaffId` 优先，缺失时用 `senderId`（参考实现 `senderStaffId()`
  helper `dingtalk-bridge.mjs:183-185`）。外部联系人/非本组织用户可能没有
  `senderStaffId`，只有 `senderId`。
- 过滤在 backend；被拒绝的消息不进入 core，也不更新输出点/log 正文。
- 生产环境建议填白名单；空名单意味着任何能给机器人发消息的人都能驱动本机 agent。
- 日志只记录「rejected sender」，不打印完整 staffId（参考实现另有脱敏方案，dsh-imi
  保持简单即可）。

### 4.6 自消息、系统事件、去重

- **自消息**：发送者 id 与 `chatbotUserId` 相同则丢弃；正常机器人 topic 不会下发
  机器人自己发的消息，这是防御性过滤。
- **系统事件**：机器人 topic 只下发用户机器人消息；`msgtype` 非 `text`、
  `conversationType` 非 1/2、缺字段的包一律丢弃。首版不订阅卡片 topic
  `TOPIC_CARD`，也不处理 `EVENT` 主题；SDK 默认的 EVENT 订阅由 SDK 自己回
  `SUCCESS`，不会进入我们的 listener。
- **去重**：用业务 `msgId`，内存 LRU（建议上限 1000）。参考实现把 seen 持久化到
  state store（`state-store.mjs:241-255`）；dsh-imi 首版**只做内存去重**：
  - Stream 服务端在未 ACK 时约 60 秒内重推；我们 ACK 很快，重复窗口很小；
  - 进程重启会丢失去重表，极端情况下可能重复一次；按 dsh-imi「异常从简、不做恢复/
    重放」的原则接受；
  - 如果后续真机出现重复，再考虑状态文件，不阻塞首版。

### 4.7 无可信回复地址时丢弃

参考实现会校验 `sessionWebhook`，校验失败时仍可能把消息送进 Harness，只是回复静默
失败（`dingtalk-bridge.mjs:631-663`）。dsh-imi 首版反过来：**没有可信的
`sessionWebhook`（或已知已过期）就不进入 core**；字段缺失时按「过期时间未知」处理，
仍尝试回复。理由：

- 没有输出点，agent 的回复必然丢失，让用户等到超时没有意义；
- 少一条「进入 core 但永远无法回复」的路径，实现更简单；
- 可信 URL 校验同时防 SSRF/伪造回调。

这是一个明确的取舍，和参考实现不同，需在协议文档记录。

### 4.8 引用消息（`text.repliedMsg`）

`text.repliedMsg` 不在 SDK 类型里，是运行时字段。参考实现解析出的可用字段
（`dingtalk-bridge.mjs:234-316`，测试 `dingtalk-bridge.test.mjs:64-93`）：

| 字段 | 说明 |
|---|---|
| `msgType` / `msgtype` | 被引用消息类型；引用富文本时条目里也可能是 `msgType` |
| `msgId` / `messageId` | 被引用消息 id，可选 |
| `senderId` / `senderStaffId` | 被引用消息作者 id，可选 |
| `senderNick` / `senderName` | 被引用消息作者昵称，可选 |
| `content` | 字符串，或对象（如 `{ text, richText, ... }`） |
| `content.text` | 文本内容（常见） |
| `content.richText` | 富文本条目数组；文本条目在 `text` / `text.content` / `content` |
| `content.summary` / `content.title` | 卡片/富文本兜底文案 |
| `createdAt` / `createTime` | 时间戳，可选 |
| `originalProcessQueryKey` | 交互卡片回复的查询 key；首版不用 |

首版**最小拼装**（只做文本引用，不下载引用附件）：

1. 仅当 `message.text.isReplyMsg === true` 且 `text.repliedMsg` 是对象时处理。
2. 取文本：
   - `repliedMsg.msgType/msgtype` 为 `text`：`content.text` 或 `content` 字符串；
   - 为 `richText`/`richtext`：遍历 `content.richText`，拼接文本条目（`text` /
     `text.content` / type 为 text 的 `content`）；
   - 其他类型（picture/file/voice/video/卡片）：没有可用文本 → **省略引用块**，
     只送正文；
   - `content.summary`/`content.title` 可作为最后兜底。
3. 归一化 CRLF → LF，去掉尾部空行；超过约 2000 字符截断（保留代理对边界）。
4. 每行前加 `> `，块末尾加一个 `\n`，再拼正文；没有引用文本则不加。
5. 引用内容里的 `@` 不剔除；正文的 `@bot` 在拼引用**之前**剔除。

示例：

```text
> 被引用的第一行
> 被引用的第二行
用户本次正文
```

- 纯附件引用（picture/file）不影响正文；正文为空时不进入 core（纯附件气泡忽略）。
- 引用内容缺失/不可读时省略引用块，不能因此丢正文。
- 引用块必须是连续的 `> ` 行：core 在审批/问卷等待态会剥掉开头连续的 `> ` 行，
  用剩余正文解析答案；这是合同要求（backend-contract.md §4）。

### 4.9 输出点

- 输出点 = 最后一个有效入站消息的 `sessionWebhook`（附 `sessionWebhookExpiredTime`、
  `msgId`、`conversationType`）。
- 在调用 `imi_core_input` **之前**更新；发送本身不移动输出点。
- `stop` 清空；没有输出点/已 stop 时 `send` 返回 false，不缓存到下一次输入。
- 不持久化；进程重启后等第一条有效输入。
- 长任务期间输出点可能已过期（见 5.2）；首版不刷新 webhook。

## 5. 出站

### 5.1 被动回复：sessionWebhook

这是首版唯一的发送路径，参考实现 `dingtalk-api.mjs:1057-1078`。

**URL 校验**（参考 `dingtalk-api.mjs:120-146`，测试 `dingtalk-api.test.mjs:800-817`）：

- 必须 `https:`；
- host 必须是 `dingtalk.com` 或其子域（实际为 `oapi.dingtalk.com`）；
- 不允许 `username/password`；
- 端口为空或 `443`；
- 不跟随重定向（`fetch(..., { redirect: 'error' })`）；
- 不要打印完整 URL（query 里的 session ticket 是敏感值）。

**请求**：

```http
POST <sessionWebhook>
Content-Type: application/json
x-acs-dingtalk-access-token: <accessToken>

{"msgtype":"text","text":{"content":"..."}}
```

- 可选 `at: { atUserIds: [...] }`；dsh-imi 首版**不加 @**，避免额外提醒和实现复杂度。
- 响应通常是 `{ "errcode": 0, "errmsg": "ok" }`；也见过 `{ "code": 0 }`。
  - `errcode` 存在且非 0，或 `code` 存在且非 0 → 失败；
  - 两者都缺失的 2xx 响应按成功处理（参考实现同样宽松，避免空 body 误判）。
- 每次请求受 `sendTimeoutMs` 剩余预算约束；超时/网络错误/非 2xx → 本条逻辑消息
  false（可能已发出部分分段）。
- 首版不重试；401/403 清 token 缓存，下一次 `send` 重新取。失败由 core 发固定失败气泡。

### 5.2 sessionWebhook 有效期

- 回调带 `sessionWebhookExpiredTime`（毫秒时间戳），参考实现的既有方案文档明确写
  「有效期和会话上下文有限，不适合长期主动投递」
  （`docs/方案/Issue-65-84-botId-targetId稳定主动投递方案.md:41`、`:419`）。
- 首版策略：
  - 入站时如果已过期 → 丢弃（见 4.7）；
  - 输出点保存过期时间；`send` 前如果已过期 → 直接 false，不发 HTTP；
  - 长任务结束时过期 → core 收到 false 并发 `[发送失败] 消息未送达。`；
  - 不刷新、不续期、不 fallback 到主动 API（首版）。
- 这是首版最大的用户可见限制：**一个 turn 跑得比 webhook TTL 久，最终回复会失败**。
  README 必须写清楚。后续如果要做长任务稳定投递，再引入主动 robot API + 持久目标
  （参考实现 Issue #65/#84 的方案），不在本 backend 首版范围。

### 5.3 主动 robot API（首版不做，仅记录）

参考实现用于「回复链之外的主动投递」或 webhook 过期后的稳定路径
（`dingtalk-api.mjs:1080-1131`，测试 `dingtalk-api.test.mjs:156-201`）：

| 目标 | 方法/路径 | body 关键字段 |
|---|---|---|
| 群 | `POST https://api.dingtalk.com/v1.0/robot/groupMessages/send` | `robotCode`、`msgKey: 'sampleText'`、`msgParam: JSON.stringify({content})`、`openConversationId` |
| 私聊 | `POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend` | `robotCode`、`msgKey`、`msgParam`、`userIds: [userId]` |

- header 同样是 `x-acs-dingtalk-access-token`。
- `robotCode`：参考实现用当前 bot 的 `clientId`（`dingtalk-runtime.mjs:470`、
  `:471`），也有 `message.robotCode` 可用；两者是否始终一致需真机确认。
- 群目标 `openConversationId` 用回调 `conversationId`；私聊 `userIds` 用
  `senderStaffId`（参考 `dingtalk-bridge.mjs:421-442`）。
- 首版不做的原因：
  - 单窗口模型下，输出点就是最后一条入站，被动 webhook 已经覆盖正常场景；
  - 主动 API 需要持久化稳定目标（userId/openConversationId）并处理目标失效、机器人
    可见范围、限流配额，明显超出「文本 IM 网关」首版；
  - 主动 API 也不支持原生「引用回复」，对引用体验没有帮助。

### 5.4 文本长度与分段

- 参考实现 `splitDingtalkText` 默认 `maxChars = 4000`（`dingtalk-api.mjs:148-164`），
  Bridge 也以 4000 为默认（`dingtalk-bridge.mjs:577`、`:1907`）。
- 官方页面的字节上限本轮未能从可读文档直接确认（页面为 JS 渲染，见 14 节）；
  4000 个 UTF-16 单元在 UTF-8 下通常不超过约 12–16 KB，是保守值。
- dsh-imi 首版建议：**硬编码 4000 个 UTF-16 单元**，采用与 Telegram 相同的
  **无损**分段（`backends/telegram/src/segment.mjs`）：
  - `chunks.join('') === input`，不 trim、不丢字符；
  - 不拆代理对、不拆 CRLF；
  - 优先按换行切；
  - 最后一行（footer 所在行）放得下就整体保留；
  - 单行超长才硬切。
- 参考实现的 `splitDingtalkText` 会 `trim()` 并删掉分段开头的换行，是**有损**的；
  dsh-imi 不复用这个细节，按合同要求保持无损。
- 同一逻辑消息的所有分段连续发送，不插入其他 `send`。

### 5.5 限流与错误码

- 参考实现没有专门的钉钉限流器，只是串行发送；dsh-imi 首版也只做串行 FIFO，
  不内置每分钟预算/退避。
- 已知错误形态：
  - HTTP 非 2xx：body 可能是 `{ code, message }`，参考实现提取 `code` 作为
    `providerCode`；
  - 2xx 但业务拒绝：`{ errcode: 非0 }` / `{ code: 非0 }`（sessionWebhook）；
  - 主动发送被拒示例：`Forbidden.AccessDenied`（`dingtalk-api.test.mjs:202-218`）；
  - Markdown 模型不匹配：`sendMessage.model.notMatch`（参考实现的 Markdown 降级路径，
    首版纯文本不会触发）。
- 限流配额/具体错误码（如 429/Throttling）没有在本地文档中确认；首版策略：
  - 任何失败 → 本条逻辑消息 false，不重试；
  - 记 warn，不打印 token/secret/webhook query；
  - 由 core 发固定失败气泡；用户知道失败即可。
- 如果真机出现高频限流，再考虑分段间隔/退避；不预做。

### 5.6 发送队列、并发、顺序

与 Telegram 合同实现相同：

- `send(text)` 同步取当前输出点快照（webhook + 过期时间），创建队列项，
  deadline = now + `sendTimeoutMs`；
- 单消费者 pump 串行处理；每个逻辑消息的所有分段连续发；
- 并发 `send` 的物理气泡顺序 = 调用顺序；同一逻辑消息不被插队；
- 每个分段发完检查 stopped/settled/deadline；
- `stop` 时 current/queue 全部 settle(false)；
- 失败 false，不向 core 抛异常。

## 6. 生命周期

### 6.1 start

建议流程（与 feishu backend 的懒加载模式一致）：

1. `const logger = context?.logger`；缺失抛
   `Error('imi_backend_start: missing context.logger')`。
2. 已 start → 抛 already started。
3. `parseBackendConfig(config)`：读 env、校验 allowedUsers、超时、outboundQuote；
   缺凭据抛错。
4. 懒加载 SDK：`await loadStreamSdk()`；缺依赖给明确错误
   （`npm install` 提示）。**不要顶层 import `dingtalk-stream`**，否则没有
   node_modules 时测试和未选中的 backend 都会加载失败。
5. `new DWClient({ clientId, clientSecret, keepAlive: true, debug: false })`；
   校验返回对象具备 `registerCallbackListener/connect/disconnect/socketCallBackResponse`。
6. `client.registerCallbackListener(TOPIC_ROBOT, onCallback)`；只注册这一个 topic。
7. 启动 `connectLoop()`（不 await，失败后台重试），`start` 返回。
   - 不等待 socket OPEN。合同只要求「已开始」；send 依赖输出点，而输出点只能来自
     已收到的入站回调，天然晚于连接成功。
   - `connectLoop`：while !stopped：try `withTimeout(client.connect(), connectTimeoutMs)`；
     成功后 log info 并退出；失败/超时 log warn + `sleep(reconnectMs)` 后重试。超时后
     不等待那个可能仍然 pending 的 `connect()`；如果它之后才 resolve，补一次
     `client.disconnect()`。
   - 即使 socket 晚开，listener 的 stopped 检查也会阻止 core 调用。
8. 不因为网络错误抛 `start`；只有配置/依赖错误抛。

### 6.2 就绪

- 不需要单独轮询 `connected/readyState` 来做业务门禁；收到第一条回调即说明连接可用。
- 如果要在日志里记录就绪，可在 connect resolve 后检查 `client.connected`，但这只是
  日志，不影响行为。
- 参考实现为了 UI 状态/连接检测做了 15s 握手超时 + 25ms 轮询 + 1s monitor
  （`dingtalk-runtime.mjs:57-95`、`:343-372`）；dsh-imi 没有连接状态面板，全部省略。

### 6.3 stop

1. 幂等；`stopped = true`，`started = false`。
2. 清空输出点；settle 当前/队列中的所有 send 为 false。
3. `client.disconnect()`（try/catch）；SDK 会置 `userDisconnect`，不再自动重连。
4. 不 await 后台 connectLoop；如果它还在 sleep，醒来看到 stopped 直接退出。
5. 返回后 listener 的 stopped 检查保证不再调用 `imi_core_input`。
6. 不碰 DSH 会话/窗口状态。

### 6.4 SDK 重连范围

| 场景 | SDK 行为 | dsh-imi 处理 |
|---|---|---|
| 初始 `connect()` 失败 | 不自动重试 | 自己的 connectLoop，固定 `reconnectMs`（建议 5000ms） |
| 已连接后 socket close | `autoReconnect` 默认 true，1 秒后重新 `connect()`，重新换 endpoint、重新订阅 | 交给 SDK；不重复注册 listener |
| `stop()` 主动断开 | `userDisconnect=true`，不重连 | 期望行为 |
| keepAlive 心跳失败 | `terminate()` → close → 自动重连 | 打开 `keepAlive: true` |
| 连接成功但服务端未 REGISTERED | `connected` 可能已 true、`registered` 仍 false | 不作为门禁；回调能到就处理 |

## 7. 与 dsh-imi backend 合同逐项映射

| 合同项 | dsh-imi dingtalk 首版实现 |
|---|---|
| 导出 | `src/index.mjs` 只导出 `imi_backend_start/stop/send`；测试常量从各自模块导入 |
| `start(config, context)` | 先校验 `context.logger`（固定错误文案）；解析配置/凭据；懒加载 SDK；注册 topic；后台 connect；网络失败不抛 |
| start 配置错误 | 缺 env、非法 allowedUsers、非法超时、`outboundQuote=last-input`（不支持）直接抛，让插件加载失败 |
| start 非阻塞 | 只 await SDK import/客户端创建；连接在后台，不 await ready |
| `stop()` | 幂等；settle 队列 false；disconnect；清输出点；返回后不再调 core |
| `send(text)` | 返回 Promise<boolean>；无输出点/未 start/已 stop/空文本 → false；并发安全 |
| 顺序 | 内部 FIFO 单消费者；逻辑消息分段连续；物理气泡顺序 = 调用顺序 |
| 分段 | 4000 UTF-16 单元，无损；footer 所在最后一行尽量整体保留 |
| 失败 | 超时/网络/业务拒绝 → false，不抛；一次逻辑消息可能已发部分分段 |
| 入站一次调用 | 一条用户气泡只调一次 `imi_core_input`；多行/引用仍一次 |
| 私聊 | `conversationType === "1"` 的文本全部接受（自消息/空文本除外） |
| 群聊 @ | `conversationType === "2"` 且 `isInAtList === true`；不扫描正文 |
| allowedUsers | 字符串白名单，匹配 `senderStaffId ?? senderId`；空 = 不限制 |
| 剔除 @bot | 群聊删除一个开头 mention token；引用内不删；已知偏差见 4.4 |
| 引用 | `text.repliedMsg` 文本 → 每行 `> ` 块，可截断；无文本则省略 |
| 输出点 | 入站校验通过、调用 core 前更新为 `sessionWebhook`；发送不改；不持久化 |
| 空/附件/自己/系统 | 全部丢弃，不调 core |
| 发送内容 | 纯文本，不渲染 Markdown、不@、不引用出站 |
| 日志 | `[dsh-imi:backend:dingtalk]` 前缀；不打印 secret/token/webhook query/正文 |
| 零 DSH import | 只相对 import `../../../src/port.mjs` |
| 依赖注入 | `loadStreamSdk`、`api`（fetch/timeout 可注入）、`now/sleep` 均可注入；测试不 import SDK |
| 首版不做 | AI Card、流式编辑、媒体、主动 robot API、卡片回调、reaction/typing、多 bot 管理 |

## 8. 配置建议与 lead 集成项

### 8.1 配置键

| 键 | 默认 | 说明 |
|---|---|---|
| `clientIdEnv` | `DSH_IMI_DINGTALK_CLIENT_ID` | 读取 clientId 的环境变量名 |
| `clientSecretEnv` | `DSH_IMI_DINGTALK_CLIENT_SECRET` | 读取 clientSecret 的环境变量名 |
| `allowedUsers` | `[]` | sender id 字符串数组；空 = 不限制 |
| `outboundQuote` | `none` | 首版只接受 `none`；`last-input` 暂不支持（被动回复没有原生引用字段），明确报错好过静默忽略 |
| `sendTimeoutMs` | `30000` | 一条逻辑消息从入队到完成的总预算 |
| `requestTimeoutMs` | `15000` | 单次 HTTP（token/webhook）请求超时 |
| `connectTimeoutMs` | `15000` | 初始 Stream 握手超时 |
| `reconnectMs` | `5000` | 初始连接失败后的重试间隔 |

硬编码：文本上限 4000 UTF-16 单元；seen 去重上限 1000；不提供 stateFile。

### 8.2 lead 需要添加的依赖/注册项

1. `package.json` dependencies 增加：`"dingtalk-stream": "2.1.4"`（与参考实现同版本）。
2. `src/backends.mjs` 的 `BACKENDS` 增加：
   `dingtalk: new URL('../backends/dingtalk/src/index.mjs', import.meta.url)`。
3. 根 `package.json` keywords/文档 backend 列表加 `dingtalk`（可选）。
4. `docs/README.md` / 根 `README.md` backend 表格加 dingtalk（按 lead 的集成规范）。
5. 不需要 package `exports` 变更（`files` 已用 `backends/*/src` 通配）。

## 9. 首版明确不做

- AI Card / 互动卡片（`TOPIC_CARD`、卡片实例创建/流式/更新/回调）；
- 流式输出、消息编辑、草稿；
- 图片、文件、语音、视频、富文本（`richText`）入站；纯附件消息忽略；
- 引用附件下载/预取（只拼引用里的文本）；
- 主动 robot API（`groupMessages/send`、`oToMessages/batchSend`）；
- reaction / typing / 已读 / 撤回 / 删除；
- 多 bot 管理、扫码注册、凭据存储（参考实现的 controller/config-store 全部不做）；
- 原生命令菜单、@all、群管理、@其他用户；
- 出站引用（`last-input`）；
- 持久化去重、webhook 刷新、断线期间的待发送缓存；
- 任何 DSH 会话/命令/审批语义。

## 10. 测试建议（实现阶段）

不访问网络、不 import `dingtalk-stream`、不绑定全局 core port：

- **config**：env 缺失/空值、默认 env 名、改名、非法 allowedUsers、非法超时、
  `outboundQuote` 非法值、secret 不出现在错误中。
- **inbound**：
  - `data` 字符串/对象/坏 JSON；
  - 私聊全部接受；群聊 `isInAtList=false` 拒绝、true 接受；
  - `conversationType` 字符串/数字；
  - `senderStaffId`/`senderId` fallback；allowedUsers 命中/拒绝/空；
  - 自消息（chatbotUserId）过滤；非 text/空文本/纯附件；
  - @bot 剔除（开头、多个 @、无 mention、引用内不剔）；
  - `repliedMsg` text/richText/附件-only/缺失；每行 `> `；
  - 重复 `msgId` 只一次。
- **segment**：4000 边界、长中文、代理对、CRLF、单行超长、footer 尾行。
- **runtime**：
  - start 缺 logger；配置错误；SDK 缺依赖；
  - `registerCallbackListener` 在 `connect` 前；
  - ACK 在 core 之前；ACK 失败不崩溃；stop 后回调不 ACK/不调 core；
  - 输出点移动；无输出点 send=false；webhook 过期 send=false；
  - 并发 send 顺序、分段连续、单消费者 FIFO；
  - token 缓存/401 清缓存；超时/网络失败 false；
  - stop 幂等、未完成 send false。
- **index**：三个导出；start 缺 logger；stop before start；send before start false。

测试替身建议：`createFakeStreamClient()` 暴露 `registerCallbackListener`（保存
listener）、`connect`、`disconnect`、`socketCallBackResponse`、`connected`/`socket`；
`fakeFetch` 处理 token + webhook；`fakeClock` 控制 deadline。测试命令：

```sh
node --test backends/dingtalk/tests/*.test.mjs
```

## 11. 风险

| # | 风险 | 影响 | 首版缓解 |
|---|---|---|---|
| R1 | `sessionWebhook` 过期 | 长 turn 最终回复失败 | 入站/发送前检查 `sessionWebhookExpiredTime`；过期直接 false；README 明示；后续再用主动 API |
| R2 | 群聊正文可能带 `@bot`，且没有稳定机器人显示名 | 可能漏删/误删 mention | 只删开头一个 `@token`；真机确认；必要时加 `botName` 配置 |
| R3 | `repliedMsg` 是 undocumented 字段，形态可能变化 | 引用丢失或拼错 | 全可选链、仅文本、无文本就省略；用真机样本补测试夹具 |
| R4 | `senderStaffId` 对外部联系人可能缺失 | allowedUsers 失效或误判 | fallback `senderId`；文档说明白名单匹配两个字段 |
| R5 | 官方文本上限/限流/错误码未确认 | 超长被拒或高频被限 | 4000 字符保守分段；串行发送；失败 false 不重试；真机压测 |
| R6 | `connect()` 早于 OPEN resolve，初始失败不重连 | 误判就绪/启动后短时间不可用 | 不等待 ready；后台 connectLoop；keepAlive + autoReconnect |
| R7 | ACK 丢失导致服务端重推 | 重复 core 输入 | ACK 先做；内存 `msgId` 去重；进程重启窗口接受重复 |
| R8 | @all 可能让 `isInAtList=true` | 机器人响应 @all | 真机确认；如需要，后续检查 `atUsers`/文本；首版记录 |
| R9 | 无 webhook 的消息被丢弃（dsh-imi 取舍） | 用户消息无响应 | 正常回调都有 webhook；异常包记 warn；不阻塞正常场景 |
| R10 | 单进程单 bot、无状态持久化 | 多 bot 需多进程；重启丢去重 | 合同即如此；文档说明 |
| R11 | 日志泄露 webhook/token | 安全问题 | 永不打印完整 URL/secret/token；错误只带 code/status |
| R12 | 被动回复无原生引用/无 @发送者 | 群聊回复不一定提醒提问者 | 首版纯文本；不额外 @，避免噪音；后续可选 |

## 12. 未决问题（需真机/官方文档确认）

1. **群聊 `text.content` 是否包含机器人 mention**？格式是 `@昵称` 还是其他分隔符？
   mention 是否总在开头？多个 @ 的顺序？这决定 4.4 的剔除策略是否需要 `botName`。
2. **`isInAtList` 在 @all 时的值**；以及是否存在机器人被 @ 但字段缺失的兼容情况。
3. **`sessionWebhookExpiredTime` 的实际 TTL**（小时/分钟）、是否可刷新、过期后的
   错误码/响应体。
4. **官方文本长度上限**（字符 vs UTF-8 字节，是否 20000 字节）与超长错误码；
   4000 字符是否始终安全。
5. **官方限流配额**：单聊/群聊每分钟条数、并发限制、429/Throttling 的具体 code。
6. **主动 API 的 `robotCode`**：用 `clientId` 还是回调 `message.robotCode`？
   私聊 `userIds` 是否就是 `senderStaffId`？群 `openConversationId` 是否就是
   `conversationId`？目标是否长期稳定？
7. **外部联系人/非本组织用户**的 sender 字段：是否只有 `senderId`？`senderId` 是否
   稳定可做白名单？
8. **ACK body** 是否必须为 `{success:true}`，还是任意 JSON 均可；服务端重推的准确
   超时（SDK 注释说约 60s）。
9. **`connect()` 成功后未 REGISTERED 时能否收回调**；SDK 版本升级后行为是否变化。
10. **是否需要持久化去重**：真机重启窗口内是否观察到重复投递。
11. **`outboundQuote=last-input`** 是否值得用文本前缀模拟；首版选择不做。
12. **图片/文件/richText** 的文本提取是否要在后续版本支持（首版明确不做）。

## 13. 真机联调前置条件

1. 钉钉管理员权限：创建/发布企业内部应用、添加机器人能力。
2. 应用凭证：Client ID / Client Secret；机器人消息接收方式选 **Stream 模式**。
3. 应用发布/版本生效；机器人可见范围包含测试成员；把机器人拉进测试群。
4. 运行环境可出站访问：
   - `https://api.dingtalk.com`（gateway、access token）；
   - 钉钉返回的 WSS endpoint（通常 `wss://` 443）；
   - `https://oapi.dingtalk.com`（sessionWebhook）。
5. 本机导出 `DSH_IMI_DINGTALK_CLIENT_ID` / `DSH_IMI_DINGTALK_CLIENT_SECRET`，
   用测试 profile 启动 `dsh --profile ...`。
6. 验证矩阵：
   - 私聊发文本 → 收到回复；
   - 群里 @bot 发文本 → 收到回复；不 @ 不发；
   - 引用一条文本再提问 → 模型能看到 `> ` 引用块；
   - 长文本（>4000 字符）→ 多条物理气泡顺序正确；
   - allowedUsers 外的人发消息 → 无响应；
   - 等待超过 webhook TTL 再触发长任务 → 观察失败气泡/日志（验证 R1）；
   - 群聊正文带/不带 @ 的两种客户端行为（验证 R2）；
   - 断网/恢复 → SDK 自动重连（看日志）；
   - `stop`/Ctrl-C → 不再处理回调、未完成 send false。
7. 采集一份脱敏的真实回调 JSON（尤其是 `text.content`、`isInAtList`、`atUsers`、
   `repliedMsg`）补进测试夹具；不要提交真实 clientSecret/session ticket。

## 14. 证据

### 14.1 参考实现（只读）

参考仓库 commit `9642128`。

| 文件:行号 | 内容 |
|---|---|
| `src/channels/dingtalk/dingtalk-runtime.mjs:97-110` | 懒加载 `dingtalk-stream`，`DWClient` 选项（`autoReconnect:false`、`keepAlive:true`、`debug:false`），`TOPIC_ROBOT` |
| `dingtalk-runtime.mjs:32-34`、`:57-95` | 就绪判定（`connected`/`socket.readyState`）、握手超时/轮询 |
| `dingtalk-runtime.mjs:223-383` | start：创建 bridge、注册 listener、连接、监控 |
| `dingtalk-runtime.mjs:294-303` | 机器人 topic listener：先 `socketCallBackResponse(..., {success:true})` 再异步处理 |
| `dingtalk-runtime.mjs:318-321` | `data` 字符串/对象兼容、JSON 解析 |
| `dingtalk-runtime.mjs:385-414` | stop：abort、清 monitor、`disconnect()`、等待回调/桥接 |
| `dingtalk-runtime.mjs:446-484` | 主动发送 target 形状（`robotCode`、userId/openConversationId） |
| `dingtalk-api.mjs:140-146` | `normalizeDingtalkSessionWebhook` |
| `dingtalk-api.mjs:120-138` | 可信 URL：https、`dingtalk.com` 子域、443、无凭据 |
| `dingtalk-api.mjs:148-164` | `splitDingtalkText`（4000，按行，trim/去开头换行） |
| `dingtalk-api.mjs:184-245` | `requestJson`：redirect error、timeout、HTTP/业务错误分类 |
| `dingtalk-api.mjs:441-469` | access token 获取、缓存 `expireIn-60`、并发合并 |
| `dingtalk-api.mjs:1057-1078` | 被动 `sendText`：webhook + token header + `{msgtype,text}` + errcode 检查 |
| `dingtalk-api.mjs:1080-1131` | 主动 `sendRobotText`：group/oTo 路径、`robotCode`、`msgKey/msgParam`、目标字段 |
| `dingtalk-bridge.mjs:183-185` | `senderStaffId ?? senderId` |
| `dingtalk-bridge.mjs:234-316` | `repliedMsg` 快照字段与文本提取 |
| `dingtalk-bridge.mjs:355-410` | `dingtalkInboundMessage`：text/richtext/附件/引用归一化 |
| `dingtalk-bridge.mjs:412-442` | conversation key、卡片/文件 target（群 `openConversationId`、私聊 userId） |
| `dingtalk-bridge.mjs:613-663` | `accept`：`msgId`/sender 校验、`hasSeen`、conversationType、`isInAtList`、webhook 校验 |
| `dingtalk-bridge.mjs:1905-1921` | `#send`：4000 分段、逐段 `sendText`、群聊 `atUserIds:[sender]` |
| `config-store.mjs:64-76`、`:109-124` | 参考实现 bot/secretRef 凭据存储（dsh-imi 不采用） |

### 14.2 参考测试

| 文件:行号 | 覆盖点 |
|---|---|
| `test/channels/dingtalk/dingtalk-runtime.test.mjs:150-242` | 一个 DWClient；先注册再 connect；ACK 先于 core/发送；stop disconnect |
| `dingtalk-runtime.test.mjs:425-514` | OPEN 但 `registered=false`；connect resolve 后 socket 未 OPEN 不应 ready；迟到连接 disconnect；stop 后回调不 ACK |
| `test/channels/dingtalk/dingtalk-bridge.test.mjs:64-93` | `repliedMsg` 字段映射（richText/picture/作者） |
| `dingtalk-bridge.test.mjs:135-166` | 引用上下文进入 prompt，但引用里的 `/new` 不执行 |
| `dingtalk-bridge.test.mjs:1516-1559` | 群未 @/不安全 webhook 忽略；重复 `msgId` 只处理一次 |
| `dingtalk-bridge.test.mjs:1703-1771` | 发送者可见范围；群聊必须显式 @ |
| `dingtalk-bridge.test.mjs:3080-3108` | 群聊回复每个分段都带 `atUserIds:[sender]`（dsh-imi 首版不做） |
| `test/channels/dingtalk/dingtalk-api.test.mjs:84-155` | token endpoint、缓存、header、`{msgtype,text}` body、redirect error |
| `dingtalk-api.test.mjs:156-218` | 主动 group/oTo 路径和 body；`Forbidden.AccessDenied` |
| `dingtalk-api.test.mjs:800-817` | sessionWebhook URL 白名单（HTTPS/钉钉域/443/无凭据） |
| `dingtalk-api.test.mjs:1199-1205` | 4000 分段按行、不超长 |

### 14.3 SDK 与平台文档（外部、锁版本）

- `dingtalk-stream@2.1.4` 包元数据与类型：
  <https://unpkg.com/dingtalk-stream@2.1.4/package.json>、
  <https://unpkg.com/dingtalk-stream@2.1.4/dist/client.d.ts>；
  `TOPIC_ROBOT`/`TOPIC_CARD` 常量：
  <https://unpkg.com/dingtalk-stream@2.1.4/dist/constants.d.ts>。
- SDK 客户端实现（`connect/getEndpoint/onCallback/socketCallBackResponse/autoReconnect`）：
  <https://unpkg.com/dingtalk-stream@2.1.4/dist/client.mjs>。
- 官方示例（注册 `TOPIC_ROBOT`、回 sessionWebhook、`socketCallBackResponse`）：
  <https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/main/example/index.ts>。
- SDK README（Stream 模式、ClientID/ClientSecret、机器人配置）：
  <https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs#readme>。
- 官方文档入口（页面为 JS 渲染，本轮无法直接抓取正文）：
  <https://open.dingtalk.com/document/orgapp/robot-message-type-text>。

### 14.4 二手实现/方案证据

| 文件/URL | 内容 |
|---|---|
| `dsh-im/docs/方案/渠道原生能力建设方案.md:786` | 钉钉当前输入基线：文字、Picture、RichText、普通文件；文字闭环 |
| 同文件 `:947` | 后续切片先恢复钉钉平台 `recognition`（语音），首版不涉及 |
| `dsh-im/docs/方案/Issue-65-84-botId-targetId稳定主动投递方案.md:41` | `sessionWebhook` 有效期/上下文有限，不适合长期主动投递 |
| 同文件 `:419` | 主动投递用 `groupMessages/send` / `oToMessages/batchSend`，`robotCode`、`userIds`/`openConversationId` |
| `dsh-im/docs/方案/Issue-211-钉钉群聊与私聊引用附件修复方案.md:210` | 真机确认 `repliedMsg.content` 的 `downloadCode`/`fileName`/richText 形态 |
| 同文件 `:214` | 真机群聊是「原生 @机器人 + 引用」场景 |
| QwenPaw `plugins/channel/dingtalk/qwenpaw_channel_dingtalk/handler.py:481` | 第三方也以 `isInAtList` 判断群 @ |
| StaffDeck `backend/app/channels/adapters/dingtalk.py:163-173` | 第三方观察到正文可能带 @ token，删除开头一个 `@非空白串` |

### 14.5 dsh-imi 本仓模板

- `backends/telegram/src/{index,config,runtime,inbound,segment,api,state}.mjs`：
  三导出装配、配置校验、FIFO/分段/失败语义、引用拼装的直接模板。
- `backends/feishu/src/sdk.mjs`、`backends/feishu/src/runtime.mjs:278-340`：
  平台 SDK 懒加载 + `loadSdk` 注入 + start/stop 生命周期的模板。
- `backends/telegram/docs/protocol.md`：协议调研文档的结构模板。
- `docs/design/backend-contract.md` §3/§4/§5/§6/§7/§9：过滤、引用、输出点、发送、
  配置、生命周期的硬约束。

### 14.6 参考实现 vs dsh-imi 取舍

| 点 | dsh-im 参考实现 | dsh-imi 首版 |
|---|---|---|
| 接入 | Stream + AI Card + 文件/图片 | 仅 Stream + 纯文本 |
| 凭据 | 多 bot、凭据存储、secretRef | 单 bot、仅环境变量 |
| 授权 | approvedSenders/可见范围、审批交互 | 简单 `allowedUsers` 白名单 |
| 群 @ | `isInAtList` | 同 |
| 剔除 @bot | 不剔除 | 开头一个 mention token 启发式剔除 |
| 引用 | 富文本/附件/卡片，异步加载 | 仅 `repliedMsg` 文本，`> ` 块 |
| 回复 | AI Card 流式 / 文本 / 文件 / reaction | 仅 sessionWebhook 文本 |
| webhook 失效 | 主动 robot API 兜底 | 直接 false，README 明示 |
| 去重 | state store 持久化 | 内存 LRU 1000 |
| 连接监控 | 15s 握手 + 25ms 轮询 + 1s monitor + 状态面板 | 后台 connectLoop + SDK autoReconnect，无状态轮询 |
| 输出点 | Harness session + 稳定 target | 最后一条有效入站的 webhook，不持久化 |
| 命令/审批 | 本地命令、卡片审批、会话管理 | 全部交给 dsh-imi core，backend 不解析 |
