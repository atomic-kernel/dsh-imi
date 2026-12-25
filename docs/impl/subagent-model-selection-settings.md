# 兼容 DSH ≤ 0.2.1 线：`workingDirectory` 改可选访问 + 按 preset 声明的需要补挂 `subagent-model-selection-settings`（实现设计）

> 状态：**已实现**（2026-12-25 lead 审核通过，按四条审核意见修订后实现：补挂条件加「有 preset 声明需要该服务」；
> 「需要但宿主未提供」时补一条 warn；L4 只加开关与 `rows()`；版本下限只写实测过的版本。实测结果见 §4）。
> 纪律：零 DSH import（loader / effect / get 全部经 ctx）；bundle 层 `cordis.patch.yml` 不写任何相关字段（已拍板）；
> 不判断 DSH 版本号，只做运行时探测（AGENTS.md 第 4 条）。
> 引用约定：`DSH@<tag>:<路径>:<行号>` 是 /tmp/deepseek-harness 对应 tag 的源码（当前 checkout 为 dsh-v0.4.0-alpha.1，
> 老版本经 `git show`）；`TUI:<路径>:<行号>` 是 dsh-TUI v0.21.3；「事实 n」指任务书给出的已实测事实。
> 本文新增的实测是 §3.2 的注册时机、§3.3 的 loader 行形状、§3.5 的探针与 §4 的验证结果。

## 1. 问题与根因

DSH ≤ 0.2.1 线上有两个互相独立的堵点，正是 README 原口径「DSH < 0.2.2-alpha.3 完全无法运行」的两个成因：

| 现象 | 根因 | 依据 |
|---|---|---|
| 插件不加载：`dsh-imi: pending (waiting for service: workingDirectory)` | `src/index.ts` 的 `inject` 把 `workingDirectory` 列为必需，而该服务自 dsh-v0.2.1-alpha.2 才由 dsh-base 的 working-directory 行提供 | 事实 1 |
| 插件能加载，但每条消息回「[INFO] 消息已丢弃。」 | 会话创建 → setup 钩子 `ctx.agentPresets.mount(agentCtx, 'standard')` → registry 审计 preset 行。老版 standard / ptc / cordis 声明的 `tool-subagent` 行配了 `modelSelectionSettings: true`，它的 apply 在 `ctx.get('subagentModelSelection')` 为 undefined 时抛错，审计把失败行上抛（`agent-preset/invalid`） | 事实 2、6；`DSH@dsh-v0.2.0-rc.1:packages/bundle/web-app/presets/standard.patch.yml:90-95`、`packages/subagent/tool-subagent/src/index.ts:608-619`、`packages/preset/agent-preset-registry/src/mount.ts:203,266` |

`subagentModelSelection` 的提供方是模块 `@deepseek-ai/dsh-tool-subagent/model-selection-settings`
（`DSH@dsh-v0.4.0-alpha.1:packages/subagent/tool-subagent/src/model-selection-settings.ts:42,73`；三份已装版本里都有
`lib/model-selection-settings.js`）。web-app bundle 挂了这一行（`DSH@dsh-v0.4.0-alpha.1:packages/bundle/web-app/cordis.patch.yml:63-64`，
id `subagent-model-selection-settings`），dsh-base 不挂。`dsh plugin add` 新建的 profile 默认只有 dsh-base
（0.4.0-alpha.1 安装内 `@deepseek-ai/dsh-official-bundles/lib/index.js:35`、`packages/boot/plugin-manager/src/operations.ts:602-607`），
所以 dsh-imi 的 profile 里没有它。dsh-v0.2.2-rc.5 的声明里已没有该配置键（事实 2；`git grep` 复核；0.4.0-alpha.1 起改名为 `modelSelection`），审计不再需要这个服务。

## 2. 改动 1：`workingDirectory` 退出 `inject`

- **改哪里**：`src/index.ts` 的 `inject` 删掉 `'workingDirectory'`；同处注释改成「除 `workingDirectory`（可选访问）外全部 required」；
  `src/host.ts` 的「inject 声明的 13 个服务」改成 12 个，另加可选访问的 `workingDirectory`。类型不动（`HostContext.workingDirectory?` 本就是可选）。
- **为什么安全**：仅有两处消费（`src/session/controller.ts` 的 `displayCwd()` 与会话恢复处的 `targetCwd`），都在
  `header.cwd ?? ctx.workingDirectory?.get?.(session) ?? state.cwd` 回退链里，服务缺席就走回退（事实 1：0.2.0-rc.1 上是 undefined，
  0.2.1-rc.5 与 0.4.0-alpha.1 上存在）。
- **测试**：`tests/foundation-imports.test.ts` 的 `REQUIRED_INJECT` 同步删一项，否则该用例失败。测试里的 fake 宿主仍可提供它（可选成员），不必改。

## 3. 改动 2：preset 声明需要、且宿主没有官方行时，由 dsh-imi 运行时补挂

```text
presets.init()（lifecycle：presets → cua → session → interactions → input）
  └─ 对每个官方声明：读宿主安装里的 yml，套用 preset-patch
       ├─ 需要判断：声明里有 name === '@deepseek-ai/dsh-tool-subagent' 的行，
       │            且 config.modelSelectionSettings === true（分组行递归看）
       ├─ 需要、且还没补挂过 → mountSubagentModelSelectionRow()      ← 必须在注册之前
       └─ registry.register(declaration)

mountSubagentModelSelectionRow()
  ├─ 官方行在（被禁用的也算在）→ 什么都不做；官方行被禁用 → warn
  └─ 官方行不在 → rowId = await ctx.loader.create({ id: 'dsh-imi-subagent-model-selection-settings',
        │                                    name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings' })   ← loader 根树（内存树）
        ├─ ctx.effect(() => unmount)                          ← 行与 dsh-imi 插件同寿
        └─ ctx.get('subagentModelSelection') 仍是 undefined → warn + unmount（不留死行）
```

### 3.1 放哪里、导出什么

新模块 **`src/presets/host-rows.ts`**，导出行常量（官方 id、模块名、dsh-imi 行 id；测试据此断言）、纯函数
`needsSubagentModelSelection(plugins)`（§3.3 的遍历）和 `mountSubagentModelSelectionRow({ ctx, logger })`（§3.3–3.6 的补挂）。
调用方是 `createPresetController().init()` 的注册循环：先判断、按需补挂，再 `registry.register(declaration)`（`src/presets/index.ts`）。

与审核前设计的差别：它不是 lifecycle 里的独立一步，也不新增模块工厂。原因有两点：条件 (b) 要看的数据是 dsh-imi 自己注册的声明，
只在 presets 控制器里有；补挂又必须先于注册（§3.2）。`src/host.ts` 不用加类型：`LoaderEntry.options.id/name` 与
`LoaderService.entries/create/remove` 已声明；`ctx.get` 与 `src/cua.ts` 的 `/cua` 实现同法做局部收窄。

被否：写进 `cordis.patch.yml`（无条件一行，或照 `dsh-imi-cordis-host-runner` 用 `!!js` 条件 `disabled`）。用户已否决：声明会常驻 bundle 层。

### 3.2 时机：必须早于注册第一个需要它的声明

- 老版 registry 的 `register()` 会**立即挂载**声明（"Register and eagerly load a definition"，
  `DSH@dsh-v0.2.0-rc.1:packages/preset/agent-preset-registry/src/index.ts:76-117`）。行在 apply 里读不到服务就失败，而且「挂载失败即终态」，
  不会因为服务后来出现而重试（同文件 `diagnostic` 的注释：只有还在等 inject 的行才会在 Host 树稳定后被重新审计）。
  所以宿主行必须在 `register()` 之前到位。
- 实现时的实测印证了这一点：最初把补挂放在注册循环之后，0.2.0-rc.1 / 0.2.1-rc.5 上行虽然建成了，会话仍然回「消息已丢弃」；
  挪到注册之前后聊天全链路通（§4）。
- 这也自然满足「早于首个会话」：lifecycle 在 `session.init()` 与 backend 启动之前 `await presets.init()`，`session.init()` 本身不建 agent，
  首个会话在首条入站消息时才创建。

### 3.3 判定：两个条件同时成立才补挂

**(a) 宿主里没有官方行。**

```ts
const official = [...ctx.loader.entries()].find(entry =>
  entry.options?.id === OFFICIAL_ROW.id && entry.options?.name === OFFICIAL_ROW.name)
```

- `ctx.loader.entries()` 递归产出根树和各子树的行（`DSH@dsh-v0.4.0-alpha.1:vendor/loader/src/config/tree.ts:101-107`），bundle 层的行也在其中，
  完整 id 形如 `include:<id>`。所以比 `options.id`（树内 id）和 `options.name`（模块名），不比 `entry.id`（前缀取决于所在的树）。
  这与 `TUI:src/dsh-adapter/model-selection-settings.ts:10` 的 `isOfficial` 是同一个谓词。
- 不会读到半截：profile 的各层（bundle 层 + 用户 patch）由 `applyPatches` 合成**同一棵 include 树**，dsh-imi 自己也是这棵树里的行。
  `root.update(tree)` 用 `Promise.all(ids.map(create))` 建行，每个 `create` 在第一个 await 之前就把条目和最终 options 写进 `store`
  （`vendor/loader/src/config/group.ts:26-37,86-104`、`vendor/include/src/index.ts:664-680`；dsh-v0.2.0-rc.1 同形）。
- **disabled 的官方行算「在」，dsh-imi 不动。** `get disabled()` 沿祖先链求值（`vendor/loader/src/config/entry.ts:93-102`；`!!js` 每次读取时求值，
  `:108-112`）；`refresh()` 对 disabled 行直接返回、不初始化（`:131-135`）；`update()` 发现 disabled 就卸掉它的 fiber 并返回（`:150-153`）；
  fiber 只在 `_init()` 里创建（`:263-276`）。也就是说 disabled 的行不提供服务，老版 DSH 上照样会挂载失败。尽管如此仍然不动：「声明了但关掉」
  是 profile 的明确决定，dsh-imi 只在**完全没有**这一行时补位；这种情况改由 §3.5 的 warn 提示。dsh-TUI 的 `isOfficial` 同样不看 disabled，
  但使用处按官方 fiber 是否在运行来决定（`TUI:src/dsh-adapter/model-selection-settings.ts:48-54`），官方行被禁用时它仍挂自己的行；
  本仓库 bundle 层的 `dsh-imi-cordis-host-runner` 用的是 `!entry.disabled`。这两者都是自身功能**每个版本**都需要的常驻行，
  而本行只是老版本的兼容补位，所以有意不同。

**(b) dsh-imi 即将注册的声明里，有 `name === '@deepseek-ai/dsh-tool-subagent'` 的行，且其 `config.modelSelectionSettings === true`（严格相等）。**

实测的形状（L4 同款 profile，base + dsh-imi；用 `tests/l4/profile.ts` + `boot.ts` 启动后遍历 `ctx.get('loader').entries()`）：

| DSH | loader 行数 | `name === '@deepseek-ai/dsh-agent-preset'` 的行 | 带 `tool-subagent` 字样的行 |
|---|---|---|---|
| 0.2.0-rc.1 | 100 | 没有 | 只有 dsh-base 的根行 `include:tool-subagent`、`include:tool-subagent-fork`、`include:tool-subagent-control`（均被 dsh-imi 的 bundle patch 禁用），不是 preset 行 |
| 0.4.0-alpha.1 | 114 | 没有 | 同上 |

也就是说 **preset 声明不在 loader 里**：它们是宿主安装内的 `@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`，由 dsh-imi 的 presets 控制器读取后
`registry.register(definition)`。声明的形状（`DSH@dsh-v0.2.0-rc.1:packages/bundle/web-app/presets/standard.patch.yml:4-9,88-96`）：
`{ id: 'preset-standard', name: '@deepseek-ai/dsh-agent-preset', config: { id, order, plugins: [...] } }`；`tool-subagent` 行在 `delegation`
分组行（`group: true`，`config` 是数组）之内，`config.modelSelectionSettings: true`。

所以 (b) 只看 dsh-imi 在本次 init 里注册的声明：对套用 preset-patch 之后的 `definition.plugins` 调用 `needsSubagentModelSelection(plugins)`，
profile 用 preset-patch 把这一行改成 `false` 时就算不需要。

不看 loader 里 profile 自己声明的 preset 行（`name === '@deepseek-ai/dsh-agent-preset'`）：实测的 dsh-imi profile 里没有这种行；
即使有，它们在启动时就被各自的行立即 `register` 并挂载（§3.2），早于 dsh-imi 能做任何事，事后补挂救不了它们。

遍历递归进 `group === true` 且 `config` 是数组的分组行（与 `applyRowPatches` 同法），只认 `config.modelSelectionSettings === true`；
0.4.0 起该键已改名为 `modelSelection`，不会命中。读不出或形状不符一律按「不需要」；遍历对任意输入都不抛错。

### 3.4 行 id 与 config

- **id 用 `dsh-imi-subagent-model-selection-settings`**（dsh-imi 作用域前缀）。dsh-TUI 同法（`dsh-tui-subagent-model-selection-settings`，
  `TUI:cordis.patch.yml:289-290`），本仓库 bundle 层的 `dsh-imi-cordis-host-runner` 也同法。不用官方 id：官方 id 属于 web 层，同一个 id 出现两次时
  loader 的短 id 解析会落到根树上的行（`tree.ts:142-153`），宿主 config editor 也按 id 唯一性剔除行（`src/host.ts` 的 `ConfigEditorService` 注释）。
- **不给 `config`**。官方行自己也没有 config，服务默认 `enabled: false`、`allowedModels: []`
  （`model-selection-settings.ts:34-39`）。dsh-imi 不读也不写这个服务。

### 3.5 失败处理

`mountSubagentModelSelectionRow` 永不抛出，不阻塞 dsh-imi 启动。它只在 (b) 成立时被调用，所以每一种「没补上」都意味着老版 DSH 的会话可能创建不了，
统一 warn「preset 声明需要 subagentModelSelection 服务但宿主未提供，会话可能无法创建」，并在括号里写明原因：

| 情形 | 处理 |
|---|---|
| 官方行在，未禁用 | 不动，不 warn（见下） |
| 官方行在，被禁用 | 不动；warn（官方行已禁用） |
| 官方行不在，loader 缺 `entries/create/remove` 或 ctx 缺 `effect` | warn（宿主不能在运行时挂载该行） |
| 官方行不在，`loader.create()` 抛错（行选项非法等 loader 侧错误，`tree.ts:165-166`） | warn 并附原因；行若已登记则收回 |
| 官方行不在，`create()` 正常返回但服务没出现（模块导入失败、apply 失败） | warn（挂上的行未生效），收回这一行 |

官方行在且未禁用时不查服务，是因为同一棵 include 树里的兄弟行各自异步导入，dsh-imi init 时官方行的 fiber 可能还没激活，这时查服务会误报；
只对确定的事实（行被禁用）warn。

最后一行的检查不能省，只靠 try/catch 不够。探针（裸 `Context` + `ctx.plugin(Loader)`，baseUrl 指向三份安装各跑一次；不是完整的 profile 启动）结果：

- 三份安装上 `loader.create({ id, name })` 都成功；`await` 返回时该行的 fiber 已是 ACTIVE，`ctx.get('subagentModelSelection')` 立即可得；
  `loader.remove(id)` 之后服务撤回。根树按 loader 的 baseUrl 解析宿主包这条路径成立（`tree.ts:243-245`）。
  根树上的行对 preset 子树可见：§4 中老版 DSH 的默认 profile 用例靠的就是它。
- 模块名不存在，或服务已被别的 fiber 提供：`create()` **都正常 resolve、不抛错**，宿主自己记 error 日志，这一行分别停在「没有 fiber」和 FAILED。
  原因是 `Entry.init()` 吞掉了 fiber 的失败（`entry.ts:257`），而重复提供者的报错发生在 `reflect.provide` 内部（`vendor/cordis/src/reflect.ts:342-344`）。
  所以 `create` 之后要看一眼 `ctx.get('subagentModelSelection')`，仍是 undefined 就按没挂上处理，并把这行收回。

不做版本判断，不重试：新版 DSH 的声明不满足 (b)，根本走不到这里。

### 3.6 清理

照 `src/cua.ts` 的做法：`create` 成功后立刻 `ctx.effect(() => unmount)`；`unmount` 里 `ctx.loader.remove(rowId)`（try/catch + warn），
并把 rowId 置空以保证幂等。行在 loader 根树上：纯内存，不落盘、不写 profile（`vendor/loader/src/index.ts:200-202`），随 dsh-imi 的 fiber 卸载。

### 3.7 本方案做不到的事

1. **「需要」只认老版声明的键名 `modelSelectionSettings`。** 好处是新版 DSH 上不再留任何痕迹：0.4.0 的声明没有这个键，默认 profile 不会建行
   （§4 有实测用例）。代价是，将来如果某个版本的声明用别的键要求同一个服务，dsh-imi 认不出来，表现是宿主自己的审计报错，与本次修复之前相同。
2. **只在 init 时判一次。** 运行期才出现的官方行（profile patch 热加载补上这一行，或事后加装 web 层）不会被识别，dsh-imi 的行不会撤回。
   晚来的官方行会因为服务重复注册而启动失败：宿主记一条 error，服务仍由 dsh-imi 的行提供，功能不受影响，重启后恢复。
   dsh-TUI 用三个事件监听做了动态让位（`TUI:src/dsh-adapter/model-selection-settings.ts:56-66`），这里不移植。
3. **只管 dsh-imi 自己注册的声明。** profile 用别的 id 声明同一个模块时，dsh-imi 仍会建自己的行，结果同上一条：自己的行启动失败，宿主记一条 error。
   profile 自己声明的 preset 行如果需要这个服务，在启动时就已经挂载失败了，dsh-imi 救不了它。
4. **补挂的行不可配置。** 它是内存树上的行，宿主 config editor 拒绝编辑（[cua](cua.md) §3 第 1 条）。老版 DSH 想开启子 agent 的模型选择时，
   在 profile 的 `cordis.patch.yml` 里声明官方行即可：这时 dsh-imi 不再补位，配置归 profile。
5. **定位**：这一行确实与 IM 无关，但它只在老版 preset 声明确实需要、而宿主又没有官方行时才出现，属于兼容补位，不是 dsh-imi 自带的功能；
   性质与 cua 的运行时行相同（dsh-imi 的 profile 是它自己的宿主组成，让官方名册在这套组成里挂得起来属于分内的事）。
   设置本身保持默认关闭，dsh-imi 不读不写。

## 4. 验证与实测结果

**单测**（`npm run test:core`：实现后 1219 个全过；`npm run build` 与 `npm run typecheck:test` 通过）：

- `tests/preset-host-rows.test.ts`（新）：`needsSubagentModelSelection` 按实测形状（分组行里的 `tool-subagent`）识别；`'true'`、`1`、
  改名后的 `modelSelection`、缺 config、非数组都算不需要；空行、null 行不抛错。`mountSubagentModelSelectionRow` 用 `tests/cua.test.ts`
  同款的 fake loader：官方行缺席时恰建一行（选项只有 `{ id, name }`）、登记一个 effect、执行 effect 只移除这一个 id、没有 warn；
  官方行在（未禁用 / 被禁用）时不建行，被禁用时有一条「会话可能无法创建」的 warn；id 相同但模块名不同、或模块名相同但 id 不同都按缺席处理；
  loader 缺 API、ctx 缺 effect、`entries()` 抛错、`create` 抛错、`create` 成功但服务缺席：各一条 warn，且没有残留的 dsh-imi 行。
- `tests/presets.test.ts`：注册的声明带该行时，**每一次 `register` 之前行都已存在**且只补挂一次；改名后的 `modelSelection` 不补挂；
  preset-patch 把该行改成 `false` 时不补挂。
- `tests/foundation-imports.test.ts`：`REQUIRED_INJECT` 去掉 `workingDirectory`。`tests/foundation-profile.test.ts`：断言 `cordis.patch.yml`
  不含 `subagent-model-selection-settings`，钉住「bundle 层不写」。

**真实宿主**（`DSH_INSTALL_DIR` + PATH 前缀，直接用已有的三份安装）。`tests/l4/host-rows.test.ts`（新）通过 harness 新增的开关
`ProfileOptions.officialModelSelectionRow`（为真时在测试 profile 的 `cordis.patch.yml` 里追加官方行）和只读的 `rows()`（取自
`ctx.get('loader').entries()` 的 `options.id`、`options.name`、`disabled`）断言；按 DSH 版本门分开跑，未实测的版本 skip 并写明原因：

| 用例 | DSH | 预期 = 实测 |
|---|---|---|
| 默认 profile | 0.2.0-rc.1、0.2.1-rc.5 | `name` 为该模块的行恰一行，id 是 `dsh-imi-subagent-model-selection-settings`；聊天通，没有「消息已丢弃」 |
| 默认 profile | 0.4.0-alpha.1 | **不存在** `name` 为该模块的行；聊天通 |
| 打开开关 | 三个版本 | 该模块的行恰一行，id 是官方 id，没有 dsh-imi 前缀的行；聊天通 |

L4 全量（含上面的用例与 `smoke`）：

| DSH | 结果 | 失败项 |
|---|---|---|
| 0.4.0-alpha.1 | 134 个：132 过，1 跳过（版本门），1 失败 | `preset-patch-parity`：它从 registry 安装 `dsh-tui@latest`，被 dsh 0.4.0-alpha.1 的兼容门拒绝，属于测试基建问题 |
| 0.2.0-rc.1 | 134 个：124 过，1 跳过，9 失败 | 与事实 3 列的 9 个相同：5 个分叉版本门、1 个 parity 基建、3 个已知的版本差异（`/status` 的 model 显示 `--`、后台任务完成通知 0 行、write→read→edit 报 `FS_NOT_OBSERVED`） |
| 0.2.1-rc.5 | 134 个：125 过，1 跳过，8 失败 | 同上，但没有 parity 那一项 |

三个版本上都没有新增失败。改动前 0.2.0-rc.1 的启动日志是 `dsh-imi: pending (waiting for service: workingDirectory)`，改动后插件加载、聊天通。
版本下限只按这些实测结果改写 README；0.2.1-alpha.2、0.2.2-alpha.3 等未重测的版本不写成已支持。

## 5. 影响面清单（实际改动）

| 文件 | 内容 |
|---|---|
| `src/index.ts` | `inject` 删 `'workingDirectory'`；注释改成与事实一致 |
| `src/host.ts` | 仅注释：「13 个服务」改成 12 个，另加可选的 `workingDirectory` |
| `src/presets/host-rows.ts`（新） | 行常量、`needsSubagentModelSelection`、`mountSubagentModelSelectionRow` |
| `src/presets/index.ts` | `init()` 的注册循环：注册前判断并按需补挂 |
| `cordis.patch.yml` | **不改**（已拍板；由 `tests/foundation-profile.test.ts` 的断言钉住） |
| `src/lifecycle.ts`、`src/session/controller.ts`、`src/cua.ts`、`package.json` | 不改 |
| `tests/preset-host-rows.test.ts`（新）、`tests/presets.test.ts`、`tests/foundation-imports.test.ts`、`tests/foundation-profile.test.ts` | §4 的单测 |
| `tests/l4/profile.ts`、`tests/l4/harness.ts` | 开关与 `rows()`；harness 没有其它改动 |
| `tests/l4/host-rows.test.ts`（新）、`tests/l4/README.md` | §4 的真实宿主用例与文件清单 |
| `README.md`、`README.en.md` | 环境段的版本下限句：只列实测过的版本点，并说明这一行的按需补挂 |
| `CHANGELOG.md` | `[未发布]` 的「修复」加一条 |
| `docs/design/architecture.md` §4 | 「Agent preset 的实现边界」加一段：老版声明需要而宿主没有官方行时，注册前按需补挂 |
| `docs/requirements/agent-presets.md`、`docs/impl/cua.md`、`docs/research/*` | 不改：需求不变，这一行是实现细节 |
