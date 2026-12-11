# WeChat backend 协议调研

> 本文是 `backends/wechat` 的实现依据：腾讯 iLink（微信个人号 / ClawBot）的登录、
> 长轮询、收发消息、平台限制，以及映射到 dsh-imi backend 合同的结论。
>
> 参考协议：[`Tencent/openclaw-weixin`](https://github.com/Tencent/openclaw-weixin)
> 的 `docs/protocol.md`（MIT）；参考实现：[`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im)
> 的 `src/channels/weixin/{weixin-api,weixin-runtime,weixin-bridge}.mjs`（commit `f59d193`，MIT）。
> 本文只记录协议与取舍，不复制 dsh-im 的会话/命令/审批业务层。

## 1. 定位与边界

- WeChat backend 通过腾讯 iLink 协议接入**微信个人号机器人**。
- 只支持**私聊**；微信侧没有群聊入口（dsh-im 文档也明确“微信当前只支持私聊”）。
- 只支持文本（含微信已转写的语音文本）；图片/文件/视频不进入 core。
- 会话、命令、审批/问卷、preset、输出流控全部由 dsh-imi core 负责。
  唯一例外：`/set-window-here` 窗口固定由 backend 截获并回执，不进入 core（见 §6）。
- 一个进程只登录一个微信 bot 账号，对应 dsh-imi 的单窗口模型；输出点 = 固定窗口。

## 2. 登录与凭据

### 2.1 登录流程（扫码）

固定入口：`https://ilinkai.weixin.qq.com`

1. `POST /ilink/bot/get_bot_qrcode?bot_type=3`
   ```json
   { "local_token_list": [] }
   ```
   返回 `{ "qrcode": "...", "qrcode_img_content": "..." }`。
   - `qrcode` 用于后续轮询；
   - `qrcode_img_content` 是展示给用户扫码的内容（URL 或可编码内容）。
   - 可带最近 10 个本地 token 的 `local_token_list`，用于已绑定账号的快速恢复。
2. `GET /ilink/bot/get_qrcode_status?qrcode=<encoded qrcode>` 长轮询（约 35s）：
   - `wait`：继续轮询；超时/网络错误也按 `wait`；
   - `scaned`：已扫码；
   - `confirmed`：成功，返回 `bot_token`、`ilink_bot_id`、`baseurl`、`ilink_user_id`；
   - `expired`：刷新二维码（最多 3 次）；
   - `need_verifycode` / `confirmed_but_need_verifycode`：需要手机上的数字 PIN，
     下一次轮询带 `&verify_code=<digits>`；
   - `verify_code_blocked`：PIN 错误过多，刷新二维码或放弃；
   - `scaned_but_redirect`：后续使用 `redirect_host`；
   - `binded_redirect`：已绑定，不再发新凭据。
3. 某些账号还会走实名验证（`weixin110.qq.com` 的 real-name CGI）；首版不实现自动实名，
   遇到时提示用户先在微信侧完成/换账号。

### 2.2 登录工具与凭据文件

登录放在独立目录 `backends/wechat/login/`：

```sh
node backends/wechat/login/login.mjs [--out ~/.dsh-imi/wechat.json] [--base-url https://ilinkai.weixin.qq.com/]
```

- 终端打印二维码（`qrcode-terminal`），并打印可打开的 `qrcode_img_content`；
- 轮询到 `confirmed` 后原子写入凭据文件，权限 `0600`；
- 需要 PIN 时用 `readline` 提示输入；
- 支持 Ctrl+C 取消。

凭据文件格式（backend 只读）：

```json
{
  "botToken": "<bot_token>",
  "botId": "<ilink_bot_id>",
  "accountId": "<ilink_bot_id>",
  "ownerUserId": "<ilink_user_id>",
  "baseUrl": "https://<api host>/",
  "loggedInAt": "2026-12-07T00:00:00.000Z"
}
```

- `botToken` 只用于 `Authorization: Bearer`；
- 不把 token 写日志、不写窗口状态、不写共享偏好；
- 文件不存在时 backend `start` 直接失败，提示先跑登录脚本。

## 3. 请求公共约定

- HTTPS JSON；默认 base URL `https://ilinkai.weixin.qq.com/`，登录返回的 `baseurl` 优先。
- 认证头：
  ```text
  AuthorizationType: ilink_bot_token
  Authorization: Bearer <bot_token>
  X-WECHAT-UIN: <base64(随机 uint32 的十进制字符串)>
  iLink-App-Id: bot
  iLink-App-ClientVersion: <encoded version>
  ```
- 认证请求带 `base_info`：
  ```json
  { "base_info": { "channel_version": "<version>", "bot_agent": "dsh-imi" } }
  ```
- 业务错误看 `ret`/`errcode`：`0` 成功；`-14` 表示 token 失效，需要重新扫码。
- HTTP 非 2xx、非 JSON、网络错误都算失败；不记录请求体/token/用户正文。

## 4. 收消息：`getUpdates`

```http
POST /ilink/bot/getupdates
```

请求：

```json
{ "get_updates_buf": "<上次游标>", "base_info": { ... } }
```

响应：

```json
{
  "ret": 0,
  "msgs": [],
  "get_updates_buf": "<新游标>",
  "longpolling_timeout_ms": 35000
}
```

- 长轮询约 35s；超时返回空结果，继续轮询。
- 每次把响应里的非空 `get_updates_buf` 持久化；重启后从游标继续，避免重复处理。
- `msgs` 可能乱序；按 `seq` / `create_time_ms` 排序后逐条处理。
- `ret`/`errcode` 非 0：`-14` 停止并提示重新扫码；其它错误退避重试。
- 同一条 `message_id`/`client_id` 去重；持久化近期已见 id（或依赖游标 + 内存 LRU）。

### 4.1 入站消息字段

```json
{
  "message_id": "...",
  "from_user_id": "<user id>",
  "to_user_id": "<bot id>",
  "message_type": 1,
  "context_token": "<conversation context token>",
  "seq": 123,
  "create_time_ms": 1760000000000,
  "item_list": [
    { "type": 1, "text_item": { "text": "你好" } }
  ]
}
```

- `message_type === 2` 视为机器人自己/出站回显，忽略。
- 文本：`item_list[*].type === 1` 的 `text_item.text`；
- 语音：`type === 3` 的 `voice_item.text`（微信已转写）可作为文本；
- 图片/文件/视频：忽略；一条消息只有附件、没有文本时不调用 core。
- `context_token` 按用户保存，回复时回传。
- `from_user_id` 就是会话 id（私聊）。
- bot 自己发的消息、空文本、纯附件忽略。
- `allowedUsers` 按 `from_user_id` 过滤；空 = 不限制。
- 命令截获：私聊正文（文本或语音转写，引用拼装之前）`trim()` 后恰好为
  `/set-window-here` 时由 backend 消费：固定/重固定窗口 + 回执，不调用 core。
  私聊不按 mention 处理，没有 @ 剔除步骤；带参数、多行、大小写不同都不算命令。
- 窗口过滤：未固定时首条有效输入固定该私聊；已固定后其它私聊的普通消息静默忽略
  （不调用 core、不回复）。固定不持久化，重启回未固定态。

### 4.2 引用拼装

iLink 会在 `item_list` 里带 `ref_msg`：

```json
{
  "ref_msg": {
    "message_item": { "type": 8, "text_item": { "text": "..." }, "msg_id": "..." },
    "title": "..."
  }
}
```

- 优先 `ref_msg.message_item.text_item.text`（或 `voice_item.text`）；
- 没有正文时用 `ref_msg.title`；
- 仍没有（只有消息 id/时间）就省略引用块；
- 引用内容按 dsh-imi 合同拼成每行 `> `；引用里的 `@` 不剔除。
- 命令匹配发生在引用拼装**之前**：引用块不阻碍 `/set-window-here` 识别；用户手打
  `> ` 行属于正文，不会被剥离。

## 5. 发消息：`sendMessage`

```http
POST /ilink/bot/sendmessage
```

```json
{
  "msg": {
    "from_user_id": "",
    "to_user_id": "<user id>",
    "client_id": "<client-generated id>",
    "message_type": 2,
    "message_state": 2,
    "context_token": "<last context token for this user>",
    "item_list": [
      { "type": 1, "text_item": { "text": "Hello" } }
    ]
  },
  "base_info": { ... }
}
```

- `client_id` 建议 `dsh-imi-wechat-<uuid>`；响应没有真实 message id 时用它做本地 id。
- 有 `context_token` 时必须回传；没有时仍可尝试，但可能被拒。
- 单条文本按 **1800 UTF-16 字符**分段（dsh-im 口径）；分段无损、保序、最后一段承载 footer。
- 一条逻辑消息的多个分片连续发送，不与其他 `send` 插队。
- 失败不抛到 core：记录日志，返回 `false`。
- 发送超时建议 30s；重试要谨慎（结果未知时可能重复），首版不自动重试，直接 false。

### 5.1 平台限制（重要）

- **约 10 条 `sendmessage` / 每个入站 `context_token`**（社区实测；协议文档未承诺）。
  文字分段、图片、文件、失败提示都计数；第 11 条起被拒。
- 长时间没有入站消息后，主动发送可能返回 `ret=-2 prepare failed`，直到用户再发一条消息；
  `getconfig`/token 仍然正常。dsh-im issue #151/#599 有复现。
- 因此：
  - 正常回合内回复通常可用；
  - 异步 N、自动唤醒标记、状态提示等“主动发”可能失败；
  - 失败时按合同返回 `false`，由 core 发 `[发送失败]`（这条也可能失败）。
- dsh-imi 默认 `outputIntervalSec=0` 且工具卡可见，多工具回合可能产生超过 10 条逻辑消息；
  部署文档建议 `/show-tools ^$ 0`、`/output-interval`，或接受超限失败。首版不为此改 core。

### 5.2 可选：输入状态 / 通知

- `POST /ilink/bot/getconfig` 取 `typing_ticket`；
- `POST /ilink/bot/sendtyping`，`status` 1=输入中，2=取消；
- `POST /ilink/bot/msg/notifystart`、`notifystop` 通知后端启停。

首版可选：收到消息后发 typing，第一次 `send` 时取消；失败只记日志。通知接口在
`start`/`stop` 时调用，失败不影响主流程。

### 5.3 固定回执（backend 自发输出）

`/set-window-here` 成功后发送固定文本 `[窗口] 已固定在此处。`：

- 发到命令所在的私聊（`toUserId` = 新固定窗口），带该私聊最新的 `context_token`
  和 `client_id`；
- 与 `imi_backend_send` 共享同一个 backend 内部串行链，不与在途 `send` 并发调用
  平台 API；排队等待不计入回执自身 deadline；
- 回执自身复用 `sendTimeoutMs`（独立 timer + AbortController），stop 信号可提前
  放弃；超时/失败只记日志，不重试、不回滚固定；
- 不产生 core 事件、不算一次 flush；无 footer。

## 6. 映射到 dsh-imi backend 合同

| 合同 | WeChat 实现 |
|---|---|
| `imi_backend_start(config, context)` | 校验 logger、凭据文件、配置；读游标；启动 `notifyStart`；启动长轮询循环；缺 token 直接抛错 |
| `imi_backend_stop()` | abort 长轮询；settle 在途 send 为 false；排队 send 以 false settle、排队回执跳过；有界等待内部串行链排空；`notifyStop`；之后不再调用 input |
| `imi_backend_send(text)` | 1800 分段顺序发送（core 保证串行调用）；带 `context_token`；返回 boolean；有限时间 |
| 入站过滤 | 私聊、去重、忽略 `message_type===2`/纯附件/空文本 |
| 窗口固定 | 输出点 = 固定窗口 = `from_user_id`；首条有效输入 bootstrap 固定；普通输入不移动；其它聊天普通消息静默忽略；不持久化 |
| 命令截获 | 正文（引用拼装前）`trim()` 后精确 `/set-window-here`：固定/重固定 + 回执，不调用 input；任何私聊的有效命令都放行；allowedUsers 先行 |
| 固定回执 | 见 §5.3；共享串行链、有限时间、失败不回滚 pin |
| 引用 | 见 §4.2 |
| 输出点 | 固定窗口（唯一写入点：bootstrap 或命令）；没有固定窗口时 send 返回 `false` |
| 去重/游标 | `message_id` LRU + `get_updates_buf` 持久化 |
| 串行 | core 保证 send 串行调用；回执与 send 共享 backend 内部单 promise 串行链，每环节有限时间；排队等待计入 send 自身 deadline |
| 无输出点 | 未固定瞬态返回 `false`（core 在首条 input 前不会有输出，实际不可达） |
| 日志 | `context.logger`，前缀 `[dsh-imi:backend:wechat]` |

## 7. 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: wechat
    tokenFile: ~/.dsh-imi/wechat.json
    stateFile: ~/.dsh-imi/wechat-state.json
    allowedUsers: []          # ilink user id 列表；空 = 不限制
    outboundQuote: none       # 首版只支持 none
    longPollTimeoutMs: 35000
    sendTimeoutMs: 30000
    # 通用键
    provider: deepseek-official
    model: deepseek-flash
```

- `tokenFile`：登录脚本输出；相对路径按进程 cwd 解析，`~` 展开。
- `stateFile`：游标 + 已见 id；权限 0600；不存在时从空游标开始。
- `allowedUsers`：按 `from_user_id` 过滤；个人号建议填扫码者（`ownerUserId`）的 user id；
  留空仅用于你明确希望任何能给 bot 发消息的人都能驱动它的测试场景。
- `outboundQuote`：首版 `none`；`last-input` 可作为后续能力（iLink 出站引用未在首版验证）。
- 未知键忽略。

## 8. 测试

- 用注入的 `fetch` 假件，不访问真实微信：
  - 登录：QR 申请、`wait`/`scaned`/`confirmed`、`need_verifycode`、`expired` 刷新、token 文件写入；
  - 长轮询：游标传递、乱序消息排序、超时/错误退避、`-14` 停止；
  - 入站：私聊文本、语音转写、纯附件忽略、`message_type===2` 忽略、去重、白名单；
  - 窗口固定：bootstrap 固定、命令固定/重固定（含 no-op 回执）、其它私聊静默忽略、
    引用正文命令识别、手打 `> ` 行/带参数/多行/大小写非命令、allowedUsers 拒命令；
  - 出站串行点：回执排在在途 send 之后、回执超时放弃、stop 跳过排队 send（false）/
    排队回执、多聊天命令链序、排队期 deadline fire 跳过派发；
  - 引用：`ref_msg.message_item` / `title` / 缺失三种情况；
  - 出站：1800 分段无损、顺序、同一逻辑消息连续、`context_token` 回传；
  - 失败：`ret!==0`/HTTP 错误返回 false；
  - `stop` 后不再调用 core，未完成 send 返回 false。
- 真机验证需要微信扫码/实名/PIN；不纳入 `node --test`。

## 9. 风险与未决

- 微信个人号 iLink 的“约 10 条/上下文”与“主动发送失活”是平台行为，协议文档没有完整承诺；
  失败时只能按合同返回 false。
- 登录可能要求实名/PIN，首版不自动处理实名；文档给出手动路径。
- 只支持私聊；群聊需求应走企业微信/公众号，不在本 backend 范围。
- token 失效（`-14`）需要重新扫码；backend 停止并提示。
- 图片/文件/语音原始附件不进入 core；语音只取微信转写文本。
- 固定窗口（pin）只在进程内、不持久化；重启回未固定态，原窗口首条消息自愈固定。
  重固定瞬间在途 send 仍送达旧窗口，已入队未派发的气泡送达新窗口（合同 §7 固有残余）。
- `/set-window-here` 受 `allowedUsers` 约束；名单为空时任何能给 bot 发私聊的人都能抢窗口。

## 10. 参考

- iLink 协议：<https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md>
- dsh-im：`src/channels/weixin/weixin-api.mjs`、`weixin-runtime.mjs`（仅行为参考）
- dsh-im issues #151、#484、#599（主动投递/配额实测）
