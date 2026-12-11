# Slack backend 调研分析

> 本文是 `backends/slack` 的第 1 阶段调研，只回答“Slack 怎么接、哪些字段可用、首版怎么取舍”。
> 不写实现，不写会话/命令/审批语义；这些由 dsh-imi core 负责。
>
> - 参考实现：`xmanrui/dsh-im` @ `9642128`（2026-12-08），
>   `src/channels/slack/{slack-runtime,slack-api,config-store,manifest}.mjs` 与
>   `test/channels/slack/*`。本文只记录协议事实与取舍，不复制其多 bot、持久化、
>   streaming、文件、卡片业务层。
> - 共同说明：`/tmp/imi-backend-brief.md`；合同：`docs/design/backend-contract.md`；
>   模板：`backends/telegram`。
> - 证据标记：**[官方]** = Slack 官方文档；**[参考]** = dsh-im 参考实现已有行为；
>   **[建议]** = dsh-imi 首版取舍（实现子 agent 可在此基础上再评审）。
> - 官方文档：
>   - Socket Mode：<https://docs.slack.dev/apis/events-api/using-socket-mode/>
>   - Events API（3 秒 ack、`event_callback` 结构）：<https://docs.slack.dev/apis/events-api/>
>   - `chat.postMessage`：<https://docs.slack.dev/reference/methods/chat.postMessage/>
>   - `apps.connections.open`：<https://docs.slack.dev/reference/methods/apps.connections.open/>
>   - `auth.test`：<https://docs.slack.dev/reference/methods/auth.test/>
>   - `message.im`：<https://docs.slack.dev/reference/events/message.im/>
>   - `app_mention`：<https://docs.slack.dev/reference/events/app_mention/>

## 0. 结论摘要

```text
protocolMode: socket-mode
接入方式:     直连 Slack Web API（HTTPS）+ Socket Mode（WSS），不引入 Slack SDK
入站:         message（channel_type=im，私聊）+ app_mention（频道/私聊群 @bot）
出站:         chat.postMessage（channel + text + thread_ts）
凭据:         Bot Token xoxb-（env）+ App Token xapp-（env）
输出点:       { channelId, threadTs }
去重:         event_id 内存 LRU（不落盘）
分段:         4000 UTF-16 单元无损分段（官方推荐值；硬上限 40000）
首版不做:      streaming、Block Kit、文件/图片、交互回调、引用块、多连接、持久化
```

- **[建议]** Slack 首版与 Telegram backend 的形态几乎一一对应：WebSocket 事件循环 ≈
  长轮询循环，`chat.postMessage` ≈ `sendMessage`，`thread_ts` ≈ `message_thread_id`。
  因此 `index/config/runtime/inbound/segment/api` 的模块划分直接沿用 Telegram 模板，
  只把传输层换成 Socket Mode。
- **[建议]** 首版只订阅 `app_mention` 与 `message.im` 两个 bot event：私聊覆盖 DM，
  频道/私有频道 @ 覆盖群场景；不订阅 `message.channels/groups`，避免接收全频道消息、
  也避免多申请 history scopes。

## 1. 接入模式：Socket Mode + Web API

### 1.1 为什么选 Socket Mode

- **[官方]** Socket Mode 让 app 通过 WebSocket 接收 Events API 事件和交互 payload，
  不需要公网 HTTP Request URL、HTTPS 证书、challenge/验签或反向代理。
- **[官方]** WSS URL 不是静态的，运行时用 `apps.connections.open`（app-level token）生成，
  并会定期刷新；连接后 Slack 先发 `hello`。
- **[参考]** 参考实现的 `SlackRuntime` 就是 `apps.connections.open` →
  `new WebSocket(url)` → 等 `hello` → 收 `events_api` envelope，见
  `slack-runtime.mjs:661-762`。
- 首版只需要 **一个 bot、一个进程、一个连接**；不需要 Slack 的多连接（最多 10 条）能力，
  **[官方]** 多连接时 payload 可能落到任意一条连接，单进程用一条最简单。

### 1.2 为什么不需要 SDK

- **[建议]** 首版只用到 3 个 Web API 方法：
  `auth.test`（启动鉴权/取 bot user id）、`apps.connections.open`（取 WSS URL）、
  `chat.postMessage`（发送）。加 Socket Mode 协议本身（hello/ack/disconnect）总共只有
  几百行逻辑，不需要 `@slack/bolt`、`@slack/socket-mode`、`@slack/web-api`。
- **[建议]** 当前环境没有 `node_modules`，共同说明禁止 `npm install`；引入 SDK 会要求
  lead 改根 `package.json` 的 dependencies，并让测试无法在无网络、无安装的环境下运行。
  用 Node 内置 `fetch` / `WebSocket` 可注入 fake，测试零依赖。
- **[官方] + [参考]** Slack 官方文档明确允许“自己实现 Socket Mode 协议”，并给出了
  `apps.connections.open` + WebSocket + `hello` + `envelope_id` ack 的最小流程；
  参考实现也是直接 HTTP/WebSocket（`docs/方案/渠道原生能力建设方案.md:674` 记录
  “Slack、Telegram 和 Discord 为项目内直接调用 HTTP/WebSocket API”），并在生产使用。
- 代价：重连、ack、JSON 解析要自己写。首版这几件事都很小，且 Telegram/参考实现已有
  可直接照搬的形态。

### 1.3 WebSocket / fetch 可用性

- **[建议]** 根 `package.json` 声明 `"engines": { "node": ">=22" }`；本机实测
  Node `v24.22.2`，`typeof WebSocket === 'function'`、`typeof fetch === 'function'`，
  无需 `undici`/`ws` 依赖。
- Node 内置 WebSocket 是 WHATWG 风格：
  - `addEventListener('message' | 'close' | 'error', ...)`，没有 Node 风格的 `.on()`；
  - 文本帧的 `event.data` 是字符串（二进制时是 Blob/ArrayBuffer，Slack 只用文本帧）；
  - `socket.readyState === 1` 表示 OPEN，`socket.close(code, reason)` 关闭。
- **[参考]** 参考实现为了兼容 `ws` 库和测试 fake，封装了
  `addSocketListener`（同时支持 `addEventListener` 与 `.on`）和 `eventData`
  （string / Buffer / ArrayBuffer），见 `slack-runtime.mjs:17-32`。**[建议]** 首版
  仍保留这两个小函数：真实运行用 WHATWG API，单测用最简 fake 即可。
- **[建议]** 首版不内建代理；Node 内置 fetch/WebSocket 的代理行为取决于 Node 版本与
  环境变量（与 Telegram backend 的说明一致）。

## 2. 凭据与 Slack App 配置

### 2.1 两个 token 的角色

| token | 前缀 | 用途 | 权限来源 |
|---|---|---|---|
| Bot Token | `xoxb-` | `auth.test`、`chat.postMessage` | OAuth bot scopes，安装 app 时授予 |
| App Token | `xapp-` | `apps.connections.open`（生成 WSS URL） | app-level token，需 `connections:write` |

- **[官方]** `auth.test` 用 bot token 返回 `team_id`、`user_id`（bot user id，示例为
  `W23456789`，不一定是 `U` 开头）、`bot_id`、`user`、`team`；无 scope 要求。
- **[官方]** `apps.connections.open` 必须把 app-level token 放在 `Authorization` 头，
  放 POST 参数会报错；返回 `{ ok: true, url: "wss://…" }`。
- **[参考]** 参考实现用正则校验两个 token 形状：bot `^xoxb-[A-Za-z0-9-]{16,}$`、
  app `^xapp-[A-Za-z0-9-]{16,}$`（`slack-api.mjs:196-204`），并在
  `inspectSlackCredentials` 里并行调用 `auth.test` + `apps.connections.open`，
  要求 `team_id/user_id/bot_id` 齐全、URL 必须是 `wss:`（`slack-api.mjs:578-612`）。
- **[建议]** 沿用同样的形状校验和身份检查；token 缺失/形状错误在 `start` 直接抛，
  错误信息只写环境变量名，不回显 token。Slack token 格式未来可能变化，这是低风险项
  （见 §10 风险 8）。

### 2.2 App 创建与配置步骤

1. 在 <https://api.slack.com/apps?new_app=1> 新建 app（可从 manifest 导入，见 §2.4）；
2. 配置 **Bot User**（`features.bot_user`），否则无法接收 `app_mention` / 无法发消息；
3. 打开 **Socket Mode**；
4. 在 **Basic Information → App-level tokens** 生成 app-level token，scope 选
   `connections:write`，得到 `xapp-…`；
5. 在 **OAuth & Permissions** 配置 bot scopes（§2.3）；
6. 在 **Event Subscriptions** 订阅 bot events：`app_mention`、`message.im`（§2.3）；
7. **Install App** 到 workspace，得到 bot token `xoxb-…`；
8. 把 bot 邀请进测试频道；私聊则在 Slack 的 Apps 里打开 bot 的 Messages 标签。

- **[官方]** Socket Mode app 不能上架 Slack Marketplace，内部使用没问题。
- **[官方]** 打开 Socket Mode 后事件只走 WebSocket，不再走 HTTP；切换开关时可能丢事件，
  需先连上连接再切。
- **[建议]** 首版不实现 OAuth 安装流程、不多 workspace、不做 token rotation；一个进程
  只服务一个 workspace 的 bot。

### 2.3 最小 scopes 与事件订阅

| scope | 类型 | 用途 | 首版 |
|---|---|---|---|
| `app_mentions:read` | bot scope | 接收 `app_mention` 事件 | 必需 |
| `chat:write` | bot scope | `chat.postMessage` 发消息 | 必需 |
| `im:history` | bot scope | 接收 `message.im`（DM）事件 | 必需 |
| `connections:write` | app-level scope | `apps.connections.open` 生成 WSS URL | 必需 |
| `channels:history` / `groups:history` | bot scope | 读取 thread 根消息做引用 | 首版不用 |
| `files:read` / `files:write` | bot scope | 文件/图片收发 | 不做 |
| `reactions:write` | bot scope | 表情回应 | 不做 |
| `chat:write.public` | bot scope | 向 bot 未加入的公开频道发消息 | 不需要（必须邀请 bot） |

| bot event | 说明 | 首版 |
|---|---|---|
| `app_mention` | 频道/私有频道里用户真正 `@bot` 的消息（DM 不会走这个事件） | 订阅 |
| `message.im` | 私聊 bot 的消息 | 订阅 |
| `message.channels` / `message.groups` / `message.mpim` | 频道/私有群/群 DM 的全部消息 | 不订阅 |

- **[官方]** `message.im` 需要 `im:history`；它的事件示例中 `event.channel_type` 为
  `"im"`，并说明“用 `channel_type` 区分 DM”。
- **[官方]** `app_mention` 需要 `app_mentions.read`（manifest 写法 `app_mentions:read`）；
  它“只投递提及 bot 的消息”，DM 不通过 `app_mention` 投递（必须订阅 `message.im`）。
- **[官方]** `app_mention` 的 `event` 没有 `channel_type`，只有 `channel`/`user`/`text`/`ts`/
  `event_ts`（在 thread 里可能带 `thread_ts`）；不要依赖 `channel_type` 判断群聊。
- **[建议]** 只订阅上面两个事件，可以避免接收整个 workspace 的频道消息，也避免申请
  `channels:history` / `groups:history`；代价是“不 @ 的频道消息”永远收不到，这是首版
  明确定位（合同 §3 要求群里只放行真正 @bot）。
- **[建议]** 改 scope 或事件订阅后必须重新安装 app；安装后 token 可能变化，需更新环境变量。
  真机联调时先核对 `x-oauth-scopes` 响应头或 app 配置页。

### 2.4 最小 manifest 参考

**[建议]** 首版可用下面这份 manifest 创建 app（比参考实现的 manifest 少 files/reactions/
`channels:history` 等项；参考版见 `manifest.mjs:1-38`）：

```yaml
_metadata:
  major_version: 1
display_information:
  name: DeepSeek Harness
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: DeepSeek Harness
    always_online: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - im:history
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

- app-level token 不在 manifest 里生成，仍需在 UI 创建（scope `connections:write`）。
- **[建议]** `token_rotation_enabled: false`：首版不实现 refresh token 流程；若 workspace
  强制 rotation，token 过期后只能手工更新环境变量（见 §10 风险 8）。

### 2.5 环境变量与配置建议

| 配置键 | 默认值 | 说明 |
|---|---|---|
| `backend` | — | core 选择键；值 `slack`（由 lead 注册） |
| `botTokenEnv` | `DSH_IMI_SLACK_BOT_TOKEN` | 读取 Bot Token 的环境变量名 |
| `appTokenEnv` | `DSH_IMI_SLACK_APP_TOKEN` | 读取 App Token 的环境变量名 |
| `allowedUsers` | `[]` | Slack member ID 白名单（`U…`/`W…`）；空 = 不限制 |
| `sendTimeoutMs` | `30000` | 一条逻辑消息从入队到完成的总预算 |
| `connectTimeoutMs` | `15000` | 启动等 `hello` 的上限（10–30s 合理） |

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: slack
    botTokenEnv: DSH_IMI_SLACK_BOT_TOKEN
    appTokenEnv: DSH_IMI_SLACK_APP_TOKEN
    allowedUsers: []
    sendTimeoutMs: 30000
    connectTimeoutMs: 15000
    provider: deepseek-official
    model: deepseek-flash
```

- **[建议]** 不需要 `stateFile`：Socket Mode 没有 cursor，去重只放内存；输出点也不持久化
  （合同 §5）。不需要 `sendLimitPerMinute`：Slack 的 1 条/秒/频道限流用 429 重试处理
  更简单（§6.4）。不需要 `baseUrl`：官方 API 固定；测试注入 `fetchImpl` 即可。
- **[建议]** `allowedUsers` 用 Slack **member ID**（事件里的 `event.user`），不用 username；
  username 可改且事件里本来就没有 username。配置校验接受 `/^[A-Z][A-Z0-9]{4,}$/i`
  形式的 ID，非法值直接抛，避免“白名单永远不匹配”的静默故障。
- 未知键忽略（合同 §7）；backend 只读自己的键。

## 3. Socket Mode 协议

### 3.1 获取 WSS URL

```http
POST https://slack.com/api/apps.connections.open
Authorization: Bearer xapp-...
Content-Type: application/x-www-form-urlencoded
```

```json
{ "ok": true, "url": "wss://wss-primary.slack.com/link/?ticket=..." }
```

- **[官方]** 必须用 app-level token 的 `Authorization: Bearer`，不能用 POST 参数；
  URL 是临时票据，定期刷新，不能长期复用。
- **[参考]** 参考实现把 URL 再校验一次 `wss:` 协议才连接（`slack-runtime.mjs:34-38`）。
  **[建议]** 保留该校验，拒绝非 `wss:` URL。

### 3.2 连接与 `hello`

连接 WSS 后 Slack 先发：

```json
{
  "type": "hello",
  "connection_info": { "app_id": "A12345678" },
  "num_connections": 1,
  "debug_info": { "approximate_connection_time": 3600 }
}
```

- **[官方]** `hello` 表示连接建立；`approximate_connection_time`（秒）可用来估计这条连接
  还能活多久，Slack 会周期刷新连接。
- **[参考]** 参考实现把 `hello` 当作 ready：记录 `connection_info.app_id`、清空重连计数、
  resolve 启动 Promise（`slack-runtime.mjs:674-701`）。**[建议]** 首版同样以 `hello`
  为就绪信号；启动时最多等 `connectTimeoutMs`。

### 3.3 envelope 与 ack

事件 envelope：

```json
{
  "envelope_id": "dbdd0ef3-...",
  "type": "events_api",
  "accepts_response_payload": false,
  "payload": { "type": "event_callback", "event_id": "Ev123", "event": { "...": "..." } }
}
```

ack（**只回 `envelope_id`**）：

```json
{ "envelope_id": "dbdd0ef3-..." }
```

- **[官方]** 每条事件都必须 ack；Socket Mode 走已认证的 WSS，不需要像 HTTP Events API
  那样验签。**3 秒内**不 ack 会被视为投递失败并重试（Events API 最多重试 3 次，指数退避）；
  所以先 ack、再处理。
- **[参考]** 参考实现收到任意带 `envelope_id` 的 packet 都先 ack（含 `interactive` 等
  非事件 payload），然后再判断 `type === 'events_api'`（`slack-runtime.mjs:703-711`）。
  **[建议]** 沿用“有 envelope_id 就先 ack”的顺序；ack 发送本身包在 try/catch 里，
  socket 非 OPEN 时跳过。
- ack 是同步动作，不要 await 业务处理；`imi_core_input` 的调用放在 ack 之后。

### 3.4 `disconnect` 与重连

```json
{ "type": "disconnect", "reason": "warning", "debug_info": { "host": "wss-111.slack.com" } }
```

- **[官方]** 连接会周期性刷新，可能先收到 `reason: "warning"`（约 10 秒后断开），
  也可能直接收到 `reason: "refresh_requested"`；关闭 Socket Mode 时是
  `reason: "link_disabled"`。无论是否收到 `disconnect`，都必须处理连接关闭。
- **[参考]** 参考实现：收到 `disconnect` 用 code 4000 主动关闭；close 事件里若不是
  stop 状态就调度重连；重连延迟 `[1s, 3s, 5s, 10s, 30s]` 封顶，成功后重置计数
  （`slack-runtime.mjs:10`、`707-710`、`735-753`、`764-777`）。
- **[建议]** 首版照搬这个最小策略：
  - `disconnect` → `socket.close(4000, reason)`；
  - `close`（非 stop）→ 指数退避重连，每次重新 `apps.connections.open` 拿新 URL；
  - 重连成功（`hello`）→ 重置退避；
  - `stop` → 不再重连，close code 1000。
- **[建议]** 不做“按 `approximate_connection_time` 主动换连接”、不做多连接预热、
  不做事件补拉；Slack 通常会先发 `disconnect` 再断开，但**不能依赖**它（官方说明
  即使没有 warning 也会收到 `refresh_requested`，也可能直接 close）；close 一律重连，
  漏掉的事件接受 Slack 的重试/去重兜底。
- **[官方]** 一个 app 最多 10 条连接；payload 可能落到任意连接。首版只用一条，
  进程重启/重连期间旧 URL 直接丢弃。

### 3.5 `event_callback` 结构

```json
{
  "type": "event_callback",
  "team_id": "T123ABC456",
  "api_app_id": "A123ABC456",
  "event": {
    "type": "message",
    "channel": "D123ABC456",
    "user": "U123ABC456",
    "text": "hello",
    "ts": "1515449522.000016",
    "event_ts": "1515449522.000016",
    "channel_type": "im"
  },
  "event_id": "Ev123ABC456",
  "event_time": 1515449522,
  "event_context": "EC123ABC456",
  "authorizations": [{ "team_id": "T123ABC456", "user_id": "U123ABC456", "is_bot": false }],
  "is_ext_shared_channel": false,
  "context_team_id": "T123ABC456",
  "context_enterprise_id": null
}
```

- **[官方]** `event_id` 全局唯一，是去重键；`event_context` 只在需要查授权列表时使用；
  `authorizations` 是安装可见性，不是消息发送者。
- **[建议]** 用 `payload.event_id` 去重，不用 `event.ts`（同一条消息可能因重试/编辑多次
  投递；编辑事件我们本来也忽略）。
- **[建议]** 可选加两个防御校验：`payload.api_app_id === hello.connection_info.app_id`、
  `payload.team_id === auth.test.team_id`；不匹配直接忽略（多 workspace/串事件保护）。
  参考实现只校验了 `api_app_id`（`slack-runtime.mjs:712-713`）。

## 4. 入站

### 4.1 两类有效事件

| 场景 | 事件 | 判定字段 |
|---|---|---|
| 私聊 bot | `event.type === 'message'` | `event.channel_type === 'im'` |
| 频道/私有频道真正 @bot | `event.type === 'app_mention'` | 事件类型本身即平台 mention 元数据 |

- **[官方]** DM 事件不是 `app_mention`，必须订阅 `message.im`；`app_mention` 只投递真正
  提及 bot 的消息。二者不重叠，因此不会同一条用户消息进 core 两次。
- **[建议]** `app_mention` 不再从 `text` 里二次判断“是否真的 @了 bot”：事件类型就是
  Slack 的 mention 事实；`text` 里的 `<@BOTID>` 只用于剔除。若 `text` 意外不含
  `<@BOTID>`，仍按 addressed 处理（参考实现的 `addressed: direct || mentioned`，
  `slack-runtime.mjs:197`）。
- **[建议]** 不把 `message` + `channel_type in (channel/group)` 当输入（即使误收到）：
  首版只认上述两类，防止未来订阅变化导致全频道消息灌入。

### 4.2 过滤优先级（归一化函数）

1. 不是 `event_callback`、缺 `event_id`/`event.channel`/`event.user`/`event.ts` → 丢弃；
   **[参考]** 参考实现同样要求这五个字段（`slack-runtime.mjs:170`）。
2. `event.type` 既不是 `message` 也不是 `app_mention` → 丢弃；`app_mention` 直接继续，
   `message` 只有 `channel_type === 'im'`（DM）才继续，其它 `channel_type` 丢弃。
3. `event.subtype` 存在且不是 `file_share` → 丢弃；`event.bot_id` 或 `event.app_id` → 丢弃。
   **[参考]** `slack-runtime.mjs:175`。系统事件（`channel_join`、`message_changed`、
   `message_deleted`、`thread_broadcast`、`bot_message` 等）都通过 subtype 过滤掉。
4. `event.user === botUserId` → 丢弃（防自回环；参考实现只标记 `senderIsBot`，
   `slack-runtime.mjs:181`，**[建议]** 在 backend 入口直接过滤）。
5. `allowedUsers` 非空且 `event.user` 不在白名单 → 记录并丢弃（过滤在调用 core 之前）。
6. 正文清洗（§4.4）后为空 → 丢弃。
7. 通过：更新输出点，`void imi_core_input(text)`。

- **[建议]** 允许 `subtype === 'file_share'` 但只取 `text`：Slack 用户发文件时可以带一句
  说明，符合合同“文字 + 附件只送文字”；`text` 为空则丢弃。纯 `file_share` 不下载文件。
- **[建议]** `event.user` 是 Slack member ID，用作 sender id、白名单和日志（日志只记录
  id，不记录正文）。
- **不是 addressed 的频道消息**：首版根本不订阅 `message.channels/groups`，所以收不到；
  这是“只做 DM + 真 @”的简化，不需要额外的 mention 判定。

### 4.3 可用字段

| 字段 | 用途 |
|---|---|
| `payload.event_id` | 去重键（全局唯一） |
| `payload.team_id` / `payload.api_app_id` | 可选身份校验 |
| `event.type` | `message` / `app_mention` |
| `event.channel` | 输出点 channel ID（DM 是 `D…`，频道是 `C…`/`G…`） |
| `event.channel_type` | DM 判定（`im`）；`app_mention` 可能没有 |
| `event.user` | 发送者 member ID；白名单、自过滤 |
| `event.ts` | 消息时间戳；频道根消息 @ 时作为 thread 根 |
| `event.thread_ts` | 线程根；有则回复到该线程 |
| `event.text` | 正文（含 `<@U…>` mention 与 HTML 实体） |
| `event.files` | 附件；首版忽略，只看 `text` |
| `event.bot_id` / `event.app_id` / `event.subtype` | 过滤 bot/系统消息 |
| `event.client_msg_id` | 客户端幂等 id；首版不用（用 `event_id`） |

### 4.4 正文清洗

- **[建议]** 先解码 Slack 文本实体：`&amp;` → `&`、`&lt;` → `<`、`&gt;` → `>`；
  **[参考]** `decodeSlackText`，`slack-runtime.mjs:40-45`。
- **[建议]** 剔除所有 `@bot` 形式的 mention：
  - `<@BOTID>`；
  - `<@BOTID|name>`（Slack 可能带显示名）；
  - 大小写防御（ID 通常大写，但按不区分大小写处理）。
  **[参考]** 只用 `split('<@BOTID>')` + 大小写变体，未覆盖 `<@BOTID|name>`
  （`slack-runtime.mjs:47-53`）；**[建议]** 首版用正则 `/<?@BOTID(\|[^>]*)?>?/gi`
  一次处理，避免漏剔。
- **[建议]** DM 和频道统一剔除（DM 里用户主动 `<@bot>` 也去掉）；剔除后 `trim()`，
  为空（只 @bot、只空白、纯附件无文字）不调用 core。
- Slack `text` 里的其他用户 mention `<@U123>` 保留原样，不转成用户名（无需 `users:read`）。
- 多行正文原样保留，一条气泡只调用一次 `imi_core_input`；不拆分、不合并。
- 引用：首版不解析（§5）。

### 4.5 去重

- **[官方]** Slack 在未 ack 时会重试事件；即使我们立即 ack，重连/重放仍可能出现重复。
- **[建议]** 用 `event_id` 做内存 LRU（容量约 1000），不落盘、不写状态文件；
  Telegram backend 的 `state.mjs` 是长轮询 cursor 需要，Slack 不需要。
- **[建议]** 去重位置在 ack 之后、过滤之前；重复事件直接丢弃，不移动输出点、不调 core。

### 4.6 输出点更新

- **[建议]** 输出点 = `{ channelId, threadTs }`：
  - DM：`channelId = event.channel`，`threadTs = event.thread_ts ?? null`；
    用户在 DM 线程里回复时继续在该线程输出；普通 DM 发在会话根部。
  - `app_mention`：`channelId = event.channel`，`threadTs = event.thread_ts ?? event.ts`；
    根消息 @ 时以该消息为线程根，输出进 thread，避免刷屏频道；
    已在线程内 @ 时沿用 `thread_ts`。
- **[建议]** 在调用 `imi_core_input` **之前**更新输出点（合同 §5；Telegram 模板
  `runtime.mjs:179-185`），保证 core 在输入处理期间同步触发的 send 能拿到新输出点。
- 发送本身不移动输出点；没有输出点时 `send` 返回 `false`。

## 5. 引用与 thread

### 5.1 Slack 可用字段

- **[建议/事实]** Slack 的 `message` / `app_mention` 事件 **不携带**被引用消息的快照：
  没有 Telegram 的 `reply_to_message`、Discord 的 `referenced_message` 那种字段。
  可用信息只有：
  - `event.thread_ts`：线程根消息的 `ts`；
  - `event.ts`：当前消息 `ts`；
  - `event.text`：正文本身（用户手动引用/粘贴的文本只会作为普通正文出现，
    Slack 没有事件级的 quote/reference 元数据）。
- **[参考]** 参考实现为了给模型 thread 上下文，按需调用
  `conversations.history` 拉取 thread 根：`getMessage` 用 `oldest/latest/inclusive/limit:1`
  （`slack-api.mjs:267-283`），并在 `normalizeSlackEvent` 里把 thread 根做成懒加载
  `replyTo`（`slack-runtime.mjs:89-110`），缺 scope 时返回 `permission-denied`。
  这需要 `channels:history` / `groups:history`（DM 用 `im:history`），并增加一次 API
  调用与延迟。

### 5.2 首版取舍：不做引用块

- **[建议]** 首版**不拼 `> ` 引用块**，也不需要 history scopes：
  - DM：用户直接发消息，没有引用需求；
  - 频道：`app_mention` 已在线程/消息上下文中，输出用 `thread_ts` 保持话题关系；
  - 模型看不到被引用消息的原文，这是首版明确限制，写进 README/protocol。
- 合同 §4 的引用拼装是“如果消息引用/回复了另一条消息”的能力；Slack 首版没有可靠的
  引用快照，选择省略引用块、只送正文，属于合同允许的“引用内容缺失时可以省略引用块”。
- **[建议]** 如果后续要支持，新增配置 `quotedMessage: none | thread-root`（默认 `none`）：
  - 仅当 `event.thread_ts` 存在且 `event.thread_ts !== event.ts` 时，调用
    `conversations.replies`（或 `conversations.history`）取根消息 `text`；
  - 用合同格式拼 `> ` 行 + 正文；
  - 缺 scope / 取不到时只送正文，不阻塞入站；
  - 需要 `channels:history`/`groups:history`，并接受一次额外 API 延迟。
  首版不实现，避免引入 scope、网络依赖和权限降级分支。

### 5.3 `thread_ts` 作为输出点

- **[官方]** `chat.postMessage.thread_ts` 传父消息 `ts` 即成为线程回复；不要传线程内
  回复的 `ts`（要传它的父根）。
- **[建议]** 输出点里的 `threadTs` 直接作为每段出站消息的 `thread_ts`；为 `null` 时
  不传该字段。这样：
  - 频道 @：回答进 thread，不污染频道主时间线；
  - DM 根消息：回答按普通 DM 消息发在根部；
  - DM 线程内：回答留在该线程。

## 6. 出站

### 6.1 `chat.postMessage`

```http
POST https://slack.com/api/chat.postMessage
Authorization: Bearer xoxb-...
Content-Type: application/json; charset=utf-8
```

```json
{
  "channel": "C123ABC456",
  "text": "…",
  "thread_ts": "1515449522.000016",
  "mrkdwn": false,
  "unfurl_links": false,
  "unfurl_media": false
}
```

- **[官方]** `chat.postMessage` 需要 `chat:write`；bot 必须是目标频道成员，否则
  `not_in_channel`；DM 直接传事件里的 `D…` channel ID 即可。
- **[建议]** 首版传 `mrkdwn: false`（纯文本，不解析 Slack markup），与 Telegram
  backend 的“不设置 parse_mode”一致；避免模型输出里的 `<!channel>` / `<@U…>` 触发
  真实 mention，也避免 Markdown 与 Slack mrkdwn 的转义差异。代价是加粗/代码块不渲染，
  作为首版限制记录。
- **[建议]** `unfurl_links: false`、`unfurl_media: false`，避免长回答里的链接展开成
  大卡片；与参考实现一致（`slack-api.mjs:302-304`）。
- 响应：
  - 成功 `{ ok: true, channel, ts, message }`；
  - 失败多数是 HTTP 200 + `{ ok: false, error: "..." }`；
  - 限流是 HTTP 429 + `Retry-After` 头 + `{ ok: false, error: "ratelimited" }`。
  **[建议]** 必须先看 `ok === true`，不能只看 HTTP 200（参考实现 `slack-api.mjs:569-573`）。
- 常见错误：`invalid_auth` / `not_authed` / `token_revoked`（token 问题）、
  `missing_scope`、`not_in_channel`、`channel_not_found`、`is_archived`、
  `msg_too_long`、`no_text`、`message_limit_exceeded`（免费 workspace 额度）。
  首版一律记录错误码并返回 false，不重试（429 除外）。

### 6.2 长度限制：4000 / 38000 / 40000

- **[官方]** `chat.postMessage.text` 的硬上限是 **40000** 字符；超过 40000 会被截断，
  响应带 `message_truncated` warning。官方同时建议 **把 text 控制在 4000 字符以内**；
  更长的文本 Slack 可能拆成多条约 4000 字符的消息。
- **[参考]** 参考实现按 **38000** 切分（`SLACK_MESSAGE_LIMIT = 38_000`，
  `slack-runtime.mjs:11`，`sendText` 在 `401-414`），在 40000 硬上限下留 2000 余量；
  streaming 的 `markdown_text` 另按 11000/12000 限制切。
- **[建议]** dsh-imi 首版按 **4000 UTF-16 单元**无损分段：
  - 与官方推荐值一致，物理气泡边界可预测，便于测试“顺序 / 连续 / footer 在最后一段”；
  - 若用 38000，虽然 API 调用少，但 Slack 客户端可能再拆成多条，footer 与气泡顺序
    难以逐条断言；
  - 4000 段数变多，配合 1 条/秒/频道的限流，30 秒 `sendTimeoutMs` 最多约 30 段；
    超长回答可能需要调大 `sendTimeoutMs`。
- 分段规则沿用 Telegram `segment.mjs`：`join('') === 原文`、不拆代理对/CRLF、
  优先换行、footer 所在最后一行放得下就整体保留；每段 ≤ 4000。
- 如果实现子 agent 选择 38000，必须把“Slack 客户端可能再拆”写进 protocol/README，
  并保证 footer 在最后一条物理消息里。

### 6.3 发送队列与顺序

- **[建议]** 与 Telegram 模板一致：`send(text)` 入内部 FIFO，单个消费者顺序发送；
  一条逻辑消息的分段连续发送，不被其他 `send` 插队；并发调用时物理气泡顺序 =
  调用顺序（`runtime.mjs:334-364`、`460-490`）。
- 每条逻辑消息一个 deadline（`sendTimeoutMs`）；每段 HTTP 请求用剩余时间做超时。
- 失败：某段失败后不再发后续段，`send` 返回 false（可能已部分发出）；不向 core 抛错。
- `send` 不依赖 Socket 连接状态：只要 backend 已 start 且有输出点，就可以用 Bot Token
  走 Web API；Socket 重连期间仍可发送（但首版 start 会等首次 `hello`）。
- 空字符串 / 未 start / 已 stop / 无输出点 → 立即 `false`（合同 §3）。

### 6.4 限流与 429

- **[官方]** `chat.postMessage` 一般 **每个频道 1 条/秒**，整个 workspace 还有
  “数百条/分钟”的上限；允许一定 burst。
- **[参考]** 参考实现遇到 429 时读 `Retry-After` 头，最多重试一次
  （`slack-api.mjs:564-568`）。
- **[建议]** 首版不做 per-channel 预算（避免 Telegram 那套预算代码）；遇到 429：
  - 读 `Retry-After`（秒），等待时间取 `min(retryAfter, deadline 剩余)`；
  - 在 deadline 内重试 **1 次**；仍失败或等待会超时 → false；
  - 其它错误不重试。
- 这样逻辑简单，正常量级不会撞限流；多段超长回答撞限流时由 core 的
  `[发送失败] 消息未送达。` 提示用户，符合“异常从简”。

## 7. 生命周期

### 7.1 `start`

建议顺序：

1. `context?.logger` 校验（缺失抛 `Error('imi_backend_start: missing context.logger')`）；
2. `parseBackendConfig(config, { env })`：读两个 env、校验 token 形状、`allowedUsers`、
   超时；缺配置/非法配置直接抛；
3. `createSlackApi({ botToken, appToken, fetchImpl })`；
4. `auth.test`（bot token）→ 取 `team_id`、`user_id`（botUserId）、`bot_id`；
   缺字段/失败 → 抛；
5. `apps.connections.open`（app token）→ 校验 `ok` 与 `url` 是 `wss:`；
6. `new WebSocket(url)`，等待 `hello`，最多 `connectTimeoutMs`；超时/失败 → 抛；
7. 记录 `appId`（hello.connection_info.app_id）、botUserId、teamId，进入 ready；
8. 注册/开始接收事件；返回。

- **[建议]** `start` 对 token/scope/连接错误 fail-fast（抛给插件加载），理由：
  Slack 的启动失败绝大多数是配置问题（Socket Mode 没开、app token scope 不对、bot
  token 无 `chat:write`），静默后台重试会让用户以为“bot 在线但没反应”；Telegram
  backend 的 `getMe` 也是同样策略。网络抖动导致启动失败的取舍在 §10 风险 1 待评审。
- **[建议]** `start` 不允许同步阻塞很久：所有网络操作 await，但不做无限重试；
  首次连接最多等 `connectTimeoutMs`。
- **[参考]** 参考实现的 `#start` 顺序是 `authTest` → 身份校验 → `#connect`
  （`apps.connections.open` + WS）→ 20s 超时（`slack-runtime.mjs:605-659`），
  与上面一致；区别是我们不检查持久化的 `platformId`（没有多 bot 状态）。

### 7.2 就绪判定

- **[建议]** 以收到 `hello` 为 ready；ready 之前 `send` 返回 false（start 通常已等到
  ready 才返回，所以实际影响很小）。
- 不要以 TCP/WebSocket open 为 ready：`hello` 之前的 server 帧不可假设。
- 启动日志：`[dsh-imi:backend:slack] started as <team>/<user_id>`；不打印 token/URL 票据。

### 7.3 `stop`

- 幂等：重复调用直接返回；
- 设置 `stopped = true`，停止接收：移除 socket listeners / 关闭 socket（code 1000）；
- 清除重连 timer，禁止再次 `apps.connections.open`；
- abort 所有 in-flight HTTP 请求（AbortController）；
- 清空发送队列，未完成 `send` resolve `false`；当前发送项 abort；
- 可选：最多等当前发送/事件处理 2 秒（参考实现 `slack-runtime.mjs:797-800`），
  不无限等待；
- 返回后不再调用 `imi_core_input`；不碰 DSH 会话/窗口状态。

### 7.4 重连策略（最小）

- **[参考]** 退避序列 `[1000, 3000, 5000, 10000, 30000]` ms，封顶 30s，成功后重置
  （`slack-runtime.mjs:10`、`764-777`）。
- **[建议]** 首版保留这个序列；每次重连重新 `apps.connections.open`，不复用旧 URL；
  重连期间记录 warn（不抛错、不影响已 start 的进程）；`stop` 后不再重连。
- 不做事件补拉、不做多连接、不做 token 刷新；这几项都超出“文本网关首版”范围。

### 7.5 发送队列与并发

- 单消费者 FIFO，见 §6.3；`send` 返回 Promise<boolean>，并发安全；
- 分段连续、顺序稳定；
- 发送队列与 Socket 生命周期解耦：Socket 断开不自动清空队列（队列里的发送仍走
  Web API）；`stop` 才清空；
- 发送失败/超时返回 false，由 core 发固定失败气泡；backend 不重放。

## 8. 与 backend 合同逐项映射

> 表中括号内是**合同**章节号（`docs/design/backend-contract.md`）；实现细节列引用本文
> 自己的章节号（如 §7.1）。

| 合同条目 | Slack 首版实现 |
|---|---|
| `imi_backend_start(config, context)`（§1） | §7.1：logger → config/env → `auth.test` → `apps.connections.open` → WS `hello`；错误直接抛 |
| `imi_backend_stop()`（§1） | §7.3：幂等；关 socket、清 timer、abort 请求、队列 false、不再调 core |
| `imi_backend_send(text)`（§1） | §6：FIFO、4000 分段、`chat.postMessage`、有限时间返回 boolean |
| `imi_core_input(text)`（§1） | `index.mjs` 相对导入 `../../../src/port.mjs`；`void imi_core_input(text)`，不 await |
| 私聊 bot（§3） | `message` + `channel_type === 'im'`，`event.user` 为发送者 |
| 群里真正 @bot（§3） | `app_mention` 事件；不靠正文 `@` 字样 |
| `allowedUsers`（§3） | 按 `event.user`（Slack member ID），空数组不限制；在 core 之前过滤 |
| 剔除 `@bot`（§3） | 去 HTML 实体后剔 `<@BOTID>` / `<@BOTID|name>`；空正文丢弃 |
| 引用拼装（§4） | **首版不做**；Slack 事件无引用快照，thread 只用于输出点（§5） |
| 输出点（§5） | `{ channelId, threadTs }`；DM 根为 null、DM 线程为 `thread_ts`、频道 @ 为 `thread_ts ?? ts`；调用 core 前更新；不持久化 |
| 分段（§6） | 4000 UTF-16、无损、代理对/CRLF、footer 在末段 |
| 顺序/并发（§6） | 内部 FIFO 单消费者；调用顺序 = 物理气泡顺序；同一逻辑消息连续 |
| 失败（§6） | 429 在 deadline 内重试 1 次；其它错误 false；不抛给 core；可能部分已发 |
| 出站引用（§6） | 首版不实现 `outboundQuote`；`thread_ts` 已表达回复关系 |
| 配置（§7） | §2.5；只读 backend 键，未知键忽略；凭据只从 env |
| 运行态（§8） | 内存：socket、botUserId、appId、输出点、队列、event_id LRU；不落盘 |
| 生命周期（§9） | start 一次、stop 一次；运行中只重复 send/core input；不感知 DSH 会话 |
| 日志（§10） | `context.logger`，前缀 `[dsh-imi:backend:slack]`；不打印 token/URL ticket/正文 |
| 测试（§12） | 注入 fake `fetch` / `createWebSocket` / fake timers；不访问网络、不装 SDK |
| 非目标（§13） | 不做 DSH 会话、命令、审批、媒体、线程面板、多账号 |

### 与 Telegram 模板的对应关系

| Telegram | Slack |
|---|---|
| `getUpdates` 长轮询循环 | Socket Mode WSS `events_api` envelope 循环 |
| `update_id` cursor + 状态文件 | `event_id` 内存 LRU，无状态文件 |
| `message.entities` mention 判定 | `app_mention` 事件类型即 mention 事实 |
| `message.reply_to_message` 引用 | 无事件快照；首版不做引用 |
| `message_thread_id` topic | `thread_ts` 线程 |
| `sendMessage` | `chat.postMessage` |
| 4000 UTF-16 分段 | 4000 UTF-16 分段（官方建议；硬上限 40000） |
| per-chat 15/min 预算 | 无预算；429 `Retry-After` 重试 1 次 |
| `getWebhookInfo` 冲突检查 | 无（Socket Mode 不冲突） |

## 9. 首版明确不做

- streaming：`chat.startStream` / `chat.appendStream` / `chat.stopStream`（参考实现有，
  `slack-runtime.mjs:238-353`）；
- Block Kit：`blocks`、按钮、select、checkbox、modal；交互 payload（`block_actions`）
  不解析、不 ack 业务响应；
- 文件/图片：不下载 `files`、不调用 `files.*`、不发附件；
- reactions、typing、消息编辑（`chat.update`）、删除；
- 引用块 / thread 根拉取（`conversations.history/replies`）；
- 斜杠命令（`slash_commands`）、App Home、快捷方式；
- HTTP Events API（不暴露公网、不验签、不处理 `url_verification`）；
- 多 bot / 多 workspace / OAuth 安装 / token rotation / 持久化配置与状态；
- 多 Socket 连接、主动连接刷新、事件补拉、消息重放；
- Markdown → Slack mrkdwn/Block Kit 的转换层；首版纯文本；
- 审批/问卷/命令语义（core 负责，backend 只送文本）。

## 10. 风险与未决问题

1. **启动失败策略**：`auth.test`/`apps.connections.open`/`hello` 失败是 fail-fast（抛给
   插件加载）还是后台重试？**[建议]** fail-fast；需 design-review 确认是否与合同
   “登录失败按自己的策略重试”冲突。若选后台重试，则要定义“未 ready 时 send 返回 false”
   与用户可见提示。
2. **4000 vs 38000**：官方建议 4000，参考实现 38000。4000 物理气泡多、易撞 1 条/秒限流；
   38000 API 调用少但可能被 Slack 客户端二次拆分，footer/顺序难以断言。**[建议]** 4000。
3. **私有频道**：`app_mention` 在私有频道的投递是否只需要 `app_mentions:read` + bot 在
   频道内，还是需要 `groups:history`？官方事件 scope 只列 `app_mentions.read`，但需真机核对。
4. **DM 根消息 vs 线程**：普通 DM 不传 `thread_ts` 发在根部；若产品希望所有回答都进
   thread，可改为 `last-input` 语义。首版选择根部，待真机体验确认。
5. **`mrkdwn`**：首版 `false`（纯文本）会牺牲代码块/加粗渲染；若改 `true`，必须处理
   `<&>` 转义与 `<!channel>` 误 mention 风险。需产品取舍。
6. **`event.thread_ts` 缺失**：某些 `app_mention` 在 thread 内是否一定带 `thread_ts`？
   文档示例未展示；若缺失则只能 `ts` 作为根。真机核对。
7. **event 重试窗口**：ack 后仍可能重放；`event_id` 内存 LRU 重启即空，进程重启可能
   重复处理一条旧事件（Slack 重试窗口有限）。首版接受；若要持久化需状态文件（不做）。
8. **token rotation**：若 workspace 强制 rotation，`xoxb-` 过期后 `start`/`send` 失败；
   首版不实现 refresh，需文档说明关闭 rotation 或手工更新 env。
9. **Node 版本**：依赖 Node ≥22 的全局 `WebSocket`。若实际 DSH 宿主 Node <22，需要
   lead 决定引入 `undici`/`ws` 依赖或降级；当前本机 v24 满足。
10. **代理/TLS**：Node 内置 fetch/WebSocket 的代理行为取决于环境；首版不内建代理，
    企业代理环境可能连不上 `slack.com` / `wss-primary.slack.com`。
11. **免费 workspace 消息额度**：`message_limit_exceeded` 会让 send 失败；这是平台额度
    限制，不做特殊处理。
12. **多 workspace**：一个 bot token 只对应一个 workspace 安装；多 workspace 需要多进程，
    首版不支持。
13. **`app_mention` 的 `text` 未必含 `<@BOTID>`**：仍按 addressed 处理（事件类型即事实）；
    若正文为空（只 mention）→ 丢弃，符合合同“剔除后为空不调用 core”。

## 11. 真机联调前置条件

1. 有一个可安装 app 的 Slack workspace（非 Marketplace 上架也可），并有权限创建 app、
   开启 Socket Mode、安装 app。
2. 按 §2.4 创建 app、配置 scopes/events、生成 app-level token、安装；拿到 `xoxb-…` 与
   `xapp-…`。
3. 把 bot 邀请进测试频道；在 Slack 里给 bot 发 DM；确认 bot 的 Messages 标签可见。
4. 本机可访问 `https://slack.com/api/*` 与 `wss-primary.slack.com`（或实际 WSS 域名），
   Node ≥22，无强制不兼容代理。
5. 环境变量：
   ```sh
   export DSH_IMI_SLACK_BOT_TOKEN='xoxb-...'
   export DSH_IMI_SLACK_APP_TOKEN='xapp-...'
   ```
6. 验证清单：
   - [ ] 私聊发 “hello” → 回答出现在 DM；
   - [ ] 频道里 `@bot` → 回答出现在该消息的 thread；
   - [ ] thread 内再次 `@bot` → 回答留在同一 thread；
   - [ ] 只 `@bot` 不带正文 → 不回复、core 无输入；
   - [ ] bot 自己/其他 bot/系统消息不触发；
   - [ ] `allowedUsers` 外用户的消息被忽略；
   - [ ] 超长回答被分成多条，顺序正确、footer 在最后一条；
   - [ ] 无输出点直接 `send` 返回 false；
   - [ ] stop 后不再回复、未完成 send 以 false 结束；
   - [ ] 错误 token / 未开 Socket Mode / 少 scope 时启动报错可读（不回显 token）；
   - [ ] 断网/杀连接后能重连（观察日志），重连后消息可收发；
   - [ ] `429` 场景（可脚本连发）在 deadline 内重试或返回 false。

## 12. 建议的测试切分（给实现/评审）

纯函数 + 注入式，全部离线：

- `config.test.mjs`：默认 env 名、环境变量覆盖、缺 token、token 形状、`allowedUsers`
  校验与去重、错误信息不含 token；
- `inbound.test.mjs`：DM、app_mention、thread_ts 输出点、bot/app_id/subtype 过滤、
  自消息、allowedUsers、`<@BOTID>`/`<@BOTID|name>` 剔除、HTML 实体、空正文、
  `file_share` 带文字；
- `segment.test.mjs`：4000 边界、多行、代理对、CRLF、footer、无损 join；
- `api.test.mjs`：fake fetch 校验三个方法的 URL/Authorization/body；`ok:false`；
  429 `Retry-After`；非 JSON/网络错误；
- `runtime-inbound.test.mjs`：fake WebSocket 发 `hello` / envelope；ack 先于处理；
  `disconnect` 重连；重复 `event_id` 只投一次；输出点移动；stop 后不调 core；
- `runtime-send.test.mjs`：FIFO、并发顺序、分段连续、`thread_ts`、无输出点 false、
  429/失败/超时 false、stop 清队列；
- `index.test.mjs`：三个导出、缺 logger 报错、重复 start 报错、stop 幂等。

测试 fake WebSocket 只需实现 `addEventListener`、`send`、`close`、`readyState`；
fake fetch 只需返回 `{ ok, status, headers.get, json() }`。

## 13. 需要 lead 集成的事项

- 在 `src/backends.mjs` 的 `BACKENDS` 表加一行：
  `slack: new URL('../backends/slack/src/index.mjs', import.meta.url)`；
- 不改 `package.json`：无新依赖（Node 内置 `fetch`/`WebSocket`）；
- 不改根 `README.md` / `docs/README.md`（由 lead 统一）；
- profile 配置示例、启动命令由 README（实现阶段）给出；
- 文档目录：本文 `analysis.md`，后续 `design.md`、`design-review.md`、`code-review.md`、
  `README.md`、`protocol.md`。

## 14. 证据索引

### 参考实现

| 位置 | 证明 |
|---|---|
| `src/channels/slack/slack-runtime.mjs:10` | 重连退避序列 `[1s,3s,5s,10s,30s]` |
| `src/channels/slack/slack-runtime.mjs:11` | `SLACK_MESSAGE_LIMIT = 38_000` |
| `src/channels/slack/slack-runtime.mjs:17-32` | WebSocket 监听/事件数据兼容封装 |
| `src/channels/slack/slack-runtime.mjs:34-38` | WSS URL 必须 `wss:` |
| `src/channels/slack/slack-runtime.mjs:40-53` | HTML 实体解码、`<@BOTID>` 剔除 |
| `src/channels/slack/slack-runtime.mjs:163-210` | `normalizeSlackEvent`：DM/app_mention 判定、bot/subtype 过滤、thread_ts、mention 剔除 |
| `src/channels/slack/slack-runtime.mjs:170-176` | 必填字段、`channel_type=im`、`app_mention`、`thread_ts` |
| `src/channels/slack/slack-runtime.mjs:188,197` | 正文剔 mention、`addressed = direct || mentioned` |
| `src/channels/slack/slack-runtime.mjs:401-414` | 38000 分段 + `postMessage(channel, thread_ts)` |
| `src/channels/slack/slack-runtime.mjs:513-526` | 注入 `createApi` / `createWebSocket`、连接超时 |
| `src/channels/slack/slack-runtime.mjs:605-659` | start：auth.test、身份校验、连接超时 fail-fast |
| `src/channels/slack/slack-runtime.mjs:661-762` | `apps.connections.open`、hello、envelope ack、disconnect、app_id 校验 |
| `src/channels/slack/slack-runtime.mjs:764-804` | 重连调度、stop 关连接/等 2s |
| `src/channels/slack/slack-api.mjs:196-204` | `xoxb-` / `xapp-` 形状校验 |
| `src/channels/slack/slack-api.mjs:236-246` | `auth.test`（bot）/`apps.connections.open`（app） |
| `src/channels/slack/slack-api.mjs:267-283` | 按 thread ts 拉取一条消息（引用用） |
| `src/channels/slack/slack-api.mjs:285-307` | `chat.postMessage`：channel/text/thread_ts/mrkdwn/unfurl |
| `src/channels/slack/slack-api.mjs:521-575` | 请求头、429 `Retry-After` 重试一次、`ok !== true` 报错 |
| `src/channels/slack/slack-api.mjs:578-612` | 凭据检查：auth.test + connections.open、wss 校验 |
| `src/channels/slack/config-store.mjs:8-26,110-137` | 参考的多 bot token 引用与身份哈希持久化（首版不采用） |
| `src/channels/slack/manifest.mjs:15-36` | 参考 scopes/events/Socket Mode 开关 |
| `test/channels/slack/slack.test.mjs:89-120` | 两 token 校验、两种 Authorization header |
| `test/channels/slack/slack.test.mjs:871-935` | DM/app_mention/thread/bot 消息归一化 |
| `test/channels/slack/slack.test.mjs:937-1016` | thread 根懒加载、manifest scopes |
| `test/channels/slack/slack.test.mjs:1239-1359` | Socket Mode：hello ready、envelope ack、stop |
| `test/channels/slack/production.test.mjs:9-78` | 参考生产层 artifact Gate（多 bot/产物层，与本 backend 无关） |
| `docs/方案/渠道原生能力建设方案.md:674` | Slack/Telegram/Discord 为项目内直连 HTTP/WebSocket |
| `docs/方案/渠道原生能力建设方案.md:689,789` | Block Kit 交互未接入；Slack 基线：文字、Channel+thread_ts 隔离、流式 |
| `docs/方案/渠道原生能力建设方案.md:655` | Slack Thread 需映射稳定 threadId（参考实现语义，首版只做输出点） |

### dsh-imi 模板

| 位置 | 用途 |
|---|---|
| `backends/telegram/src/index.mjs:15-52` | 三个导出、logger 校验、stop 幂等、send 委托 |
| `backends/telegram/src/config.mjs:55-68,103-142` | env 读取 token、配置校验/冻结 |
| `backends/telegram/src/inbound.mjs:175-214` | 归一化/过滤/引用拼装形态 |
| `backends/telegram/src/runtime.mjs:160-186` | 输出点先于 `imi_core_input` |
| `backends/telegram/src/runtime.mjs:334-400` | FIFO 单消费者、stop 清队列 |
| `backends/telegram/src/runtime.mjs:460-490` | `send` 入队、deadline、false 语义 |
| `backends/telegram/src/segment.mjs:12-47` | 无损分段规则 |
| `docs/design/backend-contract.md:117-168` | 入站过滤/引用/输出点 |
| `docs/design/backend-contract.md:170-208` | 分段/顺序/失败/出站引用 |
| `docs/design/backend-contract.md:234-276` | 运行态/生命周期/日志 |

### 官方文档（本次已核对）

| 文档 | 关键事实 |
|---|---|
| <https://docs.slack.dev/apis/events-api/using-socket-mode/> | URL 动态生成、`hello`、envelope ack、`disconnect` 原因、连接定期刷新、最多 10 连接 |
| <https://docs.slack.dev/apis/events-api/> | `event_callback` 结构、`event_id`、3 秒内响应、失败重试 3 次 |
| <https://docs.slack.dev/reference/methods/chat.postMessage/> | `chat:write`、text 建议 4000 / 硬上限 40000、`thread_ts`、1 条/秒/频道、`mrkdwn`、错误码 |
| <https://docs.slack.dev/reference/methods/apps.connections.open/> | app-level token 放 Authorization 头、返回 `wss:` URL、Tier 3 限流 |
| <https://docs.slack.dev/reference/methods/auth.test/> | bot token 返回 `team_id`/`user_id`/`bot_id`、无 scope |
| <https://docs.slack.dev/reference/events/message.im/> | `im:history`、`channel_type: "im"`、事件示例 |
| <https://docs.slack.dev/reference/events/app_mention/> | `app_mentions:read`、只投递 @ 消息、DM 不走 app_mention |

## 15. 交接给第 2 阶段（design）的明确问题

1. 确认 §2.5 配置键与默认值（尤其 `connectTimeoutMs`、是否保留 `sendTimeoutMs`）。
2. 确认 4000 分段与 `mrkdwn: false` 的选择。
3. 确认 start fail-fast 策略。
4. 确认 DM 输出在根部（`threadTs=null`）还是强制线程。
5. 确认 `allowedUsers` 的 ID 正则与错误信息。
6. 确认是否需要 `api_app_id`/`team_id` 防御校验。
7. 输出 `design.md` 时给出模块划分、纯函数边界、fake 注入点与测试清单。
