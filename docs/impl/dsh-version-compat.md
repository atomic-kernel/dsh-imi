# DSH 老版本兼容

> 本文只列两份清单：**已做的适配点**和**已知但未适配的兼容性问题**。
> 适配原则见 [AGENTS.md](../../AGENTS.md) 第 4 条：优先面向最新版 DSH；能靠运行时探测新接口是否存在来适配的就适配，
> 否则报错提示用户升级；不判断 DSH 版本号。
> 各版本能用到什么程度以根 [README](../../README.md) 的「环境」一节为准，那里只列实测过的版本。

## 1. 适配点

所有适配都是同一套做法：用到某个接口之前先看它在不在，不在就走回退路径或给出明确提示。

| # | 适配点 | 位置 | 探测什么 | 接口缺席时 |
|---|---|---|---|---|
| 1 | `workingDirectory` 不列入必需服务 | `src/index.ts` | 不需要探测：`inject` 数组里没有它 | `ctx.workingDirectory` 为 `undefined`，cwd 显示走 `header.cwd → workingDirectory → state.cwd` 回退链 |
| 2 | 按 preset 声明的需要补挂 `subagent-model-selection-settings` 行 | `src/presets/host-rows.ts`，由 `src/presets/index.ts` 在注册声明前调用 | 即将注册的声明里，`tool-subagent` 行是否带 `modelSelectionSettings: true`；宿主里是否已有官方行 | 声明不需要、或宿主已有官方行时什么都不做。需要但补挂失败时只告警，见 [设计](subagent-model-selection-settings.md) |
| 3 | 会话日志的读取 | `src/session/controller.ts` | `session.readEvents()` 是否存在 | 回退到已废弃的 `snapshotEvents()` |
| 4 | 分叉：`/rewind <序号>`、`/tree`、`/fork` 的分支创建 | `src/session/controller.ts` | `readonlyView().fork`、`agents.createFromData`、`sessionData.open` 三者是否齐备 | 三条命令回「请升级 DSH 后使用该命令」。`/rewind` 的列表和 `/trees` 查看不依赖它们，照常可用 |
| 5 | 底栏的 ctx 用量 | `src/output/machine.ts` | `sessionProjections.getProjections()` 是否存在 | 回退到 `tokenMeter.contextPressure()`，再不行用上一次的用量估算；都拿不到时显示 `--` |
| 6 | 默认模型 | `src/session/controller.ts` | `agentDefaultModel.currentSelection()` 是否存在 | 不读取，沿用已保存的设置 |
| 7 | 回合异常结束时撤回未领取的消息 | `src/lifecycle.ts` | `agent.inbox.remove` 是否存在 | 不撤回，按「没有撤回成功」处理 |
| 8 | 回退时清空排队的输入 | `src/session/controller.ts` | `agent.inbox.clear` 是否存在 | 不清空 |
| 9 | `/pending` | `src/session/controller.ts`、`src/input/commands.ts` | `ctx.agents.turnBoundaryOf` 是否存在 | 回「请升级 DSH 后使用该命令」。这个方法自 DSH 0.2.2-alpha.2 起才有，之前整个 0.2.1 线都没有 |
| 10 | `/status` 的 model 与 effort | `src/session/controller.ts` | `agent.model.current()` 能否读出路由 | 回退到本窗口保存的模型与 effort 设置 |

几个适配点的补充说明：

- **第 2 项只在需要时生效。** 新版 DSH 的 preset 声明没有这个要求，所以新版上不会挂这一行，宿主里不留任何痕迹。
- **第 3、4 项的接口自 DSH 0.2.3-alpha.4 起齐备。** 更早的版本上 `/trees` 仍可查看，但三条建分支的命令都不可用。
- **第 9 项的探测先于「是否在回合中」的判断。** 缺这个方法时，任何时刻都不会满足「在回合中」，所以直接回升级提示，不再回「当前没有运行中的回合」。
- **第 10 项有局限。** 老版本 DSH 的 agent 对象上没有 `model`，dsh-imi 只能回退到用户通过 `/model` 和思考深度命令保存的设置。用户没有设置过、或模型由 preset 决定时，老版本上仍显示 `--`，因为宿主没有别处能读到当前模型。

## 2. 已知但未适配的兼容性问题

以下问题在老版本 DSH 上实测存在，目前没有处理。

| # | 现象 | 影响的版本 | 说明 |
|---|---|---|---|
| 1 | 后台任务完成的通知不带输出内容 | 0.2.0-rc.1、0.2.1-rc.5 | 任务完成后有通知，也会唤醒模型，但通知里只有一句「任务已完成」，不像新版那样附带输出的前 20 行。这是宿主两个版本的行为差异，不是 dsh-imi 的问题，不打算处理：模型需要输出时会自己调用 `job_output` 读取 |
| 2 | 同一回合内先写、再读、再改一个文件，改的这一步报错 `FS_NOT_OBSERVED` | 0.2.0-rc.1、0.2.1-rc.5 | 老版本要求改文件之前必须先读过它。报错信息会原样显示，模型看到后通常会在下一步重试 |
| 3 | 插件加载了，但每条消息都回「消息已丢弃」 | 0.2.2-alpha.2 | 该版本宿主自身在挂载 preset 时出错，0.2.2-alpha.3 起修复。属于宿主问题，dsh-imi 不处理 |
| 4 | `/cua` 可能不可用 | 低于 0.3.0-rc.2 的版本（未实测） | `dsh-imi` 的配置里有一行 `ui-cua`，它依赖的 `dsh-cua` 包在宿主安装里可能不存在。这一条是按依赖关系推断的，没有在真实环境验证过；只在 macOS 和 Windows 上可能触发，Linux 上这一行本来就不启用 |

说明：

- 第 1、2 项只影响上面列出的两个版本，其它版本的实测结果里没有它们。
- 第 3 项不在这两个版本之列，是单独测到的。
- 低于 0.2.0-rc.1 的 DSH 没有测试过，不在本文范围内。
