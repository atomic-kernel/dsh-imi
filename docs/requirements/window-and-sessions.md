# 窗口与会话

> 用户可见行为；不写事件名或内部数据结构。
> 输入分流、`/esc`、插话见 [输入、插话与 `/esc`](input-turn-control.md)。

## 1. 窗口模型

- 一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个前台窗口 = 最多一个会话（切换时旧会话 dispose，不并存）。
- 一个窗口同时只维护一个当前会话；旧会话切换后 dispose，不存在后台会话。
- **不做后台会话**：任何会话切换前都必须停止当前会话——`/new` 运行中拒绝，`/resume` 运行中先中断旧 turn 再切换；旧会话 dispose，不会留在后台继续跑。这是有意与 dsh-tui 的差异。
- 同一 backend 的多个 bot 进程可以共用一份 profile，用环境变量区分账号；不同 backend 用不同 profile。
- 多个 bot 进程共享 `$DSH_HOME` 的 sessions/credentials；`/sessions` 会看到该 HOME 下所有 bot 的会话。

## 2. 启动

- 每次启动都是新窗口；不自动恢复上一次会话。
- 启动时没有活动会话；窗口设置从共享偏好 seed。
- 默认 cwd：从进程启动目录向上找最近的 git worktree root；找不到就用启动目录。不读 cwd 配置。
- 第一条会创建会话的输入自动用窗口设置创建会话并投递：普通消息、`/<skill名>`、`/goal`。
- 其它核心命令不创建会话；`/model`、`/effort`、`/permission` 等只改窗口/偏好。

## 3. `/new [路径]`

### 运行中

- agent 正在运行（非交互模态）时，`/new` 不执行，回：

```text
当前回合运行中，先 /esc 中断后再 /new。
```

- 不停止旧 turn；路径、cwd、偏好、pendingNew 都不变。
- 等待审批/问卷时，`/new`、`/resume` 都无效；只能先 `/esc`（见 [审批与问卷](interactions.md)）。

### 空闲时

- idle 手动压缩进行中：不执行，回 `压缩进行中，先 /esc 取消压缩。`；路径、cwd、偏好、pendingNew 都不变；不取消压缩、不等待 `compaction/end`。`/preset` 同样拒绝。

正常空闲时：

1. 解析路径：绝对路径原样，相对路径按当前窗口 cwd 解析；开头 `~` / `~/` 展开到用户 home。
   不展开 `~user`、环境变量或 shell 语法；`~` 嵌在路径中间按字面处理。
2. 目录不存在时递归创建（`mkdir -p`）；创建失败或目标不是目录时保留当前会话并回
   `目录不存在：<路径>`。
3. 合法时：
   - dispose 当前会话（不删除历史）；
   - 更新窗口 cwd；
   - 重新读取共享偏好（model / effort / permission / preset）；
   - 标记“待新建”；
   - 不立即创建会话，没有新的 session id。
4. 回：

```text
已准备新会话，下一条会创建会话的输入将在 <cwd> 新建。
```

5. 下一条会创建会话的输入才真正创建会话（普通消息、`/<skill名>`、`/goal`）。

- `/new` 不带路径时使用当前窗口 cwd。
- 释放当前会话时，排队中尚未可见的消息丢弃；只要窗口还能输出，每条被丢弃的消息各发一条 `[INFO] 消息已丢弃。`，不要求列出内容。
- `/new` 后 `/status` 显示 `next: 下一条会创建会话的输入将在 <cwd> 新建会话。`
- 旧会话只 dispose，不删除；之后仍可 `/resume`。

## 4. `/resume <序号|id>`

`/resume` 相当于 dsh-tui 会话菜单里**选中该会话之后**的行为，但 dsh-imi 没有菜单：

- 命令本身包含目标；不打开选择器。
- 无参数时回 `用法：/resume <序号|id>；用 /sessions 查看列表。`
- 序号是 `/sessions` 完整排序列表（全局坐标）的编号，从 0 起，与窗口化显示无关；id 必须是完整 session id，不支持前缀。
- 目标就是当前会话时：不切换、不 dispose、不中断当前 turn，直接回 `已恢复会话 <id>。`

### 通用流程

- 等待审批/问卷时，`/resume` 无效；只能先 `/esc` 结束交互（含排队项）。
- idle 手动压缩进行中，`/resume` 无效；只能先 `/esc` 取消压缩，不取消、不等待 `compaction/end`。
- 切换前先检查目标是否可用（参考 dsh-tui 会话菜单）：
  - 找不到 → `没有找到会话：<参数>。`
  - 正被其他窗口/进程使用 → `会话正被其他窗口或进程使用：<id>。`
  - 校验失败时保留当前会话，不中断、不释放。
- 目标=当前会话：不切换、不中断、不释放，直接回 `已恢复会话 <id>。`
- 目标可用且不是当前会话时，实际切换顺序固定为：
  1. 如果当前 turn 正在运行，先 abort；
  2. 释放/dispose 当前会话（不删除历史，不 park）；
  3. 加载目标会话。
- 加载目标失败不回退旧会话：旧会话已释放，窗口回到“无活动会话”；用户可以再次 `/resume`，或发普通消息新建会话。
- 实际切换时，旧会话排队中的消息丢弃；只要窗口还能输出，每条被丢弃的消息各发一条 `[INFO] 消息已丢弃。`，不要求列出内容。
- 不 park 旧会话；切换后不存在后台会话（历史仍在磁盘，可再 resume）。

### 运行中 / 空闲时

- 运行中与空闲时的切换流程相同；区别只是运行中要多一步 abort 当前 turn。
- 空闲时如果当前 turn 不存在，直接释放旧会话、加载目标。
- 目标加载成功后：
  - 会话是事实来源：model、cwd、effort、permission 用会话记录覆盖窗口显示；
  - cwd 取 `session.header.cwd`；不回写共享偏好；
  - 清掉“待新建”状态。
- `/resume` 不重放旧 transcript；恢复后只输出新产生的消息。
- `/resume` 使用目标会话记录的 agent preset；不修改默认 preset。

### 回执与失败

- 成功：回 `已恢复会话 <id>。`
- 找不到：回 `没有找到会话：<参数>。`
- 正被其他窗口/进程使用：回 `会话正被其他窗口或进程使用：<id>。`
- 校验阶段其它读取/格式错误：回 `恢复会话失败：<原因>。`，保留当前会话。
- 校验失败：保留当前会话，回对应错误。
- 加载失败：回 `恢复会话失败：<原因>。`；如果旧 turn 刚被中断，追加 `当前回合已中断。`；不回退旧会话。
- 以上都是实时命令回复，不带 footer。

### 历史

- 恢复后**不重放旧 transcript**；IM 是追加式聊天，重放会重复刷屏。
- 恢复前的已读消息不重新发送；恢复后只输出新产生的消息。

## 5. `/sessions`

- 默认列出最近 10 个会话，最近使用的在前；不额外过滤空会话。参数形式（数量 / 全局序号窗口）见 [命令与配置](commands-and-config.md) §3。
- 不列子 agent 会话（DSH `origin=subagent`）；普通 fork 会话仍可列出。
- “最近使用”由 dsh-imi 在创建/恢复会话时记录到 `~/.dsh-imi/last-used.json`；记录缺失或损坏时回退到最近创建，不阻塞列表。
- 列表以 DSH 持久化可见的会话为准；未物化的空会话可能不在列表中，这是宿主懒物化的限制。
- 每行带**会话名称**：按 dsh-tui 的标题获取方式（`session/title` 事件最后一条生效，缺失回退首条用户消息、cwd 目录名；读取失败按缺失处理）；单行超长截断 50 字符。
- 格式：

```text
* 0. <会话名称> · <完整 session id> · <cwd>
  1. <会话名称> · <完整 session id> · <cwd>
```

- `*` 标记当前会话；序号是全局排序的编号，从 0 起，供 `/resume` 使用（窗口化只影响显示哪些行，不影响编号）。
- 没有会话或 `<数量>` 为 `0` 时回 `没有可恢复的会话。`；范围与会话完全没有交集时回参数错误，见 [命令与配置](commands-and-config.md) §3。
- 不显示时间、token 统计，保持简单。

### 5.5 会话家族与分支

- `/rewind`、`/tree`、`/fork` 产生的新会话是**普通会话**：复制历史得到、照常出现在 `/sessions`，无子 agent 标记（不会被 `/sessions` 过滤），可再被 `/resume` / `/fork` / `/rewind` / `/tree`。
- **家族** = 当前会话的祖先链 + 这些会话的全部后代（不含子 agent 会话）；成员间靠创建分支时的来源记录关联。
- rewind/fork 都是复制历史创建新会话；源会话原样保留、日志永不重写（对齐 dsh-tui 的分支机制）。
- 树视图（`/trees`）把家族各会话**按分叉点缝成树**（对齐 dsh-tui 的缝合方式）。命令语法见 [命令与配置](commands-and-config.md) §3。
- 新分支的 cwd 与 preset 取回退目标所属会话，模型路由沿用当前会话的路由；`/resume` 分支时会话事实覆盖显示。
- 家族上限 24 个会话；超出时 `/trees` 报错不显示（`/rewind` / `/fork` 不受影响；`/tree` 不被拦截但行号来源随之不可用）。

## 6. `/status`

无会话时：

```text
session: none
next: 下一条会创建会话的输入将在 <cwd> 新建会话。
```

有会话时：

```text
session: <id>
cwd: <cwd>
model: <provider>/<model>
effort: <effort>
permission: <preset>
status: running|idle
ctx: 13k/64k (20%)
```

- 缺失值显示 `--`。
- `ctx` 与底栏同一个口径（`k` + 整数百分比）；算不出来显示 `ctx: --/-- (--%)`。
- 不显示 bot 身份、backend 名称、token 明细。

## 7. 共享偏好

```text
~/.dsh-imi/
├─ model.json        # { provider, model }
├─ effort.json       # { reasoningEffort }
├─ permission.json   # { permissionPreset }
├─ agent-preset.json # { preset }
├─ window.json       # /output-interval 与 /show-* 的窗口属性
└─ last-used.json    # /sessions 的最近使用索引；不是偏好，删掉只是排序退回按创建时间
```

- 用户级共享，不按 bot 分 key。
- 启动时 seed 窗口；`/model`、`/effort`、`/permission` 写偏好 + 窗口；有活动会话时按命令规则应用。preset 的默认值规则见 [Agent presets](agent-presets.md)。
- 窗口属性（`/output-interval`、`/show-*`）启动时从 `window.json` 恢复；命令修改后立即写回。`/new`、`/resume` 不重读 `window.json`。
- `/new` 重新读取共享偏好；`/resume` 会话覆盖显示，但不回写偏好。
- `/resume` 后再 `/new` 会回到最后一次 `/model` / `/permission` 的共享偏好。
- cwd 不落偏好：启动 git root；`/new <路径>` 更新；`/resume` 从会话更新；进程重启回启动目录。
- 偏好缺失时用 profile 的 `provider` / `model` / `reasoningEffort` / `permissionPreset`
  作 fallback，再退 DSH 默认。
- 偏好文件写入要原子；损坏/缺字段时回退，不阻塞窗口启动。
- 偏好文件不写密码、session id、cwd。

## 8. 会话独占与多进程

- 同一会话不能同时被两个窗口使用；第二个使用方收到“正被其他窗口/进程使用”的提示。
- 跨进程的独占由 DSH 会话持久化机制保护；dsh-imi 只负责把错误转成用户可读提示。
- 一个账号在多个进程重复登录会重复收消息；不要这样跑。
- `/new`、`/resume` 切换后，旧会话的历史仍保留，可再次 `/resume`。

## 9. 限制

- 一个窗口只维护一个当前会话；没有后台会话面板/后台状态栏。
- `/new` 运行中拒绝；`/resume` 运行中会中断旧 turn。
- 暂不支持线程、图片/文件/富文本。preset 名册与 `/preset` 见 [Agent presets](agent-presets.md)。
- 共享 `DSH_HOME` 时 `/sessions` 会看到其他 bot 的会话。
