# manual backend

> **媒体切换（2026-12）**：本 backend 已按 [backend 合同 §16](../../docs/design/backend-contract.md) 切为 Bubble——`input(bubble, quote?)`，入站引用作为独立 quote 气泡交给核心（不加 `> `）；`imi_backend_send(bubble)` 经 `backends/shared/src/bubble.ts` 的 `bubbleToText` 降级发送（媒体暂以占位文本代替，不记日志）。文中 `quoteBlock` / `buildQuote` / `input(quote + body)` / `send(text)` / “非字符串入参”的描述为切换前写法；真实媒体收发在本 backend 的媒体阶段实现时更新。

> `manual` 是只供测试使用的 dsh-imi backend：**测试进程本身就是 backend**。它没有平台连接、账号和消息协议，
> 唯一的用途是让核心的 L4 测试（`tests/l4`）在同一个进程里驱动整个核心。不要在面向用户的 profile 里使用它。
>
> 实现设计见 [docs/design/manual.md](docs/design/manual.md)。

## 1. 简介与能力

manual 把"平台"的两端都交给测试代码：

- **入站**：测试代码调用 `getInput()` 拿到的包装函数，提交一条"用户气泡"；文本原样交给核心，一次提交只调用一次核心的 input。
- **出站**：测试代码用 `bindSink(handler)` 绑定一个处理函数（下称 sink）；每条 `imi_backend_send(text)` 和窗口回执都原样交给它。
- **窗口**：只有一个隐式窗口。首条输入自动固定；`/set-window-here` 由 manual 截获并回执 `[窗口] 已固定在此处。`，不交给核心。
- **可以模拟的平台行为**：发送失败（sink 返回 `false`）、慢平台（sink 返回迟迟不结束的 Promise）、平台无响应（超过超时时间）。

不支持，也不模拟：私聊、群聊、`@bot`、`allowedUsers`、引用、话题、附件、多窗口、分段、限流和 Markdown。

## 2. 前置条件

- Node.js `^24.22.3 || >=26.13.1`，不需要安装任何额外的依赖。
- 使用前先在仓库根目录执行 `npm run build`。它会把 `backends/manual/src/index.ts` 编译成
  `dist/backends/manual/src/index.js`；核心的加载表和 L4 harness 都按这个路径加载 manual，
  源码 `.ts` 不能直接被加载。

## 3. 注册与登录

不适用。manual 没有账号、凭据和扫码步骤，也没有 `login/` 脚本。

## 4. 配置

profile 里只需要 `backend: manual`。manual 另外读取两个可选的配置键，都只用于测试：

| 键 | 是否必填 | 默认值 | 说明 |
|---|---|---|---|
| `sendTimeoutMs` | 否 | `30000` | 一次 `imi_backend_send` 从调用到返回 `false` 的最长时间，包含 sink 一直不结束的情况 |
| `replyTimeoutMs` | 否 | 与 `sendTimeoutMs` 相同 | 窗口回执的最长等待时间；超时只记一条日志 |

两个键的值不是正整数，或超过 2147483647（Node 定时器能接受的最大延时）时，回退到默认值，不会让
插件加载失败。L4 的 profile 不设置它们。

## 5. 启动与验证

**编写核心（L4）测试时**，不需要直接接触 manual，使用 L4 harness 即可，用法见
[`tests/l4/README.md`](../../tests/l4/README.md)。harness 在启动 profile 之后调用 `isStarted()`，
返回 `true` 才说明 manual 已经启动成功。

**单独测试 manual 或需要绕过 harness 时**，直接使用它导出的函数：

```js
import { bindSink, getInput, imi_backend_send, imi_backend_start, imi_backend_stop, isStarted } from
  '../../dist/backends/manual/src/index.js'

const bubbles = []
const unbind = bindSink((text) => {
  bubbles.push(text)
  return true // 只有显式的 false 算失败；undefined 也算成功
})

// 核心注入 input 回调的方式与此相同：imi_backend_start(config, { logger, input })
await imi_backend_start({}, {
  logger: { info() {}, warn(message) { console.warn(message) } },
  input(text) {
    console.log('core received', text)
  },
})
isStarted() // true

getInput()('hello') // 提交一条用户气泡；核心注入的 input 收到 'hello'
await imi_backend_send('reply') // true；sink 收到 'reply'
getInput()('/set-window-here') // 被 manual 截获，不交给核心；sink 收到 '[窗口] 已固定在此处。'

await imi_backend_stop()
unbind()
```

验证：

```sh
npm run build
node --import tsx/esm --test backends/manual/tests/*.test.ts   # manual 自己的单元测试
npm run test:l4                               # 核心的 L4 测试，经 manual 驱动整个核心
```

## 6. 回复预算

不适用。manual 没有发送额度的概念，不需要控制发送节奏。

## 7. Markdown 渲染

不适用。输出是否按 Markdown 渲染由核心的配置 `markdown` 决定，与 backend 无关；manual 只原样转发文本。

## 8. 限制与安全注意事项

- **仅供测试**。它没有任何过滤或鉴权，不是聊天平台的模拟器，不要用于生产 profile。
- **窗口只有一个**。首条字符串输入（空字符串也算）会静默固定窗口，固定之前 `imi_backend_send` 一律返回 `false`。
  因为不存在"其它聊天"，窗口过滤在 manual 里不会发生。
- **命令识别**：提交的文本去掉首尾空白后恰好是 `/set-window-here` 时才算命令。带参数、多一行或者大小写不同都
  不算命令，会原样交给核心；用户手打的 `> ` 开头的行是正文的一部分。
- **没有过滤层**：测试代码提交的每个值都原样、同步地交给核心，顺序等于提交顺序。空字符串是合法输入；非字符串
  也会原样交给核心（由核心决定如何处理），但不会触发自动固定。
- **`getInput()`** 在 `imi_backend_start` 之前和 `imi_backend_stop` 之后返回 `null`。stop 之前拿到的包装函数在
  stop 之后不再有效：调用它不会有任何效果。
- **`isStarted()`** 在启动成功后返回 `true`，stop 之后返回 `false`；测试工具用它判定启动是否成功。
- **`bindSink(handler)`** 的 `handler` 必须是函数或 `null`，否则抛出 `TypeError`。它返回一个解绑函数；解绑函数
  可以重复调用，并且只有当当前绑定的仍是同一个 `handler` 时才会清除绑定。
- **sink 的返回值**：只有显式的 `false` 算失败；`undefined`、`true` 或其它值都算成功。sink 可以返回 Promise，
  抛出错误或 reject 算失败。`send` 失败时核心会发出固定的发送失败提示。
- **sink 的执行时机**：sink 不在 `imi_backend_send` 的同步调用栈内执行。窗口回执直接发送，不与正在进行的
  `send` 排队，所以回执可能和正在进行的 `send` 同时调用 sink，两者到达 sink 的先后顺序不做保证。
  在 `send` 入口之后解绑 sink，不影响这次已经开始的交付。
- **一直不结束的 sink**：`send` 会在超过 `sendTimeoutMs` 后返回 `false`，并记一条 warn 日志；之后新的 `send`
  不受影响。
- **窗口回执**：发送失败或超时只记一条 warn 日志，不会撤销已经完成的固定，也不会重试。
- **`imi_backend_stop()`**：可以重复调用，未启动时调用不会有任何效果。stop 之后正在进行的 `send` 会在很短时间内
  以 `false` 结束，正在发送的回执会被放弃。
- **日志**：全部通过核心注入的 `logger.warn` 输出，前缀为 `[dsh-imi:backend:manual]`。
- **模块只有一个实例**：L4 harness 与核心加载的必须是同一份 `dist/backends/manual/src/index.js`，harness 绑定的 sink
  才能作用于核心使用的那份 manual。这依赖 dsh 从仓库路径加载插件，以及 Node 默认的路径解析方式；详见设计文档 §0.2。
