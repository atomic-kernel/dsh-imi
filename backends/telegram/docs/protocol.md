# Telegram backend 协议调研

> 本文是 `backends/telegram` 的实现依据：Telegram Bot API 的接入、长轮询、
> 入站过滤、引用/话题、发送与限流，以及映射到 dsh-imi backend 合同的结论。
>
> 参考实现：[`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im) 的
> `src/channels/telegram/{telegram-api,telegram-runtime,telegram-rich-message}.mjs`
> （commit `f59d193`，MIT）。本文只记录协议与取舍，不复制其会话/命令/卡片业务层。
> 平台文档：<https://core.telegram.org/bots/api>。

## 1. 定位与边界

- Telegram backend 通过 **Bot API** 接入一个 bot 账号。
- 只支持文本：私聊全部消息，群聊只接受真正 `@bot` 或回复 bot 的消息。
- 纯图片/文件/语音/贴纸等没有文字的消息不调用 core；文字 + 附件只送文字。
- 会话、命令、审批/问卷、preset、输出流控全部由 dsh-imi core 负责。
- `/set-window-here` 是唯一 backend 自有命令（窗口固定），core 完全无感知（§4.7、§5.4）。
- 一个进程只登录一个 bot；多个 bot 用多个 profile/进程。
- 首版不做 inline keyboard、callback query、富文本、媒体、编辑/删除消息。

## 2. 凭据与登录

### 2.1 BotFather

1. 在 Telegram 里对 [@BotFather](https://t.me/BotFather) 发送 `/newbot`；
2. 设置显示名和以 `bot` 结尾的用户名；
3. 取得 **Bot Token**（形如 `123456789:AA...`）。

Bot Token 就是登录凭据。backend 只从环境变量读取，不写配置、日志、偏好或磁盘。

### 2.2 环境变量

默认：

- `DSH_IMI_TELEGRAM_BOT_TOKEN`

可以用 `botTokenEnv` 改成别的名字。缺少 token 时 `start` 直接失败。

### 2.3 登录检查

`backends/telegram/login/check.mjs` 是独立脚本：调用 `getMe`，只打印 bot 的
`id` / `username` / 显示名，不打印 token：

```sh
node backends/telegram/login/check.mjs
node backends/telegram/login/check.mjs --token <token> --json
```

失败退出码为 1，错误写 stderr。

## 3. 连接：long polling

### 3.1 不使用 webhook

首版固定使用 `getUpdates` 长轮询，不需要公网、HTTPS 证书或回调服务。

- `getUpdates` 参数：
  ```json
  {
    "offset": 123456,
    "timeout": 25,
    "limit": 100,
    "allowed_updates": ["message"]
  }
  ```
- HTTP 超时应大于长轮询时间（约 `timeout + 10` 秒）。
- 收到 update 后，`offset = update_id + 1`；下一次请求用新 offset 确认已处理。
- 启动时若本地没有 cursor，先请求一次 `offset: -1, timeout: 0` 取最后一条 update，
  cursor 设为 `last.update_id + 1`，避免把历史消息重新灌入 core。
- cursor 持久化到状态文件；重启后从 cursor 继续。
- 同一 token 不能同时有两个 `getUpdates` 消费者，否则 Telegram 返回 409。
- 如果该 bot 配置了 webhook，`getUpdates` 会失败（409）。启动时用
  `getWebhookInfo` 检查，发现非空 `url` 就明确报错，让用户先移除 webhook。

### 3.2 API 入口与认证

- base URL：`https://api.telegram.org/`。
- 方法 URL：`https://api.telegram.org/bot<token>/<method>`。
- token 在 URL 里，**不要打印完整请求 URL、fetch error 或 token**。
- 可选 `baseUrl` 允许私有 Bot API 网关；默认必须是 HTTPS，回环地址允许 HTTP。
- 首版用 Node 原生 `fetch`；不额外引入 SDK。

## 4. 入站消息

### 4.1 update 类型

只处理 `update.message`。以下忽略：

- `edited_message`、`channel_post`、`inline_query`、`callback_query`（首版无卡片）；
- `message.from.is_bot === true`（bot 自己/其他 bot）；
- chat 类型不是 `private` / `group` / `supergroup` 的消息；
- 空文本、纯附件、系统消息、被 `allowedUsers` 拒绝的发送者。

### 4.2 关键字段

| 字段 | 用途 |
|---|---|
| `update.update_id` | cursor、去重 |
| `message.message_id` | 引用/回复、固定回执的引用对象 |
| `message.from.id` | sender id；用于白名单、bot 自过滤 |
| `message.from.username` | `@bot` 文本判定 |
| `message.chat.id` | 固定窗口 chat_id |
| `message.chat.type` | `private` / `group` / `supergroup` |
| `message.text` | 文本正文 |
| `message.caption` | 媒体消息的文字说明（有 caption 也送文字） |
| `message.entities` / `caption_entities` | mention / bot_command 判定 |
| `message.reply_to_message` | 引用快照、是否回复 bot |
| `message.message_thread_id` | forum topic 路由 |
| `message.quote` | 引用回复的局部引文（可选） |

同一 `update_id` 去重；LRU 保留近期 id。cursor 已确认的 update 不会重复投递，
但崩溃窗口/状态回退可能重复，仍应去重。

### 4.3 是否 addressed

- `private`：所有对 bot 的消息都算 addressed。
- `group` / `supergroup`：满足任一条件：
  1. `message.entities` 或 `caption_entities` 中有 `mention`，文本为 `@<botUsername>`；
  2. 有 `text_mention`，其 `user.id === botId`；
  3. `bot_command` 实体文本类似 `/cmd@<botUsername>`；
  4. `message.reply_to_message.from.id === botId`。
- **不能用**“正文里出现 `@bot` 字样”冒充 mention；必须以 entities 为准。
- 群聊隐私模式下，BotFather 可能只把 mention/命令/回复 bot 的消息投递给 bot；
  未配置 `setPrivacy` 时这是平台前提。

### 4.4 正文清洗

- 正文取 `message.text ?? message.caption ?? ''`。
- 群聊中剥掉正文里属于 bot 的 `@<username>`（大小写不敏感，要求前后是边界；
  `/cmd@<username>` 的 `@` 后缀紧贴命令名，也一并剥离）；引用块里的 `@bot` 不剥。
- 剥掉后为空（只 `@bot`、只有附件）不调用 core。
- 多行仍是一条输入；不拆分、不合并。

### 4.5 引用拼装

优先从 `message.reply_to_message`（或 `external_reply`）取被引用消息的
`text` / `caption`；也可用 `message.quote.text`。拼成：

```text
> 引用内容（每行以 "> " 开头）
正文
```

- 引用内容可截断（建议 2000 字符），每行必须以 `> ` 开头；
- 引用缺失（媒体无文字、消息已删除）时省略引用块，只送正文；
- 引用内容里的 `@bot` 不剥。

### 4.6 话题（forum topic）

- `message.message_thread_id` 是 topic id；出站 `sendMessage` 必须带
  `message_thread_id`，否则会发到 General。
- 固定窗口保存 `{ chatId, messageThreadId }`；未带 thread 的普通群/私聊不传该字段。
- **topic 是窗口身份的一部分**：同一群的不同 topic 视为不同窗口；重固定到另一个
  topic 会切窗，旧 topic 的普通消息随之静默忽略。

### 4.7 窗口固定（`/set-window-here`）

语义见 [backend-contract §15](../../../docs/design/backend-contract.md)。实现要点：

- **身份**：`windowKey = chatId + message_thread_id`（无 thread 时精确省略后缀）。
- **bootstrap**：启动后第一条会调用 `input` 的有效消息把其所在 chat/topic 固定为窗口，
  无回执；`allowedUsers` 拒绝、未 addressed、纯附件、剔 `@bot` 后为空等消息不触发固定。
- **命令截获**：剔除 `@bot` 后的正文（**引用拼装之前**）trim 后恰好等于
  `/set-window-here` 才算命令；引用回复的正文恰为命令也命中；用户手打 `> ` 行属正文；
  带参数/多余文字/多行/大小写不同都不算。群里的命令同样要过 addressed 过滤
  （`@bot`、`/set-window-here@<bot>` 或回复 bot），裸命令收不到。
- **任何聊天**的有效该命令都会把窗口固定/重固定到该聊天并回执；命令不调用 `input`。
  同窗口 no-op 重固定也回执。命令受 `allowedUsers` 约束（过滤先于截获）。
- **其它窗口**：普通消息静默忽略——不调用 `input`、不回复、不提示旧窗口。
- **不持久化**：重启回到未固定态，由首条有效输入自愈。
- **引用锚点**：只跟随进入 `input` 的消息；命令消息只可作为固定回执自身的引用对象。

## 5. 出站发送

### 5.1 sendMessage

```json
{
  "chat_id": 123456,
  "text": "...",
  "link_preview_options": { "is_disabled": true },
  "message_thread_id": 42,
  "reply_parameters": {
    "message_id": 789,
    "allow_sending_without_reply": true
  }
}
```

- 首版**不设置 `parse_mode`**，按纯文本发送；模型输出的 Markdown 原样显示。
  这是为了避免 MarkdownV2 的转义错误；后续要做富文本再单独加 HTML 转换。
- `outboundQuote: none`：不设置 `reply_parameters`。
- `outboundQuote: last-input`：第一段带最后一条**进入 `input` 的**入站消息的
  `reply_parameters`；命令重固定后旧窗口锚点不再引用，命令消息只可作为固定回执
  自身的引用；后续分段不带，避免每段都引用。
- `message_thread_id` 每段都带。
- 回复目标消息被删除时 `allow_sending_without_reply: true` 仍会发送（不引用）。

### 5.2 分段

- 单条文本官方上限 **4096** 字符（按 entities 解析后的长度）；实现按 **4000**
  UTF-16 单元切，给回复/边界留余量。
- 分段必须无损：`join('') === 原文`；优先在换行/空格切；不拆代理对/CRLF；
  footer 所在最后一行放得下时整体保留。
- 一条逻辑消息的多个物理消息连续发送，不被其他 `send` 插队；调用顺序 = 气泡顺序。
  固定回执也走同一条 backend 内部串行链，不会与在途 `send` 并发调用平台 API。

### 5.3 限流与错误

- Telegram 对**每个 chat** 的新消息有限制（群聊约 20 条/分钟；全 bot 约 30 条/秒）。
- backend 维护 per-chat 发送预算（默认 15 条/分钟），没有槽位时等待；
  等待受 `sendTimeoutMs` 约束，超时返回 false。
- HTTP 429 的 `parameters.retry_after` 是秒数；在发送预算内可重试一次/数次，
  总等待不得超过该逻辑消息的 deadline。
- 其它错误（400/403/500/网络）记录日志并返回 false；不盲目重发，避免重复消息。
- 发送失败不抛到 core；`send` 返回 false，由 core 发 `[发送失败] 消息未送达。`。

### 5.4 固定回执与串行点

- 回执文本固定为 `[窗口] 已固定在此处。`，发到命令所在 chat/topic；无 footer、
  不进 core、不产生 `Sent` 事件；同窗口 no-op 重固定同样回执。
- 回执与 `imi_backend_send` 走**同一个出站串行点**（backend 内部单 promise 链），
  互不并发；core 的「上次 settle 后才发起下次 `send`」合同不变。
- 回执计入该 chat 的 per-chat 发送预算；自身复用 `send` 的超时口径
  （deadline + `AbortController`）。超时/失败只记日志，不重试、不回滚固定。
- 顺序推论：重固定时在途 `send`（旧 target 快照）完成后回执才投递，回执恰为新窗口
  第一条物理消息。
- **stop**：置 `stopped` → 解除挂死回执 → abort 在途 `send`/回执 → 串行链上排队的
  `send` 以 `false` settle、回执跳过 → 有界等待链排空后 flush 状态。

## 6. 映射到 dsh-imi backend 合同

| 合同 | Telegram 实现 |
|---|---|
| `imi_backend_start(config, context)` | 校验 logger/token/config；`getMe`；`getWebhookInfo` 冲突检查；载入 cursor/seen；启动后台 long polling；返回 |
| `imi_backend_stop()` | abort 长轮询；在途/排队 `send` resolve false；放弃排队回执；有界排空串行链；flush 状态；之后不再调用 input |
| `imi_backend_send(text)` | 4000 分段顺序发送（core 保证串行调用）；按固定窗口发送；有限时间返回 boolean |
| 入站过滤 | 见 §4；一条有效气泡只调用一次注入的 `input` |
| 引用 | §4.5；锚点只跟随进入 `input` 的消息 |
| 窗口固定 | 首条有效输入（bootstrap）或 `/set-window-here`（命令）；固定后其它窗口静默忽略；不持久化 |
| 输出点 | 固定窗口 `{chatId, messageThreadId}`；唯一写入点 = 窗口固定；发送本身不移动 |
| 固定回执 | `[窗口] 已固定在此处。`；与 `send` 共用内部串行链；计入 chat 预算；失败只记日志 |
| 去重 | `update_id` LRU + cursor 持久化 |
| 串行 | core 保证 `send` 串行调用；调用顺序 = 物理气泡顺序；回执走同一 backend 内部串行点 |
| 无输出点 | 返回 false |
| 日志 | `context.logger`，前缀 `[dsh-imi:backend:telegram]`；不打印 token |

## 7. 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: telegram
    botTokenEnv: DSH_IMI_TELEGRAM_BOT_TOKEN
    allowedUsers: []          # Telegram user id 列表；空 = 不限制
    outboundQuote: none       # none | last-input
    stateFile: ~/.dsh-imi/telegram-state.json
    baseUrl: https://api.telegram.org/
    longPollTimeoutMs: 25000
    sendTimeoutMs: 30000
    sendLimitPerMinute: 15    # 每个 chat 的新消息预算
    # 通用键
    provider: deepseek-official
    model: deepseek-flash
```

- `botTokenEnv`：读取 token 的环境变量名。
- `allowedUsers`：按 `message.from.id`（字符串化）过滤，私聊/群聊都生效。
- `outboundQuote`：`none` 不引用；`last-input` 第一段引用最后一条进入 `input` 的
  入站消息（命令消息只作为固定回执自身的引用）。
- `stateFile`：cursor + 近期 update id；原子写入、权限 0600。
- `baseUrl`：可选；默认官方 Bot API；私有网关需可信。
- `longPollTimeoutMs` / `sendTimeoutMs` / `sendLimitPerMinute`：见上。
- 未知键忽略；`markdown` 首版不改变发送格式（纯文本）。

## 8. 登录/检查目录

`backends/telegram/login/`：

- `check.mjs`：读取 token（env 或 `--token`），调用 `getMe`，打印脱敏 bot 信息；
  不打印 token，不写凭据。
- `README.md`：BotFather 建 bot、环境变量、检查、webhook 冲突排查。

Telegram 没有扫码登录；Bot Token 就是凭据。

## 9. 测试

- 通过注入 fake `fetch` / fake API / fake clock 测试，不访问真实 Telegram：
  - token 校验、getMe、getWebhookInfo；
  - 私聊、群 mention（mention/text_mention/bot_command）、回复 bot；
  - bot 自过滤、allowedUsers、空文本、纯附件、重复 update；
  - 引用块格式、@bot 剥离、thread/topic；
  - 窗口固定：bootstrap、命令截获/重固定/同窗 no-op 回执、其它窗口静默忽略、
    引用命令识别、手打 `> ` 行与带参数非命令、topic 区分、allowedUsers 拒命令；
  - 回执排序/超时/stop：回执排在在途 send 之后、回执超时放弃、stop 跳过排队
    send 与回执、deadline 排队期 fire、D5 锚点规则；
  - 4000 分段无损、顺序、同一逻辑消息连续；
  - 429 重试/预算、失败返回 false；
  - stop 后不调用 core、未完成 send false；
  - 状态文件 cursor/seen 读写。
- 真机验证需要 BotFather token 和一个测试群；不纳入 `node --test`。

## 10. 风险与未决

- 长轮询与发送共享 HTTP 连接时可能互相拖慢；首版用原生 fetch，若出现超时再引入
  独立 dispatcher/连接池。
- 群限流 20 条/分钟与 dsh-imi 默认 `outputIntervalSec=0` 的多气泡回合冲突；
  建议 `/show-tools ^$ 0` 或 `/output-interval`。
- 群聊隐私模式可能收不到未 mention 的消息；这是平台行为。
- 纯文本不渲染 Markdown；富文本/卡片需要后续单独实现。
- 代理支持取决于 Node 版本/环境；首版不内建代理。
- webhook 已配置时只能报错，不能静默抢占。

## 11. 参考

- Telegram Bot API：<https://core.telegram.org/bots/api>
- dsh-im：`src/channels/telegram/telegram-api.mjs`、`telegram-runtime.mjs`（仅行为参考）
- 参考实现的 Telegram 全功能约 4.3k 行；本 backend 只实现文本、引用、话题和串行发送。
