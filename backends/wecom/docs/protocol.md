# 企业微信智能机器人 WebSocket 协议摘要

> 本文记录 `wecom` backend 使用的企业微信智能机器人长连接协议、入站帧、引用、
> 主动发送和错误语义；实现依据是
> `@wecom/aibot-node-sdk@1.0.7`。完整调研证据见 [analysis.md](analysis.md)，
> 设计取舍见 [design.md](design.md)。
>
> 平台：企业微信智能机器人（不是自建应用 HTTP 回调）。dsh-imi 只接智能机器人
> WebSocket，不接 `qyapi.weixin.qq.com` 的 message/send 主动 API。
>
> 会话、命令、审批/问卷、preset、输出流控由 dsh-imi core 负责。唯一例外：
> `/set-window-here` 窗口固定由 backend 截获并回执，不进入 core（见 §3.1/§4.4）。

## 1. 连接、认证与重连

- 连接地址：`wss://openws.work.weixin.qq.com`（SDK 默认；私有部署可用 `wsUrl` 覆盖）。
- SDK 建连后自动发送认证帧：

```json
{
  "cmd": "aibot_subscribe",
  "headers": { "req_id": "<sdk-generated>" },
  "body": { "bot_id": "<botId>", "secret": "<secret>" }
}
```

- 认证成功：SDK 发出 `authenticated` 事件；backend 置 `ready=true`。
- 心跳：`{ "cmd": "ping", "headers": { "req_id": "..." } }`，SDK 默认 30s。
- 断线：SDK 指数退避重连（1s → 2s → 4s → …，默认上限 30s），默认最多 10 次；
  认证失败单独计数，默认最多 5 次。
- 重连/认证终态：`WS_AUTH_FAILURE_EXHAUSTED` / `WS_RECONNECT_EXHAUSTED`；
  backend 只记录日志、置 `ready=false`，不重启 client。
- 被新连接踢下线：服务端发送 `aibot_event_callback` 的 `disconnected_event`，SDK
  视为手动关闭并**不会重连**；backend 记录 warn、置 `ready=false`，不自愈。
- 一个 bot 只应部署一个进程；新旧连接会互踢。

## 2. 帧类型

SDK 向 backend 暴露的事件（1.0.7）：

| 事件 | 用途 |
| --- | --- |
| `authenticated` | 认证成功，可收发 |
| `connected` | WebSocket 已打开，尚未认证；backend 忽略 |
| `disconnected` | 连接断开；SDK 可能自动重连 |
| `reconnecting` | 正在第 N 次重连 |
| `error` | 连接/认证/发送错误；终态错误单独识别 |
| `message` | 入站消息帧（`aibot_msg_callback`） |
| `event.disconnected_event` | 新连接踢掉旧连接 |
| `message.text` / `message.mixed` | SDK 的类型化消息事件；backend 不监听，统一走 `message` |
| 其他 `event.*` | 首版不注册/忽略 |

## 3. 入站消息帧

```json
{
  "cmd": "aibot_msg_callback",
  "headers": { "req_id": "..." },
  "body": {
    "msgid": "...",
    "aibotid": "...",
    "chatid": "...",              // 仅群聊有
    "chattype": "single | group",
    "from": { "userid": "..." },
    "create_time": 1700000000,
    "response_url": "...",
    "msgtype": "text | mixed | image | voice | file | video",
    "text": { "content": "..." },
    "mixed": {
      "msg_item": [
        { "msgtype": "text", "text": { "content": "..." } },
        { "msgtype": "image", "image": { "url": "...", "aeskey": "..." } }
      ]
    },
    "quote": { "msgtype": "text | mixed | voice | image | file", "...": "..." }
  }
}
```

backend 只处理 `cmd === "aibot_msg_callback"`。

### 3.1 字段与归一化

| 字段 | 用法 |
| --- | --- |
| `body.msgid` | 非空字符串；内存 LRU 去重（1000 条），不落盘 |
| `body.chattype` | 只接受 `single` / `group` |
| `body.from.userid` | 发送者企业微信 userid，用于 `allowedUsers` 和私聊 chatId（窗口固定） |
| `body.chatid` | 群聊 chatId（窗口固定）；群聊必须非空 |
| `body.msgtype` | 只处理 `text` / `mixed` |
| `body.text.content` | `text` 消息正文 |
| `body.mixed.msg_item` | 只取 `msgtype === "text"` 的 item，按数组顺序用 `\n` 拼接；图片等丢弃 |

- 一条用户气泡只调用一次注入的 `input(text)`；多行、mixed、引用都合成一个字符串。
- 正文 `trim()` 后为空不调用 core。
- 图片/文件/视频/语音等没有可用文字的消息忽略；`voice.content` 首版不处理。
- 群聊：平台通常只投递 @bot 的消息（平台行为假设，不是 SDK/协议保证）；backend
  不检查正文是否出现 `@bot`。
- 群聊前导 @ 剔除（启发式）：

```js
text = text.replace(/^\s*@\S+(?:\s+|$)/u, '').trim()
```

只剔开头一个 token，不是所有出现；若首个 token 是别人的 `@alice`，可能误删并保留
机器人的 `@bot`；机器人名含空格、mention 后无空白也会出错。首版不提供 `botName`
精确剔除。单聊不剥 `@`。

命令截获与窗口过滤（合同 §5/§15）：

- 归一化同时产出 `body`（剔 @、`trim()` 后、引用拼装前）与 `text`（引用块 + body）；
  命令匹配用 `body.trim()`。
- 恰为 `/set-window-here` 时由 backend 消费：把 `windowPin` 固定/重固定为
  `{ chatId }`（私聊 `from.userid`、群聊 `body.chatid`）并回执，不调用 core。
  命令先于窗口过滤，任何聊天的有效命令都放行；同窗口重复固定也回执。
- 非命令：未固定 → 首条有效消息固定该聊天（bootstrap，无回执）；已固定且不是该聊天
  → 静默忽略（不调用 core、不回复、不提示）；固定窗口 → 调用 core。
- 平台引用块不阻碍命令识别；用户手打 `> ` 行属于正文、不剥离；带参数、多行、大小写
  不同都不算命令。固定不持久化，重启回未固定态；命令受 `allowedUsers` 约束。

### 3.2 引用

`body.quote` 可能包含：

```ts
{
  msgtype: 'text' | 'mixed' | 'voice' | 'image' | 'file',
  text?: { content: string },
  mixed?: { msg_item: Array<{ msgtype: 'text', text: { content: string } } | ...> },
  voice?: { content: string },
  image?: { url: string, aeskey?: string },
  file?: { url: string, aeskey?: string, filename?: string },
}
```

backend 只取：

- `quote.msgtype === 'text'` → `quote.text.content`；
- `quote.msgtype === 'mixed'` → 所有 `msgtype === 'text'` 的 `item.text.content`，
  按 `\n` 拼接；
- `image` / `file` / `voice` → 不取文字，省略引用块。

引用块规则：

```text
> 引用第一行
> 引用第二行
用户本次正文
```

- `\r\n?` 统一为 `\n`；去掉末尾空行；每行加 `> `；块尾加换行，正文直接接。
- 先剔正文群聊 @，再拼引用；引用内容不做 @ 剔除。
- 引用帧没有发送者/时间/msgid；不显示“某某说”。
- 正文剔除 @ 后为空（只 @bot / 只有图片引用）时整条忽略，不只送引用块。
- 首版不截断引用。
- 命令匹配发生在引用拼装**之前**：引用块不阻碍 `/set-window-here` 识别；用户手打
  `> ` 行属于正文，不会被剥离；固定窗口的普通消息才拼引用后交给 core。

## 4. 出站

### 4.1 主动发送

SDK 1.0.7 的主动发送类型：

```ts
SendMsgBody =
  | { msgtype: 'markdown', markdown: { content: string } }
  | { msgtype: 'template_card', template_card: {...} }
  | { msgtype: 'file', file: {...} }
  | { msgtype: 'image', image: {...} }
  | { msgtype: 'voice', voice: {...} }
  | { msgtype: 'video', video: {...} }
// 后四种属于 SendMediaMsgBody：媒体内容在 file/image/voice/video 对应字段；
// backend 不使用任何媒体分支。
```

没有 `text` 分支；`text` 只用于欢迎语。因此 backend 固定：

```json
{
  "cmd": "aibot_send_msg",
  "headers": { "req_id": "<sdk-generated>" },
  "body": {
    "chatid": "<private userid or group chatid>",
    "msgtype": "markdown",
    "markdown": { "content": "..." }
  }
}
```

- 私聊 `chatid = from.userid`；群聊 `chatid = body.chatid`；只发到固定窗口（`windowPin`），
  普通输入不再移动。
- 不使用被动 `reply` / `replyStream` / `response_url`：core 的发送可能发生在任意时刻。
- 不传引用/回复参数；WeCom 主动发送没有引用参数（固定回执也不能引用命令消息）。
- 正文原样放入 markdown content；不转义；客户端可能按 Markdown 渲染。

### 4.2 ack 与错误

- SDK 为每个 `aibot_send_msg` 生成新 `req_id`，等待平台回执：
  - `errcode === 0` → resolve；
  - `errcode !== 0` → reject；
  - 5s 内无 ack → reject ack timeout；
  - socket 断开/手动 disconnect → pending reject。
- backend 额外防御：resolved 对象带非 0 `errcode` 也按失败处理。
- 失败日志只记录 `errcode` / `code` / `name`，不打印 ack frame、正文、chatId。
- 不重试、不做客户端限流；失败返回 `false`，由 core 显示失败气泡。
- 常见平台错误码（参考实现映射，首版不区分，仅记录）：
  - `45009`：频率限制；
  - `48002`：权限不足。

### 4.3 分段

- 按 UTF-8 字节预算 **18000 bytes/条**；不是字符数。
- 无损：`join('') === 原文`；不 trim；每段非空。
- 不拆多字节 code point/代理对；不拆 CRLF；优先在预算后半段的换行后切。
- 最后一行（footer）字节数不超过预算时整体保留在最后一段；单行超长才硬切。
- 超长 Markdown 代码块/列表可能跨物理气泡，内容完整但客户端分别渲染，显示可能不完美。

### 4.4 固定回执（backend 自发输出）

`/set-window-here` 成功后发送固定文本 `[窗口] 已固定在此处。`：

- 发到命令所在的聊天（= 新固定窗口）；同窗口 no-op 重固定也发送；
- 与 `imi_backend_send` 共享同一个 backend 内部串行链，不与在途 `send` 并发调用
  平台 API；core 仍严格串行调用 `send`；
- 回执 op 自身复用 `sendTimeoutMs` deadline（可测试注入 `replyTimeoutMs`）并与 stop
  信号 race；排队等待不计入回执自身 deadline；
- 超时/失败只记日志，不重试、不递归、不回滚固定；不产生 core 事件、不算一次 flush、
  无 footer。

## 5. 生命周期与 ready

- `start`：配置/凭据校验 → 懒加载 SDK → 创建 `WSClient` → 注册事件 → `connect()` →
  立即返回。**不等待** `authenticated`；网络/认证失败只记录日志，不阻塞插件加载。
- `ready` 初值 false；`authenticated` 后 true；`disconnected` / `reconnecting` /
  终态 / 被踢后 false。
- 未 ready 时 `send` 直接 false，不排队等重连；断线期间 core 的失败气泡本身也可能
  发不出去，恢复后不补发。
- `stop`：幂等；置 stopped、settle 在途 send 为 false、排队 send 以 false settle、
  排队回执跳过、清固定窗口、disconnect、removeAllListeners；等待内部串行链排空后
  返回；返回后不再调用 core。
- 认证/重连终态或踢下线不自愈，需要检查网络/凭据/进程后重启。

## 6. 限制与证据

- 不做媒体下载/转存、卡片、按钮、流式、消息更新、线程、媒体引用、语音。
- 群聊 @ 依赖平台只投递 @ 消息（平台假设，不是协议保证）；前导 @ 是启发式且只剔一个。
- 同一 `msgid` 才去重；不同 `msgid` 的重推/重连补推可能重复，平台是否补推未验证。
- 自消息不做代码过滤；平台通常不回推 bot 自己的 msg callback（平台假设）。
- 固定窗口（pin）只在进程内、不持久化；重启回未固定态，原窗口首条消息自愈固定。
  重固定瞬间在途 send 仍送达旧窗口，已入队未派发的气泡送达新窗口。
- `/set-window-here` 受 `allowedUsers` 约束；名单为空时任何能给 bot 发消息的成员都能
  抢走窗口。
- WeCom 主动发送没有引用参数：固定回执不能引用命令消息（合同 D5 的锚点规则在
  WeCom 上无出站引用可跟随）。
- 18000 bytes 是参考实现验证过的预算，主动 markdown 精确上限未在 1.0.7 文档写明，
  真机再确认。
- 证据：
  - `@wecom/aibot-node-sdk@1.0.7` 的 `dist/index.d.ts` / `dist/index.esm.js`；
  - `dsh-im` 的 `src/channels/wecom/wecom-runtime.mjs`、`wecom-bridge.mjs`、
    `send-error.mjs`；
  - 本仓库 [analysis.md](analysis.md)、[design.md](design.md)。
