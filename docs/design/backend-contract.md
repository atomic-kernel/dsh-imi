# Backend 合同

> 本文是 dsh-imi 桥接核心与 backend 后端的合同。backend 是后端实现，核心是 DSH 侧窗口；
> 两边只通过文本和四个函数互相调用。

## 0. 一个进程一个 backend

- dsh 与 dsh-imi 插件在同一个进程、同一次启动中加载（profile 方式，如
  `dsh --profile <profile-name>`）；不支持向已经运行的 dsh 晚加载/热挂载插件。因此 backend 不会在已有 agent/会话/输入之后才 `start`。
- 一个 dsh 进程只加载**一个** backend 实现、只创建一个 backend 实例、只登录一个 bot 账号；
  一个窗口最多一个会话。
- dsh-imi 源码包含多个 backend 实现（如 `fake-tui`）。每个
  `dsh plugin --profile <profile-name> add <dsh-imi源码目录>` 创建一个完整、内容相同的 profile；
  YAML 的 `backend: <短名>` 只实例化一个，未选中的实现不启动。
- backend 实现导出下面三个函数，由 dsh-imi 核心按短名加载。
- backend 生命周期与 dsh-imi 插件/窗口一致：进程/插件启动时初始化一次，退出时 `stop` 一次；
  运行中只重复调用 `imi_backend_send` 和 `imi_core_input`。同一进程内不重新 `start`。

## 1. 导出接口

```js
// backend 实现导出
export async function imi_backend_start(config, context) {}
export async function imi_backend_stop() {}
export async function imi_backend_send(text) {}

// 核心端口（backend 直接 import 调用）
export async function imi_core_input(text) {}
```

### `imi_backend_start(config, context)`

- `config`：插件的扁平配置对象（见第 7 节）。
- `context`：进程内运行时依赖，必填，目前是 `{ logger }`。
  - `logger` 是 DSH/Cordis 宿主注入的 logger（核心传 `ctx.logger`），不是 backend
    自建的 `console`，也不是可选的装饰。
  - 核心每次启动都会传；backend 必须在 `start` 开头校验 `context?.logger`。
  - 缺失时抛 `Error('imi_backend_start: missing context.logger')`，让插件加载失败；
    不要静默降级到 `console`、no-op logger 或全局变量。
- 只在插件/窗口启动时调用一次。
- 校验 backend 自己的配置；缺配置直接抛错，让插件加载失败。
- 注册连接/监听，返回时只保证“已开始”，不要求已经登录成功；登录失败按自己的策略重试。
- 必须在核心绑定 `imi_core_input` 之后调用；正常生命周期下 backend 不会在 bind 前调用核心。
- 不允许同步阻塞很久；网络 I/O 异步化。

### `imi_backend_stop()`

- 只在插件/窗口退出时调用一次。
- 停止连接、监听和发送队列。
- 返回后不再调用 `imi_core_input`；未完成的 `send` 以 false 结束。
- 不删除 DSH 会话，不碰窗口状态。

### `imi_backend_send(text)`

- 只有一个字符串参数；一次调用 = 一条**逻辑消息**。
- 返回 `Promise<boolean>`：`true` = 这条逻辑消息的所有物理气泡都发出；`false` = 最终失败。
- 逻辑消息长度不受核心限制；backend 按平台限制自动拆成多条物理气泡，拆分后仍是一条
  逻辑消息。
- **允许并发调用**：backend 必须并发安全，并保证物理气泡出现顺序 == `send` 调用顺序；
  同一逻辑消息的多个物理气泡连续发送，不被其他调用插队。调用顺序由核心保证（核心可以
  用单消费者串行调用，也可以并发调用，但必须让调用顺序表达期望的输出顺序）。
- **可靠**：backend 必须在有限时间内返回；内部重试/超时后返回 false，不能永久 pending。
- **不允许重入**：`imi_backend_send` 不得在同步栈内调用 `imi_core_input`（直接或间接）。
  入站消息必须由 backend 的独立事件回调进入核心；`send` 内同步触发核心输入会破坏
  调用顺序和输出状态机。
- 投递失败不抛异常，记日志并返回 false；配置/编程错误可以在 start 时抛。
- 未 start、已 stop 或没有输出点时返回 false。

### `imi_core_input(text)`

- 核心端口导出；backend 从核心提供的端口模块导入 `imi_core_input`（具体路径由仓库布局/
  package exports 决定，本文用 `imi-core-port` 代称）。
- 只有字符串参数；一次调用 = 一条已经过 backend 过滤和加工的有效输入。
- **一次用户气泡 = 一次调用**：一条 IM 用户气泡（无论多行、带引用还是文字+附件）只能
  调用一次；backend 不得把一条气泡拆成多次调用，也不得把多条气泡合并成一次调用。
- 核心端口内部由 `bindCoreInput(handler)` 绑定；该函数不对外，不属于 backend 合同。
- backend 可以 `void imi_core_input(text)` 不等待；核心自己串行命令、处理插话/排队 followup。
- 正常生命周期下不会在 bind 前调用；若未绑定或已解绑，端口记录 warn 并忽略，不抛到 backend。
- 核心处理失败由核心记录并回报到当前输出点；backend 不关心。

### 核心命令目录（静态导出）

backend 做 `/` 联想或 Tab 补全时，可直接静态 import：

```js
import { COMMANDS } from '../../../src/input/command-catalog.mjs'

const line = command =>
  `/${command.name}${command.usage ? ` ${command.usage}` : ''} — ${command.description}`
```

- 每个条目是 `{ name, usage?, description }`：`name` 不带 `/`；`usage` 是可选参数提示（如 `[路径]`）；`description` 是一句说明。
- 只读：数组和每个条目都 `Object.freeze`；顺序为 `/help` 顺序，仅供展示，不是语义。
- 这是源码级静态数据，不是运行时接口：没有 ctx 服务、getter、IPC/RPC，也不在 `start` 时协商。
- 目录表示“核心认识哪些命令”，不表示“当前一定可执行”；running gate、审批/问卷模态仍由核心判定。
- 目录不是入站过滤器：目录外的 `/xxx` 可能是 skill 或普通文本，backend 必须原样交给 `imi_core_input`。
- 动态 skill 名不在目录内；补全只覆盖核心命令。
- `src/input/commands.mjs` 启动时校验该目录的命令名与 handlers 一致；`src/input/texts.mjs` 用同一条目的 `name/usage/description` 生成 `/help`，没有第二份说明文案。

## 2. backend 负责什么

- IM 连接、登录、认证失败重试、断线重连；
- 收消息、判断是否私聊 bot 或真正 `@` bot；
- `allowedUsers` 过滤；
- 剔除 `@bot` 关键字；
- 引用回复拼装；
- 维护“最后输入点 = 输出点”；
- 按输出点发送；
- 平台限长分段；
- 发送队列、并发安全、顺序、内部重试/超时、有限时间返回；
- 可选的输入联想/补全（只读核心命令目录，不改变命令语义）；
- 可选的出站引用；
- 渠道运行态（连接、账号、输出点、队列）。

backend **不**负责：DSH 会话、命令语义/执行、agent、审批/问答语义、窗口状态、偏好文件、会话持久化。

## 3. 入站过滤

只有下面两类消息会调用 `imi_core_input(text)`：

1. **私聊 bot**：对端发给 bot 的所有消息（排除 bot 自己）。
2. **群里真正 @bot**：平台 mention 元数据里确实包含 bot 的消息。

规则：

- **`@` 判定由具体 backend 定义**：例如 fake-tui 只放行显式 `@bot`，只引用/回复 bot 但不 `@`
  不算输入；其他 backend 可以按平台能力自己定义，但必须在自己的文档里写清楚。
- 不能用“正文里出现 `@bot` 字样”冒充 mention；以平台/协议的 mention 列表为准。
- 忽略：bot 自己发的、系统/入群/撤回/编辑/表情回应等事件、`allowedUsers` 拒绝的发送者。
- 文字 + 附件：只送文字；纯图片/文件/语音等没有正文的消息不调用 core。
- 剔除 `@bot` 后正文为空（包括只 `@bot`、只发表情）不调用 core。
- 在群里剔除 bot 的 mention（所有出现），保留其他用户的 `@`；DM 文本不按 mention 处理。
- 引用内容里的 `@bot` 不剔除。

`allowedUsers` 为空表示不限制；非空时按 username 白名单过滤。过滤在 backend 做，核心看不到被拒绝的消息。

## 4. 引用拼装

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
  因此 `引用 + /status` 不会执行命令，会作为普通正文进 agent。
- **待处理审批/问卷**：核心去掉开头连续的 `> ` 行，剩下的是用户本次回复的正文；
  正文是 `/esc` 则执行 Esc 层（审批拒绝、问卷取消/返回上一页），否则解析审批答案或问卷序号/`/reply`；
  引用块只是上下文，不参与答案；审批解析失败重发审批提示，问卷解析失败回指导气泡。
- 这条规则要求：backend 如果想支持“引用回答审批/问卷”，引用块必须用 `> ` 行。

## 5. 输出点

- 输出点 = **最后一个有效输入点**：最后一个私聊 bot 的会话，或最后一个 @bot 的群。
- backend 在调用 `imi_core_input` **之前**更新输出点；之后核心的任何 `send` 都发到该点。
- 发送本身不改变输出点。
- 没有输出点时 `imi_backend_send` 返回 false；不缓存到下一次输入，避免发过期消息。
- 输出点不持久化，进程重启后为空，等第一条有效输入。
- 不做按 turn 来源路由：并发/异步场景下，`/status` 等输出可能返回到后来移动过的输出点；
  这是单窗口模型接受的取舍。

## 6. 发送语义

### 分段

- 核心一次 `send` 只发一条逻辑消息，不知道平台长度限制。
- backend 按平台限制拆成多条物理气泡；拆分不改变逻辑顺序。
- 一条逻辑消息只有一个 footer，且只在末尾生成一次；backend 分段不得拆开 footer，最后一条物理气泡承载 footer。没有 footer 的实时提示/状态消息不存在这个问题。

### 顺序与并发

- 核心必须保证 `send` 的调用顺序就是期望的气泡顺序；可以用单消费者队列串行调用，
  也可以并发调用，但并发时仍由调用顺序决定顺序，不能依赖完成顺序。
- `send` 允许并发调用（包括异步通知、插话、结果等不同来源）；backend 必须并发安全，
  并用内部 FIFO 保证物理气泡弹出顺序 == `send` 调用顺序。
- 一条逻辑消息的多个物理气泡连续发送，不被其他调用插队；逻辑消息长度不受核心限制，
  backend 自动分段。
- `imi_backend_send` 不得在同步栈内调用 `imi_core_input`（直接或间接）；backend 的入站
  事件必须走独立回调，核心的发送链不得依赖 `send` 内同步产生输入。
- 核心不对 `send` 计时，也不加自己的超时；backend 负责在有限时间内返回 boolean。

### 失败

- `true`：这条逻辑消息的所有物理气泡都发出。
- `false`：backend 内部重试/超时后最终失败；可能部分物理气泡已发出。
- 核心收到 false/抛错：记日志，再把固定失败气泡 `[发送失败] 消息未送达。` 交给发送链
  （单消费者实现插到队首，即失败消息之后的下一条发送）；这条也 false 就只记日志。
  由于 backend 分段/送达延迟，失败气泡在用户端不保证紧邻失败消息。
- 核心已标记 closed 时只记日志，不再发失败气泡。
- 核心不重放、不重试原消息。
- 交互仍 active 时，审批/问卷提示发送失败：核心按 fail-closed 结束（审批 `unavailable`/`cancelled`，
  问卷跳过）。这是发送通道失败（UB）；fail-closed 动作仍执行，但 UB 后不保证后续可见文案/顺序。

### 出站引用

- 核心不传 replyTo，也不关心回复样式。
- backend 配置项 `outboundQuote`：
  - `none`（默认）：出站纯文本，不引用；
  - `last-input`：所有出站气泡自动引用最后一条入站消息。
- 其他模式由 backend 自己定义；核心不感知。

## 7. 配置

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
- backend 独有键由对应 backend 定义和读取；core 忽略不认识的键。具体配置见
  [fake-tui](../../backends/fake-tui/docs/README.md)、[QQ](../../backends/qq/docs/README.md)、
  [WeChat](../../backends/wechat/docs/README.md)、[Telegram](../../backends/telegram/docs/README.md)、
  [Feishu](../../backends/feishu/docs/README.md)。
- 凭据由 backend 自己从配置或环境变量读取；密码不写日志、不写偏好、不写窗口状态。
- 一份 profile 可以被多个 bot 进程复用；不同 backend 用不同 profile（YAML 不同）。

## 8. 渠道运行态

backend 在内存里维护，不暴露给核心：

- 连接/socket、登录状态、重试计时；
- bot 账号 id / username / displayName；
- 最后输入点（DM conversation 或群）；
- 发送队列、每条逻辑消息的分片进度；
- 出站引用使用的最后入站消息；
- 可选的群/成员缓存（仅 backend 内部使用）。

这些状态进程退出即丢，不落盘。

## 9. 生命周期与装配

```text
插件 apply
  → 校验 core 配置
  → 绑定 imi_core_input handler
  → 按 config.backend 短名加载选中的 backend 实现
  → 调用 imi_backend_start(config, { logger })
  → backend 连接/监听，后台重连
  → 第一条非命令消息：core 创建会话
  → 事件/交互：core 调 imi_backend_send
  → backend 调 imi_core_input
插件 unload
  → core 标记 closed
  → imi_backend_stop()
  → dispose 活动会话
```

- 同一进程第二次加载插件（哪怕不同账号）直接报错。
- backend 生命周期与 dsh-imi 插件/窗口完全一致：启动时 `start` 一次，退出时 `stop` 一次；
  运行中只重复调用 `imi_backend_send` 和 `imi_core_input`。
- backend 不感知 DSH 会话创建/恢复；它只管 IM。

## 10. 日志与错误

- `context.logger` 是必需的；建议前缀 `[dsh-imi:backend]`。
- 不要用 `console` 代替 logger；不传 logger 是契约错误，应在 `start` 阶段 fail fast。
- 连接失败、认证失败、发送失败、重连都记录；不要打印密码或完整凭据。
- `start` 的配置错误直接抛，让插件加载失败；网络错误后台重试，不阻塞插件 apply。
- `send` 投递失败返回 false，不抛到核心。

## 11. 参考骨架

下面是接口形状，不是实现：

```js
// my-backend.mjs
import { imi_core_input } from './imi-core-port.mjs';

let runtime = null;

export async function imi_backend_start(config, context) {
  const logger = context?.logger;
  if (!logger) throw new Error('imi_backend_start: missing context.logger');
  if (runtime) throw new Error('backend already started');
  const username = process.env[config.usernameEnv ?? 'DSH_IMI_USERNAME'];
  const password = process.env[config.passwordEnv ?? 'DSH_IMI_PASSWORD'];
  if (!username || !password) throw new Error('missing bot credentials');
  runtime = connect({ ...config, username, password, logger });
}

export async function imi_backend_stop() {
  if (!runtime) return;
  const closing = runtime;
  runtime = null;
  await closing.stop();
}

export async function imi_backend_send(text) {
  if (!runtime) return false;
  return runtime.enqueue(text); // 内部队列、分段、保序、重试/超时
}

// 收到一条有效消息：
// runtime.onMessage = (text) => { void imi_core_input(text); };
```

## 12. 测试建议

- 用 fake core handler 绑定 `imi_core_input`，单独测 backend：过滤、`@` 识别、引用拼装、
  输出点移动、分段顺序、失败返回 false、无输出点、stop 后不再回调。
- 并发调用 `send`：按调用顺序验证物理气泡顺序；同一逻辑消息的分片连续；乱序完成不能
  改变输出顺序。
- 超长逻辑消息自动分段，且 `send` 在有限时间内返回。
- `send` 的同步栈内不调用 `imi_core_input`；入站消息由独立事件回调进入。
- 用对应 backend 的真实环境测群/私聊、`@`、引用、审批/问卷回答；fake-tui 的验证步骤见
  [fake-tui backend](../../backends/fake-tui/docs/README.md)。
- 不要假设核心会重放或重试；失败路径必须由 backend 自己覆盖。

## 13. 非目标

- 不实现 DSH 会话、命令、权限、审批业务；
- 不持久化 DSH 会话或窗口状态；
- 不支持一个进程多账号/多 backend/多实例；
- 不处理图片、文件、富文本、线程；
- 不向核心暴露 message id、sender、群/私聊、输出点、平台能力。
