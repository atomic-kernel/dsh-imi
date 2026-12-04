# 命令与配置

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
/output-interval <秒>
/show-tools <正则> <参数行数>
/show-tools-result <正则> <结果行数>
/show-thinking [on/off] <行数>
```

- 命令是否创建会话、`/new` 的延迟创建、`/status` 提示、偏好与 cwd 规则见 [window-and-sessions.md](window-and-sessions.md)。
- `/goal`、`/plan`、`/compact` 需要活动会话，透传给宿主命令。
- `/stop` 只停当前任务；`/cancel` 只取消当前审批/问卷。
- `/output-interval`：`0` 每个完整块立即发送；`>0` 按间隔合并 FIFO，合并后只留一个 footer；用户消息、`turn/start`、idle 有特殊 flush；运行中切到 0 会立即 flush 当前 FIFO，切到 >0 重新计时。见 [output-flow](output-flow.md)。
- `/show-*`：`-1` 表示不限制；实时生效；见 [tools-and-rendering](tools-and-rendering.md)。
- 实时命令的回复直接走发送链，不进入 OutputFifo，不等待 A 的 0.5s 窗口。

## profile 与 backend 选择

```sh
dsh plugin add <profile-name> <dsh-imi源码目录>
```

- 每次创建的是完整、内容相同的 profile。
- 之后只在各自 `cordis.patch.yml` 里写 `backend: <短名>` 和后端配置。
- `backend` 是短名，不是包名。
- backend 专用配置和通用配置在同一个 `config` 下扁平排列。
- 同一 profile 可以用环境变量跑多个 bot 进程；不同 backend 用不同 profile。

示例：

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
    provider: deepseek-official
    model: deepseek-chat
    reasoningEffort: high
    permissionPreset: workspace-write
    toolSettleDelayMs: 500
    toolArgMaxChars: 100
    outputIntervalSec: 0
    interactionTimeoutMs: 300000
```

## 配置键

| 键 | 归属 | 说明 |
|---|---|---|
| `backend` | core | backend 短名；决定实例化哪个实现 |
| `server` | backend | fake-tui：聊天服务地址 |
| `usernameEnv` | backend | bot 用户名环境变量名 |
| `passwordEnv` | backend | bot 密码环境变量名 |
| `allowedUsers` | backend | 允许驱动 bot 的用户名；空 = 不限制 |
| `outboundQuote` | backend | `none` / `last-input` |
| `provider` / `model` / `reasoningEffort` | core fallback | 偏好缺失时的默认路由 |
| `permissionPreset` | core fallback | 偏好缺失时的默认权限 |
| `toolSettleDelayMs` | core | A/B 吸收窗口，默认 500ms；`0` 表示不等待 |
| `toolArgMaxChars` | core | 工具参数/命令行截断，默认 100 |
| `outputIntervalSec` | core | 默认 0；0 立即，>0 聚合 flush |
| `interactionTimeoutMs` | core | 审批/问卷等待上限 |

- 共享偏好文件：`~/.dsh-imi/model.json`、`effort.json`、`permission.json`。
- 偏好优先级：共享偏好 > profile 配置 > DSH 默认。
- 机器人密码只从环境变量读取，不写日志、不写偏好、不写窗口状态。
