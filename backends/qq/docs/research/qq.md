# QQ 开放平台机器人接入调研

> 目的：为 dsh-imi 的 `backends/qq` 核实 QQ 开放平台（QQ Bot）的接入方式、登录、额度与 Markdown 能力。
> 本文只做调研，不改代码。每条事实都标注来源 `[S#]`，文末列出全部来源。
> 凡两个来源说法不一致、或找不到来源的，正文写明 **未确认** 并说明冲突，不做猜测。
>
> 两个本地克隆均为只读参考资料，文中行号均指各自 commit 下的文件。

## 1. 来源与版本

### 1.1 仓库来源（本地克隆，只读）

| 简称 | 仓库 | commit | 用到的路径 |
|---|---|---|---|
| `deepseek-harness` | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`（2026-12-17） | `vendor/im/adapter-qq/src/*`、`vendor/im/adapter-qq/tests/{fixtures,goldens}/*`、`vendor/im/README.md`、`packages/experimental/im-connector-qq/{README.zh.md,src/*,package.json}` |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im`（`@xmanrui/dsh-im` 5.14.1） | `608e46cfd8706754b518f9452ab912c60b88abae`（2026-12-15） | `src/channels/qq/*`、`src/channels/shared/markdown-chunks.mjs`、`package.json` |

另外核对了本仓库已安装的 npm 包 `@tencent-connect/qqbot-nodejs@1.1.0`（`node_modules/@tencent-connect/qqbot-nodejs`，下文记作 [S49]），用来确认 SDK 的实际默认值；它与 GitHub `main` 分支的说明文件 [S47] 有版本差异。

两个仓库的 QQ 实现路线不同，本文以 `deepseek-harness` 为主、`dsh-im` 为辅：

- `deepseek-harness` **不依赖官方 SDK**，自己实现了 access token、WebSocket 网关和 REST 调用；包名 `@deepseek-ai/cordis-plugin-im-adapter-qq`（4.0.2，由 `@satorijs/adapter-qq` 重写而来）[S17][S18]。其消费者 `@deepseek-ai/dsh-im-connector-qq`（0.3.0-rc.4）负责扫码绑定与凭据检查 [S18][S19]。
- `dsh-im` 使用 npm 上的官方 SDK `@tencent-connect/qqbot-nodejs`（1.1.0）跑机器人（`transport: 'websocket'`、`tokenPrefetch: 'sync'`、`markdownSupport: false`），用 `@tencent-connect/qqbot-connector`（1.2.0）做扫码绑定 [S26][S22]。

### 1.2 网页来源（访问日期均为 2026-12-17）

官方文档站 `https://bot.q.qq.com/wiki/`（下文简称“官方文档”），以及 npm registry 与 SDK 的 GitHub 文档。各页面的 URL 与小节名见文末引用清单 [S27]–[S48]。官方文档每页底部有“上次更新”日期，正文引用时会带上，因为多处冲突正是由文档更新导致的。

### 1.3 本仓库调研时的旧文档（现已删除）的使用

调研时仓库里的 `backends/qq/docs/protocol.md`、`backends/qq/docs/README.md` 只作为线索，其中与来源不一致的结论在正文里逐条指出（主要是“QQ 没有扫码登录”“Markdown 需要审核权限”“群聊被动窗口 5 分钟”三条）。这两份是旧实现的文档，在按新设计重写 backend 时已经删除；现在的文档是 `backends/qq/README.md` 与 `backends/qq/docs/design/qq.md`。任务书提到的 `backends/qq/login/README.md` **在本仓库中不存在**（调研时该目录下只有 `check.mjs`）。

## 2. 连接与收发消息

### 2.1 接入方式：WebSocket 网关收事件 + HTTPS REST 发消息

QQ 机器人收发是两条通道：**入站事件走 WebSocket 长连接（或 Webhook 回调），出站消息走 HTTPS OpenAPI** [S37][S31][S32]。

| 方式 | 事件到达方式 | 来源 | 说明 |
|---|---|---|---|
| WebSocket（主推） | 客户端连 `wss://` 网关，平台 push | [S37] | 官方主推；`deepseek-harness` 默认 `transport: 'ws'` [S1]；SDK 默认 `transport: "websocket"` [S47] |
| Webhook | 平台向开发者配置的 HTTPS 地址 POST | [S39] | 端口限 80/443/8080/8443；需 Ed25519 验签；SDK 支持 `transport: "webhook"` [S47] |
| 长轮询 | — | — | **未确认**：官方文档与两个仓库中都没有长轮询方式 |

**WebSocket 网关握手流程**（官方文档 [S37]；`deepseek-harness` 实现一致 [S3]）：

1. `GET /gateway` 取网关地址，形如 `wss://api.bot.qq.com/websocket/` [S37]。
2. 连上后平台先发 `op: 10` `HELLO`，带 `heartbeat_interval`（示例 45000 毫秒）[S37]。
3. 客户端发 `op: 2` `IDENTIFY`：`{ token: "QQBot {AccessToken}", intents, shard: [0, 1] }` [S37]；`properties` 字段目前无实际作用 [S37]。
4. 鉴权成功后收到 `op: 0` `t: "READY"`，带 `session_id` 与 `user` [S37]。
5. 按 `heartbeat_interval` 发 `op: 1` 心跳（`d` 为最新 `s`），平台回 `op: 11` [S37]。
6. 断线重连发 `op: 6` `RESUME` `{ token, session_id, seq }`，平台补发遗漏事件后发 `RESUMED` [S37]。

网关关闭码（官方表 [S37]）：`4006` 无效 session id、`4007` seq 错误 → 需重新 IDENTIFY；`4008` 发送过快、`4009` 连接过期 → 可 RESUME；`4013` 无效 intent、`4014` intent 无权限；`4914` 机器人已下架只能连沙箱、`4915` 机器人已封禁。`deepseek-harness` 把 `4008`/`4009` 视为可 RESUME，其它 `4xxx` 丢弃 session 重新 IDENTIFY [S3]。SDK 文档另列了 `4004` token 失效 [S47]。

### 2.2 凭据与请求头

- 调 REST 前先换 access token：`POST …/app/getAppAccessToken`，请求体 `{ appId, clientSecret }`，响应 `{ access_token, expires_in }` [S28]。
- 每个请求带 `Authorization: QQBot {ACCESS_TOKEN}` [S28][S29]。
- `deepseek-harness` 额外发送 `X-Union-Appid: <appId>` 头 [S4]。官方“API 调用指南”未提到此头 [S29]，**未确认**它是否必需。
- 旧的机器人 `Token` 鉴权方式已废弃，官方要求使用 Access Token [S27]。

**域名冲突（未确认）**：官方文档自 2026-08-10 起“所有接口调用域名统一为 `api.bot.qq.com`” [S43]，token 接口也写作 `https://api.bot.qq.com/app/getAppAccessToken` [S28][S29]；GitHub `main` 分支的 SDK 使用指南也写“OpenAPI 与 token 默认接入域名均为 `https://api.bot.qq.com`” [S47]。但 **npm 上的 1.1.0 版本与这份指南不一致**：已安装的 1.1.0 代码里，REST 默认域名是 `https://api.sgroup.qq.com`，token 默认域名是 `https://bots.qq.com`，随包的使用指南写的也是这两个旧地址 [S49]。`dsh-im` 依赖的正是 1.1.0 [S26]，所以它实际走的是旧域名；`deepseek-harness` 同样用 `https://api.sgroup.qq.com/` 与 `https://bots.qq.com/app/getAppAccessToken` [S1]，本仓库 `login/check.mjs` 也用 `bots.qq.com`。也就是说，两个克隆和已安装的 SDK 都在用旧域名，但旧域名是否继续可用、何时停用，官方没有说明。使用 SDK 时应显式传入 `baseUrl` / `tokenBaseUrl`，不要依赖它的默认值。

### 2.3 发送文本消息

接口（官方 [S31][S32]）：

- 群聊：`POST /v2/groups/{group_openid}/messages`
- 单聊：`POST /v2/users/{user_openid}/messages`
- 接口频率限制 100 QPS [S31][S32]

最小文本请求体：

```json
{ "msg_type": 0, "content": "你好", "msg_id": "<入站消息 id>", "msg_seq": 1 }
```

`msg_type` 取值：`0` 文本（`content`）、`2` Markdown（`markdown`）、`7` 富媒体（`media`）、`8` 图文卡片（`card`，2026-10-28 新增）；单聊另有 `6` 输入中状态（`input_notify`）[S31][S32][S43]。填了 `markdown` 后 `content` 必须为空 [S31]。

响应 `{ id, timestamp, ext_info: { ref_idx } }`，`id` 可用于撤回，`ext_info.ref_idx` 用于后续引用这条消息 [S31][S32]。

`deepseek-harness` 的发送路径：模式把元素树序列化成 `{ msg_type: 0, content }` 或 `{ msg_type: 2, markdown: { content } }`，`send.ts` 再填入 `msg_id`/`msg_seq`/`event_id` 与 `message_reference` [S11][S8]。SDK 的对应 API 是 `bot.sendText(target, content)` [S47]。

### 2.4 接收消息事件

三个消息事件都挂在 intent `GROUP_AND_C2C_EVENT (1 << 25)` 下 [S33][S34][S35]：

| 事件 | 触发条件 | 关键字段 |
|---|---|---|
| `GROUP_AT_MESSAGE_CREATE` | 群里有人 @机器人 [S33] | `id`、`author.member_openid`、`content`（**已自动去除 @机器人 的前缀**）、`group_openid`、`timestamp`、`message_scene.ext[]`、`attachments[]`、`mentions[]`（**不含 @机器人 自身**）、`msg_elements[]` [S33] |
| `GROUP_MESSAGE_CREATE` | 机器人开启“接收所有消息”后，群里**每条**消息都推 [S34] | 字段与上同，但 `content` 保留 `<@member_openid>`、`<@all>` 标记 [S34] |
| `C2C_MESSAGE_CREATE` | 用户私聊机器人 [S35] | `id`、`author.user_openid`、`content`、`message_scene.ext[]`、`attachments[]`、`msg_elements[]` [S35] |

字段细节：

- **文本内容**在 `content`。`GROUP_AT_MESSAGE_CREATE` 的 `content` 已去掉 @ 前缀，官方示例是 `" /今日天气 "`（留下一个空格）[S33]；`deepseek-harness` 的测试夹具与之一致 [S16]。
- **@ 元数据**：`mentions[]` 元素有 `id`、`member_openid`、`member_role`、`is_you`（“是否是@的当前bot”）、`scope`（`all` / `single`）[S33]。注意官方同一页既说 `mentions` “不含@机器人自身”，又定义了 `is_you` 字段，两者何时为真 **未确认**（见 §6.1）。
- **引用/回复**：被引用消息通过 `message_scene.ext` 里的 `ref_msg_idx` 加 `msg_elements[]` 里 `message_type: 103` 的元素给出，后者 `content` 是被引用正文 [S35]。`message_scene.ext` 是 `key=value` 字符串数组，键有 `msg_idx`、`ref_msg_idx`、`auth_token` [S33]。
- **消息类型** `message_type`：`0` 文本、`3` 结构化卡片（`ark_data`）、`101` 并行消息、`102` 聊天记录、`103` 引用消息 [S33]。
- **附件** `attachments[]`：`url`、`filename`、`content_type`（`voice`、`image/jpeg`、`video/mp4`、`file` 等）、`width`/`height`、`size`；语音另有 `voice_wav_url`（转成 WAV）与 `asr_refer_text`（ASR 结果）[S33]。
- `deepseek-harness` 把这些解码成 Satori 元素：`<at>`、`<img>`/`<audio>`/`<video>`/`<file>`、`<forward>`（聊天记录）、`quote`；无法表达的内容保留为 `<raw>` [S7]。

**去重**：官方明确“相同 `msg_id` 可能多次推送” [S30][S33][S35]。`deepseek-harness` 以平台消息 `id` 作为入站去重键 [S7]。官方对去重键的说法本身不一致（一处说“结合 `msg_seq`”，另一处说“结合 `msg_idx`” [S33][S35]），而入站事件体里并没有 `msg_seq` 字段，以哪个为准 **未确认**。

### 2.5 单条消息长度上限

**未确认**：官方文档没有给出文本或 Markdown 消息的长度上限数字。能确认的只有：

- 平台有对应错误码：`40054007` 消息长度超限、`40054018` 消息过长或异常 [S31][S32]；`deepseek-harness` 错误表也收录了这两个码，并注明上限“unpublished” [S5]。
- `deepseek-harness` 的模式没有声明任何长度限制，只在发送前检查空内容与键盘网格 [S11]。
- `dsh-im` 按 **4500 字符**分段（`DEFAULT_CHUNK_LIMIT`），这是它的实现取值，不是平台限制 [S26]。

### 2.6 SDK 包名与版本

| 包名 | 版本 | 许可 | 用途 | 来源 |
|---|---|---|---|---|
| `@tencent-connect/qqbot-nodejs` | 1.1.0（2026-12-02 发布） | MIT | 协议层 SDK：HTTP REST、WebSocket/Webhook、消息、媒体、C2C 流式；Node.js >= 20，纯 ESM，依赖 `ws` | [S45][S47][S48] |
| `@tencent-connect/qqbot-connector` | 1.2.0（2026-07-07 发布） | **UNLICENSED** | 扫码绑定机器人，返回 AppID/AppSecret；Node.js >= 18 | [S46][S40] |
| `@deepseek-ai/cordis-plugin-im-adapter-qq` | 4.0.2 | MIT | `deepseek-harness` 自带的 QQ 适配器，不用上面的 SDK | [S18] |

SDK 1.1.0 默认订阅全部事件类型：不传 `intents` 时使用 `FULL_INTENTS`，即 GUILDS、GUILD_MEMBERS、PUBLIC_GUILD_MESSAGES、DIRECT_MESSAGE、GROUP_AND_C2C、INTERACTION 六类的并集，其中包含频道类事件 [S49]；`main` 分支的指南同样写默认 `FULL_INTENTS` [S47]。官方说明未申请的 intent 会在鉴权时被断开 [S38]（见 §3.1 第 5 步），只需要群聊和单聊的机器人应显式传 `intents: 1 << 25`。

官方“启动接入”页列出的 Node SDK 是 GitHub 上的 `bot-node-sdk`（`tencent-connect/bot-node-sdk`），并注明“SDK 仅提供接入参考，详情能力以官方文档能力描述为准” [S27]；它与 npm 上的 `@tencent-connect/qqbot-nodejs` 是两个名字，`bot-node-sdk` 在 npm registry 查不到同名包。两者关系 **未确认**。

## 3. 登录与注册

### 3.1 从零开始的步骤

1. **注册开放平台账号**：用 QQ 账号登录 QQ 开放平台 `https://q.qq.com/#/` [S27][S40]。部分功能需要先完成主体认证（个人认证 / 企业认证）[S44]。
2. **创建机器人**：在 `https://q.qq.com/#/apps` 点“创建机器人”，官方称“点击后会立刻成功”，机器人会给创建者 QQ 发一条消息，头像昵称可自定义 [S40]。创建数量：个人认证开发者 5 个，企业认证开发者 10 个（同一企业主体合计 50 个）[S44]。
3. **拿到凭据**：创建后得到 `AppID`（机器人 ID）与 `AppSecret`（机器人密钥）[S27]。这就是机器人的长期凭据，官方未说明它们会过期；AppSecret 可在管理端重置 [S44]。
4. **（可选）用扫码代替手填凭据**：用手机 QQ 扫码绑定，由平台返回该机器人的 AppID 与 AppSecret，见 §3.3。
5. **开放事件权限**：机器人在群里被 @（`GROUP_AT_MESSAGE_CREATE`）、私聊（`C2C_MESSAGE_CREATE`）需要 intent `GROUP_AND_C2C_EVENT (1 << 25)`；按钮点击需要 `INTERACTION (1 << 26)` [S38]。官方说明除 `GUILDS`、`PUBLIC_GUILD_MESSAGES`、`GUILD_MEMBERS` 三类基础事件外，“其他的特殊事件，都需要经过申请才能够使用”，传了无权限的 intent 会在鉴权时直接关连接 [S38]。`GROUP_AND_C2C_EVENT` 是否默认已对新建机器人开放，官方没有明说，**未确认**。
   注意 SDK 默认的 intent 掩码是 `FULL_INTENTS`，包含频道类事件 [S49]，用 SDK 时要在构造时显式改成 `1 << 25`。
6. **群聊还要群主放行**（仅群聊需要）：**群主**用最新版 iOS/Android 手机 QQ，在群成员列表点机器人，设置两项权限——“允许机器人主动在群聊内发言”（主动消息）与“机器人可获取的群聊消息范围”（全部消息 / 仅 @机器人 消息）[S40][S44]。`deepseek-harness` 的“就绪检查”不会发现缺权限：平台不提供读取已授权 intents 的接口，凭据正确就报 `ready`，缺权限要到连网关时才失败 [S19]。

### 3.2 主体类型与可用范围

- 企业主体可公开使用；个人主体暂不支持公开使用，只能由创建者把机器人加进自己是群主/管理员的群 [S44]。
- 个人主体的机器人要给人私聊，需在新版管理端“开发设置”里添加开发体验用户号码 [S44]。
- 旧版管理端已停止审核上架与功能配置，应使用新版 QQ Bot 管理端 [S44]。
- 旧版本手机 QQ 不支持群功能，只支持个人私聊 [S40]。

### 3.3 扫码绑定（交互式登录）

两种等价做法，都返回 `{ appId, appSecret }`：

- **官方 SDK**：`@tencent-connect/qqbot-connector` 提供 `qrConnect()` 与 `startQrConnect(callbacks, options)`；二维码过期会自动刷新；`options.source` 留空时扫码页显示“第三方机器人”，要显示自家平台名需邮件联系 `qq_bot_api@tencent.com` [S40]。`dsh-im` 正是这样接入的，`source` 填 `'deepseek-harness'` [S23]。注意该包是 **UNLICENSED** [S46]。
- **`deepseek-harness` 自行实现**（不依赖上面的包）：`POST https://q.qq.com/lite/create_bind_task`（带随机 32 字节 key）拿 `task_id`，扫码页为 `https://q.qq.com/qqbot/openclaw/connect.html?task_id=…&source=dsh-qqbot`，然后每 2 秒 `POST https://q.qq.com/lite/poll_bind_result`；状态 `1` 待扫码、`2` 已绑定、`3` 已过期，过期就新建任务；已绑定的应答含 `bot_appid`、`user_openid`（扫码人）和用 AES-256-GCM 加密的 `bot_encrypt_secret` [S19][S20]。其 README 明确写着“绑定接口没有公开文档”，平台侧改动需要同步修改 [S19]。

扫码拿到的是**机器人凭据**，不是个人 QQ 号的登录态；它解决的是“让用户不必去后台复制 AppID/AppSecret”。本仓库 `protocol.md` 的“QQ 没有扫码登录；AppID/AppSecret 就是登录凭据”只对了一半：凭据确实是 AppID/AppSecret，但平台提供扫码获取它们的途径。

### 3.4 凭据有效期与续期

- `AppID`/`AppSecret`：长期有效，官方未提通过期 [S27]。
- `access_token`：`getAppAccessToken` 返回 `expires_in`，官方称“目前是 7200 秒之内的值”，即默认 2 小时 [S28]。在有效期内重复获取返回相同值；在旧 token 过期前 60 秒内获取会得到新 token，旧 token 在这 60 秒内仍有效 [S28]。
- token 接口失败时 HTTP 仍返回 200，错误在响应体 `code` 里：`100001` 请求过于频繁、`100007` AppID 无效或机器人状态异常、`100016` AppID 或 ClientSecret 不正确、`10004` 机器人不存在 [S28]。
- `deepseek-harness` 在到期前 60 秒刷新，并发请求共用一次刷新；刷新失败但旧 token 仍有效时继续用旧 token [S2]。SDK 文档称“提前 5 分钟刷新” [S47]。

## 4. 回复预算

### 4.1 被动回复（带 `msg_id` 或 `event_id`）

| 场景 | 有效期 | 每条消息可回复次数 | 来源 |
|---|---|---|---|
| 单聊 | 60 分钟 | 4 次 | [S30][S32] |
| 群聊 | **60 分钟** | 5 次；机器人开发者（机器人账号管理员）是该群群主或管理员时 **50 次** | [S30][S31] |
| 频道 | 5 分钟 | — | [S30] |

- 群消息可以拿它的 `msg_id` 调单聊发送接口私聊回复发送者，要求对方是机器人好友；有效期与次数按群聊规则算，并与群内回复共用同一个 `msg_id` 的次数 [S30][S31][S32]。
- `msg_seq` 不填默认为 1；同一 `msg_id + msg_seq` 重复发送会失败，对同一条消息多次回复要递增 `msg_seq` [S31][S32]。`msg_id` 与 `event_id` 二选一 [S31]。

**与代码的冲突**：`deepseek-harness` 把群聊被动窗口设为 **5 分钟**（`groupWindowMs`）、5 次 [S1][S6]，并在 `README` 里写“five-minute / five-reply” [S17]。官方变更记录写明 2026-11-17 “群消息被动回复有效期由 5 分钟延长至 60 分钟”，同日新增群主/管理员 50 次的规则 [S43]。也就是说代码沿用了旧规则。取 5 分钟比 60 分钟保守，不会导致发送失败，只是会过早放弃被动回复而改发主动消息（受主动额度限制）。本仓库 `protocol.md` 与 `README.md` 写的“群聊 5 条 / 5 分钟”同样需要更新。

### 4.2 主动消息（不带 `msg_id`/`event_id`）

| 场景 | 认证类型 | Bot 维度频控 | 单关系维度频控 | 每日上限 | 来源 |
|---|---|---|---|---|---|
| 单聊 | 企业认证 / 个人认证 | 10/qps | 20/qpm | 1000 条/用户 | [S30][S32] |
| 单聊 | 未认证 | 5/qps 且 30/qpm | 20/qpm | 1000 条/用户 | [S30][S32] |
| 群聊 | 企业认证 / 个人认证 | 60/qpm | 20/qpm | 1000 条/群 | [S30][S31] |
| 群聊 | 未认证 | 30/qpm | 20/qpm | 1000 条/群 | [S30][S31] |

- 用户可以在 QQ 客户端关闭“允许主动发送”，关闭后主动消息一律发送失败 [S30]。
- **互动召回消息**：带 `is_wakeup: true`，在用户主动对话后的 30 天内可发，每个周期 1 条，周期为当天、1–3 天、3–7 天、7–30 天，共 4 条；与 `msg_id`、`event_id` 互斥 [S30][S32]。
- 上传文件时若用 `srv_send_msg: true` 让平台直接发送，会占用主动消息频次 [S41]。

### 4.3 超出额度后的表现

| 错误码 | 含义 | 来源 |
|---|---|---|
| `40034100` | 主动消息发送超过频控限制 | [S31][S32] |
| `40034105` | 主动消息发送失败，无权限 | [S31][S32] |
| `40034128` | 被动回复时间或次数超限 | [S31][S32] |
| `40034005` / `304103` | 回复消息 `msg_id` 已过期 | [S31][S32] |
| `40034026` | `event_id` 已过期 | [S31][S32] |
| `40054005` | 消息被去重（`msg_id + msg_seq` 重复） | [S31][S32] |
| `40054013` | 用户拒收消息（单聊） | [S32] |
| `40054002` | 机器人被禁言（群聊） | [S31] |
| HTTP `429` | 频率限制 | [S29] |
| `1100100` | 安全打击：消息被限频 | [S29] |

- `deepseek-harness` 把 `22009`、`40034100` 和 `304000–304999` 区间归为 `rate-limit`，`40034105` 归为 `permission` [S5]；`22009` 在当前官方错误码表中未找到对应条目，**未确认**其现状。
- 被动窗口用尽后 `deepseek-harness` 会改发主动消息；若该聊天没有主动消息权限，平台返回 `40034105`，适配器把它改写成“窗口/次数已用尽，且此聊天不允许主动消息”的说明 [S8][S6]。
- **`Retry-After`**：`deepseek-harness` 会读取响应头 `retry-after`（秒）并换算成毫秒 [S4][S5]，但官方文档没有记载平台会返回这个头，**未确认**平台是否实际下发。
- **错误字段名冲突（未确认）**：官方“API 调用指南”说失败响应体含 `err_code`、`message`、`trace_id` [S29]；token 接口页说错误码在 `code` 字段 [S28]；`deepseek-harness` 只读 `body.code` [S4]；SDK 文档说 `bizCode` 取“`code` 或 `err_code`” [S47]。实现时应两个字段都读。

### 4.4 提升额度的办法

- 完成**主体认证**（企业或个人）：Bot 维度频控从“5/qps 且 30/qpm”（单聊）、“30/qpm”（群聊）提升到“10/qps”、“60/qpm” [S30]。每日上限不随认证变化。
- 让**机器人开发者成为群主或管理员**：群聊被动回复次数从 5 次升到 50 次 [S43][S31]。
- 被动回复不受主动额度限制，因此尽量在有效期内带 `msg_id` 回复，是对多气泡输出最直接的缓解。
- 除此之外官方没有公布提额流程；商务合作联系 `qq_bot_api@tencent.com` [S40]。

## 5. Markdown 渲染

### 5.1 平台是否渲染 Markdown

是。`msg_type: 2` 时把 Markdown 原文放进 `markdown.content`，由 QQ 客户端渲染 [S31][S36]。

### 5.2 支持的语法（官方列表 [S36]）

| 类别 | 语法 |
|---|---|
| 标题 | `#` 一级、`##` 二级 |
| 文字样式 | `**加粗**`、`__下划线加粗__`、`_斜体_`、`*星号斜体*`、`***加粗斜体***`、`~~删除线~~` |
| 链接 | `[文字](url)`、自动链接 `<https://…>` |
| 图片 | `![说明 #宽px #高px](url)`，url 需公网可访问，平台会下载转存；或用 `qqbot-media://` 引用（见 §6.4） |
| 列表 | 有序 `1.`、无序 `-`，可嵌套（二级列表前缩进 4 个空格） |
| 块引用 | `> 引用` |
| 分割线 | `***` |
| 多空行 | 用 `\u200B` 占位 |

官方列表**没有**表格、行内代码、围栏代码块、三级及以下标题。`deepseek-harness` 的 Markdown 模式会发送行内代码与围栏代码块，并称 QQ 对反引号“遵循 CommonMark”；它把表格降级成 fenced 文本网格，理由是“QQ 的 markdown 没有表格” [S10]。代码块在 QQ 上究竟渲染成等宽样式还是原样显示反引号，官方没有说明，**未确认**。另外 `deepseek-harness` 发现 QQ 对 `\#`、`1\.` 这类转义会把反斜杠留在正文里，所以改用前置零宽空格来避免误触发块级语法 [S11]。

### 5.3 怎样开启

- 请求层面：`msg_type: 2` + `markdown: { content: "…" }`，`content` 字段必须为空 [S31]。
- 权限层面：官方 Markdown 页顶部的“2026/04/23 能力更新说明”写明“单聊场景、群聊场景自定义 Markdown 消息能力已开放到所有机器人均可使用，无需单独申请 Markdown 模版，频道场景目前需要内邀开通” [S36]；FAQ 同样说 Markdown 消息与消息按钮“已开放到所有机器人均可使用” [S44]。
- **冲突**：`deepseek-harness` 的选项表写“`markdown`：发送 markdown 消息；应用需要 markdown 权限”，“`keyboard`：应用需要键盘权限” [S19]；SDK 使用指南 §16.1 写“`markdown` 消息需要审核通过的特殊权限，未审核机器人请保持 `markdownSupport: false`” [S47]。这两处与官方文档的 2026-04-23 更新相矛盾，以官方文档为准，但**未确认**未认证/个人主体机器人是否真的无需任何操作即可发送。
- 配置键：`deepseek-harness` 为 `markdown: true`（默认 `false`），开启后每条消息按内容在 `text` 与 `markdown` 两种模式间自动选择，不需要 Markdown 的回复仍以纯文本发出 [S1][S9]。SDK 为 `markdownSupport` [S47]。
- 平台 Markdown 模板字段 `template_id`、`custom_template_id` 在发送接口页标为“【已废弃】” [S31]，但 Markdown 页仍保留模板用法说明 [S36]，以发送接口页为准。
- `force_verify_image_resource: true` 时图片转存失败会直接报错而不发消息，默认 `false` [S31]。

### 5.4 不支持时的纯文本表现

- 用 `msg_type: 0` 发 `content`，Markdown 标记不会被渲染。`deepseek-harness` 的纯文本模式会把加粗、斜体等**去掉标记**只留文字，列表变成 `• ` 前缀，引用保留 `> `，链接只保留文字（因为 QQ 会拒绝未在后台登记的 URL，错误码 `40054010`）[S12][S16]。
- 在纯文本里写 `<qqbot-at-user id="…" />`、`<qqbot-at-everyone />` 这类标签会**原样显示**，它们只在 Markdown 消息体里生效 [S10]。
- 若机器人在无权限的情况下发了 Markdown，SDK 文档称平台会以 `40034090` 或渲染失败提示告知 [S47]；`dsh-im` 把 `40034090` 当作 Markdown 被拒的信号，逐条回退纯文本 [S24]。`40034090` 不在官方发送接口的错误码表里 [S31][S32]，其当前含义 **未确认**。

## 6. 其它对实现有用的事实

### 6.1 群聊里怎样判定一条消息 @ 了机器人

- 收到 `GROUP_AT_MESSAGE_CREATE` 即表示被 @，无需再判断正文 [S33]。`dsh-im` 与 `deepseek-harness` 都把该事件类型视为已寻址 [S25][S7]。
- 开启“接收所有消息”后，所有群消息都变成 `GROUP_MESSAGE_CREATE`，必须在正文里找 `<@…>` 标记。官方文档说此事件的 `mentions` 是“消息中@的用户列表” [S34]，`GROUP_AT_MESSAGE_CREATE` 的 `mentions` 则“不含@机器人自身” [S33]。`deepseek-harness` 因此额外调用 `GET /users/@me` 读取机器人自己的 `union_openid`，用它匹配正文里的 `<@openid>`；读取失败时把消息当作未寻址 [S7][S9][S4]。`dsh-im` 则依赖 SDK 归一化后的 `mentions[].is_you === true` [S25]。
- 官方 `GROUP_AT_MESSAGE_CREATE` 页既说 `mentions` 不含机器人自身，又定义 `is_you` 为“是否是@的当前bot” [S33]，`is_you` 在什么情况下为真 **未确认**。稳妥做法是以事件类型为主，`is_you` 与正文匹配为辅。
- `@所有人` 不等于 @机器人：`deepseek-harness` 明确“`@all` alone is not the bot” [S7]。
- 出站 @ 别人：Markdown 里用 `<qqbot-at-user id="…" />`；`<qqbot-at-everyone />` 要求机器人是该群管理员，且每个群每天只能发 1 次 [S36][S43][S10]。

### 6.2 话题 / 线程

QQ 官方机器人**不支持**线程或话题。`deepseek-harness` 对线程聊天直接报错 “QQ official bot does not support thread chats” [S8][S9]。

### 6.3 消息编辑与撤回

- 平台**没有编辑消息的接口**；`deepseek-harness` 因此不提供 `editPayload` [S8][S9]。
- 撤回只能撤机器人自己发的消息，且“发送超过 2 分钟不可撤回” [S30]；接口为 `DELETE /v2/{groups|users}/{id}/messages/{message_id}` [S30][S4]。
- 流式消息是单聊的例外：`POST /v2/users/{user_openid}/stream_messages` 让平台在一条已送达的消息上追加/替换文本，仅单聊可用，群聊不支持 [S32][S4][S14]。SDK 要求节流不低于 300ms、每次传完整文本（`input_mode: replace`）[S47]。`deepseek-harness` 默认关闭流式，因为桌面 QQNT 会把它显示成“[暂不支持该消息类型，请用最新版手机 QQ 查看]” [S1]。

### 6.4 文件与图片

- 发送富媒体分两步：先 `POST /v2/{groups|users}/{id}/files` 上传得到 `file_info`（有 `ttl`，过期重传），再发 `msg_type: 7` 的消息带 `media.file_info` [S41][S30]。
- 单聊与群聊的上传接口**不互通**，`file_info` 只在上传时的聊天类型下有效 [S41]；`deepseek-harness` 还把它按聊天 id 隔离 [S4]。
- `file_type`：`1` 图片、`2` 视频（mp4）、`3` 语音（silk）、`4` 文件 [S41][S4]。
- 大小限制（官方 [S41]）：图片软限制 20 MB、视频 30 MB、语音 20 MB、文件 200 MB，硬限制均为 200 MB；超过软限制会降级成文件类型上传。SDK 使用指南写的是图片 30 MB、视频 100 MB、语音 20 MB、文件 100 MB [S47]，与官方文档不一致，**未确认**以哪个为准。
- 大文件推荐分片上传：`upload_prepare` → PUT 预签名 URL → `upload_part_finish` → 合并 [S41]。SDK 对 ≥5 MB 的本地文件自动走分片，并提示 `upload_prepare` 有日额度 [S47]。
- 用 `url` 上传时，域名需在后台登记，否则返回 `40054010` 不允许发送 URL [S13][S5]。
- Markdown 内嵌图片可用“素材管理”接口：`POST /v2/media-images/prepare` → PUT 预签名 URL → `POST /v2/media-images/complete`，得到 `qqbot-media://image/v1/<token>`；单张不超过 10 MB，png/jpeg/gif/webp，每个机器人最多 100 张，90 天滑动过期 [S42]。`deepseek-harness` 已实现这三步并做了 100 张的配额回收 [S17]。

### 6.5 按钮与交互事件

- 键盘随 Markdown 消息发送（`keyboard.content.rows[].buttons[]`），最多 5 行 × 5 列，按钮文字最多 10 字符 [S31][S15]。
- 点击触发 `INTERACTION_CREATE`（intent `INTERACTION (1 << 26)`）；`type: 11` 为按钮、`12` 为快捷菜单，需在 3 秒内 `PUT /interactions/{id}` 应答 [S38][S7][S4]。
- 回复点击时要带 `event_id`，其值是事件最外层 `id`，形如 `INTERACTION_CREATE:<uuid>`；直接用裸 uuid 会被 `40034025` 拒绝 [S8][S47]。

### 6.6 身份与其它

- `openid` 按应用隔离：不同机器人拿到的同一用户 `user_openid`、同一群 `group_openid` 都不同；群内成员是 `member_openid`，都不是 QQ 号 [S29]。
- 用户头像可通过 `https://thirdqq.qlogo.cn/qqapp/<AppID>/<openid>/100` 取 100 像素图 [S21]。
- 机器人被加入/移出群、被添加/删除好友分别触发 `GROUP_ADD_ROBOT`、`GROUP_DEL_ROBOT`、`FRIEND_ADD`、`FRIEND_DEL` [S38][S7]。2026-12-11 又新增了主动消息开关、接收范围、成员角色、管理员权限四类变更事件 [S43]。
- 官方另有一个腾讯维护的 DeepSeek Harness 插件 `@tencent-connect/dsh-qqbot`，用 `requireMention: false` 开启群全量回复 [S40]，与 `deepseek-harness` 自带的 `im-connector-qq` 是两个不同实现。

### 6.7 已知的坑（汇总）

1. 群聊被动窗口代码值（5 分钟）落后于官方（60 分钟）[S1][S43]。
2. API 域名与 token 域名，代码用旧域名，官方已统一为 `api.bot.qq.com` [S1][S43]。
3. 错误码字段名 `code` 与 `err_code` 并存，只读一个会漏判 [S4][S29][S47]。
4. 同一 `msg_id` 会重复推送，必须去重 [S30]。
5. `msg_seq` 不递增会撞 `40054005`；`deepseek-harness` 从 2 起计，并在撞码时加一并重试一次 [S1][S8]。
6. 沙箱：`deepseek-harness` 有 `sandbox: true` 选项（主机名加 `sandbox.` 前缀）[S1][S9]，但 FAQ 说“管理员账号可直接测试使用，无需沙箱环境（旧版管理端已不支持添加沙箱群\\频道配置）” [S44]。沙箱现在是否可用 **未确认**。
7. 全量群消息模式下识别 @机器人 依赖 `GET /users/@me` 的 `union_openid`，读不到就只能当作未寻址 [S7]。
8. 语音 `file_type: 3` 只接受 SILK、视频 `file_type: 2` 只接受 MP4，其它格式只能当普通文件发 [S13]。
9. 机器人被禁言（`40054002`）、用户拒收（`40054013`）、非好友私聊（`40054004`）都会让发送失败 [S31][S32]。
10. 扫码绑定接口没有公开文档，且官方连接器包是 UNLICENSED [S19][S46]。
11. SDK 1.1.0 的两个默认值需要显式覆盖：默认 intent 是 `FULL_INTENTS`（含需要申请的频道类事件），默认 REST / token 域名是旧域名 `api.sgroup.qq.com` / `bots.qq.com` [S49]；`main` 分支指南写的默认域名 `api.bot.qq.com` [S47] 不适用于 1.1.0。

## 7. 引用清单

### 仓库来源

格式：`仓库 @ commit:路径:行号`。`deepseek-harness` = commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b`；`dsh-im` = commit `608e46cfd8706754b518f9452ab912c60b88abae`。

- [S1] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/config.ts:5-6, 14-31, 47-53, 56-108, 116-119（intents、默认域名、被动窗口默认值、`markdown`/`keyboard`/`stream`/`sandbox`/`transport` 选项）
- [S2] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/token.ts:4-7, 16-20, 122-146（token 接口、60 秒刷新、`expires_in` 类型）
- [S3] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/ws.ts:4-24, 34-71, 195-200, 262-277（网关 op 表、心跳、关闭码、IDENTIFY/RESUME）
- [S4] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/api.ts:140-194, 343-376, 403-464, 472-523, 676-704（请求体结构、请求头、`code` 读取、`Retry-After`、`/gateway`、`/users/@me`、撤回、交互应答、流式）
- [S5] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/errors.ts:66-126, 135-142（错误码表、`304…` 区间、HTTP 状态映射）
- [S6] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/passive.ts:1-28, 38, 171-177（被动窗口与预算说明、`WINDOW_MARGIN_MS`、`explain`）
- [S7] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/decode.ts:1-42, 122-160, 196-207, 246-254, 334-345, 434-471, 492-495, 659-664, 696-728（事件家族、`GROUP_MESSAGE_CREATE` 解码、`mentions` 不含机器人、引用解码、交互类型、生命周期事件、`message_scene.ext`）
- [S8] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/send.ts:1-44, 56-96, 120-129, 187-210, 246-296, 382-398（`message_reference`、无编辑接口、去重重试、`event_id` 前缀、主动消息被拒、线程不支持、撤回窗口）
- [S9] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/bot.ts:61-81, 203-229, 234-247, 302-324（`union_openid`、无 `editPayload`、模式顺序、网关地址与沙箱、`ensureIdentity`）
- [S10] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/modes/markdown.ts:1-12, 75-92, 100-134（Markdown 模式支持标签、无表格、@ 标签仅 Markdown 生效）
- [S11] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/modes/shared.ts:56-62, 153-154, 374-377, 490-541, 546-559, 599-611（内嵌图片尺寸要求、撤回窗口、序列化、`check`、Markdown 转义、键盘限制）
- [S12] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/modes/text.ts:1-22 与 modes/index.ts:23-30（纯文本模式降级规则、链接处理、`parts` 取最大被动预算）
- [S13] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/prepare.ts:1-48, 165, 289-294, 330-331（上传流程、`file_type` 限制、`40054010` 回退、`file_name`、`ttl`）
- [S14] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/stream.ts:1-40（流式消息簿记、仅单聊）
- [S15] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/keyboard.ts:1-26（键盘 5×5、标签 10 字符）
- [S16] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/tests/fixtures/group-at-message.json:15-25、c2c-quote.json:16-30、group-at-message-media.json:19-42、interaction-button-group.json:6-22、group-add-robot.json:6-10；tests/goldens/text.json:3-9, 120-127, 156-163 与 tests/goldens/markdown.json:3-12, 45-56, 134-144（入站事件夹具；纯文本与 Markdown 的线上请求体样例）
- [S17] deepseek-harness @ 9e7a095:vendor/im/README.md:44（I12 · `adapter-qq/` port）、48（I14）、50（I15）、54（I17）
- [S18] deepseek-harness @ 9e7a095:vendor/im/adapter-qq/package.json:1-4, 21-26 与 packages/experimental/im-connector-qq/package.json:2-4（包名、版本、许可、上游来源）
- [S19] deepseek-harness @ 9e7a095:packages/experimental/im-connector-qq/README.zh.md:12, 39-46, 50-58, 68, 105-108（扫码绑定、选项、凭据检查、绑定接口细节、已知限制）
- [S20] deepseek-harness @ 9e7a095:packages/experimental/im-connector-qq/src/binding.ts:9-20, 58-72, 81-100, 109-153（绑定接口、状态码、AES-256-GCM 解密、扫码页 URL、创建与轮询）
- [S21] deepseek-harness @ 9e7a095:packages/experimental/im-connector-qq/src/readiness.ts:1-7, 34-49 与 src/platform.ts:40-49, 63-77（就绪检查、头像 URL、适配器配置）
- [S22] dsh-im @ 608e46c:src/channels/qq/qq-runtime.mjs:2, 225-235（SDK 引入、`QQBot` 构造参数）
- [S23] dsh-im @ 608e46c:src/channels/qq/qr-auth.mjs:1-23 与 src/channels/qq/qq-controller.mjs:13, 153-176, 435-446（`startQrConnect` 封装、扫码回调、凭据字段）
- [S24] dsh-im @ 608e46c:src/channels/qq/markdown-reply.mjs:10-11, 14-27, 29-39, 81-113（`40034090` 回退、被动条数、`msg_seq`、`ApiError` 字段、`bot.send` 用法）
- [S25] dsh-im @ 608e46c:src/channels/qq/qq-mention.mjs:1-36（`is_you`、`rawEventType`、@ 标记剥离）
- [S26] dsh-im @ 608e46c:package.json:119-120 与 src/channels/shared/markdown-chunks.mjs:2, 241-243（SDK 依赖版本、4500 字符分段）

### 已安装的 npm 包来源

格式：`包名@版本:路径:行号`，路径相对于 `node_modules/@tencent-connect/qqbot-nodejs/`。

- [S49] `@tencent-connect/qqbot-nodejs@1.1.0`:dist/protocol/api/api-client.js:11-12（默认 REST 域名 `https://api.sgroup.qq.com`、REST 超时 30 秒）、dist/protocol/api/token.js:8, 10（默认 token 域名 `https://bots.qq.com`、取 token 超时 10 秒）、dist/protocol/gateway/constants.js:7-16（`INTENTS` 与 `FULL_INTENTS`）、USAGE.md:72, 195, 200（随包指南写的旧域名与默认 `FULL_INTENTS`）

### 网页来源

格式：`URL（访问日期，小节名）`。访问日期均为 2026-12-17。

- [S27] https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/getting-started.html（2026-12-17，启动接入 · 账号注册 / 接入票据 / SDK DEMO；页面更新 2026-07-21）
- [S28] https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html（2026-12-17，获取访问凭证 · 获取 access_token / 凭证有效期与刷新 / 使用访问凭证；页面更新 2026-09-16）
- [S29] https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html（2026-12-17，API 调用指南 · 统一请求地址 / 鉴权方式 / 响应结构 / 唯一身份机制 / OpenAPI 错误码；页面更新 2026-09-17）
- [S30] https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html（2026-12-17，消息收发概述 · 收发场景 / 主动消息与被动消息 / 消息类型 / 频率与时效规则 / 消息去重 / 撤回消息；页面更新 2026-11-17）
- [S31] https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html（2026-12-17，发送群聊消息 · 请求体 / 响应体 / 错误码；页面更新 2026-11-27）
- [S32] https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html（2026-12-17，发送单聊消息 · 请求体 / 响应体 / 错误码；页面更新 2026-11-27）
- [S33] https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_at_message_create.html（2026-12-17，群@机器人消息 · 事件 / 事件体 / 事件示例；页面更新 2026-11-16）
- [S34] https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html（2026-12-17，群消息（全量模式） · 事件 / 事件体；页面更新 2026-11-16）
- [S35] https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/c2c_message_create.html（2026-12-17，单聊消息事件 · 事件 / 事件体 / 事件示例；页面更新 2026-11-16）
- [S36] https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html（2026-12-17，Markdown 消息 · 支持格式 / 发送方式 / 数据结构与协议；页面更新 2026-10-21）
- [S37] https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html（2026-12-17，WebSocket 方式 · 发起连接到 Gateway / 登录鉴权获得 Session / 发送心跳 Ack / 恢复登录态 Session / WebSocket 错误码；页面更新 2026-07-30）
- [S38] https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/payload.html（2026-12-17，通用数据结构 · OpCode 含义 / 事件订阅 Intents / 权限；页面更新 2026-07-21）
- [S39] https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html（2026-12-17，Webhook 方式 · 签名校验 / 回调地址及事件监听配置；页面更新 2026-09-11）
- [S40] https://bot.q.qq.com/wiki/agent-qqbot/（2026-12-17，Agent 接入 · 快速创建一个 QQ 机器人 / DeepSeek Harness 接入QQ Bot / 第三方 Agent 接入 / QQ 机器人权限设置 (群消息) / 常用 FAQ 指引）
- [S41] https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/rich-media.html（2026-12-17，富媒体消息概述 · 文件类型与限制 / 上传方式 / 使用 file_info 发送 / 单聊与群聊隔离 / 注意事项；页面更新 2026-07-21）
- [S42] https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/material-management.html（2026-12-17，素材管理 · 使用流程 / 限制说明 / 申请图片上传 / 完成图片上传 / 错误码 / 注意事项；页面更新 2026-10-21）
- [S43] https://bot.q.qq.com/wiki/develop/api-v2/changelog.html（2026-12-17，变更记录 · 20261211 / 20261117 / 20261028 / 20261026 / 20261021 / 20260810；页面更新 2026-12-14）
- [S44] https://bot.q.qq.com/wiki/bot_FAQ/（2026-12-17，QQ Bot常见问题答疑 · 一、机器人管理平台 / 二、机器人开发使用；页面更新 2026-12-09）
- [S45] https://registry.npmjs.org/@tencent-connect/qqbot-nodejs（2026-12-17，registry 元数据：latest 1.1.0、license、dependencies、homepage）
- [S46] https://registry.npmjs.org/@tencent-connect/qqbot-connector（2026-12-17，registry 元数据：latest 1.2.0、license UNLICENSED、dependencies）
- [S47] https://raw.githubusercontent.com/tencent-connect/qqbot-nodejs/main/USAGE.md（2026-12-17，`@tencent-connect/qqbot-nodejs` 使用指南 §3 准备工作 / §5 核心概念 / §6 QQBotOptions / §7 生命周期管理 / §9 消息发送 / §10 媒体上传与发送 / §11 C2C 流式消息 / §12 交互事件 / §13 错误处理 / §16 平台限制与最佳实践）
- [S48] https://raw.githubusercontent.com/tencent-connect/qqbot-nodejs/main/README.md（2026-12-17，`@tencent-connect/qqbot-nodejs` README · Requirements / Features / Documentation）

## 8. 机器人账号数量上限（2026-12-18 补查）

- **核实结果：§3 的数字仍然准确。** 官方 FAQ 原文："个人主体：个人认证开发者，支持创建 5 个机器人。企业主体：企业认证开发者，支持创建 10 个机器人；同一企业主体下所有认证账号共用机器人创建名额，创建上限为 50个。" 计数单位：个人主体按认证账号计 **5 个**；企业按认证账号计 **10 个**、按企业主体合计 **50 个**。来源：https://bot.q.qq.com/wiki/bot_FAQ/（2026-12-18，小节 一、机器人管理平台 › Q：为什么只能创建 5 个机器人；页面更新 2026-12-09）。
- **补充**：同一 FAQ 的 "Q：机器人是个人主体，如何迁移到我的企业主体名下" 要求 "企业主体必须预留机器人迁移名额"，印证名额在企业主体内共享，迁移需邮件 `QQ_BOT_API@tencent.com`；"Q：个人认证怎么升级企主体" 写明个人主体无法直接升级为企业主体，只能用新邮箱重新注册并认证。
- **未认证开发者能创建几个：未确认。** FAQ 只在 "Q：创建机器人显示创建失败" 提示 "请检查账户主体是否有认证"，在 "Q：如何进入QQ Bot管理端创建机器人" 写 "认证主体后，在机器人入口进入管理端"，没有给未认证的数字；其指向的 "主体认证" 文档 `bot_new_product-intro` 现已重定向到 https://bot.q.qq.com/wiki/develop/api-v2/（启动接入页，无相关内容，2026-12-18）。
- **能否提升**：FAQ 没有提供个人 5 个或企业 50 个的提额途径；可做的只有把个人主体机器人迁移到企业主体（受企业剩余名额限制）。

## 9. 媒体与引用：开放平台事实与参考（2026-12-20 补查）

> 目的：为 [设计 §12「媒体与引用设计」](../design/qq.md#12-媒体与引用设计2026-12-20-追加) 提供「图片 / 文件 + 引用」的事实依据。
> 官方页面访问日期均为 **2026-12-20**。SDK 事实来自本仓库安装的 `@tencent-connect/qqbot-nodejs@1.1.0` 随包发布的
> TypeScript 源码 `src/`（与 `dist/` 一一对应；调研 §2.6 的 [S49] 读的是 `dist/`，结论一致）。新增出处编号从 [S50] 起，清单在 §9.9。
>
> 与 §6.4 的关系：§6.4 当时把上传上限标为「SDK 与官方不一致，未确认」，本节用官方接口页补齐——**二进制直传 ≤ 5 MB、
> 分片上传是官方推荐路径、没有 multipart**，并补充入站附件 / 被引用附件的字段定义。

### 9.1 新增来源

| 简称 | 路径 / 版本 |
|---|---|
| `SDK` | `node_modules/@tencent-connect/qqbot-nodejs@1.1.0`：`src/QQBot.ts`、`src/protocol/api/{api-client,media,media-chunked,retry,routes}.ts`、`src/protocol/gateway/event-dispatcher.ts`、`src/protocol/types.ts`、`src/protocol/utils/file-utils.ts`、`src/middleware/quote-ref.ts`、`USAGE.md` |
| `dsh-im` | 仓库 `https://github.com/xmanrui/dsh-im` @ `608e46c`，`src/channels/qq/qq-bridge.mjs`、`src/channels/shared/file-download.mjs` |
| `DH` | 仓库 `https://github.com/deepseek-ai/deepseek-harness` @ `9e7a095`，`vendor/im/adapter-qq/src/decode.ts` |

### 9.2 入站附件：形状、鉴权与有效期

- **形状**：事件体 `attachments[]`，每项 `MessageAttachment { url, filename?, width?, height?, size?, content_type, voice_wav_url?, asr_refer_text? }`（单聊事件页 [S54]；群 @ 事件页字段相同 [S33]）。SDK 原样透传到归一化消息的 `msg.attachments`（`event-dispatcher.ts:219, 248, 273, 305`；类型 `InboundAttachment` `:20-33`）[S56]。
- **`content_type` 取值**：官方列出 `voice`（语音）、`image/jpeg`、`image/png`、`image/gif`、`video/mp4`、`file`（"群文件"）[S54]。注意文件类的值是字面量 `file`，**不是 MIME 类型**。
- **单聊与群一致**：`C2CMessageEvent` 与 `GroupMessageEvent` 都声明 `attachments?: RawMessageAttachment[]`（`types.ts:319-330`、`:345-373`）[S56]；两个事件页的 `MessageAttachment` 结构相同 [S54][S33]。
- **鉴权**：官方只写「附件下载 URL」，没有说明是否需要带 token——**未查到**。两处参考实现都是不带任何头直接 GET：dsh-im `fetchQqFileBuffer`（`qq-bridge.mjs:257-269`，`redirect: 'follow'`，整读）[S57]；DH 把 `url` 当元素 `src` 交给宿主拉取（`decode.ts:401-432`）[S58]。
- **有效期**：官方没有给出 URL 的有效期——**未查到**。dsh-im 的注释写「被引用文件的下载 URL 是为引用快照签名的，排队的回合可能活过它」（`qq-bridge.mjs:326-330`），因此它在消息被接受时立即预取引用文件 [S57]。本设计同样在收到消息后立即下载（设计 §12.4），不缓存 URL。
- **URL 形态**：dsh-im 处理了协议相对 URL（`//…` → 补 `https:`，`qq-bridge.mjs:258`），并把图片下载限制在平台 host 白名单 `QQ_IMAGE_HOSTS = ['.myqcloud.com', '.qpic.cn', '.qq.com', '.qq.com.cn', '.tencentcos.com', '.ugcimg.cn']`（`:115-122`）[S57]。URL 来自平台推送而非用户文本，本 backend 不做 host 白名单。
- **入站大小上限**：官方**未查到**。`size` 字段给出字节数，可用来预判但不作为拒绝依据（设计 §12.4）。

### 9.3 引用：平台表示与被引用消息的附件

- **表示**：`message_scene.ext` 里的 `ref_msg_idx=<idx>`，加上 `msg_elements[]` 里 `message_type: 103`（引用消息）的元素，其 `content` 是被引用正文 [S54][S35]。SDK `parseRefIndices` 把 ext 的 `ref_msg_idx` 与元素的 `msg_idx` 归一成 `msg.refMsgIdx`（`event-dispatcher.ts:140-180`）[S56]；本 backend 现有取法见设计 §3.5。
- **被引用消息的附件**：官方 `MsgElement` 结构声明 `attachments | [](MessageAttachment) | 该元素携带的附件` [S54]（官方三个示例都没有带附件的引用）。SDK 类型同样声明 `InboundMsgElement.attachments`（`event-dispatcher.ts:36-43`、`types.ts:296-308`），其自带的 `quote-ref` 中间件就读 `msgElements[0].attachments`（`middleware/quote-ref.ts:163-169, 209-219`）[S56]。dsh-im 也读它并下载（`qq-bridge.mjs:228-255`，注释「A quoted image or file arrives in msgElements[0] with its own download URL」）[S57]。
- **相反的观察**：DH 认为被引用的附件「从这里无法重新下载」，只取文字（`decode.ts:434-471`）[S58]。真机上引用图片 / 文件时元素是否总带 `attachments[].url`——**未确认**；设计按「有 URL 就下载、没有就只有文字」处理（设计 §12.5）。
- **没有按 id 取消息的接口**：DH 注释「there is no fetch-by-id route for 群聊/单聊 messages」（`decode.ts:437-439`）[S58]；官方 API 目录里也没有 [S27]。被引用内容只能来自事件体本身。
- 被引用元素还可能带 `ark_data`（卡片）与嵌套 `msg_elements`（聊天记录，递归）[S54]；本 backend 不展开（lead 已定）。

### 9.4 出站富媒体：上传接口

单聊 `POST /v2/users/{user_openid}/files` [S51]、群聊 `POST /v2/groups/{group_openid}/files` [S52]，参数相同。官方列出三种上传方式 [S51]：

| 方式 | 请求体（JSON） | 大小 | 内存 | 来源 |
|---|---|---|---|---|
| URL 上传 | `{ file_type, url, srv_send_msg }`，平台下载转存 | 受软 / 硬限制；域名需在后台登记（§6.4 `40054010`） | 0 | [S51] |
| **二进制直传** | `{ file_type, file_name, file_data, srv_send_msg }`；`file_data` 是 JSON 字符串字段（SDK 填 base64，`media.ts:96-102`） | **≤ 5 MB**（「直接上传二进制有大小限制，需要在 5M 以内」） | **整文件进内存**（base64 再 ×4/3） | [S51][S56] |
| **分片上传合并**（官方「推荐」） | `upload_prepare` → 每片 HTTP `PUT` 到预签名 URL → `upload_part_finish` → `POST /files { upload_id, file_type, file_name, srv_send_msg }` | 受软 / 硬限制 | **每片 ≤ `block_size`**（默认 5 MB） | [S50][S51][S53] |

- **没有 multipart、没有流式请求体**：SDK `ApiClient.request` 一律 `JSON.stringify(body)` + `Content-Type: application/json`（`api-client.ts:51-55, 68-71`）[S56]；官方请求示例也是 JSON [S51][S52]。官方页面与 SDK 里**未查到**任何 `multipart/form-data` 或 chunked 请求体的上传形式。
- **`file_type` 枚举**：`1` 图片、`2` 视频（mp4）、`3` 语音（silk）、`4` 文件 [S50][S51]。
- **大小上限**（软限制 / 硬限制）[S50][S51][S52]：图片 20 MB / 200 MB；视频 30 MB / 200 MB；语音 20 MB / 200 MB；文件 200 MB / 200 MB。「超过软限制会降级为文件类型上传，超过硬限制会报错」。图片格式：概述页写 jpg / png / gif / webp / bmp [S50]，接口页写 png / jpg [S51]。
- **与 SDK 的冲突**：SDK `MEDIA_FILE_TYPE_INFO` 写图片 30 MB、文件 100 MB，二进制直传前置检查 `MAX_UPLOAD_SIZE` = 20 MB（`file-utils.ts:12-27`；USAGE §10.3 [S47]）。官方：二进制直传 ≤ 5 MB、文件 200 MB。以官方为准；SDK 的 20 MB 只是本地前置检查，分片路由阈值 `LARGE_FILE_THRESHOLD` = 5 MB 恰好与官方的二进制上限一致，所以经 SDK 发 5–20 MB 的文件不会走到二进制直传。
- **响应**：`{ file_uuid, file_info, ttl, id?, raw_url? }`；`ttl` 是 `file_info` 有效期（秒），`0` 表示长期，示例 `ttl: 300`；`id` 仅 `srv_send_msg=true` 时返回 [S51]。
- **单聊 / 群聊隔离**：两个上传接口独立，`file_info` 不能跨场景使用 [S50][S51]。
- **频率**：上传接口 50 QPS [S51][S52]；`upload_prepare` 10 QPS [S53]。
- **`srv_send_msg`**：`true` 让平台在上传后直接发送并**占用主动消息频次** [S50][S51]；本 backend 用 `false`，再自己调发送接口（被动优先）。
- **`upload_prepare`**：请求体 `file_type, file_size（string）, file_name, md5, sha1, md5_10m` 全部必填（`md5_10m` = 前 10 002 432 字节的 MD5，用于秒传）[S53][S50]；响应 `upload_id, block_size（string，默认 5 MB）, parts[] { index, presigned_url, block_size }, upload_config { concurrency = 1, retry_timeout = 300, retry_delay = 1 }` [S53]。
- **分片索引约定冲突**：官方写 `parts[].index`「从 0 开始」，示例的预签名 URL 里却是 `partNumber=1` [S53]；SDK 按 1-based 算偏移 `offset = (index - 1) * block_size`（`media-chunked.ts:159-162`）[S56]。以哪个为准**未确认**；用 SDK 时按它的约定跑，真机验证分片路径。
- **日额度**：`upload_prepare` 有日额度，命中返回 `40093002`「超过今天发送文件容量上限」[S51]；SDK 抛 `UploadDailyLimitExceededError`（`media-chunked.ts:43-53, 245-249`；USAGE §13.2 / §16.1 [S47]）[S56]。额度数字**未查到**。

### 9.5 出站：发送 `msg_type: 7`

- 请求体 `msg_type: 7, media: { file_info }, msg_id?, msg_seq?`，可选 `message_reference` [S55]；与文本**同一个接口**（`/v2/groups/{group_openid}/messages`、`/v2/users/{user_openid}/messages`），所以带 `msg_id` 的被动回复额度（单聊 4 条 / 群 5 或 50 条 / 60 分钟，§4.1 [S30][S31][S32]）同样适用。官方没有对媒体消息单独说明——按同一接口推断。
- `content` 字段官方只定义「msg_type=0 时为全文」[S55]；`msg_type: 7` 的官方示例没有 `content`。SDK `sendMediaMessage` 支持可选 `content`（注释「Optional caption」，`media.ts:166-188`）[S56]，QQ 客户端是否把它显示为图文说明**未确认**。本 backend 不合并 caption（lead 已定），不传 `content`。
- **错误码** [S51][S52][S53][S55]：`304080` 文件信息无效（`file_info` 过期或场景不符）、`40034004` 富媒体信息转存失败、`850019` 不支持的文件格式、`850031` 上传文件超过大小限制、`850027` 发送数据超时、`850026` 下载原始文件失败（URL 上传）、`40093001` 分片通道异常请重试、`40093002` 日额度、`22006` 消息类型与内容不匹配、`10000` 不支持的操作。

### 9.6 SDK 封装与内部行为

- **`bot.uploadMedia({ target, fileType, url? | fileData? | buffer? | localPath?, fileName?, srvSendMsg?, onProgress? })`**（`QQBot.ts:1111-1177`）：`localPath` 先 `stat`（`computeSourceSize`，`:1287-1310`），`size >= LARGE_FILE_THRESHOLD`（5 MB）→ `chunkedMediaApi.uploadChunked`（`:1142-1161`）；否则 → `mediaApi.uploadMedia`，整读 `fs.promises.readFile` → base64 → `file_data`（`media.ts:96-102`）[S56]。
- **`bot.sendMedia / sendImage / sendFile`** = `uploadMedia({ srvSendMsg: false })` + `mediaApi.sendMediaMessage`（`QQBot.ts:1182-1271`）[S56]。`mediaApi` 是 public readonly（`QQBot.ts:314`），可单独调 `sendMediaMessage(scope, targetId, fileInfo, creds, { msgId, eventId, content? })` → `msg_type: 7` + `msg_seq` + `msg_id`（`media.ts:166-188`）；凭据用 `bot.getCredentials()`（`:459`）。
- **分片实现**：`computeHashes` 用 `createReadStream` 流式算 md5 / sha1 / md5_10m（读一遍，`media-chunked.ts:352-394`）；每片 `readPart` 用 `Buffer.alloc(length)` 按偏移从文件读（`:338-350`），`putToCOS` 用 `https.request` PUT 整片（`:404-445`）；并发默认 1（`:84`）。整文件不进内存。
- **内置重试**（`retry.ts`；USAGE §13.4 [S47]）[S56]：`POST /files` 3 次指数退避（`UPLOAD_RETRY_POLICY`，错误信息含 "400" / "timeout" 的不重试，`retry.ts:109-123`）；`upload_part_finish` 快速 3 次，命中 `40093001` 后进入持久重试循环，最长 `retry_timeout`（默认 300 s，上限 10 min，`retry.ts:137-157`）；`complete_upload` 3 次；COS PUT 每片最多 3 次、每次 300 s 超时（`media-chunked.ts:86-87, 398-403`）。
- **超时**：`ApiClient` 对路径含 `/files`、`/upload_prepare`、`/upload_part_finish` 的请求用 120 s，其它 30 s（`api-client.ts:13-15, 57-63`）[S56]。
- **取消**：`uploadMedia` 不接受 `signal`；`onProgress` 在每片完成后同步调用（`media-chunked.ts:188-193`），在里面抛错即可终止后续分片（dsh-im 的做法 `qq-bridge.mjs:481-484`）[S57]；二进制直传路径没有进度钩子。
- **上传缓存**：内存 LRU + TTL，键 = 内容 hash + `(scope, targetId, fileType)`（`upload-cache.ts`；`QQBot.ts:367-420`）[S56]，命中返回缓存 `file_info`。无害，不关闭。
- **文件名**：FILE 类型经 `sanitizeFileName`（`file-utils.ts:109-120`）；SDK 只在 `file_type === 4` 时发 `file_name`（`media.ts:129-131`）——官方说二进制上传 / 分片上传 `file_name` 必填 [S51]，图片直传缺 `file_name` 是否被拒**未确认**（以 SDK 为准，真机验证）。
- **事件分发**：`emit` 对每个 handler `await Promise.resolve(handler(...))`（`QQBot.ts:506-519`），中间件链再 `await emit`（`:768-793`）；USAGE §16.3 明确「不要在 message 回调里阻塞，下一条消息会一直等」[S47]。入站处理若要异步下载，必须立刻返回、把工作挪到自己的串行链上（设计 §12.4）。

### 9.7 上传形态结论：整读 vs 流式

| 问题 | 结论 | 依据 |
|---|---|---|
| 有 multipart 吗 | **没有**。`POST /files` 是 JSON（`file_data` base64 字符串）或 URL | [S51][S56] |
| 有 HTTP 流式请求体吗 | **没有** | 同上 |
| 二进制直传是什么形态 | **整读**，官方上限 **5 MB**（不是 SDK 的 20 MB） | [S51] |
| 大文件怎么办 | **分片上传**：先流式算 3 个哈希（读一遍），再逐片读 `block_size`（默认 5 MB）PUT 到预签名 URL；内存与文件大小无关 | [S50][S53][S56] |
| 最简实现 | `bot.uploadMedia({ localPath })` 一次调用自动路由：< 5 MB 整读、≥ 5 MB 分片 | `QQBot.ts:1134-1161` [S56] |
| 代价 | SDK 内置重试让单次上传的最坏时长达到分钟级（`upload_part_finish` 持久重试最长 10 min）；分片索引约定与官方文档冲突（§9.4）；`upload_prepare` 有日额度 | [S56][S53][S51] |

所以 lead 的例外条件成立但范围更窄：只有 **< 5 MB 的二进制直传**是整读（平台上限 5 MB）；≥ 5 MB 走分片，不整读。本 backend 不需要自己写分片协议。

### 9.8 dsh-im 与 DH 适配器的做法（只取思路）

- **入站附件**：`qqAttachmentSources`（`qq-bridge.mjs:272-309`）把 `attachments[]` 变成惰性下载源：`image/*`（或文件名匹配图片后缀）→ image（`fetchImageBuffer`，带 host 白名单与 `maxBytes`）；其它 → file（`fetchQqFileBuffer`，整读成 Buffer）[S57]。语音：`asr_refer_text` 作为 `[voice] …` 文本拼进正文（`:341-354`）[S57]。
- **引用附件**：`qqReplyReference`（`:232-255`）读 `msgElements[0].attachments`；`qqQuotedMediaSources`（`:318-324`）只取 image / file 且有 URL 的，最多 4 个（`QUOTED_MEDIA_LIMIT`）；引用文件在消息被接受时预取（`prefetchQuotedMedia`，`:331-338`，理由见 §9.2），引用图片保持惰性 [S57]。
- **出站**：`sendQqMedia`（`:467-491`）调 `bot.sendImage / sendFile(target, { buffer })`——先 materialize 成 Buffer（整读）再交给 SDK；≥ 5 MB 时 SDK 仍会走分片（`computeSourceSize` 对 buffer 也判断）；`onProgress: () => waitSignal.throwIfAborted()` 用来在 abort 时终止分片循环 [S57]。`qq-runtime.mjs` / `qq-controller.mjs` 本身不含媒体代码，媒体全在 `qq-bridge.mjs`。
- **DH 适配器**：入站 `decodeAttachment`（`decode.ts:401-432`）把 `attachments[]` 变成 `<img src> / <audio src> / <video src> / <file src>` 元素，下载由宿主做；引用只取文字（`:434-471`）；出站 `prepare.ts` 自己实现了上传流程（§6.4 [S13]）[S58]。

### 9.9 新增引用清单

### 网页来源（访问日期 2026-12-20）

- **[S50]** https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/rich-media.html（富媒体消息概述 · 支持的消息类型 / 文件类型与限制 / 上传方式 / 分片上传（推荐）/ URL 上传 / 使用 file_info 发送 / 单聊与群聊隔离 / 注意事项；页面更新 2026-07-21）
- **[S51]** https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_files.post.html（单聊富媒体上传 · 支持的上传方式 / 推荐流程 / 注意事项 / 请求体 / 响应体 / 错误码；页面更新 2026-10-09）
- **[S52]** https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html（群聊富媒体上传 · 同上；页面更新 2026-10-09）
- **[S53]** https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_id_upload_prepare.post.html（单聊富媒体预上传 · 请求体 / 响应体 / UploadPart / UploadConfig / 错误码；页面更新 2026-08-10）
- **[S54]** https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/c2c_message_create.html（单聊消息事件 · 事件体 / MessageAttachment / MsgElement / 示例 3（引用）；页面更新 2026-11-16）
- **[S55]** https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html（发送群聊消息 · 请求体 `msg_type` / `content` / `media` / 错误码；2026-12-20 重读，页面更新 2026-11-27）

### SDK 与仓库来源

格式：`包名@版本:路径:行号`（路径相对于 `node_modules/@tencent-connect/qqbot-nodejs/`）。

- **[S56]** `@tencent-connect/qqbot-nodejs@1.1.0`：`src/protocol/api/api-client.ts:13-15, 51-55, 57-63, 68-71`（默认超时、JSON 头、上传类请求 120 s、`JSON.stringify(body)`）；`src/protocol/api/media.ts:96-102`（buffer / localPath → base64）, `:104-110`（20 MB 前置检查）, `:120-131`（请求体字段，`file_name` 只在 FILE 类型）, `:136-145`（`uploadRequest: true`、`file_data` 脱敏）, `:166-188`（`sendMediaMessage`：`msg_type: 7`、可选 `content`）；`src/protocol/api/media-chunked.ts:1-10`（四步流程）, `:43-53`（`UploadDailyLimitExceededError`）, `:84-88`（并发 1、PUT 300 s、`md5_10m` 大小）, `:105-219`（`uploadChunked`）, `:159-194`（分片偏移 `(index - 1) * block_size`、`onProgress`）, `:221-251`（`upload_prepare` 与回退码）, `:338-350`（`readPart`）, `:352-394`（`computeHashes` 流式）, `:398-445`（COS PUT 重试与 `https.request`）；`src/protocol/api/retry.ts:109-135`（三条重试策略）, `:137-157`（持久重试、`40093001` / `40093002`）；`src/protocol/api/routes.ts:21-39`（路径模板）；`src/protocol/utils/file-utils.ts:12-27`（大小常量）, `:109-120`（`sanitizeFileName`）；`src/QQBot.ts:313-315`（public `messageApi` / `mediaApi` / `chunkedMediaApi`）, `:459`（`getCredentials`）, `:506-519`（`emit` 逐个 await handler）, `:768-793`（中间件链）, `:1111-1177`（`uploadMedia` 与 5 MB 路由）, `:1182-1271`（`sendMedia` / `sendImage` / `sendFile`）, `:1287-1310`（`computeSourceSize`）；`src/protocol/gateway/event-dispatcher.ts:20-33`（`InboundAttachment`）, `:36-43`（`InboundMsgElement.attachments`）, `:140-180`（`parseRefIndices`）, `:206-227` 与 `:281-315`（C2C / 群事件归一化，`attachments` 与 `msgElements` 透传）；`src/protocol/types.ts:286-294, 296-308, 319-330, 345-373`；`src/middleware/quote-ref.ts:163-169, 209-219`（读 `msgElements[0].attachments`）；`USAGE.md:376-485`（§10 媒体上传与发送）, `:600-614`（§13.2）, `:621-629`（§13.4 重试）, `:784-799`（§16.1 / §16.2）
- **[S57]** `dsh-im @ 608e46c:src/channels/qq/qq-bridge.mjs:115-122`（`QQ_IMAGE_HOSTS`）, `:200-222`（`isQqImageAttachment` / `qqAttachmentKind`）, `:228-255`（`qqReplyReference`）, `:257-269`（`fetchQqFileBuffer`）, `:272-309`（`qqAttachmentSources`）, `:311-324`（`qqQuotedMediaSources`）, `:326-338`（`prefetchQuotedMedia` 与签名 URL 注释）, `:341-354`（`qqInboundMessage`，语音转写）, `:467-499`（`sendQqMedia` / `sendQqImage` / `sendQqFile`）；`src/channels/shared/file-download.mjs:25-64`（`fetchFileStream`）
- **[S58]** `deepseek-harness @ 9e7a095:vendor/im/adapter-qq/src/decode.ts:401-432`（`decodeAttachment`）, `:434-471`（`decodeQuote`，只取文字）
