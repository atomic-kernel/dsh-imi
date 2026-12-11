# Slack backend

> `slack` 是 dsh-imi 的 Slack Bot backend：只负责 Socket Mode 连接、入站过滤、
> 窗口固定（`/set-window-here`）、输出点、4000 UTF-16 分段和串行发送（core
> 保证串行调用）。会话、命令、审批/问卷、preset 由 dsh-imi core 负责。
>
> 协议与字段摘要见 [protocol.md](protocol.md)；通用接口见
> [backend 合同](../../../docs/design/backend-contract.md)；方案与取舍见
> [design.md](design.md)。

## 选择与 profile

- backend 短名：`slack`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
cd <dsh-imi源码目录>
dsh plugin --profile dsh-imi-slack add <dsh-imi源码目录>
dsh --profile dsh-imi-slack
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: slack`
和下面的配置。一个进程只服务一个 Slack bot / 一个 workspace；不同 bot 用不同
profile 和环境变量。

## Slack App 配置

1. 在 <https://api.slack.com/apps?new_app=1> 新建 app。
2. 配置 **Bot User**（`features.bot_user`）。
3. 打开 **Socket Mode**。
4. **Basic Information → App-level tokens** 生成 app-level token，scope 选
   `connections:write`，得到 `xapp-…`。
5. **OAuth & Permissions** 配置 bot scopes：
   - `app_mentions:read`：接收频道里真正 @bot 的事件；
   - `chat:write`：`chat.postMessage` 发消息；
   - `im:history`：接收 `message.im` 私聊事件。
6. **Event Subscriptions → Subscribe to bot events** 只订阅：
   - `app_mention`
   - `message.im`
7. **Install App** 到 workspace，得到 bot token `xoxb-…`；把 bot 邀请进测试
   频道。私聊在 Slack 的 Apps 里打开 bot 的 Messages 标签。

最小 manifest 可以参考（app-level token 仍需在 UI 创建）：

```yaml
_metadata:
  major_version: 1
display_information:
  name: DeepSeek Harness
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: DeepSeek Harness
    always_online: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - im:history
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

- 首版不做 OAuth 安装、多 workspace、token rotation。若 workspace 强制
  rotation，token 失效后需手工更新环境变量并重启。
- 首版不申请 `channels:history` / `groups:history`：不做引用块，也不拉 thread
  根消息。

## 凭据

backend 只从环境变量读取两个 token，不写配置、日志、偏好或磁盘：

```sh
export DSH_IMI_SLACK_BOT_TOKEN='xoxb-...'
export DSH_IMI_SLACK_APP_TOKEN='xapp-...'
```

变量名可以用 `botTokenEnv` / `appTokenEnv` 改成别的名字。缺失或形状不对时
`start` 直接失败，错误只显示环境变量名，不回显 token。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: slack
    # Slack backend 独有配置
    botTokenEnv: DSH_IMI_SLACK_BOT_TOKEN
    appTokenEnv: DSH_IMI_SLACK_APP_TOKEN
    allowedUsers: []        # Slack member ID 列表（U… / W…）；空 = 不限制
    sendTimeoutMs: 30000
    connectTimeoutMs: 15000
    # apiBaseUrl: https://slack.com/api/   # 可选；默认官方
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    # 建议：减少一个回合的气泡数，降低撞 Slack 1 条/秒/频道限流的概率
    outputIntervalSec: 0
```

| 键 | 默认值 | 说明 |
|---|---|---|
| `botTokenEnv` | `DSH_IMI_SLACK_BOT_TOKEN` | 存 Bot Token（`xoxb-…`）的环境变量名 |
| `appTokenEnv` | `DSH_IMI_SLACK_APP_TOKEN` | 存 App Token（`xapp-…`）的环境变量名 |
| `allowedUsers` | `[]` | Slack member ID 白名单；空 = 不限制；trim/大写/去重 |
| `sendTimeoutMs` | `30000` | 一条逻辑消息从 `send` 到完成的总预算（含分段、429 等待） |
| `connectTimeoutMs` | `15000` | 一次连接握手预算（auth/open/hello 的剩余时间） |
| `apiBaseUrl` | `https://slack.com/api/` | 可选；只允许 HTTPS，不带凭据；私有网关才覆盖 |

- **`allowedUsers` 是 Slack member ID（事件里的 `event.user`，通常 `U…` / `W…`），
  不是 username、email 或显示名。** 不查询 `users.info`；空数组表示任何能给 bot
  发消息/能 @bot 的用户都可使用，生产建议配置白名单。
- 只有**省略 / `undefined`** 才使用默认值；显式 `null` 视为非法配置。YAML 里只写
  `allowedUsers:`（值为 null）会直接报错，**不会**被静默当成“不限制”。
- 未知键忽略；不支持的 `outboundQuote`、`stateFile`、`sendLimitPerMinute` 等
  不会生效。
- `apiBaseUrl` 是可配置信任边界：两个 token 会以 `Authorization` 头发往该
  origin；默认官方地址不需要改。

## 启动

```sh
export DSH_IMI_SLACK_BOT_TOKEN='xoxb-...'
export DSH_IMI_SLACK_APP_TOKEN='xapp-...'
dsh --profile dsh-imi-slack
```

> **插件加载成功 ≠ bot 已上线。** `start` 只校验本地 logger/配置/凭据形状，然后
> 启动后台连接循环并立即返回；网络/超时/5xx/429 会按 1/3/5/10/30 秒后台重试。
> **会停止重试的鉴权失败**：invalid token、token revoke、app-level
> `connections:write` 缺失、Socket Mode 未开启（发生在
> `apps.connections.open`），记录 `error` 后停止。**bot scopes 缺失
> `app_mentions:read` / `chat:write` / `im:history` 只 warn**，可能表现为收不到
> 消息或发送失败，不会让连接循环停止。此时插件仍处于已加载状态，但 bot 可能
> 不会回复；请查看 `[dsh-imi:backend:slack]` 前缀日志，修好 token/scope/app 后
> 重启进程。
>
> 这是 lead 批准的启动策略（B1），不是“启动失败仍假装成功”。

**scope 预检时机**：不是 `start` 同步做，而是后台连接循环在 `auth.test` 成功后
执行一次可选预检；如果响应头 `x-oauth-scopes` 可读，缺少上述 bot scopes 时只
记录 warn，不阻断启动；实际收发仍以 Slack 报错为准。

## 行为

- **私聊（DM）**：`message` + `channel_type=im` 都进 core；只做 HTML 实体解码
  和 trim，**保留 `<@BOTID>` / `<@BOTID|name>` 原文**；只发 `<@BOTID>` 也算
  非空正文，会进 core。
- **频道 / 私有频道**：只处理真正的 `app_mention` 事件；剔除所有
  `<@BOTID>` / `<@BOTID|name>` 后再送正文，其他用户 `<@U…>` 保留。正文里只出现
  `@bot` 字样不会被当成 mention。
- **过滤**：忽略 bot 自己/其他 bot/系统消息/`message_changed`/`reaction_added`
  等；`file_share` 和 `thread_broadcast` 按真实用户文本处理（只取 `text`）；
  `me_message` 首版忽略；`allowedUsers` 外、空正文、纯附件丢弃。
- **窗口固定**：输出点 = 固定窗口，身份为 `{channelId, threadTs}`。DM 根部
  `threadTs=null`；DM thread / 频道 thread 用 `thread_ts`；频道根 @bot 以该消息
  `ts` 作为 thread 根（既有输出点）。启动后首条**有效输入**把窗口固定到该会话
  （bootstrap，无回执）；之后普通输入不再移动输出点，其它窗口的普通消息
  **静默忽略**（不调用 core、不回复、不提示）。**同频道不同 thread 是不同
  窗口**；频道根 @bot 每条消息各自开 thread，因此各自是独立窗口。固定只在
  进程内，不持久化，重启回未固定态。
- **命令**：`/set-window-here` 由 backend 截获。判定在剔除 `@bot`（仅频道
  `app_mention`）、正文 trim 之后、调用 core 之前：正文精确等于命令才命中；
  thread 上下文不阻碍识别；用户手打 `> ` 行/带参数/多行/大小写不同都不算命令。
  Slack 事件不携带被引用正文，backend 也不做引用块拼装，因此不存在“拼装后剥
  `> ` 行”的误判面。任何窗口的有效命令都会把窗口固定/重固定到该会话并回执
  `[窗口] 已固定在此处。`（同窗口 no-op 也回执），命令不进入 core（`/help`
  不列出）。回执失败只记日志、不重试、不回滚固定；命令受 `allowedUsers`
  约束。DM 不剔除 `<@BOTID>`，所以 DM 里要直接发裸命令。
- **去重**：按 `event_id` 做 1000 条内存 LRU；不落盘，进程重启后清空。
- **输出点**：固定窗口（唯一写入点：首条有效输入或 `/set-window-here` 命令）。
  发送本身不移动输出点；没有固定窗口时（未固定瞬态）`imi_backend_send`
  返回 `false`。
- **发送**：core 串行调用 `send`（上次 settle 后才发起下次）；backend 为顺序
  async 实现：一条逻辑消息按 4000 UTF-16 单元无损分段（不拆代理对/CRLF，
  尽量按行，footer 最后一行放得下时整体保留），同一逻辑消息的分段连续发送；
  调用顺序即物理气泡顺序，无跨调用发送队列。固定回执与 `send` 共享 backend
  内部串行链（互斥调用 `chat.postMessage`，core 的串行调用合同不变），因此
  重固定时在途 send（旧窗口 target 快照）完成后回执才投递，回执恰为新窗口
  第一条消息。
- **纯文本**：`chat.postMessage` 固定 `mrkdwn:false`、`unfurl_links:false`、
  `unfurl_media:false`、`link_names:false`；发送前把 `<@U…>` / `<!channel>` 等
  Slack 控制序列字面化，避免误 ping。不会渲染 Markdown/代码块。
- **429**：在 `sendTimeoutMs` 内最多重试一次，等待 `Retry-After`；等待会超过
  deadline 或重试仍失败则返回 `false`。不主动做 per-channel 预算。
- **失败**：发送失败/超时/429 用尽返回 `false`，可能部分分段已发出；不向 core
  抛错；core 会发固定的发送失败提示。backend 不重放。
- **断线**：启动后 socket 关闭按 1/3/5/10/30 秒退避重连，每次重新
  `apps.connections.open`；成功 hello 后计数归零。收到 `disconnect` 且
  reason 为 `link_disabled` 时记 error 并停止重试。不重放、不补拉。
- **停止**：`stop` 幂等；取消连接循环、关闭 socket、signal stop；settle 在途
  `send` 为 `false`，排队 `send` 也以 `false` settle、排队回执跳过；等待内部
  串行链排空（每环节有限时间）后返回；返回后不再调用 input。

## 限制与建议

- 首版只支持纯文本；不做 streaming、Block Kit、文件/图片/语音、reactions、
  typing、编辑/删除、交互回调、slash command、App Home、OAuth 安装。
- 不做引用块、不拉 thread 根：模型看不到被引用消息原文；不支持
  `outboundQuote` / `last-input`。`thread_ts` 只表达输出关系；`/set-window-here`
  直接匹配归一化正文，不依赖引用快照。
- **安全：`/set-window-here` 同样受 `allowedUsers` 约束；名单为空时任何能给
  bot 发 DM / 在频道 @bot 的成员都能把窗口抢走，强烈建议填写 `allowedUsers`。**
- 单 bot / 单 workspace / 单连接；多 workspace 用多进程。
- 不做事件补拉/重放；断线期间 Slack 已 ack 的事件丢失；未 ack 的由 Slack
  重试并由 event_id LRU 去重。
- 长回答可能撞 1 条/秒/频道限流；可调大 `sendTimeoutMs` 或用 core 的
  `outputIntervalSec` 聚合。
- 依赖 Node ≥22 全局 `fetch` / `WebSocket`；首版不内建代理，企业代理环境可能
  连不上 Slack。
- 不实现 token rotation；强制 rotation 的 workspace 需手工更新 env 并重启。
- 免费 workspace 的 `message_limit_exceeded` 等额度错误按普通发送失败处理。
- 固定后输出不再串台；重固定瞬间在途 `send` 仍送达旧窗口，已入队未派发的
  气泡送达新窗口（合同 §7 固有残余；不召回、不重发）。
- `/set-window-here` 同名 skill 永远无法调用：backend 截获优先于 core 的
  slash 路由（已知取舍）。

## 测试

```sh
node --test backends/slack/tests/*.test.mjs
```

测试全部通过注入 fake `fetch` / fake API / fake WebSocket / fake clock/timer
运行，不访问真实 Slack、不 import Slack SDK、不绑定全局 core 端口、不写凭据。
覆盖配置、入站、窗口固定/命令/回执、分段、API 错误/429、连接循环、串行顺序、
stop 生命周期。

## 相关文档

- [协议与字段摘要](protocol.md)
- [方案设计](design.md)
- [调研分析](analysis.md)
- [backend 合同](../../../docs/design/backend-contract.md)
