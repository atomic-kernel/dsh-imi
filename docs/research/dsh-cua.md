# DSH Computer Use（cua）栈：行、开关、审批与配置写入

> 研究记录，按 DSH dsh-v0.4.0-alpha.1（`DSH` = /tmp/dsh-tag，git tag `dsh-v0.4.0-alpha.1` 的 checkout）与
> dsh-tui v0.21.3（`TUI` = /tmp/dsh-TUI，git tag `v0.21.3` 的 checkout）核验（2026-12-24）：行结构、审批、
> config editor 写入规则全部成立；**`blockSystemInput` 默认值自 dsh-v0.4.0-alpha.1 起由 `true` 翻转为 `false`**
> （系统键鼠默认可请求、首次走审批，见 §3 与文末版本沿革）。引用为 tag checkout 的 TS 源码位置，
> 行号在 checkout 内逐一验证。本文只记录 DSH 事实，不是 dsh-imi 的需求或设计；dsh-imi 的取舍见
> [命令与配置](../requirements/commands-and-config.md) 的 `/cua` 一节。三路调研（cua 栈 / dsh-tui / loader）合成。

## 0. 一句话

Web/Desktop 的“操作电脑”由 bundle 层 `@deepseek-ai/dsh-web-app/cua.patch.yml` 挂载 7 行；`dsh-base` 一行都没有，
但 cua 运行需要的服务 dsh-base 全部提供，所以任何 profile 都能挂。两个开关（能否用系统键鼠、是否每次询问）
一个是 `ui-cua` 行的 volatile 配置，一个只能靠 `user-questions/request` 的应答者；DSH 权限 preset 与 cua 审批无关。

## 1. 行清单（`DSH/packages/bundle/web-app/cua.patch.yml:1-32`）

| 行 id | 包 | 提供 | 说明 |
|---|---|---|---|
| `ui-cua` | `@deepseek-ai/dsh-cua` | `cuaEnabled`、`cuaInputPreference`、`cuaPreviewPreference`、`cuaAnimationPreference` | `disabled: !!js "process.platform !== 'darwin' && process.platform !== 'win32'"`；host 半边无 inject、不依赖 web，client 半边只在 web 客户端加载 |
| `cua-runtime` | `@deepseek-ai/dsh-cua/runtime-group` | Loader `Group` | `group: true`；`cuaEnabled` 缺席时把所有 `inject: [cuaEnabled]` 的子行从树里**过滤掉**（不是 pending，模块也不 import） |
| `cua-provider-registry` | `@deepseek-ai/dsh-computer-use` | `ctx.computerUse`（独占槽位） | |
| `cua-macos` / `cua-windows` | `@deepseek-ai/dsh-cua-macos` / `dsh-cua-windows` | 工具 `cua` / `cua_run_code`、提示词段、computer-use skill | `config: { agentPreset: ptc }`；各自按平台 `disabled` |
| `frame-forwarding` / `app-cast` / `cua-animations` | 同名包 | Desktop 共享纹理帧、窗口预览、操作动画 | 只在有观看者时有意义；`cua-animations` 会在真实窗口上画边框/指针 |

- `cuaEnabled` 由 `ui-cua` 的 `ctx.reflect.provide('cuaEnabled', true, () => config.enabled.get())` 提供，随 volatile
  `enabled` 撤回（`DSH/packages/computer-use/cua/src/index.ts:695-696`）。分组过滤逻辑在
  `DSH/packages/computer-use/cua/src/runtime-group.ts:30`。
- `dsh-base/cordis.patch.yml` 没有上述任何 id；它提供 cua 需要的 `user-questions`（`DSH/packages/bundle/base/cordis.patch.yml:91`）、
  `agent`（`:94`）、`attachment-local`（`:167`）、`working-directory`（`:187`）、`storage-domain`（`:213`）、
  `subprocess`（`:261`）、`tools`（`:551`）、`system-prompt`（`:563`）。`cua-windows` 的硬 inject 只有 `computerUse`、
  `tools`、`systemPrompt`、`subprocess`、`agents`（`DSH/packages/computer-use/cua-windows/src/index.ts:32`）。
- 无 GUI 的实证：DSH 自带的 `cua-mcp` profile 不挂 `dsh-base`、不挂 `ui-cua`，只挂 `dsh-computer-use` + `dsh-cua-windows`
  （`DSH/packages/computer-use/cua-mcp/cordis.patch.yml:114-137`）。
- 平台：Linux 上 7 行全部不加载；`dsh-cua-windows` 带预编译签名的 .NET helper（`native/bin/win-x64`，npm 安装即含、
  Authenticode 签名），安装与首次使用都不编译、不下载（`DSH/packages/computer-use/cua-windows/README.md:26,108,145`）；
  需要已登录且未锁定的桌面会话（`DSH/packages/computer-use/cua/README.md:83`）。
- 解析：这些包是 `dsh-web-app` 的依赖/可选依赖（`DSH/packages/bundle/web-app/package.json:65-70,240-243`），属于宿主
  安装闭包，profile 树内的行名经解析拦截可达（见 [profile 解析](dsh-profile-resolution.md)）；未安装可选包的安装里
  该行会 import 失败，除非被 `disabled`。

## 2. 工具如何暴露给模型

- 不经宿主的 `tool-registry-ptc` 行：cua 自建隔离的 `NodePtcRuntime` + `PtcToolRegistry`
  （`DSH/packages/computer-use/cua/src/tool-registration.ts:150-168`）。
- 按**会话 preset** 决定每个 Agent 拿到的工具：`composedPreset === config.agentPreset`（默认 `ptc`）→ 原始工具 `cua`；
  `standard` / `minimal` / `cordis` / 无 preset / 无名册 → `cua_run_code`（预装 `cua` 全局的 TypeScript 程序）；
  `chat` → 都没有；`agentPreset: false` → 所有 Agent 都拿原始 `cua`（`:116-124`）。
- 方法集（`DSH/packages/computer-use/cua-windows/src/index.ts:15-21`）：`getCapabilities`、`listApps`、`findApps`、
  `getApp`、`launchApp`、`activate`、`show`、`listWindows`、`getState`、`listActions`、`getActionSchema`、
  `performAction`、`invoke`、`mouseMove`、`toggleMouse`、`click`、`setValue`、`selectText`、`typeText`、`paste`、
  `pressKey`、`sendKeyEvent`、`scroll`、`drag`、`screenshot`。

## 3. 开关一：系统键鼠（`blockSystemInput`）

- `ui-cua` 的 Config（`DSH/packages/computer-use/cua/src/index.ts:666-683`）：`enabled`（默认 `true`）、
  `blockSystemInput`（默认 **`false`**，见文末版本沿革）、`blockPreview`（`false`）、`blockAnimations`（`false`），
  四个都是 `.volatile()`：改动原地生效，不重挂插件。
- 生效策略在 provider 里算：`config.blockSystemInput ?? preference?.blocked.get() ?? DEFAULT_BLOCK_SYSTEM_INPUT`
  （`cua/src/index.ts:283`，`DEFAULT_BLOCK_SYSTEM_INPUT = false` 在 `:40`）——`cua-windows` 行上显式写的
  `blockSystemInput` 优先于 `ui-cua`；两边都没写则**放行**：模型可显式请求系统键鼠，每会话首次请求走
  `cua-system-input` 审批（§4），`requireSystemInputApproval: false` 的 provider 行跳过询问。
- “系统输入”只指 6 个方法上的显式参数 `useSystemInput: true`：`mouseMove`、`toggleMouse`、`click`、`drag`、
  `pressKey`、`sendKeyEvent`（`cua/src/index.ts:187`）。拦截时工具 schema 里没有该参数（`cua/src/protocol.ts:119-122`
  的 `Request` / `SystemInputRequest` 两套 schema），传了就在参数校验阶段报错——不询问、不发原生请求
  （`DSH/packages/computer-use/cua/tests/api.spec.ts:113,310`）。Windows 上 `true` 走 SendInput，否则 PostMessage
  （`cua-windows/src/guidance.ts:23-29`）。
- **不受该开关约束**：`typeText`、`paste`、`scroll`、`setValue`、`selectText`、`performAction`、`invoke`、`activate`、
  `launchApp`、截图与 AX 读取（Windows 上 `typeText`/`paste`/`scroll` 仍然用系统输入投递，
  `cua-windows/src/guidance.ts:62`）。所以 `blockSystemInput: true` 不是“只读”。
- `enabled` 关掉 → `cuaEnabled` 撤回 → 分组移除 provider 行 → 工具消失，应用授权保留
  （`cua/README.md:77`）；重新打开即恢复。这是 Web “Plugins → Computer use” 的总开关。
- Web 的“允许请求使用系统鼠标和键盘”开关写在 `ui-cua` 行：client 调 `configForms.get('ui-cua').set('blockSystemInput', …)`
  （`cua/src/client/mount.ts:84-95`）；host 侧同款 `ctx.get('configEditor').edit(entry, current => ({ ...current, blockSystemInput }))`
  （`cua/src/access.ts:192-198`）。切换会刷新模型工具、清掉会话的系统输入决定、失效已持有的应用句柄
  （`cua/README.md:81`）。

## 4. 开关二：审批

cua 审批走 **User Questions**（`ctx.userQuestions.ask`，`intent.kind: 'approval'`），不走 `approval/request`，
且“与会话的工具审批策略无关”（`cua/README.md:25`；`DSH/packages/interaction/user-questions/src/index.ts:365-411`）。权限
preset（`read-only` / `workspace-write` / `danger-full-access`，
`DSH/packages/interaction/permission-presets/src/index.ts:108-112,152-165`）对它没有影响；DSH 里不存在名为
`allow-system-input` 的 preset。三种问题：

| 问题 id | 触发 | 选项 | 备注 |
|---|---|---|---|
| `cua-first-use` | 首次使用前，一次性 | `Got it` | 仅在挂了 `ui-cua` 时出现（`cua/src/application-access.ts:227-229`）；`detail` 带正文（`cua/src/first-use.ts:5-19`）；`/esc` 等于已读（`application-access.ts:259-261`） |
| `cua-app-access` | `getApp` 选中新应用时，按应用、按会话 | `Allow for this session` / `Deny`（持久存储时另有 `Always allow` / `Always deny`） | `intent.approve` / `intent.reject` 给出标签（`cua/src/application-access.ts:375-392`）；自由文本永远不授权（`:406-416`） |
| `cua-system-input` | 首次请求系统输入时，每会话一次 | `<approve>` / `Deny` | 只在 `blockSystemInput` 为 false 且 `requireSystemInputApproval` 为 true 时询问（`cua/src/system-input.ts:25-31`）；子 agent 直接拒绝（`:27-29`） |

- 超时：`approvalTimeoutMs` 默认 30 000，`false` = 一直等；**只在挂了 `ui-cua` 时生效**，否则永不超时
  （`cua/src/index.ts:263-267`）。到时按未授权处理（`APP_ACCESS_TIMED_OUT` `application-access.ts:397-398,607` /
  `SYSTEM_INPUT_APPROVAL_TIMED_OUT` `system-input.ts:65-67`），不缓存为拒绝。Web 的倒计时卡片在
  `@deepseek-ai/dsh-client-ui-user-questions`。
- 不询问的办法：
  - 系统输入：`cua-windows` 行 `requireSystemInputApproval: false`（`cua/src/config.ts:45`）；
  - 应用访问：**没有配置项**可以自动放行，只能由 `user-questions/request` 的应答者直接回答 `intent.approve`
    ——DSH 自带的 `cua-mcp` 的 `DSH_CUA_CONSENT=allow` 正是这么做的（`DSH/packages/computer-use/cua-mcp/src/consent.ts:36-43,105-113`，
    对一切 approval 问题直接答 `intent.approve`；0.4.0 起系统键鼠默认可达，于是它也自动批准系统键鼠）。
- `cua-windows` 的 Config 字段见 `cua/src/config.ts:42-77`（`blockSystemInput`、`requireSystemInputApproval`、
  `approvalTimeoutMs`、`agentPreset`、`allowedApps` 等）；只有 `approvalTimeoutMs` 这类限值是普通字段，
  `blockSystemInput` 在 provider 行上不是 volatile。

## 5. 配置的运行时写入：config editor

- DSH 规定插件**不得**自行读写 profile 的 `cordis.patch.yml`；运行中改配置用
  `ctx.get('configEditor').edit(entry, current => ({ ...current, field: value }))`
  （`DSH/packages/preset/agent-preset/skills/dsh-doc/references/configuration.md:3-12`）。
- `edit` 把覆盖项写进 profile 自己的 patch 层（`DSH/packages/boot/config-editor/src/index.ts:215-254`），原子写入
  （`:346`）后**进程内**重新组合：只改 `.volatile()` 字段时原地更新（`:233` `fiber.resolveConfig`），普通字段改动
  会重启该行；无需重启进程。被更高层（home patch / `--patch`）覆盖时拒绝（`:227-229`）。
  bundle 层声明的行可以编辑（`:225` 只拒绝非 bundle 嵌入的声明）；`config-editor` 行在 profile 启动时挂载
  （`DSH/packages/bundle/base/cordis.patch.yml:117-120`）。
- profile 的 `cordis.patch.yml` 被 `hmr` 行监视；bundle 自带的 yml 不监视（`DSH/packages/boot/hmr/src/index.ts:384-415`）。
- 行 id 是扁平命名空间，嵌套在 group 里的行也能被后续层按 id 命中；`config` 整体替换、不深合并。
  `group: true` 的行忽略 `disabled`，要关 `cua-runtime` 只能撤回 `cuaEnabled`（关 `ui-cua` 行或 `enabled: false`）。
- `bundle.patch` 只接受包内相对路径（`DSH/packages/boot/app-boot/src/profile.ts:41-58`，路径以 `join(packageDir, file)`
  解析），不能引用别的包里的 yml。
- `dsh-app-boot` 的 `migrate-cua.ts:41-77` 只处理曾选择已退役 `@deepseek-ai/dsh-cua-bundle` 的 profile：把 `cua.patch.yml`
  的行前插进该 profile 的 patch 并补 `ui-cua.config.enabled: true`。对 dsh-imi 的 profile 是空操作。

## 6. dsh-tui 与 cua

- dsh-tui 从未挂过 cua：`git log -S` 显示 `dsh-cua-bundle` / `ui-cua` 只出现在 #2237/#2241 的说明文字里
  （v0.21.3 树里仅 `TUI/ADAPTER.md:299-302` 与 release notes 提及），`blockSystemInput` / `approvalTimeoutMs`
  在任何提交里都没有；`allow-system-input` 也不存在。
- 它回答 `user-questions/request` 的方式（`TUI/src/dsh-adapter/questions-answerer.ts:83-92`）与 dsh-imi 相同：接给
  通用问卷面板；它从不调用 `holdTimeout`，所以挂了 `ui-cua` 的 profile 里 cua 审批会在 30 秒后被服务端判超时——这就是
  `approvalTimeoutMs: false` 的来历。
- 它从不写 profile 的 `cordis.patch.yml` / `package.json`（`TUI/src/tuiSettingsFile.ts:5-6`）；插件的启用/停用交给宿主的
  `ctx.pluginManager`。

## 7. 与 dsh-imi 的对应

见 [命令与配置](../requirements/commands-and-config.md) 的 `/cua` 一节与 [架构](../design/architecture.md) §5。

## 版本沿革

- **`blockSystemInput` 默认值自 dsh-v0.4.0-alpha.1 起为 `false`**（提交 `ef98281a9d`，此前 ≥ dsh-v0.3.0-rc.4 为 `true`）：
  未显式配置的 profile 从「拦截系统键鼠请求、不询问」变为「模型可显式请求系统键鼠，每会话首次请求走
  `cua-system-input` 审批」；显式配置不受影响。升级与回退方法见
  `DSH/docs/upgrade-guide/v0.3.0-rc.4/cua-system-input-requests/guide.md`。
- `DSH_CUA_CONSENT=allow` 自 dsh-v0.4.0-alpha.1 起实际也自动批准系统键鼠（机制未变：对一切 approval 问题答
  `intent.approve`；此前系统键鼠默认被拦截，问不出来）。
