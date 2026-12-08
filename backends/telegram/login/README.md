# Telegram 登录/凭据检查

Telegram bot 没有扫码登录或账号密码；使用 [@BotFather](https://t.me/BotFather)
生成的 **Bot Token** 就是凭据。

## 1. 创建 bot

1. 在 Telegram 搜索 `@BotFather`，发送 `/newbot`。
2. 按提示设置显示名和用户名（用户名必须以 `bot` 结尾且全局唯一）。
3. BotFather 返回形如 `123456789:AA...` 的 token。

## 2. 配置环境变量

```sh
export DSH_IMI_TELEGRAM_BOT_TOKEN='123456789:AA...'
```

如果 profile 里改了 `botTokenEnv`，环境变量名要对应修改。

> token 等价于密码：不要提交到仓库、不要贴到聊天、不要写进 YAML。
> backend 只从环境变量读取，不打印 token。

## 3. 检查 token

```sh
# 使用环境变量
node backends/telegram/login/check.mjs

# 显式传 token（会留在 shell history，建议优先用环境变量）
node backends/telegram/login/check.mjs --token <token>

# JSON 输出（不包含 token）
node backends/telegram/login/check.mjs --json

# 帮助
node backends/telegram/login/check.mjs --help
```

成功会打印 bot 的 `id`、`username` 和名称；失败退出码为 1。

## 4. 启动 profile

```sh
dsh --profile dsh-imi-telegram
```

启动时 backend 会：

1. 调 `getMe` 校验 token，取得 bot id/username（用于群 `@` 判定）；
2. 调 `getWebhookInfo`，如果 bot 已配置 webhook，会报错；请先在原服务里移除 webhook；
3. 读取 `~/.dsh-imi/telegram-state.json`（cursor/去重记录），开始长轮询。

## 5. 常见问题

- **401 Unauthorized / 404 Not Found**：token 错误或已 revoke；重新找 BotFather 生成。
- **409 Conflict**：同一 token 有另一个进程在 `getUpdates`，或 webhook 未移除。
  一个 token 同时只能有一个长轮询消费者。
- **群里收不到消息**：确认 bot 已入群、消息真正 `@bot` 或回复 bot；隐私模式下
  未 mention 的消息平台不会投递。
- **发送很慢/失败**：群聊约 20 条/分钟；用 `/show-tools ^$ 0` 或
  `/output-interval 2` 减少气泡数。
- **代理**：首版使用 Node 原生 fetch，代理行为取决于 Node 版本和环境变量；
  无法直连时需要在运行 dsh 的环境里配置代理。

## 6. 相关文档

- [Telegram backend](../docs/README.md)
- [协议与取舍](../docs/protocol.md)
- [backend 合同](../../../docs/design/backend-contract.md)
