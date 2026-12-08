# QQ backend

> `qq` 是 dsh-imi 的 QQ 开放平台 Bot backend：只负责 QQ 连接、过滤、`@` 判定、
> 引用拼装、输出点、分段和发送队列。会话、命令、审批/问卷、preset 由 dsh-imi core 负责。
>
> 协议与取舍见 [protocol.md](protocol.md)；通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`qq`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
# 源码方式先安装依赖（qq backend 使用 @tencent-connect/qqbot-nodejs）
cd <dsh-imi源码目录> && npm install
dsh plugin --profile dsh-imi-qq add <dsh-imi源码目录>
dsh --profile dsh-imi-qq
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: qq` 和下面的配置。
一个进程只登录一个 QQ Bot 账号；不同账号用不同 profile 或不同环境变量。

## 凭据

在 [QQ 开放平台](https://q.qq.com/) 创建机器人后获得 `AppID` / `AppSecret`。
backend 只从环境变量读取，不写配置、偏好、日志或磁盘：

```sh
export DSH_IMI_QQ_APP_ID='你的 AppID'
export DSH_IMI_QQ_APP_SECRET='你的 AppSecret'
```

变量名可以用 `appIdEnv` / `appSecretEnv` 改成别的名字。缺少凭据时 `start` 直接失败。

### 登录检查

`login/check.mjs` 是独立脚本，会请求
`POST https://bots.qq.com/app/getAppAccessToken`，只打印脱敏 AppID 和 `expires_in`，
不打印 access token，不写凭据文件：

```sh
# 使用环境变量
node backends/qq/login/check.mjs

# 或显式传参（注意 shell history）
node backends/qq/login/check.mjs --app-id <AppID> --app-secret <AppSecret>

# JSON 输出
node backends/qq/login/check.mjs --json

# 帮助
node backends/qq/login/check.mjs --help
```

失败时退出码为 1，错误写 stderr。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: qq
    # QQ backend 独有配置
    appIdEnv: DSH_IMI_QQ_APP_ID
    appSecretEnv: DSH_IMI_QQ_APP_SECRET
    allowedUsers: []        # openid 白名单；空 = 不限制
    outboundQuote: none     # none | last-input
    connectTimeoutMs: 20000
    sendTimeoutMs: 30000
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    # 建议：减少一个回合的气泡数，避免撞被动回复额度
    outputIntervalSec: 0
```

- `appIdEnv` / `appSecretEnv`：读取 AppID/AppSecret 的环境变量名。
- `allowedUsers`：按发送者 openid（`senderId`）过滤，私聊和群聊都生效；空数组 = 不限制。
- `outboundQuote`：`none`（默认）不额外做视觉引用；`last-input` 预留“引用最后一条入站”。
  首版只走纯文本 `sendText`，两种模式都使用被动回复 `msg_id`；**被动回复始终优先**，
  `outboundQuote` 不会关闭被动回复。`last-input` 目前与 `none` 行为相同，等后续接入
  `messageReference` 后再提供视觉引用。
- `connectTimeoutMs`：`start` 等 `ready`/`resumed` 的上限；超时只记日志并正常返回，
  SDK 会在后台继续重连。凭据/鉴权错误会让 `start` 失败。
- `sendTimeoutMs`：一条逻辑消息从 `send` 到返回 boolean 的上限。
- 未知键忽略；`markdownSupport` 固定 `false`，首版只发纯文本。

## 启动

```sh
export DSH_IMI_QQ_APP_ID='...'
export DSH_IMI_QQ_APP_SECRET='...'
dsh --profile dsh-imi-qq
```

QQ 没有扫码登录；AppID/AppSecret 就是登录凭据。

## 行为

- **私聊**：对端发给 bot 的所有消息都进 core。
- **群聊**：只有真正 `@bot` 才进 core。判定依据平台信号：`GROUP_AT_MESSAGE_CREATE`、
  mention 元数据里的 `is_you`，或正文 `<@!id>` 命中 bot id。正文里只出现 `@bot` 字样不算。
- **过滤**：忽略 bot 自己、非 c2c/group、`allowedUsers` 外、剔除 `@bot` 后为空、
  纯附件消息；同一条 `messageId` LRU 去重（约 1000 条）。文字 + 附件只送文字。
- **引用**：被引用消息的文本会拼成每行 `> ` 开头的引用块，再拼接正文；
  引用里的 `@bot` 不剔除，纯附件/缺失引用省略引用块。
- **输出点**：最后一个有效输入点（私聊会话或 @bot 的群）；核心的 `send` 发给该点。
  发送本身不移动输出点；没有输出点时 `send` 返回 `false`。
- **发送**：内部 FIFO 单消费者，按 4500 字符无损分段（不拆代理对/CRLF，尽量按换行切，
  footer 所在最后一行放得下就整体保留）。同一逻辑消息的分片连续发送；
  并发 `send` 的物理气泡顺序等于调用顺序。
- **被动回复**：每段优先带最后一条入站消息的 `msg_id`，受平台额度限制：
  - C2C：4 条 / 每个 `msg_id`，60 分钟窗口；
  - 群聊：5 条 / 每个 `msg_id`，5 分钟窗口。
  超条数或超窗口后自动改发主动消息（不带 `msg_id`）。主动消息也有额度，失败时
  `send` 返回 `false`，core 会按合同发 `[发送失败] 消息未送达。`。
- **停止**：`stop` 后不再调用 core，未完成的 `send` 以 `false` 结束。

## 限制与建议

- **被动回复额度容易撞上**：dsh-imi 默认 `outputIntervalSec = 0`，一个多工具回合可能产生
  5–10 条逻辑消息，而 C2C 上限 4 条、群聊上限 5 条。建议部署时：
  - 用 `/show-tools ^$ 0` 隐藏工具卡，或
  - 用 `/output-interval <秒>` 聚合输出，或
  - 接受超限后主动消息失败（core 会显示发送失败提示）。
- 首版只支持纯文本；图片、文件、语音、富文本、Markdown、线程都不支持。
- 群聊必须把机器人拉进群并真正 `@`；只引用/回复 bot 不算输入。
- 主动消息额度不透明，失败只能返回 `false`；不重试、不重放。
- 真机联调需要 QQ 开放平台机器人、沙箱或测试群；不纳入自动化测试。

## 测试

```sh
node --test backends/qq/tests/*.test.mjs
```

测试全部通过注入 fake bot 运行，不访问真实 QQ、不绑定全局 core 端口、不写凭据。
覆盖过滤、三种 `@` 判定、多 mention 剥离、引用格式、`allowedUsers`、去重、输出点切换、
无损分段/顺序/并发、被动条数/窗口回退主动、主动失败、`stop` 与生命周期。
