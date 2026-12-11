# Telegram backend

> `telegram` 是 dsh-imi 的 Telegram Bot backend：只负责 Bot API 长轮询、入站过滤、
> `@` 判定、引用拼装、话题路由、窗口固定（`/set-window-here`）、分段和串行发送。
> 会话、命令、审批/问卷、preset 由 dsh-imi core 负责。
>
> 协议与取舍见 [protocol.md](protocol.md)；通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`telegram`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
cd <dsh-imi源码目录>
dsh plugin --profile dsh-imi-telegram add <dsh-imi源码目录>
dsh --profile dsh-imi-telegram
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: telegram`
和下面的配置。一个进程只登录一个 Telegram bot；不同 bot 用不同 profile 或环境变量。

## 凭据

对 [@BotFather](https://t.me/BotFather) 发送 `/newbot`，取得 Bot Token。backend 只从
环境变量读取，不写配置、偏好、日志或磁盘：

```sh
export DSH_IMI_TELEGRAM_BOT_TOKEN='123456789:AA...'
```

变量名可以用 `botTokenEnv` 改成别的名字。缺少 token 时 `start` 直接失败。

### 登录检查

`login/check.mjs` 调用 Bot API `getMe`，只打印 bot 的 `id` / `username` / 名称，
不打印 token，不写凭据文件：

```sh
# 使用环境变量
node backends/telegram/login/check.mjs

# 显式传 token（注意 shell history）
node backends/telegram/login/check.mjs --token <token>

# JSON 输出
node backends/telegram/login/check.mjs --json

# 帮助
node backends/telegram/login/check.mjs --help
```

失败时退出码为 1，错误写 stderr。详细说明见 [login/README.md](../login/README.md)。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: telegram
    # Telegram backend 独有配置
    botTokenEnv: DSH_IMI_TELEGRAM_BOT_TOKEN
    allowedUsers: []        # Telegram user id 列表；空 = 不限制
    outboundQuote: none     # none | last-input
    stateFile: ~/.dsh-imi/telegram-state.json
    baseUrl: https://api.telegram.org/
    longPollTimeoutMs: 25000
    sendTimeoutMs: 30000
    sendLimitPerMinute: 15
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    # 建议：减少一个回合的气泡数，避免撞群限流
    outputIntervalSec: 0
```

- `botTokenEnv`：读取 Bot Token 的环境变量名。
- `allowedUsers`：按发送者 Telegram user id（字符串）过滤，私聊和群聊都生效；
  空数组 = 不限制。**不要**用 username，username 可改。**名单为空时，任何群成员
  都可以用 `/set-window-here` 抢走窗口。**
- `outboundQuote`：`none` 不额外引用；`last-input` 第一段引用最后一条进入 core 的
  入站消息（命令消息只可作为固定回执自身的引用）。
- `stateFile`：长轮询 cursor + 近期 update id 去重；原子写入、权限 `0600`。
- `baseUrl`：默认官方 `https://api.telegram.org/`；私有 Bot API 网关需可信。
- `longPollTimeoutMs`：单次 `getUpdates` 长轮询时间，默认 25000ms。
- `sendTimeoutMs`：一条逻辑消息从调用到完成的总预算，默认 30000ms；固定回执也用它
  作为默认超时预算。
- `sendLimitPerMinute`：每个 chat 的新消息预算，默认 15 条/分钟（1–30）。
- 未知键忽略；`markdown` 首版不改变发送格式（纯文本）。

## 启动

```sh
export DSH_IMI_TELEGRAM_BOT_TOKEN='...'
dsh --profile dsh-imi-telegram
```

Telegram 没有扫码登录；Bot Token 就是凭据。启动时会调用 `getMe` 校验 token，
并用 `getWebhookInfo` 检查 webhook 冲突。

## 行为

- **私聊**：对端发给 bot 的所有文本消息都进 core；媒体消息的 caption 作为文本。
- **群聊**：只有真正 `@bot` 或回复 bot 的消息才进 core。判定依据平台 entities：
  `mention` / `text_mention` / `bot_command`，或 `reply_to_message.from.id === botId`；
  正文里只出现 `@bot` 字样不算。
- **过滤**：忽略 bot 自己/其他 bot、非 private/group/supergroup、`allowedUsers` 外、
  剔除 `@bot` 后为空、纯附件消息；同一 `update_id` 去重。
- **窗口固定**：启动后首条有效输入所在的 chat（含 topic）成为固定窗口；之后普通输入
  不再移动它。其它 chat/topic 的普通消息**静默忽略**（不进 core、不回复、无提示）。
  `/set-window-here` 是唯一例外：剔除 `@bot` 后的正文 trim 后恰好等于命令（单行、
  无参数、小写）时，backend 把窗口固定/重固定到该聊天并回执；命令本身不进 core。
  平台引用不阻碍识别，用户手打 `> ` 行属正文（不算命令）。同窗口 no-op 重固定也回执。
- **回执**：固定文本 `[窗口] 已固定在此处。`，发给命令所在聊天；无 footer、不产生
  core 事件；与 `send` 共用同一条出站串行链（重固定时排在旧窗口在途 send 之后），
  计入该 chat 的发送预算；超时/失败只记日志，不回滚固定。
- **引用**：被引用消息的文本会拼成每行 `> ` 开头的引用块，再拼接正文；
  引用里的 `@bot` 不剥，纯附件/缺失引用省略引用块。引用锚点只跟随进入 core 的消息，
  命令消息只作为固定回执自己的引用对象。
- **话题**：forum topic 的 `message_thread_id` 进入固定窗口和所有出站分段；
  同一群的不同 topic 是不同窗口（重固定到另一个 topic 会切窗）。
- **输出点**：固定窗口（私聊/群 + topic）；核心的 `send` 发给该点。
  发送本身不移动输出点；固定不持久化（重启后首条有效输入自愈）；
  没有固定窗口时 `send` 返回 `false`。
- **发送**：core 串行调用 `send`（上次 settle 后才发起下次）；backend 为顺序 async 实现：
  按 4000 UTF-16 字符无损分段（不拆代理对/CRLF，
  尽量按换行切，footer 所在最后一行放得下就整体保留）。同一逻辑消息的分片连续发送；
  调用顺序即物理气泡顺序，无内部发送队列；固定回执也走 backend 内部串行链。
- **限流**：按 chat 维护 15 条/分钟预算；429 带 `retry_after` 时在 deadline 内重试；
  超时/失败返回 `false`，由 core 发 `[发送失败] 消息未送达。`。
- **停止**：`stop` 后不再调用 core；在途或排队的 `send` 以 `false` 结束；
  排队中的回执放弃，串行链有界排空后返回。

## 限制与建议

- 首版只支持纯文本；图片、文件、语音、贴纸、富文本、Markdown 渲染、inline keyboard、
  callback query、消息编辑/删除都不支持。
- 群聊约 20 条/分钟，dsh-imi 默认 `outputIntervalSec = 0` 且工具卡可见，
  多工具回合容易撞限流。建议部署时用 `/show-tools ^$ 0` 或 `/output-interval <秒>` 聚合。
- 群聊必须把 bot 拉进群并真正 `@`（或回复 bot 的消息）；隐私模式下未 mention 的消息
  可能收不到。群里的 `/set-window-here` 同样要过 addressed 过滤：`@bot`、
  `/set-window-here@<bot>` 或回复 bot 的消息才算，裸命令收不到。
- 如果 bot 配置了 webhook，`getUpdates` 会冲突；启动会报错，需要先在原服务移除 webhook。
- 代理行为取决于 Node 版本/环境；首版不内建代理。
- 真机联调需要 BotFather token 和测试群；不纳入自动化测试。

## 测试

```sh
node --test backends/telegram/tests/*.test.mjs
```

测试全部通过注入 fake `fetch`/fake API 运行，不访问真实 Telegram、不绑定全局 core 端口、
不写凭据。覆盖 token 校验、长轮询/cursor、私聊/群 mention、引用、topic、白名单、去重、
窗口固定/命令截获/回执/静默忽略、串行链与 stop、分段顺序、429/预算、失败返回。

## 相关文档

- [协议与取舍](protocol.md)
- [登录/检查指导](../login/README.md)
- [backend 合同](../../../docs/design/backend-contract.md)
- [命令与配置](../../../docs/requirements/commands-and-config.md)
