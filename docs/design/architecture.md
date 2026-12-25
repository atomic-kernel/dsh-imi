# 架构与设计原则

> 本文只保留设计原则、进程/窗口边界和文档分工。
> 用户可见的最终行为在 [requirements](../requirements/README.md)；
> core/backend API 在 [backend-contract.md](backend-contract.md)；
> 事件队列与处理循环在 [output-flow.md](output-flow.md)；图片 / 文件在 [media.md](media.md)；
> DSH/dsh-tui 的事实与证据在 [research](../research/README.md)。

## 1. 定位

dsh-imi 是 DSH 的**界面/窗口**，不是第二套 agent、工具或配置中心。

- 能力来自 DSH 宿主：agent、工具、会话、命令、权限、审批/问答、模型路由。
- dsh-imi 负责：窗口状态、输入输出、命令路由、审批/问答回填、偏好和会话生命周期。
- backend 负责：IM 连接、过滤、引用拼装、输出点、分段和发送。

## 2. 设计原则

1. **只做界面，不做能力。**
   不重写 agent、工具、会话、权限；不添加人格、记忆、额外工具、Web 管理台。
2. **一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个前台窗口 = 最多一个会话。**
   一个进程只加载一个 backend、只登录一个账号；多个 bot 用多个进程；窗口同一时间只维护一个当前会话，
   切换时旧会话 dispose，不并存。
3. **只有气泡过界，依赖方向单向。**
   核心不知道平台 message id、sender、群/私聊、输出点和平台能力；backend 不知道
   DSH 会话、命令语义、agent 和审批语义；只可静态读取核心命令目录做输入补全。
   依赖方向 core → backend：backend 导出 `start`/`stop`/`send`，核心在 `start` 的
   context 里注入 `input` 回调与 `stage` 暂存函数；backend 不 import 核心运行时模块、
   不直接读写文件系统（命令目录是只读数据，不受此限）。媒体的数据流与接口见
   [媒体](media.md)。核心只知道自己的 DSH `UserMessage` id，用于输出流控的插话
   锚点，不把它当作平台身份。唯一例外：`/set-window-here` 是 backend 自有命令
   （窗口物理位置是纯渠道概念，与 DSH 语义无关），在进入 core 前由 backend
   截获处理，见 [backend 合同 §15](backend-contract.md)；除它之外 backend
   不得实现任何 DSH 命令语义。
4. **dsh-tui 是默认行为基线。**
   dsh-imi 的用户可见行为默认照 dsh-tui；无法映射到 IM 的行为（没有输入框、菜单、
   可替换 transcript、dock 等）时，先记录到需求定义记录，不自行发明。
   斜杠输入只查核心命令；未命中即当普通输入投递，与 dsh-tui 的可观察行为一致。
5. **一次用户气泡 = 一次 input 回调 = 一次 dsh-tui 输入框 Enter 提交。**
   多行、引用、图片、文件仍是一条输入；backend 不得把一条用户气泡拆成多次 core 输入，
   也不得把多条用户气泡合并成一次输入。
6. **一次 `/esc` = 按一次 Esc 键。**
   Esc 是分层的：先取消当前交互面板；没有面板且 agent 在运行时中断当前 turn；
   idle 手动压缩中取消压缩；没有可中断内容时无动作。`/esc` 不是“同时做所有事”的批量命令。
7. **需求与实现分离。**
   `docs/requirements/` 只写用户能看到什么、什么时候看到、失败看到什么，不写事件名、
   timer、call registry、数据结构和算法；实现方式由实现者自由决定。
   例外：output-flow/status-flow 可以引用 DSH 事件名、生效 interval 和时序约束；具体数据结构、
   timer、算法仍只写在 design。
8. **核心设计基线只保留四份文档。**
   设计原则/边界（本文）、core↔backend API（`backend-contract.md`）、事件队列与
   处理循环（`output-flow.md`）、媒体（`media.md`）。备选方案单独存放、明确标注不进入基线；其余内容
   都属于需求或研究，不写成实现设计。
9. **输出是单窗口的取舍。**
   模型不感知消息来源；输出发给固定窗口（[backend 合同 §7](backend-contract.md)）。
   窗口在启动后首条有效输入时固定，之后只有 `/set-window-here` 能切换；固定后
   输出不再串台。残余：切换瞬间在途消息仍送达旧窗口（target 已快照），
   这是接受的限制。
10. **异常从简。**
   异常场景的处理尽可能简单、设计简约，不影响正常场景的设计。只要求用户知道有异常
   存在即可；具体是什么异常、有什么问题，不是必须的。requirements 已明确规定的错误
   文案、预期错误和审批/问卷 fail-closed 仍按需求执行。UB 按原因判定：发送通道失败、
   未捕获异常或设计不变量被破坏；UB 出现后的行为按
   [需求总原则 · 失败提示与未定义行为](../requirements/README.md#失败提示与未定义行为) 处理。
   预期错误文案（命令错误、丢弃/未送达、blocked、turn error 等）不是 UB。
11. **插件随 dsh 一同启动，不允许晚加载。**
    dsh 与 dsh-imi 插件在同一个进程、同一次启动中加载（profile 方式，如
    `dsh --profile <profile-name>`）；不支持向
    已经运行的 dsh 晚加载/热挂载插件。启动时还没有活动 agent 或会话，首个会话创建后
    由 core 显式 `attachMainAgent`。因此不存在“接管已经跑了一半的 agent”或“向既有
    running agent 补投 steer”的路径；首个会话的输入登记可以先于首次 attach，但投递
    一定在 attach 后，不存在 attach 前投递给 agent 的 steer。
    一个 dsh 进程 = 一个 backend 实例 = 一个 bot 账号 = 一个前台窗口 = 最多一个会话
    （当前会话；`/new`/`/resume` 切换时旧会话 dispose，不并存）。

## 3. 进程与窗口边界

```text
IM 客户端 ── IM 协议 ── IM 服务器/网关
                              ▲
                              │ bot 登录 / 入站事件 / send
┌─────────────────────────────┴──────────────────────────────┐
│ dsh 进程（一个进程 = 一个 backend = 一个 bot = 一个窗口）  │
│  ┌──────────────────────┐        ┌───────────────────────┐  │
│  │ dsh-imi 核心         │◄──────►│ 选中的 backend 实现   │  │
│  │ 窗口/命令/审批/输出  │ 气泡+  │ 连接/过滤/引用/发送   │  │
│  │ （唯一事件队列/循环）│ 回调   │                       │  │
│  └──────────────────────┘        └───────────────────────┘  │
│              ▲                                               │
│              │ DSH Host API（进程内）                        │
│  ┌───────────┴───────────────────────────────────────────┐  │
│  │ DSH Host：agent / tools / session / commands / …      │  │
│  └───────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
```

- 插件随 dsh 一同启动；启动时没有既有 agent/会话，不存在晚加载或接管半个 agent 的路径。
- 一个窗口只维护一个当前会话（最多一个会话）；`/new`、`/resume` 切换后旧会话 dispose，不并存。dsh-imi 只使用这一个会话，**主 agent 就是该会话的 agent**；子 agent 的子会话是 DSH 内部会话，不属于窗口会话，不进入输出。
- `/resume` 先检查目标可用；实际切换时旧 turn 正在运行则先中断，再释放旧会话、加载目标；加载失败不回退。旧会话 dispose，不存在后台会话。
- dsh-imi 与 dsh-tui 的少数有意差异：dsh-tui 会把旧会话 park 到后台继续跑，dsh-imi 一律先停止当前会话再切换/新建，旧会话 dispose。
- 后端生命周期与插件/窗口一致：启动一次 `start`，退出一次 `stop`；运行中只重复发生
  `send` 调用与 `input` 回调。

## 4. 职责边界

| 层 | 负责 |
|---|---|
| 核心 | 单事件队列与处理循环、单窗口、窗口设置、偏好、命令、审批/问答、会话创建/恢复、preset 选择/持久化、Computer Use（cua）行的挂载与开关、DSH Host 调用、输出流控、send actor、入站媒体 admission 与暂存文件、出站正文抽图与 `present` 文件 |
| backend | IM 连接/登录/重连、消息过滤、剔除 `@bot`、引用拼装、平台媒体下载（流交 `stage`）与上传（流式优先，整读例外见 backends/README §5.2）、带媒体气泡的物理拆分、输出点与窗口固定（`/set-window-here` 截获 + 固定窗口过滤 + 固定回执）、长文本分段、顺序发送（串行合同）、平台限长/重试、可选的输入联想（只读核心命令目录） |
| DSH Host | agent、工具、会话、命令、permission、working directory、审批/问答 waterfall、agent preset 注册/挂载、Computer Use 的工具/应用授权/系统键鼠确认 |

核心不负责：判断是否 `@`/私聊/引用、记录 sender/message id、维护输出点、平台分段、重放 `send`、媒体转码 / 压缩 / 持久化（DSH 附件服务负责）。

Agent preset 的实现边界：dsh-imi 在启动时从宿主安装读取官方 preset 声明
（`@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`；`!!js` 表达式不求值原样透传，注册锚
为 yml 自身路径，行解析落在宿主安装树内——升级/切换 DSH 版本无需重新生成数据），读取
profile 的 `@deepseek-harness-imi/dsh-imi/preset-patch` 行，按 row id 替换声明内 `config`；
DSH `agentPresets` 负责编译、激活、挂载和会话记录。dsh-imi 不实现工具/提示词，也不在会话
切换时重放历史 preset 组成。

老版 DSH（≤ 0.2.1 线）的官方声明里，`tool-subagent` 行要求 Host scope 已经有 `subagentModelSelection` 服务，
而提供该服务的行只在 web-app bundle 里，dsh-base 不挂。dsh-imi 在注册这类声明**之前**按需补挂：宿主里没有
官方行（`subagent-model-selection-settings`）时，用 loader API 在内存树上挂同一模块的一行（id 带 dsh-imi 前缀，
随 dsh-imi 插件卸载，不写 profile，不给配置——服务默认关闭）；声明里没有这个要求（0.2.2 起）或宿主已有官方行时
什么都不做。实现见 [subagent-model-selection-settings](../impl/subagent-model-selection-settings.md)。

Computer Use（cua）的实现边界：开关载体行 `ui-cua` 由 dsh-imi 的 bundle 层声明（与 dsh-web-app 声明的是同一行），
`/cua on|off`、`/cua system-input on|off` 经宿主 config editor 改它的配置，覆盖项写进 profile 自己的
`cordis.patch.yml`——与 dsh web 同一条通路，dsh-imi 不自己改写该文件。其余 cua 行（`cua-runtime` 分组）在启动时
从宿主安装读取 `@deepseek-ai/dsh-web-app/cua.patch.yml`（与 preset 声明同法：`!!js` 不求值原样透传，不在 bundle 层
保存副本），叠加取值后用 loader API 挂成**运行时行**——只存在于进程内存里，随 dsh-imi 插件卸载。
`/cua danger-full-access` 保存在 `~/.dsh-imi/cua.json`，只改变 dsh-imi 自己的问卷应答者。cua 的工具、应用授权、
系统键鼠确认与首次使用提示都由 DSH 提供；dsh-imi 只在 IM 没有倒计时卡片这一点上改上游取值（provider 行
`approvalTimeoutMs: false`）。profile 自己声明了 `cua-runtime` 分组时 dsh-imi 不挂第二份。

backend 不负责：创建/恢复会话、解析命令、审批/问答业务语义、窗口状态、偏好文件、附件 admission、暂存文件的写入与删除。

## 5. 安全与限制

- 生产环境使用真实 IM 网关时由 backend 负责安全。
- `allowedUsers` 为空表示不限制，个别 backend 在为空时有更安全的默认值（见该 backend 的文档）；
  生产环境应填白名单。过滤在 backend 做。
- **`allowedUsers` 同时是窗口固定的安全边界**：名单为空时，任何能驱动 bot 的聊天
  成员都可用 `/set-window-here` 抢走窗口；生产环境必须填白名单。
- 审批策略来自窗口 `permissionPreset`；`workspace-write` 会要求聊天内批准，
  `danger-full-access` 不询问。
- 机器人密码只从 backend 配置的环境变量读取，不写日志、不写偏好、不写窗口状态。
- 一个窗口最多一个会话；切换后旧会话 dispose，没有后台会话。
- 不支持向已经运行的 dsh 晚加载插件；插件必须随 dsh 同一次启动加载。
- 暂不支持线程、富文本。图片 / 文件的设计见 [媒体](media.md)：入站暂存文件只在投递期间存在，正常退出时删除、崩溃残留不清扫；大小上限只来自平台。
- preset 只注册官方四个 id；dsh-tui 的 `liangshen` 不在名册中。已开始的会话不能原地切换 preset。
- preset-patch 行是 profile 配置，能执行 preset 内的插件配置；preset 不是安全沙箱。
- cua 默认不是只读：系统键鼠开关为 `off`（默认）时，模型对**已授权**的应用仍可输入文字、粘贴、滚动、
  截图和读取界面元素，只是不能请求显式的系统鼠标/键盘输入。`/cua danger-full-access` 开启后 cua 不再
  询问（应用访问、系统键鼠、首次使用提示都自动同意），任何能驱动 bot 的人都能让模型不经确认操作这台
  电脑上的应用；生产环境必须先填 `allowedUsers`。它与 `/permission` 互不影响。
- 多个 bot 进程共享 `DSH_HOME` 的 sessions/credentials；`/sessions` 会看到所有 bot 的会话。

## 6. 文档

- [backend 合同](backend-contract.md)：三个导出函数、注入的 `input` 回调、核心命令目录、过滤、引用、输出点、串行发送、窗口固定与自有命令（§15）。
- [事件队列与处理循环](output-flow.md)：单一事件队列、单串行处理循环、send actor、交互事件化、逐条丢失提示、唤醒归因、宿主行为假设。
- [媒体](media.md)：图片 / 文件的数据流、核心内部接口、暂存文件规则、正文抽图、失败语义、决策记录。
- [需求索引](../requirements/README.md)：窗口/会话、输入/插话/`/esc`、交互、输出、底栏、工具、命令。
- [研究索引](../research/README.md)：DSH 事件序列、异步消息、dsh-tui 行为证据。
