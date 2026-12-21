# 飞书企业自建应用机器人接入调研

> 调研日期：2026-12-17。目的：为 dsh-imi 的 `feishu` backend 提供每条都能追溯到来源的接入事实。
> 本文只记录事实、来源与冲突，不做设计决策；API 名、字段名、配置键保持原文。
> 引用记号 `[S<n>]` 对应文末 §7。标有 **未确认** 的条目表示来源里查不到，或来源之间互相矛盾。

## 1. 来源与版本

### 1.1 仓库

| 短名 | 仓库 | commit | 用到的路径 |
|---|---|---|---|
| `DH` | DeepSeek Harness 官方仓库本地克隆 `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | `vendor/im/adapter-lark`、`vendor/im/README.md`、`packages/experimental/im-connector-lark`、`packages/experimental/im-connector`、`packages/experimental/im-bundle`、`packages/connector/feishu` |
| `IM` | dsh-im 本地克隆 `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | `src/channels/feishu/*`、`plugin-src/host/channels/feishu/*`、`plugin-src/host/lark-sdk-handshake-patch.mjs`、`package.json` |

两条实现路线不同，本文分别引用、互为佐证：

- `DH` **不使用**飞书官方 Node SDK。`@deepseek-ai/cordis-plugin-im-adapter-lark`（版本 `4.0.2`）是官方仓库内重写的适配器：自己发 HTTPS 请求调 OpenAPI，自己用 `protobufjs` 解码长连接帧；运行时依赖 `protobufjs`、`mdast-util-gfm`、`mdast-util-to-markdown` [S23][S1][S2]。它源自 Satori 的 adapter-lark，但源码是重写而非拷贝 [S22]。
- `IM` 使用官方 SDK `@larksuiteoapi/node-sdk`，版本固定 `1.73.0`，列在 `devDependencies` [S25]。

另外，`DH` 的 `packages/connector/feishu`（`@deepseek-ai/dsh-feishu`）属于另一层：它安装官方 `lark-cli`，让 agent 以**用户身份**使用飞书（文档、云盘、日历等），与机器人接入无关 [S24]；机器人层与它互不依赖，也不读取对方的凭据 [S21]。

**Lark 与飞书的差异**：`DH` 的适配器以 “Lark” 命名，但同一份代码通过配置键 `platform` 选择产品：`feishu` → `https://open.feishu.cn/open-apis/`，`lark` → `https://open.larksuite.com/open-apis/`，默认 `feishu` [S1]。账号服务主机分别是 `accounts.feishu.cn` 与 `accounts.larksuite.com`，开放平台网页主机分别是 `open.feishu.cn` 与 `open.larksuite.com` [S16]。本文所有 OpenAPI 结论对两者同形；凡涉及域名均指飞书国内版。

### 1.2 网页

飞书开放平台的文档页由前端渲染，直接抓取只能得到标题。本文正文内容于 2026-12-17 通过同站接口 `https://open.feishu.cn/document_portal/v1/document/get_detail?fullPath=<文档路径>` 读取，§7 中给出的是对应的页面地址（`https://open.feishu.cn/document/...`）与文档小节名。另引用了 npm registry 与 GitHub 上的官方 SDK 仓库 README。

调研时本仓库的旧文档 `backends/feishu/docs/protocol.md`、`backends/feishu/docs/README.md`、`backends/feishu/login/README.md` 只作线索，每条结论都已回到上述来源核对；与来源不一致之处汇总在 §6.6。这三份是旧实现的文档，在按新设计重写 backend 时已经删除；现在的文档是 `backends/feishu/README.md` 与 `backends/feishu/docs/design/feishu.md`。

## 2. 连接与收发消息

### 2.1 接入方式：长连接（推荐）、Webhook、SDK

飞书提供两种事件订阅方式：**使用长连接接收事件** 与 **将事件发送至开发者服务器**（Webhook）。官方对企业自建应用的推荐是长连接：由飞书 SDK 与开放平台建立一条 WebSocket 全双工通道，服务器只需能访问公网，无需公网 IP 或域名，也无需处理解密与验签 [S38][S39]。

长连接的约束（官方）：

- 仅支持**企业自建应用**，不支持商店应用 [S39]。
- 接收到消息后需要在 **3 秒内**处理完成且不抛出异常，否则触发超时重推机制；重推间隔为 15 秒、5 分钟、1 小时、6 小时，**最多重试 4 次** [S39][S38]。
- 每个应用最多建立 **50 个**连接（每初始化一个 client 即一个连接）[S39]。
- 推送为**集群模式，不支持广播**：同一应用部署多个 client 时，只有其中随机一个收到消息 [S39]。
- 在开发者后台「事件与回调 > 事件配置」中选择「使用长连接接收事件」并保存；**必须有长连接在线才能保存成功** [S39]。

长连接的建立过程（`DH` 自己实现，未用 SDK）：`POST {origin}/callback/ws/endpoint`，请求体 `{ AppID, AppSecret }`，响应 `data.URL` 为网关地址、`data.ClientConfig.PingInterval` 为心跳周期（秒）[S2]。之后通过 WebSocket 收发 **protobuf** 编码的 `Frame`（含 `headers`、`method`、`service`、`payload` 等字段），控制帧用于 ping/pong，数据帧每个承载一个事件回调；大事件会拆成共享 `message_id`、带 `sum`/`seq` 的分片 [S2]。确认（ACK）方式是把同一帧原样发回，追加请求头 `biz_rt: 0`，`payload` 为应答 JSON [S2]。

官方 SDK 的用法（`IM` 采用，官方文档示例一致）：

```js
const client = new lark.Client({ appId, appSecret, domain: lark.Domain.Feishu })
const ws = new lark.WSClient({ ...config, loggerLevel: lark.LoggerLevel.info })
ws.start({ eventDispatcher: new lark.EventDispatcher({}).register({ 'im.message.receive_v1': async (data) => {} }) })
```

SDK 版本需 ≥ `1.24.0`；`domain` 默认为 `open.feishu.cn` [S39][S51]。`IM` 额外传入 `wsConfig: { pingTimeout }` 启用 SDK 的 pong 看门狗，并用 `handshakeTimeoutMs` 限制握手时间 [S26]。

Webhook 方式需要提供服务器公网地址，并自行做加密解密与验签；配置地址时飞书会推送带 `challenge` 的请求，应用需在 **1 秒内**原样返回 `challenge` [S38][S51]。本文其余内容以长连接为准。

### 2.2 发送文本消息

发送消息：`POST /open-apis/im/v1/messages?receive_id_type=<类型>`，请求头 `Authorization: Bearer <tenant_access_token>`，请求体为 `{ receive_id, msg_type, content, uuid? }` [S36][S4]。

- `receive_id_type` 可取 `open_id`、`union_id`、`user_id`、`email`、`chat_id`；**没有 `thread_id`** [S36]。
- `msg_type` 可取 `text`、`post`、`image`、`file`、`audio`、`media`、`sticker`、`interactive`、`share_chat`、`share_user`、`system` [S36]。
- `content` 是 **JSON 结构序列化后的字符串**。文本消息为 `JSON.stringify({ text: '...' })` [S36][S42]。
- `uuid` 可选，最长 50 个字符，用于请求去重：持有相同 `uuid` 的请求在 **1 小时内至多成功发送一条** [S36]。`DH` 用 `sha256(<idempotencyKey>#<part index>)` 的前 32 位作为 `uuid`，每个分片独立 [S13][S5]。
- 响应为 `{ code, msg, data: { message_id, ... } }`，`code !== 0` 表示失败 [S36][S4]。

文本消息内容支持：`\n` 换行；@ 用户 `<at user_id="ou_xxx">用户名（可不填）</at>`、@ 所有人 `<at user_id="all"></at>`（群必须开启 @ 所有人功能）；样式标签 `<b>`、`<i>`、`<u>`、`<s>`（可嵌套，标签不配对或嵌套错误时按原始内容发送）；超链接 `[文本](链接)` [S42]。**text 类型不渲染 CommonMark Markdown**，官方明确 “text 类型仅适用于普通文本和部分轻量格式” [S42]。

回复某条消息：`POST /open-apis/im/v1/messages/{message_id}/reply`，请求体 `{ msg_type, content, reply_in_thread?, uuid? }` [S4][S5]。`DH` 的选择规则是：目标是话题则一律走 reply 并带 `reply_in_thread: true`；非话题但带引用（`ctx.quote`）走 reply；否则走 create [S5]。

SDK 对应调用：`client.im.v1.message.create({ params: { receive_id_type }, data: {...} })` 与 `client.im.v1.message.reply({ path: { message_id }, data: {...} })` [S36][S26]。

### 2.3 接收消息事件

订阅 `im.message.receive_v1` 后，事件通过长连接到达，结构为 `{ schema: '2.0', header, event }` [S35][S6]。

`header` 字段：`event_id`、`event_type`、`create_time`、`token`、`app_id`、`tenant_key` [S35]。

`event` 的关键字段（官方事件体）[S35][S48]：

| 字段 | 说明 |
|---|---|
| `event.sender.sender_id` | `{ union_id, user_id, open_id }`；`user_id` 需额外权限 `contact:user.employee_id:readonly` 才返回 |
| `event.sender.sender_type` | `user`（用户）或 `bot`（机器人） |
| `event.message.message_id` | 消息 ID，以 `om_` 为前缀 |
| `event.message.chat_id` | 会话 ID |
| `event.message.chat_type` | `p2p`（单聊）或 `group`（群组） |
| `event.message.message_type` | `text`、`post`、`image`、`file`、`audio`、`media`、`interactive`、`sticker`、`merge_forward` 等 |
| `event.message.content` | JSON **字符串**；文本消息为 `{"text":"@_user_1 hello"}` |
| `event.message.mentions` | `[{ key, id: { union_id, user_id, open_id }, name, mentioned_type, tenant_key }]` |
| `event.message.parent_id` | 父消息 ID，仅回复消息场景返回 |
| `event.message.root_id` | 根消息 ID，仅回复消息场景返回 |
| `event.message.thread_id` | 话题 ID，不返回说明不是话题消息 |

**@ 提及的元数据**：文本中的 @ 被替换为占位符 `@_user_N`（第 N 个被 @ 的成员），具体身份在 `event.message.mentions` 中按 `key` 对应 [S43][S35]。`DH` 读取时同时兼容事件形态（`id` 是对象）与回读形态（`id` 是字符串、另有 `id_type`），并把 `key === '@_all'` 或 `mentioned_type === 'all'` 识别为 @ 所有人 [S7]。`IM` 取正文时把每个 `mention.key` 从文本中删掉 [S30]。

**引用 / 回复相关字段**：事件只带 `parent_id`、`root_id`，不带被引用消息的正文 [S35][S48]。`DH` 把 `parent_id` 映射为 `InboundMessage.quote = { id }`，是否回读由上层决定 [S7]。回读接口为 `GET /open-apis/im/v1/messages/{message_id}`，响应 `data.items[]`，每项含 `body.content`、`mentions`、`deleted`、`updated` 等 [S4][S43]。

**去重**：官方要求对消息事件用 `message_id` 去重，“不要依赖 event_id”，因为特殊情况下可能收到重复推送 [S35]。`DH` 同样以平台 `message_id` 作为会话事件 ID，撤回事件用被撤回消息的 ID，表情回应事件用 `event_id` [S7]。注意「事件概述」页对 2.0 事件给出的通用建议是按 `event_id` 判断唯一性 [S38]，两处说法不同；对 `im.message.receive_v1` 应以「接收消息」页为准。

**接收权限决定能收到什么**（官方）[S35]：

- 单聊消息：`im:message.p2p_msg` 或 `im:message.p2p_msg:readonly`。
- 群内 @ 机器人的消息（含其他机器人发的）：`im:message.group_at_msg.include_bot:readonly`。
- 群内仅用户 @ 机器人的消息：`im:message.group_at_msg` 或 `im:message.group_at_msg:readonly`。
- 群内所有消息：`im:message.group_msg`（仅用户）或 `im:message.group_msg.include_bot:read`（含其他机器人）。

**其他事件**：`DH` 还接入 `im.message.recalled_v1`（撤回）、`im.message.reaction.created_v1` / `deleted_v1`（表情回应）与 `card.action.trigger`（卡片回调）；未接入的事件族只 ACK 不处理，避免平台重投 [S2][S6]。`IM` 注册了 `im.message.receive_v1`、`im.message.reaction.created_v1`、`im.message.reaction.deleted_v1`、`card.action.trigger` [S26]。

### 2.4 单条消息的长度上限

官方对请求体大小的限制（按 `msg_type`）[S36][S42][S45]：

| 消息类型 | 请求体上限 |
|---|---|
| `text` | **150 KB** |
| `post`（富文本） | **30 KB** |
| `interactive`（卡片） | **30 KB**；用卡片模板发送时，模板对应的数据大小也计入 |

官方还提醒：消息中包含样式标签时，实际消息体长度会大于输入的请求体长度 [S36]。超出上限的错误码是 `230025` [S36]。

官方文档**没有**给出按字符数计算的单条上限。两条实现各自设定了更保守的内部值：`DH` 的 post 与卡片模式都以 30 000 字节作为 `limit.payload.bytes` [S10][S11]；`IM` 的流式卡片预览以 28 000 字符为界，超出时提示“生成完成后将分段发送完整回答”并分段 [S31]。调研时旧文档 `protocol.md`（现已删除）的 9000 字符分段是自定值，来源中没有依据。

### 2.5 SDK 的包名、版本与安装

- 包名 `@larksuiteoapi/node-sdk`，安装命令 `npm install @larksuiteoapi/node-sdk` [S51]。长连接能力自 `1.24.0` 起提供 [S39][S51]。
- 截至 2026-12-17，npm registry 上 `latest` 为 **`1.78.0`**；包的仓库已指向 `https://github.com/larksuite/node-sdk` [S52]。`IM` 固定使用 `1.73.0` [S25]。
- 旧仓库 `larksuite/oapi-sdk-nodejs` 的 README 已标注 “[Deprecated] 飞书开放接口SDK，请使用官方新版node-sdk” [S53]，但 npm 包名未变、仍在发布 [S52]。
- SDK 的运行时依赖含 `protobufjs`（`^7.2.6`）、`ws`、`axios` [S52]。

**是否需要手动安装**：

- 走 `DH` 路线不需要安装 SDK：适配器随 Harness 的 `@deepseek-ai/dsh-im-bundle` 一起安装（`dsh plugin --profile web add @deepseek-ai/dsh-im-bundle`）[S20]，其依赖 `protobufjs` 等由包管理器解析 [S23]。
- 走 `IM` 路线需要 SDK。`IM` 把它放在 `devDependencies` [S25]，通过 npm 安装 dsh-im 后需在包目录手动执行安装（本仓库 `docs/README.md` 的说明与此一致；其中“`protobufjs` 带 install script 导致 `ERR_PNPM_IGNORED_BUILDS`”的原因未在本次来源中核实，**未确认**）。

## 3. 登录与注册

### 3.1 从零开始的步骤

1. **创建应用**：登录飞书开发者后台 `https://open.feishu.cn/app`，创建**企业自建应用**（应用仅可在本企业内安装使用）[S39][S51]。
2. **获取凭据**：进入应用详情页「凭证与基础信息 > 应用凭证」，得到 **App ID**（形如 `cli_xxx`）与 **App Secret** [S39][S41]。
3. **添加机器人能力**：在应用管理页点击「添加应用能力」，添加机器人 [S50]。
4. **设置事件订阅方式**：「事件与回调 > 事件配置」中选择「使用长连接接收事件」并保存（需先启动本地长连接客户端）[S39]。
5. **添加事件**：订阅 `im.message.receive_v1`（接收消息 v2.0）[S35][S39]。如需卡片按钮，再订阅回调 `card.action.trigger` [S47][S15]。
6. **申请权限**：见 §3.3。权限需随版本发布后才生效 [S36]。
7. **创建版本并发布**：修改配置后需发布应用；未发布的版本会使相关接口报错 [S50][S41]。
8. **配置可用范围**：给用户发消息时，用户需在机器人的可用范围内；给群发消息时，机器人需在该群中且有发言权限 [S36]。
9. **让机器人可达**：把机器人添加到目标群，或由用户私聊机器人 [S36]。

### 3.2 凭据：名称、获取、过期与续期

| 凭据 | 名称 | 获取方式 | 有效期 |
|---|---|---|---|
| 应用凭据 | `App ID` / `App Secret`（接口字段 `app_id` / `app_secret`） | 开发者后台「凭证与基础信息 > 应用凭证」[S39]；或扫码创建应用时由平台签发（§3.4）[S17] | 官方页面未提及有效期，只提到“重置 App Secret 后请使用新值” [S41]；可视为长期有效 |
| 租户访问凭证 | `tenant_access_token` | 服务端用应用凭据换取，**不需要用户登录** | 最长 **2 小时** [S40][S41] |

换取 `tenant_access_token` 有两个接口：

- **旧接口**（两条实现都在用）：`POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal`，请求体 `{ app_id, app_secret }`，响应 `{ code, msg, tenant_access_token, expire }`，`expire` 单位为秒、示例值 `7200` [S40][S3][S27]。官方已在该页标注“本接口已成为历史版本，不推荐使用” [S40]。
- **新接口**：`POST https://accounts.feishu.cn/oauth/v3/token`，遵循 OAuth 2.0 Client Credentials Grant，请求体 `{ grant_type: 'client_credentials', client_id, client_secret, scope? }`；响应字段为 `access_token`（即 `tenant_access_token`）、`expires_in`、`token_type: 'Bearer'`、`scope` [S41]。新接口签发的 token 为 JWT 格式，官方提醒存储至少预留 4 KB，并建议以 `expires_in` 为准、不要硬编码有效期 [S41]。

**续期**：无需人工操作，由程序在过期前重新获取。

- 旧接口的行为：剩余有效期小于 30 分钟时调用会返回**新** token（此时两个 token 同时有效）；剩余有效期 ≥ 30 分钟时返回原 token [S40]。
- `DH` 在到期前 30 分钟进入刷新窗口，并发请求共享同一次刷新；刷新失败但缓存 token 仍有效时继续用旧 token [S3]。凭据错误时旧接口以 `code !== 0` 的 200 响应返回，`DH` 将其作为凭据失败处理 [S3]。
- `IM` 依赖 SDK 自动管理 token 的获取与刷新 [S26][S36]。

调用 OpenAPI 时在请求头传入 `Authorization: Bearer <token>` [S36][S41]。`DH` 与 `IM` 都在启动时先换取 token，再调用 `GET /open-apis/bot/v3/info` 读取机器人自己的 `open_id`（用于判定群消息是否 @ 了机器人）[S9][S27]；`DH` 在取不到 `open_id` 时让连接失败 [S9]。

### 3.3 需要开通的权限（scope）

| 用途 | 权限 | 来源 |
|---|---|---|
| 以应用身份发消息（三选一） | `im:message`、`im:message:send_as_bot`、`im:message:send` | [S36] |
| 接收单聊消息 | `im:message.p2p_msg` 或 `im:message.p2p_msg:readonly` | [S35] |
| 接收群内用户 @ 机器人的消息 | `im:message.group_at_msg` 或 `im:message.group_at_msg:readonly` | [S35] |
| 接收群内用户及其他机器人 @ 机器人的消息 | `im:message.group_at_msg.include_bot:readonly` | [S35] |
| 接收群内所有消息 | `im:message.group_msg` 或 `im:message.group_msg.include_bot:read` | [S35] |
| 编辑消息、更新卡片（任一即可） | `im:message`、`im:message:send_as_bot`、`im:message:update` | [S45][S46] |
| 上传图片、文件 | `im:resource` | [S15][S31] |

`DH` 为新应用申请的**必需**权限是 `im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:message.group_at_msg:readonly`、`im:resource`；可选权限（历史消息、群信息、表情回应、就绪检查）为 `application:application.app_version:readonly`、`im:message:readonly`、`im:chat:read`、`im:message.reactions:read`、`im:message.reactions:write_only` [S16][S15]。注意 `im:message.group_at_msg:readonly` 只能收到**用户** @ 机器人的消息；要收到其他机器人 @ 机器人的消息需 `im:message.group_at_msg.include_bot:readonly` [S35]。

调用接口缺少权限时的错误码是 `99991672` [S18]。`DH` 的就绪检查会区分“凭据错误”“未发布版本”“等待管理员审核”“权限仍在审批”“缺少 scope / 事件 / 回调”几类问题，并给出对应后台页面链接 [S15][S18]。

### 3.4 扫码创建应用

**支持**。飞书提供基于 OAuth 2.0 Device Authorization Grant（RFC 8628）的一键创建应用：程序发起后得到一个验证链接，用户在飞书 / Lark 客户端打开该链接（可渲染成二维码）并确认后，程序轮询得到应用的 `App ID` 与 `App Secret`，无需手动到开发者后台创建 [S51][S17]。

- 官方 SDK 的入口是 `lark.registerApp({ onQRCodeReady, addons, createOnly, appId, ... })`，返回 `{ client_id, client_secret, user_info: { open_id, tenant_brand } }`；错误码有 `access_denied`（用户拒绝）、`expired_token`（二维码过期或轮询超时）、`abort`（主动取消）[S51]。`IM` 直接使用 SDK 的这个方法 [S34]。
- `DH` 不用 SDK，自己实现了同一设备流：`POST https://accounts.feishu.cn/oauth/v1/app/registration`，`action=begin`（带 `archetype=PersonalAgent`、`auth_method=client_secret`）取得 `device_code` / `user_code` / `verification_uri_complete`，再以 `action=poll` 轮询；轮询响应里若租户品牌属于 Lark，会切换到 Lark 的账号主机继续轮询，只切换一次 [S17][S15]。用户拒绝时结束码为 `denied`，用户码过期时为 `expired` [S17]。
- 创建页面可以预填应用名称，并通过 `addons` 参数增量申请权限、事件和回调；`addons` 是 JSON 经 gzip 再 base64url 编码 [S17][S16][S51]。`addons` 只能在平台默认模板上**增量叠加**，不能删减 [S51]。
- **限制**：`addons` 不能设置敏感配置，包括事件订阅方式与回调地址 [S51]。因此长连接订阅方式仍需在开发者后台手动选择；`DH` 的就绪检查也明确不检查长连接 [S15]。
- `DH` 在扫码创建后，以创建者的 `open_id` 作为机器人 `owner`，密钥保存在 profile 的凭据存储中 [S19][S20][S21]。

调研时的旧文档（现已删除）写“飞书没有 dsh-imi 侧的扫码登录”，这是 backend 当前的设计取舍；平台侧的扫码**创建应用**能力是存在的（见 §6.6）。

## 4. 回复预算

### 4.1 额度

飞书**没有**区分“主动发送”与“被动回复”：两者都调用同一个发送消息接口，受同样的频控。在所有来源中均未发现类似“收到消息后 N 分钟内可回复 M 条”的被动回复配额，也未发现按天或按会话的总量限制 —— **未确认**平台是否存在未公开的此类限制。

| 维度 | 额度 | 来源 |
|---|---|---|
| 向同一**用户**发送消息 | **5 QPS** | [S36] |
| 向同一**群组**发送消息 | **5 QPS**，由群内所有机器人**共享** | [S36] |
| 发送消息接口，按应用、按租户 | **1000 次/分钟 且 50 次/秒**（频控等级 4） | [S36][S37] |
| 编辑消息（text / post）、更新卡片，按应用、按租户 | 1000 次/分钟 且 50 次/秒 | [S45][S46] |
| 更新**同一条**卡片消息 | **5 QPS** | [S46] |
| 编辑同一条 text / post 消息 | 最多 **20 次** | [S45] |
| 获取 `tenant_access_token`（新接口） | 1000 次/分钟 且 50 次/秒 | [S41] |

频控等级作用于“每个 API、每个应用、每个租户”；对同时有 QPS 与 QPM 上限的策略，任一上限触发都会限流 [S37]。

### 4.2 超出额度后的表现

两种形式，都可能出现：

- **业务错误码**：HTTP 400，`code` 为 `230020`，描述 “This operation triggers the frequency limit”，官方建议“降低请求频率后重试” [S36][S45][S46]。
- **HTTP 429**：响应体 `{"code": 99991400, "msg": "request trigger frequency limit"}`，响应头带 `x-ogw-ratelimit-limit`（窗口期上限，秒）与 `x-ogw-ratelimit-reset`（建议等待秒数）；部分旧版 OpenAPI 以 HTTP 400 返回同样的 body [S37]。官方建议等待 `x-ogw-ratelimit-reset` 指定的秒数后重试 [S37]。

两条实现的处理：

- `DH` 把 `230020`、`11232` 与 HTTP 429 归类为 `rate-limit`，由上层按退避重试；`Retry-After` 响应头会被换算为毫秒保留 [S8][S22]。`11232` 在官方文档中是**自定义机器人**（群 Webhook 机器人）的限流错误码，普通应用机器人的限流码是 `230020` [S37][S36]。
- `IM` 遇到 `230020` 或 `230006` 时最多重试两次，间隔 300ms × 次数，仍失败则降级为纯文本回复 [S29]。注意 `230006` 在官方文档中是 “Bot ability is not activated（应用未启用机器人能力）”，并非限流 [S36][S45]；把它当作限流重试属于 `IM` 的实现选择，与官方定义不一致。

### 4.3 提升额度的办法

官方说明：**暂不支持自行调整** API 接口频控；如有数据迁移、大型活动等需要短时间提升的场景，可联系所在企业的 CSM（客户成功经理）[S37]。同一页又注明：消息、群组、多维表格相关接口**暂时不支持提频** [S37]。两句话是否矛盾官方未解释；对发消息接口应按“无法提频”来预期。

## 5. Markdown 渲染

飞书是否渲染 Markdown 取决于**消息类型或标签**，共三种载体：

| 载体 | 消息类型 | 写法 | Markdown 支持 |
|---|---|---|---|
| 文本 | `text` | `{"text": "..."}` | **不渲染** CommonMark；仅支持 §2.2 列出的少量标签与链接语法 [S42] |
| 富文本 | `post` | 段落里的 `{ tag: 'md', text: '...' }` 节点 | CommonMark 0.31 + GFM [S42] |
| 卡片 | `interactive` | 卡片 JSON 里的 `{ tag: 'markdown', content: '...' }` 组件 | JSON 2.0：除 `SetextHeading`、`CodeBlock`、`HTMLBlock` 外的标准 Markdown，外加部分 HTML 语法；JSON 1.0：仅子集 [S44] |

### 5.1 富文本 `post` 的 `md` 节点

官方推荐用 `post` 的 `md` 标签发送 Markdown 内容 [S42]。

- 结构：`{ zh_cn: { title?, content: [[节点, ...], ...] } }`；至少配置一种语言；图片、视频必须独占一个段落 [S42]。
- `md` 节点**独占一个或多个段落**，不能与其他标签在同一行 [S42]。
- 支持的语法：ATX 标题（`#` 到 `######`）、加粗、斜体、删除线、下划线 `<u>`、行内代码、围栏代码块、引用、有序 / 无序 / 任务列表、表格（不支持嵌套，表格内不支持图片）、分割线、超链接、URL 自动链接 `<url>`、脚注（仅展示）；飞书扩展语法为 @ 用户 `<at user_id="ou_xxx">User</at>`、@ 所有人 `<at user_id="all"></at>`、图片 `![alt](img_v3_xxx)` [S42]。
- **不支持**（GFM 有而飞书没有）：Setext 标题、缩进代码块、任意 raw HTML、邮箱自动链接 [S42]。
- 部分样式需要升级到最新客户端才能查看 [S42]。
- 单个 `\n` 通常被解析为软换行；分隔块级元素建议用 `\n\n`，表格与引用块前后必须用 `\n\n` 分隔 [S42]。
- 回读时：`md` 标签只保留在 `content_v2` 字段中（官方推荐优先读取），旧的 `content` 字段里 `md` 会被转换成其他标签，引用、列表、表格简化为文本 [S42][S43]。
- 编辑：`PUT /open-apis/im/v1/messages/{message_id}`，仅支持 `text` 与 `post`，一条消息最多编辑 20 次，且必须在管理员设定的可编辑时间内 [S45]。

`DH` 的 `post` 模式把每个文本块生成为一个 `md` 节点，用户文本中的 `*_~\`[]<>#|` 全部转义，以防模型输出的符号改变消息结构 [S10][S13]。

### 5.2 卡片 `interactive` 的 `markdown` 组件

- 卡片以 `msg_type: 'interactive'` 发送，`content` 为卡片 JSON 序列化后的字符串；可用卡片 JSON、卡片模板 `template_id` 或卡片实体 ID 三种方式 [S42]。
- JSON 2.0 结构示例：`{ schema: '2.0', config: { update_multi: true }, header?, body: { elements: [{ tag: 'markdown', content: '...', text_align: 'left' }] } }` [S42][S11]。
- `markdown` 组件的字段：`content`（必填，Markdown 文本）、`text_align`、`text_size`、`icon` [S44]。
- 支持的语法：换行 `<br>`、斜体、加粗、删除线、@ 指定人 `<at id=open_id></at>`、@ 所有人 `<at id=all></at>`（需群主开启权限，否则卡片发送失败）、文字链接 `[文本](url)`（必须带 schema，仅 HTTP/HTTPS）、彩色文本 `<font color='red'>`、图片 `![hover_text](image_key)`、分割线 `---`（必须单独一行）、飞书表情 `:DONE:`、标签 `<text_tag>`、有序 / 无序列表、代码块、带图标的链接 `<link>`、人员 `<person>` [S44]。标题、引用、表格等语法**仅 JSON 2.0 支持** [S44]。列表与代码块仅在飞书 7.6 及以上版本生效 [S44]。
- **@ 语法与 text / post 不同**：卡片用 `<at id=ou_xxx></at>`，text / post 用 `<at user_id="ou_xxx"></at>` [S42][S44]。
- **特殊字符需转义**：要显示 `*`、`~`、`>`、`<` 等 Markdown 特殊字符，须写成 HTML 实体，如 `<` → `&#60;`、`>` → `&#62;`、`*` → `&#42;` [S44]。
- 卡片消息请求体上限 30 KB [S36]；JSON 2.0 卡片最多 **200 个**组件或元素，超出时报 `230099`（子错误 `11310`，提示 “element exceeds the limit”）[S36]。
- 更新卡片：`PATCH /open-apis/im/v1/messages/{message_id}`，`content` 为新的卡片 JSON；要求更新前后卡片 `config` 都显式声明 `"update_multi": true`，只能更新发送后 **14 天内**、未撤回的卡片，单条消息 5 QPS，调用身份须与发送时一致 [S46]。

`DH` 的卡片模式正是走这条路：卡片 JSON 2.0、`config: { update_multi: true }`、每个文本块一个 `markdown` 组件，流式输出时每 200ms 用一次 `PATCH` 整体替换卡片（低于 5 QPS 上限）[S11][S9]。它对用户文本的转义规则与官方一致（`<` → `&#60;`，形似实体的 `&` → `&#38;`，代码块内不转义），并指出卡片 Markdown **没有下划线**，`<u>` 会按字面显示 [S12]。`DH` 的模式优先级是卡片优先、其次 `post` [S9]。

`IM` 的主动 Markdown 消息也用卡片：`{ schema: '2.0', body: { elements: [{ tag: 'markdown', content: text }] } }`，以 `msg_type: 'interactive'` 发送；纯文本则用 `text` [S32]。它的流式过程卡另用了 CardKit 与 `streaming_mode` 配置 [S31]，`DH` 没有采用 CardKit，理由是 CardKit 流式更新十分钟后关闭、无法更新回调、卡片不可转发 [S9][S22]。

### 5.3 `lark_md` 与 `post` 的区别

- `lark_md` 是**旧版卡片 JSON 1.0** 中文本内容的标签名，写在 `div` 等组件的 `text` 字段里，例如 `{ tag: 'div', text: { tag: 'lark_md', content: '...' } }` [S53]；新版 JSON 2.0 的富文本组件标签是 `markdown`，`content` 直接写在组件上 [S44]。
- `post` 是与卡片并列的**消息类型**（`msg_type: 'post'`），不是卡片；它的 Markdown 能力来自段落中的 `md` 节点，语法是 CommonMark 0.31 + GFM，@ 语法为 `<at user_id="...">` [S42]。
- 两条实现在**读取**入站卡片时都同时识别 `lark_md`、`markdown`、`plain_text` 等标签 [S7][S30]。
- **未确认**：本次查阅的官方页面没有专门描述 `lark_md` 的组件文档，其“仅限 JSON 1.0”的定位来自官方旧 SDK README 示例与 JSON 2.0 文档的对照。

### 5.4 不支持时的纯文本表现

- `text` 消息只识别 §2.2 列出的标签与 `[文本](链接)`；其余内容按原文显示。样式标签首尾不配对或嵌套错误时，整条消息“以原始内容发送” [S42]。
- 入站方向：文本消息中的粗体、下划线等样式被忽略，只保留文字；超链接保留为 `[文本](链接)` [S43]。
- 官方未说明 `post` 的 `md` 节点遇到不支持语法时的具体显示效果，只列出了不支持的语法清单 [S42] —— **未确认**。

## 6. 其它对实现有用的事实

### 6.1 群聊中怎样判定一条消息 @ 了机器人

- 判定依据是事件里的 `event.message.mentions`：存在一项的 `id.open_id` 等于机器人自己的 `open_id`，即为 @ 了机器人 [S7][S28]。两条实现都用这个办法。
- 机器人自己的 `open_id` 来自 `GET /open-apis/bot/v3/info` 的 `bot.open_id` [S27][S9]。
- `@所有人` 不算 @ 机器人：它的 `key` 为 `@_all`（或 `mentioned_type` 为 `all`），`id` 为空 [S7]。
- 群消息只有在应用具备相应接收权限时才会推送（§2.3）；`chat_type === 'p2p'` 的单聊消息无需 @ 即可收到 [S35][S28]。
- 事件的 `sender.sender_type` 可区分用户（`user`）与机器人（`bot` / `app`），用于忽略其他机器人或自己的消息、避免自循环 [S35][S7][S28]。

### 6.2 话题（话题群）

- 话题 ID `thread_id` 以 `omt_` 为前缀；消息不返回 `thread_id` 即不是话题消息 [S49][S48]。
- 两种群：**话题群**（群组 API 的 `chat_mode` 为 `topic`，创建后只能发话题）与**话题形式群**（`chat_mode` 为 `group`、`group_message_type` 为 `thread`，可在对话消息与话题消息间切换）[S49]。
- 创建话题：调用回复消息接口时传 `"reply_in_thread": "true"`，响应中返回 `thread_id` [S49][S5]。
- 话题内的回复都是在回复根消息，因此 `root_id` 与 `parent_id` 都指向话题根消息 [S48]。
- 读取话题内的消息：调用获取会话历史消息接口，`container_id_type` 取 `thread`、`container_id` 取 `thread_id` [S49]；`DH` 即这样处理，单页最多 50 条 [S9][S4]。
- **发送消息接口不能以 `thread_id` 为目标**：`receive_id_type` 的取值里没有 `thread_id` [S36]；`thread_id` 只作为转发消息、合并转发的目标类型出现 [S49]。要在话题内发言，必须用回复消息接口并带 `reply_in_thread: true` [S5][S32]。
- `DH` 把每个话题建模为独立的子会话，入站消息带 `thread_id` 时归入对应话题 [S7][S9]。`IM` 在话题形式群里按 `thread_id` 划分会话键 [S30]。
- 事件的 `chat_type` 在官方事件文档中只列出 `p2p` 与 `group` [S35]；`DH` 的代码额外处理了取值 `topic` [S7][S9]，该取值未在官方事件文档中出现 —— **未确认**。

### 6.3 消息编辑与撤回

- 编辑 text / post：`PUT /open-apis/im/v1/messages/{message_id}`；仅能编辑自己发送的、未撤回、未删除、且在可编辑时间内的消息；最多 20 次；可编辑时间由企业管理员设定 [S45]。相关错误码：`230071`（非发送者）、`230072`（超过 20 次）、`230073` / `230074`（密聊 / 密盾聊）、`230075`（超出可编辑时间）[S45]。
- 更新卡片：`PATCH`，14 天内、单条 5 QPS、需 `update_multi: true`（见 §5.2）；超过 14 天的错误码为 `230031` [S46]。
- 图片、文件、语音、视频消息没有编辑接口 [S5]。
- 撤回：`DELETE /open-apis/im/v1/messages/{message_id}`，仅按消息 ID 撤回 [S4][S5]。对方撤回消息时会有事件 `im.message.recalled_v1`，字段含 `chat_id`、`message_id`、`recall_time`、`recall_type` [S6]。
- **未确认**：机器人撤回自己消息的时间窗口与次数限制，本次未查阅官方“撤回消息”页面。
- 注意同一个错误码 `230075` 在不同接口含义不同：发送消息接口里表示“不支持向密聊、密盾聊发送消息” [S36]，编辑消息接口里表示“超出可编辑时间” [S45]。

### 6.4 文件与图片

- 发送流程是“先上传、再用 Key 发消息”：图片走 `POST /open-apis/im/v1/images`（multipart，`image_type: message`）得到 `image_key`；文件、语音、视频走 `POST /open-apis/im/v1/files`（带 `file_type`、`file_name`）得到 `file_key` [S4][S42]。
- `file_type` 必须与发送时的消息类型匹配，否则报 `230055` [S36][S14]。音频仅 OPUS 可作为语音播放，视频仅 MP4 可作为视频播放，其他格式应作为普通文件发送 [S14]。
- 上传得到的 Key 属于**上传它的应用**，其他应用不能使用；使用别的应用的 `image_key` 下载图片会得到 `234008` [S9][S4]。
- `DH` 设定的上限：图片 10 MB，文件 30 MB [S14]。官方上传页面本次未查阅，数值 **未确认**。
- 下载入站消息中的资源：`GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=image|file` [S4]。
- 卡片中的图片以 `img_key` 引用，下载走 `GET /open-apis/im/v1/images/{image_key}` [S4][S9]。

### 6.5 卡片回调（交互按钮）

- 用户点击卡片上的回传交互组件后，产生回调 `card.action.trigger`；应用需在 **3 秒内**响应，可返回 Toast 提示或新的卡片 [S47]。
- 回调体中 `event.context.open_message_id` 为卡片所在消息 ID，`event.context.open_chat_id` 为会话 ID；`event.operator.open_id` 为点击者；`event.action.value` 为组件绑定的自定义数据，`action.tag` 为组件标签，表单提交时 `action.form_value` 为各字段值 [S47][S6]。
- 回调里的 `event.token` 是延时更新卡片用的凭证，有效期 30 分钟，最多更新 2 次 [S47]。
- 未在 3 秒内响应时客户端报错 `200341`；未配置回调地址报 `200340`，该错误码的说明里提到“也可以选择使用长连接接收回调” [S47]。
- `DH` 通过长连接接收 `card.action.trigger`，并保证在 `config.callbackAnswerMs`（默认 1500ms，上限 2500ms）内回应答，超时则回复空应答 `{}` [S2][S1]。`IM` 同样通过长连接接收该回调 [S26]。
- **来源冲突**：官方 SDK README 的注意事项写着“目前长连接模式仅支持事件订阅，不支持回调订阅” [S51]，与卡片回调文档 [S47] 及两条实现的实际用法 [S2][S26] 矛盾。前者很可能是未更新的旧说明，但本次未在真实租户上验证 —— **未确认**。

### 6.6 已知的坑与来源冲突汇总

| 现象 | 说明 | 来源 |
|---|---|---|
| 3 秒确认时限 | 事件处理（含长连接）需在 3 秒内完成且不抛异常，否则按 15 秒、5 分钟、1 小时、6 小时重推，最多 4 次；耗时的模型调用必须放到确认之后异步进行 | [S39][S38] |
| 重复投递 | 链路为“至少一次”，成功接收后仍可能收到重复消息，须按 `message_id` 去重 | [S38][S35] |
| 集群模式 | 同一应用多个长连接客户端时只有一个随机收到事件，因此每个应用同一时间只能由一个进程接收事件 | [S39][S20] |
| 长连接需在线才能保存配置 | 后台选择“长连接”时必须有客户端在线 | [S39] |
| 去重键说法不一 | 「事件概述」建议 2.0 事件按 `event_id` 去重 [S38]；「接收消息」要求按 `message_id`、不要依赖 `event_id` [S35]。对消息事件以后者为准 | — |
| `230006` 被当作限流 | 官方定义为“未启用机器人能力” [S36]；`IM` 把它与 `230020` 一起作为可重试错误 [S29] | — |
| `230025` 的含义 | 官方：消息体长度超限 [S36]；`DH` 的错误表注释为“卡片元素过多” [S8] | — |
| `230034` 的含义 | 官方：`receive_id` 无效 [S36]；`DH` 的注释把它与“群内被禁言”并列 [S8] | — |
| `300305` | `DH` 错误表记为“卡片过大” [S8]；官方发送消息文档列出的卡片超限错误是 `230099` / `11310` [S36]，未见 `300305` —— **未确认** | — |
| `11232` | 官方：自定义机器人的限流码 [S37]；`DH` 将其归为限流 [S8]。对应用机器人应关注 `230020` 与 HTTP 429 | — |
| 事件时间单位 | 「接收消息」称 `header.create_time` 单位为毫秒 [S35]；「卡片回传交互回调」称 `header.create_time` 为微秒级 [S47]。`DH` 对数值按“小于 1e11 视为秒”等规则容错处理 [S6] —— **未确认** | — |
| 旧 token 接口被标为历史版本 | 两条实现仍使用 `/auth/v3/tenant_access_token/internal` [S3][S27]；官方推荐新接口 `https://accounts.feishu.cn/oauth/v3/token` [S41]。旧接口的下线时间未说明 —— **未确认** | — |
| SDK 握手与重连缺陷 | `IM` 为 SDK 的 `WSClient` 打了补丁：记录握手中的 socket、握手超时后只移除 `open` 监听器、重连按代次隔离 [S33] | — |
| 卡片回调可能无会话类型 | 回调体不携带群 / 单聊类型，`DH` 通过读取群信息接口判断，失败时按群处理 [S2][S9] | — |
| @ 所有人需权限 | text / post 的 @ 所有人要求群开启该功能 [S42]；卡片的 @ 所有人要求群主开启权限，否则卡片发送失败 [S44]。`DH` 提供配置键 `allowAtAll`，设为 `false` 时把 @ 所有人降级为文字 [S1][S10] | — |
| 群设置可拒绝发送 | 群开启“仅指定成员可发言”时报 `230018`；机器人被禁言或被接收者屏蔽时报 `230035` [S36] | — |

与调研时旧文档（现已删除）的差异：

- `protocol.md` / `login/README.md` 称“飞书没有 dsh-imi 侧的扫码登录”。平台提供扫码**创建应用**的设备流（§3.4）[S51][S17]，是否采用是 backend 的设计选择。
- `protocol.md` 的最小权限写作 `im:message`；`DH` 使用更窄的 `im:message:send_as_bot` + `im:message.p2p_msg:readonly` + `im:message.group_at_msg:readonly` [S16]，两者都被官方接受 [S36][S35]。
- `protocol.md` 的“约 5 条/秒/chat”与官方一致 [S36]，但官方另有“同一用户 5 QPS”“每应用每租户 1000 次/分钟、50 次/秒”两层限制 [S36][S37]。
- `protocol.md` 称卡片“14 天 patch 窗口”，与官方一致 [S46]。
- `protocol.md` 称“不能 `receive_id_type=thread_id` 新建消息”，与官方一致 [S36][S49]。

## 7. 引用清单

### 7.1 仓库来源

| 编号 | 来源 |
|---|---|
| S1 | `DH @ 9e7a095:vendor/im/adapter-lark/src/config.ts:22-26, 67-89, 91-102` |
| S2 | `DH @ 9e7a095:vendor/im/adapter-lark/src/ws.ts:4-27, 87-99, 235-257, 290-315, 351-379, 409-457, 470-503` |
| S3 | `DH @ 9e7a095:vendor/im/adapter-lark/src/api/token.ts:4-9, 57, 86-98, 131-172` |
| S4 | `DH @ 9e7a095:vendor/im/adapter-lark/src/api/client.ts:112, 215-236, 341-349, 359-367, 376-407, 420-439, 451-477, 491-518, 551-582` |
| S5 | `DH @ 9e7a095:vendor/im/adapter-lark/src/send.ts:4-29, 73-78, 89-113, 157-170, 183-237, 248-286` |
| S6 | `DH @ 9e7a095:vendor/im/adapter-lark/src/api/events.ts:25-46, 56-105, 127-157, 285-304` |
| S7 | `DH @ 9e7a095:vendor/im/adapter-lark/src/decode.ts:8-16, 35-42, 111-178, 634-637, 733-763, 822-849, 889-936, 950-980` |
| S8 | `DH @ 9e7a095:vendor/im/adapter-lark/src/errors.ts:9-20, 35, 91-142, 154-168, 229-237` |
| S9 | `DH @ 9e7a095:vendor/im/adapter-lark/src/bot.ts:218-250, 279-288, 320-341, 358-376, 381-399, 436-478` |
| S10 | `DH @ 9e7a095:vendor/im/adapter-lark/src/modes/post.ts:1-30, 129-152, 593-692` |
| S11 | `DH @ 9e7a095:vendor/im/adapter-lark/src/modes/card.ts:1-47, 263-284, 844-858, 872-880, 964-977, 1000-1021` |
| S12 | `DH @ 9e7a095:vendor/im/adapter-lark/src/modes/card-markdown.ts:1-29, 47-57, 107-110` |
| S13 | `DH @ 9e7a095:vendor/im/adapter-lark/src/modes/shared.ts:1-8, 12-36, 64-97` |
| S14 | `DH @ 9e7a095:vendor/im/adapter-lark/src/prepare.ts:4-26, 50-53` |
| S15 | `DH @ 9e7a095:packages/experimental/im-connector-lark/README.zh.md:28-68, 78-80, 118-122` |
| S16 | `DH @ 9e7a095:packages/experimental/im-connector-lark/src/manifest.ts:13-17, 46-97, 104-111, 120-145` |
| S17 | `DH @ 9e7a095:packages/experimental/im-connector-lark/src/registration.ts:10-20, 61-69, 78-86, 131-205` |
| S18 | `DH @ 9e7a095:packages/experimental/im-connector-lark/src/readiness.ts:14-21, 82-139` |
| S19 | `DH @ 9e7a095:packages/experimental/im-connector-lark/src/platform.ts:40-70` |
| S20 | `DH @ 9e7a095:packages/experimental/im-bundle/README.zh.md:28-40, 81-82` |
| S21 | `DH @ 9e7a095:packages/experimental/im-connector/README.zh.md:55-75, 90` |
| S22 | `DH @ 9e7a095:vendor/im/README.md:11, 13, 42` |
| S23 | `DH @ 9e7a095:vendor/im/adapter-lark/package.json:2-4, 57-63` |
| S24 | `DH @ 9e7a095:packages/connector/feishu/README.zh.md:12` |
| S25 | `IM @ 608e46c:package.json:129-131` |
| S26 | `IM @ 608e46c:src/channels/feishu/feishu-runtime.mjs:373-386, 427-448, 483-527` |
| S27 | `IM @ 608e46c:src/channels/feishu/feishu-app.mjs:34-60` |
| S28 | `IM @ 608e46c:src/channels/feishu/bridge.mjs:1015-1021, 1223-1254` |
| S29 | `IM @ 608e46c:src/channels/feishu/bridge.mjs:5714-5720, 5729-5747, 5804-5810` |
| S30 | `IM @ 608e46c:src/channels/feishu/message-utils.mjs:69-85, 99-113, 178-184` |
| S31 | `IM @ 608e46c:src/channels/feishu/feishu-channel.mjs:8-25, 160-210, 594-621` |
| S32 | `IM @ 608e46c:src/channels/feishu/feishu-runtime.mjs:754-798, 817-836, 895-914` |
| S33 | `IM @ 608e46c:plugin-src/host/lark-sdk-handshake-patch.mjs:3-60` |
| S34 | `IM @ 608e46c:plugin-src/host/channels/feishu/production.mjs:244`；`src/channels/feishu/registration-manager.mjs:17-29, 69-76` |

### 7.2 网页来源（访问日期均为 2026-12-17）

| 编号 | URL（小节名） |
|---|---|
| S35 | https://open.feishu.cn/document/server-docs/im-v1/message/events/receive （接收消息：前提条件、权限要求、注意事项、事件体） |
| S36 | https://open.feishu.cn/document/server-docs/im-v1/message/create （发送消息：前提条件、使用限制、请求体、错误码、230099 子错误码） |
| S37 | https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control （频控策略：触发限制后的响应、如何处理限制情况、频控策略等级、如何针对应用、企业提升 API 接口频控） |
| S38 | https://open.feishu.cn/document/server-docs/event-subscription-guide/overview （事件概述：订阅流程、事件版本、事件推送） |
| S39 | https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case （使用长连接接收事件：功能优势、注意事项、步骤一：集成 SDK、步骤二：设置订阅方式） |
| S40 | https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal （自建应用获取 tenant_access_token：注意事项、请求、响应） |
| S41 | https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/authentication-management/access-token/tenant_access_token （自建应用获取 tenant_access_token：请求、响应、错误码） |
| S42 | https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json （发送消息内容结构：文本 text、富文本 post、md：Markdown 标签、卡片 interactive） |
| S43 | https://open.feishu.cn/document/server-docs/im-v1/message-content-description/message_content （接收消息内容结构：文本 text、富文本 post、卡片 interactive、合并转发 merge_forward） |
| S44 | https://open.feishu.cn/document/feishu-cards/card-components/content-components/rich-text （富文本（Markdown）：注意事项、组件属性、支持的 Markdown 语法、特殊字符转义说明） |
| S45 | https://open.feishu.cn/document/server-docs/im-v1/message/update （编辑消息：使用限制、请求、错误码） |
| S46 | https://open.feishu.cn/document/server-docs/im-v1/message-card/patch （更新已发送的消息卡片：注意事项、使用限制、错误码） |
| S47 | https://open.feishu.cn/document/feishu-cards/card-callback-communication （卡片回传交互回调：回调、回调结构体、响应回调的结构体、错误码） |
| S48 | https://open.feishu.cn/document/server-docs/im-v1/message/intro （消息管理概述：字段说明） |
| S49 | https://open.feishu.cn/document/im-v1/message/thread-introduction （话题概述：话题 ID 说明、如何获取 thread_id、话题相关的 API 操作、常见问题） |
| S50 | https://open.feishu.cn/document/faq/trouble-shooting/how-to-enable-bot-ability （如何启用机器人能力） |
| S51 | https://github.com/larksuite/node-sdk/blob/main/README.zh.md （飞书开放接口 SDK README：安装、创建 client、处理事件、challenge 校验、使用长链模式处理事件、一键创建应用） |
| S52 | https://registry.npmjs.org/@larksuiteoapi/node-sdk/latest （`@larksuiteoapi/node-sdk@1.78.0` 的包元数据：version、repository、dependencies） |
| S53 | https://github.com/larksuite/oapi-sdk-nodejs/blob/main/README.zh.md （旧仓库 README：顶部 Deprecated 提示、处理消息卡片回调示例） |

## 8. 机器人账号数量上限（2026-12-18 补查）

- **企业自建应用（机器人是应用的一种能力）**：官方开发者文档**没有**写明每个企业（租户）或每个用户最多能创建多少个自建应用，也**没有**提额、申请或付费提升的说明——**未确认**。
- 查过的页面（访问日期均为 2026-12-18；页面按站点提供的纯 Markdown 版本 `URL.md` 读取）：https://open.feishu.cn/document/home/app-types-introduction/overview（*应用概述*）、https://open.feishu.cn/document/home/introduction-to-custom-app-development/self-built-application-development-process（*企业自建应用开发流程* → *创建并配置应用*）、https://open.feishu.cn/document/client-docs/h5/development-guide/step1（*步骤一：创建并配置自建应用*）、https://open.feishu.cn/document/home/intro-to-custom-app-review（*发布与审核自建应用*）、https://open.feishu.cn/document/faq/application-management（*应用管理和发布*）、https://open.feishu.cn/document/client-docs/bot-v3/bot-overview（*机器人概述*）、https://open.feishu.cn/document/isv-guides/publish-your-app/step1-create-a-store-application（*二、创建商店应用*），以及站点索引 https://open.feishu.cn/llms.txt 和它列出的 54 个 `llms-docs` 分类索引；用“数量 / 上限 / 最多 + 应用 / 机器人”检索均无应用数上限的表述。
- 唯一相关的官方数字不是应用数上限：FAQ *应用管理和发布* 写“每个应用只能创建 3 个测试企业”（https://open.feishu.cn/document/faq/application-management，访问日期 2026-12-18）。

## 9. 媒体与引用：开放平台事实与参考（2026-12-20 补查）

> 目的：为 [设计 §13「媒体与引用设计」](../design/feishu.md#13-媒体与引用设计2026-12-20-追加) 提供「图片 / 文件 + 引用」的事实依据。
> 官方页面访问日期均为 **2026-12-20**，读的是站点提供的纯 Markdown 版本（`<页面地址>.md`）。SDK 事实来自本仓库安装的
> `@larksuiteoapi/node-sdk@1.73.0`（`node_modules/@larksuiteoapi/node-sdk/lib/index.js`，CJS 单文件）与其依赖
> `axios@1.22.0`、`form-data@4.0.7`、`combined-stream@1.x`；本机实测 Node `v24.24.0`。新增出处编号从 [S54] 起，清单在 §9.9。
>
> 与 §6.4 的关系：§6.4 当时把上传上限标为「未确认」，本节用官方页面补齐（10 MB / 30 MB 属实），并补充 `file_type` 与消息类型的
> 匹配规则、资源下载的大小 / Range 规则。

### 9.1 新增来源

| 简称 | 路径 / 版本 |
|---|---|
| `SDK` | `node_modules/@larksuiteoapi/node-sdk@1.73.0`：`lib/index.js`（运行时）、`types/index.d.ts`（类型） |
| `axios` | `node_modules/axios@1.22.0`（SDK 的依赖，`package.json` `dependencies.axios: ^1.16.0`） |
| `form-data` | `node_modules/form-data@4.0.7`（axios 的依赖）；`combined-stream@1.0.8`、`delayed-stream`（form-data 的依赖） |
| `IM` | dsh-im 仓库 `https://github.com/xmanrui/dsh-im` @ `608e46c`，`src/channels/feishu/*`、`docs/方案/Issue-208-*.md`、`docs/方案/Issue-211-*.md` |
| `DH` | DeepSeek Harness 仓库 `https://github.com/deepseek-ai/deepseek-harness` @ `9e7a095`，`vendor/im/adapter-lark/src/decode.ts`、`api/client.ts` |
| 本机实测 | 脚本 `/tmp/sdk-upload-probe.mjs`、`/tmp/sdk-upload-big.mjs`、`/tmp/sdk-upload-lazy.mjs`、`/tmp/sdk-upload-cancel.mjs`、`/tmp/sdk-upload-repro.mjs`、`/tmp/sdk-upload-formdata.mjs`（不入库）：用本地 `node:http` 服务替代 `open.feishu.cn`——SDK 的 `formatDomain` 对枚举外的值原样返回（`lib/index.js:289-299`），但 `fillApiPath` 把 URL 里的 `:xxx` 当路径参数，域名不能带端口，所以通过 `Client({ httpInstance })` 注入一个改写 URL 的 axios 实例再交给真正的 http adapter，并复刻 SDK 的响应拦截器（`lib/index.js:196-204`） |

### 9.2 入站媒体：`content` JSON 形状

事件 `im.message.receive_v1` 的 `message.message_type` 与 `message.content`（JSON **字符串**）[S66]；各类型的内容结构见官方「接收消息内容结构」[S62]：

| `message_type` | `content` 解析后 | 来源 |
|---|---|---|
| `text` | `{ "text": "@_user_1 hello" }`（@ 写成 `@_user_N`，身份在 `message.mentions[].key`） | [S62][S35] |
| `image` | `{ "image_key": "img_…" }`；没有文字 | [S62] |
| `file` | `{ "file_key": "…", "file_name": "test.txt" }`；没有文字 | [S62] |
| `post`（富文本） | `{ "title": "…", "content": [ [节点, …], … ], "content_v2"?: … }`：**事件里 `title` / `content` 在顶层**；`DH` 的注释同样写明「平台推送的消息携带 `{"title","content"}`，**读取类接口**（如 `message.get`）可能按语言包一层 `zh_cn` / `en_us` / `ja_jp` 并附加 `content_v2`」（`decode.ts:459-467` [S68]）；dsh-im 的入站解析也直接读顶层 `title` / `content`（`message-utils.mjs:237-250` [S67]） | [S62][S68] |
| `interactive`（卡片） | `{ "title": …, "elements": [ [组件…], … ] }` 或 JSON 2.0 的 `{ "schema": "2.0", "header": …, "body": { "elements": […] } }`；与发送时的结构不完全一致 | [S62] |
| `audio` / `media` / `sticker` / `share_chat` / `share_user` / `merge_forward` / `system` | 各有自己的结构 | [S62] |

`post` 的段落（`content[]` 的每一项是一个节点数组）内节点按 `tag` 区分 [S62]：

| `tag` | 字段 | 说明 |
|---|---|---|
| `text` | `text`、`style?: string[]` | 文本；`style` 取值 `bold` / `underline` / `lineThrough` / `italic` |
| `a` | `text`、`href` | 超链接 |
| `at` | `user_id`（形如 `@_user_1`）、`user_name` | @，身份同样查 `mentions[].key` |
| `img` | `image_key` | 图片；**图片、视频元素必须独占一个段落**（发送结构的说明 [S63]） |
| `media` | `file_key`、`image_key`（封面）、`duration?` | 视频 |
| `emotion` | `emoji_type` | 表情 |
| `code_block` | `language`、`text` | 代码块 |
| `hr` | — | 分割线 |
| `md` | `text` | 仅出现在 `content_v2`；旧 `content` 里被转换为其它标签 |

**群聊里的媒体消息**：`@` 判定只能靠 `message.mentions`（§6.1）；`image` / `file` 消息没有文字、也就没有 `mentions`，群里**只有 `post`
能同时带 `@bot` 与图片**（`at` 节点 + `img` 节点）。私聊里三类都无需 @。**群里纯图片 / 纯文件消息永远不会成为输入**，这是平台数据决定的。

### 9.3 入站媒体：下载 `im/v1/messages/{id}/resources/{key}` [S59]

| 项 | 事实 |
|---|---|
| 请求 | `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image\|file`；`file_key` 与 `message_id` 必须匹配（否则 `234003`） |
| `type` | `image`：消息中的图片或富文本中的图片；`file`：消息中的文件、音频、视频（表情包除外） |
| 大小 | `type=file` 不带 Range 只支持 **< 100 MB**；≥ 100 MB 要用 `Range: bytes=<start>-<end>` 分片（单片 ≤ 32 MB）并在本地合并；`type=image` **不支持 Range**，只支持 < 100 MB。超出返回 `234037` |
| 不支持 | 表情包；合并转发（含子消息）与卡片消息的资源（`234043`）；保密消息（`234038`） |
| 响应 | HTTP 200 返回**文件二进制流**；文件类型由响应头 `Content-Type` 给出 |
| 权限（任一） | `im:message`、`im:message:readonly`、`im:message.history:readonly` |
| 频控 | 1000 次/分钟、50 次/秒 |
| 其它错误码 | `230110` 消息已删除、`234004` 应用不在会话内、`234009` 外部群、`234040` 消息对操作者不可见、`234045` / `234046` Range 格式 / 范围 |

SDK（`lib/index.js:67724-67768`；类型 `types/index.d.ts:266479-266491`）：

```ts
client.im.v1.messageResource.get({ path: { message_id, file_key }, params: { type } })
  // → Promise<{ writeFile(filePath): Promise<unknown>; getReadableStream(): Readable; headers: any }>
```

- 内部是 `httpInstance.request({ …, method: 'GET', responseType: 'stream', $return_headers: true })`；响应拦截器把结果整理成
  `{ data: <IncomingMessage>, headers }`（`lib/index.js:196-204`），SDK 再包成上面三个方法。**`getReadableStream()` 返回 axios 的原始
  响应流**（Node `Readable`，字节模式，可直接 `for await` 或交给 `stage`）；`writeFile` 会在 backend 进程里写磁盘，**本 backend 不用**。
- `headers` 是 axios 响应头对象，`headers['content-type']` 可读。
- **HTTP 4xx 时 axios 抛 `AxiosError`，`error.response.data` 是一个未消费的流**（`responseType: 'stream'`），不是解析好的 JSON：现有
  `classifyFailure` 读不到 `code`。要拿到 `234037` / `99991672` 之类的错误码必须把这个小流读完（dsh-im 的 `feishuProviderCode` 也是
  这样做的，`message-utils.mjs:346-360` [S67]）；读完或 `destroy()` 同时释放了连接。
- SDK 的请求没有 axios `timeout` / `signal`（typed API 只传 url / method / data / params / headers，`lib/index.js:67725-67736`）；超时只能由
  backend 的 `bounded` 放弃等待，正文流的超时由 backend 自己计时并 `destroy(new Error())`。

### 9.4 出站媒体：上传与发送

**上传图片** `POST /open-apis/im/v1/images` [S60]：multipart，字段 `image_type`（`message` 发消息 / `avatar` 头像）、`image`（文件）。
≤ **10 MB**、不能为 0；格式 JPG / JPEG / PNG / WEBP / GIF / BMP / ICO / TIFF / HEIC（TIFF、HEIC 上传后转 JPG）；分辨率 GIF ≤ 2000×2000、
其它 ≤ 12000×12000。权限任一：`im:resource`、`im:resource:upload`。频控 1000 次/分钟、50 次/秒。响应 `{ code, msg, data: { image_key } }`。
错误码：`234006` 超限、`234010` 空文件、`234011` 不支持的图片格式、`234039` 分辨率超限、`234007` 未启用机器人。

**上传文件** `POST /open-apis/im/v1/files` [S61]：multipart，字段 `file_type`（`opus` / `mp4` / `pdf` / `doc` / `xls` / `ppt` / `stream`，不属于前六类
用 `stream`）、`file_name`（**带后缀**）、`duration?`（音视频毫秒）、`file`。≤ **30 MB**、不能为 0。权限、频控、错误码同上传图片。
响应 `{ code, msg, data: { file_key } }`。

**发送**：`msg_type: 'image'` 的 `content` 为 `{"image_key": "…"}`，`msg_type: 'file'` 为 `{"file_key": "…"}` [S63]；两者都**没有文字字段**
（没有 caption）。`reply` 接口与 `create` 接受同一组 `msg_type`（dsh-im 在 `reply` 上发过 `audio`，`bridge.mjs:5184-5187` [S67]）。
`230055`：上传时的 `file_type` 必须与发送的消息类型匹配——**按 `mp4` 上传就必须以 `media` 发送、按 `opus` 上传就必须以 `audio` 发送**
[S65]，所以只发 `msg_type: 'file'` 的 backend 不能把 mp4 / opus 按其类型上传，要用 `stream`。

SDK（`lib/index.js`；类型 `types/index.d.ts`）：

```ts
client.im.v1.image.create({ data: { image_type: 'message', image: Buffer | fs.ReadStream } })          // :67439-67455；types :266231-266238
client.im.v1.file.create({ data: { file_type, file_name, duration?, file: Buffer | fs.ReadStream } })  // :67691-67707；types :266453-266462
// 两者返回的是 HTTP 2xx 响应体的 data 字段，即顶层 { image_key } / { file_key }、没有 code（lib/index.js:67454 / :67706 的 `return res?.data`，
// 其中 res 已被默认 httpInstance 的响应拦截器换成响应体；类型声明与 2026-12-20 的 fake axios adapter 实测一致——勘误：此前写作「与实测不符」）。
// 2xx 但 code ≠ 0 时没有 data，SDK 返回 null。dsh-im 两处都读（bridge.mjs:2453），dsh-imi 同样兼容 body.data.key 与 body.key 两种形状。
```

### 9.5 SDK 上传是否流式：源码路径与本机实测

**结论：给 `image` / `file` 字段传 `fs.createReadStream(path)` 时是真流式；传 `Buffer` 是整读；传 `form-data` 包的实例会坏掉。**

源码路径（上传一个文件时数据经过的链）：

1. SDK `image.create` / `file.create` 先经 `formatPayload`：`data = Object.assign({}, payload.data, options.data)`（`lib/index.js:100775`）——
   **`data` 被复制成普通对象**；随后以 `Content-Type: multipart/form-data`（无 boundary，`:67447` / `:67699`）调 axios。
2. axios `transformRequest`：普通对象 + multipart 类型 → `toFormData(data, new env.FormData())`（`lib/defaults/index.js:78-97`）；Node 下
   `env.FormData` **就是 `form-data` 包**（`lib/platform/node/classes/FormData.js:1-3`）。`toFormData` 对 `Buffer` / `TypedArray` 值原样保留
   （`lib/helpers/toFormData.js:136-141`），对 `Readable` 不做转换，交给 `formData.append('image', value)`（`:235`）；`form-data` 把流当作
   文件部件（`filename` 取 `basename(value.path)`）。
3. axios http adapter 认出它是 `form-data` 实例（`isFunction(data.getHeaders)`，`lib/adapters/http.js:1038-1054`）：用 `getHeaders()` 设置带
   boundary 的 `Content-Type`，用 `getLength()` 算 `Content-Length`（`form-data` 对 `fs.ReadStream` 走 `fs.stat(value.path)`，
   `lib/form_data.js:157-166`；算不出则不设长度、改 chunked），然后 **`uploadStream.pipe(req)`**（`http.js:1735`）——文件字节在 socket
   排空时逐块从磁盘读出。**没有任何地方把流聚合成 Buffer**：`getBuffer` 在 axios 里没有调用点，`formDataToStream` / `formDataToBlob`
   只用于原生 `FormData` 分支（`http.js:1022-1037`）。
4. `maxBodyLength` / `maxContentLength`：SDK 的 `defaultHttpInstance = axios.create()`（`lib/index.js:185`）没有设置，axios 默认 `-1`（不限）；
   客户端没有大小上限，只有服务端的 10 / 30 MB。
5. 取消：SDK 的 typed API 不透传 axios `timeout` / `signal`，但 axios 在 body 流上挂了 `once('error', err => req.destroy(err))` 与
   `on('close', …)`（`http.js:1685-1701`）——**`stream.destroy(new Error(…))` 能让请求随之中止**；不带 Error 的 `destroy()` 不行（见下表）。

本机实测（3 MiB 文件，本地服务记录请求头与正文分块；[S58]）：

| 入参形态 | 到达服务端的请求 | 结论 |
|---|---|---|
| A. `im.image.create({ data: { image_type, image: Buffer } })`（dsh-im 的做法） | multipart，`name="image"`（无 filename），`Content-Length` 3 146 044，正文一次到齐 | 整读 |
| **B. `im.image.create({ data: { image_type, image: fs.ReadStream } })`** | multipart，`name="image"; filename="<basename>"`，`Content-Length` 3 146 076（= `stat` 大小 + 开销），64 KiB 分块 | **流式** |
| C. `im.image.create({ data: <form-data 实例> })` | 字段变成 `_overheadLength`、`_valueLength`、`_valuesToMeasure[]`（文件落在错误的字段名下），`image_type` 丢失，chunked | **不可用**：`Object.assign` 把实例拆成普通对象，丢了原型与 `pipe` / `getHeaders` |
| D. `client.request({ data: <form-data 实例>, headers: form.getHeaders() })` | 同 C | **不可用** |
| E. `im.file.create({ data: { file_type, file_name, file: Buffer } })` | 同 A | 整读 |
| F. `im.file.create({ data: { …, file: fs.ReadStream } })` | 同 B | 流式 |
| G. 纯 axios + `form-data` 实例 + `getHeaders()`（不经 SDK，对照） | 同 B | 流式 |
| H. 纯 axios + `data = ReadStream`（非 multipart，对照） | chunked，无 `Content-Length` | 流式 |
| I. 纯 axios + 原生 `FormData` + `Blob`（对照） | boundary `axios-1.22.0-boundary-…`，有 `Content-Length` | 整读（Blob 必须先有全部字节） |

进一步的验证 [S58]：

- **64 MiB 稀疏文件**（服务端每 4 MiB 停 2 ms 模拟慢链路）：B / A / G / H 四种形态服务端都收到完整正文；B / G / H 是 1026 个 64 KiB 块，
  A 是 1025 块。进程 RSS 增量 B ≈ 87 MiB、A ≈ 194 MiB、H ≈ 90 MiB——而**只读文件不发网络**的基线就有 +47 MiB（64 MiB 文件），RSS 受
  分配速率 / GC 影响，**不能当作是否缓冲的证据**，故另做下一项。
- **慢生产者**（自定义 `Readable`，每 2 ms 产 64 KiB、共 16 MiB，带 `path` 属性让 `form-data` 能 `stat` 出长度）经 `im.file.create`：服务端
  在整个 564 ms 的生产期间**持续**收到 chunk（每 100 ms 桶 42 / 46 / 47 / 47 / 46 / 31 块），首块 6 ms、末块 563 ms，与生产者的首 / 末产出
  （13 / 563 ms）同步——字节是边读边发的，不是攒齐后一次发出。
- **取消**：上传进行到 60 ms 时 `stream.destroy(new Error('deadline'))` → 上传 Promise 在 62 ms 内 reject（`Error: deadline`），服务端收到
  `aborted`，fd 已关闭。**`stream.destroy()` 不带 Error 时 Promise 永不 settle、请求悬挂**：form-data 的 `CombinedStream` 只转发源的
  `error`（`combined-stream/lib/combined_stream.js:130-134`），不转发 `close`；无 Error 的 destroy 既无 `error` 也无 `end`。
- **稳定性**：1 / 3 / 5 / 10 MiB 各 5 次、64 MiB 一次，B / F 形态均无异常。`form-data` 的 `CombinedStream` 有 2 MiB 的 `maxDataSize` 保护
  （`combined-stream/lib/combined_stream.js:10`，超限抛 `DelayedStream#maxDataSize … exceeded`），首次探测里它只在 C / D（把 `form-data`
  实例塞进 SDK）的形态下出现过，B / F 形态未复现。

### 9.6 被引用消息：读取与媒体

- 「回复」在飞书里是 **`parent_id` / `root_id`**（仅回复场景返回；话题内两者都指向话题根消息）[S66][S48]，事件**不带**被引用的正文；
  `upper_message_id` 只在合并转发里出现 [S64]。现有 backend 已按 `parent_id` → `root_id` 取 `quoteId` 并用 `message.get` 回读
  （`src/inbound.ts:86-92`、`src/runtime.ts:328-344`）。
- `GET /open-apis/im/v1/messages/{message_id}` 返回 `data.items[]`，每项含 `msg_type`、`body.content`（JSON 字符串）、`deleted`、`updated`、
  `mentions`（读取接口的 `mentions[].id` 是字符串、另有 `id_type`，§2.3）[S64]。`deleted: true` 时 `content` 不返回。
- 被引用消息的媒体能读到：`body.content` 按 §9.2 的结构解析出 `image_key` / `file_key`，再用**被引用消息的 `message_id`** 调 §9.3 的资源
  接口下载（`file_key` 必须与 `message_id` 匹配）。dsh-im 正是这样做的：`feishuReplyReference` 把回读的 item 包装成事件形状再走同一套解析
  与下载（`message-utils.mjs:540-581` [S67]）；Issue-211 的方案要点也是「只处理直接被引用的一条、不递归展开、复用同一套下载来源」
  （`docs/方案/Issue-211-*.md:64-72` [S69]）。
- `post` 在读取接口里可能带语言包装（`zh_cn` 等），事件里不带（§9.2）；解析要两种都认。
- **权限**：`message.get` 页写明应用身份读取**群聊**消息要在 `im:message` / `im:message:readonly` 之外再开 `im:message.group_msg` [S64]；
  现有 backend 与 README 只列 `im:message:readonly`。真机上回读群里的被引用消息是否必须 `group_msg`——**未确认**，本设计不改变这一点，
  只把资源下载所需的权限列进 README。

### 9.7 选项对比

**入站 `post`：一条消息怎么进气泡**

| | (a) 单条交错：text / img 节点按出现顺序成为同一气泡的部件 | (b) 拆成多条 `input`（每个媒体段一次） | (c) 只取文字，图片留占位 |
|---|---|---|---|
| 合同 §2「一次用户气泡 = 一次调用」 | ✓ | ✗ | ✓ |
| 保留用户看到的图文顺序 | ✓ | 每段是独立输入，顺序只靠核心队列的到达序 | ✗ |
| 代码 | `parseInbound` 多一个段落遍历 + 下载 | 更少 | 最少 |
| lead 已定 | **选 (a)** | 否 | 否 |

**出站上传：经 SDK 还是自己发 HTTPS**

| | (a) SDK `im.image.create` / `im.file.create` + `fs.ReadStream` | (b) SDK + `form-data` 包实例 | (c) 直接 `https` / `fetch` 自己拼 multipart | (d) SDK + `Buffer`（dsh-im 做法） |
|---|---|---|---|---|
| 真流式（合同 §1 / §16） | ✓（§9.5） | ✗（实例被 `Object.assign` 拆散，请求体错误） | ✓ | ✗（≤ 30 MB 整读） |
| 新依赖 / 新 HTTP 栈 | 0 | +1（`form-data`）且不可用 | 第二套：token 获取（SDK 的 `tokenManager` 是内部对象）、超时、中止、错误归一化都要重做 | 0 |
| 错误形状 | 与现有 `classifyFailure` 相同（2xx 的 `code` / `AxiosError`） | — | 自己定义 | 同 (a) |
| 取消 | `stream.destroy(new Error())`（§9.5） | — | 自带 `signal` | 不可取消 |
| 测试缝 | fake SDK 的 `image.create` / `file.create` 消费传入的流即可断言「分块到达、非整读」 | — | 要替代 `https` | 断言 Buffer |
| 选择 | **选 (a)** | 否 | 否 | 否 |

**出站图文排布（备选记录）**：飞书 `post` 支持 `img` 节点（`image_key` 引用），理论上能把「文字 + 多张图」放进一条 `post`（图片各占一段，
受 30 KB 请求体上限约束的是 JSON 而非图片字节）；文件不行（`post` 里只有视频 `media`）。lead 已定为 image / file 各自单发（设计 §13.1
第 4 条），此处只记录不展开。

### 9.8 dsh-im 与 DSH 适配器的做法（只取思路）

- **下载**：dsh-im `feishuResourceStream`（`message-utils.mjs:389-420` [S67]）调 `messageResource.get`，取 `getReadableStream()`，按响应头
  `content-length` 预检大小；拿到 `234037`（超 100 MB）时改走 `downloadFeishuResourceRanges`（`resource-download.mjs:43-92`：8 MiB 一片、
  校验 `Content-Range`）——dsh-imi 不做 Range 分段（lead 已定）。权限缺失时它把错误转成「需要 `im:message:readonly`」的提示
  （`:380-386`）。语音回复路径用 `writeFile` 写临时目录再读回（`voice.mjs:28-40`）——backend 运行时写磁盘，dsh-imi 不采用。
- **上传**：dsh-im 一律传 `Buffer`（`feishu-channel.mjs:472-491`、`bridge.mjs:2450-2453`、`:5177-5180`），文件先 materialize 成字节；`file_type`
  只对 mp4 用 `mp4`（并以 `post` 的 `media` 节点发送）、语音用 `opus`（以 `audio` 发送），其余 `stream`。上传超时 120 s 起。
- **入站 `post`**：`postContent`（`message-utils.mjs:237-262`）取 `title`、按段落把 `text` / `a` / `link` 的 `text` 拼成行、收集 `img.image_key`；
  `a` 的 `href` 丢弃。卡片正文用 `interactiveCardText`（`:133-233`，约 100 行的多层遍历）。
- **引用**：见 §9.6。Issue-208（提问期间图片转交）的核心是「图片直接进入普通队列、由队列去重收尾」，与 dsh-imi 的「串行链 + 一次
  input」不是同一个问题，不取。
- **DSH 适配器**：`decode.ts:459-480`（`parsePost` 两种包装都认、优先 `content_v2`）、`:540-632`（`img` / `media` / `image` / `file` 都变成
  「可下载的引用」，`a` 有 `href` 才变成链接元素）；资源下载 `api/client.ts:521-560` 提供「不缓冲的流」与「整读」两种，Key 归属说明在
  `:573` 一带 [S68]。

### 9.9 新增引用清单

### SDK 与依赖源码（本仓库 `node_modules`，版本见 §9.1）

- **[S54]** `@larksuiteoapi/node-sdk@1.73.0 lib/index.js:185-204`（`defaultHttpInstance = axios.create()` 与响应拦截器）、`:289-299`
  （`formatDomain`）、`:67439-67455`（`image.create`）、`:67691-67707`（`file.create`）、`:67724-67768`（`messageResource.get`：
  `responseType: 'stream'`、`$return_headers`、`writeFile` / `getReadableStream` / `headers`）、`:100681-100735`（`Client` 构造，
  `httpInstance` 注入点 `:100712`）、`:100736-100779`（`formatPayload`，`data` 的 `Object.assign` 在 `:100775`）、`:100780-100807`
  （`client.request`，同样经过 `formatPayload`）
- **[S55]** `@larksuiteoapi/node-sdk@1.73.0 types/index.d.ts:266231-266238`（`image.create` 入参 `image: Buffer | fs.ReadStream`）、
  `:266453-266462`（`file.create`）、`:266479-266491`（`messageResource.get`）
- **[S56]** `axios@1.22.0`：`lib/platform/node/classes/FormData.js:1-3`（Node 的 `FormData` 类即 `form-data`）、`lib/defaults/index.js:44-58` 与
  `:78-97`（`transformRequest`：multipart → `toFormData`）、`lib/helpers/toFormData.js:121-150`（`convertValue`）与 `:194-238`
  （`defaultVisitor`）、`lib/adapters/http.js:1022-1037`（原生 `FormData` 分支）、`:1038-1054`（`form-data` 分支：`getHeaders` /
  `getLength`）、`:1685-1701`（body 流的 `error` / `close` 处理）、`:1706-1735`（`maxBodyLength` 计数与 `pipe(req)`）
- **[S57]** `form-data@4.0.7 lib/form_data.js:141-166`（`_lengthRetriever` 对 `fs.ReadStream` 做 `fs.stat`）、`:412-437`（`getLength`）；
  `combined-stream@1.0.8 lib/combined_stream.js:10`（`maxDataSize = 2 MiB`）、`:40-57`（`append` 包装 `DelayedStream`、转发 `error`）、
  `:130-134`（`_handleErrors`）
- **[S58]** 本机实测，Node `v24.24.0`，脚本见 §9.1「本机实测」；结果见 §9.5 的两张表（2026-12-20）

### 网页来源（访问日期 2026-12-20，读 `.md` 版本）

- **[S59]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get （获取消息中的资源文件：使用限制、权限要求、查询参数、响应、错误码）
- **[S60]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/image/create （上传图片：使用限制、请求体、响应、错误码）
- **[S61]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/file/create （上传文件：使用限制、请求体 `file_type` 枚举、响应、错误码）
- **[S62]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/im-v1/message/events/message_content （接收消息内容结构：text、post、image、file、interactive 等）
- **[S63]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/im-v1/message/create_json （发送消息内容结构：post 的 `zh_cn` 包装与「图片、视频元素必须独占一个段落」、image、file）
- **[S64]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/get （获取指定消息的内容：权限要求、响应字段 `msg_type` / `deleted` / `body.content` / `upper_message_id`）
- **[S65]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create （发送消息：`msg_type` 枚举、请求体上限、错误码 `230055` / `230025`）
- **[S66]** https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive （接收消息：`content` / `mentions` / `parent_id` / `root_id` 字段）

### 仓库来源

- **[S67]** `dsh-im @ 608e46c:src/channels/feishu/message-utils.mjs:133-233`（`interactiveCardText`）、`:237-262`（`postContent`）、
  `:346-360`（`feishuProviderCode`：读错误体流取错误码）、`:380-386`（权限缺失提示）、`:389-420`（`feishuResourceStream`）、
  `:540-581`（`feishuReplyReference` 回读被引用消息并复用同一套解析 / 下载）；`src/channels/feishu/resource-download.mjs:3`
  （`RESOURCE_CHUNK_BYTES = 8 MiB`）、`:43-92`（Range 分片与 `Content-Range` 校验）；`src/channels/feishu/voice.mjs:28-40`
  （`readResourceToBuffer`：`writeFile` 到临时目录）；`src/channels/feishu/feishu-channel.mjs:472-491`（上传传 `Buffer`、`file_type`）；
  `src/channels/feishu/bridge.mjs:2450-2469`（`image.create` + `msg_type: 'image'`）、`:5177-5187`（`file.create` + `reply` 发 `audio`）
- **[S68]** `dsh @ 9e7a095:vendor/im/adapter-lark/src/decode.ts:459-480`（`parsePost`）、`:540-632`（`postNode` / `mediaNodes`）；
  `vendor/im/adapter-lark/src/api/client.ts:521-560`（`streamResource` / `getResource`）、`:573`（Key 归属说明）
- **[S69]** `dsh-im @ 608e46c:docs/方案/Issue-208-飞书提问期间图片转交修复方案.md:15-20`；`docs/方案/Issue-211-钉钉群聊与私聊引用附件修复方案.md:46-72`
