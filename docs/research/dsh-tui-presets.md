# dsh-tui Agent preset 研究名册、preset-patch 与 `/preset`

> 研究记录，按 dsh-tui v0.21.3（TUI = /tmp/dsh-TUI）与 DSH dsh-v0.4.0-alpha.1（DSH = /tmp/dsh-tag）核验（2026-12-24）；
> 行号对应各自 tag checkout。路径缩写见 [README](README.md)。
> 结论概述：dsh-tui 自行注册官方 preset 名册、自行实现 preset-patch 行与 `/preset` 命令，落点是宿主 `agentPresets`
> 服务；DSH 侧 `chat.patch.yml` 的插件组成有版本差异（见 §7）。
> 本文只记录 dsh-tui / DSH 事实，不是 dsh-imi 的需求或设计；dsh-imi 的取舍见
> [Agent presets 与 `/preset`](../requirements/agent-presets.md) 和 [架构 §4](../design/architecture.md)。
> **2026-12-14 起本文同时是 dsh-imi preset 运行时读取实现的直接依据**（§8：逐函数移植清单 + 有意偏差）。

## 0. 一句话

dsh-tui **自己注册**官方 preset 名册（运行时解析 `@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`）、**自己实现**
preset-patch 行（按 row id 整体替换 preset 内某一行的 `config`）、**自己实现** `/preset`（选择器 / `<id>` / `status`）。
三者的落点是宿主服务 `agentPresets`（`@deepseek-ai/dsh-agent-preset-registry`）：`register` / `resolve` / `recompose` /
`mount` / 记录与锁定都在该服务里，dsh-tui 只做名册来源、行配置改写和命令交互。

## 1. 名册

`TUI/src/dsh-adapter/bundled-presets.ts`：

```ts
const UPSTREAM_PRESET_IDS: readonly string[] = ['standard', 'ptc', 'minimal', 'cordis']              // :12
const BUNDLED_PRESET_IDS: ReadonlySet<string> = new Set([...UPSTREAM_PRESET_IDS, 'liangshen'])       // :13
function canonicalBundledId(id: string | undefined): string | undefined {                            // :43
  if (id === undefined) return undefined
  if (id === 'code') return 'ptc'   // 旧名别名                                                      // :45
  return BUNDLED_PRESET_IDS.has(id) ? id : undefined
}
```

- 上游四个 id **硬编码**；`liangshen` 是 dsh-tui 自带的 packaged preset（`TUI/src/dsh-adapter/packaged-presets.ts:54`
  `packagedPresetRoot()`、`:79` `ensurePackagedPresets()`，资产在 `TUI/presets/liangshen/`），guide 标为
  「已弃用，0.22.0 移除」（`TUI/guide/dsh-tui-guide/configuration.md:238`）。
- **`chat` 不在名册**：DSH dsh-v0.4.0-alpha.1 的 `dsh-web-app/presets/` 有 `chat.patch.yml`（`order: 2`，
  6 个顶层插件行），dsh-tui 不注册它。
- guide：`TUI/guide/dsh-tui-guide/user-guide.md:378,480,701`（`/preset <id>` / `status`；可选项；
  「已开始的会话不可切换」；持久化 `~/.dsh-tui/agent-preset.json`）。

稳定定位锚：`UPSTREAM_PRESET_IDS`、`canonicalBundledId`、`BUNDLED_PRESET_IDS`。

## 2. 声明来源与注册（`bundled-presets.ts`）

### 2.1 读取一份上游声明

`readPresetPatch(path)` `TUI/src/dsh-adapter/bundled-presets.ts:76-88`：用 `yaml` 包解析，`!!js` 标量经 `customTags`
解成 `{ __jsExpr: "<源码>" }`（**不求值**，`:78`）；形状校验：顶层恰一条 `insert[0]`，
`name === "@deepseek-ai/dsh-agent-preset"`、`config.id` 为字符串、`config.plugins` 为数组（`:80-86`），
否则 `throw "dsh-tui: invalid upstream preset declaration: <path>"`（`:87`）。

### 2.2 `registerBundledPresets(ctx, options)` `:145-251`

1. `agentPresets` 未就绪 → `ctx.inject(["agentPresets"], …)` 等就绪再注册，返回 `false`（`:146-151`）。
   `declarativePresets(ctx)` `:67-73` 鸭子检查：服务对象带 `register` 函数才算有名册。
2. **已声明集合**：遍历 `loader.entries()`，`name === "@deepseek-ai/dsh-agent-preset"` 且未 `disabled` 的行取
   `config.id`（`:154-162`）；这些 id 不再由 dsh-tui 重复注册
   （`allIds = [...UPSTREAM_PRESET_IDS, "liangshen"].filter(!declared.has)` `:190`）。
3. `registerOne(id)` `:166-188`：
   - `liangshen`：读 packaged 目录的 `preset.yml` 元数据，注册一个 `@deepseek-ai/cordis-plugin-include` 行，
     把该 preset 的 preset-patch 以 `{ id: rowId, config }` 形式转交给 include 的 `patches`（`:167-184`）；
   - 其它：`createRequire(ctx.baseUrl ?? import.meta.url)`（`:164`）
     `.resolve("@deepseek-ai/dsh-web-app/presets/<id>.patch.yml")`（`:185`），
     **`ctx.extend({ baseUrl: pathToFileURL(path).href })`**（`:186`），再
     `register(patchDefinition(ctx, readPresetPatch(path), patches.get(id)))`（`:187`）。
4. `deferRest !== true`：逐个注册并 `ctx.effect(() => dispose)`（`:192-196`）；否则先注册 `priorityId`，
   其余**后台并行**注册，单个失败只 `warn "background registration of bundled preset … failed"`（`:197-242`，
   warn 在 `:224`）。
5. 未知 preset 的 preset-patch 行：`warn "preset-patch row names a preset dsh-tui does not register"`
   （`:247-250`）。

**`baseUrl` 为什么是关键**：`standard` / `ptc` / `cordis` 的 `skill-filesystem` 行里 `customSkillDirs` 是
`__jsExpr`（内含 `createRequire(baseUrl).resolve('@deepseek-ai/dsh-agent-preset/package.json')`，
`DSH/packages/bundle/web-app/presets/standard.patch.yml:42-43`），由 Cordis loader 在行的
`baseUrl` 下求值；`baseUrl` 指向 DSH 安装内的 yml 文件，表达式才能解析到安装里的包。

稳定定位锚：`readPresetPatch`、`registerBundledPresets`、`invalid upstream preset declaration`。

### 2.3 yml 解析入口的部署形态（2026-12-14 实测补充）

- dsh-tui 0.21.3 的 `@deepseek-ai/dsh-web-app` 是 **optional peerDependency**（值是逐版本枚举的多版本
  range，不含 dsh-v0.4.0-alpha.1 时代的 web-app 版本）+ devDependency；`dependencies` 里只有 `yaml`
  （`TUI/package.json:351,520,615`）。
- **并排安装**（`npm install` 把 dsh 与 dsh-tui 装进同一安装目录，官方 `npm i -g` 两包同装的形态）：
  实测从 dsh-tui 包位置可以 resolve 到兄弟树里 dsh 的 `dsh-web-app/presets/*.patch.yml`——官方安装指引
  要求两个包并排安装，解析入口即依赖这一形态。
- **纯 profile 树形态**（`dsh plugin add` 装进 profile；profile pnpm `autoInstallPeers: false`，optional
  peer 不安装）：实测 profile 树内没有 `dsh-web-app`，从 profile 目录与插件目录都 resolve 不到
  （MODULE_NOT_FOUND）。
  - **2026-12-19 修正**：此结论与宿主的解析拦截矛盾（[profile 解析](dsh-profile-resolution.md)）——
    `dsh-web-app` 是 `@deepseek-ai/dsh` 的直接依赖（`DSH/apps/cli/package.json:94`），按机制应可从
    profile 树内解析；当时实测很可能是在 dsh 进程外用裸 node 做的。待在 dsh 进程内复测后改写本条。

## 3. preset-patch 行

模块 `TUI/src/preset-patch.ts`：

```ts
export const name = 'dsh-tui-preset-patch'                                                   // :12
export const PRESET_PATCH_MODULE = '@deepseek-harness-tui/dsh-tui/preset-patch'              // :15
export function apply(): void {}   // 行本身不做事，只承载配置                                 // :25
```

类型面 `PresetPatchConfig { preset: string; config: Record<string, unknown> }`（`TUI/src/preset-patch.ts:18-24`），
注释写明「Rows inside a preset live in its own realm, out of reach of an id-targeted cordis patch; a row naming this
module replaces their `config` by id instead」（`:3-8`）。

读取 `presetPatches(ctx, loader)` `TUI/src/dsh-adapter/bundled-presets.ts:93-108`：

- `entry.options.name !== PRESET_PATCH_MODULE || entry.disabled` → 跳过（`:96`）。**模块名精确匹配单一常量**，
  不接受别名；
- `config.preset` 非字符串，或 `config.config` 不是非数组对象 →
  `warn "ignoring a preset-patch row without `preset` and a `config` map"`（`:100`），跳过；
- 产物 `Map<preset, Map<rowId, config>>`：同一 preset 的多行按 row id 叠加，**后出现的行覆盖先出现的**
  （`:103-105`）。

应用 `withRowConfigs(rows, configs, matched)` `:111-121`：`row.id` 命中 →
`{ ...row, config: configs.get(row.id) }`（**整体替换，不深合并**，`:114-117`）；
`row.group === true && Array.isArray(row.config)` → 递归进 group（`:118`）。
`patchDefinition(ctx, definition, configs)` `:123-131`：未命中的 row id →
`warn "preset-patch row "<id>" not found in preset "<preset>""`（`:128`）。

- 只在注册时应用一次：已开始的会话保留启动时的组成；改 profile 需重载。
- 只改 `config`；`disabled`、`name`、`isolate` 等字段不可由 preset-patch 触达。
- guide：`TUI/guide/dsh-tui-guide/plugins.md:49-51`（「preset 内的行（实验性，接缝七）」）。

稳定定位锚：`PRESET_PATCH_MODULE`、`presetPatches`、`withRowConfigs`、`patchDefinition`。

## 4. `/preset` 命令

命令处理 `TUI/src/screens/Chat.tsx:3470-3519`（`case 'preset'`）：

```ts
const parts = rawInput.trim().split(/\s+/).filter(Boolean)                                  // :3477
if (parts[0] === 'status') { /* 本地文本：当前 preset + 提示 */ }                             // :3478-3488
else if (parts.length > 0) { void channel.switchPreset(parts[0]) }                           // :3490-3493
else { /* 打开选择器 overlay，channel.listPresets()；空名册 → notify "preset-roster-unmounted" */ }
                                                                                             // :3495-3517
```

- `/preset status` 文案（`:3481-3487`，i18n 在 `TUI/src/i18n.ts:553-558`）：
  `preset-current`「当前 preset  {{name}}」（名册未挂载时 `preset-roster-missing`「（未挂载名册）」）、
  `preset-switch-hint`「切换        /preset（选择器）或 /preset <id>」、
  `preset-persist-hint`「持久化      ~/.dsh-tui/agent-preset.json（重启后仍生效；cordis.yml preset 优先）」、
  `preset-lock-hint`「锁定规则    已开始的会话不可切换（官方 blank-only 规则）」；目标已弃用时另加一条弃用提示
  （`presetDeprecationMessage`，`TUI/src/preset-deprecation.ts:56`）。
- 无参打开的是**选择器 overlay**（dsh-imi 没有 overlay，这一点映射不了）。
- `/` 补全：`TUI/src/dsh-adapter/channel/command-completions.ts:73`（`'preset'.startsWith(head)` 时预热选项）、
  `:105-106`（`path[0] === 'preset'`）。
- 适配器面：`channel.listPresets()` / `channel.switchPreset(id)`
  （就绪实现 `TUI/src/dsh-adapter/channel/action-readiness.ts:120-121`，未就绪 `:241-242` 拒绝）。

稳定定位锚：`case 'preset'`、`"preset-switch-hint"`、`preset-roster-unmounted`。

## 5. `switchPreset`（`TUI/src/dsh-adapter/channel/model-actions.ts:379-435`）

按顺序判定，命中即返回：

| # | 条件 | 结果（i18n 键，zh） | 返回 |
|---|---|---|---|
| 1 | `rosterOf(ctx) === undefined`（`:380-381`） | `preset-unavailable`「Preset 不可用——当前组合未挂载 agent-presets 名册」（`TUI/src/i18n.ts:114`） | `false` |
| 2 | `state.working` | `WORKING_GATE_NOTICES.preset = "preset-agent-running"`（`TUI/src/commands.ts:341`） | `false` |
| 3 | `resolveCompatiblePreset(presets, id)` 抛错（`:389`） | `preset-not-found`「Preset「{{id}}」不存在 · {{err}}」 | `false` |
| 4 | `target.broken !== undefined`（`:391`） | `preset-load-failed`「Preset「{{id}}」无法加载 · {{broken}}」 | `false` |
| 5 | `target.id === state.agentPreset`（`:416-418`） | `migratePresetPref`；失败 `preset-switched-pref-failed`，否则 `preset-already-current`「当前 preset 已是：{{id}}」 | `true` |
| 6 | 会话事件里有 `turn/start`（`snapshotLiveSessionEvents(session).some(...)`，`:420`） | `writePresetPref`；失败 `preset-pref-write-failed`「无法写入 ~/.dsh-tui/agent-preset.json，选择未保存」(`false`)，否则 `preset-locked-saved-default`「会话已开始，preset 已锁定（当前：{{current}}）· 已保存为默认：{{id}}（/new 或下次启动生效）」 | `true` |
| 7 | `presets.recompose(targetAgent.ctx, id)` 抛错（`:426`） | `preset-switch-failed` | `false` |
| 8 | 成功（`:428-435`） | `targetSession.append("agent-preset/selected", { agentPreset })` → `state.agentPreset = id` → `onPresetChanged` → `writePresetPref` → `preset-switched-saved` / `preset-switched-pref-failed` | `true` |

- 竞态防护：`operation` 计数 + `binding.capture()/isCurrent()` + 目标 agent/session 身份比对（`:383-387`），
  每个 `await` 后重检 `current()`。
- 「已开始」的判定是**dsh-tui 自己扫会话事件找 `turn/start`**（`snapshotLiveSessionEvents`，
  `TUI/src/dsh-adapter/compat/liveSession.ts:66`），不经宿主 `select()`；第 7 步直接调 `recompose`，
  `agent-preset/selected` 事件也由 dsh-tui 自己 append。
- 持久化 `TUI/src/presetPrefs.ts`：`~/.dsh-tui/agent-preset.json`，读 `readPresetPref()` `:57`、写
  `writePresetPref()` `:71`、别名迁移 `migratePresetPref()` `:83`；`PRESET_ALIASES`
  （`code` ↔ `ptc` 双向）`TUI/src/dsh-adapter/backend/translate.ts:139`。

稳定定位锚：`switchPreset`、`preset-locked-saved-default`、`writePresetPref`。

## 6. 宿主服务 `agentPresets`（DSH dsh-v0.4.0-alpha.1，`DSH/packages/preset/agent-preset-registry/src/index.ts`）

| 方法 | 行 | 备注 |
|---|---|---|
| `register(definition)` | `:124` | 返回 disposer；dsh-tui 用 `ctx.effect` 挂上 |
| `list()` | `:220` | 含 `broken` 字段（无法加载时给原因） |
| `resolve(id?)` | `:248` | |
| `recompose(ctx, id)` | `:404` | 在给定 agent ctx 上重组 preset |
| `mount(ctx, id?)` | `:325` | 会话 setup 钩子用 |
| `select(agent, id)` | `:422` | 先查锁定（`:425-427`），再 `recompose(agent.ctx, id)`（`:431`）；已开始抛 `RemoteError('agent-preset/locked', 'This session has already started')`（`:426`） |
| `presetForSession(session)` | `:116` | 从会话记录读当前 preset |
| `defaultId` | `:98` | `selectedDefault ?? config.default` |

dsh-tui 的 `switchPreset` 绕过 `select()`（自己做锁定判定、自己 append 选中事件），只用 `recompose`。

## 7. 版本沿革

- `dsh-web-app/presets/`：`chat.patch.yml` 自 dsh-v0.3.0-alpha.1 起存在（dsh-v0.2.2-rc.5 时只有四个 yml）；
  自 dsh-v0.3.0-rc.3 起新增 `tool-registry-native`（`web_search`/`web_fetch` 白名单）与
  `optional-working-directory-context` 两个插件行（4 → 6 个顶层插件行）。dsh-tui 始终不注册 `chat`，
  名册五个 yml 的 `!!js` 标签用法与 `readPresetPatch` 形状校验不变。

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
