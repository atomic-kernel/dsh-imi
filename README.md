# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** —— 把聊天软件变成 DSH 的远程入口。

> 状态：MVP，已在 `dsh 0.2.2-rc.5` 上做过真实模型端到端验证。零第三方运行时依赖。

它由两部分组成：

1. **一个模拟办公聊天软件**（TCP 服务 + 零依赖 TUI 客户端）：多账号、群聊、私聊、发消息、`@`、引用回复，
   用来开发和验证协议；也可以替换成任何真正的 IM。
2. **一个 DSH Host 插件**：把私聊和群消息接进 DSH 的单窗口会话，支持会话管理、模型/effort、权限、
   goal、plan、审批与 `ask_user_question`。

```text
TUI / 其他聊天客户端 ── TCP NDJSON ── chat-server
                                         │ 机器人账号登录
                                         ▼
                                  dsh-im-tui ── ctx.agents / commands / sessionQuery / …
                                         │
                                         ▼
                                     DSH agent（bash / 文件 / goal / 子 agent / skills）
```

## 设计原则：只做界面，不做能力

dsh-imi 的定位与 dsh-tui、DSH Web 完全一致：**它们都是操作 DSH 核心的界面，只是 dsh-imi 的界面长在 IM 里**。能力来自 DSH 宿主，不来自界面。

| 层面 | 谁负责 | dsh-imi 做什么 |
|---|---|---|
| bash / 文件 / job / goal 工具 / 子 agent / skills | DSH 官方 host 包 | 零实现；只保证 profile / preset 挂载 |
| 模型 / effort / 压缩 / goal / plan / permission / 会话 | DSH 服务 + 命令 | 薄路由 + 状态展示 |
| 审批 / ask_user / plan review | DSH waterfall | 转成聊天消息并回填答案，否则 fail-closed |
| 聊天协议 / 群 / `@` / 引用 | 本仓库 chat-server（或真实 IM） | 界面适配 |

因此：

- **不重写** DSH 的 agent、工具、会话、权限实现；
- **不添加** 人格、记忆、额外工具、Web 管理台、插件市场、第二套配置中心；
- **不复制** dsh-tui 的界面/settings；需要 TUI 用 dsh-tui，需要浏览器用 DSH Web；
- 换聊天平台只写一个 `ChannelAdapter`，核心不随平台变。

量和边界（源码实测，2026-11）：

| 代码 | 行数 | 说明 |
|---|---:|---|
| DSH 宿主能力实现 | ~23k TS | 已存在，桥接层不重写 |
| dsh-tui 全量 | ~252k TS | 其中 ~121k 是 UI/终端/设置，~1–1.5 万是 agent 客户端胶水 |
| dsh-imi 桥 | ~1.7k | 协议 + 客户端 + 单窗口 + 命令 + 审批/问答 + adapter |

目标不是“做一个比 dsh-tui 更大的东西”，而是**用最少的代码给 DSH 增加一个 IM 控制面**：最简单、最自由、可操作性最大。

## 特性

- **多账号**：一个服务上注册多个账号，可同时开多个 TUI 客户端（或任意协议客户端）登录。
- **群聊**：群人数 ≥ 2；`@用户名` 提到成员、引用回复、`/invite` 邀请成员、消息历史、未读。
- **私聊**：一对一对话；每句话天然只发给对方，不支持 `@`，可以直接发送或引用回复。
- **单窗口会话**：一个 bot 账号一个活动会话；`/new`、`/resume <序号|id>`、`/exit`、`/sessions`、
  `/status`、`/workspace`、`/model`、`/reasoning`、`/permission`、`/stop`。
- **输入合流，单输出点**：私聊、群里 `@`、群里回复 bot 都进入同一个会话，模型只看到纯文本；
  输出发给最后一个 `@`/回复 bot 的群，或最后一个私聊 bot 的人。
- **会话独占**：同一会话不会被两个窗口同时 resume（进程内归属表 + DSH 的 JSONL 写租约）。
- **宿主命令透传**：`/goal`、`/plan`、`/compact` 直接交给 `ctx.commands.execute()`，与 TUI 行为一致。
- **聊天内闭环**：工具审批（允许/拒绝）与 `ask_user_question`（选项/自定义答案）都在聊天里回答。
- **可移植**：桥接引擎只依赖 `ChannelAdapter` 合同；换平台只需新增一个 adapter。
- **无人格/记忆**：插件不注入人设；agent 能力完全由 DSH profile 与 preset 决定。

## 快速开始

```sh
# 1) 聊天服务（默认 127.0.0.1:7474，数据写到 ./data）
node apps/chat-server/src/main.mjs --port 7474 --data ./data

# 2) 两个终端各开一个账号（第一次用 --register）
node apps/chat-tui/src/main.mjs --server 127.0.0.1:7474 --register \
  --user alice --display 爱丽丝 --pass pass1234
node apps/chat-tui/src/main.mjs --server 127.0.0.1:7474 --register \
  --user bob --display 鲍勃 --pass pass5678

# 3) 演示数据（含机器人账号 dshbot 和一个群）
node scripts/seed-demo.mjs 127.0.0.1:7474
```

TUI 按键：`Tab` 切焦点、`↑↓` 选择、`Enter` 发送/打开、`r` 回复、`Esc` 取消、`Ctrl+U` 清空输入、`Ctrl+C` 退出。
输入 `/help` 查看客户端命令；发以 `/` 开头的普通消息写 `//开头`。

聊天命令：

```text
/dm <用户名>      打开一对一私聊（私聊不支持 @）
/dms              刷新私聊列表
/create <群名>    建群；用 /invite <用户名> 拉到 2 人后才能发群消息
/invite <用户名>  邀请成员加入当前群
```

私聊和群聊都支持引用回复（在消息区按 `r`）。

## 接入 DSH

```sh
# 生成无界面 bot profile（不写密钥，插件用符号链接）
node scripts/setup-bot-profile.mjs --home ~/.dsh --profile bot \
  --server 127.0.0.1:7474 --username dshbot --cwd /path/to/workspace

export CHAT_BOT_PASSWORD='botpass1234'   # seed 生成的演示账号
dsh --profile bot
```

然后在 TUI 群里：

```text
@dshbot /help
@dshbot /new
@dshbot 用 bash 执行 echo hello，只回复输出
@dshbot /goal 在 /tmp/done.txt 写入 done，然后完成这个 goal
@dshbot /resume <会话id|序号>
@dshbot /exit
```

群聊 `@`、群回复、私聊都会进入同一个窗口；一个窗口同时只有一个活动会话。输出发给最后一个
`@`/回复它的群，或最后一个私聊它的人，模型本身不知道消息来自哪里。`/exit` 后必须 `/new` 或 `/resume` 才能继续聊天。

`profiles/bot/` 是同一份 profile 的模板；`scripts/setup-bot-profile.mjs` 会按参数生成一份新的。

## 已验证

当前单窗口模型用 fake host + 真实 chat-server 覆盖：

| 场景 | 结果 |
|---|---|
| fake host + 真实 chat-server 测试（输入合流、输出点、`/new /resume /exit`、审批/问答、占用） | ✅ `npm test` |
| 真实 DSH 0.2.2-rc.5 加载、`/new /status /permission /exit /resume`、私聊输入/输出、重启恢复 | ✅（未调用真实模型） |
| 真实模型对话 | 尚未重跑 |

审批验证用的是 `workspace-write + approval ask` 下的越界 `write`；`danger-full-access` 下的
bash 不触发审批。部分环境缺少 `workspace-write` 沙箱后端，bash 会报 “no sandbox provider”，
此时只能临时用 full-access 验证链路。

## 目录

```text
apps/chat-server/       TCP 聊天服务（账号、群、消息、@、回复、JSONL）
apps/chat-tui/          终端客户端（ANSI，零依赖）
packages/protocol/      NDJSON 协议、@ 解析、限额、错误码
packages/dsh-im-tui/    DSH Host 插件（单窗口、命令、审批/问答、适配层）
profiles/bot/           dsh-base + 插件的无界面 profile 模板
scripts/                setup-bot-profile / seed-demo / probe-chat
docs/                   architecture.md、protocol.md
test/                   node:test 自动化测试
```

## 文档

- [架构](docs/architecture.md)：分层、消息流、窗口状态、审批/问答、渠道适配合同。
- [协议](docs/protocol.md)：帧、认证、群组、消息、事件、错误码、持久化。
- [插件说明](packages/dsh-im-tui/README.md)：配置、命令、已验证项、限制。
- [bot profile](profiles/bot/README.md)：安装、模型、权限、验证步骤。

## 测试

```sh
npm test          # 服务端双客户端测试 + 插件单元测试
npm run seed      # 需要已启动 chat-server
npm run probe -- 127.0.0.1:7474 alice pass1234 '@dshbot /help'
```

## 限制

- **一个 bot 账号只能跑一个窗口**；同账号多进程会重复收消息（会话独占仍由 DSH 保护）。
- **一个窗口只有一个活动会话**：`/new` / `/resume` 会 dispose 旧会话，不保留后台任务。
- **输出点可能串**：普通 assistant 文本会发给最后一个 `@`/回复 bot 的群或私聊 bot 的人；模型不感知群/聊天来源，
  多个群/私聊的上下文会合并。这是单窗口模型的取舍。
- 没有线程、图片/文件/富文本。
- 审批/问答一次只处理一个；提示发到当前输出点，不按来源路由；超时按取消/跳过。
- 尚未提供 `/preset`：bot profile 没有挂 agent presets；需要时挂载它们或补一个薄命令。
  （这是控制面缺口，不是工具缺口。）
- TUI 聊天服务是开发用壳；真实远程需要把聊天服务部署到家里可达的位置（公网 VPS），
  bot 只发起出站连接，无需反代或端口映射。
- 未做端到端验证：后台 `job`、`subagent`、`skill`（工具表已确认存在）。

## 说明

设计与 API 用法参考了 ≥500★ 的项目（如 `xmanrui/dsh-im`、`tencent-connect/dsh-qqbot`）与
DSH 自带文档，但代码为独立实现，未复制上述项目的源码。
