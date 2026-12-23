# Discord backend

> `discord` 让 dsh-imi 通过一个 Discord 机器人收发消息。它只负责连接、收消息、`@` 判定、
> 引用拼装、窗口固定（`/set-window-here`）、分段和发送；会话、命令、审批、preset 由 dsh-imi 核心
> 负责。设计见 [`docs/design/discord.md`](docs/design/discord.md)，平台事实见
> [`docs/research/discord.md`](docs/research/discord.md)。

## 1. 简介与能力

- **私聊（DM）**：你发给机器人的每条消息（文字、图片、文件）都会交给 dsh-imi。
- **服务器频道（群聊）**：只有 **@ 了机器人** 的消息才会被处理。判定依据是消息的 mention 列表里
  有没有机器人，不是正文里有没有出现它的名字；只回复机器人的消息而不 @ 它不算。
- **thread / 论坛帖子**：在已有的 thread 或论坛帖子里 @ 机器人同样有效，每个 thread 是一个独立的
  窗口。机器人不会自己创建 thread。
- **引用**：你回复某条消息并 @ 机器人（私聊里直接回复）时，被回复的文字会以 `> ` 引用块的形式
  放在正文前面，一起交给模型；只 @ 机器人回复、不写正文时，引用原样作为你的消息交给模型。被回复消息里的图片 / 文件也会一起下载交给模型。原消息已删除（或
  Discord 没有给出它的内容）时，只发送正文（正文也为空则忽略）。
- **图片与文件**：见下文「图片与文件」。
- **窗口固定**：启动后第一条有效消息所在的聊天自动成为输出窗口；之后在任意聊天发送
  `/set-window-here`（群里写成 `@机器人 /set-window-here`）可以把窗口换到那里。
- **出站**：文字按每段不超过 1900 个 UTF-16 单元自动分段、顺序发送；回复里的 `@` 不会通知任何人。
  模型输出的图片和 `present` 交付的文件各作为一条单独的消息发出，不与文字合并。

**图片与文件**

- **支持**：消息里的图片（Discord 标为 `image/*` 的附件）和任意类型的文件。图片下载后直接交给模型；文件
  以流方式暂存，大小只受下载时间限制（见第 8 节）。文字与附件在同一条消息里时，文字在前、附件按发送
  顺序在后。群里发图片同样要 @ 机器人。
- **出站**：每个图片 / 文件流式上传、单独一条消息，单个文件最大 **20 MiB**（Discord 对机器人的默认上限；服务器加成
  可能放宽到 25 MiB，本 backend 不探测，一律按 20 MiB）。超过上限、读不到或为空（0 字节）的文件以
  `[图片 未发送]` / `[文件 <name> 未发送]` 占位，同一条回复里的其它内容照常发出。图片在 Discord 里是否
  内联显示由 Discord 决定。
- **语音 / 视频**：语音消息、音频与视频附件不下载，气泡里留一行 `[语音]` / `[视频]` 占位交给模型；纯语音、
  纯视频也算一次输入。
- **不支持**：贴纸、embed（链接预览等）不进输入——有正文时只取正文，没有正文时整条忽略（带引用回复时引用仍会交给模型）；转发（Forward）
  消息只取转发时附带的正文与附件，不展开被转发的内容。

不支持：语音 / 视频 / 贴纸 / embed 的下载与发送（见上）、消息编辑与撤回、slash command 与按钮、
reaction、创建 thread、Markdown 转换（见第 7 节）、分片（机器人加入的服务器数量超过单个分片所能
承载的上限时会以关闭码 4011 告知，本 backend 不支持分片）。

## 2. 前置条件

- Node.js `^24.22.3 || >=26.13.1`（与 dsh-imi 的 `engines` 一致；自带全局 `fetch` 和 `WebSocket`），已安装 DeepSeek
  Harness（`dsh` 在 `PATH` 中）。
- 不需要安装任何额外的依赖或 Discord SDK：backend 用 Node 自带的 `WebSocket` 连接 Gateway、用
  自带的 `fetch` 调用 REST 接口。
- 运行环境要能直接访问 `discord.com` 和 `gateway.discord.gg`。本 backend 不内建代理支持。
- 一个 Discord 账号，以及一个你有“管理服务器”权限的服务器（只在群里使用时需要）。

## 3. 注册与登录

Discord 机器人不需要扫码，也没有账号密码：在开发者门户生成的 **Bot Token** 就是全部凭据。

1. **创建应用**：打开 <https://discord.com/developers/applications>，点击 **New Application**，
   填写名称后创建。新应用自带一个机器人用户。
2. **取得 Bot Token**：进入左侧 **Bot** 页，点击 **Reset Token**，立即复制并妥善保存生成的
   token——它只显示这一次，之后只能重新生成。它等同于密码：不要发到聊天里、不要写进 YAML、
   不要提交到仓库。
3. **开启 Message Content Intent**：仍在 **Bot** 页，向下找到 **Privileged Gateway Intents**，
   打开 **Message Content Intent** 的开关并保存。没有它机器人收不到消息正文，连接会被 Discord
   拒绝（见第 5 节）。
4. **配置安装链接的权限**：进入 **Installation** 页，Install Link 选择 **Discord Provided Link**；
   在 Default Install Settings 的 Guild Install 里确认有 `bot` scope，并在 Permissions 里勾选：
   - **View Channel**（查看频道）
   - **Send Messages**（发送消息）
   - **Attach Files**（上传文件）——机器人要能发图片 / 文件时需要

   这三项的权限整数是 35840（不需要机器人发文件时只勾前两项，是 3072）。如果打算在 thread 里使用，
   再加上 **Send Messages in Threads**。
5. **把机器人加入服务器**：复制安装链接并在浏览器打开，选择 **Add to server**，选定服务器并
   授权。只有拥有该服务器“管理服务器”权限的成员才能完成这一步。私聊不需要加入服务器，但你要
   先与机器人共享一个服务器才能给它发私信。
6. 把 token 放进环境变量（第 4 节的配置默认读取这个名字）：

   ```sh
   export DSH_IMI_DISCORD_BOT_TOKEN='<粘贴你的 token>'
   ```

7. 在 Discord 客户端里打开与机器人的私信对话并发一条消息，或在频道里发 `@机器人 你好`。
   本 backend 不会主动发起私聊，需要你先发消息。

## 4. 配置

在 profile 的 `cordis.patch.yml` 里把 `backend` 设为 `discord`，并按需填写下面的键：

| 键 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `backend` | 必填 | — | 固定为 `discord` |
| `botTokenEnv` | 可选 | `DSH_IMI_DISCORD_BOT_TOKEN` | 存放 Bot Token 的环境变量名 |
| `allowedUsers` | 可选 | `[]` | 允许使用的 Discord 用户 id 列表，例如 `['123456789012345678']`；空表示不限制 |

示例（可整段粘贴进 profile 的 `cordis.patch.yml`）：

```yaml
- id: dsh-imi
  name: '@deepseek-harness-imi/dsh-imi'
  config:
    backend: discord
    # Discord backend 专用配置
    botTokenEnv: DSH_IMI_DISCORD_BOT_TOKEN
    allowedUsers: []
    # 通用配置（由核心读取）
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: max
    permissionPreset: workspace-write
    markdown: false
    outputIntervalSec: 0
```

- token 只从环境变量读取，不接受写进 YAML。
- `allowedUsers` 的元素是**用户 id**（一串数字，见下文“查询自己的 user id”），必须加引号写成
  字符串。不加引号时 YAML 会把它当成整数，dsh-imi 会在启动时报配置错误（提示 `allowedUsers`
  的元素要写成带引号的字符串），插件不会加载。非白名单用户的消息（包括 `/set-window-here`）
  会被忽略，并在日志里记一条警告，附带该用户的 id。
- 未知键会被忽略。

**查询自己的 user id**：不设置白名单先启动一次，给机器人发一条消息，日志里会出现
`accepted DM message from user <id>`，其中的数字就是你的 id；把它填进 `allowedUsers` 后重启。
也可以在 Discord 客户端的“高级”设置里开启开发者模式，然后右键点击自己的头像选择“复制用户 ID”。

## 5. 启动与验证

```sh
dsh --profile <name>
```

- **确认已经连上**：启动后日志里依次出现 `connecting to the Discord Gateway` 和
  `gateway ready as <机器人名字>`，说明 token 有效、Intent 配置正确、Gateway 已经连上。给机器人
  发一条消息后，日志里会出现 `accepted DM message from user <id>`（或 `accepted guild message …`），
  并收到回复。
- **token 无效**：启动时 dsh-imi 会用 token 调用一次 Discord 接口，token 被拒绝时插件加载失败，
  日志里是 `the bot token was rejected (401); check the environment variable that holds it`。
  重新检查环境变量，或在开发者门户 Reset Token 后更新。
- **Message Content Intent 没有开启**：Gateway 连接会被 Discord 以关闭码 4014 断开，日志里出现
  `fatal: gateway closed (4014): disallowed intents; enable MESSAGE CONTENT Intent in the Discord
  Developer Portal; not reconnecting`。机器人不会重试，请回到第 3 节第 3 步打开开关后重启 dsh。
- **机器人没有回复**：依次检查 `/status` 是否有回复、日志里有没有 `accepted` 行（没有则消息没有
  通过过滤：群里是否 @ 了机器人、是否在 `allowedUsers` 里、是否在固定的窗口里）、发送是否报
  `forbidden (403, code 50013)`（机器人在该频道没有发送权限）。

## 6. 回复预算

- Discord 对发消息接口按**频道**分别限速；每个频道具体允许多少条，官方没有公布，并且明确要求
  程序不要写死数值。本 backend 不预设数值，也不在本地限速。
- 超出额度时 Discord 返回 HTTP 429 和一个等待时间（`retry_after`）。本 backend 会等待这段时间后
  重发同一段内容，不会丢失或重复；这段时间里你会看到回复停顿几秒，日志里出现
  `rate limited; retrying in <毫秒>`。
- 一次回复（一条逻辑消息）的总预算是 60 秒。如果分段很多又反复被限速，60 秒内发不完的部分不会
  发出，dsh-imi 会在聊天里提示 `[发送失败] 消息未送达。`
- 没有“主动发送”和“被动回复”的额度区别：机器人在频道里发消息走同一个接口。短时间里连续发
  出很多段长回复最容易触发限速，这是正常现象。
- 带图片 / 文件的消息与文字消息走同一个接口，受同样的限速；每个文件各占一次发送。上传单个文件的
  请求最多等 120 秒；带图片 / 文件时，整条回复的总预算另加每个媒体 120 秒。

## 7. Markdown 渲染

- Discord 客户端**总是**按 Markdown 的一个子集渲染消息，没有任何关闭它的开关或请求参数。
  本 backend 原样发送 dsh-imi 给出的文本，不做转换或转义。
- 支持的写法：`*斜体*`、`**粗体**`、`__下划线__`、`~~删除线~~`、行内代码、三个反引号的代码块、
  `[链接](URL)`、`> 引用`、`||剧透||`。
- **建议把 `markdown` 设为 `true`**：这是 dsh-imi 核心的配置键，让核心输出 Markdown 形状的文本
  （粗体、代码块等），在 Discord 里显示效果更好。保持默认的 `false` 也可以：输出是纯文本，但
  其中的 `*`、`_`、`` ` `` 等符号仍可能被 Discord 渲染成格式，这只是外观变化，不影响内容。

  ```yaml
  - id: dsh-imi
    name: '@deepseek-harness-imi/dsh-imi'
    config:
      backend: discord
      markdown: true
  ```

- 不支持或不确定的写法：表格没有对应语法，会显示成带竖线的原文；标题（`#`）和无序列表（行首
  `-` 或 `*`）在普通文字频道里是否渲染，官方文档的说法互相矛盾，请以实际显示为准。
- 很长的回复会分段发送，每段不超过 **1900 个 UTF-16 单元**。平台上限是 2000 个字符，这里留出
  100 的余量；一段的 UTF-16 长度不会小于它的码点数，所以无论 Discord 按 UTF-16 还是按 Unicode
  码点计数，每段都不超过 2000。分段可能落在代码块中间，各段独立渲染，后半段会失去代码块样式。

## 8. 限制与安全注意事项

- **token 就是机器人的全部权限**：泄露后任何人都能以机器人的身份行事。token 只放在环境变量里，
  不要写进 profile、日志或仓库；怀疑泄露时在开发者门户 Reset Token。
- **白名单**：机器人默认响应任何人。把机器人加入公共服务器前，建议设置 `allowedUsers`，否则
  任何能 @ 到它的人都能驱动你的 agent。
- **回复里的 @ 不会通知任何人**：dsh-imi 发出的消息里即使用户输入带有 `@某人` 或 `@everyone`，
  也不会触发通知，这是固定行为。
- **进程离线期间的消息不会补处理**：dsh 没有运行时收到的消息，重新启动后不会被处理，需要重新
  发送。运行中的短暂断线会自动恢复（优先恢复原会话），断线期间的消息会被补发。
- **窗口只保存在内存里**：进程重启后输出窗口为空，下一条有效消息所在的聊天会成为新的窗口。
- **单账号、单进程**：一个 dsh 进程只连接一个机器人；不支持分片，机器人加入的服务器数量超过
  单个分片所能承载的上限时会以关闭码 4011 停止重连。
- **群聊需要 @**：在频道和 thread 里的每条消息都要 @ 机器人才会被处理；回复机器人的消息但不 @
  它不算。
- **致命的连接错误不会重试**：token 无效（关闭码 4004）、Intent 无效或未开启（4013、4014）时，
  机器人停止重连，日志里以 `fatal:` 开头说明原因，修正后需要重启 dsh。
- **附件下载有 60 秒上限**：一个附件（从响应头到正文下完）超过 60 秒就放弃，模型看到
  `[图片: 平台不支持下载]` 或 `[文件 <name>: 平台不支持下载]`，慢网络上的大文件可能遇到。附件下载期间
  同一条 backend 的后续输入会排队等待，下载完才依次处理。

> 媒体支持的整体设计见 [docs/design/media.md](../../docs/design/media.md)，本 backend 的实现设计见
> [`docs/design/discord.md` §11](docs/design/discord.md#11-媒体与引用设计2026-12-20-追加)。
