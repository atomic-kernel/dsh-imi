# 飞书应用登录/凭据检查

飞书 backend 使用**企业自建应用**的 App ID / App Secret，没有 dsh-imi 侧的扫码登录。
应用创建、权限申请和发布都在[飞书开放平台](https://open.feishu.cn/)完成。

## 1. 创建应用

1. 进入飞书开放平台 → 开发者后台 → 创建**企业自建应用**。
2. 在「添加应用能力」中添加**机器人**。
3. 在「事件与回调」→「事件配置」中选择**使用长连接接收事件**。
4. 订阅事件：`im.message.receive_v1`（接收消息）。
5. 在「权限管理」申请并发布：
   - `im:message`（发送消息）
   - `im:message:readonly`（读取被引用的消息；不申请则引用降级为无引用）
   - 如需读群消息：`im:message.group_msg`
   - 如需接收其他机器人明确 @ 当前机器人：
     `im:message.group_at_msg.include_bot:readonly`
   - 如需图片/文件：`im:resource`（首版文本不需要）
6. 创建版本并发布；企业管理员审批通过后生效。
7. 把机器人添加到目标群，或让用户私聊机器人。

> 长连接接收事件不需要公网域名、HTTPS 证书或 challenge/encrypt 配置；但必须在
> 开放平台显式选择“长连接”并订阅事件，否则 backend 启动后收不到消息。

## 2. 配置环境变量

```sh
export DSH_IMI_FEISHU_APP_ID='cli_xxx'
export DSH_IMI_FEISHU_APP_SECRET='xxx'
```

如果 profile 里改了 `appIdEnv` / `appSecretEnv`，环境变量名要对应修改。

> App Secret 等价于密码：不要提交仓库、不要贴聊天、不要写 YAML。
> backend 只从环境变量读取，不打印 secret/token。

## 3. 检查凭据

```sh
# 使用环境变量（默认飞书国内版）
node backends/feishu/login/check.mjs

# 显式传参（会留在 shell history，建议优先环境变量）
node backends/feishu/login/check.mjs --app-id <id> --app-secret <secret>

# Lark 国际版
node backends/feishu/login/check.mjs --domain lark

# JSON / 帮助
node backends/feishu/login/check.mjs --json
node backends/feishu/login/check.mjs --help
```

脚本会：

1. 调 `POST /open-apis/auth/v3/tenant_access_token/internal` 换取 tenant token；
2. 调 `GET /open-apis/bot/v3/info/` 读取机器人名称/`open_id`；
3. 只打印脱敏 App ID、bot 名称和 `open_id`，不打印 token/secret。

失败时退出码为 1。

## 4. 启动 profile

```sh
dsh --profile dsh-imi-feishu
```

启动时 backend 会：

1. 读取 App ID/Secret；
2. 创建飞书 SDK Client，获取 bot `open_id`（用于群 @ 判定）；
3. 建立 WebSocket 长连接并等待 ready（`connectTimeoutMs`）；
4. 开始接收 `im.message.receive_v1`。

## 5. 常见问题

- **启动失败 tenant token / 401**：App ID/Secret 错、应用未发布、或企业管理员未审批。
- **能启动但收不到消息**：
  - 开放平台没有选择“长连接接收事件”；
  - 没有订阅 `im.message.receive_v1`；
  - 应用未发布/权限未生效；
  - 机器人未入群，或群消息没有真正 @bot。
- **引用丢失**：缺少 `im:message:readonly`（群消息可能还要
  `im:message.group_msg`）；backend 会降级为无引用正文，不会丢正文。
- **发送 230020/频率限制**：减少气泡数（`/show-tools ^$ 0`、`/output-interval`）或
  调大 `sendIntervalMs`。
- **Lark 国际版**：`domain: lark`，开放平台为 <https://open.larksuite.com/>。
- **代理**：SDK 的 HTTP/WS 代理配置取决于运行环境；需要时在 dsh 进程环境配置。

## 6. 相关文档

- [Feishu backend](../docs/README.md)
- [协议与取舍](../docs/protocol.md)
- [backend 合同](../../../docs/design/backend-contract.md)
