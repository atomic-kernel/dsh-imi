# Backend 合同

> 本文是 dsh-imi 桥接核心与 backend 后端的合同。backend 是后端实现，核心是 DSH 侧窗口；
> 两边只通过文本互相调用。依赖方向单向：**core → backend**——backend 导出
> `start` / `stop` / `send` 三个函数，核心在 `start` 的 context 里注入 `input` 回调；
> backend 不 import 核心运行时模块。唯一静态例外：核心命令目录是只读数据，
> 允许 backend 静态 import 做输入补全。

## 0. 一个进程一个 backend

- dsh 与 dsh-imi 插件在同一个进程、同一次启动中加载（profile 方式，如
  `dsh --profile <profile-name>`）；不支持向已经运行的 dsh 晚加载/热挂载插件。
- 一个 dsh 进程只加载**一个** backend 实现、只创建一个 backend 实例、只登录一个 bot 账号；
  一个窗口最多一个会话。
- backend 生命周期与插件/窗口一致：启动时 `start` 一次，退出时 `stop` 一次；
  运行中只重复发生 `send` 调用和 `input` 回调。同一进程内不重新 `start`。
- 核心保证调用 `start` 时，核心侧事件处理循环已经在运行：`start` 期间（含 resolve 前）
  收到的入站消息可以安全调用 `input()`，它们按到达序进入核心队列，不会被丢弃或重排。

## 1. 导出接口

```js
// backend 实现导出
export async function imi_backend_start(config, context) {}
export async function imi_backend_stop() {}
export async function imi_backend_send(text) {}

// context.input：核心注入的入站回调（合同见 §2）
//   await input(text)   // 或 void input(text)
```

### `imi_backend_start(config, context)`

- `config`：插件的扁平配置对象（见第 8 节）。
- `context`：进程内运行时依赖，必填，`{ logger, input }`：
  - `logger` 是 DSH/Cordis 宿主注入的 logger（核心传 `ctx.logger`），不是 backend
    自建的 `console`，也不是可选的装饰。
  - `input` 是核心入站回调（合同见 §2），backend 保存引用，在收到有效用户气泡时调用。
  - **任一缺失都直接抛 `Error`，让插件加载失败（fail-fast）**；不要静默降级到
    console、no-op 或全局变量。
- 只在插件/窗口启动时调用一次。
- 校验 backend 自己的配置；缺配置直接抛错，让插件加载失败。
- 注册连接/监听，返回时只保证「已开始」，不要求已经登录成功；登录失败按自己的策略重试。
- 不允许同步阻塞很久；网络 I/O 异步化。

### `imi_backend_stop()`

- 只在插件/窗口退出时调用一次。
- 停止连接、监听和发送。
- 返回后不再调用 `input`；**所有在途或未开始的 `send` 必须在有限时间内以 `false` settle**
  （核心的发送链在 shutdown 时可能仍持有一个在途 await，挂死会卡住整个退出流程）。
- 不删除 DSH 会话，不碰窗口状态。

### `imi_backend_send(text)`

- 只有一个字符串参数；一次调用 = 一条**逻辑消息**。返回 `Promise<boolean>`：
  `true` = 这条逻辑消息的所有物理气泡都发出；`false` = 最终失败。
- **串行合同**：核心保证严格串行——上一次 `send` settle 之后才会发起下一次调用。
  因此 backend **不需要**并发安全、不需要为跨调用保序自建发送队列、不需要处理乱序完成；
  `send` 写成朴素的顺序 async 函数即可：分段 → 逐条发送 → 汇总 boolean。
  （平台 SDK 自带队列是 backend 内部实现自由，不是合同要求。）
- **backend 自发输出与内部串行点**：backend 自发输出（目前仅 `/set-window-here`
  固定回执，见 §15）必须与 `imi_backend_send` 走同一个出站串行点（backend
  内部单 promise 链），不得与在途 send 并发调用平台 API；`send` 的串行调用合同
  不变（core 仍是唯一调用方，仍严格串行）。串行链上每个环节（含回执自身）都
  必须有限时间，义务与上面「有限时间返回」同级。
- 逻辑消息长度不受核心限制；backend 按平台限制自动拆成多条物理气泡。
  一条逻辑消息只有一个 footer：分段不得拆开 footer，最后一条物理气泡承载 footer。
- **有限时间返回**：内部重试/超时后返回 `false`，不能永久 pending。串行合同下，
  一次 `send` 挂死会停摆整条输出管道（连 `/esc` 提示都发不出去），这一条是命脉。
- 投递失败不抛异常，记日志并返回 `false`；配置/编程错误可以在 start 时抛。
- 未 start、已 stop 或没有输出点时返回 `false`。
- **不得在 `send` 调用栈内调用 `input()`**（直接或间接）：入站消息必须由 backend
  的独立事件回调进入核心，避免破坏核心事件队列的因果顺序。

## 2. `input` 回调（核心注入）

- 只有字符串参数；一次调用 = 一条已经过 backend 过滤和加工的有效输入。
- **一次用户气泡 = 一次调用**：一条 IM 用户气泡（无论多行、带引用还是文字+附件）只能
  调用一次；backend 不得把一条气泡拆成多次调用，也不得把多条气泡合并成一次调用。
- **async、有限时间 settle、永不 reject**：实现是「同步入队后立即返回」；
  backend 可以 `void input(text)` 不等待，也可以 `await`（必然很快 settle）。
- **保序是回调的合同义务**：入队必须发生在函数体的同步段（首个 `await` 之前），
  两次调用的先后 = 两条消息进入核心队列的先后。backend 内部若先经过自己的异步处理，
  必须按消息到达顺序依次调用 `input`。
- 非字符串参数：warn + 忽略，不抛。核心已 shutdown 后的迟到调用：no-op，不抛。
- **内部禁止调用 `imi_backend_send()`**。
- 核心处理失败由核心记录并回报到当前输出点；backend 不关心。

## 3. 核心命令目录（静态导出）

backend 做 `/` 联想或 Tab 补全时，可直接静态 import：

```js
import { COMMANDS } from '@deepseek-harness-imi/dsh-imi/command-catalog'
```

- 每个条目是 `{ name, usage?, description }`：`name` 不带 `/`；`usage` 是可选参数提示
  （如 `[路径]`）；`description` 是一句说明。
- 只读：数组和每个条目都 `Object.freeze`；顺序为 `/help` 顺序，仅供展示，不是语义。
- 这是源码级静态只读数据，不是运行时接口：没有 ctx 服务、getter、IPC，也不在 `start`
  时协商。依赖方向不因此反转（数据不携带行为）。
- **最终形态（已冻结）**：core 已 TS 化，命令目录是 `dist/input/command-catalog.js`
  （源码 `src/input/command-catalog.ts`），经 package exports 子路径
  `@deepseek-harness-imi/dsh-imi/command-catalog` 静态 import（上方示例即此路径）。
- 目录表示「核心认识哪些命令」，不表示「当前一定可执行」；running gate、审批/问卷
  模态仍由核心判定。目录外的 `/xxx` 可能是 skill 或普通文本，backend 必须原样交给
  `input`。唯一例外：`/set-window-here` 由 backend 自有处理（见 §15），不上交
  `input`；backend 做 `/` 联想或补全时可在核心命令目录之外本地附加这一条。

## 4. backend 负责什么

- IM 连接、登录、认证失败重试、断线重连；
- 收消息、判断是否私聊 bot 或真正 `@` bot；
- `allowedUsers` 过滤；
- 剔除 `@bot` 关键字；
- 引用回复拼装；
- 维护固定窗口（输出点，见 §7/§15）；
- 按输出点发送；
- 平台限长分段；
- 顺序发送（串行合同，见 §1）；
- 平台限长/额度约束下的内部重试/超时、有限时间返回；
- 可选的输入联想/补全（只读核心命令目录，不改变命令语义）；
- 可选的出站引用；
- 渠道运行态（连接、账号、输出点）。

backend **不**负责：DSH 会话、命令语义/执行、agent、审批/问答语义、窗口状态、偏好文件、
会话持久化、跨调用发送排队与并发安全（core 保证不会并发调用）。

## 5. 入站过滤

只有下面两类消息会调用 `input(text)`：

1. **私聊 bot**：对端发给 bot 的所有消息（排除 bot 自己）。
2. **群里真正 @bot**：平台 mention 元数据里确实包含 bot 的消息。

规则：

- **`@` 判定由具体 backend 定义**：例如 fake-tui 只放行显式 `@bot`，只引用/回复 bot
  但不 `@` 不算输入；其他 backend 可以按平台能力自己定义，但必须在自己的文档里写清楚。
- 不能用「正文里出现 `@bot` 字样」冒充 mention；以平台/协议的 mention 列表为准。
- 忽略：bot 自己发的、系统/入群/撤回/编辑/表情回应等事件、`allowedUsers` 拒绝的发送者。
- 文字 + 附件：只送文字；纯图片/文件/语音等没有正文的消息不调用 input。
- 剔除 `@bot` 后正文为空（包括只 `@bot`、只发表情）不调用 input。
- 在群里剔除 bot 的 mention（所有出现），保留其他用户的 `@`；DM 文本不按 mention 处理。
- 引用内容里的 `@bot` 不剔除。

在这两类之上叠加**固定窗口过滤**（`/set-window-here`，见 §15）：

- 窗口未固定时：第一条会调用 `input` 的有效消息同时把其所在聊天固定为窗口
  （bootstrap）；
- 已固定后：只有固定窗口的消息调用 `input`；其它聊天的消息静默忽略——不回复、
  不提示、不进入任何统计；
- `/set-window-here` 是唯一例外：任何聊天的该命令都被 backend 截获处理，
  不调用 `input`。

`allowedUsers` 为空表示不限制；非空时按 username 白名单过滤。过滤在 backend 做，
核心看不到被拒绝的消息。

## 6. 引用拼装

如果消息引用/回复了另一条消息，backend 在正文前拼一个引用块：

```text
> 引用内容（一行或多行，每行都以 "> " 开头）
消息正文
```

- 引用内容可以带发送者名、平台预览、截断；具体格式由 backend 定义。
- 引用块内不要出现不以 `> ` 开头的空行；引用块结束后直接正文。
- 引用内容缺失（例如图片/文件引用）时可以省略引用块，只送正文。
- 先剔除正文里的 `@bot`，再拼引用；引用内容不做 mention 剔除。

### 核心如何消费引用

- **普通消息/命令**：核心原样交给 agent；模型能看到 `> 引用内容` + 正文。
- **待处理审批/问卷**：核心去掉开头连续的 `> ` 行，剩下的是用户本次回复的正文；
  引用块只是上下文，不参与答案。
- 因此 backend 若想支持「引用回答审批/问卷」，引用块必须用 `> ` 行。

## 7. 输出点

- 输出点 = **固定窗口**：启动后首条有效输入所在的聊天，或之后 `/set-window-here`
  所在的聊天（见 §15）。普通输入不再移动输出点；唯一写入点是窗口固定
  （bootstrap 或命令）。
- 固定粒度 = 输出点粒度（chat + topic/thread 等路由维度，由 backend 定义）；
  固定是聊天级，不是用户级。
- 发送本身不改变输出点。
- 没有输出点时（未固定瞬态；core 在首条输入前不会有输出，实际不可达）
  `imi_backend_send` 返回 `false`；不缓存到下一次输入，避免发过期消息。
- 输出点不持久化，进程重启后为空，等第一次窗口固定（首条有效输入自动固定）。
- 重固定瞬间在途 send 仍送达旧窗口（target 在派发同步段已快照）；已入队未派发
  的气泡送达新窗口。不召回、不重发。
- 固定后输出不再串台；这取代了旧「输出点跟随最后输入、可能串台」的取舍。

## 8. 配置

插件 YAML 的扁平配置；backend 只读自己关心的键：

```yaml
config:
  backend: <短名>                     # core 读取；backend 短名
  # backend 独有配置
  ...
  # 通用配置
  provider: deepseek-official         # core fallback
  model: deepseek-flash               # core fallback
  reasoningEffort: high               # core fallback
  permissionPreset: workspace-write   # core fallback
```

- `backend` 是 core 的选择键，不是环境变量；短名决定实例化哪个实现。
- backend 独有键由对应 backend 定义和读取；core 忽略不认识的键。
- 凭据由 backend 自己从配置或环境变量读取；密码不写日志、不写偏好、不写窗口状态。
- 一份 profile 可以被多个 bot 进程复用；不同 backend 用不同 profile（YAML 不同）。

## 9. 渠道运行态

backend 在内存里维护，不暴露给核心：

- 连接/socket、登录状态、重试计时；
- bot 账号 id / username / displayName；
- 固定窗口（pin：DM conversation 或群，含 topic/thread 等路由维度）；
- 出站引用使用的最后入站消息（只跟随进入 `input()` 的消息更新；
  `/set-window-here` 命令消息仅可作为固定回执自身的引用对象，见 §15）；
- 可选的群/成员缓存（仅 backend 内部使用）。

这些状态进程退出即丢，不落盘。

## 10. 生命周期与装配

```text
插件 apply
  → 校验 core 配置
  → 组装核心运行时（含事件队列与处理循环，已运行）
  → 按 config.backend 短名加载选中的 backend 实现
  → 调用 imi_backend_start(config, { logger, input })
  → backend 连接/监听，后台重连；入站消息经 input 进核心队列
  → 首条有效输入：backend 固定窗口（普通消息 bootstrap，或 `/set-window-here` 截获）
  → 第一条非命令消息：core 创建会话
  → 事件/交互：core 串行调用 imi_backend_send
插件 unload
  → core 标记 closed，处理循环退出（未处理事件丢弃）
  → imi_backend_stop()（在途 send 以 false settle）
  → dispose 活动会话
```

- 同一进程第二次加载插件（哪怕不同账号）直接报错。
- backend 生命周期与 dsh-imi 插件/窗口完全一致。
- backend 不感知 DSH 会话创建/恢复；它只管 IM。

## 11. 日志与错误

- `context.logger` 是必需的；建议前缀 `[dsh-imi:backend]`。
- 不要用 `console` 代替 logger；不传 logger/input 是契约错误，应在 `start` 阶段 fail fast。
- 连接失败、认证失败、发送失败、重连都记录；不要打印密码或完整凭据。
- `start` 的配置错误直接抛，让插件加载失败；网络错误后台重试，不阻塞插件 apply。
- `send` 投递失败返回 false，不抛到核心。

## 12. 参考骨架

下面是接口形状，不是实现：

```js
// my-backend.mjs
let runtime = null;

export async function imi_backend_start(config, context) {
  const { logger, input } = context ?? {};
  if (!logger) throw new Error('imi_backend_start: missing context.logger');
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input');
  if (runtime) throw new Error('backend already started');
  const username = process.env[config.usernameEnv ?? 'DSH_IMI_USERNAME'];
  const password = process.env[config.passwordEnv ?? 'DSH_IMI_PASSWORD'];
  if (!username || !password) throw new Error('missing bot credentials');
  runtime = connect({ ...config, username, password, logger, input });
}

export async function imi_backend_stop() {
  if (!runtime) return;
  const closing = runtime;
  runtime = null;
  await closing.stop();   // 在途 send settle(false)
}

export async function imi_backend_send(text) {
  if (!runtime) return false;
  for (const chunk of split(text)) {        // 平台限长分段
    const ok = await runtime.post(chunk);   // 逐条发送（含内部重试/超时）
    if (!ok) return false;
  }
  return true;
}

// 收到一条有效消息（独立事件回调，不在 send 调用栈内）：
// void runtime.input(text);
```

## 13. 测试建议

- 用注入的 fake `input` 回调，单独测 backend：过滤、`@` 识别、引用拼装、
  窗口固定/重固定（§7/§15）、分段顺序、失败返回 false、无输出点、stop 后不再回调。
- **串行 `send`**：按调用顺序验证物理气泡顺序与 footer 归属；不需要再测并发调用
  （core 保证不会并发）。超长逻辑消息自动分段，且 `send` 在有限时间内返回。
- `send` 的同步栈内不调用 `input`；入站消息由独立事件回调进入。
- `input` 回调可被 `void` 调用且不抛；调用顺序即进入核心队列的顺序。
- 用对应 backend 的真实环境测群/私聊、`@`、引用、审批/问卷回答。
- 不要假设核心会重放或重试；失败路径必须由 backend 自己覆盖。
- 窗口固定（`/set-window-here`）：首条输入 bootstrap、命令固定/重固定、其它窗口
  静默忽略、引用正文识别、带参数非命令、手打 `> ` 行非命令、回执经串行点排在
  在途 send 之后、回执超时放弃、stop 跳过排队 op（send settle false）、多窗口
  连发命令（回执按链序、最终 pin 为最后一条命令）。完整规则见 §15。

## 14. 非目标

- 不实现 DSH 会话、命令、权限、审批业务；
- 不持久化 DSH 会话或窗口状态；
- 不支持一个进程多账号/多 backend/多实例；
- 不处理图片、文件、富文本、线程；
- 不向核心暴露 message id、sender、群/私聊、输出点、平台能力。

## 15. backend 自有命令与自发输出（/set-window-here）

`/set-window-here` 是唯一由 backend 实现的命令（用户可见语义见
[消息与输入](../requirements/messages-and-output.md) §1）；core 对它完全无感知：
不进 `input`、不进核心命令目录（§3）、`/help` 不列出。**除它之外 backend
不得实现任何 DSH 命令语义**——窗口物理位置是纯渠道概念，与 DSH 会话/命令语义
无关；这条防扩散护栏是本节存在的理由。

### 截获与固定规则

- **识别**：剔除 `@bot` 后的正文（引用拼装**之前**）trim 后恰好是
  `/set-window-here`。引用回复的正文恰好是命令也算命令（平台引用块不阻碍
  识别）；用户手打 `> ` 行是正文的一部分，不被剥离；带参数/多余文字/多行
  不算命令，按普通输入走后续管道。
- **任何聊天**（含固定窗口本身）的有效消息中的该命令都会执行：把窗口固定或
  重固定到该聊天，并发送固定回执；**不调用 `input`**。命令是切换窗口的唯一
  途径，因此它的放行先于固定窗口过滤（§5）。
- 截获发生在 allowedUsers 过滤之后：非白名单用户的命令同样被忽略。
- 未固定时，首条会调用 `input` 的有效消息自动固定窗口（bootstrap，无回执）；
  固定后其它聊天的普通消息静默忽略（§5）。
- 命令优先于 core 的一切分流（含审批/问卷模态）：截获发生在 `input` 之前，
  模态根本看不到这条命令。

### 固定回执（backend 自发输出）

- 固定文本 `[窗口] 已固定在此处。`（各 backend 复制同一字符串，不建共享模块），
  发到命令所在的聊天（= 新固定窗口）；无 footer、不进 FIFO、不产生任何核心
  事件；同窗口 no-op 重固定同样回执。
- 回执与 `imi_backend_send` 走**同一个出站串行点**（§1）：core 驱动的 send 与
  backend 自发回执互斥，`send` 的串行调用合同不变。顺序推论：重固定时在途
  send 完成后回执才投递，回执恰为新窗口第一条消息。
- **有限时间（与 §1 同级的命脉义务）**：回执自身复用 send 的超时口径
  （deadline timer + abort）；超时/失败放弃并记日志，不重试、不递归、不回滚
  固定结果。串行链上任一环节挂死都会停摆整条输出管道。
- **stop**：串行点上排队的 op 统一前置 `stopped` 检查——回执 op 直接跳过；
  send op（`send()` 已返回 promise 但尚未派发）跳过并以 `false` settle，履行
  §1「未开始的 send 以 false settle」；在途 send 的 settle 语义不变。
- 排队等待计入 send item 的 deadline（timer 自 `send()` 调用点起算）；deadline
  在排队期先 fire 时，派发按 item 已 settled 跳过（settle 幂等）。
