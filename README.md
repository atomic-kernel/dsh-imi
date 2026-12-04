# dsh-imi

**Instant Messaging Interface for DeepSeek Harness** —— 把聊天软件变成 DSH 的远程入口。

> **一个 dsh 进程 = 一个 bot 账号 = 一个窗口 = 一个 backend 实例。**
>
> 当前目录迁移与实现进度见 [AGENTS.md](AGENTS.md)。

它由两部分组成：

1. **dsh-imi 核心**：窗口、命令、审批/问答、偏好、会话生命周期，以及 DSH Host 调用。
2. **backend 后端**：IM 连接、消息过滤、引用拼装、输出点、分段与发送。
   `fake-tui` 是其中一个 backend 实现（配套本仓库的 fake chat server/TUI）；`qq` 是另一个 backend 实现。

窗口/会话行为对标 dsh-tui：窗口级设置、第一条非命令消息建会话、`/new`/`/resume` 切会话。

```text
IM 客户端 ◄──── IM 协议 ────► IM 服务器 / IM 网关
                                  ▲
                                  │ bot 账号登录 / 入站事件 / send
┌─────────────────────────────────┼──────────────────────────────────────┐
│ dsh 进程（一个进程 = 一个 bot 账号 = 一个窗口）                        │
│  ┌──────────────────────────────┴───────────────────────────────────┐  │
│  │ dsh-imi 插件                                                    │  │
│  │  ┌──────────────────────┐        ┌────────────────────────────┐  │  │
│  │  │ src/ 桥接核心        │◄──────►│ 选中的 backend 实现        │  │  │
│  │  │ 单窗口 / 命令 / 审批 │ 端口   │ start/stop/send            │  │  │
│  │  │ 问答 / 进度 / 状态   │        │ 过滤/引用/输出点/分段      │  │  │
│  │  └──────────────────────┘        └────────────────────────────┘  │  │
│  │   imi-core-port.mjs: imi_core_input(text)                        │  │
│  └──────────────────────────────────────────────────────────────────┘  │
│                                  ▲                                     │
│                                  │ DSH Host API（进程内）               │
│  ┌───────────────────────────────┴─────────────────────────────────┐   │
│  │ DSH Host / 核心（agent / tools / session / commands / …）       │   │
│  └─────────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────────┘
```

## 设计原则：只做界面，不做能力

dsh-imi 的定位与 dsh-tui、DSH Web 一致：**它们都是操作 DSH 核心的界面，只是 dsh-imi 的界面
长在 IM 里**。能力来自 DSH 宿主，不来自界面。

| 层面 | 谁负责 | dsh-imi 做什么 |
|---|---|---|
| bash / 文件 / job / goal 工具 / 子 agent / skills | DSH 官方 host 包 | 零实现；只保证 profile / preset 挂载 |
| 模型 / effort / 压缩 / goal / plan / permission / 会话 | DSH 服务 + 命令 | 薄路由 + 状态展示 |
| 审批 / ask_user / plan review | DSH waterfall | 转成聊天消息并回填答案，否则 fail-closed |
| 聊天协议 / 群 / `@` / 引用 / 输出点 | backend 后端 | 过滤、引用拼装、发送、分段、保序 |
| 窗口 / 命令 / 偏好 / 会话生命周期 | dsh-imi 核心 | 单窗口状态和 DSH 调用 |

因此：

- **不重写** DSH 的 agent、工具、会话、权限实现；
- **不添加** 人格、记忆、额外工具、Web 管理台、插件市场、第二套配置中心；
- **不复制** dsh-tui 的界面/settings；需要 TUI 用 dsh-tui，需要浏览器用 DSH Web；
- **换平台只增加一个 backend 实现**：实现 `imi_backend_start/stop/send` 并调用
  `imi_core_input(text)`；核心不随平台变。

## 两个接口

前后端只通过两条文本接口和生命周期互相调用：

```js
// backend 导出
imi_backend_start(config, context)   // 初始化连接/监听；后台重连
imi_backend_stop()          // 插件/窗口退出时调用一次
imi_backend_send(text)      // core -> backend；一次一个逻辑消息

// 核心端口导出
imi_core_input(text)        // backend -> core；一次一条有效气泡
```

- `imi_backend_start` 只在插件/窗口启动时调用一次；`imi_backend_stop` 只在退出时调用一次。
  运行中只重复调用 `imi_backend_send` 和 `imi_core_input`。
- 只有文本过界。核心不知道 message id、发送者、群/私聊、回复目标、输出点和平台能力。
- backend 不知道 DSH 会话、命令、agent、审批/实现。
- 一次 `send` = 一条逻辑消息；backend 可以按平台限制拆成多条物理气泡，但必须保序。
- `send` 返回 boolean；核心不包裹超时、不重放，失败只记日志并发一条失败气泡。
- 完整合同见 [docs/design/backend-contract.md](docs/design/backend-contract.md)。

## 接入 DSH

每个 `dsh plugin add <profile-name> <dsh-imi源码目录>` 从同一份源码创建一个完整 profile；
刚创建出来的 profile 内容相同，之后只在各自 `cordis.patch.yml` 里选择 backend 并填配置。

```sh
dsh plugin add <profile-name> <dsh-imi源码目录>
```

每个 profile 都包含 dsh-imi 核心和全部 backend 实现。配置形状：

```yaml
- id: dsh-imi
  name: dsh-imi
  config:
    backend: <短名>
    # backend 独有配置
    ...
    # 通用配置
    model: deepseek-chat
```

`backend` 是短名，不是包名；backend 专用键和通用键在同一个 `config` 下扁平排列。
同一个 profile 可以用环境变量跑多个 bot 进程；不同 backend 用不同 profile：

```sh
dsh --profile <profile-name>
```

具体 backend 的配置和聊天用法见对应文档，例如
[fake-tui backend](backends/fake-tui/docs/README.md)。

## 窗口生命周期

1. **启动**：新窗口，无会话；窗口设置从 `~/.dsh-imi` 共享偏好 seed；cwd 按 dsh-tui 逻辑，
   从进程 cwd 向上找最近的 git worktree root，找不到才用进程 cwd。
2. **第一条非命令消息**：用窗口状态创建会话并投递；不需要 `/new`/`/resume`。
3. **命令**：不创建会话；`/model`、`/reasoning`、`/permission` 改窗口和共享偏好；
   `/goal`、`/plan`、`/compact` 需要活动会话。
4. **`/new [路径]`**：校验路径 → dispose 当前会话 → 更新窗口 cwd → 重新读共享偏好 →
   标记待新建；不立即 create、没有 session id；下一条非命令消息创建。
5. **`/resume <序号|id>`**：立即恢复；会话日志覆盖窗口显示；cwd 取 `session.header.cwd`；
   不回写偏好；清掉待新建。
6. **`/new`、`/resume` 在运行中可直接切**；上一个会话只 dispose，不删除，之后仍可 `/resume`。
7. **会话切换用 `/new`、`/resume`**；换目录用 `/new <路径>`，停任务用 `/stop`，结束进程用 Ctrl+C。

## 命令

```text
/help
/new [路径]
/resume <序号|id>
/sessions
/status
/whoami
/model [provider/model]
/reasoning <effort>
/permission [名称]
/stop
/cancel
/goal ...
/plan ...
/compact
```

- `/new` 后没有 session id；`/status` 显示“下一条非命令消息将在 <cwd> 新建会话”。
- 命令的 `@` / 私聊投递规则由 backend 决定；fake-tui 的规则见其文档。
- 审批/问卷回答可以引用提示消息；核心会去掉开头连续的 `> ` 行再解析。
- `/cancel` 取消当前审批/问卷；引用回复先剥掉 `> ` 引用块，正文为 `/cancel` 即生效。

## 共享偏好与 cwd

```text
~/.dsh-imi/
├─ model.json        # { provider, model }
├─ effort.json       # { reasoningEffort }
└─ permission.json   # { permissionPreset }
```

- 用户级共享，多个 bot 进程只共享“下一次新会话的默认值”，不会覆盖另一个进程的活动会话。
- `/model`、`/reasoning`、`/permission` 写偏好 + 窗口；有活动会话时立即应用。
- `/new` 重新读偏好；`/resume` 会话覆盖显示但不回写偏好。
- 因此 `/resume` 后再 `/new` 会回到最后一次 `/model` / `/permission` 的共享偏好，
  这是 dsh-tui 的行为。
- cwd 不落偏好：启动 git root；`/new <路径>` 更新；`/resume` 从会话更新；进程重启回启动目录。
- 偏好缺失时用 profile 的 `provider` / `model` / `permissionPreset` 作 fallback，再退 DSH 默认。

## 目录

```text
backends/fake-tui/docs/     fake-tui 文档（README、protocol）
backends/fake-tui/src/      fake-tui backend 实现
backends/fake-tui/tests/    fake-tui 测试
backends/fake-tui/app/      fake chat server/TUI
backends/<其它 backend>/
docs/requirements/          对外行为需求
docs/design/                架构、合同、核心、数据、输出 FIFO/异步、渲染
docs/research/              DSH/dsh-tui 行为研究
src/                        核心代码
tests/                      核心测试
```

backend 实现（如 `fake-tui`、`qq`）在 `backends/<backend>/` 下；每个 `dsh plugin add` 创建的
profile 都包含全部实现，YAML 的 `backend` 短名只实例化一个。

## 文档

- [文档索引](docs/README.md)
- [需求](docs/requirements/README.md)：窗口/会话、消息/输入、完整块/输出顺序、状态/底栏、工具/渲染、命令/配置。
- [设计](docs/design/README.md)：架构、backend 合同、核心、数据结构、输出 FIFO/异步、工具渲染。
- [研究](docs/research/README.md)：DSH/dsh-tui 的事件序列、异步 job/subagent、窗口、输出通道、思考、工具、指标与状态研究。
- [fake-tui backend](backends/fake-tui/docs/README.md)：本地 fake chat server/TUI、配置、过滤与验证。
- [fake-tui 协议](backends/fake-tui/docs/protocol.md)：fake chat server/TUI 的帧、认证、群组、消息、事件、错误码。

## 限制

- **一个 dsh 进程只能跑一个 bot/backend/窗口**；多个 bot 用多个进程；同一 backend 可共用
  一份 profile，不同 backend 用不同 profile。
- **一个窗口只有一个活动会话**；`/new` / `/resume` 会 dispose 上一个会话，不保留后台任务。
- **输出点可能串**：普通 assistant 文本会发给最后一个有效输入所在的群或私聊；模型不感知来源。
  并发场景下 `/status` 等命令的输出也可能返回到其他聊天框，这是单窗口模型的取舍。
- **会话切换用 `/new`、`/resume`**；换目录用 `/new <路径>`，停任务用 `/stop`。
- **启动总是新窗口**：不自动恢复上一次会话；已有会话用 `/resume`。
- **共享 `DSH_HOME`**：多个 bot 进程共享 sessions/credentials，`/sessions` 会看到所有 bot 的会话。
- **共享偏好**：`~/.dsh-imi` 是用户级；bot A 的 `/model` 会影响 bot B 下一次 `/new` 的默认值。
- 暂不支持线程、图片/文件/富文本。
- 审批/问答一次只处理一个；提示发到当前输出点，不按来源路由；超时按取消/跳过。
- 暂不支持 `/preset`：bot profile 没有挂 agent presets；需要时挂载它们或补一个薄命令。

## 说明

设计与 API 用法参考了 ≥500★ 的项目（如 `xmanrui/dsh-im`、`tencent-connect/dsh-qqbot`）与
DSH 自带文档，但代码为独立实现，未复制上述项目的源码。
