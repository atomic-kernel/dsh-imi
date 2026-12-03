# 窗口与会话

## 窗口模型

- 一个 dsh 进程只承载一个 bot 账号、一个窗口、一个 backend 实例。
- 同一进程不跑多个 bot/backend/window；多个 bot 用多个 dsh 进程。
- 同一 backend 的多个 bot 进程可以共用一份 profile，用环境变量区分账号；不同 backend 用不同 profile。

## 启动

- 每次启动都是新窗口；不自动恢复上一次会话。
- 启动时没有活动会话；窗口设置从共享偏好 seed。
- 默认 cwd：从进程启动目录向上找最近的 git worktree root；找不到就用启动目录。不读 cwd 配置。
- 第一条**非命令**消息自动用窗口设置创建会话并投递。
- 命令不创建会话；`/model`、`/reasoning`、`/permission` 等只改窗口/偏好。

## 会话切换

### `/new [路径]`

- 路径为绝对路径或相对当前窗口 cwd 的路径；目录必须存在。
- 路径非法时保留当前会话并报错。
- 合法时：
  1. dispose 当前会话（不删除历史）；
  2. 更新窗口 cwd；
  3. 重新读取共享偏好（model / effort / permission）；
  4. 标记“待新建”；
  5. 不立即创建会话，也没有新的 session id。
- 下一条非命令消息才真正创建会话。
- 运行中的会话也可以直接 `/new`；旧会话只 dispose，之后仍可 `/resume`。

### `/resume <序号|id>`

- 立即恢复已有会话。
- 会话是事实来源：model、cwd、effort、permission 用会话记录覆盖窗口显示。
- cwd 取 `session.header.cwd`；不回写共享偏好。
- 成功后清掉“待新建”状态，dispose 旧会话。
- 失败时保留当前会话并报错。

### 会话生命周期

- 一个窗口同时只有一个活动会话。
- `/new`、`/resume` 会 dispose 旧会话，不保留后台任务。
- `/stop` 只停当前任务，不 dispose 会话。
- `/sessions` 列出最近会话；`/resume` 支持序号或会话 id。
- `/status` 显示窗口、活动会话、cwd、模型、权限、状态和占用。
- `/whoami` 显示当前 bot/窗口身份。

## 共享偏好

```text
~/.dsh-imi/
├─ model.json
├─ effort.json
└─ permission.json
```

- 用户级共享，不按 bot 分 key。
- 启动时 seed 窗口；`/model`、`/reasoning`、`/permission` 写偏好 + 窗口；有活动会话时立即应用。
- `/new` 重新读取偏好；`/resume` 会话覆盖显示，但不回写偏好。
- `/resume` 后再 `/new` 会回到最后一次 `/model` / `/permission` 的共享偏好。
- cwd 不落偏好：启动 git root；`/new <路径>` 更新；`/resume` 从会话更新；进程重启回启动目录。
- 偏好缺失时用 profile 的 provider/model/permissionPreset 作 fallback，再退 DSH 默认。

## DSH_HOME 与多进程

- 多个 bot 进程共享 `$DSH_HOME` 的 sessions/credentials。
- `/sessions` 会看到该 HOME 下所有 bot 的会话。
- 会话独占仍由进程内归属表 + DSH JSONL 写租约保护。
- 一个账号在多个进程重复登录会重复收消息；不要这样跑。
