# dsh-imi backends

本文是全部 backend 的公共约定：目录布局、构建与测试、`/set-window-here` 的处理规则、
共享的分段模块，以及每个 backend 必须交付的文档与测试。

核心与 backend 之间的交互合同在 [`docs/design/backend-contract.md`](../docs/design/backend-contract.md)
（三个导出函数、`input` 回调、配置、日志）。本文只写合同之外、纯 backend 侧的事情；
两者冲突时以合同为准。

## 1. 定位

一个 dsh 进程只加载一个 backend。backend 负责一种 IM 平台的连接、登录、收消息、
过滤、发送；DSH 的会话、命令、agent、审批全部在核心，backend 不实现任何 DSH 语义
（唯一例外是 `/set-window-here`，见 §4）。

## 2. 目录布局

```text
backends/
├─ README.md              本文：公共约定
├─ tsconfig.json          全部 backend 的 TypeScript 配置（就地编译）
├─ shared/                各 backend 共用的纯函数模块（目前只有分段）
│  ├─ src/segment.ts
│  └─ tests/
└─ <短名>/                一个 backend 一个目录，短名即配置里的 backend 值
   ├─ README.md           给用户看：入门、注册与登录、配置、回复预算、Markdown 支持、限制
   ├─ docs/               给开发与维护者看
   │  ├─ research/        平台调研：API、登录、额度、渲染，逐条带来源引用
   │  └─ design/          本 backend 的设计文档
   ├─ login/              登录 / 凭据检查脚本（需要扫码或检查凭据的平台）
   ├─ src/                backend 实现，入口是 src/index.ts
   └─ tests/              *.test.ts
```

- 源码全部是 TypeScript。`src/index.ts` 导出合同要求的三个函数：
  `imi_backend_start`、`imi_backend_stop`、`imi_backend_send`。
- 新增 backend：建目录，并在核心的加载表 `src/backends.ts` 里加一行短名。
- backend 之间不互相 import；可以 import `../shared/src/segment.js`。
- backend 不 import 核心的运行时模块；只读命令目录按合同 §3 走包的子路径导出。

## 3. 构建与测试

```sh
npm run build     # 先编译核心（dist/），再就地编译 backends（*.ts → 同目录 *.js）
npm test          # 核心单测 + 验收 + backends/*/tests/*.test.js + tools
```

- `tsc -p backends/tsconfig.json` 把每个 `.ts` 编译成同目录的 `.js`，产物已加入
  `.gitignore`，不提交；发布时随 `backends/*/src`、`backends/*/login` 一起打包。
- 核心按 `backends/<短名>/src/index.js` 加载 backend，所以这个文件名不能变。
- 测试写成 `tests/*.test.ts`，用 `node:test` 与 `node:assert/strict`，编译后由
  `node --test` 运行。不访问真实平台：平台 SDK / HTTP 通过注入的 fake 替身模拟。
- 单独跑一个 backend 的测试：`npm run build && node --test backends/<短名>/tests/*.test.js`。

## 4. `/set-window-here`（唯一的 backend 命令）

`/set-window-here` 把输出窗口固定到当前聊天。核心只在 `/help` 和命令目录里列出它，
不处理它：backend 在收到消息时截获，**不调用 `input`**。除它之外，backend 不得实现
任何 DSH 命令语义。

### 识别

- 剔除 `@bot` 之后、引用拼装**之前**的正文，去掉首尾空白后恰好是 `/set-window-here`。
- 引用回复另一条消息、正文恰好是命令时同样算命令。
- 用户手打的 `> ` 开头的行是正文的一部分，不剥离。
- 带参数、多余文字或换行都不算命令，按普通输入走后续管道。

### 放行与固定

- 截获发生在 `allowedUsers` 过滤之后：不在白名单的用户发来的命令同样被忽略。
- 任何聊天（包括当前固定窗口本身）里的该命令都会执行：把窗口固定或重固定到该聊天。
  因此它的放行先于下面的窗口过滤。
- 窗口未固定时，第一条会调用 `input` 的有效消息自动把所在聊天固定为窗口，不发回执。
- 窗口固定后，只有固定窗口里的消息会调用 `input`；其它聊天的消息静默忽略，
  不回复、不提示。

### 固定回执

- 固定成功后向命令所在的聊天发一条固定文本：`[窗口] 已固定在此处。`
- 这段文本**每个 backend 各自复制一份**，不建共享常量。
- 回执没有 footer，不经过核心，不产生任何核心事件。在同一窗口重复执行命令也回执。
- 回执由入站处理直接发送，带自己的超时（口径与 `send` 相同）。超时或失败只记日志，
  不回滚已经完成的固定。回执只发送一次：遇到平台限流时，可以按平台给出的等待时间、
  在超时范围内重发；其它失败不重试。
- 回执不与在途的 `send` 串行：两者可能同时调用平台 API，回执与其它输出的先后顺序
  不做保证。通常回执仍会是新窗口里的第一条消息。
- backend 停止时，放弃仍在发送中的回执；没有排队中的回执需要处理。

### 输出点

- `send` 在开始执行时读取当前固定的窗口作为输出点；没有输出点时返回 `false`。
- 重新固定时，正在发送中的 `send` 仍发往旧窗口，之后的 `send` 发往新窗口。
- 输出点只保存在内存里，进程重启后为空，等下一次固定。

## 5. 共享分段模块

`backends/shared/src/segment.ts` 把一条逻辑消息按平台上限拆成多条物理消息：

```ts
import { segmentText, utf8ByteLength } from '../../shared/src/segment.js'

segmentText(text, max)                       // max 按 UTF-16 code unit 计
segmentText(text, maxBytes, utf8ByteLength)  // 平台按 UTF-8 字节限制时
```

规则：

- 所有分段按顺序拼接后与输入完全相同，不裁剪、不丢字符；空输入返回空数组。
- 每段非空，且长度（按传入的计量方式）不超过上限。
- 计量函数必须可加：`measure(a + b)` 等于 `measure(a) + measure(b)`。
- 不拆开代理对（emoji 等）和 CRLF 换行。
- 需要切分时，如果预算的后半段里有换行，就在最后一个换行之后切分；否则在预算用尽的位置切分。
- 最后一行（footer）能放进一段时不会被拆开，整体落在最后一段。
- 单行超长时退化为硬切，但保证每次都有进展。

参数约束：`max` 必须是正整数，否则抛 `TypeError`；它还必须能容纳单个字符或一个 CRLF，
否则抛 `RangeError`。各 backend 的上限都远大于这个下限，正常使用不会遇到。

只要 footer 本身的长度不超过上限，它就只出现在最后一条物理消息上。这条规则由分段保证，
backend 不需要再处理。

## 6. 每个 backend 的测试

至少覆盖：

- 入站过滤：私聊、群里真正 `@bot`、bot 自己的消息、非白名单用户、没有正文的消息；
  剔除 `@bot` 后正文为空时不调用 `input`。
- 引用拼装：引用块以 `> ` 开头，正文在前剔除 `@bot`、再拼引用。
- 窗口固定：首条有效消息自动固定；固定后其它聊天的消息不调用 `input`；
  `/set-window-here` 在任何聊天都能重新固定并发回执；带参数时不是命令，按普通输入处理。
- 回执：文本与目标正确；发送失败只记日志，不影响固定结果。
- 发送：按调用顺序逐条发送；超长消息分段后顺序不变、拼接无损；没有输出点、
  未 start、已 stop 时返回 `false`；平台发送失败或超时返回 `false` 且不抛异常。
- `stop` 之后不再调用 `input`；在途的 `send` 在有限时间内以 `false` 结束。
- `send` 的调用栈内不调用 `input`。
- 凭据只从环境变量读取：环境变量缺失或内容无效时，`start` 以带变量名的错误让插件加载失败。
- 登录脚本运行后磁盘上没有新增文件；运行时的收发路径不向磁盘写入任何数据。

## 7. 每个 backend 的文档

`README.md` 面向用户，必须能让一个新用户从零跑起来，按这个顺序写：

1. 简介与能力：私聊 / 群聊、引用、话题等支持情况。
2. 前置条件：需要的账号类型、Node 版本、是否要额外安装依赖。
3. 注册与登录：在平台哪里创建应用或机器人、要哪些权限、凭据怎么拿到、
   需要扫码的给出扫码步骤和 `login/` 下脚本的使用方法，以及怎样把登录输出的凭据
   交给启动命令。
4. 配置：凭据环境变量的名称（见 §8），以及本 backend 读取的全部配置键，
   一张表列出键名、是否必填、默认值和说明。
5. 启动与验证：`dsh --profile <name>` 之后如何确认已连上（例如 `/status`）。
6. 回复预算：平台对主动发送和被动回复各自的额度、超出后的表现、建议。
7. Markdown 渲染：该平台是否支持、支持到什么程度、怎么开启。
8. 限制与安全注意事项。

`docs/research/` 下的调研文档每一条事实都要带来源引用；`docs/design/` 下的设计文档
说明模块划分、数据流、关键取舍，以及与本文约定不一致的地方（如果有）。

## 8. 凭据、登录与磁盘写入

- **凭据只通过环境变量传入。** 用户在启动命令里设置环境变量，形如
  `DSH_IMI_XXX=… dsh --profile <name>`；profile 的 YAML 里不写凭据。环境变量名统一采用
  `DSH_IMI_<后端>_<名称>` 的形式，各 backend 的名称在自己的 README 里列出。
- **登录与运行解耦。** 需要交互式登录的平台（扫码登录个人账号）在 `login/` 下提供
  登录脚本。登录脚本只做一件事：完成登录，把凭据输出到标准输出，供用户复制到启动
  命令里。它不写任何文件，也不与运行时共用持久化的凭据存储；两者可以共用不落盘的
  协议代码。运行时只依赖环境变量，不依赖登录产生的任何文件。
- **backend 自身在运行时不向磁盘写入任何数据。** 包括 `~/.dsh-imi` 和其它任何位置。
  第三方库内部的行为不在此列，但 backend 不得调用会写磁盘的第三方接口。`~/.dsh-imi`
  下的偏好文件由核心维护，与 backend 无关。
- **一个凭据对应一个账号对应一个窗口。** 同一个 backend 需要多个账号时，用不同的
  环境变量值启动多个 dsh 进程，这些进程可以共用同一个 profile。一份凭据同一时间只能
  给一个进程使用。
