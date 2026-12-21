# Slack backend

> `slack` 让 dsh-imi 通过一个 Slack 应用（bot）收发消息。它只负责 Socket Mode 连接、收消息、
> `@` 判定、窗口固定（`/set-window-here`）、分段和发送，以及图片 / 文件的下载与上传；会话、命令、
> 审批、preset 由 dsh-imi 核心负责。设计见 [`docs/design/slack.md`](docs/design/slack.md)（媒体在 §11），
> 平台事实见 [`docs/research/slack.md`](docs/research/slack.md)（媒体在 §9）。

## 1. 简介与能力

- **私聊（DM）**：你发给应用的每条消息（文字、图片、文件，可以混在一起）都会交给 dsh-imi，一条消息 = 一次输入。
- **频道与私有频道（群聊）**：只有真正 `@` 了应用的消息才会被处理（Slack 的 `app_mention`
  事件）。正文里出现 `@应用名` 字样但没有被 Slack 识别为提及的，不算。
- **线程**：在线程里 `@` 应用，回复会发到同一个线程里；在频道根部 `@` 应用，回复发在频道根部。
  应用不会自己开线程。
- **窗口固定**：启动后第一条有效消息所在的聊天（私聊、频道根部或某个线程）自动成为输出窗口；
  之后在任意聊天发送 `/set-window-here` 可以把窗口换到那里（频道里写 `@应用 /set-window-here`）。
- **出站**：按平台上限自动分段、顺序发送；默认纯文本，可按 Slack 自家语法渲染（见第 7 节）；
  回复里的图片与 `present` 交付的文件各成一条消息单独发出（见第 9 节）。

不支持：引用、语音与视频的收发、表情回应、消息编辑与撤回、Block Kit 与交互按钮、流式消息、
token 轮换、多工作区（见第 8 节）。

## 2. 前置条件

- Node.js `^24.22.3 || >=26.13.1`（需要全局 `WebSocket`），已安装 DeepSeek Harness（`dsh` 在 `PATH` 中）。
- 不需要安装任何额外的依赖或 Slack SDK：backend 用 Node 自带的 `WebSocket` 连接 Socket Mode，
  用自带的 `fetch` 调用 Slack Web API。
- 运行环境要能直连 `https://slack.com/api/`、`wss://wss.slack.com/` 和 `https://files.slack.com/`
  （图片 / 文件的下载与上传）。本 backend 不内建代理配置。
- 一个你有权限创建应用的 Slack 工作区。

## 3. 注册与登录

Slack 不需要扫码，也没有账号密码：在 Slack 应用后台创建一个应用，拿到两个 token 就是全部凭据。
所有步骤都在 <https://api.slack.com/apps> 完成。

1. **新建应用**：打开 `https://api.slack.com/apps?new_app=1`，点 **Create New App**，选择
   **From scratch**，填写 **App Name**（例如 `DeepSeek Harness`），选择你的工作区，点
   **Create App**。
2. **开启 Socket Mode**：在左侧菜单 **Socket Mode** 里打开 **Enable Socket Mode**，给生成的
   App-Level Token 起个名字（例如 `socket`），点 **Save**。随后在第 3 步里会给它加权限。
3. **生成 App-Level Token**：如果上一步没有生成，在左侧菜单 **Basic Information** 页底部的
   **App-Level Tokens** 处点 **Generate Token and Scopes**，选择 **Create**，在 **Add Scope** 里
   添加 `connections:write`，点 **Done**，复制生成的以 `xapp-` 开头的 token。
4. **配置权限范围**：在左侧菜单 **OAuth & Permissions** 的 **Scopes → Bot Token Scopes** 里点
   **Add an OAuth Scope**，添加五个：
    - `app_mentions:read`：接收频道里 `@` 应用的消息；
    - `chat:write`：发送消息；
    - `im:history`：接收私聊消息；
    - `files:read`：下载你发给应用的图片和文件；
    - `files:write`：上传 dsh 回复里的图片和文件。
5. **订阅事件**：在左侧菜单 **Event Subscriptions** 里把 **Enable Events** 打开（Socket Mode
   应用不需要 Request URL），在 **Subscribe to bot events** 里点 **Add Bot Event**，添加
   `app_mention` 和 `message.im`，点 **Save Changes**。
6. **安装到工作区**：回到 **OAuth & Permissions** 页，用页面上方的安装按钮把应用安装到你的
   工作区（已经安装过的应用在修改权限或事件后，这里会提示重新安装），在授权页点 **Allow**。
   页面顶部的 **Bot User OAuth Token** 就是以 `xoxb-` 开头的 Bot Token，复制它。之后每次新增
   权限或事件，都要重新安装一次并重启 dsh。
7. **把应用邀请进频道**（只在频道里使用时需要）：在频道里输入 `/invite @应用名`。私聊不需要
   邀请：在 Slack 左侧的 **Apps** 里打开应用，在 **Messages** 标签里直接发消息。看不到
   **Messages** 标签时，到应用后台的 **App Home** 页勾选 **Messages Tab**。
8. **不要打开 token 轮换**：在 **OAuth & Permissions** 的 **Token Rotation** 和 **Basic
   Information** 的 App-Level Token 设置里保持默认的关闭状态。开启后 token 只有效 12 小时，
   而且不能再关闭，本 backend 不支持轮换后的 token。

两个 token 等同于密码：不要发到聊天里、不要写进 YAML、不要提交到仓库。把它们放进环境变量
（第 4 节的配置默认读取这两个名字）：

```sh
export DSH_IMI_SLACK_BOT_TOKEN='xoxb-…'
export DSH_IMI_SLACK_APP_TOKEN='xapp-…'
```

### 检查凭据与连接

配置步骤多，最容易出错的是权限范围、事件订阅和 Socket Mode 开关没配好。启动 dsh 之前，可以
用检查脚本把这些一次查完。脚本不读取 profile 配置，只从上面两个环境变量读取 token；如果在第 4 节
改过 `botTokenEnv` 或 `appTokenEnv`，运行前也要把 token 放进这两个默认环境变量。

脚本在 dsh-imi 的**包目录**下运行。包目录的位置：从源码安装时就是仓库根目录；用 npm 安装时默认是
`~/.dsh/profiles/<profile>/node_modules/@deepseek-harness-imi/dsh-imi`（设置了 `DSH_HOME` 时以
`$DSH_HOME/profiles/<profile>/` 开头）。把 `<profile>` 换成你的 profile 名，整段复制执行：

```sh
cd ~/.dsh/profiles/<profile>/node_modules/@deepseek-harness-imi/dsh-imi
node dist/backends/slack/login/check.js
```

从源码安装时，把第一行换成 `cd <仓库根目录>`。

它依次做三件事：用 Bot Token 调用 `auth.test`（并检查权限是否齐全）；用 App-Level Token
换取 Socket Mode 连接地址；建立一次 WebSocket 连接并等待 Slack 的问候。全部通过时退出码为 0
并输出工作区 id、bot 的 user id 和权限情况；任何一步失败时退出码为 1，并说明是哪一步、应该
怎么处理。`--json` 以 JSON 输出结果。脚本不会打印 token，也不写任何文件。

## 4. 配置

在 profile 的 `cordis.patch.yml` 里把 `backend` 设为 `slack`，并按需填写下面的键：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: slack
    # Slack backend 专用配置
    botTokenEnv: DSH_IMI_SLACK_BOT_TOKEN
    appTokenEnv: DSH_IMI_SLACK_APP_TOKEN
    allowedUsers: []
    # 通用配置（由核心读取）
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    markdown: false
    outputIntervalSec: 0
```

| 键 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `backend` | 必填 | — | 固定为 `slack` |
| `botTokenEnv` | 可选 | `DSH_IMI_SLACK_BOT_TOKEN` | 存放 Bot Token（`xoxb-` 开头）的环境变量名。token 只从环境变量读取，不接受写进 YAML |
| `appTokenEnv` | 可选 | `DSH_IMI_SLACK_APP_TOKEN` | 存放 App-Level Token（`xapp-` 开头）的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的 Slack member id 列表（`U…` 或 `W…` 开头），例如 `['U012AB3CD']`；空表示不限制 |
| `markdown` | 可选 | `false` | **核心配置键**。设为 `true` 时核心输出 Markdown 风格的文本，本 backend 同时打开 Slack 的 mrkdwn 渲染；见第 7 节 |

- **关于 `allowedUsers`**：白名单按 Slack 的 member id（`U…` 或 `W…` 开头）匹配，而不是用户名。查自己的
  id：先不设白名单启动，给应用发一条私聊，日志里会出现 `accepted DM message from user <id>`，
  其中的 `U…` 就是你的 id。也可以在 Slack 客户端里打开自己的个人资料，复制 **Member ID**。
- **安全提醒**：`allowedUsers` 为空时，任何能给应用发消息的人（包括应用所在频道里的任何成员）
  都可以使用它，也都可以用 `/set-window-here` 把输出窗口换到自己的聊天。建议始终设置白名单。
- 类型不对的键会让插件加载失败，错误信息里会给出键名或环境变量名（不会给出 token）；
  不认识的键会被忽略。

## 5. 启动与验证

```sh
export DSH_IMI_SLACK_BOT_TOKEN='xoxb-…'
export DSH_IMI_SLACK_APP_TOKEN='xapp-…'
dsh --profile <profile-name>
```

1. 启动后日志里出现 `[dsh-imi:backend:slack] ready as <bot user id> (team <工作区 id>)`，说明
   两个 token 有效、Socket Mode 已经连上。
2. 给应用发一条私聊消息。日志出现 `accepted DM message from user <id>` 说明消息已经收到，收到
   回复说明整条链路正常。
3. 可以发 `/status` 确认会话、模型与权限。

**插件加载成功不等于已经连上。** 启动时只验证 Bot Token：Bot Token 无效时插件直接加载失败，
并提示检查它所在的环境变量。App-Level Token、Socket Mode、权限范围的问题只在日志里出现：

| 日志 | 原因与处理 |
|---|---|
| `fatal: apps.connections.open failed (…invalid_auth)` | App-Level Token 无效：检查 `DSH_IMI_SLACK_APP_TOKEN` |
| `fatal: apps.connections.open failed (…not_allowed_token_type)` | 两个环境变量填反了 |
| `apps.connections.open failed (…); will retry (check that Socket Mode is enabled …)` | 没有开启 Socket Mode，或 App-Level Token 没有 `connections:write` 权限；反复出现时按日志提示检查 |
| `fatal: Socket Mode was disabled in the Slack app settings` | 应用后台关闭了 Socket Mode；重新开启后重启 dsh |
| `bot token is missing Slack scopes: …` | 权限范围不全：添加后重新安装应用并重启 dsh |
| 连上了但收不到消息 | 多半是事件订阅不全：确认订阅了 `app_mention` 和 `message.im`；频道里要先 `/invite` 应用 |

拿不准时运行第 3 节「检查凭据与连接」里的检查脚本（在 dsh-imi 的包目录下执行
`node dist/backends/slack/login/check.js`），它会直接指出问题所在。网络暂时不通时 backend 会按
1、3、5、10、30 秒的间隔自动重连，日志里只有 warn，不需要重启。

## 6. 回复预算

Slack 对发消息的限制是**每个频道约每秒 1 条**（私聊和频道里的消息走同一个接口，不区分“回复你”
还是“主动发送”）；另有工作区级的总量限制，官方没有公布具体数字。超出时 Slack 返回限流
（HTTP 429）并给出需要等待的秒数（`Retry-After`）。

本 backend 的处理：

- **本地控制发送节奏**：同一个频道里两次发送之间至少间隔 1 秒，一条回复的各段、连续的两条
  回复都按这个节奏发出。Slack 说明突发发送的消息不保证被保存或显示，所以不依赖平台的容忍。
- **遇到限流**：按 Slack 给出的等待时间（秒）等待后重发同一段；平台在限流时不会创建这条消息，
  重发不会产生重复气泡。`/set-window-here` 的回执最多重发一次。
- 每条逻辑消息（一次回复）最多用 **60 秒**完成全部发送，超时或其它发送失败会返回失败，核心会
  补发 `[发送失败] 消息未送达。`。
- 回复里的每张图片、每个文件也是频道里的一条消息，同样按 1 秒一条的节奏发出；每个文件的
  上传另有最多 150 秒的预算（见第 9 节）。
- 没有申请提高额度的途径。建议用 `/output-interval <秒>` 把输出聚合后再发，减少消息条数。

## 7. Markdown 渲染

Slack 默认按自家的 **mrkdwn** 语法渲染消息。它与标准 Markdown 的写法不同，例如粗体是单星号
`*粗体*`（不是 `**粗体**`），没有标题、表格和专门的列表语法。

本 backend 按核心的 `markdown` 配置决定发送方式：

| `markdown` | 发送方式 | 你在 Slack 里看到的 |
|---|---|---|
| `false`（默认） | 纯文本（关闭 mrkdwn） | 所有字符原样显示，不解释任何格式；代码里的 `*`、`_`、`<` 不会被改写 |
| `true` | 打开 mrkdwn，核心的 Markdown 原样发送 | 部分渲染：代码块、行内代码、`> ` 引用块会渲染；`**粗体**`、`-` 列表、表格、`---` 分隔线按原文显示；正文里成对的 `_`（例如文件名中的下划线）可能被显示成斜体 |

- 开启方法：在 profile 配置里设置 `markdown: true`。显示不理想时改回 `false` 即可。
- 无论哪种方式，回复里形如 `<@U…>`、`<!channel>` 的 Slack 提及写法都会被改成全角的 `＜@…`、
  `＜!channel>`，避免模型输出意外提及或通知别人；HTML 代码（如 `<!DOCTYPE html>`）不受影响。
- 很长的回复会拆成多条消息，拆分位置可能落在代码块中间，后一半会失去代码块样式。

## 8. 限制与安全注意事项

- **不支持引用**：在线程里回复某条消息时，Slack 的事件不带有被回复消息的正文，模型看不到它。
  需要让模型参考某段文字时，请把它贴进你的消息里。
- **线程只用来确定回复位置**：在线程里 `@` 应用，回复发到该线程；应用不会主动开线程，也不会
  把频道的回复转发进线程。根部消息与每个线程各是一个窗口，窗口固定后其它线程里的消息会被
  忽略（用 `/set-window-here` 切换）。
- **图片与文件**：见第 9 节；语音、视频不会被转发给模型。
- **离线期间的消息不会补处理**：Socket Mode 没有断点续传，进程不在线时收到的消息在重启后
  不会再出现。
- **窗口不持久化**：重启后回到未固定状态，下一条有效消息会重新固定窗口。
- **一个进程一个应用**：同一个应用不要同时运行两个 dsh 进程，Slack 会把事件随机投给其中
  一个连接。
- **一个进程只连接一个工作区**：一个 dsh 进程只加载一个 backend、只读取一组 token（`botTokenEnv`
  和 `appTokenEnv` 各指向一个环境变量），而这组 token 属于第 3 节创建的应用，应用只属于创建时
  选择的那个工作区。要在多个工作区使用，为每个工作区各创建一个应用，并分别启动 dsh 进程
  （例如各用一个 profile）。
- **不要泄露 token**：token 只出现在发往 `slack.com` 的请求头里，本 backend 的日志和错误信息
  不会打印它；也请不要把 token 写进配置文件或贴到聊天里。token 泄露后在应用后台重新生成
  （或重新安装应用），然后更新环境变量并重启。
- **单条消息上限约 4000 个字符**：更长的回复会按 3900 个字符自动拆成多条，按顺序发送，内容
  不会丢失。
- **不支持 token 轮换**：开启轮换后的 token（`xoxe.xoxb-` 开头）无法使用，而轮换一旦开启就不能
  关闭，所以请保持关闭。
- **断网时退出可能变慢**：网络断开时停止 dsh，Slack 的连接要等对端或网络层超时才会释放，
  进程退出可能因此多等一会儿。
- **代理**：本 backend 不内建代理，运行环境需要能直连 `slack.com` 与 `files.slack.com`（见第 2 节）。

## 9. 图片与文件

> 本节描述媒体阶段实现后的行为（设计见 [设计文档 §11](docs/design/slack.md#11-媒体与引用设计2026-12-20-追加)）；
> 与设计的出入记在设计文档 §11.11。

**收（你发给应用）**：

- 图片（`image/*`）：应用用 Bot Token 下载后交给 dsh 看；GIF、WebP 也能收，能否入库由 dsh 按文件内容判定。
- 文件：任意大小，dsh-imi 流式落盘后交给 dsh；Slack 允许单文件最大 1 GB（免费版工作区只能看到最近 90 天的文件，
  总存储 5 GB）。
- 同一条消息里的文字、图片、文件一起交给 dsh（一条消息 = 一次输入，文字在前、文件按你添加的顺序在后，一条消息最多 10 个文件）；
  纯图片、纯文件消息同样是有效输入。需要的权限是 `files:read`（第 3 节第 4 步）。
- 下载失败（网络问题、应用没有 `files:read`、来自 Slack 以外存储的「外部文件」、Slack Connect 里需要额外授权的文件）时
  dsh 看到一行占位 `[图片: 平台不支持下载]` / `[文件 <name>: 平台不支持下载]`，同消息里的其它内容照常。
- 语音 clip 和视频不下载：dsh 只看到一行 `[语音]` / `[视频]` 占位（带文字的消息照常带文字；纯语音也算一次输入）。

**发（dsh 回给你）**：

- 模型回复里的图片（`![](...)`）和 `present` 交付的文件各成一条 Slack 消息单独发出（Slack 的文件分享消息），顺序与回复里的
  位置一致；每条占一个回复名额（第 6 节的 1 秒一条），上传本身不占。
- **大小上限 1 GB**（Slack 的限制；dsh-imi 按 1024³ 预检，超过的文件不发，你看到 `[文件 <name> 未发送]`）。
  上传是流式的，不会把整个文件读进内存。
- 上传失败（网络、Slack 拒绝、工作区禁止上传某类文件、免费版存储已满）时该部件变成 `[图片 未发送]` / `[文件 <name> 未发送]`，
  后面的内容照常发出。需要的权限是 `files:write`（第 3 节第 4 步）。
- 图片是否内联显示由 Slack 决定（最长边小于 25 000 像素且总像素小于 4 500 万才内联）；不支持的图片格式不会被转码。
- 不支持发送语音、视频。

**引用**：不支持。在线程里回复某条消息（包括回复一张图）时，dsh 看不到被回复的内容；需要让 dsh 参考某段文字时，请把它贴进
你的消息里，需要让 dsh 看某张图时，请把图重新发一次。
