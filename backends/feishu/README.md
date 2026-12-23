# feishu backend

`feishu` 让 DSH 通过**飞书企业自建应用机器人**接收和回复消息：私聊机器人、在群里 @ 机器人、在话题里 @ 机器人
都可以。会话、命令、审批等由 dsh-imi 核心负责，本 backend 只负责连接飞书、收发消息。

## 1. 简介与能力

| 能力 | 支持情况 |
|---|---|
| 私聊 | 机器人收到的文本、图片、文件、富文本消息都会交给 DSH |
| 群聊 | 只有真正 @ 了机器人的消息会交给 DSH；`@所有人`、只 @ 别人不算。图片 / 文件要交给 DSH 必须和 `@机器人` 一起发在同一条富文本里（纯图片、纯文件消息里没法 @） |
| 图片 / 文件 | 入站：图片、文件、富文本里的图片都交给 DSH（文件、图片各可达 100 MB）；出站：DSH 给出的图片（≤ 10 MB）和文件（≤ 30 MB）分别流式上传后作为图片消息、文件消息发送 |
| 富文本 | 带格式的消息（`post`）里的文字和图片**按你看到的顺序**交给 DSH；视频、表情、分割线等其它元素忽略 |
| 引用 / 回复 | 回复某条消息时，被引用消息的文字和图片 / 文件一并交给 DSH；只 @机器人 回复、不写正文时，引用原样作为你的消息（需要读消息权限，见 §3 第 9 步「申请权限」；没有权限时只发送正文，正文也为空则忽略） |
| 话题 | 每个话题是一个独立的窗口；DSH 的回复留在话题内 |
| 窗口固定 | 把输出固定在某个聊天或话题里，见 `/set-window-here`（下文「窗口规则」；完整规则见 `backends/README.md` §4） |
| Markdown | 可选，见 §7 |
| Lark 国际版 | `domain: lark` |

窗口规则：启动后第一条有效消息所在的聊天（或话题）自动成为输出窗口；之后只有这个窗口里的消息会交给 DSH，
其它聊天里的消息被静默忽略。在任何一个聊天里发送 `/set-window-here` 可以把窗口固定到那里（会回复
`[窗口] 已固定在此处。`）。窗口只保存在内存里，重启后由下一条有效消息重新固定。

## 2. 前置条件

- 飞书企业账号，并且能创建**企业自建应用**（事件长连接只支持企业自建应用，不支持商店应用）。
- Node.js `^24.22.3 || >=26.13.1`。
- dsh-imi 已安装并配置了 profile（见项目 README 的安装一节）。
- **需要手动安装飞书官方 SDK**（见下）。它不是 dsh-imi 的运行时依赖，所以 `dsh plugin add` 不会装它；
  没有它，feishu backend 无法启动。

安装 SDK：进入**已安装的 dsh-imi 包目录**执行下面的命令（版本与 dsh-imi 的开发依赖保持一致）：

```sh
cd ~/.dsh/profiles/<profile>/node_modules/@deepseek-harness-imi/dsh-imi
npm install --include=dev --no-save --no-package-lock @larksuiteoapi/node-sdk@1.73.0
```

- 设置了 `DSH_HOME` 时，路径里的 `~/.dsh` 换成 `$DSH_HOME`。
- 从源码安装 dsh-imi 时，在仓库目录执行 `npm install --include=dev` 即可（SDK 已列在开发依赖里）。
- 升级或重装 dsh-imi 之后需要重新执行。升级 SDK 前先跑一遍回归测试。
- 未安装时启动会失败，并提示这条命令。

## 3. 注册与登录

飞书机器人没有「用户登录」这一步：应用凭证（App ID / App Secret）就是凭据，不需要扫码或授权。
第一次使用请按顺序做完下面 12 步。

1. **创建应用**：打开[飞书开放平台](https://open.feishu.cn/app)，登录后创建一个**企业自建应用**。
2. **记下凭证**：在应用的「凭证与基础信息」页面记下 **App ID**（`cli_` 开头）和 **App Secret**。
3. **添加机器人能力**：在应用管理页点击「添加应用能力」，选择「机器人」。
4. **安装 SDK**：按 §2 的说明安装 `@larksuiteoapi/node-sdk`。
5. **设置凭据**：把凭证放进环境变量（不要写进配置文件）：

   ```sh
   export DSH_IMI_FEISHU_APP_ID='cli_xxxxxxxxxxxxxxxx'
   export DSH_IMI_FEISHU_APP_SECRET='xxxxxxxxxxxxxxxx'
   ```

6. **配置 profile**：按 §4 修改 profile 的配置。
7. **先启动 dsh**：`dsh --profile <profile>`，等日志里出现 `[dsh-imi:backend:feishu] 飞书长连接已就绪`。
   下一步保存订阅方式时必须有客户端在线，所以要先启动。
8. **设置事件订阅**：在开发者后台打开应用，进入「事件与回调」→「事件配置」，订阅方式选择
   **「使用长连接接收事件」**并保存；然后添加事件 **`im.message.receive_v1`（接收消息 v2.0）**。
   长连接不需要公网地址、域名或证书。
9. **申请权限**：进入「权限管理」，申请下面五项：

    | 权限 | 用途 |
    |---|---|
    | `im:message:send_as_bot` | 以机器人身份发消息（`im:message` 也可以） |
    | `im:message.p2p_msg:readonly` | 接收私聊消息 |
    | `im:message.group_at_msg:readonly` | 接收群里 @ 机器人的消息 |
    | `im:message:readonly` | 读取用户发来的图片 / 文件、回读被引用的消息（下载资源用 `im:message` / `im:message.history:readonly` 也可以；回读被引用消息必须是 `im:message` 或 `im:message:readonly`） |
    | `im:resource` | 上传 DSH 要发出的图片 / 文件（`im:resource:upload` 也可以） |

    不需要图片 / 文件时可以不申请后两项：没有 `im:message:readonly` 时图片 / 文件会以「平台不支持下载」的文字占位交给 DSH、
    引用只剩正文；没有 `im:resource` 时 DSH 的图片 / 文件以「未发送」占位文字代替。官方文档写明应用身份读取**群聊**里的消息
    （例如回读群里被引用的消息）还要 `im:message.group_msg`，这一点未经真机确认；读不到时只是引用失效，不影响正文。

10. **发布版本**：进入「版本管理与发布」，创建版本并发布。权限和事件订阅随版本发布后才生效，
    可能需要企业管理员审批。

11. **检查凭据**（推荐）：进入 dsh-imi 包目录（用 npm 安装时默认是
    `~/.dsh/profiles/<profile>/node_modules/@deepseek-harness-imi/dsh-imi`，其它情况见 §2），运行
    `node dist/backends/feishu/login/check.js`。它会换取访问令牌并读取机器人信息，
    成功时输出一行脱敏的结果，例如 `OK: appId=cli_***xxxx bot=我的助手 open_id=ou_...`；失败时退出码为 1，
    并给出飞书返回的错误码。常见原因：App Secret 不对、应用还没有发布版本、没有添加机器人能力。
    这一步放在发布之后，因为应用还没有发布版本时检查可能失败。
    这个脚本不依赖 SDK，输出里不包含 App Secret 和令牌。
12. **让机器人可达**：把机器人添加到目标群，或者直接私聊它；然后发一条消息，收到回复就说明全部打通了。

常用脚本参数（同样在 dsh-imi 包目录下执行）：`--domain lark`（Lark 国际版）、`--json`（JSON 输出）、
`--help`。也可以用 `--app-id` / `--app-secret` 临时传入凭证，但它们会留在 shell 历史里，建议使用环境变量。

## 4. 配置

在 profile 的 `cordis.patch.yml` 里把 `backend` 设为 `feishu`：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: feishu
    # feishu backend 的配置
    appIdEnv: DSH_IMI_FEISHU_APP_ID
    appSecretEnv: DSH_IMI_FEISHU_APP_SECRET
    domain: feishu
    allowedUsers: []
    connectTimeoutMs: 15000
    sendTimeoutMs: 30000
    sendIntervalMs: 250
    markdown: false
    # 核心的通用配置（可选）
    provider: deepseek-official
    model: deepseek-flash
```

| 键 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `appIdEnv` | 可选 | `DSH_IMI_FEISHU_APP_ID` | 存放 App ID 的环境变量名 |
| `appSecretEnv` | 可选 | `DSH_IMI_FEISHU_APP_SECRET` | 存放 App Secret 的环境变量名 |
| `domain` | 可选 | `feishu` | `feishu`（国内版，open.feishu.cn）或 `lark`（国际版，open.larksuite.com） |
| `allowedUsers` | 可选 | `[]` | 允许使用的发送者 `open_id` 列表；空表示不限制。`open_id` 可以从「白名单外」的日志里获得 |
| `connectTimeoutMs` | 可选 | `15000` | 读取机器人身份、WebSocket 握手各自的上限（毫秒） |
| `sendTimeoutMs` | 可选 | `30000` | 一条逻辑消息（含分片、等待和限流重试）的总预算（毫秒） |
| `sendIntervalMs` | 可选 | `250` | 向同一个聊天连续发送的最小间隔（毫秒），见 §6 |
| `markdown` | 可选 | `false` | 核心配置键：输出是否按 Markdown 发送，见 §7 |

App ID / App Secret 只从环境变量读取，不要写进 YAML。缺少环境变量、App ID 形状不对（必须是 `cli_` 加 16 位
十六进制）或某个键的取值非法时，启动会直接失败并指出是哪个键。

## 5. 启动与验证

```sh
export DSH_IMI_FEISHU_APP_ID='cli_xxxxxxxxxxxxxxxx'
export DSH_IMI_FEISHU_APP_SECRET='xxxxxxxxxxxxxxxx'
dsh --profile <profile>
```

启动后查看 dsh 的日志：

| 日志 | 含义 |
|---|---|
| `飞书长连接已就绪` | 已连上飞书，可以接收事件 |
| `机器人身份已读取（<机器人名称>）` | 凭据有效，第一条消息已到达 |
| `读取机器人身份失败：…请运行 node dist/backends/feishu/login/check.js…` | 凭据无效、应用未发布或网络不通；修正后发下一条消息即可自动恢复。脚本要在 dsh-imi 包目录下运行，见 §3 第 11 步 |
| `飞书长连接已断开，SDK 正在重连` / `飞书长连接已恢复` | 网络抖动，SDK 自动重连 |
| `飞书长连接已停止重连：…请重启 dsh` | SDK 放弃重连，需要重启 |

验证：私聊机器人发送任意消息并收到回复。如果日志显示已就绪但收不到回复，依次检查 §3 的第 8、9、10 步：
订阅方式是否选了长连接、是否添加了 `im.message.receive_v1`、权限是否申请、版本是否发布。

## 6. 回复预算

飞书对机器人发消息的频率限制：

| 维度 | 限制 |
|---|---|
| 向同一个用户发送 | 每秒 5 条 |
| 向同一个群组发送 | 每秒 5 条，由群内**所有**机器人共享 |
| 每个应用、每个企业 | 每分钟 1000 次且每秒 50 次 |

- 飞书不区分「主动发送」和「被动回复」，都算在同一个限制里；**不支持提高这个频率**。
- 超出时飞书会拒绝本次发送（错误码 `230020` 或 HTTP 429）。
- backend 自己会把向同一个聊天的发送间隔控制在 `sendIntervalMs`（默认 250 毫秒，即每秒最多 4 条）；
  遇到限流会在 500 毫秒后重试，最多尝试 3 次；仍然失败时这条消息算作发送失败，DSH 会补发
  `[发送失败] 消息未送达。`
- 一个回合里气泡越多越容易撞到限制。可以用 `/show-tools` 减少工具结果的气泡，或用
  `/output-interval <秒>` 把输出合并后再发。

## 7. Markdown 渲染

核心配置里的 `markdown` 决定 DSH 的输出是纯文本还是 Markdown；feishu backend 据此选择飞书的消息类型：

| `markdown` | 飞书消息类型 | 效果 |
|---|---|---|
| `false`（默认） | 文本消息（`text`） | 原样显示，不渲染 Markdown |
| `true` | 富文本消息（`post`）里的 `md` 节点 | 按 Markdown 渲染 |

开启方法：在 profile 配置里设置 `markdown: true`。

`markdown: true` 时支持 CommonMark 0.31 和 GFM：标题、粗体、斜体、删除线、行内代码、围栏代码块、引用、
有序 / 无序 / 任务列表、表格（不支持嵌套）、分割线、链接。**不支持** Setext 标题、缩进代码块、原始 HTML、
邮箱自动链接；单个换行通常显示为软换行；部分样式需要较新的飞书客户端。一条超过约 14 KB 的输出会被拆成
多条消息，拆分处如果正好在代码块或表格中间，边界处的格式可能不完整。

如果显示效果不理想，把 `markdown` 设回 `false` 即可。`markdown: false` 时飞书只会解释少量标签
（`<at …>`、`[文字](链接)`），DSH 输出里如果恰好出现这些写法会被飞书当作标签处理。

## 8. 限制与安全注意事项

- **支持的入站消息**：文本、图片、文件、富文本（`post`）。消息卡片、语音、视频、表情包、群名片 / 个人名片、合并转发
  不交给 DSH，也不提示。富文本里的文字和图片按原顺序交给 DSH，视频 / 表情 / 分割线忽略。
- **大小上限**（飞书平台限制）：收到的图片、文件最多 100 MB，超过的以「平台不支持下载」的文字占位交给 DSH；DSH 发出的图片
  最多 10 MB、文件最多 30 MB，超过的以「未发送」占位文字代替，不影响同一条回复的其它内容。
- **图片 / 文件各自单发**：飞书的图片、文件消息不带文字，DSH 回复里的图片和文件各成一条消息，文字照常分开；带附件的回复会比纯文字多几条。
- 不支持卡片按钮回调、流式输出、消息编辑与撤回、表情回应。
- 话题里的每条消息都会带上话题根消息的引用块，这是飞书事件自带的回复关系决定的。
- 普通聊天里 DSH 的回复是直接发到聊天的新消息，不会引用你的消息。
- **`allowedUsers` 为空表示任何人都能使用**，包括用 `/set-window-here` 把窗口抢走。生产环境请配置白名单；
  不在白名单里的发送者的 `open_id` 会出现在日志里，可以据此填写。
- **App Secret 等同于密码**：只放在环境变量里，不要提交到仓库、不要贴到聊天里。日志不会打印 App Secret
  和访问令牌；飞书 SDK 自己的日志已被关闭，不会把它们输出到控制台。
- 一个 dsh 进程只能连接一个飞书应用。同一个应用同时只能有一个长连接客户端接收事件，
  不要用同一个 App ID 启动两个 dsh 进程。
- 长连接只需要本机能访问公网，不需要公网地址；如果所在网络拦截了 WebSocket 连接，日志会一直停在
  「重连」状态，需要放开对 `open.feishu.cn` 的 WebSocket 访问。

> 图片 / 文件：本 backend 是媒体支持的首批实现，设计见 [docs/design/feishu.md §13](docs/design/feishu.md#13-媒体与引用设计2026-12-20-追加)
> （总设计 [docs/design/media.md](../../docs/design/media.md)，合同见 [backend-contract §16](../../docs/design/backend-contract.md)）。
> 实现、失败表与测试清单见该节；与伪码的偏离记录在 §13.12。
