# 企业微信智能机器人 backend 调研

> 范围：dsh-imi 新增 `wecom` backend，首版只做**文本 IM 网关**：私聊 / 群聊文本入站、
> 引用块拼装、输出点、长文本分段、发送队列。DSH 会话、命令、审批/问卷、preset 不在
> backend 内。
>
> 结论：采用**企业微信官方智能机器人 WebSocket 长连接**（`@wecom/aibot-node-sdk` 1.0.7），
> 不采用自建应用 HTTP 回调。协议模式记为 `wecom-aibot-ws`。
>
> 本文严格区分“参考实现事实”和“dsh-imi 取舍”。参考实现是 [`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im)
> （只读），dsh-imi 合同见 [`backend-contract.md`](../../../docs/design/backend-contract.md)。

## 0. 结论摘要

| 项 | 结论 |
| --- | --- |
| 协议模式 | 官方智能机器人 WebSocket 长连接，`wss://openws.work.weixin.qq.com` |
| SDK | `@wecom/aibot-node-sdk@1.0.7`（与 dsh-im 锁定版本一致） |
| 凭据 | 智能机器人 `botId` + `secret`，只从环境变量读取 |
| 单进程单 bot | 是。平台同一 bot 只保留一条有效连接，新连接会踢掉旧连接 |
| 入站 | `aibot_msg_callback` 帧；`chattype=single/group`，`from.userid`，群聊 `chatid`，`msgid`，`msgtype=text/mixed` |
| 群聊 @ | 高置信：平台只推送 @bot 的群消息；正文保留前导 `@机器人`，backend 只负责剔除前导 mention |
| 引用 | `body.quote`（text/mixed/voice 可取到文字），拼成每行 `> ` 的引用块 |
| 出站 | `client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content } })`，等 ack |
| 目标 | 私聊 = `from.userid`；群聊 = `chatid` |
| 长度 | 按 UTF-8 **字节**分段，首版用 18000 bytes/条安全预算；平台 stream 注释上限 20480 bytes |
| 生命周期 | SDK 负责断线/心跳/重连；backend 只 connect/disconnect、记录事件、维护 ready |
| 持久化 | 不需要 cursor / state 文件；`msgid` 去重只放内存 |
| 首版不做 | 媒体、模板卡片、流式、按钮、多 bot、二维码登录、出站引用、限流重试 |

## 1. 企业微信接入模式

### 1.1 智能机器人 WebSocket 长连接

这是企业微信官方给“智能机器人”提供的长连接通道：

- 连接地址：`wss://openws.work.weixin.qq.com`（私有部署企业需要在管理端查看地址，
  可通过 `wsUrl` 覆盖）。
- 建连后 SDK 自动发送认证帧：
  `{ cmd: 'aibot_subscribe', headers: { req_id }, body: { bot_id, secret } }`。
- 平台通过同一条连接推送：
  - 消息：`{ cmd: 'aibot_msg_callback', headers: { req_id }, body: {...} }`
  - 事件：`{ cmd: 'aibot_event_callback', headers: { req_id }, body: {...} }`
- 出站主动发送：`{ cmd: 'aibot_send_msg', headers: { req_id }, body: { chatid, msgtype, ... } }`，
  平台对每个请求回一帧带 `errcode/errmsg` 的 ack；SDK 等 ack 后 resolve/reject。
- 心跳：`{ cmd: 'ping', headers: { req_id } }`，默认 30s。
- 断线：SDK 指数退避重连（1s → 2s → 4s → … → 30s 上限），默认最多 10 次；
  认证失败单独计数，默认最多 5 次。

这套模式不需要公网 IP、域名、证书、反向代理或 HTTP 回调服务；进程只主动向外建一条
WSS 连接即可。对 dsh-imi 这种“单窗口、单 bot、后台常驻”的部署非常合适。

证据：

- SDK README：`WSClientOptions`、事件列表、`WsCmd` 表、`WsFrame`/`BaseMessage` 结构。
- `src/channels/wecom/wecom-runtime.mjs:121-126` 用 `botId`/`secret` 创建 `WSClient`；
  `:188-194` 注册 `authenticated`/`disconnected`/`reconnecting`/`error`/`message`；
  `:197-207` `client.connect()` 后等待 `authenticated`。
- dsh-im 方案文档把该依赖列入锁定快照：
  `docs/方案/渠道原生能力建设方案.md:674`。

### 1.2 自建应用 HTTP 回调模式

自建应用是另一条完全不同的链路：

- 凭据：企业 ID（CorpID）、AgentId、应用 Secret；另加回调 Token、EncodingAESKey。
- 入站：腾讯服务器向公网可达的 URL 发 HTTP POST，XML 消息体，AES-256-CBC 加密，
  SHA1 验签；配置回调 URL 时还要处理 GET `echostr` 验证。
- 时序：被动回复必须很快返回（官方是 5 秒窗口），否则需要走主动发送。
- 出站：用 `access_token` 调 `qyapi.weixin.qq.com` 的 `message/send`，需要管理
  access_token 生命周期，通常还要配置可信 IP。
- 触达：自建应用可以通过企业微信的“微信插件”触达微信用户；智能机器人只能在
  企业微信客户端里使用。

证据：

- `docs/企业微信自建应用接入.md:3`：扫码接入的“企业微信”机器人走官方长连接；
  想在微信里直接对话，用自建应用。
- 同文档 `:9-13`：需要 CorpID、AgentId、Secret、Token、EncodingAESKey，以及
  一条公网能访问本机的通路。
- `src/channels/wecom-app/callback-server.mjs:250-341`：`echostr`、`msg_signature`、
  加解密、回调接收。
- `src/channels/wecom-app/wecom-app-api.mjs:1-11`：XML/加密回调 + `qyapi` 出站；
  `WECOM_APP_TEXT_MAX_BYTES = 2048`。

### 1.3 两种模式对比

| 维度 | 智能机器人 WS（首版） | 自建应用 HTTP 回调 |
| --- | --- | --- |
| 入站通道 | 出站 WSS 长连接 | 公网 HTTP POST（腾讯主动连入） |
| 网络前提 | 能访问 `openws.work.weixin.qq.com:443` | 公网 IP/域名 + 证书或反代 + 端口 |
| 凭据 | `botId` + `secret` | CorpID + AgentId + Secret + Token + EncodingAESKey |
| 消息格式 | JSON frame | XML + AES/SHA1 验签解密 |
| 回复 | WS 帧 + ack；主动 `aibot_send_msg` | 5 秒内被动 XML，或 access_token 主动 API |
| token 生命周期 | SDK 内部认证/心跳/重连 | 自行管理 access_token、IP 白名单 |
| 客户端 | 企业微信客户端 | 企业微信 + 微信插件可触达微信 |
| 实现复杂度 | 低（官方 SDK） | 高（回调服务、加解密、验签、token） |
| 适合 | 单 bot 文本助手 | 应用身份、微信互通、复杂事件 |

### 1.4 为什么首版不选自建应用

1. **不需要公网入口。** dsh-imi 是本地/内网常驻的 DSH 窗口，WS 只向外连，安全面小。
2. **不需要自己实现验签/解密/token。** 这些是自建应用回调的固定成本，首版文本网关用不到。
3. **智能机器人就是“聊天机器人”语义。** 私聊/群聊 @、引用、主动回复都与 dsh-imi 的
   “一个 bot = 一个前台窗口”一致；自建应用更像一个应用账号，事件和权限面更大。
4. **参考实现已经验证。** dsh-im 的 `wecom` 渠道就是智能机器人 WS；`wecom-app` 是另一个
   独立渠道，两者并存。dsh-imi 首版只取前者，保持简单。
5. **微信互通是明确的后续需求。** 若以后要支持微信用户直接对话，再单开
   `wecom-app` 或独立 backend；不要在第一版把两条协议混在一起。

### 1.5 为什么适合“单进程单 bot”

- 平台按 bot 维度维护连接。新连接认证成功后，服务端会向旧连接推送
  `disconnected_event` 并断开旧连接；SDK 把这种情况视为“服务端主动断开”，
  **不会自动重连**（`ws.ts` 中 `disconnected_event` 分支设置 `isManualClose = true`）。
  因此同一套 `botId`/`secret` 被两个进程同时使用时，会互相踢，形成 kick loop。
- SDK 的一个 `WSClient` 只持有**一组**凭据、一条连接；多 bot 需要多个 client，
  而 dsh-imi 合同本来就是“一个进程 = 一个 backend 实例 = 一个 bot 账号 = 一个窗口”。
- 单连接成本很低（一条 TCP + 30s 心跳），没有必要为单 bot 再拆一个网关进程。
- “单 bot”不等于“单会话”：同一个 bot 可以被多个用户/群聊触达，但 dsh-imi 只维护
  **一个输出点**（最后一条有效输入），这是单窗口模型的既定取舍。
- dsh-im 为此专门做了 kick loop 抑制和重启退避
  （`wecom-controller.mjs:20-33`、`:110-170`）；dsh-imi 首版不做这套 supervisor，
  而是把“同一 bot 只能部署一个进程”写成部署前提。

## 2. 认证与凭据

### 2.1 botId / secret 的来源

- 企业微信管理后台的智能机器人配置页会给出机器人 ID（`botid`）和 Secret。
- dsh-im 还实现了扫码接入：`work.weixin.qq.com/ai/qc/generate` 获取二维码，
  轮询 `query_result`，成功后从 `data.bot_info` 取 `botid` 和 `secret`。
  （`src/channels/wecom/qr-auth.mjs:1-4`、`:78-94`；`config-store.mjs:23-31`
  把 secret 存进 DSH credential provider，本地只保存 hash 后的 botId。）
- **dsh-imi 首版不实现扫码/凭证存储**。botId/secret 由用户在管理后台取得后写入环境变量。
  这符合共同说明“只从环境变量读取、不写配置/日志/磁盘”的约束。

### 2.2 环境变量建议

```sh
export DSH_IMI_WECOM_BOT_ID='<机器人 ID>'
export DSH_IMI_WECOM_BOT_SECRET='<机器人 Secret>'
```

配置里的变量名可改：

```yaml
config:
  backend: wecom
  botIdEnv: DSH_IMI_WECOM_BOT_ID
  botSecretEnv: DSH_IMI_WECOM_BOT_SECRET
```

- 默认名建议 `DSH_IMI_WECOM_BOT_ID` / `DSH_IMI_WECOM_BOT_SECRET`，与现有
  `DSH_IMI_<CHANNEL>_<FIELD>` 风格一致。
- `start` 时校验环境变量存在且非空；错误信息只包含变量名，不包含值。
- 不要把 botId/secret 放进 YAML、state 文件、日志或错误消息。
- 参考实现的 `DSH_WECOM_BOT_SECRET_<hash>` 是 dsh-im 多 bot + credential store 的
  设计，dsh-imi 不需要照搬；直接使用原始 botId/secret 环境变量即可。

### 2.3 SDK 版本与加载方式

- 版本：`@wecom/aibot-node-sdk@1.0.7`（dsh-im `package.json:119` 锁定同一版本）。
- 依赖：`ws`、`axios`、`eventemitter3`；本 backend 只用 `WSClient`，不用 `axios`
  下载能力（首版无媒体）。
- **必须懒加载**：`index.mjs` 不要顶层 `import '@wecom/aibot-node-sdk'`。
  用 `src/sdk.mjs` 的 `loadSdk(importModule = spec => import(spec))`，运行时 `await import`。
  测试注入 fake loader，不安装/不 import 真 SDK。
- SDK 缺失时 `loadSdk` 抛清晰错误（包含包名和安装提示）；这是启动失败，不是配置错误。
- `WSClient` 选项（1.0.7）：
  - `botId`、`secret`（必填）
  - `reconnectInterval` 默认 1000ms
  - `maxReconnectAttempts` 默认 10，`-1` 无限
  - `maxAuthFailureAttempts` 默认 5，`-1` 无限
  - `heartbeatInterval` 默认 30000ms
  - `requestTimeout` 默认 10000ms
  - `wsUrl` 默认 `wss://openws.work.weixin.qq.com`
  - `wsOptions`（TLS 等）、`maxReplyQueueSize`、`logger`
- 首版建议只暴露 `wsUrl`、`sendTimeoutMs`、`maxReconnectAttempts`；其余保持 SDK 默认。
  私有部署若需自签 CA，首版用 `NODE_EXTRA_CA_CERTS`，不把 `wsOptions` 暴露成配置。
- SDK logger：传入一个只转发 `warn`/`error` 的包装器，静默 `debug`/`info`，
  避免 SDK 把原始消息帧或认证细节打进日志（参考实现 `wecom-runtime.mjs:115-120`）。

### 2.4 连接/鉴权事件

| 事件 | 含义 | backend 动作 |
| --- | --- | --- |
| `connected` | WebSocket 已 open，**尚未认证** | 不改 `ready`；可 debug 日志 |
| `authenticated` | 认证成功，可以收发 | `ready = true`；日志“已连接” |
| `disconnected(reason)` | 连接断开，SDK 可能自动重连 | `ready = false`；warn 日志 |
| `reconnecting(attempt)` | 正在第 N 次重连 | `ready = false`；warn 日志 |
| `error(error)` | 单次连接/认证错误 | 记录 code/message（不含 secret）；终态错误单独标记 |
| `event.disconnected_event` | 新连接建立，服务端踢掉旧连接 | `ready = false`；warn；**SDK 不会重连** |
| `message` | 收到任意消息帧 | 交给 inbound 过滤 |
| `message.text` / `message.mixed` | 按类型分发 | 可只监听 `message` 自行判断 |

- 认证失败：SDK 每次 `errcode !== 0` 时 emit `error(Error('Authentication failed: ...'))`；
  连续失败到 `maxAuthFailureAttempts` 后 emit `WSAuthFailureError`（code
  `WS_AUTH_FAILURE_EXHAUSTED`）。
- 重连耗尽：emit `WSReconnectExhaustedError`（code `WS_RECONNECT_EXHAUSTED`）。
- 这两个终态错误在 dsh-imi 首版只记录 error 日志，不再启动第二套重连循环；
  用户需要检查网络/凭据后重启进程。这是明确的简化取舍。

## 3. 入站 frame 结构

### 3.1 外层帧

```js
{
  cmd: 'aibot_msg_callback',
  headers: { req_id: '...' },
  body: {
    msgid: '...',            // 回调唯一标识，可用于去重
    aibotid: '...',          // 智能机器人 id
    chatid: '...',           // 仅群聊返回
    chattype: 'single' | 'group',
    from: { userid: '...' }, // 发送者企业微信 userid
    create_time: 1700000000, // 可选
    response_url: '...',     // 可选，被动回复临时 url；首版不用
    msgtype: 'text' | 'mixed' | 'image' | 'voice' | 'file' | 'video',
    text: { content: '...' },
    mixed: { msg_item: [...] },
    quote: { ... }           // 可选
  }
}
```

证据：

- SDK `WsFrame` / `BaseMessage` / `TextMessage` / `MixedMessage` / `QuoteContent` 类型
  （`src/types/api.ts`、`src/types/message.ts`）。
- 参考实现读取位置：`wecom-bridge.mjs:1035-1052`（`msgid`、`from.userid`、
  `chattype`、`chatid`），`:145-169`（`msgtype` 文本提取），`:212-223`（quote）。
- 测试 frame 形状：`test/channels/wecom/runtime.test.mjs:170-180`；
  `test/channels/wecom/bridge.test.mjs:599-620`。

### 3.2 chattype / from.userid / chatid / msgid

- `chattype` 只有 `single`、`group`；其他值直接忽略。
- `from.userid` 是发送者的企业微信 userid，稳定、可用于白名单；不是昵称。
- `chatid` 仅群聊返回；单聊没有。
  - 输出点：`chattype === 'single'` 用 `from.userid`，`group` 用 `chatid`。
  - 参考实现同样处理：`wecom-bridge.mjs:1040-1042`。
- `msgid` 是本次回调的唯一标识，SDK 注释明确“用于事件排重”。
  首版建议做内存 LRU（例如最近 500/1000 条）去重，不落盘；避免平台重推造成
  同一条用户气泡多次进入 core。
- `aibotid` 是机器人 id；不需要校验，也不作为用户身份。
- `create_time`、`response_url` 首版不用。

### 3.3 msgtype=text / mixed

参考实现的提取规则（`wecom-bridge.mjs:145-159`）：

- `msgtype === 'text'`：取 `body.text.content`，trim。
- `msgtype === 'mixed'`：取 `body.mixed.msg_item` 中所有
  `item.msgtype === 'text'` 的 `item.text.content`，按 `\n` join，再 trim。
- 其他类型（`image`/`file`/`video`）没有文字正文；首版忽略。
- `voice` 有平台识别文本 `body.voice.content`；参考实现把它当文字。
  **dsh-imi 首版按共同说明只做 text/mixed，voice 可以先忽略**；若要支持，
  直接复用 `voice.content` 即可，不涉及音频下载。

注意：

- `mixed` 里可能只有图片、没有 text item；提取结果为空，必须忽略。
- `mixed` 里文字和图片混排时，只送文字，图片丢弃；一次气泡仍然只调用一次 core。
- `text.content` 可能包含换行；不要拆成多次 core 输入。

### 3.4 群聊是否只有 @ 才投递

**高置信结论：是。** 企业微信智能机器人在群聊里只把 @ 机器人的消息推给长连接。

依据：

- 参考实现的 `accept()`（`wecom-bridge.mjs:1035-1046`）**完全不检查** mention 或正文
  是否包含 `@`，所有合法 group 帧都会进入后续处理；如果平台会把普通群消息也推上来，
  这个渠道会在每个群里对每句话都回复，显然不成立。
- 同一文件 `:164-168` 的注释：“Group callbacks retain the leading @bot mention that
  caused delivery. It is routing metadata rather than part of the user's prompt.”
  并只剔除**开头**的 `@...`。
- 测试里的群消息正文都带前导 mention：`bridge.test.mjs:613`（`'@机器人 /help'`）、
  `:2832`（`\`@机器人 ${command}\``）。

因此：

- **“是否 @bot”由平台投递行为决定**，不是 backend 用正文匹配出来的。
  非 @ 的群消息根本不会到达 backend；这符合合同“不能用正文出现 @bot 字样冒充 mention”
  的精神，但确实没有结构化 mention 列表，属于平台限制。
- backend 要做的是：群聊里剔除平台附带的前导 `@机器人` 文本。
- 参考实现的正则：`/^\s*@\S+(?:\s+|$)/u`（`wecom-bridge.mjs:167`），只剔除开头一个
  `@` 开头的非空白 token，然后 trim。
- 限制：如果机器人显示名包含空格，`\S+` 只能吃掉第一段；如果平台允许把 mention
  放在正文中间，本规则剔不掉。首版按参考实现做，真机确认后再决定是否加
  `botName` 配置做精确剔除。
- 其他用户的 `@` 保留；引用块里的 `@` 不剔除。

### 3.5 allowedUsers 可用字段

- 白名单字段：`from.userid`（字符串，企业微信 userid）。
- 私聊和群聊都生效：群聊看发送者，不看 `chatid`。
- 空数组 = 不限制；非空 = 精确匹配，大小写按企业微信 userid 语义（建议原样比较）。
  生产环境建议填白名单，避免任何能触达 bot 的人都驱动 DSH。
- 不要在 `from` 里找显示名：WeCom 帧不提供 display name。
- 过滤发生在更新输出点、调用 core 之前；被拒绝的消息不移动输出点。
- 配置校验：必须是字符串数组，去空、去重；非法类型让 `start` 抛错。

### 3.6 自己 / 系统事件过滤

- 只监听 SDK 的 `message`（或 `message.text` + `message.mixed`）。
  `aibot_event_callback` 会走 `event`/`event.*`，不会进 `message`；不注册即可忽略。
- 防御性判断：`body.msgtype` 只接受 `text`/`mixed`；`event`、未知类型忽略。
- 机器人自己发出的消息不会作为 `aibot_msg_callback` 回推；无需自 id 过滤。
  帧里也没有“发送者是否 bot”的字段，无法也不应该做更多。
- 空正文（只有 @、只有图片、只有文件、mixed 无文本）忽略。
- `msgid` 重复的消息忽略（内存去重）。
- 系统事件（`enter_chat`、`template_card_event`、`feedback_event`、
  `disconnected_event`）首版不处理；`disconnected_event` 只用于日志/ready 状态。

### 3.7 建议的入站归一化顺序

1. `message` 回调进来，若已 stop / 未 start，直接返回。
2. 取 `body`；校验 `msgid`、`from.userid`、`chattype` 合法；非法忽略。
3. `msgid` 去重；重复忽略。
4. 只处理 `msgtype === 'text'` 或 `'mixed'`；其他忽略。
5. 提取正文：
   - text → `text.content`
   - mixed → 所有 text item 按 `\n` join
   - trim；为空忽略。
6. 群聊（`chattype === 'group'`）剔除前导 `@...`；再 trim；为空忽略。
   单聊不剔除。
7. `allowedUsers` 过滤；拒绝则忽略。
8. 记录输出点 `{ chatId }`（`single` 用 `from.userid`，`group` 用 `chatid`）。
9. 拼引用块（见第 4 节）。
10. 调用 `void imi_core_input(text)`；一条气泡只调用一次。

顺序注意：**先剔 @，再拼引用**；引用内容不做 @ 剔除。输出点必须在调用 core 之前更新，
因为 core 可能在输入处理里同步触发 `send`。

## 4. 引用消息

### 4.1 frame.body.quote 可用字段

`QuoteContent`（SDK 1.0.7）：

```ts
{
  msgtype: 'text' | 'image' | 'mixed' | 'voice' | 'file',
  text?: { content: string },
  image?: { url: string, aeskey?: string },
  mixed?: { msg_item: [{ msgtype: 'text', text: { content } }, ...] },
  voice?: { content: string },
  file?: { url: string, aeskey?: string, filename?: string }
}
```

- 只有 `text`、`mixed` 的 text item、`voice.content` 能直接拿到文字。
- `image`/`file` 没有文字；引用这些时首版省略引用块，只送正文。
- 引用帧**没有发送者、时间、msgid**；引用块不能带“某某说”。
- `quote` 可能不存在；不存在就不拼。

### 4.2 最小拼装

规则与 Telegram backend 一致（`backends/telegram/src/inbound.mjs:155-168`）：

1. 从 quote 提取文字：
   - `quote.text.content`
   - 或 `quote.mixed.msg_item` 中 text item 的 content，按 `\n` join
   - `quote.voice.content` 可选；首版如果不支持语音输入，可以一并忽略
2. 统一换行：`\r\n?` → `\n`。
3. 可选截断（如 2000 字符），避免超长引用；截断时不要拆代理对。
4. 去掉末尾空行；每一行前面加 `> `；行与行之间 `\n`。
5. 引用块以 `\n` 结束，然后直接接正文；引用块和正文之间不要空行。
6. 引用内容为空 → 不拼引用块。

示例：

```text
> 被引用的第一行
> 被引用的第二行
用户本次正文
```

- 引用块内的空行会变成 `> `（以 `> ` 开头），符合合同“不要出现不以 `> ` 开头的空行”。
- 正文里的 `@bot` 已经在第 3 节剔除；引用里的 `@` 原样保留。
- 只 @bot、正文为空、但带引用的消息：按合同“剔除 @bot 后正文为空不调用 core”处理，
  直接忽略（不要只送引用块）。

### 4.3 与参考实现的差异

- 参考实现把 quote 归一化成 `replyTo`（`wecom-bridge.mjs:212-223`），但 dsh-im 的
  方案文档明确说企业微信 `quote` **尚未进入 Prompt**
  （`docs/方案/渠道原生能力建设方案.md:787`）。也就是说参考实现采集了引用，
  但没有把它拼进模型输入。
- dsh-imi 合同要求引用块进入正文，因此首版必须自己拼 `> ` 块；
  这是 dsh-imi 的明确取舍，不是照搬参考实现。

## 5. 出站

### 5.1 sendMessage 的文本 payload

参考实现和 SDK 1.0.7 的主动发送都使用 **markdown**：

```js
await client.sendMessage(chatId, {
  msgtype: 'markdown',
  markdown: { content: chunk },
})
```

证据：

- `wecom-runtime.mjs:244-247`、`:278-283`；
  `wecom-bridge.mjs:1410-1413`（`#sendActive`）、`:1429-1431`。
- SDK `sendMessage(chatid, body)` 文档写“支持 Markdown / 模板卡片 / 媒体”，
  类型 `SendMsgBody = SendMarkdownMsgBody | SendTemplateCardMsgBody | SendMediaMsgBody`
  中**没有 text 分支**。
- `WelcomeTextReplyBody` 才有 `msgtype: 'text'`，那是欢迎语，不是主动发送。

因此：

- 共同说明里建议的 `{ msgtype: 'text', text: { content } }` 与 1.0.7 的类型/README
  不一致，**不能作为首版默认**。
- 首版默认用 markdown 发送纯文本内容。正文原样发送，不做 markdown 转义；
  客户端会按 markdown 渲染（标题、粗体、代码块等可能生效）。这是可接受的显示差异，
  不会丢字符。
- 真机联调时再单独验证 `msgtype:'text'` 是否被平台接受；如果可用，可以作为后续
  优化（避免 markdown 渲染副作用），但不要在没有证据时写进合同实现。

### 5.2 发送目标

- 私聊：`chatId = from.userid`。
- 群聊：`chatId = chatid`。
- 输出点只保存 `{ chatId }`；没有 thread/topic 概念，WeCom 群聊没有 Telegram 的
  `message_thread_id`。
- 发送本身不改变输出点；没有输出点返回 `false`，不缓存到下一次输入。
- 输出点不持久化；进程重启后等第一条有效输入。
- 为什么不用被动 `reply`/`replyStream`：输出点是“最后一条有效输入”，但 core 的 `send`
  可能在任何时候发生（包括长 turn 结束后）；被动回复依赖回调的 `req_id`/`response_url`，
  可能有时效。dsh-imi 合同要求按输出点主动发送，所以统一用 `sendMessage`。
  代价是群聊主动发送的时效需要真机确认（见 9.2 第 12 问）。
  参考实现确实有群聊主动 `sendMessage` 的路径（`test/channels/wecom/runtime.test.mjs:45-52`
  向 `group-target` 发 markdown），但 dsh-im 的即时群回复主要仍走 `replyStream`。

### 5.3 文本长度：字节还是字符

- **按 UTF-8 字节**，不是 UTF-16 字符。
- SDK 对 stream 内容注释：`最长不超过 20480 个字节，必须是 utf8 编码`
  （`StreamReplyBody.stream.content`）。
- 参考实现：
  - `MAX_REPLY_BYTES = 18_000`（`wecom-bridge.mjs:128`），`splitUtf8` 默认按 18000 bytes
    切（`:483-502`）。
  - Markdown 结构分段用 `chunkMarkdownText(text, 6_000)`，注释说明“最多 3 个 UTF-8
    字节/UTF-16 单元，保持在 18,000-byte 预算内”（`wecom-runtime.mjs:276-283`）。
  - dsh-im 方案记录企业微信机器人 Markdown 分段上限为“6,000 字符（最多 18,000
    UTF-8 字节）”（`docs/方案/Issue-339-会话双向同步11渠道Markdown渲染方案.md:302`）。
- 首版建议 **18000 UTF-8 bytes/物理气泡**，给 markdown 渲染和平台差异留余量。
  主动 markdown 的精确上限没有在 1.0.7 类型/README 中写明；18000 是参考实现验证过的
  安全预算，真机再确认。
- 分段要求（参照合同与 Telegram `segment.mjs`）：
  - `join('') === 输入`，不 trim、不丢字符；
  - 每个 chunk ≤ 18000 bytes；
  - 优先按换行切；尽量保护最后一行（footer 所在行）；
  - 不拆代理对，不拆 CRLF；
  - 单行超长时硬切，仍要前进。
- 参考实现的 `splitUtf8` 会 `trim()`（`:484`），dsh-imi 不要照搬这一点：
  分段应无损，空白和换行也是内容。

### 5.4 ack、错误码、限流

- **出站需要等 ack。** `sendMessage` 内部生成唯一 `req_id`，发送
  `{ cmd: 'aibot_send_msg', headers: { req_id }, body: { chatid, ... } }`，
  然后等平台回执：
  - `errcode === 0` → resolve ack frame；
  - `errcode !== 0` → reject ack frame；
  - 5 秒内没有 ack → reject `Reply ack timeout (5000ms)`；
  - socket 断开/手动 disconnect → 所有 pending reject。
- 证据：SDK `ws.ts` 的 `replyAckTimeout = 5000`、`sendReply`/`handleReplyAck`/
  `clearPendingMessages`；`client.ts` 的 `sendMessage` 调 `sendReply(..., WsCmd.SEND_MSG)`。
- 入站**不需要 ack**。SDK 没有为 `aibot_msg_callback` 提供 ack API，参考实现的
  `accept()` 也不发 ack；被动回复是另一套（`reply`/`replyStream` 用回调的 `req_id`），
  首版不用。
- 错误码：ack 的 `errcode` 是平台业务码。参考实现只对两个码做语义映射：
  - `45009` → 频率限制
  - `48002` → 权限
  （`src/channels/wecom/send-error.mjs:7-18`）
  这两个映射来自 dsh-im 的发送/附件错误归一化，不保证覆盖智能机器人所有主动发送场景。
- 首版不做客户端限流、不做重试：失败就返回 `false`，由 core 显示
  `[发送失败] 消息未送达。`。理由：
  - SDK ack 已经给了明确的成功/失败；
  - 参考实现的主动发送也没有 per-chat 预算；
  - 重试会引入顺序和重复发送问题，首版不需要。
- 错误日志只记录 `providerCode`/`code` 和操作名，不打印 ack frame 的原始 body
  （可能含消息内容或平台内部字段）。

### 5.5 顺序、并发、超时

- SDK 的发送队列是**按 req_id** 串行的；`sendMessage` 每次生成新 req_id，
  所以多次 `sendMessage` 之间**没有顺序保证**。backend 必须自己有 FIFO。
- 实现方式与 Telegram runtime 相同：
  - `send(text)` 只入队，返回一个 Promise；
  - 单个 `pump` 消费者按 FIFO 取 item；
  - 一个 item 的所有 chunk 连续 `await sendMessage`，不被其他 item 插队；
  - item 完成/失败后 settle 对应 Promise；
  - `stop` 时把队列和当前 item 全部 settle 为 `false`。
- 逻辑消息 deadline：建议 `sendTimeoutMs`（默认 30000ms）覆盖整个 item；
  每个 chunk 还受 SDK 自身 5s ack 超时约束。deadline 到了就 settle `false`，
  并给底层 promise 挂 `.catch(() => {})`，避免 unhandled rejection。
- 并发 `send` 的物理顺序 = 入队顺序；同一逻辑消息的分片连续。
- 发送前检查：`started && !stopped && ready && output`；否则立即 `false`。
  不在断线期间排队等重连，避免发过期消息。

## 6. 生命周期

### 6.1 start

建议：

1. 校验 `context?.logger`，缺失抛
   `Error('imi_backend_start: missing context.logger')`（合同硬性要求）。
2. 防重入（模块级 `runtime` / `starting`）。
3. `parseBackendConfig(config)`：校验 env 名、botId/secret 非空、allowedUsers、
   `wsUrl`、timeout 等；配置错误直接抛，让插件加载失败。
4. 懒加载 SDK；用注入的 `createClient`（默认 `new WSClient(...)`）创建 client。
5. 注册 `authenticated`/`disconnected`/`reconnecting`/`error`/`message` 监听。
6. `client.connect()`；**立即返回**，不等待 `authenticated`。
7. `ready` 初值 false；只有 `authenticated` 后才允许发送。

为什么不等首连：

- 合同 §10：“网络错误后台重试，不阻塞插件 apply”；start 只要求“已开始”，不要求
  已登录。
- 认证失败由 SDK 自己重试（5 次）；等待首连只会把网络抖动变成插件加载失败。
- 第一个有效输入本身要等连接成功后才可能到达，所以“先返回、后 ready”不会丢用户消息。
- 如果设计上选择等待 `authenticated`（像 Feishu backend 的 `connect`），必须把
  超时错误和配置错误分开，并明确网络失败是否让插件加载失败；本调研建议不等待。

### 6.2 SDK 负责的重连范围

| 场景 | SDK 行为 | backend 是否再处理 |
| --- | --- | --- |
| 网络断开 / 心跳 2 次未 ack | 指数退避重连，默认最多 10 次 | 不处理，只更新 ready/日志 |
| 认证失败 | 单独计数，默认最多 5 次 | 不处理；终态只记 error |
| 新连接建立（被踢） | 收 `disconnected_event`，关闭 socket，**不重连** | 只记 warn；进程保持停止状态 |
| 手动 `disconnect()` | 关闭 socket，取消重连定时器，清理 pending | backend stop 调用 |
| 重连耗尽 | emit `WSReconnectExhaustedError` | 只记 error |
| 认证重试耗尽 | emit `WSAuthFailureError` | 只记 error |

结论：dsh-imi 首版**不实现自己的重连循环**。这符合共同说明“重连只做平台 SDK 或
最朴素的策略”。代价是：终态错误后进程不会自愈，需要用户重启；这要写进 README。

### 6.3 stop

- 幂等：重复调用直接返回。
- 先把 `stopped = true`，保证 inbound 回调不再调用 core（handler 开头检查）。
- `client.disconnect()`：SDK 会清理 pending ack、取消重连定时器、关闭 socket。
- `client.removeAllListeners()`（可选，但能确保后续事件不再进来）。
- 队列里未开始的 item 全部 settle `false`；当前 item 也 settle `false`。
- 不碰 DSH 会话/窗口状态。
- 返回后不再调用 `imi_core_input`；未完成 `send` 以 `false` 结束。

## 7. 与 dsh-imi backend 合同逐项映射

| 合同项 | wecom 首版实现 | 备注 |
| --- | --- | --- |
| 三个导出 | `imi_backend_start/stop/send`，`index.mjs` 只导出这三个 | 可另导出常量供测试 |
| 零 DSH import | 只相对 import `../../../src/port.mjs` | 不 import cordis/DSH |
| `start` 校验 logger | 缺失抛 `imi_backend_start: missing context.logger` | 先于配置校验 |
| `start` 配置校验 | 缺 env/非法 allowedUsers/非法 wsUrl/timeout 直接抛 | 不写状态文件 |
| `start` 不阻塞 | 懒加载 SDK + `connect()` 后立即返回 | `ready` 由 `authenticated` 置位 |
| `stop` 幂等 | 是；settle 队列 false；disconnect | 返回后不再调 core |
| `send` 返回 boolean | 成功 ack 为 true；失败/超时/无输出点/未 ready 为 false | 不抛给 core |
| `send` 并发安全 | 内部 FIFO 单消费者；物理顺序 = 调用顺序 | 不是依赖 SDK 的 per-reqId 队列 |
| 分段 | 18000 UTF-8 bytes；无损；代理对/CRLF 不拆；尾行保护 | 与 Telegram 思路一致，按字节 |
| 入站一次气泡一次调用 | text/mixed 提取成一个字符串，只调一次 | 不合并多条消息 |
| 私聊 | 所有文本消息（排除空/媒体） | 单聊不剥 @ |
| 群聊 @ | 平台只投递 @bot；backend 剥前导 `@...` | 没有结构化 mention 列表，必须在 README 写清 |
| allowedUsers | `from.userid` 精确匹配；空 = 不限制 | 过滤在 core 之前 |
| 剔除 @bot | 群聊只剥开头一个 `@\S+` | 合同要求“所有出现”，但 WeCom 无 mention 列表/bot 名；首版只能前导剥离，README 写清限制 |
| 引用拼装 | `body.quote` 文字 → 每行 `> `；空引用省略 | 图片/文件引用省略 |
| 输出点 | 最后一条有效入站：`{ chatId }` | 发送前更新，发送不改变 |
| 输出点不持久化 | 内存变量 | 重启后为空 |
| `outboundQuote` | 首版不提供 | WeCom 主动发送没有引用参数 |
| 核心命令目录 | 不使用 | WeCom 没有输入框补全 UI |
| 日志 | `[dsh-imi:backend:wecom]` + `context.logger` | 不打印 secret/完整帧 |

### 7.1 建议配置

```yaml
config:
  backend: wecom
  botIdEnv: DSH_IMI_WECOM_BOT_ID
  botSecretEnv: DSH_IMI_WECOM_BOT_SECRET
  allowedUsers: []                 # 企业微信 userid 列表；空 = 不限制
  wsUrl: wss://openws.work.weixin.qq.com
  sendTimeoutMs: 30000             # 一条逻辑消息的总 deadline
  maxReconnectAttempts: 10         # 透传 SDK；-1 = 无限
  # 通用配置由 core 读取
  provider: deepseek-official
  model: deepseek-flash
  permissionPreset: workspace-write
```

- 未知键忽略（合同要求）。
- 不需要 `stateFile`：没有 cursor，没有需要持久化的状态。
- 不建议首版暴露 `heartbeatInterval`/`requestTimeout`/`wsOptions`；保持 SDK 默认。
- `allowedUsers` 只接受字符串；数字/对象/空字符串报配置错误。

### 7.2 建议模块落点

```text
backends/wecom/
  src/
    index.mjs        # 三个导出；懒加载 SDK；start/stop/send 装配
    config.mjs       # env、默认值、allowedUsers、wsUrl、timeout 校验
    sdk.mjs          # loadSdk(importModule) 懒加载 @wecom/aibot-node-sdk
    inbound.mjs      # frame 归一化、过滤、@ 剔除、引用拼装
    segment.mjs      # UTF-8 字节无损分段
    runtime.mjs      # WSClient 生命周期、ready、输出点、FIFO 发送队列
  tests/
    config.test.mjs
    inbound.test.mjs
    segment.test.mjs
    runtime.test.mjs
    index.test.mjs
```

- 不需要 `state.mjs`；内存去重 Set/数组即可。
- `index.mjs` 负责真实默认实现（`loadSdk`、`createClient`、`imi_core_input`）；
  runtime 通过参数注入，测试用 fake。
- 与 Telegram 的差异：没有长轮询 cursor、没有 state 文件、没有 per-chat 限流预算；
  多了 SDK 的 connect/authenticated/reconnect 事件。

测试接缝（对应共同说明“无网络、无 SDK 安装、不绑全局 core port”）：

- `loadSdk` 注入 fake，返回 `{ WSClient: FakeClient, WSAuthFailureError, WSReconnectExhaustedError }`；
  测试不 import 真 SDK。
- `createClient` 注入；`FakeClient` 继承 `EventEmitter`，`connect()` 用 `queueMicrotask`
  触发 `authenticated`，`sendMessage` 返回可控的 deferred Promise，`disconnect()` 拒绝 pending。
- runtime 通过参数注入 `sendInput`，测试直接收集字符串；不要在测试里 import
  `src/port.mjs` 或绑定全局 core。
- 用 fake frame 覆盖 text/mixed、@ 剔除、引用、allowedUsers、空正文、事件帧；
  用 deferred send 覆盖并发顺序、分片连续、失败/超时/stop。

### 7.3 需要 lead 集成的事项（实现子agent不要改根文件）

1. 根 `package.json` 的 `dependencies` 增加
   `"@wecom/aibot-node-sdk": "1.0.7"`。
2. `src/backends.mjs` 的 `BACKENDS` 增加：
   `wecom: new URL('../backends/wecom/src/index.mjs', import.meta.url)`。
3. 确认 `files` 的 `backends/*/src` 已覆盖新目录（当前已覆盖，不需改）。
4. 文档索引/根 README 的 backend 列表由 lead 统一补。
5. 测试命令：`node --test backends/wecom/tests/*.test.mjs`。

## 8. 首版明确不做

- 图片、文件、语音、视频、贴纸、富文本卡片、模板卡片、按钮、投票。
- 流式回复（`replyStream`）、消息编辑、消息更新、欢迎语、反馈事件。
- 出站引用（`outboundQuote`）；WeCom 主动发送没有引用参数。
- 多 bot 管理、二维码登录、credential store、bot 列表、运行态页面。
- 会话/命令/审批/问卷语义；这些仍由 core 负责。
- 线程/话题面板；WeCom 没有 Telegram forum topic 的对应物。
- 媒体引用（引用图片/文件）→ 首版省略引用块，只送正文。
- 语音识别文本（`voice.content`）→ 可作为后续一行代码扩展，首版不做。
- 客户端限流、发送重试、发送预算、消息持久化、断线补发。
- Markdown 转义/转换；正文原样作为 markdown 发送。
- 输入联想/补全（没有输入框 UI）。
- 多账号、多 backend、多实例。

## 9. 风险、未决问题、真机联调前置条件

### 9.1 风险

1. **`sendMessage` 的 `msgtype:'text'` 未证实。** SDK 1.0.7 类型和 README 只声明
   markdown/template_card/media；首版必须用 markdown。若真机验证 text 可用，
   也只能作为后续优化，不能先写进实现。
2. **群聊 @ 依赖平台投递行为。** 如果企业微信后续允许“接收群内全部消息”，
   当前“投递即 @”的假设会失效；而帧里没有 mention 列表，无法可靠区分。
   这是平台能力风险，不是代码能完全兜底的。
3. **前导 mention 的剥离是启发式。** `@\S+` 假定机器人名不含空格、mention 在开头。
   名字含空格或 mention 在中间时，正文可能残留 `@...`。
4. **主动 markdown 的精确字节上限未在 1.0.7 文档中写明。** 18000 bytes 是参考实现
   的预算；平台实际阈值可能更高或更低。超限时的报错/截断行为要真机确认。
5. **被踢下线不会自愈。** 同一 bot 被另一个进程连接后，本进程收
   `disconnected_event`，SDK 不重连；dsh-imi 首版也不重启。表现为“突然不再回复”。
   README 必须写“一个 bot 只能部署一个进程”。
6. **终态认证/重连错误不会自愈。** SDK 重试耗尽后只 emit error；需要用户重启。
   这是“异常从简”的取舍，但对运维不友好，需在日志里给出明确原因码。
7. **断线期间的消息可能丢失。** 长连接没有 cursor/补拉；重连后平台是否补推未验证。
   首版接受这个限制。
8. **markdown 渲染副作用。** 正文里的 `*`、`#`、反引号、链接语法会被客户端渲染；
   不影响字符完整性，但显示可能和纯文本预期不同。
9. **限流。** 没有客户端预算；平台若返回 `45009`，首版直接 false。多工具回合可能
   连续发多条，用户会看到失败气泡。
10. **SDK 依赖未安装。** 当前仓库没有 node_modules；测试必须 fake。真实运行前
    lead 要加依赖并安装。
11. **代理。** SDK 用 `ws` 建连，不保证自动读取 `HTTP_PROXY`/`HTTPS_PROXY`；
    内网/代理环境可能需要额外配置，首版不内建代理。
12. **私有部署。** `wsUrl` 可覆盖，但自签证书需要 `wsOptions.ca` 或
    `NODE_EXTRA_CA_CERTS`；首版不暴露 `wsOptions`，文档要说明。
13. **群聊主动发送的时效未验证。** 参考实现用 `sendMessage(chatid, ...)` 向群聊主动
    发送，但 dsh-im 的即时回复主要走 `replyStream`（透传回调 `req_id`）。dsh-imi 的
    输出点模型全部是延后主动发送，必须真机确认：长 turn 结束后、距最后一次 @bot
    很久时，`aibot_send_msg` 是否仍能送达群聊。

### 9.2 未决问题

1. 智能机器人主动发送是否支持 `{ msgtype:'text', text:{ content } }`？
   若支持，是否应优先用它以避免 markdown 渲染副作用？
2. 主动 markdown 的单条上限到底是 20480 bytes、18000 bytes 还是其他值？
   超限时是报错还是截断？
3. 群聊是否**绝对**只投递 @bot 消息？有没有“接收全部群消息”的管理端开关？
   `@all`、回复 bot 但不 @、@ 其他机器人时是否会投递？
4. 群聊 mention 的文本格式：是否总是 `@机器人名 ` 前缀？机器人名能含空格吗？
   mention 能出现在正文中间吗？
5. `chatid` 是否跨会话稳定？群解散/重建后是否复用？
6. 平台是否会重推同一 `msgid`（需要内存去重），断线重连后是否会补推？
7. 外部联系人/外部群的 `from.userid` 形态是什么？`allowedUsers` 是否够用？
8. `45009`/`48002` 是否适用于 `aibot_send_msg` 的 ack？还有哪些常见 errcode？
9. 同一 bot 多进程被踢后，旧进程是否应该自动重连（会再次互踢），
   还是只提示用户？首版选后者。
10. 引用 `voice` 的 `voice.content` 是否总是有值？首版忽略 voice，是否要改为支持？
11. 发送 ack 成功是否等于用户已收到？是否需要额外回执/已读？首版按 ack 成功 = 已发送。
12. 群聊主动 `sendMessage(chatid, ...)` 是否有额外时效/会话活跃要求？例如必须在最近
    一次 @bot 之后、或依赖 `response_url` 的时间窗口；长 turn 结束后是否仍可主动发送？
13. 私有部署的 `wsUrl` 和 TLS CA 如何配置最简？

### 9.3 真机联调前置条件

- 企业微信管理后台已创建智能机器人，拿到 `botId` 和 `secret`；测试账号被允许使用该机器人。
- 运行环境 Node >= 22，能访问 `openws.work.weixin.qq.com:443`；已安装
  `@wecom/aibot-node-sdk@1.0.7`。
- 私聊：测试账号与机器人单聊，发 text、mixed（文字+图片）、引用文字消息。
- 群聊：把机器人拉进测试群，分别测试 @bot 和非 @ 消息，确认非 @ 不投递。
- 长文本：>18000 bytes、超长单行、中文、emoji、CRLF、代码块、footer 结尾。
- 并发：连续/并发调用 send，确认物理顺序、分片连续、无插队。
- 断线：断网/杀连接，观察 `disconnected`/`reconnecting`/`authenticated` 和 ready；
  确认重连后能继续收发。
- 被踢：用同一 bot 再起一个客户端，确认旧进程收到 `disconnected_event` 且不重连；
  记录日志表现。
- 错误：错误 chatId、无权限群、超长消息，记录 ack errcode 和错误行为。
- 停止：进程退出/`stop` 后确认不再调用 core，未完成 send 返回 false。
- 凭据：确认日志/错误/配置文件中没有 secret；`ps`/环境变量泄漏风险由部署方负责。

## 10. 证据

### 10.1 参考实现（dsh-im，只读）

| 文件 | 关键位置 | 用途 |
| --- | --- | --- |
| `src/channels/wecom/wecom-runtime.mjs` | `:121-126` | `new WSClient({ botId, secret, logger, maxReconnectAttempts })` |
| 同上 | `:188-194` | 注册 `authenticated`/`disconnected`/`reconnecting`/`error`/`message` |
| 同上 | `:197-207` | `client.connect()` + 等待 authenticated/超时 |
| 同上 | `:244-247` | 主动发送 markdown payload |
| 同上 | `:276-283` | markdown 按 6000 字符 / 18000 bytes 预算分段 |
| 同上 | `:288-301` | stop：disconnect + removeAllListeners |
| `src/channels/wecom/wecom-bridge.mjs` | `:128` | `MAX_REPLY_BYTES = 18_000` |
| 同上 | `:145-159` | text/voice/mixed 文字提取 |
| 同上 | `:161-169` | 群聊前导 `@...` 剔除 |
| 同上 | `:212-223` | quote → ReplyReference |
| 同上 | `:483-502` | `splitUtf8` 按字节分段 |
| 同上 | `:1035-1046` | accept：msgid/from.userid/chattype/chatid 校验；群聊不检查 @ |
| 同上 | `:1404-1421` | `#sendActive`：逐 chunk `sendMessage(markdown)` |
| `src/channels/wecom/config-store.mjs` | `:23-31`、`:40-55` | 扫码 botId/secret ref、本地只存 hash 身份 |
| `src/channels/wecom/qr-auth.mjs` | `:1-4`、`:78-94` | 官方二维码 endpoint、`bot_info.botid/secret` |
| `src/channels/wecom/wecom-controller.mjs` | `:20-33`、`:110-170` | kick loop/short-lived 连接/重启退避 |
| `src/channels/wecom/send-error.mjs` | `:7-18` | errcode 45009/48002 映射 |
| `test/channels/wecom/runtime.test.mjs` | `:21-23`、`:38-64` | FakeClient.sendMessage、markdown/18000 bytes |
| `test/channels/wecom/bridge.test.mjs` | `:599-620`、`:2310-2350`、`:2825-2840` | 群聊正文 `@机器人 ...`、群聊交互 |
| `package.json` | `:119` | `@wecom/aibot-node-sdk: 1.0.7` |
| `docs/企业微信自建应用接入.md` | `:3`、`:9-13` | 长连接 vs 自建应用；公网回调前提 |
| `docs/方案/渠道原生能力建设方案.md` | `:674`、`:787`、`:1283` | 依赖快照；quote 未进 Prompt；SDK 链接 |
| `docs/方案/Issue-339-会话双向同步11渠道Markdown渲染方案.md` | `:302` | 企业微信机器人 6000 字符 / 18000 bytes 预算 |

### 10.2 SDK / 官方上游（`@wecom/aibot-node-sdk@1.0.7`）

- 仓库：`https://github.com/WecomTeam/aibot-node-sdk`
- npm：`https://www.npmjs.com/package/@wecom/aibot-node-sdk/v/1.0.7`
  - 连接地址、认证、心跳、重连、事件表、`WsCmd`、`WsFrame`/`BaseMessage`、`sendMessage`。
- `src/types/message.ts`
  - `BaseMessage`：`msgid`、`aibotid`、`chatid?`、`chattype`、`from.userid`、`msgtype`、`quote?`。
  - `QuoteContent`：`text/image/mixed/voice/file`。
- `src/types/config.ts`
  - `WSClientOptions`：`botId`、`secret`、`reconnectInterval`、`maxReconnectAttempts`、
    `maxAuthFailureAttempts`、`heartbeatInterval`、`requestTimeout`、`wsUrl`、`wsOptions`。
- `src/ws.ts`
  - `DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com'`。
  - `sendAuth()`：`{ cmd: 'aibot_subscribe', body: { bot_id, secret } }`。
  - `scheduleReconnect()`：1s→30s 指数退避，默认 10 次；认证失败单独 5 次。
  - `replyAckTimeout = 5000`；`sendReply`/`handleReplyAck`/`clearPendingMessages`。
  - `disconnected_event`：服务端因新连接踢旧连接，设置 `isManualClose = true`，不重连。
- `src/client.ts`
  - `sendMessage(chatid, body)` → `sendReply(reqId, { chatid, ...body }, WsCmd.SEND_MSG)`。
  - `SendMsgBody = SendMarkdownMsgBody | SendTemplateCardMsgBody | SendMediaMsgBody`（无 text）。
- `src/types/api.ts`
  - `StreamReplyBody.stream.content` 注释：UTF-8，最长 20480 字节。
  - `WelcomeTextReplyBody` 才有 `msgtype: 'text'`。

> 说明：npm 1.0.7 的 `gitHead` 未在公开仓库保留；以上 `src/*` 引用对应公开 main 分支，
> 其 `WSClientOptions`/`SendMsgBody`/`WsFrame` 与 1.0.7 `dist/index.d.ts` 一致。
> 实现时以安装后的 1.0.7 类型为准。

### 10.3 dsh-imi 合同与模板

| 文件 | 关键位置 | 用途 |
| --- | --- | --- |
| `docs/design/backend-contract.md` | §1、§3、§4、§5、§6、§10 | 三个导出、过滤、引用、输出点、发送、日志 |
| `docs/design/architecture.md` | §2、§3、§4 | 单进程单 bot、职责边界 |
| `backends/telegram/src/index.mjs` | `:15-41` | 三导出、start 校验、stop 置空 |
| `backends/telegram/src/config.mjs` | `:103-141` | env/默认值/白名单校验风格 |
| `backends/telegram/src/runtime.mjs` | `:160-186` | 输出点先更新再调 core |
| 同上 | `:316-364` | FIFO 单消费者、分段连续、settle |
| 同上 | `:366-400` | stop：abort/清队列/flush |
| 同上 | `:460-490` | send 入队、deadline、返回 Promise |
| `backends/telegram/src/inbound.mjs` | `:155-168` | 引用块 `> ` 拼装 |
| `backends/telegram/src/segment.mjs` | `:12-47` | 无损分段、尾行保护、代理对/CRLF |
| `backends/feishu/src/sdk.mjs` | `:11-23` | 懒加载 SDK 的写法 |
| `backends/feishu/src/runtime.mjs` | `:200-300` | SDK WS 生命周期/connect 等待 |
| `src/port.mjs` | 全文 | `imi_core_input` 行为 |

### 10.4 参考实现 vs dsh-imi 取舍

| 事实 | 参考实现 | dsh-imi 首版 |
| --- | --- | --- |
| 连接模式 | 智能机器人 WS | 同 |
| 凭据存储 | QR + DSH credential store + hash 身份 | 只用 env，原始 botId/secret |
| 多 bot | 支持（config store + 多 runtime） | 不支持；一进程一 bot |
| 入站 @ 判定 | 不判定，依赖平台投递；剥前导 `@` | 同；README 写清平台假设 |
| 引用进 Prompt | 采集 ReplyReference，但方案记录“尚未进入 Prompt” | 必须拼 `> ` 块进正文 |
| 媒体 | 图片/文件/语音/Mixed 完整处理 | 只取 text/mixed 文字 |
| 流式/卡片 | 有 | 不做 |
| 出站格式 | markdown | markdown（不用 text） |
| 分段 | `splitUtf8` 会 trim，18000 bytes | 无损、不 trim，18000 bytes |
| 状态 | 会话/seen/媒体缓存，落盘 | 无落盘；仅内存 seen |
| 限流/重试 | 无 per-chat 预算；有上层 supervisor 重启 | 无重试；SDK 重连；终态不自动恢复 |
| 错误归一化 | 45009/48002 等映射 | 只记录 code，返回 false |
