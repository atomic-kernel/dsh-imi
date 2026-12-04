# bot profile（无 TUI / 无 Web）

这是一个 `dsh-base + dsh-imi` 的常驻 profile：不打开终端界面，也不开浏览器，只把 IM bot
接进 DSH agent。

设计模型：

- **一份 profile** 可以启动多个 dsh 进程；
- **一个 dsh 进程 = 一个 bot 账号 = 一个窗口 = 一个 backend 实例**；
- bot 账号/用户名/密码通过环境变量给，不写进 profile；
- 每个 profile 由 `dsh plugin add <profile-name> <dsh-imi源码目录>` 从同一份源码创建，
  内容完整且相同；YAML 的 `backend` 短名只选一个实现。

## 安装

```sh
# 创建两个完整、内容相同的 profile
dsh plugin add dsh-imi-qq <dsh-imi源码目录>
dsh plugin add dsh-imi-fake-tui <dsh-imi源码目录>
```

两个 profile 都包含 dsh-imi 核心和全部 backend 实现。然后改各自的 `cordis.patch.yml`：

profile 目录：

```text
$DSH_HOME/profiles/<profile-name>/
├─ package.json         # bundles: dsh-base + dsh-imi
├─ cordis.yml           # 空入口
├─ cordis.patch.yml     # 插件配置（backend / 后端配置 / 通用配置）
└─ node_modules/        # dsh-imi（含全部 backend 实现）
```

fake-tui profile 的 `cordis.patch.yml`：

```yaml
- id: dsh-imi
  name: dsh-imi
  config:
    backend: fake-tui
    # fake-tui 后端独有配置
    server: 127.0.0.1:7474
    usernameEnv: DSH_IMI_USERNAME
    passwordEnv: DSH_IMI_PASSWORD
    allowedUsers: []
    outboundQuote: none
    # 通用配置
    permissionPreset: workspace-write
```

qq profile 只把 `backend` 和 qq 独有配置换掉，其余 profile 内容不变。

## 启动

每个 bot 进程设置自己的环境变量，然后启动同一份 profile：

```sh
export DSH_IMI_USERNAME=dshbot
export DSH_IMI_PASSWORD='botpass1234'
dsh --profile dsh-imi-fake-tui
```

多个 bot（同一 backend）：

```sh
# 进程 A
DSH_IMI_USERNAME=dshbot_a DSH_IMI_PASSWORD='...' dsh --profile dsh-imi-fake-tui

# 进程 B
DSH_IMI_USERNAME=dshbot_b DSH_IMI_PASSWORD='...' dsh --profile dsh-imi-fake-tui
```

不需要为每个 bot 建一份 profile。dsh 进程本身是窗口边界；多开进程即可。不同 backend 用不同
profile（YAML 不同）。

## 模型

`cordis.patch.yml` 里可以留空 `provider`/`model`：会使用 DSH 默认路由。要固定模型，填写
`provider`/`model`（以及可选的 `reasoningEffort`），或者在 profile 里配置 provider。

窗口设置优先于 profile fallback：

- 启动时先读 `~/.dsh-imi/model.json` / `effort.json` / `permission.json`；
- 偏好缺失才用 profile 的 `provider` / `model` / `reasoningEffort` / `permissionPreset`；
- 再退 DSH 默认。

## 权限

- `permissionPreset: workspace-write` 会要求审批；审批会发到聊天里，回复「允许/拒绝」。
- 无人值守时可用 `danger-full-access`（免审批），但要自己承担风险。
- 部分环境缺少 `workspace-write` 的沙箱后端（bash 会报 “no sandbox provider”），此时可临时
  用 `danger-full-access` 验证链路，或在宿主机上配置好沙箱。
- 窗口 permission 可以通过 `/permission` 修改，并写入 `~/.dsh-imi/permission.json`。

## 验证

启动后，用另一个账号在群里发：

```text
@dshbot /help
@dshbot 用 bash 执行 echo hello，只回复输出
```

预期分别收到帮助、`hello`。第一条**非命令**消息会自动创建会话，不需要先 `/new`。

`/sessions`、`/resume <id|序号>`、`/status`、`/model`、`/reasoning`、`/permission`、
`/goal ...`、`/plan ...` 均可用。换目录用 `/new <路径>`；停当前任务/取消审批/问卷用 `/esc`。
`/new` 在回合运行中会拒绝；`/resume` 在旧 turn 运行时会先中断旧 turn 再切换，不重放历史。

## 行为

- 私聊 bot、群里显式 `@dshbot` 都会进入同一个窗口；只引用/回复 bot 但不 `@` 不算输入。
- 启动是新窗口，不自动恢复上一次会话；已有会话用 `/resume`；`/resume` 不重放历史。
- 输出发给最后一个有效输入所在的群或私聊。
- 一个窗口同时只有一个前台活动会话；`/new` 运行中拒绝，`/resume` 运行中先中断旧 turn 再切换。
- 回合运行中发普通消息是插话；真正进入当前回合时回一条 `[插话] 已进入当前回合`。
- 审批/问卷等待时进入模态，只接受合法答案和 `/esc`；`/esc` = 按一次 Esc：
  审批拒绝、问卷首题取消/后续回上一题、running 中断 turn、空闲无动作。
- 多个 bot 进程共享 `DSH_HOME` 的 sessions/credentials，`/sessions` 会看到所有 bot 的会话。
- `~/.dsh-imi` 偏好是用户级共享的；bot A 的 `/model` 会影响 bot B 下一次 `/new` 的默认值。
