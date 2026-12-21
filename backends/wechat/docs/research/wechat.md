# 微信个人号机器人（iLink 接口）接入调研

> 调研日期：2026-12-17。对象：微信 iLink 接口——扫码登录个人微信，把它作为 bot 收发消息。
> 本文只记录调研结论，不改代码。正文每条事实后的 `[S#]` 对应 §7 的引用清单；标“未确认”的条目
> 表示没有可靠来源，或来源之间互相矛盾。API 名、字段名、配置键保持原文。

## 1. 来源与版本

### 1.1 本地仓库（只读克隆，短名在全文通用）

| 短名 | 路径 | commit | 版本 | 用途 |
|---|---|---|---|---|
| `dsh` | `/tmp/dsh-imi-research/deepseek-harness` | `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` | `package.json` 为 `0.3.0-rc.4` | 核对官方仓库是否已有微信实现 |
| `dsh-im` | `/tmp/dsh-imi-research/dsh-im` | `608e46cfd8706754b518f9452ab912c60b88abae` | `package.json` 为 `5.14.1` | 微信 channel 的参考实现、实测记录 |

**结论：DSH 官方仓库没有覆盖微信个人号 / iLink。** 证据：

- `packages/experimental/` 下与 IM 有关的包是 `im`、`im-bundle`、`im-connector`、`im-connector-lark`、`im-connector-qq`、`im-session-commands`、`im-telegram-store`；索引表只列飞书/Lark 与 QQ 平台和 Telegram 会话持久化 [S1]。
- `vendor/im/` 只有 `adapter-lark`、`adapter-qq`、`adapter-telegram`、`core`、`element`、`markdown` 六个包 [S2]。
- 全仓按 `weixin|wechat|ilink`（不区分大小写）检索共 25 处命中，`ilink` 0 处，`vendor/im` 内 0 处。命中全部属于：企业微信（WeCom）connector `packages/connector/wecom`、README 里的微信公众号二维码图片、`WeChat.app` bundle id 测试夹具、`weixin.qq.com` 链接图标映射 [S3]。
- 与本调研相关的只有 DSH 自己的 Markdown 约定：`vendor/im/markdown` 是解析 `<markdown>` 元素的插件，未挂载时 IM 核心把 Markdown 源文按字面文本发出；`im-bundle` 把 `im-markdown` 作为兜底项 [S4]。

### 1.2 网页来源

全部来自 GitHub 组织 `Tencent` 名下的仓库 `Tencent/openclaw-weixin`（仓库创建于 2026-03-27，owner 类型为 Organization [S33]）及其 issue 区，以及 npm、PyPI 注册表。访问日期均为 2026-12-17，逐条见 §7。

**来源可靠度分级（阅读下文时请对照）：**

| 级别 | 来源 | 说明 |
|---|---|---|
| A | `Tencent/openclaw-weixin` 的 `docs/protocol.md` 与源码 | 腾讯组织下的仓库，但协议文档自己声明它“基于当前仓库的客户端代码”，“客户端类型和行为不能确立完整的服务端契约” [S20]。本次没有在任何来源里找到腾讯公开发布的 iLink 开发者文档。 |
| B | `dsh-im` 的源码与方案文档 | 第三方实现。源码反映它实际发送的字段；方案文档是作者的真机实测记录，样本量小。 |
| C | GitHub issue（issue 作者 `author_association` 为 `NONE`） | 用户报告，未经官方确认。只有 `zengyi1001`（`COLLABORATOR`，README 的 Maintainer）的回复视为准官方 [S26]。 |

### 1.3 对调研时旧文档（现已删除）的说明

本节说明的 `backends/wechat/docs/protocol.md` 是调研时的旧文档（旧实现的文档），在按新设计重写 backend 时已经删除；现行的文档是同一 backend 目录下的 `backends/wechat/README.md`（面向用户）以及 `backends/wechat/docs/design/` 下的设计文档（`wechat.md`）。

- `backends/wechat/login/README.md` 在仓库中不存在（调研时 `login/` 下只有 `login.mjs`），无法作为线索。
- 调研时旧文档 `backends/wechat/docs/protocol.md` 引用的 dsh-im 版本是 `f59d193`，与本次指定的 `608e46c` 不同；本文所有 dsh-im 结论都以 `608e46c` 为准。

## 2. 连接与收发消息

### 2.1 接入方式：HTTP JSON 长轮询

- 传输是 HTTPS 上的 JSON；普通接口用 `POST`，只有二维码状态查询用 `GET` [S20]。
- 默认 API 地址 `https://ilinkai.weixin.qq.com`，默认 CDN 地址 `https://novac2c.cdn.weixin.qq.com/c2c` [S20][S5:11-14]。
- 登录成功时服务端返回 `baseurl`，之后以其为准；扫码状态返回 `scaned_but_redirect` 时改用 `redirect_host` [S20][S8:464-466, 489]。dsh-im 只信任 `weixin.qq.com`、`*.weixin.qq.com`、`wechat.com`、`*.wechat.com` 上的 HTTPS 地址 [S5:250-273]。
- 两份实现都只有 HTTP 长轮询，没有 WebSocket，也没有服务端回调 [S20][S5:692-709]。

**收消息：`POST /ilink/bot/getupdates`**

- 请求体为 `get_updates_buf`（上次游标，首次为空串）和 `base_info`；响应含 `ret`、`msgs`、`get_updates_buf`，可带 `errcode`、`errmsg`、`longpolling_timeout_ms` [S20]。
- 客户端长轮询超时 35 秒（dsh-im 常量 `DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000`；openclaw-weixin 源码同名常量同值），超时按空结果处理并继续轮询 [S5:22, 692-709][S24 monitor.ts:19]。
- 每次把非空的新游标持久化，重启后从游标继续 [S7:288-290][S10:213-221]。openclaw-weixin 还把待处理消息与游标一起存入 `accounts/<accountId>.sync.json` [S21]。
- 一批 `msgs` 可能乱序，dsh-im 按 `seq`、其次 `create_time_ms` 排序后处理 [S7:84-99]。去重用 `message_id`，缺失时用 `client_id`；dsh-im 保留最近 1,000 个已见 id [S5:963-968][S10:200-211]。
- 启动时先调 `POST /ilink/bot/msg/notifystart` 再开始轮询，停止时调 `notifystop` [S7:193, 319-323][S20]。
- dsh-im 的故障策略：`ret` 或 `errcode` 为 `-14` 视为登录凭据失效并停止；其它错误连续 3 次失败后标记连接失败，退避 2s、4s……上限 10s；外层监督器每隔 15s 对账一次，未连上的账号按 250ms、1s、3s、5s、10s、30s 重试 [S7:264-270, 291-301][S13 supervisor:3, 34, 100-133]。

**请求公共头与 `base_info`**

- 认证头：`AuthorizationType: ilink_bot_token`、`Authorization: Bearer <bot_token>`、`X-WECHAT-UIN`（随机 uint32 的十进制字符串再做 base64）、`iLink-App-Id: bot`、`iLink-App-ClientVersion`（按 `0x00MMNNPP` 编码的十进制字符串）[S20][S5:19-20, 290-306]。openclaw-weixin 另有可选的 `SKRouteTag`，dsh-im 没有 [S20]。
- 认证请求带 `base_info: { channel_version, bot_agent }`。dsh-im 发送 `channel_version: '2.4.6'`、`bot_agent: 'DeepSeekHarness/1.1.0'` [S5:308-313]。协议文档说明服务端通过 `base_info.channel_version` 识别插件版本，`bot_agent` 只用于可观测性，不参与鉴权和路由；并建议第三方宿主把 openclaw-weixin 的版本放在前三个数字里，自己的版本放在后缀 [S20]。

### 2.2 发送文本

`POST /ilink/bot/sendmessage`，请求体（dsh-im 实际发送的字段）[S5:758-782][S20]：

```json
{ "msg": { "from_user_id": "", "to_user_id": "<user id>", "client_id": "<client id>",
    "message_type": 2, "message_state": 2, "context_token": "<可选>", "run_id": "<可选>",
    "item_list": [{ "type": 1, "text_item": { "text": "Hello" } }] },
  "base_info": { "channel_version": "...", "bot_agent": "..." } }
```

- 文本放在 `item_list[].text_item.text`，`type` 为 `1`；回复时把入站消息的 `context_token` 带回去 [S20]。
- 响应 `ret` 为 `0` 表示成功；`ret` 或 `errcode` 非零表示被拒 [S5:783-790][S20]。协议文档给出的成功响应是 `{"ret": 0, "errmsg": ""}`；用户报告显示真正进入投递队列时响应还带 `message_id`、`send_msg_svr_id`，只有 `{"ret":0}` 时消息可能被静默丢弃 [S20][S31 #408]。dsh-im 不依赖服务端 id，直接把自己的 `client_id` 当作消息 id [S5:791-794]。
- **服务端不保证按 `client_id` 去重**：请求到达服务端但连接在响应前断开时，重试会产生重复消息 [S5:501-505][S17:542-543]。dsh-im 只对“没有任何 HTTP 响应”的 `network-error` 重试，间隔 400ms、1,200ms，最多三次；超时、HTTP 错误、业务拒绝都不重试 [S5:24, 506-517][S17:533-534]。
- 可选的“正在输入”状态：`POST /ilink/bot/getconfig`（带 `ilink_user_id`、可选 `context_token`）取 `typing_ticket`，再 `POST /ilink/bot/sendtyping`（`status` 1 为输入中，2 为取消）；dsh-im 在等待回答期间每 5 秒续发一次 [S20][S5:711-756][S6:102, 1480-1606]。

### 2.3 收到消息事件

`getupdates` 返回的 `msgs[]` 字段（协议文档的客户端类型表）[S20]：

| 字段 | 含义 |
|---|---|
| `seq`、`message_id` | 序号、消息 id |
| `from_user_id`、`to_user_id` | 发送者、接收者 |
| `client_id`、`session_id` | 客户端关联 id、会话 id |
| `create_time_ms`、`update_time_ms`、`delete_time_ms` | 毫秒时间戳 |
| `group_id` | “适用时的群 id”；文档注明该字段只描述类型表面，不代表插件支持群聊 |
| `message_type` | `1` 用户消息，`2` bot 消息 |
| `message_state` | `0` 新消息，`1` 生成中，`2` 已完成 |
| `item_list` | 内容项，见 §6.1 |
| `context_token` | 回复该会话用的上下文令牌 |
| `run_id` | 关联的生成或运行 id |

- **文本内容**：`item_list[]` 里 `type === 1` 的 `text_item.text`；`type === 3` 的 `voice_item.text` 是微信转写出的语音文字，dsh-im 把它也当文本处理 [S5:872-884]。
- **私聊与群聊**：iLink 的个人号 bot 目前只能按私聊处理。dsh-im 把所有入站消息都当作 `direct`，会话键是 `p2p:<from_user_id>`，`chatId` 等于发送者 id [S6:147-149, 428, 450]；其方案文档写明“微信当前没有群聊入站能力” [S16:79]，README 与 CHANGELOG 也写“微信当前仅支持私聊” [S18 context-enhancement.md:3][S17:1962-1963]。群聊与 @ 的详情见 §6.2。
- **引用 / 回复**：被引用的内容放在 `item_list[]` 某一项的 `ref_msg` 里，结构为 `ref_msg.message_item`（含 `msg_id`、`type`、`text_item` 等）以及可选的 `ref_msg.title`、`create_time_ms`、`update_time_ms` [S5:909-946]。dsh-im 的取值顺序是 `message_item.text_item.text`、`message_item.voice_item.text`、`ref_msg.title`，都没有时按消息 id 或时间到本地出站记录里找 [S5:903-946][S6:634-675]。openclaw-weixin 的 README 提到“较新的微信客户端可能只带被引用消息的服务端消息 id”，所以要本地缓存引用内容 [S21]。
- **回复相关的两个字段**：入站消息带 `context_token` 和 `run_id`，dsh-im 把 `context_token` 按用户保存，回复时回传 [S6:459-467, 830-831]。
- `message_type === 2` 是 bot 自己的消息，应忽略 [S6:420]。
- 用户 id 与 bot id 的形态：来源中的实例形如 `…@im.wechat`（用户）和 `…@im.bot`（bot），出自 dsh-im 测试夹具和上游用户报告，协议文档没有写明格式 [S19 controller.test:108][S19 production.test:278-283][S31 #305, #408]。

### 2.4 单条消息长度上限

- **未确认官方阈值**：`docs/protocol.md` 没有给出长度上限 [S20]。
- dsh-im 采用 **1,800**：常量 `DEFAULT_WEIXIN_MAX_MESSAGE_CHARS = 1_800`，按 JS 字符串长度（UTF-16 代码单元）计算，优先在换行处切分 [S5:15, 970-982]。其 CHANGELOG 称之为“腾讯 iLink 的 1,800 字符限制”，理由是超长回复会被平台拒绝或截断 [S17:2145-2146]；方案文档明确单位是“UTF-16 单元” [S15:115, 302]。按此算法，一个 emoji 占 2 个单元。
- openclaw-weixin 的出站适配器声明 `textChunkLimit: 4000` [S24 channel.ts:278]。
- 两处数值不一致，且都不是服务端承诺；实测中 30,466 字符的单条消息被 `ret=-2` 拒绝，但作者同时说明 `-2` 不能证明原因就是长度 [S15:370]。

### 2.5 官方与第三方 SDK

- **官方**：npm 包 `@tencent-weixin/openclaw-weixin`（作者 `Tencent`，MIT，`latest` 为 `2.4.10`，`beta` 为 `3.0.0-beta-1`）[S32]。它是 OpenClaw 的渠道插件，要求已安装 OpenClaw 运行时，不是独立 SDK；其 `docs/protocol.md` 面向“实现或集成兼容微信后端的开发者” [S21]。
- **第三方**（均未审计）：npm 上有 `weixin-ilink`、`@pinixai/weixin-bot`、`@pawastation/ilink-bot-sdk`、`wechat-ilink-client`、`@wechatbot/wechatbot`、`@zhin.js/adapter-weixin-ilink`、`chat-adapter-weixin` 等；PyPI 有 `weixin-bot-sdk` 0.2.0 [S32]。
- **面向 DSH 的第三方微信插件已经存在**：npm 上有 `dsh-weixin-ilink`、`dsh-wechat`、`dsh-plugin-weixin`、`@weiln09/dsh-weixin-channel`、`@lileikeji/dsh-wechat`、`deepseek-harness-weixin` 等，均为个人账号发布 [S32]。其中 `deepseek-harness-weixin` 的描述自称 “Official”，发布者却是个人账号，这一点未确认。
- `dsh-im` 本身就是带微信 channel 的 DSH 插件，其实现见 §7 的 `dsh-im` 各条 [S5]。

## 3. 登录与注册

### 3.1 需要什么样的账号

- 用一个**个人微信号**扫码并确认授权 [S21]。扫码的那个用户就是 bot 的所有者，其 id 以 `ilink_user_id` 返回 [S20]。dsh-im 把它存为 `ownerUserId`，未配置访问策略时只允许该用户发消息 [S8:482-483][S6:434-436]。
- 二维码请求固定带 `bot_type=3` [S20][S5:13, 661]。用户报告称其它 `bot_type` 返回 `ret: 2`，未确认 [S31 #252]。
- 微信端以 “ClawBot” 插件会话的形式出现 [S21][S31 #330]。
- **实名与 PIN**：
  - 绑定他人名下的 bot 时，操作者要先用自己的微信完成实名授权；该微信必须已开通微信支付实名认证 [S20]。openclaw-weixin 的发布说明写明：后续微信将要求绑定时输入手机上显示的 PIN 码；绑定流程入口“后续计划默认开启”，但未给出日期 [S22]。这两点说明流程可能变化，实现时要同时支持“直接展示绑定二维码”和“先实名、再绑定”两条路径。
  - 实名接口不在 iLink 主机，而是 `GET https://weixin110.qq.com/security/acct/botrealnameverifycgi`，分 `step=get_auth_url` 与 `step=query_auth_result` 两步，返回 `bot_spam_ticket`、`auth_url`、`expire_time`、`auth_status` [S20]。

### 3.2 从零开始的步骤

1. `POST https://ilinkai.weixin.qq.com/ilink/bot/get_bot_qrcode?bot_type=3`，请求体 `{"local_token_list": []}`。`local_token_list` 最多放本机最近 10 个 bot token，用来识别已绑定过的账号 [S20][S5:656-666]。
2. 响应 `{"qrcode": "...", "qrcode_img_content": "..."}`。把 `qrcode_img_content` 渲染成二维码给用户扫，后续轮询只用 `qrcode` [S20]。
3. 用微信扫码。手机可能显示一个 PIN，需要用户在客户端里输入 [S20][S22]。
4. `GET /ilink/bot/get_qrcode_status?qrcode=<encoded qrcode>`，这是 35 秒的长轮询；超时和网络错误都按 `wait` 处理后继续 [S20][S5:676-690]。
5. 状态机 [S20][S5:30-39][S8:448-499]：

   | `status` | 含义 | 下一步 |
   |---|---|---|
   | `wait` | 等待扫码或状态变化 | 继续轮询 |
   | `scaned` | 已扫码；若本次带了 `verify_code`，表示 PIN 正确 | 继续轮询 |
   | `need_verifycode`（含 `confirmed_but_need_verifycode`） | 需要手机上显示的数字 PIN | 让用户输入，下一次轮询追加 `&verify_code=<digits>` |
   | `verify_code_blocked` | PIN 错误次数过多 | 重新取二维码（见 3.3 的差异） |
   | `expired` | 二维码过期 | 重新取二维码 |
   | `scaned_but_redirect` | 需要切换主机 | 后续用 `redirect_host` |
   | `binded_redirect` | 已绑定过 | 不发新凭据（见 3.3） |
   | `confirmed` | 登录成功 | 保存凭据 |

6. `confirmed` 的响应带 `bot_token`、`ilink_bot_id`、`baseurl`、`ilink_user_id` [S20][S8:480-486]。
7. 之后凭 `bot_token` 调 `notifystart` 并进入 `getupdates` 轮询 [S7:193-214]。

### 3.3 两份实现在登录细节上的差异

| 项目 | dsh-im `608e46c` | openclaw-weixin |
|---|---|---|
| 二维码有效期 | 客户端自行限定 5 分钟（`QR_TTL_MS`），到期即 `expired` [S8:25, 156, 502-506] | 只认服务端的 `expired`；过期或 `verify_code_blocked` 时刷新二维码，刷新超过 3 次才停止 [S20] |
| `verify_code_blocked` | 本次绑定直接失败，提示重新生成二维码 [S8:456-459] | 清掉已存 PIN 并刷新二维码 [S20] |
| PIN 格式 | 校验为 4 到 8 位数字 [S8:216-218] | 未限定 [S20] |
| 轮询请求出错 | 绑定尝试失败 [S8:507-518] | 按 `wait` 处理继续轮询 [S20] |
| `binded_redirect` | 本机已有该账号的连接则视为已连接；否则报“该微信账号已绑定，但本机没有可恢复的凭据。” [S8:467-479] | 视为已绑定到当前实例，不发新凭据 [S20] |

服务端二维码的自然过期时长：未确认。用户报告提到“自然 120s 过期” [S31 #252]。

### 3.4 凭据叫什么、存在哪里

- 登录凭据是 **`bot_token`**，只用于 `Authorization: Bearer <bot_token>`；同一响应里的 `ilink_bot_id` 是 bot 账号 id，`ilink_user_id` 是所有者用户 id，`baseurl` 是 API 地址 [S20][S5:297-306]。
- dsh-im 的存法：
  - `bot_token` 写入 DSH 的凭据存储（`ctx.credentials`），键名 `DSH_WEIXIN_BOT_TOKEN_<24 位大写十六进制>`，由 `ilink_bot_id` 的 SHA-256 前 24 位派生；本地 bot id 为 `wx_<同一串小写十六进制>` [S11:15-33][S8:529-551][S13 production:91]。
  - 账号配置写在 `DSH_HOME/integrations/dsh-weixin/config.json`（未设置 `DSH_HOME` 时为 `~/.dsh/integrations/dsh-weixin`），每条含 `botId`、`accountId`、`tokenRef`、`ownerUserId`、`baseUrl`、`createdAt`、`connectedAt`，**不含 token** [S13 production:42-49][S11:60-68]。
  - 每个账号的运行状态在 `accounts/<botId>/state.json`，包括轮询游标、已见消息 id、各用户的 `context_token`、会话绑定和最近 200 条出站消息（保留 30 天）[S13 production:130][S10:10-22]。
  - 配置和状态文件权限 `0600`、目录 `0700`，先写临时文件再改名 [S11:183-191][S10:292-302]。管理接口的状态输出不包含 `bot_token`、所有者 id 和 `tokenRef` [S19 controller.test:124-132][S18 README:404]。
  - openclaw-weixin 只说明“登录成功后凭据保存在本地” [S21]，没有给出文件格式。

### 3.5 凭据会不会过期、如何重新登录

- **会话过期**：`getupdates` 或 `notifystart` 返回 `ret` / `errcode` 为 `-14` 表示登录态失效 [S5:850][S7:264-270][S24 monitor.ts:240]。用户报告的原文是 `{"errcode":-14,"errmsg":"session timeout"}` [S31 #379]。
- **`bot_token` 的有效时长：未确认。** 两个来源都没有写明。
- **重新登录**：两份实现都没有刷新 token 的接口，只能重新扫码。dsh-im 的处理是把账号标记为 `stale-token`，提示“微信登录凭据已失效，请移除账号后重新扫码。”；凭据完全缺失时同样提示重新绑定 [S12:41-42, 131]。openclaw-weixin 则把 `-14` 当作暂停该账号一小时 [S20]。两种处理都说明：存储的 `bot_token` 一旦失效，没有自动恢复的办法。
- **重新绑定可能受阻**：用户报告称本地凭据丢失后，再扫码会立即显示二维码过期，而旧绑定仍然有效，微信端也找不到解绑入口 [S31 #252]。另一份报告提到可以在微信“设置 → 插件”里“解除连接” [S31 #330]。两者都是用户报告，未确认。
- **更换凭据会清掉回复上下文**：dsh-im 按 `bot_token` 的哈希绑定 `context_token` 缓存，登录凭据一换就清空 [S10:151-157]。因此重新登录后，要等用户再发一条消息才能主动发送 [S14:49]。

### 3.6 账号风控

- **没有公开的风控规则。** 本次没有在任何来源里找到关于阈值、冷却时长或申诉入口的官方说明。
- **维护者的表态**：针对“`sendmessage` 返回 `ret:0` 但微信端收不到”的多起报告，`zengyi1001` 回复“根据你的信息，是由于风控影响。请再重试下，应该已经恢复。”，并在另一条回复里请用户私下提供微信号以排查是否风控 [S26]。
- **风控的可能表现**（均为用户报告）：`sendmessage` 返回 `{"ret":0}` 且没有 `message_id`，消息静默丢失；更换 bot 或重新扫码无效，换一个微信号则恢复 [S31 #330, #408]。
- **限流**：用户报告 `ret=-2 errmsg=rate limited`，约 8 分钟内 4 条消息后触发，持续 30 分钟以上 [S28]。dsh-im 把 HTTP 429 解释为“微信服务限流” [S12:132]。
- **绑定环节的校验在加强**：PIN 校验与实名流程见 §3.1 [S22]。
- dsh-im 的提示是“不要通过反复发送心跳尝试续期” [S6:225][S14:66]。

## 4. 回复预算

### 4.1 被动回复的额度

- **没有官方数字。** `docs/protocol.md` 对额度只字未提 [S20]。用户在 issue 里直接向腾讯询问官方限流值，没有得到公开答复 [S28]。
- **社区一致的观察是：每条用户消息（即每个 `context_token`）之后，大约可以成功发送 10 条，之后的会被拒。**
  - dsh-im 把它固化为客户端预算：`WEIXIN_REPLY_QUOTA = 10`，对同一用户的每次 `sendmessage` 调用（文字分段、图片、文件、失败提示）都计入；超出后抛出 `weixin-quota-exceeded` [S9:1-15, 25-62]。该预算自 5.13.0（#512）引入 [S17:85-86]。
  - dsh-im 的实测记录：一轮里成功发出 10 条 bot 消息（1 条回复、1 条带上下文的主动消息、8 条直接发送），随后两种发送方式都失败；另一轮里第 6 次就失败。作者写明“10 条是本次观测值”，不是稳定接口合同 [S14:24-39]。
  - 上游用户同样报告“有效会话内机器人主动消息仅 10 条上限” [S25]。
- **超出后的表现**：`sendmessage` 返回 HTTP 200，但业务码 `ret=-2`，`errmsg` 为 `prepare failed` [S14:26-31]。此时 `getconfig`、输入状态、长轮询都正常，重启宿主也无效；接收者再发一条消息后恢复 [S14:7, 33-35]。
- **`ret=-2` 不只表示额度用完**。dsh-im 的用户提示把它归为“可能涉及会话有效期、发送额度或消息内容” [S6:224-226]；另有用户看到同样的 `-2` 出现在连续发送仅 30 秒之后、15 小时无入站之后、以及被标记为 `rate limited` 的场景 [S29][S28]。因此收到 `-2` 时无法区分具体原因。

### 4.2 主动发送的额度

- **没有单独的“主动消息额度”文档，未确认主动与被动是否分开计数。** dsh-im 的实测中，回复和主动发送合计 10 条后一起失败，说明至少在该样本里两者共用一个计数 [S14:37]。
- 主动发送必须带上该用户最近的 `context_token`。dsh-im 把入站消息里的 `context_token` 按用户持久化，主动发送、连接测试和延迟任务结果都复用它 [S10:159-179][S7:354-366][S17:1701-1702]。
- `context_token` 会随时间失效。用户报告的时限互相矛盾：一说 24 小时无交互即失效 [S25]，一说约 15 小时 [S29 #309]；另有用户在成功发送约 20 秒后就遇到 `-2`，恢复方式同样是等用户再发消息，该用户自己也表示无法据此推定有效期或固定条数 [S29 #389]。**具体时长未确认。** 一致的结论是：用户再发一条消息就拿到新的 `context_token`。
- dsh-im 的主动发送路径不经过客户端预算，只依赖服务端拒绝 [S7:354-394]。它对用户的说明是“长轮询在线不代表消息可以发送” [S6:221-222]。

### 4.3 超出额度后的客户端对策

dsh-im 的做法（都可以借鉴）：

- 回复先发媒体、后发文字；超出额度的分段留在内存里，等该用户下次发消息时（预算随之重置）继续发送 [S9:64-94, 242-256]。
- 预算只剩 1 条且还有多条未发时，用最后一条发提示：“还有 N 条没发出：微信每条用户消息最多回复 10 条，回复「继续」接着发。” [S6:401-404][S9:189-231]。
- 用户回复“继续”“好的”"ok"等短语时只触发补发，不提交给模型 [S9:123-128]。
- 长文本按 1,800 单元分段，减少消息条数 [S5:970-982]。

### 4.4 能否规避或提升

- **没有合规的提升办法。** 提升额度的请求在上游仍处于 open 状态（最后更新 2026-12-09）；唯一的回复“已经催促产品同事重新评估”来自一位维护者身份未确认的评论者 [S25]。
- 心跳续期被明确否定：dsh-im 写明“反复发送机器人心跳不能被视为续期方案” [S14:66]，其主动投递文档也要求不要靠心跳续期 [S18 PROACTIVE_DELIVERY.md:404]。
- 上游用户的变通办法是“消息数和 24H 检测 → 触发阈值提醒 → 用 QQ 机器人兜底” [S25]，属于个人经验，不是推荐做法。

## 5. Markdown 渲染

- **协议层面只有纯文本。** `sendmessage` 的文本项就是 `text_item.text`，消息类型里没有 Markdown 类型 [S20][S5:776]。openclaw-weixin 和 dsh-im 都是直接把文本放进 `text_item.text`。
- **微信客户端会自行渲染一部分 Markdown，但不是协议保证。**
  - dsh-im 真机实测（2026-10-11）：用文本协议发送的短 Markdown，在本机客户端“自行渲染标题、列表、链接、表格及代码，中文和 emoji 正常”；作者注明“该表现不是所有微信版本的渲染保证” [S15:369]。
  - openclaw-weixin 源码里的 `StreamingMarkdownFilter` 注释说明了它认为客户端支持的范围。原样保留的有：代码围栏、行内代码、表格、分隔线、粗体、包裹非中文内容的斜体；会剥掉标记只留内容的有：包裹中文的斜体、五级和六级标题；图片整个删除 [S23:1-27]。
  - 两处对“标题”的说法不完全对应：dsh-im 只笼统地说客户端渲染了标题，openclaw-weixin 的过滤清单只列了五、六级标题，没有把一至四级标题列为过滤对象 [S15:369][S23:19]。
- **尖括号会吞掉整行**：用户在微信 8.0.x 上实测，`<` 即使后面不是合法标签名（如 `<80%`）也被当作 HTML 标签起始，其后到行尾的内容全部不显示，同一行的 `**粗体**` 也随之失效；`&lt;` 会原样显示（微信不解析 HTML 实体）；改成全角 `＜` 则正常 [S27]。这是实现时必须处理的一点。
- **换行**：两份实现都在单个 `text_item.text` 里用 `\n` 分行（dsh-im 的帮助文本就是这样拼出来的），真机上多行代码块能按行显示 [S6:110-145][S15:373]。这是间接证据，没有来源直接描述换行规则。
- **表情**：中文和 emoji 混排显示正常 [S15:369, 373]。长度按 UTF-16 单元计算时，一个 emoji 占 2 个单元 [S5:971][S15:115]。
- **长 Markdown 的分段**：dsh-im 在主动发送的 Markdown 路径上使用 `chunkMarkdownText`，为跨消息的代码围栏补齐标记，分段上限仍是 1,800 单元；它明确不做“去除 Markdown 符号”的有损转换 [S7:421-423][S15:115, 310]。每一段都占用一次发送额度 [S18 PROACTIVE_DELIVERY.md:405]。
- **DSH 侧的约定**：DSH 的 IM 层在未挂载 Markdown 插件时把 Markdown 源文按字面发出 [S4]。若在 DSH 里接入微信，发送的将是 Markdown 源文，最终效果取决于微信客户端的渲染。

## 6. 其它对实现有用的事实

### 6.1 消息类型、文件与图片

`item_list[]` 的 `type` 取值 [S20][S5:886-901]：

| `type` | 内容项 | 说明 |
|---|---|---|
| `1` | `text_item` | 文本 |
| `2` | `image_item` | 图片，带 `aeskey`、`mid_size`、`media` |
| `3` | `voice_item` | 语音，`text` 为转写文字 |
| `4` | `file_item` | 文件，带 `file_name`、`len`、`media` |
| `5` | `video_item` | 视频 |
| `11`、`12` | `tool_call_start_item`、`tool_call_result_item` | 工具调用项，仅见于协议文档的类型表 |

- dsh-im 的已知类型列表里还有 `8`，协议文档没有定义它的含义：未确认 [S5:936]。
- 入站的图片、文件、视频在 CDN 上是 **AES-128-ECB 加密**的。密钥取 `image_item.aeskey`（32 位十六进制）或 `media.aes_key`（base64）；下载地址优先用 `media.full_url`，否则拼 `<CDN>/download?encrypted_query_param=<media.encrypt_query_param>` [S5:128-207, 209-248][S20]。
- **发送媒体**分三步：`POST /ilink/bot/getuploadurl`（带 `filekey`、`media_type`、`to_user_id`、`rawsize`、`rawfilemd5`、`filesize`、`no_need_thumb`、`aeskey`）取得上传地址；把 AES-128-ECB（PKCS#7 填充）加密后的内容 `POST` 到上传地址，从响应头 `x-encrypted-param` 取下载参数；再调 `sendmessage`，媒体项里带 `encrypt_query_param`、`aes_key`、`encrypt_type: 1` [S5:530-645][S20]。`media_type` 的 `1`、`2`、`3` 分别是图片、视频、文件 [S20]。
- dsh-im 可发送文字、图片、文件、视频；其 README 提醒“实际可发送范围以微信接口返回为准” [S5:797-836][S18 README:171]。它把 401/403 解释为无权限、413 为过大、429 为被限流 [S5:73-84]。
- **语音转写可能为空**：用户报告新的 Opus 格式（`encode_type=7`）下 `voice_item.text` 是空的，未确认 [S31 #404]。
- **转发视频号、公众号文章不支持**：旧版用户报告称这类消息要么被忽略，要么只剩文本或链接 [S31 #86]。

### 6.2 群聊与 @ 判定

- **dsh-im 与 openclaw-weixin 都不支持群聊入站**，也没有任何 @ 相关字段的处理 [S16:79][S20]。上游“支持微信群聊”的请求一直处于 open 状态，没有维护者答复 [S30]。
- 协议类型表里有 `group_id` 字段，但文档明确说它不代表插件支持群聊 [S20]。
- 有自建客户端的用户称能通过 `getupdates` 收到群消息，但“没有结构化的 @ 列表”，只能用文本匹配 bot 昵称；是否需要白名单、是否有 @ 字段都没有官方答复 [S30]。
- **结论：如何在群里判定一条消息 @ 了 bot——未确认。** 目前没有任何来源给出结构化的 @ 字段；按现有资料，个人号 bot 应只按私聊设计。

### 6.3 访问控制

- dsh-im 未配置访问策略时，只接受 `ownerUserId` 发来的消息，其他人静默拒绝 [S6:426-440]。其方案文档把这种模式描述为“仅绑定账号所有者可以发送消息” [S16:268]。
- 只有所有者的私聊可以切换会话绑定 [S12:74]。

### 6.4 已知的坑

1. **来源可靠度**：iLink 没有找到腾讯公开发布的接口文档。现有认识来自腾讯组织下一个开源插件的客户端代码、第三方实现和用户报告，三者都声明不构成服务端契约 [S20]。字段、额度、时效都可能无通知地变化。
2. **`ret: 0` 不等于已送达**：可能没有 `message_id` 而被静默丢弃，维护者称这与风控有关 [S31 #408][S26]。
3. **`ret=-2` 含义不唯一**：额度用完、上下文过期、限流、内容问题都可能是这个码 [S6:224-226][S29][S28]。
4. **重试会重复**：服务端不按 `client_id` 去重 [S5:501-505]。
5. **`-14` 的处理没有共识**：dsh-im 要求重新扫码，openclaw-weixin 暂停一小时 [S12:42][S20]。
6. **单条长度没有官方数字**：1,800 与 4,000 两个值并存 [S5:15][S24 channel.ts:278]。
7. **`<` 会吞掉整行**：见 §5 [S27]。
8. **不要同时开两个轮询者**：dsh-im 的实测特意说明“不另开 `getUpdates` 消费者”；上游一起故障的时间线里，出现过去世账号与新账号同时轮询的情况 [S14:18][S31 #268]。
9. **域名**：除 `weixin.qq.com` 外还要信任 `wechat.com` 及其子域名，国际环境下二维码验证和登录重定向会用到 [S17:2027][S5:250-254]。
10. **版本标识**：`base_info.channel_version` 被服务端用来识别插件，第三方宿主应把 openclaw-weixin 的版本放在前三位 [S20]。
11. **凭据丢失后可能无法重新绑定**：见 §3.5，用户报告 [S31 #252]。

## 7. 引用清单

仓库来源的格式为 `仓库短名 @ commit:路径:行号`，commit 用 §1.1 表中完整值的前 7 位。网页来源的访问日期均为 2026-12-17。

**本地仓库**

- [S1] `dsh @ 9e7a095:packages/experimental/README.zh.md:95-100`
- [S2] `dsh @ 9e7a095:vendor/im/README.md:7-13`（Manifest 表）
- [S3] `dsh @ 9e7a095` 全仓检索 `weixin|wechat|ilink`（不区分大小写）的命中：`packages/connector/wecom/README.md:58,105`、`packages/connector/wecom/src/index.ts:63`、`packages/connector/wecom/skills/wecom/SKILL.md:3,31,33`、`packages/connector/wecom/tests/account.spec.ts:19,114,115`、`packages/connector/wecom/tests/presentation.spec.ts:12`、`packages/connector/wecom/README.zh.md:58,105`、`README.zh.md:63`、`packages/client/ui-primitives/src/client/SiteGlyph.tsx:37,52,85`、`packages/client/ui-primitives/README.md:107`、`packages/client/ui-primitives/tests/link-icon.client.spec.tsx:107,150,151`、`packages/util/native-command/tests/file-applications.spec.ts:31,34,48`、`apps/web/tests/wecom-connection.e2e.ts:14`、`snapshots/session/wecom-skills/session.v4.jsonl:12`
- [S4] `dsh @ 9e7a095:vendor/im/README.md:28`（I4 条目）；`dsh @ 9e7a095:packages/experimental/im-bundle/README.zh.md:50`
- [S5] `dsh-im @ 608e46c:src/channels/weixin/weixin-api.mjs:11-39, 50-94, 128-273, 290-313, 363-430, 501-517, 526-645, 656-709, 711-795, 797-868, 872-982`
- [S6] `dsh-im @ 608e46c:src/channels/weixin/weixin-bridge.mjs:102-149, 213-234, 418-467, 634-675, 830-856, 1408-1460, 1480-1606`
- [S7] `dsh-im @ 608e46c:src/channels/weixin/weixin-runtime.mjs:17-48, 84-99, 179-233, 253-303, 305-333, 354-394, 406-432`
- [S8] `dsh-im @ 608e46c:src/channels/weixin/weixin-controller.mjs:17-25, 148-225, 429-527, 529-600, 643-655`
- [S9] `dsh-im @ 608e46c:src/channels/weixin/reply-outbox.mjs:1-62, 64-94, 123-128, 189-256`
- [S10] `dsh-im @ 608e46c:src/channels/weixin/state-store.mjs:10-22, 151-179, 200-221, 292-302`
- [S11] `dsh-im @ 608e46c:src/channels/weixin/config-store.mjs:15-33, 60-68, 183-191`
- [S12] `dsh-im @ 608e46c:src/channels/weixin/connection-error.mjs:41-42, 74, 131-133`
- [S13] `dsh-im @ 608e46c:plugin-src/host/channels/weixin/production.mjs:42-49, 91, 130`；`dsh-im @ 608e46c:plugin-src/host/channels/weixin/connection-supervisor.mjs:3, 34, 100-133`
- [S14] `dsh-im @ 608e46c:docs/方案/Issue-151-微信主动投递复现与修复记录.md:7-18, 24-39, 44-49, 66`
- [S15] `dsh-im @ 608e46c:docs/方案/Issue-339-会话双向同步11渠道Markdown渲染方案.md:69, 111-115, 302, 310, 369-375`
- [S16] `dsh-im @ 608e46c:docs/方案/Issue-95-九渠道私聊群聊白名单与命令权限方案.md:79, 171, 193, 268`
- [S17] `dsh-im @ 608e46c:CHANGELOG.md:85-86（5.13.0）, 533-534, 542-543（5.2.0）, 1701-1702（4.13.0）, 1962-1963（3.2.0）, 2027（3.0.5）, 2145-2146（2.2.0）`
- [S18] `dsh-im @ 608e46c:README.md:111, 171, 306, 395, 404`；`dsh-im @ 608e46c:PROACTIVE_DELIVERY.md:146, 255, 403-407`；`dsh-im @ 608e46c:docs/context-enhancement.md:3`
- [S19] `dsh-im @ 608e46c:test/channels/weixin/weixin-controller.test.mjs:86-133`；`dsh-im @ 608e46c:test/channels/weixin/weixin-api.test.mjs:175, 240-241, 433`；`dsh-im @ 608e46c:test/channels/weixin/production.test.mjs:278-283`

**网页来源**

- [S20] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/docs/protocol.md （访问日期 2026-12-17，小节 “How to read this reference”、“Scope and transport”、“Authentication and common metadata”、“Plugin version”、“Return values and errors”、“QR-code login”、“Bot API”、“Message model”、“Media fields used by the client”、“CDN media reference”、“CDN media flow”）
- [S21] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/README.md （访问日期 2026-12-17，小节 “Highlights”、“Requirements”、“Quick start”、“Bind-ticket endpoint”、“Message recovery on stop and reload”、“Local quote cache”、“Documentation”）
- [S22] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/docs/release-notes-bot-realname-auth_zh_CN.md （访问日期 2026-12-17，小节 “一、新增与调整的特性” 之 1 “提前适配微信绑定 PIN 校验”、2 “增加实名绑定流程”）
- [S23] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/messaging/markdown-filter.ts （访问日期 2026-12-17，文件头注释第 1-27 行）
- [S24] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/channel.ts （访问日期 2026-12-17，第 278 行 `textChunkLimit: 4000`）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/messaging/send.ts （访问日期 2026-12-17，第 128、175 行读取 `message_id`）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/monitor/monitor.ts （访问日期 2026-12-17，第 19 行长轮询超时、第 240 行 `-14` 判定）
- [S25] https://api.github.com/repos/Tencent/openclaw-weixin/issues/202 （访问日期 2026-12-17，issue 正文）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/202/comments （访问日期 2026-12-17，评论，页面 https://github.com/Tencent/openclaw-weixin/issues/202 ）
- [S26] https://api.github.com/repos/Tencent/openclaw-weixin/issues/268/comments （访问日期 2026-12-17，`zengyi1001` 于 2026-09-03、2026-10-22 的评论，页面 https://github.com/Tencent/openclaw-weixin/issues/268 ）
- [S27] https://api.github.com/search/issues?q=repo:Tencent/openclaw-weixin+markdown （访问日期 2026-12-17，其中 issue #245 正文，页面 https://github.com/Tencent/openclaw-weixin/issues/245 ）
- [S28] 同上检索结果中的 issue #270 正文（访问日期 2026-12-17，页面 https://github.com/Tencent/openclaw-weixin/issues/270 ）
- [S29] https://api.github.com/search/issues?q=repo:Tencent/openclaw-weixin+长度 （访问日期 2026-12-17，其中 issue #309、#389 的标题与正文，页面 https://github.com/Tencent/openclaw-weixin/issues/309 、https://github.com/Tencent/openclaw-weixin/issues/389 ）
- [S30] https://api.github.com/search/issues?q=repo:Tencent/openclaw-weixin+群聊 （访问日期 2026-12-17，issue #327、#42、#363 的标题与正文）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/327/comments （访问日期 2026-12-17，#327 的 7 条评论）
- [S31] https://api.github.com/search/issues?q=repo:Tencent/openclaw-weixin+风控 （访问日期 2026-12-17，issue #305、#408、#358、#379、#378、#427、#268、#376、#330、#308 的正文）；https://api.github.com/search/issues?q=repo:Tencent/openclaw-weixin+长度 （访问日期 2026-12-17，issue #404 的标题）；https://api.github.com/search/issues?q=repo:Tencent/openclaw-weixin+markdown （访问日期 2026-12-17，issue #86 的正文）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/252 （访问日期 2026-12-17，issue #252 正文）
- [S32] https://registry.npmjs.org/@tencent-weixin%2Fopenclaw-weixin （访问日期 2026-12-17，包元数据）；https://registry.npmjs.org/-/v1/search?text=weixin%20ilink&size=12 与 https://registry.npmjs.org/-/v1/search?text=wechat%20ilink%20bot&size=12 （访问日期 2026-12-17，检索结果）；https://pypi.org/pypi/weixin-bot-sdk/json （访问日期 2026-12-17，包元数据）
- [S33] https://api.github.com/repos/Tencent/openclaw-weixin （访问日期 2026-12-17，仓库元数据）

## 8. 机器人账号数量上限（2026-12-18 补查）

- **上限数字：未确认。** 没有任何来源写明"一个微信号能绑定多少个 bot"的数字。已查：`docs/protocol.md` 全文（只有 "`local_token_list` holds at most the ten most recent local bot tokens"，这是客户端请求字段的限制，不是服务端对 bot 数量的上限）、`README.md`（小节 Configuration › Multiple accounts，只说明一个 OpenClaw Gateway 可登录多个微信号，方向相反）、issue 区按 "多个 bot"、"绑定多个"、"一个微信号 多个"、"已连接一个" 四组关键词的检索（均 2026-12-18）。按 §1.2 的分级，这些仍是 A/B/C 级来源，没有官方文档。
- **能确认的是"同一时间只有一个有效绑定"**：issue #69 报告同一微信号在第二个 OpenClaw 实例扫码后，第一个实例约 29 秒后收到 `errcode=-14`；协作者 `pumpkinxing1`（`author_association` 为 `COLLABORATOR`）回复："一个用户只能绑定一个实例，扫码绑定另一个之后，之前的实例就无法连上了，但是可以重新扫码再次连接之前的那个实例"，issue 当日关闭。来源：https://api.github.com/repos/Tencent/openclaw-weixin/issues/69 与 https://api.github.com/repos/Tencent/openclaw-weixin/issues/69/comments（2026-12-18）。计数单位是微信号（`ilink_user_id`）；可靠度为协作者回复，可视为准官方，但不是书面协议。
- **相关风险（用户报告，未确认）**：issue #425 称同一微信号二次扫码/重绑后 4/4 触发账号级下行静默丢弃；issue #341 中 "单 Gateway 多账号是否存在未公开限制" 的提问至今无人答复（2026-12-18 查看评论）。
- **能否提升**：没有任何提额或申请途径的记载，未确认。

## 9. 媒体与引用：iLink 事实与参考（2026-12-20 补查）

> 目的：为「图片 / 文件 + 引用」的设计（[设计 §13](../design/wechat.md#13-媒体与引用设计2026-12-20-追加)）提供事实依据。
> 来源沿用 §1 的分级（A = `Tencent/openclaw-weixin` 源码与 `docs/protocol.md`，B = `dsh-im` 源码，C = 用户报告），
> 编号接在 §7 之后：`[S34]`–`[S41]`，清单见 §9.7。`dsh-im` 仍是 `608e46c`（`https://github.com/xmanrui/dsh-im`，`package.json` 5.14.1），
> 行号以该提交为准。查不到的写「未查到」。

### 9.1 入站 `item_list` 的媒体字段形状

- **类型**：`1` 文字、`2` 图片、`3` 语音、`4` 文件、`5` 视频、`11` / `12` 工具调用（§6.1 已列 [S20]）。dsh-im 另认 `8`，含义未知 [S5:936]。
- **`image_item`**（[S20] Message model › Media fields；`openclaw-weixin/src/api/types.ts` [S39]）：
  - `aeskey?: string`：**顶层** 32 位十六进制的 AES-128 密钥，入站解密**优先于** `media.aes_key`；
  - `media?: CDNMedia`：`{ encrypt_query_param?, aes_key?, encrypt_type?, full_url? }`；
  - `thumb_media?: CDNMedia`：缩略图引用（dsh-im、openclaw 都不下载缩略图）；
  - `mid_size?`、`hd_size?`、`thumb_size?`、`thumb_width?`、`thumb_height?`：字节数 / 像素；`url?`：未知用途。
- **`file_item`**：`media?: CDNMedia`、`file_name?: string`、`md5?: string`（明文 MD5）、`len?: string`（**明文字节数的十进制字符串**）
  （[S20]；[S39]）。**没有顶层 `aeskey`**，密钥只在 `media.aes_key`。
- **`voice_item`**：`media?`、`encode_type?`（1 pcm … 8 ogg-speex）、`text?`（转写）、`sample_rate?`、`playtime?`；**`video_item`**：`media?`、`video_size?`、`video_md5?`、`thumb_media?`（[S20]）。
- **引用**：`item.ref_msg = { message_item?, title?, svr_id?, partial_text? }`，其中 `message_item` 是一个完整的 `MessageItem`
  （带 `type`、`text_item` / `image_item` / `file_item` / …、`msg_id`、`create_time_ms`），`title` 是摘要 [S20]（`RefMessage`）。
  `svr_id` 是「较新客户端只带被引用消息 id」时的服务端消息 id。

### 9.2 CDN 下载与 AES 解密

- **CDN 地址**：默认 `https://novac2c.cdn.weixin.qq.com/c2c`（§2.1 [S20][S5:14]）。下载 URL：优先 `media.full_url`；没有则拼
  `<cdn>/download?encrypted_query_param=<encodeURIComponent(encrypt_query_param)>` [S20]（CDN media reference；`openclaw-weixin/src/cdn/cdn-url.ts` [S40]）。
- **下载是裸 `GET`，不带任何鉴权头**（`fetch(url, { signal })`，`openclaw-weixin/src/cdn/pic-decrypt.ts` `fetchCdnBytes` [S40]；dsh-im
  `weixin-api.mjs:209-224` `fetchWeixinFileCiphertext`，`redirect: 'manual'` [S34]）。
- **加密**：CDN 上的图片、文件、语音、视频都是 **AES-128-ECB + PKCS#7** [S20]（CDN media flow › Download；`openclaw-weixin/src/cdn/aes-ecb.ts` [S40]）。
  密文长度是 16 的倍数，明文长度 = 密文长度 − 1 ～16（PKCS#7 至少补 1 字节）。
- **密钥格式**（两种编码并存，[S20] CDN media reference；`openclaw-weixin/src/cdn/pic-decrypt.ts` `parseAesKey` [S40]；dsh-im `weixin-api.mjs:129-144` [S34]）：
  - `base64(16 个原始字节)`——图片的 `media.aes_key` 常见；
  - `base64(32 位十六进制字符串)`——解码得 32 个 ASCII 字符，再按 hex 解一次才是 16 字节密钥（文件 / 语音 / 视频常见，issue #193 的报告 [S41]）；
  - `image_item.aeskey` 是裸的 32 位 hex（不经 base64）。
  - openclaw 的注释：「这些是接受的编码与各自的发出行为，**不是**按媒体类型强制的编码区分」[S20]。**结论：解析时两种都要接受**——
    先取顶层 `aeskey`（hex）→ 否则 `media.aes_key`（base64 → 16 字节，或 32 字节 ASCII hex → 再 hex 解码）。
- **解密后格式**：**未查到**任何来源说明固定为 JPEG / PNG。openclaw 入站按魔数嗅探（`detectedImageMediaType`，`media/mime.ts`），
  文件按 `file_name` 扩展名猜 MIME；dsh-im 也按魔数判（`image-input.mjs:52` [S37]）。issue #241 报告「发原图也只收到压缩图」
  （几 MB 的原图只剩几百 KB，C 级，维护者未答复）[S41]——说明 `image_item.media` 下发的是服务端压缩后的图，格式由服务端决定。
  → 交给核心按字节魔数嗅探（合同 §16），backend **不填 `mediaType`**。
- **文件下载是否加密**：**是**，与图片同一套（`downloadAndDecryptBuffer(fileItem.media.encrypt_query_param, fileItem.media.aes_key, …)`，
  `openclaw-weixin/src/media/media-download.ts` FILE 分支 [S40]；dsh-im `weixin-api.mjs:227-248` `extractWeixinFiles` 同样 `decryptWeixinImage` [S34]）。
  openclaw 对「没有 `media.aes_key` 的文件 / 语音 / 视频直接跳过」[S20]；dsh-im 则 `parseWeixinImageAesKey` 抛 `invalid-image-key`。
  **AES-ECB 可以流式解密**：逐 16 字节块独立，`createDecipheriv('aes-128-ecb')` 支持 `update()` 分块，只是末块要去 PKCS#7 填充（`decipher.final()`）。
  下载流可以先过解密 Transform 再交 `stage`，取舍见 §9.6。
- **`file_item.len`**：发送端填的明文长度，可作**预检**（已知超限就不下载）；CDN 响应是否带可靠 `Content-Length` 未查到。
- **下载 URL 的信任校验（dsh-im `untrusted-image-url`）**：`weixin-api.mjs:160-182` `weixinImageDownloadUrl` [S34]：有 `encrypt_query_param`
  → 直接拼 CDN 基址（基址是常量）；只有走 `full_url` 时才校验 **`https` + host 恰为 `novac2c.cdn.weixin.qq.com` + 端口 443 + path 以 `/c2c/` 开头**，
  否则抛 `untrusted-image-url`；再清掉 `username` / `password` / `hash`。`fetchImageBuffer` 另有 `allowedHosts: [WEIXIN_CDN_HOST]` 二次校验、
  `redirect: 'manual'`、3xx 视为错误 `image-redirect-blocked`（`shared/image-prompt.mjs:54-93` [S37]）。openclaw **不校验** `full_url` 的 host
  （`downloadAndDecryptBuffer` 直接 `fetch(url)`），也没有重定向处理。
- **CDN 下载失败的表现**：非 2xx（openclaw 把响应体文本读出来进日志）；dsh-im `file-download-failed` / `image-http-error`。没有来源报告
  CDN 对「过期 `encrypt_query_param`」返回什么码——openclaw 的引用缓存里有 `[引用的图片已过期]` 占位（`messaging/inbound.ts`
  `expiredMediaLabel` [S40]），暗示引用里的媒体引用会过期，具体状态码未查到。
- **入站大小上限**：**没有平台文档**。openclaw 自己设 `WEIXIN_MEDIA_MAX_BYTES = 100 MiB`（`media-download.ts:8` [S40]），超过时 `saveMedia` 拒绝——
  是客户端常量，不是平台承诺。dsh-im 图片 `DEFAULT_MAX_IMAGE_BYTES = 5 MiB`、文件无上限（`shared/file-download.mjs:18-24` 注释明说
  「no plugin-defined size … limit」[S37]）。

### 9.3 出站：CDN 上传协议

三步（[S20] CDN media flow › Upload；`openclaw-weixin/src/cdn/upload.ts`、`cdn-upload.ts` [S40]；dsh-im `weixin-api.mjs:530-645` `sendArtifact` [S34]）：

1. **`POST /ilink/bot/getuploadurl`**（认证请求，带 `base_info`）。请求体：

   | 字段 | 值 | 说明 |
   |---|---|---|
   | `filekey` | 客户端生成：`randomBytes(16).toString('hex')`（32 位 hex） | 两份实现相同 |
   | `media_type` | `1` 图片 / `2` 视频 / `3` 文件 / `4` 语音 | 本 backend 只用 1、3 |
   | `to_user_id` | 收件人 id | |
   | `rawsize` | 明文字节数 | |
   | `rawfilemd5` | 明文 MD5（hex） | |
   | `filesize` | 密文字节数 = `ceil((rawsize + 1) / 16) * 16` | AES-128-ECB + PKCS#7 |
   | `no_need_thumb` | `true` | 两份实现都不传缩略图；`thumb_*` 字段不出现 |
   | `aeskey` | **随机 16 字节密钥的 hex（32 位）** | 每个文件新生成 |

   响应：`{ upload_param?, thumb_upload_param?, upload_full_url? }`。openclaw 不检查 `ret`（文档自己承认）[S20]；dsh-im 检查 `ret` / `errcode` 非零即 `upload-url-rejected`。
   上游有 `getuploadurl` 返回 `{"ret":-1}` 不给 URL 的报告（issue #61、#213，C 级，无答复）[S41]，无法归因。
2. **`POST` 密文到上传地址**：地址优先 `upload_full_url`，否则拼 `<cdn>/upload?encrypted_query_param=<upload_param>&filekey=<filekey>`。
   dsh-im 对拼出 / 返回的 URL 校验 **`https` + host 恰为 `novac2c.cdn.weixin.qq.com` + 端口 443 + path 恰为 `/c2c/upload` + 无 userinfo**，
   否则 `untrusted-upload-url`（`weixin-api.mjs:319-346` [S34]）。请求：`Content-Type: application/octet-stream`，body 是密文字节，
  dsh-im 另带显式 `Content-Length`、`duplex: 'half'`、`redirect: 'error'`。**不带** `Authorization` / `X-WECHAT-UIN` / `iLink-App-*`
  （鉴权全在 `encrypted_query_param` 里）。**没有 `X-WECHAT-…` 请求头**；唯一的特殊头是响应头：
   成功 = HTTP **200** + 响应头 **`x-encrypted-param`** 非空（它就是之后 `media.encrypt_query_param` 的值）；
   4xx 立即失败（错误信息在响应头 `x-error-message` 或响应体），5xx / 缺头重试，openclaw 与 dsh-im 都是**最多 3 次**。
   上游 issue #149（C 级）[S41]：某宿主用全局 `fetch` 时 CDN 响应头读成空、改用 `node:https` 才拿到 `x-encrypted-param`——
   dsh-imi 的 `api.ts` 用 Node 内置 `fetch`（undici），没有这个问题的报告，真机验证时注意。
3. **`POST /ilink/bot/sendmessage`**，媒体项形状（dsh-im `weixin-api.mjs:797-822` [S34]；openclaw `messaging/send.ts` [S40]）：

   ```json
   { "type": 2, "image_item": { "media": { "encrypt_query_param": "<x-encrypted-param>", "aes_key": "<base64(hex(key))>", "encrypt_type": 1 }, "mid_size": <密文字节数> } }
   { "type": 4, "file_item":  { "media": { "…同上…" }, "file_name": "<name>", "len": "<明文字节数，字符串>" } }
   ```

   `aes_key` 的编码：两份实现**都**发 `base64(hex(key))`——把 32 位 hex 字符串再做 base64（openclaw `Buffer.from(uploaded.aeskey).toString("base64")`，
   `uploaded.aeskey` 已是 hex；dsh-im `Buffer.from(aesKey.toString('hex')).toString('base64')`）。入站解析端两种都接受，所以自洽。
   外层 `msg` 与文字消息同形（`from_user_id: ''`、`to_user_id`、`client_id`、`message_type: 2`、`message_state: 2`、`context_token`）。
   dsh-im 用 sha256 派生 `client_id`（`dsh-weixin-<32 hex>`），openclaw 用 `generateId`；没有来源说服务端依赖格式。
- **一条 `sendmessage` 只放一个 item**：openclaw 的 `sendMediaItems` 注释「Each item is sent as its own request so that `item_list` always has exactly one entry」，
  文字 caption 作为**独立的** TEXT 请求先发（协议文档：「Media captions and media items are currently sent in separate requests」[S20]）。
  上游 PR #282 提到「TEXT + VOICE 合并进一个 `item_list` 被拒（`invalid arguments`）」（C 级）[S41]；图文合并是否被拒**未查到**，两份实现都没尝试。
  **→ 按「媒体各成一条、不合并 caption」设计**，与 feishu / qq 相同。
- **出站大小上限**：**没有平台文档，未查到官方数字。**
  - openclaw `upload.ts` 整读文件（`fs.readFile`）、无大小检查；dsh-im 整读、无大小检查，只把 HTTP 413 解释为 `artifact-too-large`（`weixin-api.mjs:77-80` [S34]）。
  - 上游 issue #153「> 1 MB 文件必失败」被协作者 `pumpkinxing1` 回复指出是 **OpenClaw 宿主自己的媒体拦截**，未到插件 / iLink 侧 [S41]——
    所以**不是**平台上限的证据。真实上限的数字没有任何来源。
  - 入站侧 openclaw 自设 100 MiB；出站侧本 backend 取同一数量级作为**客户端整读上限**（设计 §13.2）。
- **整读是协议要求，不只是实现选择**：`getuploadurl` 要先报 `rawsize` / `rawfilemd5` / `filesize`（明文 MD5 与密文长度都依赖完整明文），
  且 AES-ECB + PKCS#7 的密文长度必须在上传前定下（CDN 请求带 `Content-Length`）。要流式只能两遍读文件（先算 MD5，再边读边加密）——
  dsh-im 已证明加密可以流式（`encryptWeixinUpload` 按 64 KiB 分块 `cipher.update`，`weixin-api.mjs:348-361` [S34]），但它的输入仍是整块 Buffer。
  → 合同 §1 的「整读例外」成立：**整读上限由本 backend 自设**。
- **上传超时**：dsh-im 空闲超时 60 s（每吐一块重置，`WEIXIN_CDN_UPLOAD_IDLE_TIMEOUT_MS`）+ 调用方 `signal`；openclaw 只受外部 `abortSignal`。
  `getuploadurl` 超时：两者 15 s。

### 9.4 引用（`ref_msg`）

- iLink **有**引用概念：`item_list[]` 某一项的 `ref_msg`（§2.3 [S5:909-946][S20]）。现有 `text.ts:52-102` 的 `quotedText` / `quoteText`
  取 `message_item.text_item.text` → `voice_item.text` → `ref.title` → 按 `message_item.msg_id` 查出站缓存 `sentTexts`。
- **被引用消息的媒体**：`message_item` 可能是 `image_item` / `file_item`（dsh-im `weixinReplyAttachment` 识别 2/3/4/5，`weixin-api.mjs:886-901` [S34]）。
  - dsh-im 对它**只产标签不下载**（`{ kind: 'image' }` 等无 URL，`shared/semantic/reply-reference.mjs:110` `cleanAttachments` 进引用 JSON [S37]）；
  - openclaw 也只把 `ref.title` / `bodyFromItemList([message_item])`（即 `[图片]` / `[文件]` 标签）拼进引用文字，媒体字节靠**本地引用缓存**
    （`quote-store`：自己发过的消息按 `svr_id` 存了本地路径才能回读；`resolveStoredQuoteContext` [S40]），没有「按 `ref_msg` 里的 `media` 下载」的代码路径。
  - **`ref_msg.message_item` 里是否带可下载的 `media`（`encrypt_query_param` / `full_url` / `aes_key`）：未查到**。协议文档只说
    `RefMessage.message_item` 是 `MessageItem`，`MessageItem.image_item` 类型上有 `media?`——类型表面不等于服务端一定下发（文档自己声明）。
    两份参考实现都没有走这条路，说明至少在它们观测的样本里**不可靠**。
  - `ref_msg.svr_id`（openclaw）vs `message_item.msg_id`（dsh-im）：两个 id 字段，取值都用于查本地缓存；服务端是否必给其一**未确认**。
  - `ref_msg.partial_text`：引用被引用消息的**子串**时带（`start` / `end` / `startindex` / `endindex` / `quotemd5`，[S20]），openclaw 用
    `resolvePartialQuote` 从缓存正文里裁出子串；dsh-im 不处理。
- **出站引用**：协议类型里**没有**「回复某条消息」的出站字段（`WeixinMessage` 无 `reply_to` / `refer`；`SendMessageReq` 只有 `msg`）[S39]。
  openclaw / dsh-im 都不发出站引用。→ 本 backend「出站引用」不做（与现状一致）。

### 9.5 dsh-im 的微信媒体与引用做法要点

| 方面 | dsh-im 做法 | 出处 |
|---|---|---|
| 入站图片 | `extractWeixinImages`：按 `image_item` 出现顺序产懒加载引用；`load` 时解析密钥 → 拼 URL → `fetchImageBuffer`（`maxBytes + 16`、`allowedHosts`、超时 15 s、`redirect: 'manual'`）→ AES-128-ECB 解密 → 字节 | `weixin-api.mjs:185-207` [S34] |
| 入站文件 | `extractWeixinFiles`：同样整块下载 + 解密（**不流式**）；`name` 取 `file_name`，缺省 `file` / `file-N`；`size` 取 `file_item.len` | `weixin-api.mjs:227-248` [S34] |
| 入站大小 | 图片默认 5 MiB 上限（`DEFAULT_MAX_IMAGE_BYTES`，`maxBytes` 超限即 `image-too-large`）；文件无上限 | `shared/image-prompt.mjs:3`；`shared/file-download.mjs:18-24` [S37] |
| 入站图片格式 | `loadedImage` 按魔数判定，不是 JPEG/PNG/WebP/GIF 即 `unsupported-image-type`；超过 `maxImageBytes` 用 sharp 压缩 | `shared/image-input.mjs:22-59` [S37] |
| 消息正文 | `extractWeixinText` 只取**第一个**非空文字项（dsh-imi 取全部并换行连接）；语音转写当文字 | `weixin-api.mjs:872-884` [S34] |
| 引用 | `extractWeixinReplyReference`：`message_item.text_item.text` → `voice_item.text` → `ref.title` → 本地出站缓存 → 会话历史按时间戳找回；被引用媒体只给标签 | `weixin-api.mjs:909-946`；`weixin-bridge.mjs:634-675` [S34][S36] |
| 出站 | `sendArtifact`：整读 → MD5 → 随机 key → `getuploadurl` → `uploadWeixinCdn`（流式加密 64 KiB 块、显式 `Content-Length`、空闲 60 s、最多 3 次）→ `sendmessage` 单 item | `weixin-api.mjs:530-645` [S34] |
| 出站顺序 | **媒体先发、文字后发**（微信新消息在底部，文字先发会被图顶上去） | `reply-outbox.mjs:64-94` `planReply` [S35] |
| 出站类型 | `file.mediaType` 以 `image/` 开头 → `sendImage`；`video/` → `sendVideo`（失败回退）；其它 → `sendFile` | `shared/semantic/artifact-delivery.mjs:36-83` [S37] |
| 出站失败 | 文字失败给用户发诊断文案；媒体失败 `artifactFailureText`；超时 / 网络错误算「结果不确定」不重试 | `weixin-api.mjs:66-120`；`weixin-bridge.mjs:1671-1704` [S34][S36] |
| 回复预算 | 每次 `sendmessage`（含媒体）计 1；超出的段留在内存等用户说「继续」 | `reply-outbox.mjs:14-62, 123-128` [S35] |

openclaw 的差异：入站按 `item_list` 顺序**逐项**下载（`downloadableMediaItems`），一个消息多个媒体时 `attachAdditionalMedia`
保序追加；语音有转写就不下载语音、只用转写；视频下载为 `video/mp4`；出站 `sendMediaItems` 可带一段文字 caption（独立请求，先发文字）[S40]。

### 9.6 整读 vs 流式：结论

| 方向 | 媒体 | 协议是否要求整块 | 结论 |
|---|---|---|---|
| 入站 | 图片 | 是（AES 解密本就整块；且要交给核心 `data`） | 整读；受 DSH 单图 50 MiB 兜底，不设本地上限（与 feishu 拍板点 2 一致） |
| 入站 | 文件 | **否**——AES-ECB 可分块解密，只有末块要去填充 | 下载流 → 解密 Transform（逐 chunk `update`，末尾 `final`）→ `stage(name, 解密流)`；**不整读**，内存有界。`file_item.len` 已知且超限时可不下载 |
| 出站 | 图片 / 文件 | **是**——`getuploadurl` 需要明文 MD5 与密文长度，CDN POST 需要 `Content-Length` | **整读例外**（合同 §1）：整读 ≤ 本地上限（设计 §13.2）后 MD5 → 加密 → 上传；超限占位不发请求 |

「文件流式解密交 `stage`」的依据：`node:crypto` `createDecipheriv('aes-128-ecb', key, null)` 的 `update()` 可以喂任意长度、返回已对齐的明文块，
`final()` 去掉 PKCS#7 填充；把它包成一个 `Transform`（字节模式）即满足 `stage` 的 `AsyncIterable<Uint8Array>`。
代价是约 30 行 Transform 代码；收益是大文件内存有界。若 lead 更想省代码，退路是「整读 → 解密 → `Readable.from([plain])`」，注明整读上限。

### 9.7 本节来源清单

**本地仓库**（`dsh-im @ 608e46c`）：

- [S34] `dsh-im:src/channels/weixin/weixin-api.mjs:122-158`（`strictBase64` / `parseWeixinImageAesKey` / `decryptWeixinImage`）、`:160-182`（`weixinImageDownloadUrl`，`untrusted-image-url`）、`:184-248`（`extractWeixinImages` / `extractWeixinFiles`）、`:315-346`（`aesEcbPaddedSize` / `trustedWeixinCdnUploadUrl` / `weixinCdnUploadUrl`）、`:348-430`（`encryptWeixinUpload` / `uploadWeixinCdn`）、`:530-645`（`sendArtifact`）、`:797-836`（`sendFile` / `sendImage` / `sendVideo`）、`:872-884`（`extractWeixinText`）、`:886-946`（`weixinReplyAttachment` / `extractWeixinReplyReference`）
- [S35] `dsh-im:src/channels/weixin/reply-outbox.mjs:14-15, 64-94, 123-128, 189-256`
- [S36] `dsh-im:src/channels/weixin/weixin-bridge.mjs:236-260`（`weixinInboundMessage`）、`:634-675`（`#loadReplyContent`）、`:1671-1704`（`sendFile`）
- [S37] `dsh-im:src/channels/shared/image-prompt.mjs:3-5, 54-132`；`src/channels/shared/image-input.mjs:22-59`；`src/channels/shared/file-download.mjs:18-64`；`src/channels/shared/semantic/artifact-delivery.mjs:36-83`；`src/channels/shared/semantic/reply-reference.mjs:107-169`

**网页来源**（访问日期 2026-12-20，`Tencent/openclaw-weixin` `main`）：

- [S38] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/docs/protocol.md （小节 “CDN media reference”、“CDN media flow”、“Media fields used by the client”、“`getUploadUrl`”、“`sendMessage`” 的 Integration guidance）
- [S39] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/api/types.ts （`CDNMedia`、`ImageItem`、`FileItem`、`RefMessage`、`GetUploadUrlReq` / `Resp`）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/api/api.ts （`getUploadUrl`、`sendMessage`、`parseWeixinApiJson`）
- [S40] https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/cdn/pic-decrypt.ts （`parseAesKey`、`downloadAndDecryptBuffer`）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/cdn/cdn-url.ts；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/cdn/aes-ecb.ts；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/cdn/upload.ts（整读 `fs.readFile`、无大小检查）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/cdn/cdn-upload.ts（3 次重试、`x-encrypted-param`、`x-error-message`）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/media/media-download.ts（`WEIXIN_MEDIA_MAX_BYTES = 100 MiB`、FILE / VIDEO / VOICE 分支）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/messaging/send.ts（`sendMediaItems`、`image_item` / `file_item` 形状）；https://raw.githubusercontent.com/Tencent/openclaw-weixin/main/src/messaging/inbound.ts（`downloadableMediaItems`、`inlineQuoteBody`、`resolveStoredQuoteContext`、`expiredMediaLabel`）
- [S41] https://api.github.com/repos/Tencent/openclaw-weixin/issues/153 （标题“> 1 MB 必失败”）与 https://api.github.com/repos/Tencent/openclaw-weixin/issues/153/comments （协作者 `pumpkinxing1`：是 OpenClaw 宿主拦截，非插件 / iLink）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/193 （FILE 重复发送时 CDN 去重导致 `aes_key` 不匹配；IMAGE 的顶层 `aeskey` 不受影响）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/241 （入站原图被服务端压缩）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/149 （全局 `fetch` 读不到 `x-encrypted-param`，改 `node:https` 恢复）；https://api.github.com/repos/Tencent/openclaw-weixin/issues/213 与 https://api.github.com/repos/Tencent/openclaw-weixin/issues/61 （`getuploadurl` 返回 `ret:-1`）；https://github.com/Tencent/openclaw-weixin/pull/282 （TEXT + VOICE 合并 `item_list` 被拒 `invalid arguments`）

### 9.8 已知风险（设计要兜的）

1. **FILE 去重导致解密失败**（issue #193，C 级，2026-11-16 仍 reopened）：用户重发同一文件时，服务端 CDN 复用旧密文但 `file_item.media.aes_key`
   换成新随机 key，客户端解密报 PKCS#7 错误。IMAGE 有顶层 `aeskey` 不受影响。→ 设计上按「下载 / 解密失败 → 占位」兜，README 披露。
2. **入站图片是压缩图**（issue #241）：`image_item.media` 给的不是原图；OCR / 高清分析场景受影响。→ README 披露，无法在 backend 侧解决。
3. **`getuploadurl` 可能返回 `ret:-1` 且无 URL**（issue #61 / #213）：原因不明。→ 按媒体失败占位，日志记 providerCode。
4. **出站大小上限未知**：平台拒绝时表现为 `getuploadurl` 业务码或 CDN 4xx（含 413）。→ 本地整读上限先兜住内存，平台拒绝走占位。
5. **`ref_msg.message_item` 是否带 `media`：未查到**。→ 拍板：引用只带文字，不按 `ref_msg` 下载媒体（设计 §13.5）。原候选「只认 `message_item` 带 `image_item` / `file_item` 且有可下载的 `media`」，
   否则退回今天的文字 / 标签（设计 §13.5）。
