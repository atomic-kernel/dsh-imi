# dsh-im-tui

DSH 宿主插件：把「TUI 办公聊天」的群消息接进 DeepSeek Harness 的 agent。

> 只实现了聊天侧需要的最小面：群 → 会话绑定、消息进出、命令透传、会话管理、审批/问答桥接。
> 不内置人格、记忆或额外工具；agent 能力由宿主 profile 与 preset 决定。

## 配置

```yaml
- insert:
    - id: dsh-im-tui
      name: dsh-im-tui
      config:
        server: 127.0.0.1:7474          # 聊天服务地址
        username: dshbot                 # 机器人账号（需先注册并加入群）
        passwordEnv: CHAT_BOT_PASSWORD   # 或 password / 环境变量 CHAT_BOT_PASSWORD
        cwd: /path/to/workspace          # 新会话的默认工作目录
        provider: deepseek-official      # 可选；留空则用宿主默认路由
        model: deepseek-chat
        reasoningEffort: high            # 可选
        permissionPreset: workspace-write
        requireMention: true             # 群里必须 @机器人 才触发
        autoJoinGroups: true             # 启动时自动加入所有群
        allowedUsers: []                 # 允许驱动的用户名；空 = 不限制
        showToolCalls: false             # 是否把工具调用当进度发到群里
        stateDir: ~/.dsh/im-tui          # 绑定关系存储
        interactionTimeoutMs: 300000
        maxReplyChars: 3500
```

## 聊天内命令

`/help`、`/new`、`/sessions`、`/switch <序号|id>`、`/resume <id>`、`/workspace [路径]`、
`/model [provider/model]`、`/reasoning <effort>`、`/permission [名称]`、`/status`、`/stop`、
`/goal ...`、`/plan ...`、`/compact`。

`/goal /plan /compact` 直接交给宿主的 `ctx.commands.execute()`，所以行为与 TUI 完全一致；
其余命令由插件调宿主服务（`ctx.agents`、`ctx.sessionQuery`、`ctx.workingDirectory`、
`ctx.permissionPresets`）。

直接 `@机器人` 说话会作为一轮 prompt 进入当前群绑定的会话；assistant 文本会分段发回群里。
审批与 `ask_user_question` 通过 `approval/request`、`user-questions/request` 两个 waterfall
监听器转成聊天消息，回复「允许/拒绝」或选项序号即可。

## 架构与移植

`src/index.mjs` 是渠道无关的引擎；它只依赖 `src/adapters/index.mjs` 返回的适配器：

```ts
interface ChannelAdapter {
  id: string
  capabilities: { threads, edit, reply, mentions, maxTextLength }
  start(): void
  stop(): void
  on(event: 'ready'|'message'|'close', handler): void
  listGroups(): Promise<Group[]>
  joinGroup(groupId): Promise<Group>
  sendMessage(groupId, text, replyTo?): Promise<Message>
}
```

换平台 = 写一个 `src/adapters/<platform>.mjs` 并在 `createChannelAdapter()` 里注册；
会话绑定、命令层、审批/问答、分段都不需要改。消息信封与群 id 都是不透明字符串。

## 已验证（2026-11-22，独立 `bot` profile + 真实模型）

| 能力 | 结果 |
|---|---|
| `/help /new /sessions /switch /status` | ✅ |
| `/model /reasoning high /permission /workspace` | ✅ |
| `bash` 执行并回传输出 | ✅（`hello-from-dsh`、`second-run`） |
| `write` 越工作区写入 → 聊天内审批 → 允许后执行 | ✅ |
| `/goal ...` 自主轮次执行、自动完成 goal | ✅（写出了 `/tmp/im-goal-done.txt`） |
| `ask_user_question` → 聊天内选项 → 回答回填 | ✅ |
| 工具面核对 | bash、read/write/edit、job_*、goal、subagent、skill、workflow 等均在请求工具表中 |

> 审批测试在 `danger-full-access + approval ask` 下用越界 `write` 触发；纯 `bash` 在
> full-access 下不需要审批。

## 测试

```sh
node --test test/*.test.mjs
```

## 限制

- 目前只支持群聊，没有私聊/线程模型；一个群一个会话（`/switch` 可改绑定）。
- 审批/问答一次只处理一个，按群排队；超时按取消/跳过处理。
- 聊天服务重启后 token 失效，插件会自动重连并重新登录。
- 没有实现富文本、图片、文件；文本优先，后续 adapter 再补。
