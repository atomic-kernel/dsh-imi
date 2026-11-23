# dsh-im-tui

DSH 宿主插件：把一个聊天软件账号变成一个**单会话窗口**，接进 DeepSeek Harness 的 agent。

> 一个 bot 账号 = 一个窗口 = 最多一个活动会话。私聊、群里 `@` 它、回复它的消息都是这个窗口的输入；
> 模型只看到纯文本，不知道消息来自哪个群/私聊。输出发给**最后一个 `@`/回复它的群，或最后一个私聊它的人**。

## 配置

```yaml
- insert:
    - id: dsh-im-tui
      name: dsh-im-tui
      config:
        server: 127.0.0.1:7474          # 聊天服务地址
        username: dshbot                 # 机器人账号（需先注册）
        passwordEnv: CHAT_BOT_PASSWORD   # 或 password / 环境变量 CHAT_BOT_PASSWORD
        cwd: /path/to/workspace          # 新会话的默认工作目录
        provider: deepseek-official      # 可选；留空则用宿主默认路由
        model: deepseek-chat
        reasoningEffort: high            # 可选
        permissionPreset: workspace-write
        requireMention: true             # 群里普通消息必须 @ 机器人（回复它的消息不受限）
        autoJoinGroups: true             # 启动时自动加入所有群
        allowedUsers: []                 # 允许驱动的用户名；空 = 不限制
        showToolCalls: false             # 是否把工具调用当进度发到当前输出点
        stateDir: ~/.dsh/im-tui          # 窗口状态存储
        interactionTimeoutMs: 300000
        maxReplyChars: 3500
```

窗口状态按账号保存在 `<stateDir>/windows/<username>.json`：
`{ sessionId, source, cwd, provider, model, reasoningEffort, permissionPreset }`。

## 输入与输出

输入（全部汇合成一个 agent 会话，只送纯文本）：

- 私聊机器人：所有对端消息；
- 群里 `@机器人`；
- 群里**回复**机器人的消息（引用它的某条消息，不必再 `@`）；
- `requireMention: false` 时，群里所有消息。

输出点：

- 最后一个在群里 `@` 或回复它的群；
- 最后一个私聊它的人；
- 输出点变化由插件负责，模型没有任何选择输出目标的工具/参数。

模型看到的 user 消息就是消息正文，不带群名、私聊标记、发送者或引用块；因此多个群/私聊的上下文会汇成一条
TUI 式对话。并发输入由 DSH 的 `followup` 队列串行成 turn。

## 会话命令

- `/new`：新建会话，替换当前会话（旧会话被 dispose，日志保留）；
- `/resume <序号|会话id>`：切换/恢复已有会话；
- `/exit`：退出当前会话，窗口保留；之后必须 `/new` 或 `/resume` 才能聊天；
- `/sessions`：列出最近会话；
- `/status`：当前会话、输出点、模型、权限、占用窗口；
- `/workspace [路径]`、`/model [provider/model]`、`/reasoning <effort>`、`/permission [名称]`、`/stop`；
- `/goal`、`/plan`、`/compact` 交给宿主的 `ctx.commands.execute()`；
- `/help`、`/whoami`。

群里的命令必须先 `@机器人`、回复它（或 `requireMention: false`）；私聊直接发即可。

## 会话独占

一个会话同一时间只能被一个窗口使用：

- 同一进程：插件维护 `sessionId -> window` 归属表，并在 `resume` 前检查 `ctx.agents.get()`；
- 跨进程：DSH 的 JSONL 写租约会在第二个写者打开时抛 `SessionAlreadyOwnedError`，插件把它转成
  “正被其他窗口/进程使用”；
- `/resume` 失败时保留当前会话，不会先清空窗口。

## 审批与问答

- 工具审批走 `approval/request`，聊天里回「允许」或「拒绝」；
- `ask_user_question` 走 `user-questions/request`，回序号/选项文字/自定义答案；
- 审批和问答提示发到**当前输出点**；不做“按 turn 来源路由”，也不按群排队。输入本来就是单窗口的，
  哪个来源的回复先把答案送进来就归它；
- 群里回答要 `@机器人` 或回复提示消息；私聊直接回。

## 架构与移植

`src/index.mjs` 是渠道无关的引擎；它只依赖 `src/adapters/index.mjs` 返回的适配器：

```ts
interface ChannelAdapter {
  id: string
  capabilities: { threads, edit, reply, mentions, maxTextLength }
  start(): void
  stop(): void
  on(event: 'ready'|'message'|'dm-message'|'close', handler): void
  listGroups(): Promise<Group[]>
  joinGroup(groupId): Promise<Group>
  sendMessage(groupId, text, replyTo?): Promise<Message>
  sendDirect(conversationId, text, replyTo?): Promise<Message>
}
```

换平台 = 写一个 `src/adapters/<platform>.mjs` 并在 `createChannelAdapter()` 里注册；
单窗口状态、命令层、审批/问答、分段都不需要改。群 id / 私聊 conversation id 都是不透明字符串。

## 测试

```sh
node --test test/*.test.mjs
```

`test/window.test.mjs` 用 fake host + 真实 chat-server 覆盖：纯文本输入、输出点切换、群回复输入、
`/new` `/resume` `/exit`、审批/问答、`/permission`、同进程会话占用。

另外在 `DSH 0.2.2-rc.5` + 临时 profile 上实测了插件加载、`/new /status /permission /exit /resume`、
私聊输入/输出、进程重启后恢复会话与输出点；该次没有接真实模型。

## 限制

- 一个 bot 账号一个窗口；同一进程重复启动同账号会被拒绝。跨进程跑同账号仍会重复收消息（日志和会话占用仍受 DSH 保护）。
- 同一时间只有一个活动会话；`/new` 或 `/resume` 会 dispose 旧会话，不保留后台运行。
- 输出点变化后，普通 assistant 文本可能发到另一个群/私聊；这是单窗口模型接受的取舍。
- 模型看不到来源信息；多个群/私聊的上下文会合并。
- 没有线程、富文本、图片或文件；没有 `/preset`。
- 聊天服务重启后 token 失效，插件会自动重连并重新登录。
