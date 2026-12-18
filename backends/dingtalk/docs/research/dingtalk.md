# 钉钉企业内部应用机器人接入调研（Stream Mode）

> 调研日期：2026-12-17。只做调研，不改代码。每条事实都标注来源编号，编号对应的出处见文末「引用清单」。
> 查不到或来源互相矛盾的，明确写「未确认」，不做猜测。
> 调研时仓库里的 `backends/dingtalk/docs/protocol.md`、`backends/dingtalk/docs/README.md` 只作线索，下文每条结论都回到了第 1 节列出的来源核实。这两份是调研时的旧文档（旧实现的文档），在按新设计重写 backend 时现已删除；现行的文档是同一 backend 目录下的 `backends/dingtalk/README.md`（面向用户）以及 `backends/dingtalk/docs/design/` 下的设计文档（`dingtalk.md`）。

## 1. 来源与版本

### 1.1 仓库来源（本地只读克隆）

| 简称 | 仓库 | commit | 用到的路径 |
|---|---|---|---|
| `deepseek-harness` | DeepSeek Harness 官方仓库 `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | `packages/connector/dingtalk`（README 与源码） |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | `src/channels/dingtalk`、`package.json`、`package-lock.json`、`test/channels/dingtalk` |

### 1.2 网页来源

钉钉开放平台的文档页是前端渲染的，直接抓取只能拿到标题，所以网页来源都经 `r.jina.ai` 阅读器抓取；下文与引用清单里写的是**正式 URL**，访问日期均为 2026-12-17。另外用到了钉钉官方 GitHub 上的 SDK 源码与 README。

### 1.3 首先要澄清的一点：官方 DSH 连接器不是 Stream 机器人

`packages/connector/dingtalk`（包名 `@deepseek-ai/dsh-dingtalk`）**没有实现任何一种机器人接入**——既不是 Stream Mode，也不是 HTTP 回调。它是对钉钉官方命令行工具 `dws`（DingTalk Workspace CLI）的封装：从一个固定版本的 release 下载 `dws` 可执行文件和官方技能包，把 `dws` 的绝对路径告诉模型，并注册一个 `dingtalk` skill 作为技能索引；账号登录走 `dws auth login` 等命令 [S1][S2]。源码 `src/index.ts` 只做两件事：向 `ctx.cliAccounts` 注册 CLI 账号、挂载一个文件系统 skill 提供方；没有任何 WebSocket、HTTP 回调或消息收发代码 [S3]。账号操作就是三条命令：`auth login --no-browser --format json`、`auth status --format json`、`auth logout --profile <corpId>:<userId>` [S4]。固定的 release 是 `dws` 1.0.71 [S5]。

它的 skill 索引里列出了 `dingtalk-chat`（「群聊与消息的收发和搜索、建群和群管理、机器人和 Webhook……」）和 `dingtalk-event`（「……事件的长连接监听」）两个子指南 [S6]，但这些子指南的内容是运行时从 release 下载的，不在仓库里，**`dws` 是否真的支持 Stream 机器人收消息，未确认**。因此本调研关于 Stream Mode 的事实全部来自 `dsh-im` 的实现和钉钉官方文档。

顺带说明：`dsh-im` 仓库里还有一套 `device-auth.mjs` 的扫码注册流程，其 `REGISTRATION_SOURCE` 常量就是 `DING_DWS_CLAW`，命名与 `dws` 工具链一致；但这只是代码常量，不能据此认为两者行为一致 [S14]。

旧版文档地址 `https://open.dingtalk.com/document/orgapp/stream-mode-overview` 和 `.../orgapp/robot-send-message-type` 现在都显示「当前文档已失效」[S37]；`.../orgapp/receive-message` 会跳转到新地址 [S20]。

## 2. 连接与收发消息

### 2.1 接入方式：Stream Mode 是什么

- 机器人接收消息有两种模式：**Stream 模式**和 **HTTP 模式**，官方文档把 Stream 标为「推荐」[S19]。Stream 不需要公网回调地址；HTTP 模式才需要填写「一个公网可访问的本企业 HTTPS 服务地址」[S21]。
- 机器人回调的 topic 是固定值 `/v1.0/im/bot/messages/get` [S19][S26]；互动卡片回调 topic 是 `/v1.0/card/instances/callback` [S26]。SDK 也以常量 `TOPIC_ROBOT`、`TOPIC_CARD` 导出这两个值 [S34]；`dsh-im` 另外自己定义了 `DINGTALK_CARD_TOPIC = '/v1.0/card/instances/callback'` [S12]。
- 凭据是企业内部应用的 Client ID / Client Secret；官方注明「Client ID 对应旧版应用的 AppKey/SuiteKey，Client Secret 对应旧版应用的 AppSecret/SuiteSecret」[S26]。
- 官方常见问题：「企业内部应用：一个企业仅需配置一个 Stream 客户端即可」，但一个程序里可以启动多个事件监听 [S26]。运行环境需要「拥有访问公网的运行环境」[S26]。

### 2.2 Stream 连接的建立过程（协议）

以下来自钉钉官方 Node.js SDK `dingtalk-stream` 的源码（`dsh-im` 固定的 v2.1.4 标签）[S33]：

1. **换取网关地址**：`POST https://api.dingtalk.com/v1.0/gateway/connections/open`，请求体为 `{ clientId, clientSecret, ua, subscriptions }`，响应里取 `endpoint` 和 `ticket`（常量 `GATEWAY_URL` 定义在 SDK 的 `constants.ts`）[S33][S34]。
2. **建立 WebSocket**：连接 `${endpoint}?ticket=${ticket}` [S33]。
3. **订阅在连接时一次性上报**：`registerCallbackListener(topic, cb)` 只是把 `{ type: 'CALLBACK', topic }` 推进 `config.subscriptions`，随第 1 步一起发给网关，所以必须在 `connect()` 之前注册 [S33]。`dsh-im` 正是在 `connect()` 之前注册了卡片 topic 和机器人 topic 两个监听 [S9]。
4. **`connect()` 的返回时机**：v2.1.4 里 `connect()` 就是 `await getEndpoint(); await _connect();`，而 `_connect()` 构造 `WebSocket` 后立即 `resolve()`，**不等 socket open**；`connected = true` 是在 `open` 事件里才置位的 [S33]。`dsh-im` 因此在 `connect()` 之后继续轮询 `client.connected === true || socket.readyState === 1`，默认握手超时 15 秒 [S9]。
5. **下行帧格式**：SDK 把每帧解析为 `{ specVersion, type, headers: { appId, connectionId, contentType, messageId, time, topic, ... }, data }`，按 `type` 分发：`SYSTEM`、`EVENT`、`CALLBACK`；`CALLBACK` 帧 emit 到以 `headers.topic` 为名的事件上 [S33]。`dsh-im` 兼容 `response.data` 是 JSON 字符串或对象两种形态 [S9]。

### 2.3 心跳与重连

- 客户端心跳：`keepAlive: true` 时每 `8000` 毫秒发一次 WebSocket ping；一个周期内没收到 pong 就 `socket.terminate()` [S33]。
- 服务端 SYSTEM 帧 topic：`CONNECTED`、`REGISTERED`、`disconnect`、`KEEPALIVE`、`ping`；收到 `ping` 要回 `{"code":200,"headers":<原 headers>,"message":"OK","data":<原 data>}` [S33]。
- v2.1.4 的 `autoReconnect` 默认开启：socket close 后 1000 毫秒重连 [S33]。`dsh-im` 关闭了它（`autoReconnect: false`），改为自己每 1 秒检查一次连接状态并标记 `reconnecting` [S9]。
- 官方文档「配置 Stream 推送」页面写明，服务端开发完成后要在开发者后台点「已完成接入，验证连接通道」再保存 [S25]；这一步在文档里是针对「事件订阅」的，机器人 Stream 模式是否也需要手动验证，文档没有单独说明，**未确认**。

### 2.4 收到机器人消息回调

**回调确认（ACK）**：SDK 不自动确认 CALLBACK 帧，业务代码要调用 `client.socketCallBackResponse(messageId, result)`，它发送 `{code:200, headers:{contentType:'application/json', messageId}, message:'OK', data: JSON.stringify({response: result})}`；SDK 源码注释写明「如果消息长时间未响应会在一定时间内(60s)重试推消息」[S33]。这个 60 秒只来自 SDK 注释，官方文档页没有写明，**未确认**。`dsh-im` 的做法是收到回调后立即 `socketCallBackResponse(messageId, { success: true })`，再异步解析处理 [S9]。

**消息体字段**（官方「机器人接收消息」页，以群聊 @ 机器人为例）[S19][S20]：

| 字段 | 类型 | 含义 |
|---|---|---|
| `msgId` | String | 加密的消息 ID。官方标注「暂无使用场景，可忽略」[S19]；`dsh-im` 用它做去重 [S11] |
| `conversationType` | String | `1` 单聊，`2` 群聊 |
| `conversationId` | String | 会话 ID；`dsh-im` 在群聊里直接把它当作主动发送接口的 `openConversationId` 使用 [S11] |
| `conversationTitle` | String | 仅群聊有的会话标题 |
| `isInAtList` | Boolean | 是否在 @ 列表中 |
| `atUsers` | Array | 被 @ 人的信息：`dingtalkId`（加密 id）、`staffId`（被 @ 用户 userId，外部群的外部用户为空）、`unionId` [S20] |
| `senderStaffId` | String | 企业内部群中 @ 该机器人的成员 userId；发送人不是机器人所在企业成员时为空；**机器人发布上线后才返回** [S20] |
| `senderId` | String | 加密的发送者 ID。官方建议「使用 senderStaffId，为发送者 userId 值」[S19] |
| `senderNick` | String | 发送者昵称 |
| `senderCorpId` / `senderUnionId` | String | 发送者企业 corpId / unionId |
| `chatbotCorpId` / `chatbotUserId` | String | 机器人所在企业 corpId / 加密的机器人 ID |
| `isAdmin` | Boolean | 是否管理员；机器人发布上线后才返回 [S20] |
| `sessionWebhook` | String | 当前会话的 Webhook 地址，样例形如 `https://oapi.dingtalk.com/robot/sendBySession?session=...` [S19] |
| `sessionWebhookExpiredTime` | Long | Webhook 地址过期时间（毫秒时间戳） |
| `createAt` | Long | 消息时间戳，毫秒 |
| `robotCode` | String | 机器人编码；自定义机器人没有此字段 [S20] |
| `msgtype` | String | `text` / `richText` / `picture` / `audio` / `video` / `file` |
| `text.content` | String | 仅 `msgtype=text` 时存在 |
| `content.downloadCode` | String | 图片/文件/语音/视频的下载码，用于换取临时下载链接 [S20] |

**群聊与私聊的区分**：看 `conversationType`（`"1"` 私聊、`"2"` 群聊）。`dsh-im` 同时兼容字符串和数字两种取值 [S9]。

**@ 提及的判定**：官方字段只有 `isInAtList`（是否在 @ 列表中）和 `atUsers`（被 @ 人列表）。`dsh-im` 判定「这条消息是发给机器人的」条件是：私聊一律算；群聊要求 `isInAtList === true` [S11]。注意官方 Stream 模式样例里 `atUsers` 只有 `dingtalkId`，而 HTTP 模式样例里同时有 `dingtalkId` 和 `staffId` [S19]，两种模式下 `atUsers[].staffId` 是否都存在，**未确认**；判定 @ 机器人应以 `isInAtList` 为准，不要依赖 `atUsers`。

**引用/回复相关字段**：官方文档的接收消息字段表里**没有**引用回复的字段。`dsh-im` 依赖两个运行时字段：`text.isReplyMsg === true` 表示引用回复，`text.repliedMsg` 是被引用消息的快照（含 `msgType`、`content`（可能是 JSON 字符串）、`msgId`、`senderId`、`senderNick`、`createdAt`）[S11]。这两个字段只见于代码，官方文档未记载，**未确认**。

### 2.5 发送文本消息

**方式 A：被动回复，走 `sessionWebhook`**。官方说明：「通过机器人接收消息中 sessionWebhook 字段，进行消息发送」，并把它列为 Webhook 发送方式的一种 [S27]。消息体用 `msgtype` 区分类型，文本为 `text`，`@` 能力通过 `atMobiles`、`atUserIds`、`isAtAll` 字段实现 [S20]。`dsh-im` 的实际请求是：

```http
POST <sessionWebhook>
Content-Type: application/json
x-acs-dingtalk-access-token: <accessToken>

{"msgtype":"text","text":{"content":"..."},"at":{"atUserIds":["<senderStaffId>"]}}
```

即 POST 到回调带来的 `sessionWebhook`，群聊时附带 `at.atUserIds` 为发送者，私聊不带 `at` [S10][S11]。`dsh-im` 还要求该 URL 必须是 `https`、主机为 `dingtalk.com` 或其子域、无用户名密码、端口为空或 443，并去掉 hash [S10]。

**时效**：`sessionWebhook` 的有效期由回调里的 `sessionWebhookExpiredTime` 给出 [S19]。官方样例中 `sessionWebhookExpiredTime - createAt` 约为 90 分钟，但这是从样例数字推算的，文档没有明示时长，实现时应以字段值为准。

**URL 形态**：官方样例的地址是 `https://oapi.dingtalk.com/robot/sendBySession?session=...` [S19]，而 `dsh-im` 的测试夹具用的是 `https://oapi.dingtalk.com/robot/reply?ticket=...` [S18]。两者主机相同、路径不同，说明路径不是固定的，校验时只应校验协议和主机（`dsh-im` 正是只校验 `https` + `dingtalk.com` 域）[S10]，不要写死路径。

**是否必须带 access token**：`dsh-im` 调用 `sessionWebhook` 时带了 `x-acs-dingtalk-access-token` 头 [S10]；钉钉官方 Python SDK 的 `reply_text` 调用同一个地址时**没有**带任何 token 头，只带 `Content-Type` 和 `Accept` [S35]。官方文档页的代码示例是折叠的，没能抓到原文。两边做法不一致，**未确认**哪种是必需的。

**方式 B：主动发送，走服务端 API**。官方列出三个接口：「机器人发送群聊消息」、「批量发送人与机器人会话中机器人消息」、「人与人会话中机器人发送普通消息」，并注明这三个接口「暂不支持 @ 功能」[S27]。接口方式发送消息需要 access token，权限要求为「企业内机器人发消息权限」[S29]。`dsh-im` 用到的两个端点 [S10]：

- 群聊：`POST https://api.dingtalk.com/v1.0/robot/groupMessages/send`，请求体含 `robotCode`、`msgKey`、`msgParam`、`openConversationId`（端点与字段来自代码；官方该接口页只抓到了错误码表 [S28]）。
- 单聊：`POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend`，请求体 `robotCode`（必须使用企业内部应用机器人的 robotCode）、`userIds`（每次最多 20 个）、`msgKey`、`msgParam`；响应含 `processQueryKey`、`invalidStaffIdList`、`flowControlledStaffIdList`（被限流的 userId 列表）[S29]。

文本消息的模板：`msgKey` 为 `sampleText`，`msgParam` 为 JSON 字符串 `{"content":"..."}` [S20]。`dsh-im` 把 `clientId` 直接当作 `robotCode` 使用 [S9]；官方 FAQ 只说 robotCode 在「机器人在保存发布完成后」可以在开发者后台查看 [S31]，没有明说它等于 Client ID，**未确认**。

**access token**：`dsh-im` 调用 `POST https://api.dingtalk.com/v1.0/oauth2/accessToken`，请求体 `{ appKey, appSecret }`，响应取 `accessToken` 和 `expireIn`（秒），提前 60 秒刷新，`expireIn` 缺失时按 7200 秒处理；请求头为 `x-acs-dingtalk-access-token` [S10]。该接口的官方页面本次没有抓取，数字来自代码默认值。SDK v2.1.4 自带的 `getAccessToken()` 用的是旧版 `GET https://oapi.dingtalk.com/gettoken?appkey=...&appsecret=...` [S33][S34]。

**`sessionWebhook` 被拒绝后的降级**：`dsh-im` 在 `sessionWebhook` 返回业务拒绝或 4xx（408 除外）时，改用方式 B 的 `sendRobotText` 重发同一段内容；超时和网络错误不降级，以免重复发送 [S11]。

### 2.6 单条消息的长度上限

**未确认**。官方两个发送接口的错误码表都只有 `invalidParameter.msgParam.tooLong`「消息内容太长」，没有给出数字 [S28][S29]。`dsh-im` 自己按 4000 个 UTF-16 单元分段（优先在换行处切，不拆代理对）[S10]；主动发送 Markdown 时按 1000 字符分段 [S10]。这两个数字都是代码里的保守值，不是钉钉的官方上限。

### 2.7 官方 SDK

- Node.js：npm 包名 `dingtalk-stream`，仓库 `open-dingtalk/dingtalk-stream-sdk-nodejs`，MIT [S34][S36]。`dsh-im` 固定使用 `2.1.4` [S7]；该版本的依赖是 `axios ^1.4.0`、`debug ^4.3.4`、`ws ^8.13.0` [S8]。SDK 自身对 Node 版本的要求没有查到；`dsh-im` 要求 `node >= 22.19` [S7]，那是 `dsh-im` 的要求，不是 SDK 的。
- 仓库 `main` 分支当前是 `v2.1.7-beta.1`，与 2.1.4 相比多了 `maxPendingEventHandlers` / `maxPendingCallbackHandlers` 背压参数和指数退避重连 [S34][S36]。本调研的协议细节以 v2.1.4 标签源码为准。
- 其他语言：官方文档列出了 Java（`com.dingtalk.open:app-stream-client`，JDK 1.8+）、Golang、Python SDK [S19][S26]；Python SDK 用 `pip install dingtalk-stream` 安装 [S38]。
- SDK 的 README 给出的调试步骤：创建企业内部应用并获取 Client ID / Client Secret → 在应用里「添加应用能力 - 机器人」并选择 Stream 模式发布 → 运行示例 [S36]。

## 3. 登录与注册（从零开始）

以下是官方文档给出的步骤，按先后排列：

1. **拿到开发者权限**。两种方式：管理员在钉钉管理后台「安全与权限 > 权限管理 > 子管理员 > 添加子管理员」代为配置；或者普通成员登录开发者后台时提交「子管理员的审批单」申请，审批通过后生效 [S24]。也就是说，**非管理员需要经过管理员审批**。
2. **创建企业内部应用**。登录开发者后台 →「应用开发 > 钉钉应用 > 创建应用」，填写应用名称（至少 2 字符）、应用描述（至少 4 字符）、图标；创建后进入「基础信息 > 凭证与基础信息」查看应用凭证 [S22]。
3. **添加机器人能力**。在应用详情页「应用能力 > 添加应用能力」选择机器人 [S22]；然后「应用能力 > 机器人」开启配置，填写机器人名称、图标、简介（最多 10 字）、描述（最多 200 字）、消息预览图（png/jpeg/jpg，不超过 2M），**消息接收模式选 Stream 模式**（只有 HTTP 模式才需要填「消息接收地址」），然后点「发布（保存）机器人」[S21]。
4. **发布应用**。要求操作者是「企业的管理员或具有应用管理权限的角色」、企业已完成认证；路径是「应用发布 > 版本管理与发布 > 创建新版本」，在「待发布内容」里勾选「机器人」，设置「应用可见范围」，然后「保存 > 直接发布」[S23]。FAQ 强调：企业内部应用必须完成发布，否则企业内其他成员看不到这个机器人 [S31]。
5. **把机器人加进群或直接私聊**。在钉钉客户端群「群设置 > 群管理 > 机器人」里添加 [S23]；保存机器人后也可以点「点击调试」生成一个测试群来测 @ 机器人 [S21]。每个群最多配置 10 个机器人 [S31]。

**凭据**：

- 应用凭据叫 **Client ID**（旧称 AppKey / SuiteKey）和 **Client Secret**（旧称 AppSecret / SuiteSecret），在开发者后台「凭证与基础信息」页获取 [S22][S26]。Stream 连接、access token 都用这一对凭据。
- **机器人编码 `robotCode`**：机器人保存发布完成后，在开发者后台查看 [S31]。
- **access token**：运行时用 Client ID / Secret 换取，有有效期（见 2.5），不要持久化。
- 官方文档没有说 Client ID / Client Secret 会过期，也没有提到需要定期轮换，**未确认**其有效期策略；但管理员显然可以在后台重置 Secret（文档未明说，这是推断）。

**需要开通的能力/权限**：

- 机器人能力本身（第 3 步）。
- 调用服务端 API 发消息需要「企业内机器人发消息权限」[S29]；发布应用前要「确保已申请并授权相关 API 接口权限」[S23]。
- Stream 模式不需要额外的「Stream 权限」开关，它只是机器人的一种「消息接收模式」[S21]。

**`dsh-im` 提供的另一条路：扫码注册**。`dsh-im` 实现了一个设备码式的注册流程：`POST https://oapi.dingtalk.com/app/registration/init`（请求体 `{ source: 'DING_DWS_CLAW' }`，得到 `nonce`）→ `POST /app/registration/begin`（`{ nonce }`，得到 `device_code`、`verification_uri_complete`、`expires_in`、`interval`）→ 用户在浏览器完成授权 → `POST /app/registration/poll`（`{ device_code }`），状态为 `WAITING` / `SUCCESS` / `FAIL` / `EXPIRED`，成功时直接返回 `client_id` 和 `client_secret` [S14][S15]。`dsh-im` 也允许直接手填 Client ID / Secret（`bindCredentials`）[S16]；它持久保存的 bot 配置只有 `clientId`、`secretRef`、`approvedSenders`、`streamingCard` 四个键，Secret 本身通过 `secretRef` 间接引用而不落在这个配置里 [S17]。这组 `/app/registration/*` 接口在本次查到的官方文档里没有记载，**未确认**是否为公开接口，只作为 `dsh-im` 的实现事实记录。

## 4. 回复预算

### 4.1 被动回复（`sessionWebhook`）

- **时效**：由回调里的 `sessionWebhookExpiredTime` 决定 [S19]；样例推算约 90 分钟（见 2.5，非文档明示）。
- **条数**：每个 `sessionWebhook` 能回复多少条，官方文档没有说明，**未确认**。`dsh-im` 在等待用户补充回答的交互期间，会用同一会话新到消息的 `sessionWebhook` 替换待发送的目标（`pending.updateWebhook(sessionWebhook)`），以延续回复能力 [S11]。
- **超时表现**：过期后再发送的 HTTP 状态或错误码，官方文档没有给出；`dsh-im` 把任何业务拒绝（响应里 `errcode` / `code` 非 0）或 4xx 都视为 `send-rejected`，并在有 `robotTarget` 时降级为主动发送 [S11]。

### 4.2 主动发送（服务端 API）

- **频率配额**：两个接口的错误码表里与限流相关的错误码有 `send.too.fast`「限流错误」、`send.byToken.tooFast`「用 TOKEN 发送限流错误」、`too.many.group` / `too.many.people`「发送频繁限流」[S28][S29]，但**文档没有给出每分钟/每天的具体数字，未确认**。响应体里的 `flowControlledStaffIdList` 会列出被限流的 userId [S29]，`dsh-im` 会据此判定发送被拒 [S10]。
- **可对照的数字**：自定义机器人（Webhook 机器人，不是企业内部应用机器人）的官方限制是「每个机器人每分钟最多发送 20 条消息到群里，如果超过 20 条，会限流 10 分钟」[S30]。这个数字**不能直接套用**到企业内部机器人，只能作为量级参考。
- **单聊限制**：`userIds` 每次最多 20 个 [S29]；`chatbotId.notAllow.sendOTO`「不允许主动发单聊，请检查机器人状态是否已启用」和 `robot.oto.notExist`「没有有效的机器人单聊会话」表明主动单聊受机器人状态和是否存在单聊会话的约束 [S29]。

### 4.3 总量配额（与模式无关）

- 错误码 `20001`「受调用量超量影响，当前我的消息服务已经暂停。请联系你所在的组织管理员并予以处理」：当「机器人 Webhook 和 Stream 用量超量」时出现；此时接收到的消息里没有 `text` / `content` 字段，并新增 `errorMessage`（事件订阅场景叫 `errMsg`）字段；调用量可在开发者后台查看；解决办法是「需要升级钉钉专业版或购买增购包」[S20][S26]。**具体的免费额度和增购价格，文档未给出，未确认。**

### 4.4 提升办法

官方给出的唯一办法是「升级钉钉专业版或购买增购包」[S20][S26]。没有查到按应用提额或白名单的说明。

## 5. Markdown 渲染

**钉钉是否渲染 Markdown：是，但只支持子集。**

- 接口方式（主动发送）：`msgKey` 取 `sampleMarkdown` 即发送 Markdown 类型消息 [S20]。`dsh-im` 对应的 `msgParam` 是 `{"title":"DSH","text":"..."}` [S10]；官方页面上 `sampleMarkdown` 的参数表是图片，没能抓到原文。
- Webhook 方式（含 `sessionWebhook`）：`msgtype` 固定为 `markdown`，参数有 `title`（「首屏会话透出的展示内容」）和 `text`（「Markdown 格式的消息内容」），同样支持 `atMobiles` / `atUserIds` / `isAtAll` [S20]。钉钉官方 Python SDK 的 `reply_markdown` 给 `sessionWebhook` 发的消息体是 `{"msgtype":"markdown","markdown":{"title":...,"text":...},"at":{...}}`，即 `title` / `text` 嵌套在 `markdown` 对象下 [S35]。官方文档的参数表把 `title`、`text` 写成和 `msgtype` 并列的参数名，没有标明嵌套层级；以 SDK 的嵌套写法为准更稳妥，但两者差异**未确认**。
- **支持的语法**：官方只说「目前只支持 Markdown 语法的子集，支持的元素如下」，但该列表在页面上是图片，**具体支持哪些元素未确认**[S20]。能确认的细节来自 FAQ：「调用机器人发送 markdown 消息时，空格与换行如何实现？答：空格格式：`&nbsp` 或 `&#160` 或 `&#xA0`；换行格式：`\n`，`\n` 前后两个空格」[S31]。这意味着普通 Markdown 的单换行在钉钉里可能不换行。`dsh-im` 在 AI 卡片里对软换行手工插入 `<br>` [S10]，也侧面说明换行需要特殊处理。
- **主动发送 Markdown 被拒时**：`dsh-im` 只在错误码为 `sendMessage.model.notMatch`（官方错误码表：「无匹配的消息模型」[S28]）时把同一分段改用 `sampleText` 重发；鉴权、限流等其它错误不重试 [S10]。
- **不支持时的纯文本表现**：`text` 类型在官方文档里只描述为「消息文本」[S20]，没有提到会渲染 Markdown。`dsh-im` 的被动回复全部走 `msgtype: 'text'`，按 4000 单元分段原样发送 [S10]；只有主动发送且 `format` 为 `markdown` 时才用 `sampleMarkdown`，并按 1000 字符分段 [S10]。纯文本里 `**粗体**`、`#` 这类标记会怎样显示，官方没有说明；按常理是原样显示，**未确认**。`dsh-im` 在文本消息里也写了 `_正在处理…_` 这种斜体标记 [S11]，是否被渲染同样未确认。
- **互动卡片**：`sessionWebhook` 不支持发送互动卡片，需要改走 OpenAPI [S35]；`dsh-im` 用 `v1.0/card/instances/createAndDeliver`、`v1.0/card/streaming`、`v1.0/card/instances` 三个接口做 AI 卡片的创建、流式更新和收尾，模板 ID 为 `02fcf2f4-5e02-4a85-b672-46d1f715543e.schema`，并对卡片请求做了最小 50 毫秒间隔、403 时退避 1 秒 [S10]。

## 6. 其它对实现有用的事实

**群聊里怎样判定一条消息 @ 了机器人**

- 用 `isInAtList === true`，这是官方字段 [S19][S20]；`dsh-im` 就是这样判定的 [S11]。
- `atUsers` 给出被 @ 的人（`dingtalkId` / `staffId` / `unionId`）[S20]，但它是「被 @ 人的信息」，不是「是否 @ 了机器人」的判定字段。
- 群聊里 @ 所有人（`@all`）时 `isInAtList` 的取值，官方文档没有说明，**未确认**。
- 发送者身份用 `senderStaffId`（企业内成员的 userId）；外部群里的外部成员此字段为空，此时只能退回 `senderId`（加密 id）[S19][S20]。`dsh-im` 的取值顺序是 `senderStaffId` 优先、`senderId` 兜底 [S11]。
- 群聊回复时 `dsh-im` 会带 `at.atUserIds: [senderStaffId]`，让回复 @ 提问者 [S11]；但主动 API「暂不支持 @ 功能」[S27]。

**编辑或撤回消息**

- 撤回：官方提供「批量撤回人与机器人会话中机器人消息」接口 `POST https://api.dingtalk.com/v1.0/robot/otoMessages/batchRecall`，用发送时返回的 `processQueryKey` 撤回，每次最多 20 个，**24 小时内**可撤回，撤回后聊天框中没有提示 [S32]。这只适用于主动 API 发出的消息。
- 通过 `sessionWebhook` 发出的回复没有消息 ID，能否撤回或编辑，**未确认**。本次没有查到机器人消息编辑接口。
- `dsh-im` 用 `v1.0/robot/emotion/reply` 和 `/recall` 给用户消息加/撤「🤔思考中」「✅已完成」「❌处理失败」文字表情作为状态提示 [S10]。

**文件与图片**

- 接收：机器人可接收文本、富文本、图片、文件、语音、视频；但群聊里 @ 机器人时**不支持**接收语音、视频、文件 [S20]。附件通过 `content.downloadCode` 调 `v1.0/robot/messageFiles/download`（请求体 `{ downloadCode, robotCode }`）换取临时下载链接 [S10][S20]。
- 发送：先把文件 `POST https://oapi.dingtalk.com/media/upload?access_token=...&type=file|image`（multipart 字段 `media`）上传得到 `media_id`，再用 `msgKey` 为 `sampleFile`（参数 `mediaId`、`fileName`、`fileType`）或 `sampleImageMsg`（参数 `photoURL`，可填 mediaId 或完整 URL）发送 [S10][S20]。文件类型支持 xlsx、pdf、zip、rar、doc、docx [S20]。`dsh-im` 的失败文案里提到文件消息可能需要应用的 `qyapi_base` 权限 [S11]。

**已知的坑**

1. `registerCallbackListener` 必须在 `connect()` 之前调用，否则订阅不会上报 [S33]。
2. `connect()` 在 socket open 之前就返回，必须另外等 `connected === true` [S33][S9]。
3. 回调的 `data` 是 JSON **字符串**，需要 `JSON.parse` [S33][S9]。
4. 收到回调要立即 ACK（`socketCallBackResponse`），否则服务端会重推；SDK 注释说约 60 秒 [S33]。重复回调要靠 `msgId` 去重 [S11]。
5. `headers.messageId` 是 Stream 传输层 ID，和消息体里的业务 `msgId` 不是一回事 [S33]。
6. SDK v2.1.4 开启 `debug` 时，`getEndpoint()` 会 `printDebug(this.config)`，其中包含 `clientSecret`；`dsh-im` 因此显式 `debug: false` [S33][S9]。
7. 通过 HTTP 代理接入时，`agent-base 6.0.0` 与 SDK 依赖链不兼容会导致 Stream 握手失败，`dsh-im` 建议固定为 6.0.2 [S13]。
8. `isAdmin` 和 `senderStaffId` 在机器人**发布上线后**才会返回 [S20]；只在测试群里调试时可能拿不到。
9. 修改机器人名称后，已添加到正式群的机器人会生效，但「点击调试」生成的测试群需要重新点击调试才生效 [S31]。
10. 旧文档地址 `/document/orgapp/...` 多数已失效，现行文档在 `/document/dingstart/...`（指南）和 `/document/development/...`（API）[S37][S19]。

## 7. 引用清单

### 仓库来源

- [S1] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/dingtalk/README.zh.md:12,37,39`（概述：对 `dws` CLI 的封装、固定 release 下载、登录前提）
- [S2] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/dingtalk/package.json:2-4`（包名与描述）
- [S3] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/dingtalk/src/index.ts:69-106`（`apply`：注册 CLI 账号与 skill 提供方，无消息代码）
- [S4] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/dingtalk/src/account.ts:58,74,81`（`auth login` / `auth logout` / `auth status` 三条命令）
- [S5] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/dingtalk/src/release.ts:62-72`（`DWS_RELEASE` 1.0.71 与各平台归档）
- [S6] `deepseek-harness @ 9e7a0955611d0ce6ad198b8b750cbb90ee1d120b:packages/connector/dingtalk/skills/dingtalk/SKILL.md:24,33,40`（`dingtalk-chat`、`dingtalk-event` 子指南索引；子指南需在运行时打开）
- [S7] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:package.json:114-122`（`node >= 22.19`、`dingtalk-stream: 2.1.4`）
- [S8] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:package-lock.json:1810-1820`（`dingtalk-stream` 2.1.4 的依赖）
- [S9] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/dingtalk-runtime.mjs:97-110,162-165,272-279,284-347,363-378,452-490`（`DWClient` 配置、默认超时、topic 监听与 ACK、连接状态轮询、主动发送用 `clientId` 作 `robotCode`）
- [S10] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/dingtalk-api.mjs:10-21,106-123,192-221,432-445,462-473,498-523,525-588,590-655,697-782,846-866,976-1114,1118-1177`（API 基址、`sessionWebhook` 校验、4000 分段、卡片 Markdown 归一化、卡片限速默认值、access token、文字表情、附件下载、文件上传与发送、AI 卡片、`sendText` / `sendRobotText`）
- [S11] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/dingtalk-bridge.mjs:134-139,181-183,232-254,353-462,464-471,618-646,1466-1470,1670,1919-1966`（webhook 拒绝判定、发送者 id、引用字段、入站消息归一化、文件失败文案、会话键、`isInAtList` 判定、`updateWebhook`、`@` 与发送降级）
- [S12] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/dingtalk-menu.mjs:5-6`（卡片 topic 常量）
- [S13] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/connection-error.mjs:182-190`（`agent-base 6.0.0` 代理兼容问题）
- [S14] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/device-auth.mjs:1-2,111-180`（扫码注册客户端与 `DING_DWS_CLAW` 来源常量）
- [S15] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/dingtalk-api.mjs:785-842`（`beginRegistration` / `pollRegistration`）
- [S16] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/dingtalk-controller.mjs:249-319`（`startProvisioning`、`bindCredentials`）
- [S17] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:src/channels/dingtalk/config-store.mjs:8,109`（保存的 bot 配置键：`clientId`、`secretRef`、`approvedSenders`、`streamingCard`；拒绝直接存入 `clientSecret`）
- [S18] `dsh-im @ 608e46cfd8706754b518f9452ab912c60b88abae:test/channels/dingtalk/dingtalk-bridge.test.mjs:52-64`（入站消息夹具的形态）

### 网页来源（访问日期均为 2026-12-17）

- [S19] https://open.dingtalk.com/document/dingstart/robot-receive-message （2026-12-17，「机器人接收消息」：背景信息、Stream 模式（推荐）、HTTP 模式）
- [S20] https://open.dingtalk.com/document/development/robot-message-type （2026-12-17，「消息发送与接收类型」：消息类型、方式一：接口方式、方式二：Webhook 方式、机器人接收消息、错误码）
- [S21] https://open.dingtalk.com/document/dingstart/configure-the-robot-application （2026-12-17，「配置企业机器人」：操作步骤）
- [S22] https://open.dingtalk.com/document/dingstart/create-application （2026-12-17，「应用创建与配置」：创建应用、添加应用能力、添加开发人员）
- [S23] https://open.dingtalk.com/document/dingstart/publish-dingtalk-application （2026-12-17，「发布应用」：适用对象、准备工作、操作步骤）
- [S24] https://open.dingtalk.com/document/dingstart/get-developer-permissions （2026-12-17，「获取开发者权限」：管理员添加开发者权限、开发者主动申请开发者权限）
- [S25] https://open.dingtalk.com/document/development/configure-stream-push （2026-12-17，「配置事件推送方式」：配置 Stream 推送（推荐））
- [S26] https://open.dingtalk.com/document/development/develop-stream-mode-push-server （2026-12-17，「开发事件推送服务」：开发 Stream 模式（推荐）、错误码、常见问题）
- [S27] https://open.dingtalk.com/document/dingstart/robot-reply-and-send-messages （2026-12-17，「机器人回复/发送消息」：通过 Webhook 发送消息、通过服务端 API 发送消息）
- [S28] https://open.dingtalk.com/document/development/the-robot-sends-a-group-message （2026-12-17，「机器人发送群聊消息」：错误码表；页面其余部分为折叠代码示例，未能抓取）
- [S29] https://open.dingtalk.com/document/development/chatbots-send-one-on-one-chat-messages-in-batches （2026-12-17，「批量发送人与机器人会话中机器人消息」：请求、响应体、错误码）
- [S30] https://open.dingtalk.com/document/development/custom-bot-to-send-group-chat-messages （2026-12-17，「自定义机器人发送群聊消息」：常见问题 - 调用频率限制）
- [S31] https://open.dingtalk.com/document/development/faq-robot （2026-12-17，「常见问题」：机器人 - markdown 空格与换行、robotCode 获取、添加机器人入群、每群机器人上限、修改机器人名称）
- [S32] https://open.dingtalk.com/document/development/batch-message-recall-chat （2026-12-17，「批量撤回人与机器人会话中机器人消息」：请求、响应体、错误码）
- [S33] https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-nodejs/v2.1.4/src/client.ts （2026-12-17，`dingtalk-stream` v2.1.4 `src/client.ts`：`GATEWAY_URL` 调用、`_connect`、心跳、`onSystem`、`socketCallBackResponse`）
- [S34] https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-nodejs/main/src/constants.ts 、 https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-nodejs/main/src/client.ts 与 https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-nodejs/main/package.json （2026-12-17，`main` 分支：`GATEWAY_URL`、`GET_TOKEN_URL`、`TOPIC_ROBOT`、`TOPIC_CARD`；背压与指数退避重连；版本 `v2.1.7-beta.1`、MIT 许可）
- [S35] https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-python/main/dingtalk_stream/chatbot.py （2026-12-17，`ChatbotHandler.reply_text` / `reply_markdown` / `reply_card`）
- [S36] https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-nodejs/main/README.md （2026-12-17，「调试方法」1、2 步）
- [S37] https://open.dingtalk.com/document/orgapp/stream-mode-overview 与 https://open.dingtalk.com/document/orgapp/robot-send-message-type （2026-12-17，页面显示「当前文档已失效」）
- [S38] https://raw.githubusercontent.com/open-dingtalk/dingtalk-stream-sdk-python/main/README.md （2026-12-17，「快速指南」：`pip install dingtalk-stream`）

## 8. 机器人账号数量上限（2026-12-18 补查）

- **企业内部应用（带机器人能力）**：官方文档**没有**写明每个企业（组织）或每个开发者最多能创建多少个企业内部应用，也**没有**提额、申请或付费提升的说明——**未确认**。
- 查过的页面（访问日期均为 2026-12-18；正文从文档站的静态源 `https://icms-document.oss-cn-beijing.aliyuncs.com/zh-CN/dingtalk/<命名空间>/topics/<slug>.html` 读取）：https://open.dingtalk.com/document/dingstart/create-application（「应用创建与配置」：*创建应用* / *添加应用能力*）、https://open.dingtalk.com/document/dingstart/application-configuration-and-management（「常见问题」：*应用配置与管理* / *应用部署* / *应用上架* / *应用市场*）、https://open.dingtalk.com/document/dingstart/application-type-introduction（「应用类型与能力说明」）、https://open.dingtalk.com/document/orgapp/create-an-application（「创建应用」）、https://open.dingtalk.com/document/orgapp/overview-of-development-process（「开发流程概述」）、https://open.dingtalk.com/document/orgapp/application-management（「概述」）、https://open.dingtalk.com/document/development/development-robot-overview（「概述」）、https://open.dingtalk.com/document/development/faq-robot（「常见问题」）；另对 `dingstart` 全部 168 个主题和 `development` / `orgapp` 中标题含“常见问题 / 限制 / 上限 / 数量 / 配额 / 额度”的 49 个主题做了全文检索，都没有“每个企业 N 个应用”的表述。
- 唯一查到的官方机器人数量上限是**按群**计的：「一个钉钉群最多可以配置多少个机器人？有上限吗？——有限制，每个群最多只能配置 10 个机器人，且这 10 个机器人都可启用」（https://open.dingtalk.com/document/development/faq-robot，*常见问题*，访问日期 2026-12-18），与 §3 的 [S31] 一致；它不是应用总数上限。
