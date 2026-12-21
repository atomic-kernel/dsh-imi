# Wave 3：TypeScript 重构（编译产物 + d.ts）实现设计

> 范围：`src/` 全量 `.mjs → .ts`（44 文件 / 7577 行），发布形态改为编译产物
> `dist/`（JS + d.ts）。行为零变化：TS 化是纯类型化 + 构建链，不改任何运行时
> 语义。`backends/`、`tools/`、`tests/` 内容逻辑不迁（只有 import 路径可调）。
> 基线：git ac9c889，`npm test` 1604/1603/1 绿。

## 0. 决策总表

| 决策点 | 选择 | 备选与否决理由 |
| --- | --- | --- |
| 构建工具 | `tsc`（5.9）纯编译，无 bundler | esbuild/tsup 引入第二套语义（emit 差异、decorator/enum 转译差异），违背「最简」；tsc 单依赖、产物即源语义 |
| 类型检查 | `strict: true` 全量 | 分级 strict 会留下隐性 any 债务；40 文件规模一次性收口成本可控 |
| 文件策略 | 一次性重命名 44 个 `.mjs → .ts` | allowJs 渐进 = 长期混合态 + `checkJs` 双轨维护；项目小，一次性更便宜 |
| 命令目录 | `src/input/command-catalog.mjs → .ts`，新增公开子路径导出 `./command-catalog` | 见 §3，两备选均被否决 |
| 测试链 | tests 保持 `.mjs`，import 改指 `dist/`；`npm test` = build + test（**已被 §5.1 修订**：测试全面 TS 化，运行器统一 tsx） | 见 §5、§5.1 |
| Node 版本 | engines `>=22` 不变，target ES2023 | 全部语法 Node 22 原生，无降级 emit |

## 1. 构建链

### 1.1 tsconfig（仓库根 `tsconfig.json`，已落盘）

> **2026-12-19 起的当前值**：engines `^24.22.3 || >=26.13.1`、target/lib ES2024、`@types/node ~24.19.5`、
> `build = node scripts/clean-dist.mjs && tsc -p tsconfig.build.json`、`rootDir: "."` 且 include 覆盖全部测试。
> 本文其余数值是迁移当时的记录，以 `tsconfig.json` / `package.json` 为准。若按本节纪律给 `@deepseek-ai/dsh*`
> 加 peer，应同时标 `peerDependenciesMeta.<name>.optional = true`（dsh-tui 做法），否则 npm 7+ 装 dsh-imi 时会尝试自动安装 dsh。

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": "src",
    "outDir": "dist",
    "declaration": true,
    "sourceMap": false,
    "strict": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts"]
}
```

要点与理由：

- **target ES2023 + module NodeNext**：Node 22 全支持；emit 不注入任何运行时
  helper（无 `__classPrivateField*`、无 downlevel 生成物），「类型剥离」级别的
  行为等价最容易审计。`sourceMap: false`——发布产物保持干净，调试走源码
  （可日后一键打开，无行为影响）。
- **verbatimModuleSyntax**：类型导入必须写 `import type`，普通 import 一律
  保留在 emit 里。这锁死了一个等价性风险：TS 默认会 elide「未被值使用的
  import」，从而改变模块初始化图；verbatim 语义下 emit 的 import 图与
  `.mjs` 源完全一致。
- **isolatedModules**：禁止跨文件类型推断的 emit 依赖（单文件可转译性），
  与未来任何单文件转译器（含 node strip types）语义对齐。
- **types: ["node"]**：只加载 `@types/node`（setTimeout/URL/process 等宿主
  全局），屏蔽 node_modules 里偶然出现的其它全局类型包。
- **strict 全家桶（不含 `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes`）**：
  后两者对存量行为等价迁移的 churn 收益不成比例（数组下标与可选字段在现
  实里都有不变式担保），不启用，记为后续可选收紧项。
- **DSH import 纪律（2026-12-19 放宽）**：允许 import `@deepseek-ai/*` 等 DSH 依赖，但 bare 包名
  必须在 package.json 的某个依赖段声明——`@deepseek-ai/dsh*` 走 `peerDependencies`（宿主兼容门
  按运行时 dsh 版本校验），裸 node 的测试需要 `devDependencies`。宿主在 dsh 进程内会把自己的
  依赖闭包路由给 profile 插件（[research](../research/dsh-profile-resolution.md)），`npm test`
  没有这层拦截。宿主面仍全部用本地 interface（见 §4）。`@types/node` 是 Node 内置 API 的声明，
  不是 DSH 依赖，且只在 devDependencies。原「零 DSH import」由 `foundation-imports` 源码扫描
  强制，现改为声明检查。

### 1.2 依赖与脚本

- `devDependencies`：`typescript@~5.9.0`、`@types/node@~22.0.0`（唯一新增；
  后者是 `node:fs` / `setTimeout` 等 builtin 的必需声明，dev-only）。
- `scripts.build = "tsc -p tsconfig.json"`；`prepublishOnly = "npm test"`
  （test 已含 build，发布门 = 全量绿，不再叠一层）。

## 2. 文件策略：一次性重命名

- `git mv` 全部 44 个 `src/**/*.mjs` → `.ts`（含 `index.mjs`、`preset-patch.mjs`）。
- import 说明符批量改写：`'./config.mjs'` → `'./config.js'`（NodeNext 约定：
  `.ts` 源里的相对导入写 emit 后的 `.js` 扩展名）。只改相对说明符，动态
  `import(url)`（backends.mjs 加载 backend）与字符串路径不动。
- **不用 allowJs**：渐进混合态要求 `allowJs + checkJs + outDir 混合 emit`
  三重复杂度，且「.mjs 与 .ts 并存」期间 dist 结构不稳定；44 文件一次性
  重命名后 tsc 一次收口，错误集中修复（见 §7 统计）。

### 2.1 入口与 backend 相对路径（关键等价性论证）

- **`package exports`**：`"."` → `./dist/index.js`、`"./preset-patch"` →
  `./dist/preset-patch.js`、新增 `"./command-catalog"`（§3）、
  `"./package.json"` 不变。d.ts 以 sibling 规则（`dist/index.d.ts`）被
  Node16/NodeNext/bundler 三种解析自动命中，无需 `types` 条目。
- **`src/backends.mjs` 的 backend 加载**：`new URL('../backends/qq/src/index.mjs', import.meta.url)`。
  `dist/backends.js` 与 `src/backends.mjs` 相对仓库根同深（都深一层），emit
  后 `import.meta.url` 指向 dist，`../backends/…` 仍解析到 `<root>/backends/…`；
  发布包里 `files` 含 `backends/*/src`，dist 与 backends 并存，路径不变、
  语义不变（这是当初选 URL 而非说明符 import 的红利，TS 化零成本继承）。
- **backend 不 import dist 私有路径**：11 个 backend 的 `src/*.mjs` 不 import
  任何根 `src/` 模块（M2 已删 port；grep 验证唯一历史引用是各 backend 文档
  里的旧叙述）。唯一跨边界静态 import 是命令目录，见 §3。

### 2.2 命令目录（backend-contract §3 的最终形态冻结）

合同要求：backend 可静态 import 核心命令目录（只读数据），路径不因 core
TS 化消失。现状：core 内部两个消费者（`src/input/commands.mjs`、
`src/input/texts.mjs`），backend 侧暂无实际消费者（11 个 backend 均未 import，
合同保留能力）。

**选定方案：迁移为 TS + 公开子路径导出。**

```
src/input/command-catalog.mjs  →  src/input/command-catalog.ts
dist/input/command-catalog.js (+ .d.ts)      ← tsc 产物
package.json exports:
  "./command-catalog": "./dist/input/command-catalog.js"
```

backend 侧消费形态（未来需要时）：

```js
import { COMMANDS } from '@deepseek-harness-imi/dsh-imi/command-catalog'
```

包内自引用（self-reference，Node 原生支持，要求 exports 存在——已满足），
在仓库内与安装后两种形态下都解析到同一份 dist 产物；比相对路径
`../../../dist/input/command-catalog.js` 更稳（不随文件层级移动）。

否决的备选：

1. **保留 `src/input/command-catalog.mjs` 不迁 + `files` 保留该文件**：
   core 的 `.ts` 导入 `.mjs` 需要手写 `command-catalog.d.mts` 满足 strict；
   且 emit 出的 `dist/input/commands.js` 相对导入 `./command-catalog.mjs`
   在 dist 里不存在，构建脚本必须追加一步 `cp` 把数据文件拷进 dist——
   构建链从「一条 tsc」退化为「tsc + copy」，发布产物里还混着一个源码
   形态的 `.mjs`。
2. **把数据文件挪到仓库根**：`rootDir: src` 之外，tsc 直接拒绝。

选定方案把「独立只读数据文件」保留为 dist 独立产物（backend-contract §3
   原文已预留「`.mjs` 或 dist 产物」两个形态），构建链保持单一 tsc，且目录
   数据本身获得类型（`readonly CatalogEntry[]`）。代价：合同文档 §3 的示例
   路径 `../../../src/input/command-catalog.mjs` 过时——本波不改 docs/design
   （边界纪律）；后续提交已把 §3 更新为「最终形态（已冻结）」，即上方子路径。

## 3. 三类关键类型（定型自现实现）

### 3.1 事件 discriminated union（`src/events/queue.ts` 导出）

定型依据：queue.mjs 头注释 + 全部生产者（machine.wire / fifo / send-actor /
interactions）与消费者（lifecycle.dispatchEvent）：

```ts
export type MarkerKind = 'PromoteInteraction'
export type TickKind = 'tool' | 'flush'

export type CoreEvent =
  | { type: 'inbound'; text: string }                       // backend input 回调
  | { type: 'host'; name: string; args: unknown[]; wake?: string | null } // 宿主监听（wake = agent/status 快照）
  | { type: 'tick'; kind: TickKind; id?: number }           // timer 到点（tool 窗 / fifo flush）
  | { type: 'sent'; seq: number; ok: boolean }              // send actor 完成结果
  | { type: 'marker'; marker: MarkerKind }                  // 交互提升（PromoteInteraction）
```

`args: unknown[]` 是诚实边界：宿主回调参数不假装知道形状，消费端
（machine.handleHostEvent）按 `name` 收窄后用局部 view interface 断言
（见 3.4）。`wake` 用 `string | null`（directWake 槽的完整快照，未设即 null）。

### 3.2 Core 接口（`src/output/machine.ts` 导出）

定型依据：machine.mjs 返回对象字面量（冻结接口，design §3）+ 全部调用点
（lifecycle / input.delivery / interactions / session.controller）：

```ts
export interface Core {
  wire(ctx: HostContext): () => void
  handleHostEvent(event: HostEvent): void            // loop dispatch: host
  handleTick(event: TickEvent): void                 // loop dispatch: tick
  onSent(seq: number, ok: boolean): void             // loop dispatch: sent（machine 先）
  inputBegin(id: string, options?: { steer?: boolean }): boolean
  noteDirectWake(id: string): void
  clearDirectWake(id: string): void
  inputDeliveryFailed(id: string, reason: string): void
  onInteractionStart(): string                       // token
  isInteractionActive(token: string): boolean
  onInteractionEnd(token: string): void
  currentCtx(): unknown                              // 渲染上下文透传（render 消费）
  setOutputInterval(sec: number): void
  sendRealtime(text: string): Promise<boolean>
  sendRealtimeSeq(text: string): { seq: number; promise: Promise<boolean> }
  attachMainAgent(agent: object): void
  resetOutputState(): void
  closeOutput(): void
  inspect(): unknown                                 // 测试/调试专用，非冻结面
}
```

（`HostEvent`/`TickEvent` 为 `CoreEvent` 成员类型；`currentCtx` 的返回只被
render/footer 消费，类型在 render 侧收窄。）

### 3.3 backend 合同类型（`src/backends.ts` 导出，d.ts 供未来使用）

backends 本波不迁 TS；dist 的 d.ts 把合同形状留给未来的 backend 迁移：

```ts
export interface BackendLogger { info(message: string): void; warn(message: string): void }
export interface BackendContext {
  logger: BackendLogger                                // 宿主 logger（核心透传 ctx.logger）
  input: (text: string) => void | Promise<void>        // 核心入站回调（§2 合同）
}
export interface BackendModule {
  imi_backend_start(config: unknown, context: BackendContext): Promise<void>
  imi_backend_stop(): Promise<void>
  imi_backend_send(text: string): Promise<boolean>
}
export function loadBackend(name: string, importModule?: (url: string) => Promise<BackendModule>): Promise<BackendModule>
```

`config: unknown` 是合同现实（扁平 row config，各 backend 自校验）；
`assertBackendModule` 的运行时校验保留（类型不取代 fail-fast）。

### 3.4 宿主面本地类型

宿主面不引入 DSH/Cordis 类型包（import 其它 DSH 依赖是允许的，见 §1.1）。
`src/host.ts` 集中定义宿主面合同（单一职责：
「宿主形状」只有这一个家），成员以**实际使用面**为准：

```ts
export interface Logger { info(message: string): void; warn(message: string): void }
export type Dispose = () => void
export interface HostContext {
  logger: Logger
  on(name: string, handler: (...args: unknown[]) => void, options?: { prepend?: boolean }): Dispose
  effect(teardown: () => void | Promise<void> | Dispose): Dispose
  extend(options: { baseUrl: string }): HostContext
  baseUrl: string
  // 12 个 inject 服务的使用面（agents/commands/skills/llm/sessionPersistence/
  // sessionProjections/tokenMeter/workingDirectory/permissionPresets/agentDefault
  // Model/agentPresets/loader）——成员按调用点逐一声明，返回值一律本地形状
}
```

服务成员的类型「以调用点为准」逐个长出来（例如 `commands.execute(agent,
command, args, signal)`、`agents.create(options)`、`skills.list(view)`），
不追求完整复刻 Cordis 类型——那是 DSH 的职责，我们只声明用到的合同。
事件 payload（session/event 的 data、agent 对象的 id/session 等）同样在
消费模块内以局部 view interface 收窄（`unknown` → 收窄断言，集中在边界）。

## 4. 行为零变化的机制担保

1. **emit 面**：target ES2023 下 tsc 对「无 enum/无 namespace/无参数属性」
   的源码只做类型剥离与注释剥离；`verbatimModuleSyntax` 保证 import 图不变；
   getter（`get closed()`）、`Object.freeze`、动态 `import(url)` 原样保留。
   源码纪律：**erasable-only 语法**（interface/type/import type 可用；enum、
   namespace、参数属性、decorator 禁用）。
2. **类型断言纪律**：`any` 目标 0，硬上限 10 处且必须出现在「宿主边界」
   （host 事件 payload、SDK 交互），每处注释理由；其余一律 `unknown` + 收窄。
   禁止 `as any`、禁止 `!` 滥用（非空断言只在有不变式注释处使用）。
3. **运行时校验保留**：lifecycle/machine/interactions 的入参 fail-fast
   （`missing queue` 之类）是既有行为，类型化不删运行时校验（类型是编译期
   事实，校验是运行时合同，两层并存是现状语义）。
4. **验证**：`npm test` 全量绿（1604/1603/1 基准，测试只改 import 路径，
   数量不降）；dist 产物被测试直接消费（发布形态即被测形态）。

## 5. 测试链

**选定：tests 保持 `.mjs`，import 改指 `dist/`；`npm test` = `npm run build && node --test …`。**

- 改写规则（机械）：`from '../src/X.mjs'` → `from '../dist/X.js'`；
  `new URL('../src/…')` 的**源码扫描类**测试（interactions-wire 的零 DSH
  import/console/timer 扫描、foundation-imports 的结构存在性断言）改读
  `.ts` 源文件——它们本来就是源码结构断言，读 dist 反而失义。
  foundation-profile 的 exports 断言更新为 dist 形态。
- 否决「tsx/ts-node 跑 .ts 测试」：node 22 原生 strip types 只支持 erasable
  语法**且要求 `.ts` 扩展名的 import 说明符**；NodeNext 约定（`.ts` 源里写
  `.js` 说明符）与之互斥，要兼容得开 `allowImportingTsExtensions +
  rewriteRelativeImportExtensions`——两套说明符规则互相打架，还引入运行时
  依赖。tsx/ts-node 则是新的 dev 依赖 + 新的转译语义面。全都不如「build
  一步」诚实：tsc 已是必经门禁，产物直测发布形态。
- 代价：开发迭代多一步 tsc（本仓库 ~7.6k 行，实测见 §7）；换来「测试跑的
  就是发布的东西」。
- `test:l4` 同样前置 `npm run build`（L4 经真实 dsh profile 按包名加载插件，
  解析走 package exports → dist）。
- backends/*/tests、tools/*/tests import 的是**各自** src（非根 src），零改动。

### 5.1 修订（2026-12-18）：测试链全面 TS 化，运行器统一 tsx

backend TS 化（`387b7a2` / `06a87d5`）之后，backend 测试已是 `.test.ts`：由 tsx 直接运行
源码、经根 tsconfig 类型检查。核心 / 验收 / L4 / tools 的测试仍是 `.mjs`、零类型检查——
两套策略并存，且 §5 否决 tsx 的前提（「新 dev 依赖 + 新转译语义面」）已不成立。
本修订把剩余测试全部迁为 TypeScript，§5 的「tests 保持 `.mjs`」自此作废。

| 决策点 | 选择 | 理由 |
| --- | --- | --- |
| 范围 | `tests/**`、`tools/fake-gateway/**` 全部 `.mjs → .ts`（含 helper 与 L4 的模型插件）；`scripts/*.mjs` 保持 JS | scripts 被 L4 以 `process.execPath` 不带 tsx 拉起，也被用户直接运行 |
| 运行器 | tsx 全统一：`test:core` / `test:backends` / `test:l4` 均 `node --import tsx/esm --test` | 与 backend 测试同一约定；Node 原生 strip-types 要求 `.ts` 说明符，与 NodeNext 的 `.js` 约定分叉 |
| 类型检查 | 根 `tsconfig.json` include 增 `tests/**`、`tools/*/src|tests/**`；`tsconfig.build.json` 排除 `tests`、`tools` | 测试只检查不编译，不进 dist |
| 类型来源 | 运行时值仍从 `dist/` 导入；类型 `import type … from '../../src/…js'` | 类型导入运行时被擦除；取源码树类型不依赖 dist 已构建，编辑器始终新鲜 |
| 反例测试 | 实参故意错型：上一行 `// @ts-expect-error 原因`（自过期）；整体假对象 / shim：`as unknown as T` + 一句注释；同一文件反复出现的「故意越出声明类型」（如队列不校验 marker 种类）收口为一个带单次 cast 的本地构造器 | 禁 `as any` / `@ts-ignore` / `@ts-nocheck`；运行时 fail-fast 校验与类型两层并存（§4.3） |
| 假对象 | 以 `src/host.ts` 等导出接口为基底（`FakeAgent extends Agent` + spy 字段、`Omit<Core,'inspect'> & {…}` 收窄 `unknown` 视图），只在交给 core 的接缝 cast 一次 | 检查的是假对象 ↔ 核心的一致性；假对象 ↔ 真实 DSH 仍由 L4 兜底 |
| 无类型 JS 脚本 | `scripts/setup-profile.mjs` 的使用面在 `tests/types/setup-profile.d.ts` 以通配 ambient 声明补齐 | 不开 allowJs（§2 已否决），不在 `scripts/` 旁放声明文件 |
| 源码扫描 | `foundation-imports` 的零 DSH import 扫描扩到 `tests/`、`tools/`（后改为「须声明」检查，见 §1.1） | `import type` 让类型级 DSH import 成为可能，纪律随之扩展 |

「测的就是发布的」性质：核心 / L4 测试的运行时值仍取自 `dist/`，但 tsx 进入加载链；纯 Node
加载 `dist` 的路径仍由 `prepublishOnly`（`npm test`）与 L4 覆盖。L4 的模型插件
（`tests/l4/model/plugin.ts`）由进程内启动的真实 DSH 经主线程 `import(url)` 加载，tsx 钩子
同样覆盖。子进程拉 `.ts`（fake-gateway 的 CLI 测试）须带解析为绝对路径的 `--import tsx/esm`
（同 backends/README §3 的既有约束）。

执行结果（2026-12-19 实测回填）：

- 改名 148 个 `.mjs → .ts`（tests 138 + tools 10），30 138 → 33 568 行；新增
  `tests/types/setup-profile.d.ts`。
- `tsc -p tsconfig.json`（strict，含全部测试）：**0 错误**。
- `npm test`：核心 + 验收 + tools **1153 / 1152 pass / 1 skipped**，backend **945 / 944 / 1**，
  与迁移前基线逐文件一致（148 个文件的 `test(` 数逐一相同；assert 无减少，+141 全部是为
  收窄类型新增的 `assert.ok` 不变量断言）。`npm run test:l4`：**125 / 124 / 1 fail**，唯一
  失败仍是环境原因（dsh-tui@latest 与本机 dsh 版本不兼容，插件管理器拒装），与迁移无关。
- 类型纪律：`@ts-expect-error` 51 处（全部带原因注释）、`as unknown as` 142 处（集中在
  render 测试只带 render 所读字段的块字面量、只实现部分成员的假 ctx / SDK shim）、
  非空断言约 115 处（紧邻断言保证，带注释）；`as any` / `: any` / `@ts-ignore` /
  `@ts-nocheck` / DSH import 均 **0**。

## 6. package.json 变更

```diff
- "main": "./src/index.mjs",
+ "main": "./dist/index.js",
  "exports": {
-   ".": "./src/index.mjs",
-   "./preset-patch": "./src/preset-patch.mjs",
+   ".": "./dist/index.js",
+   "./preset-patch": "./dist/preset-patch.js",
+   "./command-catalog": "./dist/input/command-catalog.js",
    "./package.json": "./package.json"
  },
  "files": [
-   "src",
+   "dist",
    "backends/*/src",
    …
  ],
  "scripts": {
+   "build": "tsc -p tsconfig.json",
-   "test": "node --test tests/*.test.mjs …",
+   "test": "npm run build && node --test tests/*.test.mjs …",
+   "prepublishOnly": "npm test"
  },
+ "devDependencies": { "typescript": "~5.9.0", "@types/node": "~22.0.0" }
```

engines `>=22` 不变；README 安装段不动（npm 用户视角无感：入口由 exports
解析，dist/backends 都在 files 里）。

## 7. 执行结果（2026-12-11 实测回填）

### 产物与验证

| 项 | 结果 |
| --- | --- |
| `tsc -p tsconfig.json`（strict + noEmit 检查） | **0 错误** |
| `npm test`（build 前置 + 全量） | **1604 tests / 1603 pass / 1 skipped / 0 fail**（与基线 ac9c889 完全一致，数量不降） |
| `npm run test:l4`（真实 dsh profile 按包名加载 → dist） | **25 / 25 pass** |
| build 耗用 | tsc emit ≈2–3s（44 文件 / 7.6k 行），npm test 总时长 ~2.5s + build |
| dist 冒烟 | `import('./dist/index.js')` → `apply/inject/name`；`COMMANDS` 20 条只读目录；`dist/backends.js` 的 `../backends/…` URL 解析正确 |

### 迁移规模与修复统计

- 迁移文件：**44 个 `src/**/*.mjs → .ts`**（git mv 保留 rename 历史）+ 新增 `src/host.ts`
  （宿主面类型之家）；合计 45 个 `.ts`。
- 首轮 `tsc --noEmit` 错误行数：**1001**（绝大多数是 strict 的 implicit-any /
  参数注解缺失，集中在 session/controller、interactions、presets、window、lifecycle）。
  逐文件定型后归零；无一条通过放宽 tsconfig 解决。
- 类型纪律实测（2026-12-12 ts-reviewer 复核修正）：
  - `: any` / `as any` / `any[]`：**0 处**（上限 10 未用满）。
  - 非空断言 `!`：**38 处**（初稿自报 4 处失实）：lifecycle dispatch 装配闭包
    10、interactions entry 视图 14、controller state.active 9、其余散布。
    全部 erasable、不变式成立（dispatch 仅在装配完成后运行；question entry
    构造必带 questions/answers），运行时零差异。
  - `as unknown as T` 断言：**14 处**（初稿自报 43 处，系把全部局部视图 cast
    一并计入），其中约 8 处位于内部接口的 typeof 鸭子校验
    （lifecycle assertModules/assertRuntimePieces、machine depView），其余在
    宿主边界（ctx 读取/preset registry/持久化端口）。每处与 `.mjs` 版同信任
    级别——类型化未新增或删除任何运行时校验。
- 行为零变化机制复核：erasable-only 语法（无 enum/namespace/参数属性）；
  `verbatimModuleSyntax` 保证 import 图与 `.mjs` 一致；语义注记：
  `queue.next()` 的 `events.shift()` 从「先 length 判断再 shift」改为
  「shift 后 undefined 判断」——空数组时 `shift()` 本就返回 undefined，行为
  等价（此改法是 strict 下消除 `possibly undefined` 的最短路径）。
  MruStore/PrefsStore 的无初始化器字段声明曾 emit 为真实 class field
  （useDefineForClassFields），已加 `declare` 修饰符恢复零 emit（行为本就
  等价：构造器立即覆写、无继承）。

### 配套改动（非 src/）

- `tests/`：42 个文件 import 说明符 `../src/X.mjs → ../dist/X.js`；3 个
  源码扫描类测试（foundation-imports / foundation-profile / interactions-wire）
  改读 `.ts` 源或断言 dist 形态；`foundation-imports` 的 `walk()` 增补
  `.ts` 扩展名。测试逻辑零改动。
- `scripts/sync-presets.mjs`：输出路径 `definitions.mjs → definitions.ts`
  （生成器产物保持 TS 源形态，否则再运行会写回 `.mjs` 与 include 失配）。
- `.gitignore` 增 `dist/`（构建产物不入库；发布由 `prepublishOnly` 构建）。
- backends/、tools/：**零改动**（grep 验证其不 import 根 src；唯一历史引用
  是各 backend 文档里的旧 port 叙述，见 findings）。

### 遗留与候选（详见根 findings.md 追加条目）

- backend-contract.md §3 示例路径过时（`../../../src/input/command-catalog.mjs`
  → `@deepseek-harness-imi/dsh-imi/command-catalog`），本波不改 docs/design。
  **已解决**：§3 已更新为「最终形态（已冻结）」。
- 11 个 backend 的命令目录消费尚未发生（合同能力保留）；首个消费者出现时
  按子路径导出接入。
- `noUncheckedIndexedAccess` / `exactOptionalPropertyTypes` 未启用（设计
  决策，见 §1.1），可作为后续收紧项。
