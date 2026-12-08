# QQ backend 协议调研

> 本文是 `backends/qq` 的实现依据：QQ 开放平台 Bot 的接入、入站/出站协议、
> 平台限制，以及映射到 dsh-imi backend 合同的结论。
>
> 参考实现：[`xmanrui/dsh-im`](https://github.com/xmanrui/dsh-im) 的
> `src/channels/qq/{qq-runtime,qq-mention,markdown-reply}.mjs`（commit `f59d193`，MIT）。
> 官方 SDK：`@tencent-connect/qqbot-nodejs@1.1.0`（MIT，依赖 `ws`）。
> 本文只记录协议与取舍，不复制 dsh-im 的会话/命令/审批业务层。

## 1. 定位与边界

- QQ Bot 是 dsh-imi 的一个 backend：只负责 QQ 连接、过滤、`@` 判定、引用拼装、
  输出点、分段、发送队列。
- 会话、命令、审批/问卷、preset、输出流控全部由 dsh-imi core 负责。
- 只支持文本；图片/文件/语音/富文本不进入 core。纯附件消息不调用 `imi_core_input()`。
- 一个进程只登录一个 QQ Bot 账号，对应 dsh-imi 的单窗口模型。

## 2. 接入与连接

### 2.1 凭据

在 [QQ 开放平台](https://q.qq.com/) 创建机器人后获得：

- `AppID`
- `AppSecret`

两者由 backend 从环境变量读取，默认：

- `DSH_IMI_QQ_APP_ID`
- `DSH_IMI_QQ_APP_SECRET`

不把 Secret 写入配置、日志、偏好或窗口状态。

### 2.2 SDK 连接

使用官方 SDK：

```js
import { QQBot } from '@tencent-connect/qqbot-nodejs'

const bot = new QQBot({
  appId,
  appSecret,
  accountId: 'dsh-imi-qq',
  transport: 'websocket',
  tokenPrefetch: 'sync',
  markdownSupport: false,
})
```

- `tokenPrefetch: 'sync'`：启动时先取 token，凭据错误立即暴露（backend `start` 可失败）。
- SDK 负责 access token 缓存/刷新、WebSocket 网关、心跳、`RESUME`、重连。
- 事件：`ready`、`resumed`、`error`、`message`。
- `bot.start(abortSignal)` 启动；`bot.stop()` 停止。
- 可选 `sessionPersistence`（文件 KV）缩短重启恢复时间；不是首版必需。

### 2.3 平台事件与入站消息

SDK 归一化后的 `msg` 关键字段：

| 字段 | 说明 |
|---|---|
| `kind` | `c2c` / `group`（`guild`/`dm` 不支持） |
| `senderId` | 发送者 openid（群里是 `member_openid`，不是 QQ 号） |
| `content` | 文本正文，可能含 `<@!id>` mention 标记 |
| `messageId` | 平台消息 id，用于去重 |
| `timestamp` | ISO 时间 |
| `groupOpenid` | 群 openid（`kind === 'group'`） |
| `mentions` | 群消息的 mention 列表，含 `is_you` |
| `rawEventType` | 原始事件类型，如 `GROUP_AT_MESSAGE_CREATE`、`C2C_MESSAGE_CREATE` |
| `refMsgIdx` | 被引用消息 id |
| `msgElements` | 引用快照；`msgElements[0].content` 是被引用正文 |
| `attachments` | 附件元数据；dsh-imi 忽略 |

### 2.4 是否 addressed（只有 addressed 才进 core）

- 私聊（`c2c`）：所有对 bot 的消息都算 addressed。
- 群聊（`group`）：只有真正 `@bot` 才算。判定优先级：
  1. `rawEventType === 'GROUP_AT_MESSAGE_CREATE'`；
  2. `mentions` 中存在 `is_you === true`；
  3. 正文/原始 `raw.content` 里的 `<@!id>`，且 id 属于 bot（`mentions` 里的 bot openid，
     或 `ready` 事件里的 `user.id`）。
- **不能**用“正文出现 `@bot` 字样”冒充 mention。
- 剔除正文中所有属于 bot 的 `<@!id>`（包括多个），保留其他用户的 `@`。
- 剔除后正文为空（只 `@bot`、只有附件）不调用 core。
- bot 自己发的消息、系统/入群/撤回/编辑等事件忽略。
- 同一条 `messageId` 去重（SDK 重连可能重复回调）；LRU 保留近期 id。

### 2.5 引用拼装

当 `refMsgIdx` 存在且 `msgElements[0].content` 有文本时：

```text
> 引用内容（每行以 "> " 开头）
正文
```

- 引用内容可以截断，但每行必须以 `> ` 开头，中间不能出现非 `> ` 开头的空行。
- 引用内容里的 `@bot` **不剔除**；正文先剔除 `@bot` 再拼引用。
- 引用缺失（图片/文件/非文本）时省略引用块，只送正文。

## 3. 出站发送

### 3.1 回复目标

SDK 的 `msg.replyTarget` 形如：

```js
{ scope: 'c2c', targetId: '<openid>' }
{ scope: 'group', targetId: '<groupOpenid>' }
```

backend 自己维护输出点（最后一个有效输入）：

- 私聊：`{ scope: 'c2c', targetId: senderId }`
- 群聊：`{ scope: 'group', targetId: groupOpenid }`

调用 `imi_core_input()` 之前更新输出点；发送本身不移动输出点。

### 3.2 被动回复与主动消息

QQ 的被动回复必须带**入站消息的 `msg_id`**，并按 `msg_seq` 递增；有窗口和条数限制
（dsh-im 代码口径）：

| 场景 | 条数上限 | 时间窗口 |
|---|---|---|
| C2C 私聊 | 4 条 / 每个 `msg_id` | 60 分钟 |
| 群聊 | 5 条 / 每个 `msg_id` | 5 分钟 |

SDK 默认 `ReplyLimiter` 口径是 4 条 / 小时，实际以平台权限为准。

- 最后一次有效输入的 `messageId` + 接收时间就是被动回复目标。
- 超出条数或窗口后，只能发主动消息；主动消息有额度、经常被拒。
- 首版策略：优先被动回复；被动不可用时尝试主动；主动失败返回 `false`，由 core 发
  `[发送失败] 消息未送达。`，不重放。
- **重要**：dsh-imi 默认 `outputIntervalSec = 0` 且工具卡可见，一个多工具回合可能产生
  5–10 条逻辑消息，容易撞上 4/5 条上限。部署文档必须建议：
  - `/show-tools ^$ 0`（隐藏工具卡）或 `/output-interval` 聚合；
  - 或者接受超限后的主动消息失败。
  首版不为此改 core。

### 3.3 文本与 Markdown

- 未审核的机器人**不要开 Markdown**：`markdownSupport: false`，用 `sendText` 发纯文本。
- 如果后续拿到 Markdown 权限，可以走 `msg_type=2`；平台拒绝时逐条回退纯文本。
- 首版只做纯文本。
- 内容按约 **4500 字符**分段（dsh-im 的 `DEFAULT_CHUNK_LIMIT`），分段必须无损：
  `join('') === 原文`；不拆代理对；尽量在换行处切；footer 所在最后一行若放得下就整体保留。
- 一条逻辑消息的多个物理气泡连续发送，不与其他 `send` 调用插队。

### 3.4 错误

- SDK `ApiError` 带 `httpStatus`/`bizCode`。
- 发送失败不抛到 core：记录日志，返回 `false`。
- 连接错误由 SDK/重连处理；`error` 事件记录日志。
- 不记录 AppSecret、access token、完整请求体。

## 4. 映射到 dsh-imi backend 合同

| 合同 | QQ 实现 |
|---|---|
| `imi_backend_start(config, context)` | 校验 `context.logger`、AppID/Secret、配置；创建 `QQBot`；注册事件；`bot.start()`；连接失败抛错或后台重连 |
| `imi_backend_stop()` | abort、`bot.stop()`、清空队列；之后不再调用 core |
| `imi_backend_send(text)` | 入内部 FIFO；按输出点分段发送；返回 boolean；有限时间（建议 30s）内返回 |
| 入站过滤 | 见 §2.4 |
| 引用 | 见 §2.5 |
| 输出点 | 见 §3.1 |
| 去重 | `messageId` LRU |
| 并发 | 内部单消费者；调用顺序 = 气泡顺序；同一逻辑消息分片连续 |
| 无输出点 | 返回 `false` |
| 日志 | `context.logger`，前缀 `[dsh-imi:backend:qq]` |

## 5. 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: qq
    appIdEnv: DSH_IMI_QQ_APP_ID
    appSecretEnv: DSH_IMI_QQ_APP_SECRET
    allowedUsers: []        # openid 列表；空 = 不限制
    outboundQuote: none     # none | last-input
    connectTimeoutMs: 20000
    sendTimeoutMs: 30000
    # 通用键
    provider: deepseek-official
    model: deepseek-flash
```

- `allowedUsers`：按 `senderId`（openid）过滤；群聊和私聊都生效。
- `outboundQuote`：`none` 不额外做视觉引用；`last-input` 预留“引用最后一条入站”。
  首版两种取值都走纯文本 `sendText`，`last-input` 与 `none` 行为相同；被动回复始终优先且
  始终带 `msg_id`，不会因该配置改发主动消息。
- `markdownSupport` 首版不暴露，固定 false。
- 未知键忽略。

## 6. 登录/凭据检查目录

`backends/qq/login/` 提供独立脚本：

- `login/check.mjs`：读取 AppID/AppSecret（env 或参数），调用
  `POST https://bots.qq.com/app/getAppAccessToken`，打印脱敏成功信息和过期时间；
  失败退出码非 0。
- 不写凭据文件（避免在磁盘保存 AppSecret）；文档告诉用户把两个环境变量配好。
- QQ 没有类似微信扫码的个人号登录；AppID/AppSecret 就是登录凭据。

## 7. 测试

- 通过注入 `createBot` 假件测试，不访问真实 QQ：
  - c2c 消息直接进 core；群消息未 @ 不进；`GROUP_AT_MESSAGE_CREATE`/`is_you`/`<@!id>` 三种判定；
  - 剔除多个 bot mention，保留其他人的 `@`；
  - 引用块格式（每行 `> `，引用里的 `@bot` 不剔除）；
  - 输出点移动（私聊↔群）；
  - 超长消息分段、顺序、并发调用、同一逻辑消息连续；
  - 被动回复条数/窗口用尽后回退主动；主动失败返回 false；
  - `stop` 后不再调用 core，未完成 send 返回 false；
  - 重复 messageId 去重。
- 真机验证需要 QQ 开放平台机器人、沙箱/测试群；不纳入 `node --test`。

## 8. 风险与未决

- 被动回复额度与 dsh-imi 多气泡输出的冲突（见 §3.2），首版靠文档/配置缓解。
- 群聊需要把机器人加入群并 @；沙箱只对测试成员生效。
- Markdown 需要审核权限；首版纯文本。
- SDK 重连可能重复投递，必须去重。
- 主动消息额度不透明，失败时只能 `false`。

## 9. 参考

- QQ 开放平台：<https://q.qq.com/>
- SDK：`@tencent-connect/qqbot-nodejs`（USAGE.md 的“平台限制与最佳实践”）
- dsh-im：`src/channels/qq/qq-runtime.mjs`、`qq-mention.mjs`、`markdown-reply.mjs`、
  `qq-bridge.mjs`（仅行为参考）
