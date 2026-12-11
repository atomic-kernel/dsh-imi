# Discord backend

> `discord` 是 dsh-imi 的 Discord Bot backend：只负责 Gateway v10 入站、
> REST v10 文本出站、过滤、引用、窗口固定（`/set-window-here`）、1900 UTF-16
> 分段和串行发送（core 保证串行调用）。
> 会话、命令、审批/问卷、preset 由 dsh-imi core 负责。
>
> 协议与字段见 [protocol.md](protocol.md)；方案见 [design.md](design.md)；
> 通用接口见 [backend 合同](../../../docs/design/backend-contract.md)。

## 选择与 profile

- backend 短名：`discord`。
- 从同一份 dsh-imi 源码创建 profile：

```sh
cd <dsh-imi源码目录>
dsh plugin --profile dsh-imi-discord add <dsh-imi源码目录>
dsh --profile dsh-imi-discord
```

创建出来的 profile 是完整的；在它的 `cordis.patch.yml` 里写 `backend: discord`
和下面的配置。一个进程只登录一个 Discord bot；不同 bot 用不同 profile 或环境变量。

## 凭据与 Discord 配置

1. 在 <https://discord.com/developers/applications> 新建 Application → Bot，
   Reset Token，取得 **Bot Token**。
2. Bot → Privileged Gateway Intents 打开 **MESSAGE_CONTENT**
   （消息内容 intent，特权 intent）。不打开时 Gateway 会以 4014 关闭。
3. OAuth2 → URL Generator：
   - scopes：`bot`；
   - 推荐权限 `68608`：`View Channels` + `Send Messages` +
     `Read Message History`（`outboundQuote: last-input` 需要读历史）；
   - 要在已有 Thread 里收发，额外加 `Send Messages in Threads`
     （`1<<38 = 274877906944`）。
4. 用生成的 URL 把 bot 邀请进测试服务器/频道。

Bot Token 只从环境变量读取，不写配置、偏好、日志或磁盘：

```sh
export DSH_IMI_DISCORD_BOT_TOKEN='<bot token>'
```

变量名可用 `botTokenEnv` 改成别的名字。缺少/空白 token 时 `start` 直接失败。

### 启动不校验 token/网络

`start` **不调用** `/users/@me`，也不等待 Gateway READY；它只校验本地配置并
打开 Gateway 后返回。因此：

- 网络不可达、DNS 故障、超时不会阻塞插件加载；Gateway 在后台重连并记录日志。
- token 无效不会让 `start` 失败；它表现为 Gateway 4004 或发送时 REST 401，
  在后台日志中出现。修正 token 后需要重启进程。
- bot id/username 在 `READY.d.user` 到达时取得；正常协议下 READY 先于所有消息。

### 自定义 URL 的可信边界

`gatewayUrl`/`apiBaseUrl` 指向哪台主机，Bot Token 就会被送到哪台主机
（Gateway IDENTIFY/RESUME payload、REST `Authorization: Bot` header）。
默认必须使用官方端点；只有部署者明确使用**可信私有网关**时才修改。
测试通过注入 fake 覆盖，不需要改这两个 URL。

## 配置

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: discord
    # Discord backend 独有配置
    botTokenEnv: DSH_IMI_DISCORD_BOT_TOKEN
    allowedUsers: []        # Discord user id 字符串列表；空 = 不限制
    outboundQuote: none     # none | last-input
    sendTimeoutMs: 30000
    connectTimeoutMs: 15000
    # 一般不需要改；自定义 URL 会收到 Bot Token，只填可信私有网关
    # gatewayUrl: wss://gateway.discord.gg/?v=10&encoding=json
    # apiBaseUrl: https://discord.com/api/v10/
    # 通用配置
    provider: deepseek-official
    model: deepseek-flash
    permissionPreset: workspace-write
    outputIntervalSec: 0
```

- `botTokenEnv`：读取 Bot Token 的环境变量名。
- `allowedUsers`：按 Discord **user id**（字符串 snowflake）过滤，私聊和群聊都
  生效；空数组 = 不限制。**不要写 YAML 数字**：snowflake 超过 JS 安全整数会
  丢精度；backend 会显式拒绝 number 并提示加引号。用户名可改，不能用 username。
  显式写 `allowedUsers:`（YAML null）会报配置错误，不会被当成“不限制”；
  不限制请写 `allowedUsers: []`。
- `outboundQuote`：`none` 默认不引用；`last-input` 给每条逻辑消息的**第一条
  物理气泡**加 `message_reference`，后续分段不重复引用。锚点**只跟随进入
  `input()` 的消息**更新；`/set-window-here` 命令消息只可作为固定回执自身的
  引用对象，不会成为后续 core 输出的锚点。需要 `Read Message History`，否则
  可能发送失败。
- `sendTimeoutMs`：一条逻辑消息从调用到完成的总预算，含分段、HTTP 和 429 等待；
  默认 30000ms。
- `connectTimeoutMs`：单次 REST 请求的 timeout 上限（语义等价 request timeout）；
  默认 15000ms。它不再承担启动身份校验；start 没有网络调用。
- `gatewayUrl`：Gateway v10 WSS 地址；默认官方地址，强制 `v=10&encoding=json`。
- `apiBaseUrl`：REST v10 base URL；默认 `https://discord.com/api/v10/`，必须 HTTPS。
- 未知键忽略；不持久化任何状态。

## 启动

```sh
export DSH_IMI_DISCORD_BOT_TOKEN='...'
dsh --profile dsh-imi-discord
```

启动日志会显示连接中/重连/READY（bot username/id）；不会打印 token。

## 行为

- **私聊（DM）**：无 `guild_id` 的消息都进 core。`channel_type === 3`
  （Group DM）丢弃；字段缺失时按 DM 处理（见“限制”）。
- **服务器频道**：只有 `mentions` 数组里真正包含 bot id 的消息才进 core。
  只回复 bot 但不 `@`、正文里手写 `<@id>` 都不算。
- **过滤**：忽略 bot 自己/其他 bot、webhook、系统/命令 type（只接受
  DEFAULT=0、REPLY=19）、空正文、纯附件、剔除 `@bot` 后为空、
  `allowedUsers` 之外的发送者。文字 + 附件只送文字。
- **正文清洗**：guild 消息剔除所有 `<@botId>`/`<@!botId>`，保留其他用户的
  mention；DM 不按 mention 处理，`<@...>` 原样保留。
- **窗口固定**：输出点 = 固定窗口（DM channel 或 guild/已有 Thread 的
  `channel_id`；Thread 的 `channel_id` 就是 Thread id）。启动后首条有效输入
  把窗口固定到该聊天（bootstrap，无回执）；之后普通输入不再移动输出点，其它
  聊天的普通消息**静默忽略**（不调用 core、不回复、不提示）。固定只在进程内，
  不持久化，重启回未固定态。
- **命令**：`/set-window-here` 由 backend 截获。判定在剔除 `@bot` 之后、引用
  拼装之前：正文 `trim()` 后精确等于命令才命中；平台引用块不阻碍识别，用户
  手打 `> ` 行/带参数/多行/大小写不同都不算命令。任何聊天的有效命令都会把
  窗口固定/重固定到该聊天并回执 `[窗口] 已固定在此处。`（同窗口 no-op 也
  回执），命令不进入 core（`/help` 不列出）。回执失败只记日志、不重试、不回滚
  固定；命令受 `allowedUsers` 约束。
- **引用**：被引用消息的 `referenced_message.content` 拼成每行 `> ` 开头的
  引用块，再拼接正文；空行也写 `> `；引用里的 `@bot` 不剔除；纯附件/空/
  缺失/跨频道快照省略。**不通过 REST 补拉**缺失快照。引用原文最多
  1000 UTF-16 单元（最终引用块每行还会多 `> ` 前缀，总长约 1000 + 2×行数）。
- **去重**：同一 `message.id` 在内存 LRU（1000 条）内只处理一次，覆盖
  RESUME 补发；不持久化。
- **输出点**：固定窗口（唯一写入点：首条有效输入或 `/set-window-here` 命令）。
  发送本身不移动输出点；没有固定窗口时（未固定瞬态）`imi_backend_send`
  返回 false。
- **发送**：core 串行调用 `send`（上次 settle 后才发起下次）；backend 为顺序 async 实现：
  按 1900 UTF-16 无损分段（不拆代理对/CRLF，优先按行，最后一行放得下就保留）。
  同一逻辑消息的分片连续发送；调用顺序即物理气泡顺序。固定回执与 `send` 共享
  backend 内部串行链（互斥调用 REST，core 的串行调用合同不变），因此重固定时
  在途 send（旧窗口 target 快照）完成后回执才投递，回执恰为新窗口第一条消息。
  `allowed_mentions` 固定 `{ parse: [], replied_user: false }`，避免模型输出触发
  `@everyone` 等。
- **429**：每个分片最多重试一次；等待 `retry_after`（body → `Retry-After`
  header → 1s），先按原始等待检查 deadline，再截到 10s。等待会超过
  `sendTimeoutMs` 时直接失败。其他 4xx/5xx/网络错误不重发，返回 false；
  401 只记录并 false，不关闭 Gateway。
- **部分送达**：前几个分片成功、后面失败时整条逻辑消息返回 false；已发气泡
  不撤回、不重发。
- **停止**：`stop` 幂等；关闭 socket、清心跳/重连 timer、signal stop；settle
  在途 `send` 为 false，排队 `send` 也以 false settle、排队回执跳过；等待内部
  串行链排空（每环节有限时间）后返回；返回后不再调用 core。一次 start 之后
  stop，再 start 会被拒绝（进程内不 restart）。

## 权限与隐私

- 开启 `MESSAGE_CONTENT` 后，bot 能看到其可见频道的**所有**消息正文，
  即使 backend 随后只保留 `@bot` 的消息。这是平台机制；生产部署应把 bot
  限制在专用测试/工作频道，并注意隐私影响。
- 文本收发最小权限是 `View Channels + Send Messages`（3072）；
  推荐 `68608`（含 Read Message History）；已有 Thread 收发另加
  `Send Messages in Threads`。
- 不需要 `Mention Everyone`、`Attach Files`、`Embed Links`、
  `Manage Messages` 等权限。
- 频道级 permission overwrite 可能拒绝权限，这是运行期 403 的常见原因。

## 限制

- 首版只做纯文本：不创建 Thread、不编辑/流式消息、不发 Components/按钮、
  不收发附件/图片/语音、不做 Reactions/typing/presence、不接 slash 命令。
- 不做 dsh-im 的 owner/accessPolicy；访问控制只有 `allowedUsers`。
- **安全：`/set-window-here` 同样受 `allowedUsers` 约束；名单为空时任何能在
  频道里 @bot 的成员都能把窗口抢走，强烈建议填写 `allowedUsers`。**
- 不持久化 session/seen/固定窗口；进程重启后回未固定态，等第一条有效输入。
- 单 shard、单 bot；多 bot 用多进程/profile。
- `channel_type` 是 `MESSAGE_CREATE` 的可选字段。若平台未下发，backend 无法
  区分 Group DM 与 DM，会按 DM 处理；生产请使用专用测试服务器/`allowedUsers`。
- 已有 Thread 可正常收发，但需要 `Send Messages in Threads`；不创建新 Thread。
- 不内建代理；Node 内置 `fetch`/`WebSocket` 的代理行为由部署环境处理。
- Node 版本：`engines.node >=22`；WebSocket 全局在 22.4 起稳定，建议
  **Node >=22.4**，不需要 `--experimental-websocket`。
- 4004/4013/4014 是致命连接错误，backend 会停止重连并记录日志；修正
  token/intent 后需重启（不自动重试，避免日志风暴和 identify 限额）。
- 多分片长回复可能遇到 429/部分送达；建议用 `outputIntervalSec` 或
  `/output-interval` 聚合输出。
- 固定后输出不再串台；重固定瞬间在途 `send` 仍送达旧窗口，已入队未派发的
  气泡送达新窗口（合同 §7 固有残余；不召回、不重发）。
- `/set-window-here` 同名 skill 永远无法调用：backend 截获优先于 core 的
  slash 路由（已知取舍）。

## 测试

```sh
node --test backends/discord/tests/*.test.mjs
```

测试全部使用 fake `fetch`/`WebSocket`/scheduler/clock 和注入的 core input，
不访问 Discord、不安装 SDK、不绑定全局 core port。覆盖配置、REST 请求/429/
错误分类、入站过滤/引用、窗口固定（bootstrap/命令/重固定/他窗静默/引用正文
命令/手打 `> ` 非命令/回执串行与超时/stop 跳过排队 op）、1900 无损分段、
Gateway 状态机/心跳/重连、串行顺序/deadline/stop，以及 index 的导出、配置
失败、离线启动/停止守卫。

## 相关文档

- [协议与字段](protocol.md)
- [实现方案](design.md)
- [backend 合同](../../../docs/design/backend-contract.md)
- [命令与配置](../../../docs/requirements/commands-and-config.md)
