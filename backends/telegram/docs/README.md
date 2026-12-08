# Telegram backend

> `telegram` 是 dsh-imi 的 Telegram Bot backend：只负责 Bot API 长轮询、入站过滤、
> `@` 判定、引用拼装、话题路由、输出点、分段和发送队列。会话、命令、审批/问卷、
> preset 由 dsh-imi core 负责。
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
  空数组 = 不限制。**不要**用 username，username 可改。
- `outboundQuote`：`none` 不额外引用；`last-input` 第一段回复最后一条入站消息。
- `stateFile`：长轮询 cursor + 近期 update id 去重；原子写入、权限 `0600`。
- `baseUrl`：默认官方 `https://api.telegram.org/`；私有 Bot API 网关需可信。
- `longPollTimeoutMs`：单次 `getUpdates` 长轮询时间，默认 25000ms。
- `sendTimeoutMs`：一条逻辑消息从入队到完成的总预算，默认 30000ms。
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
- **引用**：被引用消息的文本会拼成每行 `> ` 开头的引用块，再拼接正文；
  引用里的 `@bot` 不剥，纯附件/缺失引用省略引用块。
- **话题**：forum topic 的 `message_thread_id` 进入输出点，所有出站分段都带该字段；
  不带会落到 General。
- **输出点**：最后一个有效输入点（私聊/群 + topic）；核心的 `send` 发给该点。
  发送本身不移动输出点；没有输出点时 `send` 返回 `false`。
- **发送**：内部 FIFO 单消费者，按 4000 UTF-16 字符无损分段（不拆代理对/CRLF，
  尽量按换行切，footer 所在最后一行放得下就整体保留）。同一逻辑消息的分片连续发送；
  并发 `send` 的物理气泡顺序等于调用顺序。
- **限流**：按 chat 维护 15 条/分钟预算；429 带 `retry_after` 时在 deadline 内重试；
  超时/失败返回 `false`，由 core 发 `[发送失败] 消息未送达。`。
- **停止**：`stop` 后不再调用 core，未完成的 `send` 以 `false` 结束。

## 限制与建议

- 首版只支持纯文本；图片、文件、语音、贴纸、富文本、Markdown 渲染、inline keyboard、
  callback query、消息编辑/删除都不支持。
- 群聊约 20 条/分钟，dsh-imi 默认 `outputIntervalSec = 0` 且工具卡可见，
  多工具回合容易撞限流。建议部署时用 `/show-tools ^$ 0` 或 `/output-interval <秒>` 聚合。
- 群聊必须把 bot 拉进群并真正 `@`；隐私模式下未 mention 的消息可能收不到。
- 如果 bot 配置了 webhook，`getUpdates` 会冲突；启动会报错，需要先在原服务移除 webhook。
- 代理行为取决于 Node 版本/环境；首版不内建代理。
- 真机联调需要 BotFather token 和测试群；不纳入自动化测试。

## 测试

```sh
node --test backends/telegram/tests/*.test.mjs
```

测试全部通过注入 fake `fetch`/fake API 运行，不访问真实 Telegram、不绑定全局 core 端口、
不写凭据。覆盖 token 校验、长轮询/cursor、私聊/群 mention、引用、topic、白名单、去重、
分段顺序、429/预算、失败返回、`stop` 生命周期。

## 相关文档

- [协议与取舍](protocol.md)
- [登录/检查指导](../login/README.md)
- [backend 合同](../../../docs/design/backend-contract.md)
- [命令与配置](../../../docs/requirements/commands-and-config.md)
