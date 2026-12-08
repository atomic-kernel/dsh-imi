# Feishu backend 协议调研

> 本文是 `backends/feishu` 的实现依据：飞书（Feishu/Lark）企业自建应用的接入、
> 长连接事件、消息收发、引用/话题、权限与限流，以及映射到 dsh-imi backend 合同的结论。
>
> 参考实现：[`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im) 的
> `src/channels/feishu/{feishu-runtime,feishu-channel,bridge,message-utils}.mjs`
> （commit `f59d193`，MIT）。本文只记录协议与取舍，不复制其会话/卡片/多 bot 业务层。
> 官方文档：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive>。

## 1. 定位与边界

- Feishu backend 通过**企业自建应用**接入一个机器人账号。
- 只支持文本：私聊全部消息，群聊只接受真正 `@bot` 的消息。
- 纯图片/文件/语音/卡片等没有文本的消息不调用 core；文字消息的附件忽略。
- 会话、命令、审批/问卷、preset、输出流控全部由 dsh-imi core 负责。
- 一个进程只登录一个应用/机器人；多个应用用多个 profile/进程。
- 首版不做 interactive card、card.action 回调、流式过程卡、语音、多 bot、斜杠面板。

## 2. 应用、凭据与登录

### 2.1 创建企业自建应用

1. 在[飞书开放平台](https://open.feishu.cn/)创建**企业自建应用**；
2. 添加机器人能力；
3. 在「事件与回调」中选择**使用长连接接收事件**，订阅
   `im.message.receive_v1`（接收消息）；
4. 申请并发布所需权限（见 §2.3）；
5. 把机器人添加到目标群，或让用户私聊机器人。

飞书没有 dsh-imi 侧的扫码登录；App ID / App Secret 就是凭据。应用创建、权限审批、
发布在飞书开放平台完成。

### 2.2 凭据

backend 只从环境变量读取：

- `DSH_IMI_FEISHU_APP_ID`
- `DSH_IMI_FEISHU_APP_SECRET`

可以用 `appIdEnv` / `appSecretEnv` 改成别的名字。缺少时 `start` 直接失败。
Secret 不写配置、偏好、日志或磁盘。

### 2.3 权限（scope）

最小文本链路至少需要：

- 发消息：`im:message`；
- 读被引用的消息：`im:message:readonly`；
- 群消息读取（引用/历史）：`im:message.group_msg`（按应用能力申请）；
- 如需接收其他机器人明确 `@当前机器人` 的群消息：
  `im:message.group_at_msg.include_bot:readonly`。

如果只做私聊和“用户 @bot”的群消息、且不读引用，可以少申请权限；但引用会降级为
无引用正文。权限不足时飞书通常返回 `99991672` 等错误，backend 只记录日志并降级，
不能让消息丢失。

### 2.4 登录检查

`backends/feishu/login/check.mjs`：

1. `POST /open-apis/auth/v3/tenant_access_token/internal` 换取 tenant token；
2. `GET /open-apis/bot/v3/info/` 读取机器人名称/`open_id`；
3. 只打印脱敏 App ID、机器人名称和 `open_id`，不打印 token/secret，不写凭据文件。

```sh
node backends/feishu/login/check.mjs
node backends/feishu/login/check.mjs --app-id <id> --app-secret <secret> --json
```

失败退出码为 1。详细步骤见 [login/README.md](../login/README.md)。

## 3. 长连接与事件

### 3.1 官方 SDK

使用 `@larksuiteoapi/node-sdk`：

```js
import * as lark from '@larksuiteoapi/node-sdk'

const client = new lark.Client({ appId, appSecret, domain: lark.Domain.Feishu })
const dispatcher = new lark.EventDispatcher({}).register({
  'im.message.receive_v1': (event) => { /* 快速返回 */ },
})
const ws = new lark.WSClient({ appId, appSecret, domain: lark.Domain.Feishu })
await ws.start({ eventDispatcher: dispatcher })
```

- SDK 负责 tenant token 获取/刷新、WebSocket 握手、心跳、重连、事件 ack。
- 不需要公网 HTTP 服务、challenge、verification token 或 encrypt key。
- `domain`：飞书国内版用 `Feishu`（`open.feishu.cn`），Lark 国际版用 `Lark`
  （`open.larksuite.com`）。
- 事件 handler 必须**快速返回**；飞书要求 3 秒内 ack。耗时工作（引用读取、投递 core）
  应异步执行，不能阻塞 handler。
- `WSClient` 的 `onReady` / `onError` / `onReconnecting` / `onReconnected` 用于
  启动等待和状态日志；`start` 时等待 `onReady` 或超时。
- `stop` 时调用 `wsClient.close({ force: true })`，清空发送队列，未完成 `send` 返回 false。

### 3.2 事件字段

`im.message.receive_v1` 的 `event` 关键字段：

| 字段 | 说明 |
|---|---|
| `event.message.message_id` | 消息 id；去重/回复/引用 |
| `event.message.chat_id` | 会话 id（群或私聊） |
| `event.message.chat_type` | `p2p` / `group` |
| `event.message.message_type` | `text` / `post` / `image` / ... |
| `event.message.content` | JSON **字符串**；text 为 `{"text":"..."}` |
| `event.message.mentions` | 群 mention 列表，含 `key` / `id.open_id` |
| `event.message.parent_id` | 引用父消息 id（可选） |
| `event.message.root_id` | 话题根消息 id（可选） |
| `event.message.thread_id` | 话题 id（可选） |
| `event.sender.sender_id.open_id` | 发送者 open_id |
| `event.sender.sender_type` | `user` / `app` 等 |

去重依据 `message_id`；持久化最近约 1000 条。事件可能因重试/重连重复投递。

## 4. 入站过滤与加工

### 4.1 过滤

- 只处理 `message_type === 'text'`（首版不做 `post` 富文本；可后续扩展）。
- 忽略 `sender.sender_type !== 'user'`、bot 自己、其他应用消息，避免自循环。
- 私聊（`p2p`）全部接受；群聊（`group`）必须满足：
  - `mentions` 中存在 `id.open_id === botOpenId`（或 `open_id` 字段）；
  - 仅 `@所有人` 或 @其他成员不算。
- `botOpenId` 启动时通过 `GET /open-apis/bot/v3/info/` 获取；取不到则启动失败，
  避免群消息全放行或全拒绝。
- `allowedUsers` 按 sender `open_id` 过滤；空数组 = 不限制。
- 解析 `content` JSON 的 `text`；删除 bot 自己的 mention key（`@_user_1` 之类），
  其他用户的 mention 保留为 `@name`（事件带名字时）或原 key；删除后为空（只 @bot）
  不调用 core。

### 4.2 引用

事件只带 `parent_id` / `root_id`，**不带引用正文**。需要：

1. 取 `parent_id`；没有则取 `root_id`（且不等于当前消息 id）；
2. 调 `GET /open-apis/im/v1/messages/:message_id`（SDK
   `client.im.v1.message.get`）读取 `items[0].body.content`；
3. 解析 text 内容，拼成每行 `> ` 开头的引用块；
4. 读取失败（权限不足/消息删除/不可见）时省略引用块，只送正文，不能阻塞消息。

引用内容建议截断（约 2000 字符）；引用里的 `@bot` 不剥。

### 4.3 话题

- `thread_id` 是话题 id；群话题/托管话题的消息都带。
- **不能**用 `receive_id_type=thread_id` 新建消息（会报错）；只能在
  `message.reply` 上带 `reply_in_thread: true`。
- 输出点保存 `{ chatId, threadId, lastMessageId }`。有 `thread_id` 时，出站用
  `reply` 到最后一条入站消息并带 `reply_in_thread: true`；reply 失败降级为
  `message.create`（可能落到主时间线，但保证消息不丢）。
- 没有 topic 的普通群/私聊按 `outboundQuote` 决定 create 或 reply。

## 5. 出站发送

### 5.1 发送 API

发到会话：

```http
POST /open-apis/im/v1/messages?receive_id_type=chat_id
{
  "receive_id": "<chat_id>",
  "msg_type": "text",
  "content": "{\"text\":\"...\"}"
}
```

回复某条消息：

```http
POST /open-apis/im/v1/messages/<message_id>/reply
{
  "msg_type": "text",
  "content": "{\"text\":\"...\"}",
  "reply_in_thread": true
}
```

- SDK 对应 `client.im.v1.message.create` / `client.im.v1.message.reply`。
- `content` 必须是 JSON 字符串；文本内容为 `JSON.stringify({ text })`。
- 响应 `{ code, msg, data: { message_id } }`；`code !== 0` 视为失败。
- `outboundQuote: none`：普通会话用 create；有 topic 时为保话题仍用 reply。
- `outboundQuote: last-input`：用 reply 到最后一条入站消息；有 topic 时带
  `reply_in_thread: true`。
- 回复消息被删除/不可见时，降级为 create；不重放失败消息。

### 5.2 分段与顺序

- 参考实现按 **9000 字符**切分文本；首版沿用该上限，给平台/JSON 留余量。
- 分段无损：`join('') === 原文`；优先换行，不拆代理对；footer 最后一行放得下时整体保留。
- 内部 FIFO 单消费者；一条逻辑消息的多个物理消息连续发送；`send` 调用顺序 = 气泡顺序。
- 建议同一 chat 的连续发送保持约 250ms 间隔（平台频率限制约 5 条/秒/chat）；
  首版在发送队列内串行即可，文档建议高风险场景用 `/output-interval` 聚合。

### 5.3 错误与限流

- 飞书返回业务错误码（例如 `230020` 频率限制、`230006` 等）；记录 `code/msg` 并返回
  false，不打印完整内容/凭据。
- 230020/230006 可以考虑短暂等待后重试一次；总等待受 `sendTimeoutMs` 约束。
- 其他错误、网络错误、超时返回 false；不自动重发，避免重复消息。
- 发送失败不抛到 core；由 core 发 `[发送失败] 消息未送达。`。

## 6. 映射到 dsh-imi backend 合同

| 合同 | Feishu 实现 |
|---|---|
| `imi_backend_start(config, context)` | 校验 logger/App ID/Secret/config；动态加载 SDK；创建 Client/EventDispatcher/WSClient；取 bot open_id；等待 WS ready 或超时；返回 |
| `imi_backend_stop()` | 关闭 WS（force）；清空发送队列；未完成 `send` false；flush seen 状态；之后不再 core |
| `imi_backend_send(text)` | 内部 FIFO；9000 分段；按输出点 create/reply；有限时间 boolean |
| 入站过滤 | §4.1；一条有效气泡只调用一次 `imi_core_input` |
| 引用 | §4.2，失败降级无引用 |
| 输出点 | 最后一个有效输入 `{chatId, threadId, lastMessageId}`；发送本身不移动 |
| 去重 | `message_id` + 持久化近期 id |
| 并发 | 内部单消费者；调用顺序 = 物理气泡顺序 |
| 无输出点 | 返回 false |
| 日志 | `context.logger`，前缀 `[dsh-imi:backend:feishu]`；不打印 secret/token/content |

## 7. 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: feishu
    appIdEnv: DSH_IMI_FEISHU_APP_ID
    appSecretEnv: DSH_IMI_FEISHU_APP_SECRET
    domain: feishu             # feishu | lark
    allowedUsers: []           # sender open_id 列表；空 = 不限制
    outboundQuote: none        # none | last-input
    stateFile: ~/.dsh-imi/feishu-state.json
    connectTimeoutMs: 15000
    sendTimeoutMs: 30000
    sendIntervalMs: 250        # 同一 chat 连续发送的最小间隔
    # 通用键
    provider: deepseek-official
    model: deepseek-flash
```

- `appIdEnv` / `appSecretEnv`：读取 App ID/Secret 的环境变量名。
- `domain`：`feishu`（默认）或 `lark`。
- `allowedUsers`：按 sender `open_id` 过滤；空 = 不限制。
- `outboundQuote`：`none` 普通 create；`last-input` reply 最后一条入站消息；
  topic 会话总是 reply 以留在话题。
- `stateFile`：已见 `message_id`；原子写入、权限 0600。
- `connectTimeoutMs`：等待 WS `onReady` 的上限；超时失败。
- `sendTimeoutMs` / `sendIntervalMs`：发送总预算/节流间隔。
- 未知键忽略；`markdown` 首版不改变发送格式（text 消息纯文本）。

## 8. 登录/检查目录

`backends/feishu/login/`：

- `check.mjs`：读取 App ID/Secret（env 或参数），换取 tenant token、读取 bot 信息；
  只打印脱敏 App ID、bot 名称和 `open_id`，不打印 token/secret。
- `README.md`：创建企业自建应用、开启长连接、订阅事件、申请权限、发布、入群、
  环境变量、检查命令和常见错误。

飞书没有 dsh-imi 侧扫码登录；应用凭据就是登录凭据。

## 9. 测试

- 通过注入 fake SDK（`Client`/`EventDispatcher`/`WSClient`）和 fake message API 测试，
  不访问真实飞书：
  - 配置校验/环境变量；
  - WS start/ready/stop、启动超时；
  - 私聊/群 @mention、bot 自过滤、allowedUsers、去重；
  - text content 解析、mention key 删除、空文本忽略；
  - 引用 message.get 成功/权限失败降级；
  - 话题 reply_in_thread、reply 失败降级 create；
  - 9000 分段无损、顺序、并发、节流；
  - 发送业务错误/失败返回 false；
  - stop 后不调用 core、未完成 send false。
- 真机验证需要飞书企业自建应用、长连接事件订阅、权限发布和测试群/私聊；
  不纳入 `node --test`。

## 10. 风险与未决

- **权限/发布**是最大外部风险：事件订阅、scope、应用发布、机器人入群缺一不可。
- SDK 的 WS 生命周期/停止/重连需要真实联调；参考项目为 handshake 做过补丁，
  首版应 pin SDK 版本并测反复启停。
- 引用需要二次 `message.get`，群消息权限不足会降级为无引用。
- 话题只能 reply，不能按 `thread_id` 新建；reply 失败降级 create 可能离开话题。
- 3 秒 ack：事件处理必须快速返回，不能 await 模型/core。
- 纯文本不渲染 Markdown；富文本可用 `post`，卡片另做。
- interactive card / callback 首版不做；做了也必须处理 3 秒响应、`event_id` 幂等、
  卡片状态与 14 天 patch 窗口。

## 11. 参考

- 飞书开放平台：<https://open.feishu.cn/document/>
- 接收消息事件：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive>
- SDK：`@larksuiteoapi/node-sdk`
- dsh-im：`src/channels/feishu/feishu-runtime.mjs`、`bridge.mjs`、`message-utils.mjs`
  （仅行为参考；其全功能约 15.8k 行，本 backend 只实现文本/引用/话题/发送队列）。
