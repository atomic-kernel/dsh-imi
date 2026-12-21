# 企业微信智能机器人（WebSocket 长连接）接入调研

> 调研日期：2026-12-17。范围：企业微信**智能机器人**的「API 模式 → 长连接」接入方式（群聊 @ 机器人、单聊）。
> 每条事实都标注来源 `[Sn]`，来源清单见 §7。查不到或来源冲突的地方明确写「未确认」。
> 调研时仓库里的 `backends/wecom/docs/protocol.md`、`backends/wecom/docs/README.md` 只作为线索，下文所有结论都回到 §7 的来源重新核实；与它们不一致的地方在 §6.4 单独列出。这两份是调研时的旧文档（旧实现的文档），在按新设计重写 backend 时现已删除；现行的文档是同一 backend 目录下的 `backends/wecom/README.md`（面向用户）以及 `backends/wecom/docs/design/` 下的设计文档（`wecom.md`）。

## 1. 来源与版本

### 1.1 仓库来源（本地只读克隆）

| 简称 | 仓库 | commit | 用到的路径 |
| --- | --- | --- | --- |
| `deepseek-harness` | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | `packages/connector/wecom/*`、`packages/experimental/im-bundle/README.zh.md`、`vendor/im/adapter-*/package.json` |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | `src/channels/wecom/*`、`src/channels/wecom-app/*`、`package.json`、`README.md`、`docs/方案/Issue-339-*.md` |
| `aibot-node-sdk` | 官方 SDK 仓库 `WecomTeam/aibot-node-sdk`（经 raw.githubusercontent.com 读取，未克隆） | `80615b987ef69c6028ad764924609247c0725955`（`main`，2026-04-07） | `README.md`、`package.json`、`src/ws.ts`、`src/client.ts`、`src/types/*.ts` |

### 1.2 网页来源

企业微信开发者中心 `developer.work.weixin.qq.com`（智能机器人文档簇、全局错误码、群机器人文档）、企业微信帮助中心 `open.work.weixin.qq.com/help2`、npm registry。全部于 2026-12-17 访问，URL 与小节名见 §7。

### 1.3 版本事实

- 官方 Node SDK 包名 `@wecom/aibot-node-sdk`，npm `latest` 为 **1.0.7**（发布于 2026-05-12），运行依赖 `axios ^1.6.7`、`eventemitter3 ^5.0.1`、`ws ^8.16.0`，`engines` 字段为空 [S46]。
- GitHub `main`（commit `80615b9`，2026-04-07）的 `package.json` 仍是 **1.0.6**，仓库无 tag：公开源码比 npm 发布包落后一个版本。下文引用的 SDK 源码行号以 `80615b9` 为准 [S34][S47]。
- `dsh-im` 锁定 `@wecom/aibot-node-sdk` **1.0.7** [S10]；调研时旧文档 `protocol.md`（已删除）也以 1.0.7 为依据。

## 2. 连接与收发消息

### 2.1 接入方式：先把产品形态分清

企业微信里和「机器人」有关的产品形态容易混淆，调研涉及的来源分别对应不同形态：

| 形态 | 接入方式 | 凭据 | 在来源中的位置 |
| --- | --- | --- | --- |
| **智能机器人（API 模式 → 长连接）** | WebSocket 长连接，官方 SDK `WSClient` | `BotID` + `Secret` | `dsh-im` 的 `src/channels/wecom` [S11][S23]；官方文档 [S35] |
| 智能机器人（API 模式 → 回调地址） | HTTP 回调（Webhook），消息需加解密 | `URL`、`Token`、`EncodingAESKey` | 官方文档 [S36][S45]；`dsh-im` 未实现这一子形态 |
| 企业内部自建应用 | HTTP 回调 + `qyapi.weixin.qq.com` cgi-bin API | 企业 ID、`AgentId`、`Secret`、`Token`、`EncodingAESKey` | `dsh-im` 的 `src/channels/wecom-app` [S21][S22][S23] |

群聊里的「消息推送」webhook 机器人（`cgi-bin/webhook/send`）是第四种形态，与智能机器人无关，本文只在 Markdown 一节引用它的语法清单作对照 [S42]。

**关于首选来源 `deepseek-harness` 的结论（如实写明）**：`packages/connector/wecom` **不是** WebSocket 长连接实现，也不是任何一种消息收发通道。它是一个「CLI 应用插件」：安装固定版本的官方 `@wecom/cli`（1.3.4），把 `wecom-cli` 可执行文件的绝对路径告诉模型，注册 `wecom` skill，并在插件页提供扫码授权（`wecom-cli auth init`）[S1][S2][S3][S4]。可执行文件来自 `@wecom/cli` 的平台二进制包（如 `@wecom/cli-darwin-arm64`），因此只支持 macOS 与 Windows x64 [S7][S1]。skill 的子指南在加载时从上游 `WecomTeam/wecom-cli` 的固定提交下载 [S6]。收发消息由模型按 `wecomcli-message` 子指南自行调用 CLI 完成，插件本身没有任何收发代码 [S1]。

`deepseek-harness` 的通用 IM 层（`packages/experimental/im*` 与 `vendor/im`）也没有企业微信适配器：IM 组合包只注册飞书/Lark 与 QQ 平台 [S8]，`vendor/im` 只有 lark、qq、telegram 三个 adapter [S9]。对该克隆全文检索 `wecom|qyapi|企业微信`，命中的只有 `packages/connector/wecom` 与连接器页面的 UI 代码。

因此，下文关于长连接的协议事实主要来自官方开发者文档 [S35]–[S40] 与官方 SDK 的 README/源码 [S24]–[S34]，并以 `dsh-im` 的实现作为实践佐证。

### 2.2 建立连接

- 连接地址：`wss://openws.work.weixin.qq.com`；私有部署企业需要在管理端查看自己的长连接地址 [S35][S24]。
- API 模式只能在「长连接」与「设置接收消息回调地址」中二选一，切换到另一种会使原方式失效 [S35]。
- 连接建立后发送订阅帧做身份校验 [S35]：

```json
{ "cmd": "aibot_subscribe", "headers": { "req_id": "REQUEST_ID" },
  "body": { "bot_id": "BOTID", "secret": "SECRET" } }
```

  响应为 `{ "headers": { "req_id": "..." }, "errcode": 0, "errmsg": "ok" }`。该请求有频率保护，订阅成功后不要反复请求 [S35]。
- **每个机器人同一时间只能保持一个有效长连接**；新连接完成订阅后会把旧连接踢掉，旧连接收到 `disconnected_event` 后被服务端断开。官方建议业务层避免多连接，高可用用主备切换 [S35]。
- 心跳：发送 `{ "cmd": "ping", "headers": { "req_id": "..." } }`，建议每 30 秒一次；长时间无心跳服务端会断开；断线重连需自行实现 [S35]。
- 官方对长连接与 Webhook 的对比：长连接无需公网 IP、无需加解密、延迟低；代价是需要维护心跳与断线重连 [S35]。

SDK 行为（源码核实）：建连后自动发认证帧；指数退避重连，基础延迟 1000 ms、上限 30000 ms；默认最多重连 10 次（`-1` 为无限）；认证失败单独计数，默认最多 5 次（`maxAuthFailureAttempts`）；心跳默认 30000 ms；连续 2 次未收到 pong 判定连接失效；收到 `disconnected_event` 时置 `isManualClose = true`，**不再自动重连** [S29][S30][S24]。

### 2.3 接收消息事件

企业微信通过长连接推送 `cmd: "aibot_msg_callback"`，`headers.req_id` 在回复消息时需要透传 [S35]。`body` 字段：

| 字段 | 说明 | 来源 |
| --- | --- | --- |
| `msgid` | 本次回调的唯一标志，用于排重（可能因网络原因重复回调） | [S35][S36] |
| `aibotid` | 智能机器人 BotID | [S35] |
| `chattype` | `single` 单聊 / `group` 群聊 | [S35] |
| `chatid` | 会话 ID，**仅群聊返回** | [S35] |
| `from.userid` | 发送者 userid。机器人创建者是企业超级管理员时为明文，否则是企业主体下的加密 userid（可用自建应用接口转明文） | [S35][S44] |
| `msgtype` | `text` / `image` / `mixed` / `voice` / `file` / `video` | [S35][S36] |
| `text.content` | 文本正文；群聊里保留触发投递的 `@机器人名` 前缀，官方示例为 `"@RobotA hello robot"` | [S35][S36] |
| `mixed.msg_item[]` | 图文混排，子项 `msgtype` 为 `text` 或 `image` | [S36] |
| `voice.content` | 语音转文字后的文本 | [S36] |
| `image` / `file` / `video` | 含 `url`（5 分钟内有效）和 `aeskey` | [S35] |
| `quote` | 用户引用了其他消息时出现；`msgtype` 为 `text/image/mixed/voice/file/video`，并带对应结构体。`dsh-im` 从中取文本与附件，被引用的文件带有自己的下载 `url` 和 `aeskey` | [S36][S14] |
| `compat_info` | 有此字段表示非普通用户消息：`source` 为 `ai_assistant`（智能助理）或 `channel`（频道） | [S35][S36] |
| `response_url` | 「支持主动回复消息的临时 url」。只出现在回调模式的文档里；长连接文档的 `aibot_msg_callback` 示例**没有**这个字段，SDK 类型里标为可选 | [S36]（有）/ [S35]（无）/ [S33]（可选） |

要点：

- **群聊与私聊的区分**靠 `chattype`；私聊的会话标识是 `from.userid`，群聊是 `chatid`——主动发送时「单聊填用户的 userid，群聊填对应群聊回调事件中获取的 chatid」[S35]。
- **@ 提及没有独立字段**：官方回调结构里没有 mention 列表，@ 信息只体现在正文前缀。SDK 的消息类型定义里也只有 `chattype`、`chatid`、`from.userid`、`quote` 等，没有 mention 字段 [S33]。
- 长连接模式下支持的入站类型及场景：`text`、`mixed`（群聊 @ 或单聊）；`image`、`voice`、`file`、`video` **仅单聊** [S35][S36]。文件、视频回调最大 100 MB [S36]。
- 长连接模式下**不再有流式刷新回调**（`msgtype: "stream"` 的刷新推送只属于回调模式），流式更新需由开发者主动推送，直到 `finish=true` [S35][S36]。

### 2.4 发送消息

长连接有四类发送命令 [S35][S28]：

| 场景 | `cmd` | 关键约束 |
| --- | --- | --- |
| 回复用户消息 | `aibot_respond_msg` | `req_id` 透传消息回调的 `req_id`；支持流式、模板卡片、markdown、文件、语音、图片、视频；暂不支持 `msg_item` 字段 [S35] |
| 回复欢迎语 | `aibot_respond_welcome_msg` | 仅用于 `enter_chat` 事件，需在 **5 秒内**发送；这是唯一支持 `msgtype: "text"` 的回复 [S35] |
| 更新模板卡片 | `aibot_respond_update_msg` | 仅用于 `template_card_event`，需在 **5 秒内**发送 [S35] |
| 主动推送 | `aibot_send_msg` | 无需回调帧，`req_id` 自行生成 [S35] |

**怎样发送文本消息**——官方 `aibot_send_msg` 请求示例 [S35]：

```json
{ "cmd": "aibot_send_msg",
  "headers": { "req_id": "REQUEST_ID" },
  "body": { "chatid": "CHATID", "chat_type": 1, "msgtype": "markdown",
            "markdown": { "content": "这是一条**主动推送**的消息" } } }
```

- `body.chatid` 必填；`body.chat_type` 可选：`1` 单聊（userid）、`2` 群聊、`0` 或不填表示兼容模式（优先按群聊解析），官方建议显式设置 [S35]。
- **主动发送没有纯文本类型**：字段说明里 `msgtype` 支持 `template_card` 与 `markdown`，另有文件/图片/语音/视频四种媒体类型，没有 `text` [S35]。SDK 的 `SendMsgBody = SendMarkdownMsgBody | SendTemplateCardMsgBody | SendMediaMsgBody`，同样没有 text 分支 [S31]。
- 官方同一页里的小矛盾：字段说明写「支持 template_card、markdown」，而「消息类型格式说明」表又列出 file/image/voice/video；SDK 类型里有 `SendMediaMsgBody`，说明媒体类型也可用 [S35][S31]。

SDK 调用方式 [S25][S32]：

```ts
client.sendMessage(chatid, { msgtype: 'markdown', markdown: { content } })   // 主动
client.replyStream(frame, streamId, content, finish)                        // 被动 / 流式
```

`sendMessage` 内部只是把 `{ chatid, ...body }` 发出，**不设置 `chat_type`**，即走兼容模式（优先按群聊解析）[S32]。

`dsh-im` 的实践：立即回复优先用 `replyStream(frame, streamId, 第一段, true)` 发完，其余分段用 `sendMessage`；`replyStream` 失败时整体退回 `sendMessage` [S15]。流式消息在首次发送后 10 分钟内必须 `finish=true`，否则后续更新被拒（errcode `846608`），因此 `dsh-im` 每 8.5 分钟轮换一张新的流式卡片 [S17][S35]。

### 2.5 单条消息长度上限

| 内容 | 上限 | 来源 |
| --- | --- | --- |
| 主动推送 `markdown.content` | **20480 字节**，UTF-8 | [S35][S38] |
| 流式 `stream.content` | **20480 字节**，UTF-8 | [S37][S25] |
| `markdown.feedback.id` | 256 字节 | [S35] |
| 视频消息 `title` / `description` | 官方文档写 64 / 512 字节；SDK 注释写 title 128 字节，两者不一致 | [S35][S31] |
| 入站用户文本 | **未确认**：官方文档未给出入站文本长度上限 | — |
| 自建应用文本（对照） | 2048 字节 | [S21][S40] |

`dsh-im` 用的 18000 字节/段是它自己的保守预算（`MAX_REPLY_BYTES = 18_000`），不是官方上限 [S13]；官方上限 20480 字节比它多 2480 字节。

### 2.6 官方 SDK：包名、版本与安装

- 包名 `@wecom/aibot-node-sdk`，安装命令 `npm install @wecom/aibot-node-sdk` [S24][S46]。
- 最新版 1.0.7（2026-05-12）；同时输出 CJS/ESM，附 TypeScript 类型 [S46][S24]。
- **安装要求未确认**：npm 元数据的 `engines` 为空 [S46]，README 没有写 Node 版本要求 [S24]。`dsh-im` 自身要求 Node `>=22.19`，但那是 `dsh-im` 的要求，不是 SDK 的 [S10]。
- 关键选项（`WSClientOptions`）：`botId`、`secret`（必填）；`reconnectInterval`（默认 1000）、`maxReconnectAttempts`（默认 10，`-1` 无限）、`maxAuthFailureAttempts`（默认 5，`-1` 无限）、`heartbeatInterval`（默认 30000）、`requestTimeout`（默认 10000）、`wsUrl`（默认 `wss://openws.work.weixin.qq.com`）、`wsOptions`（TLS 选项）、`maxReplyQueueSize`（默认 500）、`logger` [S29][S26]。README 的选项表漏列了 `maxAuthFailureAttempts`、`maxReplyQueueSize`、`scene`、`plug_version`，以源码为准 [S29][S26]。
- 回执超时：SDK 对每个发送命令等待回执，`replyAckTimeout = 5000` ms，超时按失败处理 [S30]。
- 事件：`connected`、`authenticated`、`disconnected`、`reconnecting`、`error`、`message`（全部类型）、`message.text|image|mixed|voice|file|video`、`event`、`event.enter_chat|template_card_event|feedback_event` [S27]。

## 3. 登录与注册（从零开始）

### 3.1 谁能创建：权限与管理员审批

- 管理员配置入口：企业微信管理后台 → **智能专区 → 智能机器人 → 权限管理 → 「API 模式管理」**，其中有「可配置长连接方式接入的成员」配置项，由管理员自行授权 [S41]。
- 默认值：通讯录人数 **> 1000** 的企业默认为空（任何成员都不能配置长连接机器人）；**≤ 1000** 的企业默认与「机器人创建权限」的成员一致 [S41]。
- 无权限成员在创建页**看不到 Bot ID 和 Secret**，页面提示「获取 Bot ID 和 Secret，需联系管理员开通『长连接』权限」；成员可向企业超级管理员提交审批单申请，审批通过后自动获得权限 [S41]。
- 管理员及具备创建智能机器人权限的成员都可以创建 [S41]。
- 结论：**是否需要管理员审批取决于企业规模与管理员的配置**——中小企业默认不需要，大企业默认需要（或由管理员直接授权）。

### 3.2 创建机器人并取得凭据（官方步骤）

来自帮助中心「如何获取 Bot ID 和 Secret」[S41]：

1. 打开企业微信客户端，进入 **工作台 → 智能机器人**，点击 **创建机器人 → 手动创建**。
2. 进入创建页面后，选择 **API 模式创建**。
3. 在 API 配置页面，选择连接方式为 **「使用长连接」**。
4. 配置完成后，页面自动生成并展示 **Bot ID 和 Secret**，需要妥善保存。
5. 补充配置机器人**可见范围**，其余保持默认；API 模式暂不支持预览与调试，直接保存。

开发者文档的表述是「在企业微信管理后台，进入智能机器人的配置页面，开启『API 模式』并选择『长连接』方式」[S35]。另一处文档给出的后台入口是「工作台 → 智能机器人 → 找到对应 API 模式机器人 → 编辑」[S43]。

创建完成后，在「工作台 → 智能机器人 → 详情 → 去使用 → 发消息」可以找到机器人并发消息 [S41]。

### 3.3 凭据

| 凭据 | 含义 | 来源 |
| --- | --- | --- |
| `BotID` | 智能机器人的唯一标识 | [S35] |
| `Secret` | **长连接专用**密钥，用于身份校验；与回调模式的 `Token` / `EncodingAESKey` 不同 | [S35] |

获取方式：在创建/配置页面展示 [S41]。代码里对应 SDK 的 `botId` 与 `secret` 两个必填选项 [S29]。

### 3.4 扫码创建（`dsh-im` 使用的替代路径）

`dsh-im` 支持两种绑定：「使用企业微信 App 扫码创建智能机器人」与「Bot ID + Secret 手动绑定」[S23]。扫码路径的实现 [S18]：

- `GET https://work.weixin.qq.com/ai/qc/generate?source=<source>&plat=<1|2|3>` → `data.scode`、`data.auth_url`（必须是 `https://work.weixin.qq.com`）；二维码有效期 5 分钟，每 3 秒轮询。
- `GET https://work.weixin.qq.com/ai/qc/query_result?scode=<scode>` → `data.status` 为 `success` 时返回 `data.bot_info.botid` 与 `data.bot_info.secret`；`expired` / `timeout` 表示过期。

官方帮助中心只描述了「使用企业微信扫描二维码 → 一键创建机器人」这一用户流程（针对 OpenClaw 插件）[S41]；这两个 HTTP 接口的请求/响应契约**在开发者文档中未找到**，目前只有 `dsh-im` 代码这一处来源——**接口契约未确认**。

### 3.5 凭据会不会过期

- **未确认**：官方长连接文档与帮助中心都没有提到 Bot ID / Secret 的有效期或轮换机制 [S35][S41]，只要求「妥善保管 Secret，避免泄露」[S35]。
- 可确认的是：Secret 是静态配置，SDK 每次连接都用同一对 `botId + secret` 重新订阅 [S24][S29]；`dsh-im` 把它长期存放在凭据存储里，只在缺失时报「企业微信机器人凭据缺失，请移除后重新扫码」[S20][S19]。
- 不要把以下两个「过期」与智能机器人 Secret 混淆：`wecom-cli` 的 `errcode 853004 cli token expired` 是 CLI 自己的 token 过期 [S5]；回调模式的 `response_url` 有效期 1 小时 [S38]。

## 4. 回复预算

### 4.1 被动回复（收到消息回调后）

- 时间窗：**收到消息回调后 24 小时内**可以往该会话回复消息 [S35]。
- 流式回复：从首次发送开始 **10 分钟内**必须完成所有刷新并设置 `finish=true`，否则消息自动结束、不能再更新 [S35]；超时后的错误码为 `846608`「流式消息更新已超过 10 分钟，不允许继续更新」[S40]。
- 同一次消息回调的所有流式回复必须使用回调中相同的 `req_id`；`stream.id` 标识同一条流式消息 [S35]。
- **每条用户消息之后能回复几条**：官方长连接文档没有规定「每条消息最多回复 N 条」，只给出 §4.3 的会话级频率 [S35]。
- 对照（回调模式）：每个 `response_url` 只能调用一次、有效期 1 小时 [S38]；「用户跟同一个智能机器人最多同时有三条消息交互中」[S36]。这两条写在回调模式文档里，是否同样适用于长连接模式**未确认**。

### 4.2 主动发送

- 命令 `aibot_send_msg`，无需回调触发；但**需要用户先在会话中给机器人发过消息**，之后机器人才能向该会话主动推送 [S35]。
- 未满足时返回 `846607`「发送消息命中限制：智能机器人发送消息频率超限，请确保用户在该会话中给机器人发过消息」[S40]。
- 每日/总量的主动发送上限：**未确认**，文档未给出 [S35]。

### 4.3 频率限额（回复与主动推送合并计算）

| 限额 | 数值 | 来源 |
| --- | --- | --- |
| 单个会话（回复 + 主动推送合计） | **30 条/分钟，1000 条/小时** | [S35] |
| 素材上传（单个机器人） | 30 次/分钟，1000 次/小时 | [S35] |
| 订阅请求 | 有频率保护，具体数值未给出 | [S35] |

超出后的表现：官方没有写明触发 30 条/分钟时返回的具体错误码 [S35]；最贴近的是 `846607`（发送消息命中限制）[S40]。`dsh-im` 把 `45009`（接口调用超过限制）映射为 `channel-rate-limit`、`48002`（API 无权限）映射为 `channel-permission` [S16]；`45009`、`48002` 是全局通用错误码 [S40]，并非智能机器人专属。

提升额度的办法：**未确认**。官方文档没有提供针对智能机器人的提额渠道 [S35]；全局错误码页提到「频率自助解封工具」，但那是面向一般服务端 API 的 [S40]。

### 4.4 智能机器人专属错误码（长连接相关）

摘自全局错误码表 [S40]：

| errcode | 说明 | 官方排查建议 |
| --- | --- | --- |
| `846601` | 机器人未开启长连接模式 | 在机器人配置中开启长连接模式 |
| `846604` | req_id 已过期 | 在有效期内使用对应 req_id（有效期长度未给出） |
| `846605` | 不合法的 req_id | 检查 req_id 是否正确 |
| `846606` | 不允许重复回复 | 该请求已回复过 |
| `846607` | 发送消息命中限制 | 频率超限，或用户未在该会话中给机器人发过消息 |
| `846608` | 流式消息更新已超时 | 已超过 10 分钟 |
| `846609` | 机器人未订阅 | 未建立长连接订阅 |
| `846610`–`846613`、`846616`、`846625`、`846697` | `biz_type`、`upload_id`、分片序号/大小、上传未完成、`task_id`、文件类型 | 按提示检查参数 |

## 5. Markdown 渲染

- **企业微信智能机器人渲染 Markdown**：回复消息、流式消息、主动推送、`response_url` 主动回复都支持 `msgtype: "markdown"`，官方说明「content 字段支持常见的 markdown 格式」[S35][S37][S38]。
- 官方示例覆盖的语法：标题（`#` / `##` / `###`）、斜体 `*x*`、加粗 `**x**`、有序/无序列表（含嵌套）、多级引用 `>` / `>>` / `>>>`、链接 `[t](u)`、图片 `![](u)`、分割线 `---`、行内代码、围栏代码块、表格 [S35][S38]。
- **怎样开启**：无需开关，直接用 `msgtype: "markdown"` 发送即可 [S35]。
- 智能机器人文档没有逐条列出语法清单；群机器人 `markdown_v2` 的语法清单与上面的示例一致（标题、斜体、加粗、列表、引用、链接、图片、分割线、代码、表格）[S42]。两者是否完全一致**未确认**，只能作为参考。
- 流式内容里若包含 `<think></think>`，客户端会展示思考过程 [S37]。
- **纯文本的表现**：智能机器人在长连接下**没有独立的纯文本类型**（除欢迎语外），所以不存在「Markdown 不支持时退回纯文本」的路径——文本只能以 markdown 发出 [S35][S31]。正文中的 `*`、`#`、反引号、下划线等字符可能被当作 Markdown 渲染。`dsh-im` 的结论相同：「当前 SDK 的主动文字接口没有独立纯文本类型」，保留 markdown 承载 [S48]。
- 老客户端的降级表现：群机器人文档注明 `markdown_v2` 在 4.1.36 以下（安卓 4.1.38 以下）显示为纯文本 [S42]；智能机器人是否同样降级**未确认**。
- 若需要更可控的排版，可用 `template_card`（模板卡片：文本通知、图文展示、按钮交互、投票、多项选择）[S35][S24]。

## 6. 其它对实现有用的事实

### 6.1 群聊里怎样判定一条消息 @ 了机器人

- 平台只把「用户群里 @ 智能机器人」的文本、图文混排、引用消息推给机器人；图片、语音、文件、视频只在单聊推送 [S36][S35]。
- 推送帧里**没有** mention 字段，@ 体现在正文开头：官方示例 `"@RobotA hello robot"`、`"@机器人 这是今日的测试情况"` [S35][S36]。
- `dsh-im` 的处理：群聊时用 `text.replace(/^\s*@\S+(?:\s+|$)/u, '').trim()` 剔除开头一个 @ 标记，并注明「Group callbacks retain the leading @bot mention」[S13]。调研时旧文档 `protocol.md`（已删除）采用同一启发式；它的已知局限（机器人名含空格、`@alice @bot` 误删）在官方文档里没有对应说明，仍属实现层假设。

### 6.2 会话续期与上下文保持

- 平台不维护对话上下文：每条消息回调独立，靠 `msgid` 去重 [S35]。
- 「24 小时回复窗」和「用户先发过消息才能主动推送」是会话级的发送前提，不是上下文 [S35]。
- 流式消息通过 `req_id`（关联回调）与 `stream.id`（关联同一条流）串联 [S35]；`846604 req_id 已过期` 说明回调的 `req_id` 有有效期，但时长**未确认** [S40]。
- `enter_chat` 事件：用户**当天首次**进入机器人单聊会话时触发一次；未回复欢迎语，当天再次进入也不再推送 [S39]。

### 6.3 文件与图片

- 入站：`image` / `file` / `video` 结构体带 `url`（5 分钟内有效）和每个 URL 唯一的 `aeskey`；文件已加密，AES-256-CBC、PKCS#7 填充至 32 字节倍数、IV 取 aeskey 前 16 字节 [S35]。SDK 提供 `downloadFile(url, aesKey)` 下载并解密 [S25]。
- 出站媒体：先用三步分片上传（`aibot_upload_media_init` / `chunk` / `finish`）换 `media_id`；分片 ≤ 512 KB（Base64 前）、最多 100 片；图片 ≤ 10 MB、语音 ≤ 2 MB、视频 ≤ 10 MB、普通文件 ≤ 20 MB；`media_id` 有效期 3 天；图片支持 png/jpg/jpeg/gif，语音 amr，视频 mp4 [S35]。
- 流式回复可在 `finish=true` 的最后一次附带最多 10 张图片（JPG/PNG，base64 前 ≤ 10 MB）[S37]。

### 6.4 与调研时旧文档的差异（已核实；protocol.md、README.md 均已删除）

| 调研时旧文档 `protocol.md` / `README.md`（现已删除）的说法 | 核实结果 |
| --- | --- |
| 「18000 bytes 是参考实现验证过的预算，主动 markdown 精确上限未在文档写明」 | 官方文档写明 `markdown.content` **最长 20480 字节** [S35][S38] |
| 「群聊 @ 依赖平台只投递 @ 消息（平台假设，不是协议保证）」 | 官方文档明确把「用户群里 @ 智能机器人」列为触发回调的场景 [S36]，这一假设有官方依据 |
| 认证失败「默认最多 5 次」、ack「5 秒」超时 | SDK 源码确认：`maxAuthFailureAttempts` 默认 5、`replyAckTimeout` 5000 ms [S30] |
| 「WeCom 主动发送没有引用参数」 | 长连接文档的 `aibot_send_msg` 字段表中确实没有引用参数 [S35] |
| 「SDK 1.0.7 的主动发送类型没有 text 分支」 | SDK 源码（`main`，1.0.6）确认 `SendMsgBody` 无 text [S31]；1.0.7 以 `dsh-im` 的实际使用为佐证 [S12] |
| README 的准备步骤「登录企业微信管理后台，进入智能机器人配置页」 | 官方步骤是在**企业微信客户端**「工作台 → 智能机器人 → 创建机器人 → 手动创建 → API 模式」；管理后台负责的是权限管理 [S41] |

### 6.5 已知的坑

- **同凭据互踢**：一个机器人只能有一个长连接，第二个进程会把第一个踢下线，且 SDK 把这种断开视为手动关闭、不会重连 [S35][S30]。`dsh-im` 为此加了短连接检测与重启退避（60 秒起、最长 600 秒）[S19]。
- **认证失败与断线重连分开计数**，默认分别 5 次 / 10 次，用尽后 SDK 报终态错误，需要重启进程 [S30]。
- **群聊发送目标解析**：SDK 的 `sendMessage` 不设 `chat_type`，走「优先按群聊」的兼容模式；官方建议显式设置 `chat_type` 以避免歧义 [S35][S32]。
- **`from.userid` 可能是密文**：机器人创建者不是超级管理员时拿到的是加密 userid，白名单需要用自建应用的 `batch/openuserid_to_userid` 接口转换，且要求成员在该应用可见范围内 [S44]。
- **欢迎语 / 卡片更新 5 秒限制**：超过 5 秒发送会被拒绝 [S35]。
- **订阅请求有频率保护**，重连风暴可能触发系统限制 [S35]。
- **媒体 URL 5 分钟过期**，入站图片 / 文件需及时下载 [S35]。
- **API 模式二选一**：切到「回调地址」模式会让长连接失效 [S35]。
- **外部群 / 客户群**：帮助中心的 OpenClaw FAQ 称「暂不支持在外部群 / 客户群中使用」[S41]；这是针对 OpenClaw 接入的回答，是否适用于所有 API 模式机器人**未确认**。

## 7. 引用清单

仓库来源格式：`仓库短名 @ commit:路径:行号`。网页来源格式：`URL（访问日期，小节名）`。commit 全称见 §1.1。

| 编号 | 来源 |
| --- | --- |
| S1 | `deepseek-harness @ 9e7a095:packages/connector/wecom/README.zh.md:12`（概述：官方 wecom-cli 封装，仅 macOS / Windows x64） |
| S2 | `deepseek-harness @ 9e7a095:packages/connector/wecom/package.json:48`（`@wecom/cli` 1.3.4） |
| S3 | `deepseek-harness @ 9e7a095:packages/connector/wecom/src/index.ts:47-69`（只注册 skill 与 cliAccounts，无收发逻辑） |
| S4 | `deepseek-harness @ 9e7a095:packages/connector/wecom/src/account.ts:10-13,37-62`（`auth init --noninteractive --no-browser`、`auth show` 的 `Status:` / `Bot ID:` 行） |
| S5 | `deepseek-harness @ 9e7a095:packages/connector/wecom/skills/wecom/SKILL.md:10-16`（errcode 853004 `cli token expired`；不索取 Bot Secret） |
| S6 | `deepseek-harness @ 9e7a095:packages/connector/wecom/src/skills.ts:10-17`（上游 `WecomTeam/wecom-cli` @ `078e7e1`） |
| S7 | `deepseek-harness @ 9e7a095:packages/connector/wecom/src/directory.ts:19-27`（平台包 `@wecom/cli-<platform>-<arch>` 的定位） |
| S8 | `deepseek-harness @ 9e7a095:packages/experimental/im-bundle/README.zh.md:12`（IM 组合包只含飞书/Lark 与 QQ 平台） |
| S9 | `deepseek-harness @ 9e7a095:vendor/im/adapter-lark/package.json`、`adapter-qq/package.json`、`adapter-telegram/package.json`（`name` 字段：仅 lark、qq、telegram 三个 adapter） |
| S10 | `dsh-im @ 608e46c:package.json`（`dependencies.@wecom/aibot-node-sdk` = 1.0.7；`engines.node` = `>=22.19`） |
| S11 | `dsh-im @ 608e46c:src/channels/wecom/wecom-runtime.mjs:2,121-126,188-194`（`WSClient` 构造参数与事件监听） |
| S12 | `dsh-im @ 608e46c:src/channels/wecom/wecom-runtime.mjs:244-247,278-284`（`sendMessage` 发 markdown） |
| S13 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:128,140-169`（`MAX_REPLY_BYTES = 18_000`、`chattype` 判定、群聊前导 @ 剔除） |
| S14 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:186-227`（`quote` 的引用附件与文本处理） |
| S15 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:1404-1436`（`#sendActive` / `#sendImmediate`：`replyStream` + `sendMessage`） |
| S16 | `dsh-im @ 608e46c:src/channels/wecom/send-error.mjs:14-15`（48002 → `channel-permission`、45009 → `channel-rate-limit`） |
| S17 | `dsh-im @ 608e46c:src/channels/wecom/stream-supervisor.mjs:3-7`（errcode 846608、10 分钟上限、卡片轮换策略） |
| S18 | `dsh-im @ 608e46c:src/channels/wecom/qr-auth.mjs:1-4,62-94`（`/ai/qc/generate`、`/ai/qc/query_result`） |
| S19 | `dsh-im @ 608e46c:src/channels/wecom/wecom-controller.mjs:15-34,144-146`（互踢检测、重启退避 60–600 秒；凭据缺失提示） |
| S20 | `dsh-im @ 608e46c:src/channels/wecom/config-store.mjs:7,23-31`（`botId` / `secretRef` 的派生与存放） |
| S21 | `dsh-im @ 608e46c:src/channels/wecom-app/wecom-app-api.mjs:5-10`（自建应用：`qyapi.weixin.qq.com`、文本 2048 字节） |
| S22 | `dsh-im @ 608e46c:src/channels/wecom-app/callback-server.mjs:240-251`（URL 验证：`msg_signature`、`timestamp`、`nonce`、`echostr`） |
| S23 | `dsh-im @ 608e46c:README.md:113-114`（企业微信 = 智能机器人长连接；企业微信应用 = 自建应用回调） |
| S24 | `aibot-node-sdk @ 80615b9:README.md:7-20`（特性：默认地址、自动认证、退避重连、文件解密） |
| S25 | `aibot-node-sdk @ 80615b9:README.md:96-112`（`WSClient` 方法一览，含 `downloadFile`；`replyStream` 最长 20480 字节见 123-136） |
| S26 | `aibot-node-sdk @ 80615b9:README.md:352-366`（配置选项表） |
| S27 | `aibot-node-sdk @ 80615b9:README.md:370-392`（事件列表） |
| S28 | `aibot-node-sdk @ 80615b9:README.md:539-555`（`WsCmd` 命令常量表） |
| S29 | `aibot-node-sdk @ 80615b9:src/types/config.ts:9-36`（`WSClientOptions` 完整定义） |
| S30 | `aibot-node-sdk @ 80615b9:src/ws.ts:49-51,67,100,246-254,378-400`（退避上限、`replyAckTimeout`、`maxAuthFailureAttempts`、`disconnected_event` 处理、重连计数） |
| S31 | `aibot-node-sdk @ 80615b9:src/types/api.ts:415-467`（`SendMsgBody` 无 text 分支；视频 title 注释 128 字节） |
| S32 | `aibot-node-sdk @ 80615b9:src/client.ts:346-353`（`sendMessage` 不设置 `chat_type`） |
| S33 | `aibot-node-sdk @ 80615b9:src/types/message.ts:101-115`（`BaseMessage` 字段：`chattype`、`chatid`、`quote`、可选的 `response_url`；无 mention 字段） |
| S34 | `aibot-node-sdk @ 80615b9:package.json:3`（`version` 1.0.6） |
| S35 | https://developer.work.weixin.qq.com/document/path/101463（2026-12-17，「智能机器人长连接」：概述 / 长连接配置说明 / 建立长连接 / 接收消息回调 / 接收事件回调 / 回复消息 / 主动推送消息 / 保持心跳 / 上传临时素材） |
| S36 | https://developer.work.weixin.qq.com/document/path/100719（2026-12-17，「接收消息」：概述 / 消息推送 / 结构体说明 / 流式消息刷新） |
| S37 | https://developer.work.weixin.qq.com/document/path/101031（2026-12-17，「被动回复消息」：回复欢迎语 / 回复用户消息 → 流式消息回复） |
| S38 | https://developer.work.weixin.qq.com/document/path/101138（2026-12-17，「主动回复消息」：概述 / 如何主动回复消息 / 消息类型及数据格式 → markdown 消息） |
| S39 | https://developer.work.weixin.qq.com/document/path/101027（2026-12-17，「接收事件」：事件通用格式 / 进入会话事件 / 模板卡片事件 / 用户反馈事件） |
| S40 | https://developer.work.weixin.qq.com/document/path/90313（2026-12-17，「全局错误码」：错误码表中的 846601–846697 段、45002 / 45009 / 48002 及其帮助说明） |
| S41 | https://open.work.weixin.qq.com/help2/pc/21704（2026-12-17，帮助中心「智能机器人 → API模式机器人」：如何获取Bot ID和Secret / 长连接方式智能机器人创建权限管理 / OpenClaw如何接入企业微信智能机器人 / 支持扫码关联OpenClaw） |
| S42 | https://developer.work.weixin.qq.com/document/path/99110（2026-12-17，群机器人「消息推送配置说明」：markdown类型 / markdown_v2类型 / 消息发送频率限制） |
| S43 | https://developer.work.weixin.qq.com/document/path/101468（2026-12-17，「API模式机器人文档使用说明」：授权操作） |
| S44 | https://developer.work.weixin.qq.com/document/path/101521（2026-12-17，「自建应用与智能机器人的对接」：`batch/openuserid_to_userid`） |
| S45 | https://developer.work.weixin.qq.com/document/path/101039（2026-12-17，智能机器人「概述」：API设置 / 接收回调与被动回复） |
| S46 | https://registry.npmjs.org/@wecom/aibot-node-sdk（2026-12-17，npm registry 元数据：`dist-tags.latest`、`time`、`engines`、`dependencies`） |
| S47 | https://github.com/WecomTeam/aibot-node-sdk（2026-12-17，仓库 `main` 的最新 commit 与 tags） |
| S48 | `dsh-im @ 608e46c:docs/方案/Issue-339-会话双向同步11渠道Markdown渲染方案.md:64,302`（企业微信机器人保留 markdown 主动发送；分段上限 6000 字符 / 18000 字节） |

## 8. 机器人账号数量上限（2026-12-18 补查）

- **智能机器人（API 模式 / 长连接）**：官方文档**没有**写明每个企业或每个成员最多能创建多少个智能机器人——**未确认**。平台侧限制的是**谁能创建**（§3.1 的「可配置长连接方式接入的成员」权限），不是数量。
- 查过的页面（访问日期均为 2026-12-18）：开发者文档 https://developer.work.weixin.qq.com/document/path/101039（「智能机器人 → 概述」：*API设置* / *接收回调与被动回复*）、https://developer.work.weixin.qq.com/document/path/101463（「智能机器人长连接」：*概述* / *长连接配置说明*）、https://developer.work.weixin.qq.com/document/path/101468（「API模式机器人文档使用说明」）、https://developer.work.weixin.qq.com/document/path/101521（「自建应用与智能机器人的对接」）、https://developer.work.weixin.qq.com/document/path/100719（「接收消息」）、https://developer.work.weixin.qq.com/document/path/101031（「被动回复消息」）；帮助中心 https://open.work.weixin.qq.com/help2/pc/21704（「API模式机器人」目录，共 8 条）、https://open.work.weixin.qq.com/help2/pc/21653（「创建智能机器人时出现报错提示的处理方式」——列了 6 种报错，没有“数量达上限”）、https://open.work.weixin.qq.com/help2/pc/21669（「长连接方式智能机器人创建权限管理」）、https://open.work.weixin.qq.com/help2/pc/21661（「通过长连接配置智能机器人」）。
- **能否提升**：以上页面都没有提额、认证或申请提高数量的说明——**未确认**存在提额途径。

## 9. 媒体与引用：开放平台事实与参考（2026-12-20 补查）

> 目的：为「图片 / 文件 + 引用」的设计（[设计 §11](../design/wecom.md#11-媒体与引用设计2026-12-20-追加)）核实平台事实。
> 官方两页于 2026-12-20 重新抓取并逐段核对（[S35] 长连接、[S36] 接收消息；下文用「小节名」指页内标题）。SDK 事实来自仓库已安装的
> `@wecom/aibot-node-sdk@1.0.7` 的编译产物 `node_modules/@wecom/aibot-node-sdk/dist/index.esm.js` 与 `dist/types/*.d.ts`（[S49]–[S51]，
> 行号以该产物为准，与 §1.1 引用的 GitHub `main`（1.0.6）源码行号不同）。dsh-im 事实来自仓库 `https://github.com/xmanrui/dsh-im`（commit 与 §1.1 相同，`608e46c`）。

### 9.1 入站：消息类型与媒体结构体

| `msgtype` | 投递场景 | 媒体结构体 | 可取的文字 | 来源 |
| --- | --- | --- | --- | --- |
| `text` | 群里 @机器人 / 单聊 | — | `text.content` | [S35][S36] |
| `mixed` | 群里 @机器人 / 单聊 | `mixed.msg_item[]`，子项 `msgtype` **只有 `text` / `image` 两种** | 子项 `text.content` | [S35][S36][S51] |
| `image` | **仅单聊** | `image: { url, aeskey }` | — | [S35][S36][S51] |
| `file` | **仅单聊**，回调 **≤ 100 MB** | `file: { url, aeskey }` | — | [S35][S36][S51] |
| `voice` | 仅单聊 | — | `voice.content`（转写文本） | [S35][S36] |
| `video` | 仅单聊，≤ 100 MB | `video: { url, aeskey }` | — | [S35][S36] |

- **`image` / `file` / `video` 结构体只有 `url` 和 `aeskey` 两个字段**：没有 `md5`，也没有文件名字段 [S36]「结构体说明」[S51] `message.d.ts:30-55`。
  `aeskey` 是长连接模式**额外**返回的（回调地址模式用统一的 `EncodingAESKey`）；每个下载链接的 `aeskey` 唯一 [S35]「多媒体资源解密」。
- **`mixed` 里没有 file 子项**：官方「图文混排」结构体与 SDK `MixedMsgItem` 都只有 `text` / `image` [S36][S51] `message.d.ts:56-64`；文件只以独立的
  `msgtype: file` 消息出现。dsh-im 同样只从 `mixed` 取图片、从独立 `file` 消息取文件（`wecom-bridge.mjs:171-184`）[S53]。
- **下载 URL**：5 分钟内有效 [S35][S36]。示例是腾讯云 COS 的预签名地址（`…cos.ap-guangzhou.myqcloud.com/<key>?sign=q-sign-algorithm%3Dsha1%26q-ak%3D…%26q-sign-time%3D1733467811%3B1733468111%26…%26q-signature%3D…`，
  `q-sign-time` 跨度 300 s）[S36]。下载**不需要任何鉴权头**：SDK 用裸 GET（`index.esm.js:137-142`），dsh-im 的 `fetch` 也不带头（`wecom-bridge.mjs:271-287`）[S49][S54]。
  host 是否固定未说明；dsh-im 只要求 `https:`（`wecom-bridge.mjs:272-275`）[S54]。
- **加密方式**：AES-256-CBC，PKCS#7 填充至 **32 字节**的倍数，IV 取 aeskey 解码后的前 16 字节 [S35][S36]。aeskey 的编码官方没写；SDK 按 **Base64** 解码
  （`Buffer.from(aesKey, 'base64')`，`index.esm.js:846`，注释「Base64 编码的 AES-256 密钥」`:834`）[S49]，即 44 个 Base64 字符 → 32 字节。
- **入站文件名**：官方结构体没有。SDK 与 dsh-im 都从下载响应的 `Content-Disposition` 头解析（RFC 5987 `filename*=UTF-8''…` 优先，其次 `filename="…"`）
  （`index.esm.js:143-159`；`wecom-bridge.mjs:258-269`）[S49][S54]。该头**没有官方文档依据——未查到**；dsh-im 另防御性地尝试 `file.filename ?? file.file_name ?? file.name`
  （`wecom-bridge.mjs:340`），这两个字段在文档与 SDK 类型里都不存在 [S51][S55]。
- **入站图片大小上限**：**未查到**（官方只给了文件 / 视频 100 MB）。
- **引用**（`body.quote`）：结构体与消息体相同，`msgtype` 取 `text / image / mixed / voice / file / video`，带对应结构体（`file: { url }`）[S36]「引用」
  [S51] `message.d.ts:70-84`。引用消息在群里 @机器人 或单聊都会投递 [S36]。长连接下 quote 内的 image / file 按同一规则带 `aeskey`
  （「各消息类型的 body 结构与回调地址模式一致」+「image、file 和 video 结构体中会额外返回 aeskey」[S35]）；dsh-im 依赖这一点下载被引用的文件
  （`wecom-bridge.mjs:201-210`）[S53]。被引用消息已撤回时 quote 的形态**未查到**。

### 9.2 下载与解密：SDK 做了什么，能不能流式

- `decryptFile(encryptedBuffer, aesKey)`（`index.esm.js:837-874`，随包导出 `:1543`）：key = `Buffer.from(aesKey, 'base64')`，IV = key 前 16 字节，
  `createDecipheriv('aes-256-cbc', key, iv)`，`setAutoPadding(false)`，手工去 PKCS#7（末字节 `padLen` 须在 1–32 且填充字节一致）。**只接受整块 Buffer**，没有流式版本 [S49]。
- `downloadFile(url, aesKey)`（`:1328-1348`）：调 `WeComApiClient.downloadFileRaw(url)`（axios，`responseType: 'arraybuffer'`，`:137-167`）**整块**下载，
  从 `Content-Disposition` 取 `filename`，没给 `aesKey` 就原样返回，给了就 `decryptFile`。没有 `AbortSignal`、没有流式接口；HTTP 超时取
  `WSClientOptions.requestTimeout`（默认 **10000 ms**，`:911`、`:124-133`、`:920`）[S49]。
- **SDK 不提供流式解密，但 AES-256-CBC 算法本身可以流式**：`createDecipheriv('aes-256-cbc')` 的 `update(chunk)` 逐块吐出整块明文、`final()` 收尾；
  关闭自动填充后只需扣留输出末尾 ≤ 32 字节、到 `final()` 后手工去填充——与 wechat 的 `decryptStream`（`backends/wechat/src/crypto.ts:30-38`）同一骨架，
  差别只是 CBC 带 IV、填充块长 32 而非 16。密文总长不是 16 的倍数时 `final()` 抛错，天然的完整性检查。
- dsh-im 的实践（`wecom-bridge.mjs:289-304`）[S54]：优先 SDK `downloadFile`；捕获到 axios 的 `Protocol "https:" not supported. Expected "http:"`
  （某些宿主上 SDK 的 axios 走错 Node HTTP 适配器，`:229-248`）就回退到自己的 `fetch`（整块 `arrayBuffer`）+ SDK `decryptFile`。两条路都整块。
- 平台允许入站文件到 100 MB（§9.1），整块下载意味着最多 ~100 MB 同时在内存里；入站图片没有官方上限。

### 9.3 出站：`aibot_send_msg` 支持的消息类型与字段

- 长连接文档「主动推送消息 → 请求字段说明」写 `body.msgtype` 支持 `template_card`、`markdown`，而同一页「消息类型格式说明」列出 **`template_card` / `markdown` /
  `file` / `image` / `voice` / `video` 六种**，并给出各自的请求示例 [S35]；「回复普通消息」也写明支持「文件消息、语音消息、图片消息和视频消息」[S35]。
  SDK `SendMsgBody = SendMarkdownMsgBody | SendTemplateCardMsgBody | SendMediaMsgBody`（`api.d.ts:382`）[S50]；dsh-im 生产环境用 `sendMediaMessage` 主动发图 / 发文件
  （`wecom-bridge.mjs:596-659`）[S56]。结论：主动推送可以发 `image` / `file`。
- **`image` / `file` 的字段是 `{ media_id }`，不是 base64**：`{ "msgtype": "image", "image": { "media_id": "MEDIA_ID" } }`、`{ "msgtype": "file", "file": { "media_id": "…" } }`，
  `media_id` 来自「上传临时素材」（§9.4）[S35]；SDK `SendMediaMsgBody`（`api.d.ts:395-418`）[S50]。没有 `name`、caption 或引用字段；文件名只在上传时给（`filename`）。
- **`base64 + md5` 形态只存在于流式回复的 `msg_item`**：`stream.msg_item[] = { msgtype: 'image', image: { base64, md5 } }`，仅 `finish=true` 时、最多 10 项、
  base64 前 ≤ 10 MB、JPG / PNG（`api.d.ts:59-70`；SDK README `:613-623`）[S50][S52][S37]。而长连接文档明确「目前暂不支持 `msg_item` 字段」[S35]，
  本 backend 也不用流式回复（设计 §4.1）。**结论：这条路不可用，也不需要。**
- `chat_type`（1 单聊 / 2 群聊）与文字消息相同；SDK 的 `sendMediaMessage` 与 `sendMessage` 一样**不设 `chat_type`**（`index.esm.js:1301-1313`、`:1149-1156`）[S49]，
  本 backend 继续自己带上（设计 §3.1）。

### 9.4 上传临时素材：三步分片

| 步骤 | `cmd` | 请求 `body` | 响应 `body` |
| --- | --- | --- | --- |
| 初始化 | `aibot_upload_media_init` | `type`（`file` / `image` / `voice` / `video`）、`filename`（≤ 256 字节）、`total_size`、`total_chunks`（≤ 100）、`md5`（可选） | `upload_id` |
| 分片 | `aibot_upload_media_chunk` | `upload_id`、`chunk_index`（**从 0 开始**）、`base64_data` | — |
| 完成 | `aibot_upload_media_finish` | `upload_id` | `type`、`media_id`、`created_at` |

- 来源 [S35]「上传临时素材」。上限：`total_size` **最少 5 字节**；**图片 ≤ 10 MB**（png / jpg / jpeg / gif）、语音 ≤ 2 MB（amr）、视频 ≤ 10 MB（mp4）、
  **普通文件 ≤ 20 MB**；单个分片 ≤ 512 KB（Base64 编码前）、最多 100 片；上传会话 30 分钟；`media_id` **3 天**有效；上传频率 **30 次/分钟、1000 次/小时**
  （单个机器人，与会话的消息频率分开计）。分片可乱序、重复上传幂等、断线后 30 分钟内可续传；`md5` 官方为可选（「建议提供」，合并后校验）。
- **`chunk_index` 从 0 开始**（官方文档）[S35]；SDK 类型注释写「从 1 开始」（`api.d.ts:442-443`）而实现从 0 起（`index.esm.js:1229`、`:1233`）[S50][S49]——以官方与实现为准。
- SDK `uploadMedia(fileBuffer, options)`（`index.esm.js:1167-1266`；README `:269-299`）[S49][S52]：**只接受整块 `Buffer`**（分片用 `chunk.toString('base64')`，
  `:1201`——`Uint8Array.prototype.toString` 不认编码参数，传 `Uint8Array` 会得到逗号分隔的字节数而不是 base64）；固定 512 KiB 分片，超过 100 片抛
  `File too large`；总是计算并上传整块 MD5（`:1177`）；每个分片失败自动重试 2 次（500 / 1000 ms 退避，`:1203-1219`），按分片数 2–4 并发（`:1196`）；
  init / finish 缺 `upload_id` / `media_id` 时抛 `Error`；每个 WebSocket 命令各自 5 s 回执超时（`replyAckTimeout`，`:229`、`:630-634`）；**没有中止手段**（无 signal）。
  平台拒绝时 reject 的是回执帧 `{ errcode, errmsg }`（与 `sendMessage` 相同，设计 §4.3）。
- **流式 vs 整读的分界**：平台协议是分片的，协议层允许流式（`stat` 得 `total_size` / `total_chunks`，逐 512 KiB 读文件 → base64 → `aibot_upload_media_chunk`；
  `md5` 可省或两遍读），但 SDK 没有暴露逐片方法；`WSClient.reply(frame, body, cmd)`（`:1002-1005`）能发任意 `cmd`，可以当原始入口，但要自己生成 `req_id`、自己管三步。
  平台上限只有 10 / 20 MB，整块读入的代价极小。
- dsh-im：`client.uploadMedia(file.bytes, { type, filename })` → `client.sendMediaMessage(chatId, type, media_id)`，整块字节；`AbortSignal.timeout(120 s)`
  包住两步（只是让等待提前结束，SDK 调用本身继续）（`wecom-bridge.mjs:86`、`:596-650`）[S56]。

### 9.5 引用

- 入站：结构见 §9.1。dsh-im 把 quote 的 `image`、`mixed` 图项、`file` 都当作可下载附件（`wecom-bridge.mjs:186-210`）[S53]，并且在回调被接受时**立即预取**
  ——理由是 URL 只有 5 分钟，而一条消息可能在队列里排更久（`:1246-1277`）[S57]。
- 出站：`aibot_send_msg` 没有引用参数（§6.4 已核实 [S35]）。不做。

### 9.6 dsh-im 的 wecom 媒体做法要点

- 入站：`imageContents`（`image` 消息 + `mixed` 图项）、`fileContents`（独立 `file` 消息）、quote 附件同源（`:171-210`）[S53]；下载整块，SDK 优先、`fetch` 回退（`:289-304`）[S54]；
  文件名取 `Content-Disposition`，缺省 `'file'`（`:258-269`、`:335-358`）[S54][S55]；图片套 dsh-im 自己的 `maxBytes` 策略（`:306-333`）[S55]。
- 出站：整块 `uploadMedia` + `sendMediaMessage`，120 s 超时（`:596-659`）[S56]。
- 顺序：dsh-im 把文字与图片分开排队，引用图片并入正文图片但单独保留到命令路由之后（`:1249-1277`）[S57]。本 backend 不照搬：合同 §1 不重排、§6 quote 是独立气泡。

### 9.7 上传形态结论

- **入站**：SDK 只有整块路径；文件上限 100 MB 意味着整块 ≤ 100 MB 进内存，且 SDK 下载不可中止、HTTP 超时默认 10 s（可配）。算法可流式 → 设计建议自写
  `fetch` + 流式 CBC 解密（图片仍整读，文件流式交 `stage`），见设计 §11.4 与拍板点 1。
- **出站**：`media_id` 形态；平台上限 10 / 20 MB；SDK `uploadMedia` 整块 → **整读例外**（合同 §1），上限 = 平台上限，见设计 §11.6 与拍板点 2。

### 9.8 本节新增来源

| 编号 | 来源 |
| --- | --- |
| S49 | `@wecom/aibot-node-sdk@1.0.7`（仓库 `node_modules/@wecom/aibot-node-sdk/dist/index.esm.js`）：`decryptFile` `:837-874`（导出 `:1543`）；`downloadFileRaw` `:137-167`（axios 实例与默认超时 `:124-133`）；`downloadFile` `:1328-1348`；`uploadMedia` `:1167-1266`；`sendMediaMessage` `:1301-1313`；`sendMessage` `:1149-1156`；`reply(frame, body, cmd)` `:1002-1005`；`sendReply` 与回执超时 `:565-640`、`:229`；`WSClientOptions` 默认值 `:911-920` |
| S50 | 同包 `dist/types/api.d.ts`：`ReplyMsgItem`（base64 / md5）`:59-70`；`SendMsgBody` `:382`；`SendMediaMsgBody` `:392-418`；`UploadMediaInitBody` `:420-431`；`UploadMediaChunkBody`（注释「从 1 开始」）`:438-445`；`UploadMediaFinishResult`（「3天内有效」）`:452-459` |
| S51 | 同包 `dist/types/message.d.ts`：`ImageContent` / `FileContent` / `VideoContent` `:30-55`；`MixedMsgItem` `:56-64`；`QuoteContent` `:70-84` |
| S52 | 同包 `README.md`：`uploadMedia` 说明 `:269-299`；`sendMediaMessage` `:321-335`；`downloadFile` 示例 `:339-348`；流式 `msg_item` base64 图 `:607-624` |
| S53 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:171-210`（`imageContents` / `fileContents` / `quoteAttachments` / `quotedFileSources`） |
| S54 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:229-304`（axios 协议错误回退、`contentDispositionName`、`fetchWecomMedia`、`downloadWecomMedia`） |
| S55 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:306-373`（`imageSource` / `fileSource` / `wecomInboundMessage`） |
| S56 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:86, 596-659`（`DEFAULT_FILE_UPLOAD_TIMEOUT_MS = 120_000`、`sendWecomMedia`、`sendWecomImage` / `sendWecomFile`） |
| S57 | `dsh-im @ 608e46c:src/channels/wecom/wecom-bridge.mjs:1246-1277`（引用媒体随回调预取：URL 5 分钟过期） |
