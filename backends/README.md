# dsh-imi backends

本文是全部 backend 的公共约定：目录布局、构建与测试、`/set-window-here` 的处理规则、
共享的分段模块，以及每个 backend 必须交付的文档与测试。

核心与 backend 之间的交互合同在 [`docs/design/backend-contract.md`](../docs/design/backend-contract.md)
（三个导出函数、`input` 回调、`stage` 暂存、配置、日志）。本文只写合同之外、纯 backend 侧的事情；
两者冲突时以合同为准。

## 1. 定位

一个 dsh 进程只加载一个 backend。backend 负责一种 IM 平台的连接、登录、收消息、
过滤、发送；DSH 的会话、命令、agent、审批全部在核心，backend 不实现任何 DSH 语义
（唯一例外是 `/set-window-here`，见 §4）。

## 2. 目录布局

```text
backends/
├─ README.md              本文：公共约定
├─ shared/                各 backend 共用的纯函数模块
│  ├─ src/segment.ts      按平台上限分段
│  ├─ src/multipart.ts    手工拼的 multipart/form-data（流式上传）
│  ├─ src/bubble.ts       Bubble 的最小文本形态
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
- backend 之间不互相 import；可以 import `../shared/src/*.js`（`segment` / `multipart` / `bubble`）。
- backend 不 import 核心的运行时模块；只读命令目录按合同 §3 走包的子路径导出；合同类型
  （`Bubble` / `BubblePart`）以 `import type` 从 `../../../src/backends.js` 引用，编译后擦除。

## 3. 构建与测试

```sh
npm run build          # 一次 tsc：核心与 backends 的源码按仓库目录镜像编译到 dist/
npm test               # 构建、测试类型检查、核心单测与验收、backend 测试、tools
npm run test:backends  # 只跑 backend 的测试
```

- backends 与核心共用仓库根的 tsconfig：根 `tsconfig.json` 覆盖全部源码（含测试），只做类型检查，
  也是编辑器使用的配置；`npm run build` 用继承它的 `tsconfig.build.json`（`rootDir: "."`、`outDir: "dist"`），
  同一次 `tsc -p tsconfig.build.json` 按仓库目录镜像编译：`backends/<短名>/src/index.ts` 的产物是
  `dist/backends/<短名>/src/index.js`。源码目录里不产生 `.js`；`dist/` 已加入 `.gitignore`，不提交。
- 核心按 `dist/backends/<短名>/src/index.js` 加载 backend，所以源码入口 `src/index.ts` 的文件名不能变。
- 发布包只带 backend 的 `src/` 与 `login/` 的编译产物；fake-tui 的 `app/` 的产物和 backend 的
  `.d.ts` 由 `package.json` 的 `files` 排除规则挡在包外。
- 源码里的相对 import 一律写 `.js` 后缀（NodeNext 约定），不写 `.ts`。
- 测试不编译，直接运行源码：`tests/*.test.ts` 用 `node:test` 与 `node:assert/strict`，由
  `npm run test:backends`（`node --import tsx/esm --test backends/*/tests/*.test.ts`）运行；
  类型检查由根 `tsconfig.json` 负责（`npm run typecheck:test`）。不访问真实平台：平台 SDK / HTTP
  通过注入的 fake 替身模拟。
- 测试用 `process.execPath` 启动子进程运行 `.ts` 源码时，要给子进程带上 tsx 加载器。裸说明符
  `tsx/esm` 相对子进程的工作目录解析，而子进程可能运行在临时目录里，所以要用解析后的绝对路径。
- 单独跑一个 backend 的测试：`node --import tsx/esm --test backends/<短名>/tests/*.test.ts`。
- 核心 / 验收 / L4 / tools 的测试同样是 `.ts`，由 tsx 直接运行（`npm run test:core`、
  `npm run test:l4`）；它们的运行时值仍取自 `dist/`，所以要先 `npm run build`。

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
- 最后一行能放进一段时不会被拆开，整体落在最后一段。
- 带媒体的气泡：分段只作用于 text 部件；图片 / 文件部件不可拆，各成一条消息（平台允许时
  可作**紧随其后**的文本的 caption；媒体之前的文字不能当 caption，会把顺序颠倒）。多数平台
  不支持交错，拆成多条按原顺序发。拆分方式是 backend 自己的事，核心只保证给出的部件顺序
  （见 [backend 合同 §16](../docs/design/backend-contract.md)）。
- 单行超长时退化为硬切，但保证每次都有进展。

`backends/shared/src/bubble.ts` 是气泡（Bubble）的最小文本形态，供尚未实现媒体上传的 backend 过渡：
`textBubble(text)` 把一段文字包成气泡（入站只发文字时用）；`bubbleToText(bubble)` 把核心给的逻辑气泡
降级成一条文本——text 部件原样，图片 / 文件部件换成合同 §1 的占位文本（`[图片 未发送]` /
`[文件 <name> 未发送]`），按 `\n` 连接。`imi_backend_send(bubble)` 直接 `runtime.send(bubbleToText(bubble))`
即可；这个降级不记日志。实现媒体上传后各 backend 改为逐部件发送，不再经过它。

参数约束：`max` 必须是正整数，否则抛 `TypeError`；它还必须能容纳单个字符或一个 CRLF，
否则抛 `RangeError`。各 backend 的上限都远大于这个下限，正常使用不会遇到。

只要最后一行本身不超过上限，它就只出现在最后一段。

`backends/shared/src/multipart.ts` 是手工拼的 `multipart/form-data` 请求体（`multipartBody(fields, file)`，
文件部分由 `UploadFile` 描述），供需要流式上传的平台使用：字节来自 `file.open()`，首个 `pull` 才打开文件；
`length` 给出请求体的精确字节数，用来发送显式 `Content-Length` 而不是 chunked。telegram 的 Bot API 上传与
dingtalk 的 `/media/upload` 共用它，不各自复制。

## 6. 每个 backend 的测试

至少覆盖：

- 入站过滤：私聊、群里真正 `@bot`、bot 自己的消息、非白名单用户、既没有正文也没有媒体的消息；
  剔除 `@bot` 后正文为空且没有媒体时不调用 `input`；纯图片 / 纯文件照常调用。
- 引用：被引用消息的内容作为一个 Bubble 作为 `input` 第二个参数交给核心，不加 `> `；正文在前剔除 `@bot`。
- 入站媒体：`input` 收到的 Bubble 形状（文字与媒体顺序；图片 `data`、文件 `path`）；媒体下载是异步的，仍按到达序调用。
- **签名断言**：`input` 收到的必须是数组（Bubble）——string 入参会被核心 warn + 忽略，签名变更漏改会让该 backend 的所有输入静默失效。
- 窗口固定：首条有效消息自动固定；固定后其它聊天的消息不调用 `input`；
  `/set-window-here` 在任何聊天都能重新固定并发回执；带参数时不是命令，按普通输入处理。
- 回执：文本与目标正确；发送失败只记日志，不影响固定结果。
- 发送：按调用顺序逐条发送；超长消息分段后顺序不变、拼接无损；没有输出点、
  未 start、已 stop 时返回 `false`；平台发送失败或超时返回 `false` 且不抛异常。
- 发送媒体：部件顺序不变、媒体各成一条或作 caption；
  媒体读不到 / 超平台上限时降级为文本占位且返回 `true`；大文件用流式上传（不断言整读）。
- `stop` 之后不再调用 `input`；在途的 `send` 在有限时间内以 `false` 结束。
- `send` 的调用栈内不调用 `input`。
- 凭据只从环境变量读取：环境变量缺失或内容无效时，`start` 以带变量名的错误让插件加载失败。
- 登录脚本运行后磁盘上没有新增文件；运行时的收发路径不向磁盘写入任何数据（入站媒体经注入的
  `stage` 由核心落盘，测试用 fake `stage`）。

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
  下的偏好文件由核心维护，与 backend 无关。入站媒体经 `start` context 注入的 `stage()`
  由核心暂存到 `~/.dsh-imi/inbound/`，backend 不写、不删。backend 为出站上传**读取**核心
  给出的路径不受上条限制，但应流式读取（`createReadStream` → multipart），不得把整个
  文件读入内存。
- **一个凭据对应一个账号对应一个窗口。** 同一个 backend 需要多个账号时，用不同的
  环境变量值启动多个 dsh 进程，这些进程可以共用同一个 profile。一份凭据同一时间只能
  给一个进程使用。
