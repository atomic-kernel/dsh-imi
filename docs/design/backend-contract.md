# Backend 合同

> 本文是 dsh-imi 桥接核心与 backend 后端的合同。backend 是后端实现，核心是 DSH 侧窗口；
> 两边只通过**气泡**（文本 / 图片 / 文件部件的有序数组，§16）互相调用。依赖方向单向：
> **core → backend**——backend 导出 `start` / `stop` / `send` 三个函数，核心在 `start` 的
> context 里注入 `input` 回调与 `stage` 暂存函数；backend 不 import 核心运行时模块，也
> 不写文件系统（入站媒体经 `stage` 由核心落盘；读仅限上传核心给出的出站路径）。唯一静态例外：核心命令目录是
> 只读数据，允许 backend 静态 import 做输入补全。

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
export async function imi_backend_send(bubble) {}   // bubble: Bubble（§16）

// context.input：核心注入的入站回调（合同见 §2）；bubble 与 quote 都是 Bubble
//   await input(bubble, quote)     // 或 void input(bubble, quote)；两参必填，[] 表示空
// context.stage：核心注入的入站媒体暂存（合同见 §16）
//   const path = await stage(name, stream)
```

### `imi_backend_start(config, context)`

- `config`：插件的扁平配置对象（见第 8 节）。
- `context`：进程内运行时依赖，必填，`{ logger, input, stage }`：
  - `logger` 是 DSH/Cordis 宿主注入的 logger（核心传 `ctx.logger`），不是 backend
    自建的 `console`，也不是可选的装饰。
  - `input` 是核心入站回调（合同见 §2），backend 保存引用，在收到有效用户气泡时调用。
  - `stage` 是核心的入站媒体暂存函数（合同见 §16）：backend 把平台媒体流交给它，
    拿到临时文件路径放进气泡；backend 自己不写磁盘。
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

### `imi_backend_send(bubble)`

- 只有一个参数 `bubble: Bubble`（§16：部件的有序数组）；一次调用 = 一条**逻辑消息**。
  返回 `Promise<boolean>`：`true` = 这条逻辑消息已按 backend 自己的方式发出（媒体部件发不出去
  时 backend 自行降级，核心不感知，见 `backends/README` §5.2）；`false` = 最终失败，核心据此
  发失败提示。
  - **核心保证传入的 `bubble` 满足 Bubble 不变量**（§16：不出现连续的 text 部件）；backend
    不检查、不合并，可以直接假定相邻部件类型不同。
  - **按顺序发出，不得重排、不得丢弃。** 平台不支持交错、单条放不下、要不要把文字并成
    caption，都是 backend 自己决定的事（见 `backends/README` §5）；核心不感知拆分。
  - **串行合同**：核心保证严格串行——上一次 `send` settle 之后才会发起下一次调用。
    因此 backend **不需要**并发安全、不需要为跨调用保序自建发送队列、不需要处理乱序完成；
    `send` 写成朴素的顺序 async 函数即可：逐部件 → 分段 / 上传 → 汇总 boolean。
    （平台 SDK 自带队列是 backend 内部实现自由，不是合同要求。）
  - **媒体部件发不出去不是逻辑消息失败**：平台不支持、超过平台上限、读不到文件时，不得
    因此返回 `false`（核心会对一张图误发「发送失败」）；怎么降级是 backend 自己的事
    （`backends/README` §5.2），核心不感知。核心不设媒体大小上限，受平台上限约束。
  - **有限时间返回**：内部重试/超时后返回 `false`，不能永久 pending。串行合同下，
    一次 `send` 挂死会停摆整条输出管道（连 `/esc` 提示都发不出去），这一条是命脉；
    （实现上每个部件的上传各自有超时上界。）
  - 投递失败不抛异常，记日志并返回 `false`；配置/编程错误可以在 start 时抛。
  - 未 start、已 stop 或没有输出点时返回 `false`。
  - **不得在 `send` 调用栈内调用 `input()`**（直接或间接）：入站消息必须由 backend
    的独立事件回调进入核心，避免破坏核心事件队列的因果顺序。

## 2. `input` 回调（核心注入）

- 签名 `input(bubble: Bubble, quote: Bubble)`：**两参必填，`[]` 表示空**。`bubble` 是一条已经过
  backend 过滤和加工的有效输入的部件数组（§16）；`quote` 是被引用消息（§6，同样是一个
  `Bubble`，不加 `> `、不拼进气泡，无引用时传 `[]`）。`bubble` 可以是空数组 `[]`——正文为空
  但引用有内容时（§5）。**两者至少一个有内容**（§6 的尺子：非空白文字或媒体）：都没有是合同违规，核心 warn 后丢弃（暂存文件一并删）。
- 两个参数都必须遵守 Bubble 不变量（§16）：**不出现连续的 text 部件**。不变量由 backend
  （调用方）保证——相邻文字在源头合并成一个部件（多段用 `\n` 连接）；核心不检查、不合并。
- **一次用户气泡 = 一次调用**：一条 IM 用户气泡（无论多行、带引用、文字 + 图片 + 文件的
  任意组合）只能调用一次；backend 不得把一条气泡拆成多次调用，也不得把多条气泡合并成
  一次调用。文字与媒体在同一个 `bubble` 里按用户看到的顺序排列；纯图片 / 纯文件消息
  （没有正文）同样是一次有效输入。
- **async、有限时间 settle、永不 reject**：实现是「同步入队后立即返回」；
  backend 可以 `void input(bubble, quote)` 不等待，也可以 `await`（必然很快 settle）。
- **保序是回调的合同义务**：入队必须发生在函数体的同步段（首个 `await` 之前），
  两次调用的先后 = 两条消息进入核心队列的先后。backend 内部若先经过自己的异步处理，
  必须按消息到达顺序依次调用 `input`。
- 非法参数（不是数组、含未知部件类型）：先删掉气泡里合法 `path` 部件的暂存文件，再 warn + 忽略，不抛。核心已 shutdown 后的迟到调用：
  no-op，不抛；此时 `stage` 过的临时文件由核心立即删除（进程已退出来不及的，随进程目录
  一起消失，见 §16）。
- **内部禁止调用 `imi_backend_send()`**。
- 核心处理失败由核心记录并回报到当前输出点；backend 不关心。核心只在把气泡作为普通
  消息投递时才把媒体（含 `quote` 的媒体）入库（例外：`/pending [add]` 是投递路径，允许带媒体并入库）。
  命令与审批/问卷答案**无视 `quote`**，且只
  接受「恰好一个 text 部件、没有媒体」的正文：命令不满足时回错误、不执行；答案不满足时
  按无效答案处理（见需求）。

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
- **最终形态（已冻结）**：core 已 TS 化，命令目录是 `dist/src/input/command-catalog.js`
  （源码 `src/input/command-catalog.ts`），经 package exports 子路径
  `@deepseek-harness-imi/dsh-imi/command-catalog` 静态 import（上方示例即此路径）。
- 目录表示「核心认识哪些命令」，不表示「当前一定可执行」；running gate、审批/问卷
  模态仍由核心判定。目录外的 `/xxx` 可能是 skill 或普通文本，backend 必须原样交给
  `input`。唯一例外：`/set-window-here` 在目录里（条目来自 `BACKEND_COMMANDS`），
  但由 backend 自有处理（见 §15），不上交 `input`。

## 4. backend 负责什么

- IM 连接、登录、认证失败重试、断线重连；
- 收消息、判断是否私聊 bot 或真正 `@` bot；
- `allowedUsers` 过滤；
- 剔除 `@bot` 关键字；
- 引用回复拼装；
- 平台媒体的下载与上传（数据形态见 §16；支持范围与失败降级见 `backends/README` §5.2–5.3）；
- 带媒体气泡的物理拆分，保证顺序；
- 维护固定窗口（输出点，见 §7/§15）；
- 按输出点发送；
- 平台限长分段；
- 顺序发送（串行合同，见 §1）；
- 平台限长/额度约束下的内部重试/超时、有限时间返回；
- 可选的输入联想/补全（只读核心命令目录，不改变命令语义）；
- 可选的出站引用；
- 渠道运行态（连接、账号、输出点）。

backend **不**负责：DSH 会话、命令语义/执行、agent、审批/问答语义、窗口状态、偏好文件、
会话持久化、附件 admission（字节 → DSH 引用）、临时文件的写入与删除、
跨调用发送排队与并发安全（core 保证不会并发调用）。

## 5. 入站过滤

只有下面两类消息会调用 `input(bubble, quote)`：

1. **私聊 bot**：对端发给 bot 的所有消息（排除 bot 自己）。
2. **群里真正 @bot**：平台 mention 元数据里确实包含 bot 的消息。

规则：

- **`@` 判定由具体 backend 定义**：例如 fake-tui 只放行显式 `@bot`，只引用/回复 bot
  但不 `@` 不算输入；其他 backend 可以按平台能力自己定义，但必须在自己的文档里写清楚。
- 不能用「正文里出现 `@bot` 字样」冒充 mention；以平台/协议的 mention 列表为准。
- 忽略：bot 自己发的、系统/入群/撤回/编辑/表情回应等事件、`allowedUsers` 拒绝的发送者。
- 文字 + 图片/文件：文字与媒体放进同一个气泡，顺序照用户看到的；纯图片 / 纯文件消息
  （没有正文）也调用 input。支持哪些媒体类型、不支持的类型和下载失败怎么处理，由 backend
  定义并写在自己的文档里（仓内惯例见 `backends/README` §5.3）；核心只看气泡里的部件，
  不感知平台限制。
- 剔除 `@bot` 和空白后正文为空**且没有媒体**，并且引用去空白后也没有内容（非空白文字
  或媒体）才不调用 input（包括只 `@bot`、只发表情）；正文为空但引用有内容时照常调用
  `input([], quote)`——用户只 `@bot` 回复一条消息，引用就是要说的话。
- 在群里剔除 bot 的 mention（所有出现），保留其他用户的 `@`；DM 文本不按 mention 处理。
- 引用内容里的 `@bot` 不剔除。

在这两类之上叠加**固定窗口过滤**（`/set-window-here`，见 §15）：

- 窗口未固定时：第一条会调用 `input` 的有效消息同时把其所在聊天固定为窗口
  （bootstrap）；
- 已固定后：只有固定窗口的消息调用 `input`；其它聊天的消息静默忽略——不回复、
  不提示、不进入任何统计；
- `/set-window-here` 是唯一例外：任何聊天的该命令都被 backend 截获处理，
  不调用 `input`。

`allowedUsers` 为空表示不限制，除非该 backend 的文档另有说明；非空时按该 backend
文档定义的用户标识匹配。过滤在 backend 做，核心看不到被拒绝的消息。

## 6. 引用

如果消息引用/回复了另一条消息，backend 把被引用消息的内容作为 `quote` 交给核心。
`quote` 是一个 `Bubble`（§16）：backend **不加 `> ` 前缀、不拼进气泡**。

- `quote` 的 text 部件是被引用消息的文字（可带发送者名、平台预览、截断，具体格式由
  backend 定义）；image / file 部件是被引用消息的媒体，`data` / `stage` 路径的约定与
  正文媒体相同。
- 引用内容缺失（例如被引用消息已撤回、只剩系统提示）或只有空白时 `quote` 传 `[]`。
- 先剔除正文里的 `@bot`；引用内容不做 mention 剔除。
- 正文与引用是否「有内容」用同一把尺子：文字按 `trim()` 后非空算有，图片 / 文件部件算有。

### 核心如何消费引用

- **普通消息，正文非空**：引用排在正文之前——quote 的 text 部件每行加 `> ` 前缀，媒体
  部件原样入库；模型看到 `> 引用内容`、（引用的图 / 文件）、正文。
- **普通消息，正文为空**（只 `@bot` + 引用）：quote 不加 `> `，文字与媒体原样作为用户
  消息投递——引用就是用户要说的话，不是被引用的第三方内容。
- **命令 / 审批 / 问卷答案**：**无视 `quote`**，只看正文（§2）。回答引用提示消息时，
  答案就是正文本身，不需要任何前缀。正文为空（只 `@bot` + 引用）时不算答案：静默丢弃，
  不按无效答案处理、不重发提示。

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
- 重固定瞬间在途的 send 仍送达旧窗口（输出点在 `send` 开始时读取）；之后的 send
  送达新窗口。不召回、不重发。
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
  → 调用 imi_backend_start(config, { logger, input, stage })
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
  const { logger, input, stage } = context ?? {};
  if (!logger) throw new Error('imi_backend_start: missing context.logger');
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input');
  if (typeof stage !== 'function') throw new Error('imi_backend_start: missing context.stage');
  if (runtime) throw new Error('backend already started');
  const username = process.env[config.usernameEnv ?? 'DSH_IMI_USERNAME'];
  const password = process.env[config.passwordEnv ?? 'DSH_IMI_PASSWORD'];
  if (!username || !password) throw new Error('missing bot credentials');
  runtime = connect({ ...config, username, password, logger, input, stage });
}

export async function imi_backend_stop() {
  if (!runtime) return;
  const closing = runtime;
  runtime = null;
  await closing.stop();   // 在途 send settle(false)
}

export async function imi_backend_send(bubble) {
  if (!runtime) return false;
  for (const part of bubble) {                    // 部件按序，不得重排
    if (part.type === 'text') {
      if (!await runtime.postText(part.text)) return false;   // 平台限长分段；失败 → false
    } else {
      // 媒体发不出去时自行降级、继续，不返回 false（backends/README §5.2）
      await runtime.postMediaOrPlaceholder(part);
    }
  }
  return true;
}

// 收到一条有效消息（独立事件回调，不在 send 调用栈内）：
// 全部过滤（白名单、窗口、/set-window-here 识别）通过之后再下载 / stage：
// const { path } = await runtime.stage('a.pdf', stream);
// void runtime.input([{ type: 'text', text: '看看这个' }, { type: 'file', path }], []);
// void runtime.input([{ type: 'text', text: '这是什么' }], quoteBubble);   // 引用回复
```

## 13. 测试建议

- 用注入的 fake `input` 回调，单独测 backend：过滤、`@` 识别、引用拼装、只 `@bot` + 引用
  → `input([], quote)`（引用为空白时仍忽略）、
  窗口固定/重固定（§7/§15）、分段顺序、失败返回 false、无输出点、stop 后不再回调。
- **串行 `send`**：按调用顺序验证发送顺序、最后一行不被拆开；不需要再测并发调用
  （core 保证不会并发）。超长逻辑消息自动分段，且 `send` 在有限时间内返回。
- `send` 的同步栈内不调用 `input`；入站消息由独立事件回调进入。
- `input` 回调可被 `void` 调用且不抛；调用顺序即进入核心队列的顺序。
- `input` 收到的 Bubble 形状：文字与媒体的顺序、纯附件气泡、不出现连续 text 部件、
  `quote` 也是 Bubble 且不带 `> `；媒体下载是异步的，仍按到达序调用。
- 用对应 backend 的真实环境测群/私聊、`@`、引用、审批/问卷回答。
- 不要假设核心会重放或重试；失败路径必须由 backend 自己覆盖。
- `send`：媒体部件发不出去时仍返回 `true`、文本失败返回 `false`；部件顺序、物理拆分、
  降级与流式上传的测试要求见 `backends/README` §6。
- `/set-window-here` 的识别、窗口固定和固定回执的测试要求见
    [`backends/README.md`](../../backends/README.md)。

## 14. 非目标

- 不实现 DSH 会话、命令、权限、审批业务；
- 不持久化 DSH 会话或窗口状态；
- 不支持一个进程多账号/多 backend/多实例；
- 不处理富文本、交互卡片、线程；图片 / 文件只做透传（下载 / 上传），不做 admission、
  转码、预览、压缩（入库与图片归一化由核心调 DSH 附件服务完成）；
- 不向核心暴露 message id、sender、群/私聊、输出点、平台能力。

## 15. backend 自有命令（/set-window-here）

`/set-window-here` 是唯一由 backend 实现的命令：core 不处理它（不上交 `input`），
只在 `/help` 和命令目录里列出（§3）。它的识别规则、窗口固定、固定回执和对应的
测试要求都是纯 backend 行为，core 完全不感知，统一写在
[`backends/README.md`](../../backends/README.md)。

**除它之外 backend 不得实现任何 DSH 命令语义**——窗口物理位置是纯渠道概念，与
DSH 会话/命令语义无关；这条防扩散护栏是本节存在的理由。

## 16. 媒体部件（Bubble）

### 类型

```ts
/**
 * 一条气泡的部件；数组顺序 = 用户看到 / 收到的顺序。
 * 不变量：不出现连续的 text 部件——相邻文字必须合并成一个（多段用 `\n` 连接），
 * 这样「第一个部件是不是 text」「是否恰好一个 text」才有确定含义。
 * 由调用方保证：入站 `input` 由 backend 保证、核心不检查；出站 `send` 由核心保证、backend 不检查。
 */
export type BubblePart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Uint8Array; mediaType?: string; name?: string }  // 入站：平台字节
  | { type: 'image'; path: string; name?: string }                          // 出站：宿主路径
  | { type: 'file'; path: string; name?: string }                           // 入站：stage 路径；出站：宿主路径

/** 一条气泡 = 一条逻辑消息（入站一次 input / 出站一次 send）。 */
export type Bubble = readonly BubblePart[]
```

- 类型定义在 `src/backends.ts` 与 `BackendContext` 同处导出；仓内 backend 以
  `import type { Bubble, BubblePart } from '../../../src/backends.js'` 引用（纯类型，编译后
  擦除，不违反「不 import 核心运行时模块」）。
- 方向约定：**入站** backend 产——图片 `data`（字节，受 DSH 单图 50 MiB 上限约束，超限由 DSH
  拒绝 → 占位）、文件 `path`（经 `stage`，任意大小）；**出站**核心只产 `path`（宿主上已有的
  文件）。同一套类型，每种媒体在入站只有一种载荷。
- `mediaType` 可选：平台给得出就填（`'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'`），
  给不出留空；核心
  总是按字节魔数判定，平台声明值只在嗅探不出时兜底，嗅探仍不出 → 该图片未入库占位。
- `name`：入站是平台给的显示名（图片作为 DSH 附件的 `name`，文件作为存储的叶子名）；
  出站是 core 给的显示名（正文图片取 alt，`present` 取 basename），backend 用作上传文件名
  或 caption 备用，可忽略。出站 `image.path` 不带 `mediaType`，backend 按扩展名 / 魔数判定。

### `stage(name, stream)`：入站媒体暂存

```ts
stage(name: string, data: AsyncIterable<Uint8Array>): Promise<string>
```

- 由核心实现并注入；backend 把平台下载流原样交给它（不要先聚成字节），拿到临时路径
  放进气泡。
- 输入必须是字节模式的异步可迭代（Node `Readable` 不要 `setEncoding`；Web `ReadableStream`
  亦可），chunk 为 `Uint8Array`；返回暂存文件的绝对路径。
- `stage` 只能在**全部过滤**（`allowedUsers`、窗口过滤、`/set-window-here` 识别）通过之后
  调用：被忽略的消息不该留下暂存文件。`stage` reject（磁盘满、写失败、核心已关闭）时核心保证不留
  半写文件；之后按 backend 自己的下载失败策略处理（`backends/README` §5.3）。
- 文件落在 `~/.dsh-imi/inbound/<进程 uuid>/<uuid>-<消毒后的 name>`（`name` 只取 basename、
  去掉路径分隔符、限长）。进程目录在运行时创建时建立、`shutdown` 时整目录删除；崩溃
  残留不做清扫（与 DSH 自己的 `attachments/v1/tmp` 同性质）。目录不带会话 id：backend
  不知道会话 id，且暂存发生在会话可能尚未创建时。
- **backend 不得自己写任何文件**（`backends/README` §8 不变），也不得删除 `stage` 返回的
  路径或出站气泡里的路径。
- 临时文件的生命周期由核心负责：核心把气泡作为普通消息投递、媒体入库（`ctx.attachments`）
  成功或失败后立即删除；命令、审批/问卷答案、非法气泡、已关闭后的迟到输入等非投递路径同样删除；
  `shutdown` 丢弃队列时未处理的入站事件随进程目录一起删除。

### 入站之后核心做什么（backend 不需要关心，写在这里是为了说明边界）

- 只在投递路径（插话 / followup / `/pending [add]`）上做 admission：图片 → 逐张
  `ctx.attachments.saveImage`（失败只占位该张，不拖累同消息的其它图），文件 →
  `ctx.attachments.saveFileStream`（逐 chunk，不聚合）。
  失败不抛：该部件变成文本占位 `[图片 #k: 未入库]` / `[文件 <name>: 未入库]` 交给模型，
  核心另回一条提示（文案见需求 · 媒体）。
- 入库后的引用与文字一起、按用户看到的顺序组成一条 DSH `UserMessage`（正文非空时引用文字
  每行加 `> `，相邻的 text 合并成一块）→ `steer/followup` 一次。
- DSH 自己持有持久副本（`<DSH_HOME>/attachments/v1/…`，永不自动删除），所以临时文件
  在入库后即冗余。

### 出站

- 核心产出的 `Bubble` 里媒体永远是 `path`：来自模型正文 `![alt](本地绝对路径)`（原位替换，
  与 `markdown` 配置无关）和 `present` 声明的文件。
- 核心不设大小上限，受平台上限约束；媒体部件发不出去不返回 `false`（§1），上传实现与
  降级方式由 backend 决定（`backends/README` §5.2）。
