# dsh-tui Agent preset 研究名册、preset-patch 与 `/preset`

> 研究记录，基于 dsh-tui 0.21.3 / DSH 0.3.0-rc.2。路径缩写见 [README](README.md)。
> 本文 2026-12-13 新写：0.20.2 的 `lib/types/*.js` 已不在盘上，**没有 0.20.2 行号可对照**；文中行号全部对应 0.21.3 的
> bundle chunk。chunk 文件名是 hash、每个版本都会变，所以每节另附「稳定定位锚」（函数名 / 字面量，`grep` 即可重新定位）。
> `lib/types/preset-patch.d.ts` 是公开类型面，仍在。
> 本文只记录 dsh-tui / DSH 事实，不是 dsh-imi 的需求或设计；dsh-imi 的取舍见
> [Agent presets 与 `/preset`](../requirements/agent-presets.md) 和 [架构 §4](../design/architecture.md)。
> **2026-12-14 起本文同时是 dsh-imi preset 运行时读取实现的直接依据**（§8：逐函数移植清单 + 有意偏差）。

## 0. 一句话

dsh-tui **自己注册**官方 preset 名册（运行时解析 `@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`）、**自己实现**
preset-patch 行（按 row id 整体替换 preset 内某一行的 `config`）、**自己实现** `/preset`（选择器 / `<id>` / `status`）。
三者的落点是宿主服务 `agentPresets`（`@deepseek-ai/dsh-agent-preset-registry`）：`register` / `resolve` / `recompose` /
`mount` / 记录与锁定都在该服务里，dsh-tui 只做名册来源、行配置改写和命令交互。

## 1. 名册

`TUI/lib/bundle/chunks/chunk-IGTC5ICZ.js`（源文件 `src/dsh-adapter/bundled-presets.ts`，边界注释 `:4063`）：

```js
var UPSTREAM_PRESET_IDS = ["standard", "ptc", "minimal", "cordis"];                     // :4069
var BUNDLED_PRESET_IDS = new Set([...UPSTREAM_PRESET_IDS, "liangshen"]);                // :4070
function canonicalBundledId(id) {                                                       // :4078
  if (id === void 0) return void 0;
  if (id === "code") return "ptc";   // 旧名别名
  return BUNDLED_PRESET_IDS.has(id) ? id : void 0;
}
```

- 上游四个 id **硬编码**；`liangshen` 是 dsh-tui 自带的 packaged preset（`src/dsh-adapter/packaged-presets.ts` `:3976`，
  `packagedPresetRoot()` `:4002`），guide 标为「已弃用，0.22.0 移除」。
- **`chat` 不在名册**：DSH 0.3.0-rc.2 的 `dsh-web-app/presets/` 有 `chat.patch.yml`（`order: 2`，4 个插件），dsh-tui 不注册它。
- guide：`TUI/guide/dsh-tui-guide/user-guide.md:378,480,691`（`/preset <id>` / `status`；可选项；「已开始的会话不可切换」；
  持久化 `~/.dsh-tui/agent-preset.json`）。

稳定定位锚：`UPSTREAM_PRESET_IDS`、`canonicalBundledId`、`BUNDLED_PRESET_IDS`。

## 2. 声明来源与注册（`bundled-presets.ts`）

### 2.1 读取一份上游声明

`readPresetPatch(path)` `:4096-4105`：用 `yaml` 包解析，`!!js` 标量经 `customTags` 解析成 `{ __jsExpr: "<源码>" }`（**不求值**）；
形状校验：顶层恰一条 `insert[0]`，`name === "@deepseek-ai/dsh-agent-preset"`、`config.id` 为字符串、`config.plugins` 为数组，
否则 `throw "dsh-tui: invalid upstream preset declaration: <path>"`。

### 2.2 `registerBundledPresets(ctx, options)` `:4141-4241`

1. `agentPresets` 未就绪 → `ctx.inject(["agentPresets"], …)` 等就绪再注册，返回 `false`（`:4145-4149`）。
   `declarativePresets(ctx)` `:4092-4095` 鸭子检查：服务对象带 `register` 函数才算有名册。
2. **已声明集合**：遍历 `loader.entries()`，`name === "@deepseek-ai/dsh-agent-preset"` 且未 `disabled` 的行取 `config.id`（`:4154-4160`）；
   这些 id 不再由 dsh-tui 重复注册（`allIds = [...UPSTREAM_PRESET_IDS, "liangshen"].filter(!declared.has)` `:4183`）。
3. `registerOne(id)` `:4163-4182`：
   - `liangshen`：读 packaged 目录的 `preset.yml` 元数据，注册一个 `@deepseek-ai/cordis-plugin-include` 行，
     把该 preset 的 preset-patch 以 `{ id: rowId, config }` 形式转交给 include 的 `patches`；
   - 其它：`createRequire(ctx.baseUrl).resolve("@deepseek-ai/dsh-web-app/presets/<id>.patch.yml")`，
     **`ctx.extend({ baseUrl: pathToFileURL(path).href })`**，再 `register(patchDefinition(ctx, readPresetPatch(path), patches.get(id)))`。
4. `deferRest !== true`：逐个注册并 `ctx.effect(() => dispose)`；否则先注册 `priorityId`，其余**后台并行**注册，单个失败只
   `warn "background registration of bundled preset … failed"`（`:4184-4233`）。
5. 未知 preset 的 preset-patch 行：`warn "preset-patch row names a preset dsh-tui does not register"`（`:4235-4239`）。

**`baseUrl` 为什么是关键**：`standard` / `ptc` 的 `skill-filesystem` 行里 `customSkillDirs` 是
`__jsExpr`（`createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')`），由 Cordis loader 在行的
`baseUrl` 下求值；`baseUrl` 指向 DSH 安装内的 yml 文件，表达式才能解析到安装里的包。

稳定定位锚：`readPresetPatch`、`registerBundledPresets`、`invalid upstream preset declaration`。

### 2.3 yml 解析入口的部署形态（2026-12-14 实测补充）

- dsh-tui 0.21.3 的 `@deepseek-ai/dsh-web-app` 是 **optional peerDependency**（值是逐版本枚举的多版本
  range，覆盖 0.1.x 至 0.3.0-rc.2）+ devDependency；`dependencies` 里只有 `yaml`。
- **并排安装**（`npm install` 把 dsh 与 dsh-tui 装进同一 node_modules，官方 `npm i -g` 两包同装的形态）：
  实测从 dsh-tui 包位置可以 resolve 到兄弟树里 dsh 的 `dsh-web-app/presets/*.patch.yml`——官方安装指引
  要求两个包并排安装，解析入口即依赖这一形态。
- **纯 profile 树形态**（`dsh plugin add` 装进 profile；profile pnpm `autoInstallPeers: false`，optional
  peer 不安装）：实测 profile 树内没有 `dsh-web-app`，从 profile 目录与插件目录都 resolve 不到
  （MODULE_NOT_FOUND）。
  - **2026-12-19 修正**：此结论与宿主的解析拦截矛盾（[profile 解析](dsh-profile-resolution.md)）——rc.4 实测
    `dsh-web-app` 是 `@deepseek-ai/dsh` 的直接依赖，按机制应可从 profile 树内解析；当时实测很可能是在
    dsh 进程外用裸 node 做的。待在 dsh 进程内复测后改写本条。

## 3. preset-patch 行

模块 `src/preset-patch.ts` → `TUI/lib/bundle/chunks/chunk-L2ZXGI7N.js:1-3`：

```js
var name = "dsh-tui-preset-patch";
var PRESET_PATCH_MODULE = "@deepseek-harness-tui/dsh-tui/preset-patch";
// apply() 空操作：行本身不做事，只承载配置
```

类型面 `TUI/lib/types/preset-patch.d.ts`：`PresetPatchConfig { preset: string; config: Record<string, unknown> }`，
注释写明「Rows inside a preset live in its own realm, out of reach of an id-targeted cordis patch; a row naming this
module replaces their `config` by id instead」。

读取 `presetPatches(ctx, loader)` `:4107-4121`：

- `entry.options.name !== PRESET_PATCH_MODULE || entry.disabled` → 跳过。**模块名精确匹配单一常量**，不接受别名；
- `config.preset` 非字符串，或 `config.config` 不是非数组对象 → `warn "ignoring a preset-patch row without `preset` and a `config` map"`，跳过；
- 产物 `Map<preset, Map<rowId, config>>`：同一 preset 的多行按 row id 叠加，**后出现的行覆盖先出现的**。

应用 `withRowConfigs(rows, configs, matched)` `:4122-4131`：`row.id` 命中 → `{ ...row, config: configs.get(row.id) }`
（**整体替换，不深合并**）；`row.group === true && Array.isArray(row.config)` → 递归进 group。
`patchDefinition(ctx, definition, configs)` `:4132-4140`：未命中的 row id → `warn "preset-patch row "<id>" not found in preset "<preset>""`。

- 只在注册时应用一次：已开始的会话保留启动时的组成；改 profile 需重载。
- 只改 `config`；`disabled`、`name`、`isolate` 等字段不可由 preset-patch 触达。
- guide：`TUI/guide/dsh-tui-guide/plugins.md:49-51`（「preset 内的行（实验性，接缝七）」）。

稳定定位锚：`PRESET_PATCH_MODULE`、`presetPatches`、`withRowConfigs`、`patchDefinition`。

## 4. `/preset` 命令

命令处理 `TUI/lib/bundle/dsh-adapter/plugin.js:21892-21931`（`case "preset"`）：

```js
const parts = rawInput.trim().split(/\s+/).filter(Boolean);
if (parts[0] === "status") { /* 本地文本：当前 preset + 提示 */ }
else if (parts.length > 0) { void channel.switchPreset(parts[0]); }
else { /* 打开选择器 overlay，channel.listPresets()；空名册 → notify "preset-roster-unmounted" */ }
```

- `/preset status` 文案（`:21896-21905`，i18n 在 `chunks/chunk-ZGRUS63J.js:485-490`）：
  `preset-current`「当前 preset  {{name}}」（名册未挂载时 `preset-roster-missing`「（未挂载名册）」）、
  `preset-switch-hint`「切换        /preset（选择器）或 /preset <id>」、
  `preset-persist-hint`「持久化      ~/.dsh-tui/agent-preset.json（重启后仍生效；cordis.yml preset 优先）」、
  `preset-lock-hint`「锁定规则    已开始的会话不可切换（官方 blank-only 规则）」；目标已弃用时另加一条弃用提示。
- 无参打开的是**选择器 overlay**（dsh-imi 没有 overlay，这一点映射不了）。
- `/` 补全：`plugin.js:3150`（`path[0] === "preset"` 时预热选项）。
- 适配器面：`channel.listPresets()` / `channel.switchPreset(id)`（就绪实现 `plugin.js:1667-1668`，未就绪 `:1772-1773` 拒绝）。

稳定定位锚：`case "preset"`、`"preset-switch-hint"`、`preset-roster-unmounted`。

## 5. `switchPreset`（`chunks/extensions-5IXX4WWY.js:4303-4380`）

按顺序判定，命中即返回：

| # | 条件 | 结果（i18n 键，zh） | 返回 |
|---|---|---|---|
| 1 | `rosterOf(ctx) === undefined`（`:4313`） | `preset-unavailable`「Preset 不可用——当前组合未挂载 agent-presets 名册」 | `false` |
| 2 | `state.working` | `WORKING_GATE_NOTICES.preset = "preset-agent-running"`（`chunks/chunk-CK54PSTV.js:225`） | `false` |
| 3 | `resolveCompatiblePreset(presets, id)` 抛错 | `preset-not-found`「Preset「{{id}}」不存在 · {{err}}」 | `false` |
| 4 | `target.broken !== undefined` | `preset-load-failed`「Preset「{{id}}」无法加载 · {{broken}}」 | `false` |
| 5 | `target.id === state.agentPreset` | `migratePresetPref`；失败 `preset-switched-pref-failed`，否则 `preset-already-current`「当前 preset 已是：{{id}}」 | `true` |
| 6 | 会话事件里有 `turn/start`（`snapshotLiveSessionEvents(session).some(...)`） | `writePresetPref`；失败 `preset-pref-write-failed`「无法写入 ~/.dsh-tui/agent-preset.json，选择未保存」(`false`)，否则 `preset-locked-saved-default`「会话已开始，preset 已锁定（当前：{{current}}）· 已保存为默认：{{id}}（/new 或下次启动生效）」 | `true` |
| 7 | `presets.recompose(targetAgent.ctx, id)` 抛错 | `preset-switch-failed` | `false` |
| 8 | 成功 | `targetSession.append("agent-preset/selected", { agentPreset })` → `state.agentPreset = id` → `onPresetChanged` → `writePresetPref` → `preset-switched-saved` / `preset-switched-pref-failed` | `true` |

- 竞态防护：`operation` 计数 + `binding.capture()/isCurrent()` + 目标 agent/session 身份比对（`:4289-4292`），每个 `await` 后重检 `current()`。
- 「已开始」的判定是**dsh-tui 自己扫会话事件找 `turn/start`**，不经宿主 `select()`；第 7 步直接调 `recompose`，`agent-preset/selected` 事件也由 dsh-tui 自己 append。
- 持久化 `src/presetPrefs.ts`（边界 `:3937`）：`~/.dsh-tui/agent-preset.json`，读 `:3958`、写 `writePresetPref()` `:3963`、
  别名迁移 `migratePresetPref()` `:3972`；`PRESET_ALIASES` `:3254`。

稳定定位锚：`switchPreset`、`preset-locked-saved-default`、`writePresetPref`。

## 6. 宿主服务 `agentPresets`（DSH 0.3.0-rc.2，`dsh-agent-preset-registry/src/index.ts`）

| 方法 | 行 | 备注 |
|---|---|---|
| `register(definition)` | `:123` | 返回 disposer；dsh-tui 用 `ctx.effect` 挂上 |
| `list()` | `:219` | 含 `broken` 字段（无法加载时给原因） |
| `resolve(id?)` | `:247` | |
| `recompose(ctx, id)` | `:386` | 在给定 agent ctx 上重组 preset |
| `mount(ctx, id?)` | `:324` | 会话 setup 钩子用 |
| `select(agent, id)` | `:404` | 先查锁定，再 `recompose(agent.ctx, id)`（`:413`）；已开始抛 `RemoteError('agent-preset/locked', 'This session has already started')`（`:401-408`） |
| `presetForSession(session)` | `:115` | 从会话记录读当前 preset |
| `defaultId` | `:97` | `selectedDefault ?? config.default` |

dsh-tui 的 `switchPreset` 绕过 `select()`（自己做锁定判定、自己 append 选中事件），只用 `recompose`。

## 7. 版本差异

- 本文按 0.21.3 的 bundle 写成（`src/...` 源码行号对应 0.21.2 源码，0.21.3 未重核），没有 0.20.2 的源码行号；`lib/types/preset-patch.d.ts` 的类型面与 0.20.2 一致。
- DSH 0.3.0-rc.2 的 `dsh-web-app/presets/`：`standard` / `ptc` / `minimal` / `cordis` / `chat`；`chat` 不被 dsh-tui 注册。
- DSH 0.2.2-rc.5 的 `dsh-web-app/presets/` 同样只有前四个 yml（无 `chat`）；`readPresetPatch` 的形状校验与
  `!!js` 标签用法在两版一致（2026-12-14 实测：4 个 yml 全部通过同一校验）。
- chunk 名随版本变；重新定位时优先用各节「稳定定位锚」的函数名 / 字面量。

## 8. 与 dsh-imi 的对应（实现依据）

> 2026-12-14 起 dsh-imi 整体采用本文 §2 记录的 dsh-tui 方案：运行时从宿主安装读 yml、`!!js` 不求值原样
> 透传、注册锚 = yml 自身路径、preset-patch 行在注册时应用——取代离线生成的静态声明（事故史与锚点链
> 裁决见 [impl/findings](../impl/findings.md)）。用户可见行为以
> [requirements/agent-presets.md](../requirements/agent-presets.md) 为准。

**逐函数移植清单**（本文锚点 → dsh-imi 载体）：

| dsh-tui（本文） | dsh-imi |
|---|---|
| `readPresetPatch(path)`（§2.1） | `src/presets/index.ts` `readPresetPatch`：同款 yaml parse + `customTags` 保 `{__jsExpr}` 不求值 + 形状校验 throw；`yaml` 为 dsh-imi 运行时依赖 |
| `ctx.extend({ baseUrl: yml路径 })` 注册（§2.2） | 同款（含 `owner.get('agentPresets')` 服务查找）；§2.2「baseUrl 为什么是关键」的论证原样成立——行内 `__jsExpr` 与行插件名解析锚定在 yml 所在的宿主安装树 |
| yml 解析入口 `createRequire(ctx.baseUrl ?? import.meta.url)`（§2.2） | `resolvePresetYml` 四锚点链：`profileContext.installAnchor → DSH_INSTALL_DIR → 插件 baseUrl → loader 行`（见下方偏差 #1） |
| `presetPatches` / `withRowConfigs` / `patchDefinition`（§3） | `readPresetPatches` / `withRowConfigs` / `applyRowPatches`（`src/presets/index.ts`，逐函数对应） |
| `UPSTREAM_PRESET_IDS`（§1） | `src/presets/meta.ts` `PRESET_IDS`（同样四个，不含 `chat`） |
| `src/preset-patch.ts`（§3） | `src/preset-patch.ts` + `src/presets/meta.ts`（`PRESET_PATCH_MODULE` 换成 `@deepseek-harness-imi/dsh-imi/preset-patch`，同样单一精确匹配） |
| `switchPreset`（§5） | `createPresetController().select()`（`src/presets/index.ts`）+ `/preset` 文案 `src/input/texts.ts` |
| `~/.dsh-tui/agent-preset.json`（§5） | `~/.dsh-imi/agent-preset.json`（`PrefsStore.writePreset`） |

**有意偏差**（差异 → 原因）：

| # | 偏差 | 原因 |
|---|---|---|
| 1 | 解析入口不同（见表上行 3）：dsh-tui 依赖「与 dsh 并排安装」形态解析 yml（§2.3）；dsh-imi 以 `profileContext.installAnchor` 为第一锚 | dsh-imi 不声明 `dsh-web-app` peer（用户裁决；profile pnpm `autoInstallPeers: false` 也满足不了 optional peer；§2.3 当时实测纯 profile 树解析不到，该结论已在 §2.3 末修正、待复测），插件永远装在 profile 树内，故取宿主事实源 `profileContext`（宿主自己派生 `DSH_INSTALL_DIR` 用的同一来源）——任何安装形态都指向宿主自己的 yml，天然不漂移 |
| 2 | 去重事实源：dsh-tui 扫 loader 行（§2.2 第 2 步）；dsh-imi 用 `registry.list()` 快照 | 简化；语义等价，注册失败有 per-id try/catch 兜底（历史行为，非本次引入） |
| 3 | 不移植 `liangshen` packaged preset（§1） | dsh-imi 名册刻意排除（README / requirements 已文档化） |
| 4 | 不移植 `deferRest` / `awaitBundledPresetsReady` 后台并行注册（§2.2 第 4 步） | dsh-imi 无 TUI 启动延迟压力，四个 preset 串行注册即可 |
| 5 | 不移植 `ctx.inject(['agentPresets'], …)` 晚就绪等待（§2.2 第 1 步） | dsh-imi 插件 `inject` 静态声明已保证服务在 apply 时存在 |

取舍与用户可见行为以 [requirements/agent-presets.md](../requirements/agent-presets.md) 为准。
