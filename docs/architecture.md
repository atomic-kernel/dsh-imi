# 架构

> 设计原则：dsh-imi 只做界面。bash/文件/job/goal/子 agent/skills 由 DSH 官方 host 包实现；
> 模型/effort/压缩/goal/plan/permission/会话由宿主服务与命令实现。桥接层只负责消息注入、
> 命令路由、会话绑定、审批/问答回填和输出分段，不重写任何 agent 能力。

`dsh-imi` 由两块互相独立的部分组成：一个**聊天服务**（它不知道 DSH 的存在），和一个
**DSH Host 插件**（它不知道具体聊天平台的协议，只依赖渠道适配器）。

```text
TUI 客户端 ──┐
             ├── TCP / NDJSON ── chat-server ── 群、消息、账号、历史
其他客户端 ──┘                             │
                                           │ 机器人账号登录 + 入站事件
                                           ▼
                                  dsh-im-tui（Host 插件）
                                     ├─ 绑定表：群 ↔ 会话
                                     ├─ 命令层（/new /sessions …）
                                     ├─ 审批 / ask_user 桥
                                     └─ DSH 宿主服务
                                          ├─ ctx.agents.create/resume
                                          ├─ ctx.commands.execute
                                          ├─ ctx.sessionQuery
                                          ├─ ctx.workingDirectory
                                          └─ ctx.permissionPresets
```

## 分层

| 层 | 位置 | 职责 |
|---|---|---|
| 协议 | `packages/protocol` | NDJSON 帧、@ 解析、限额、错误码；客户端、服务端、插件共用 |
| 聊天服务 | `apps/chat-server` | 账号（scrypt）、群组、消息、@、引用、JSONL 持久化 |
| TUI 客户端 | `apps/chat-tui` | 登录、群列表、消息流、输入、@ 补全、引用回复、滚动 |
| 桥接引擎 | `packages/dsh-im-tui/src/index.mjs` | 群 ↔ 会话、命令、审批/问答、assistant 输出分段 |
| 渠道适配 | `packages/dsh-im-tui/src/adapters` | `ChannelAdapter` 合同 + `tui-chat` 实现 |
| Profile | `profiles/bot` | `dsh-base + dsh-im-tui` 的无界面常驻 profile 模板 |

## 消息流

### 入站

```text
群消息 → chat-server 广播到机器人连接
      → dsh-im-tui onChatMessage
      → 若有待处理审批/问答：作为回答消费
      → 是 / 开头：handleCommand
      → 否则：确保群有绑定会话 → agent.followup({ id, content, source })
```

每个用户消息都带一个 `id`（`randomUUID()`）。DSH 会把消息写进会话日志；缺少 `id` 会导致
持久化后的会话在恢复时校验失败。

### 出站

```text
agent 提交 assistant/message
      → ctx.on('session/event')
      → 按 sessionId 找到群
      → chunkText(3500) → messages.send
      → 回包带上最近一条入站消息的 replyTo
```

工具调用进度只在 `showToolCalls: true` 时发送；`turn/end` 为错误时把错误文本发回群里。

## 会话绑定

绑定文件：`$DSH_HOME/im-tui/bindings.json`（或 `stateDir`）。

```json
{
  "version": 1,
  "bindings": {
    "<groupId>": {
      "sessionId": "im-<uuid>",
      "cwd": "/path/to/workspace",
      "provider": "…",
      "model": "…",
      "reasoningEffort": "high",
      "groupName": "研发",
      "createdAt": "…",
      "updatedAt": "…"
    }
  }
}
```

- 首次在群里说话（或被 `@`）时创建会话：`ctx.agents.create({ sessionId, meta: { cwd }, agentOptions })`。
- 重启后按需恢复：`ctx.agents.resume({ resumeSessionId, agentOptions, setup })`；失败则以新会话兜底。
- `/new` 换新会话；`/switch <序号|id>` 绑定已有会话；`/workspace` 改当前会话目录。
- `agentOptions` 会在 resume 时补上，避免“会话没有 provider/model”的恢复失败。

## 命令层

插件自己的命令（调宿主服务）：`/help /new /sessions /switch /resume /workspace /model /reasoning /permission /status /stop /whoami`。

宿主命令直接透传：`ctx.commands.execute(agent, line, [], signal)`，目前覆盖
`/goal`、`/plan`、`/compact`，行为与 TUI 完全一致。这样插件不需要重新实现宿主命令。

## 审批与问答

两类交互都注册在**创建该 agent 的 scoped context** 上，因此只影响本插件创建的会话：

- `approval/request` → 发 `[审批] 工具：… 原因：…`，等待「允许/拒绝」→ 返回
  `allowed-once` / `rejected` / `cancelled`。
- `user-questions/request` → 逐题发选项，按序号/标签解析 → 返回 `{ answers }`。

同一群一次只处理一个交互（队列）；超时按取消/跳过；`/cancel` 可取消当前交互。
若 agent 未处于打开回合，DSH 自身的审批服务会失败关闭（`unavailable`）。

## 渠道适配

桥接引擎只依赖下面这个接口；换平台时写一个 `src/adapters/<name>.mjs` 并注册：

```ts
interface ChannelAdapter {
  id: string
  capabilities: { threads, edit, reply, mentions, maxTextLength }
  start(): void
  stop(): void
  on(event: 'ready' | 'message' | 'close', handler): void
  listGroups(): Promise<Group[]>
  joinGroup(groupId): Promise<Group>
  sendMessage(groupId, text, replyTo?): Promise<Message>
}
```

消息里的 `groupId` 是渠道不透明字符串；绑定、命令、审批、分段都与平台无关。

## 安全边界

- 聊天服务只监听本机回环（默认 `127.0.0.1:7474`）；远程使用应部署在可达的公网服务上，
  bot 只发起出站连接，不需要反代或端口映射。
- `allowedUsers` 为空表示不限制；生产环境应填用户名白名单。
- 审批策略来自 DSH profile：`workspace-write` 会要求聊天内批准；`danger-full-access` 不询问。
- 机器人密码只从配置或 `passwordEnv` 读取，不写入绑定文件。
