# Agent presets 与 `/preset`

> 本文定义 agent preset 的选择、持久化、会话锁定和 preset-patch 配置兼容；
> 命令表与 running gate 见 [命令与配置](commands-and-config.md)，会话切换见 [窗口与会话](window-and-sessions.md)。
> preset 决定的模型侧工具/提示词由 DSH 提供；dsh-imi 只负责选择窗口当前使用的 preset。

## 1. 总则

- dsh-imi 使用 DSH 的 agent preset 名册；官方名册为 `standard`、`ptc`、`minimal`、`cordis`，
  默认 `standard`。
- 每个会话在创建时选择一个 preset；创建后 preset 成为该会话的组成部分，不与其它 preset 混合。
- 新会话使用窗口当前默认 preset；默认值来源优先级：`~/.dsh-imi/agent-preset.json` >
  profile 的 `preset` 配置 > 名册默认值（`standard`）。
- `/resume` 恢复会话时使用会话自己记录的 preset；不修改默认值。
- 一个窗口同一时间只有一个活动会话；preset 选择不跨进程同步。

## 2. `/preset`

### 2.1 查看

- `/preset` 和 `/preset status` 等价，显示当前 preset 和可用名册：

```text
preset: standard
可用 presets：
* standard
  ptc
  minimal
  cordis
```

- `*` 标记当前 preset；不可加载的 preset 行尾显示 `（不可用）`。
- 没有活动会话时显示默认 preset。
- 名册为空或不可用时回 `agent presets 不可用。`。

### 2.2 切换

- `/preset <id>` 切换/保存 preset；参数只取第一个空白分隔的 token。
- 运行中拒绝：

```text
当前回合运行中，先 /esc 中断后再 /preset。
```

- idle 手动压缩进行中拒绝：回 `压缩进行中，先 /esc 取消压缩。`。
- preset 不存在：`没有找到 preset：<id>。`
- preset 不可加载：`preset 不可用：<id>。`，可追加宿主诊断。
- 目标等于当前会话 preset：`当前已经是 preset：<id>。`
- 没有活动会话：只保存为默认，回 `已保存 preset：<id>，下一次新会话生效。`
- 当前会话尚未开始第一个 turn：在窗口内切换并保存为默认，回 `已切换 preset：<id>。`
- 当前会话已经开始（日志里已有 `turn/start`）：preset 锁定，只保存为下一次新会话默认，
  回 `当前会话已开始，preset 已锁定（当前：<当前>）；已保存为下一次新会话默认：<id>。`
- 偏好写入失败时明确告知：已切换/已保存的文案追加或替换为“默认偏好写入失败”；
  preset 切换本身仍生效。
- 切换失败：`preset 切换失败：<原因>。`

### 2.3 持久化

```text
~/.dsh-imi/agent-preset.json    { "preset": "<id>" }
```

- 用户级共享；多个 bot 进程共享“下一次新会话的默认 preset”。
- 文件损坏/缺字段时忽略，回退到 profile `preset` 配置或名册默认值，不阻塞启动。
- `/new` 重新读取该文件；`/resume` 不回写。
- `/preset` 立即切换只作用于当前窗口；保存的默认值写入共享偏好，影响之后的新会话；不修改 profile 配置。

## 3. preset-patch 配置兼容

profile 可以用一行 declarative 配置替换 preset 内某个 row 的 `config`（不执行代码）：

```yaml
- insert:
    - id: my-preset-patch-standard
      name: '@deepseek-harness-imi/dsh-imi/preset-patch'
      config:
        preset: standard
        config:
          compaction-basic:
            headroomTokens: 0
            maxTokens: 131072
            thresholdRatio: 0.9
            retainRatio: 0.1
          tool-jobs:
            waitTimeoutMs: 120000
            maxWaitTimeoutMs: 120000
```

- 该配置与 dsh-tui 的
  `@deepseek-harness-tui/dsh-tui/preset-patch` **同形**；从 dsh-tui 切到 dsh-imi 时
  只需把 `name` 改成 `@deepseek-harness-imi/dsh-imi/preset-patch`，其余字段不变。
- `preset` 是 preset id；`config` 的 key 是 preset 内的 row id，value 是**完整替换**的
  row `config`（不深度合并）。嵌套 group 内的 row id 同样生效。
- 多个 preset-patch 行可以叠加；同一 preset 的同一 row 后者覆盖前者。
- 目标 row 不存在时记录 warning，不影响其它 row；`preset` 不存在或配置形状非法时忽略该行并记录 warning。
- 只有 active 的 preset-patch 行生效；`disabled` 行忽略。
- patch 只在注册 preset 时应用，因此：
  - 已开始的活动会话保留启动时的 preset 组成；
  - 修改 profile 后需要重启 dsh（或至少重新加载 profile）才生效；
  - `/new` 创建的新会话使用新组成。
- preset-patch 只影响 preset 声明内的 row；host 层的 row 用普通 profile patch 修改。
- 官方 preset 的 row id 以当前 DSH 版本的
  `@deepseek-ai/dsh-web-app/presets/<id>.patch.yml` 为准；dsh-imi 从安装的 DSH 生成静态名册。

## 4. 与其它命令的关系

- `/new`：下一次会话使用当前默认 preset；运行中仍按 `/new` 自身规则拒绝。
- `/resume`：使用目标会话记录的 preset；目标会话的 preset 不存在/不可加载时按恢复失败处理
  （`恢复会话失败：<原因>。`），不静默换成默认 preset。
- `/model`、`/effort`、`/permission` 与 preset 独立；各自写共享偏好/应用到当前会话。
- `/esc`：交互层优先；不负责切换 preset。
- 等待审批/问卷时命令无效，`/preset` 不例外；先 `/esc` 结束交互。

## 5. 限制

- 内置官方四个 preset（`standard`、`ptc`、`minimal`、`cordis`）；profile 自己声明的 preset 仍会出现在名册，但 preset-patch 不改写它们。官方组成可能包含 plan mode、子 agent、goal 等宿主工具，dsh-imi 不额外提供这些工具的专用命令或 UI。
  dsh-tui 自带的 `liangshen` 不在 dsh-imi 名册中。
- 没有交互式 picker；IM 里用列表 + `/preset <id>`。
- 已经开始的会话不能原地切换 preset；只能保存为下一次新会话默认。
- preset-patch 只作用于 dsh-imi 注册的官方声明；profile 自己声明的同名 preset 不会被改写。
- 名册/组成由 DSH 版本决定；声明在启动时从宿主安装读取（`dsh-web-app/presets/<id>.patch.yml`），
  升级或切换 DSH 版本后无需重新生成或重新发布任何数据。
