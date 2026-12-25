# DSH profile 插件的模块解析与兼容门

> 研究记录，按 DSH dsh-v0.4.0-alpha.1（`DSH` = /tmp/dsh-tag，git tag dsh-v0.4.0-alpha.1 的 checkout）
> 与 dsh-tui v0.21.3（`TUI` = /tmp/dsh-TUI，git tag v0.21.3 的 checkout）核验（2026-12-24）：
> 结论全部成立，引用为 tag checkout 的 TS 源码位置，行号在 checkout 内逐一验证。
> 本文只记录 DSH 事实，不是 dsh-imi 的需求或设计。

## 1. 结论

- profile 树（`dsh plugin --profile <p> add …`）里**没有**宿主的包，但插件源码里 `import '@deepseek-ai/dsh-xxx'`
  在 dsh 进程内可以解析：宿主启动时给 Node 的 ESM/CJS 解析器打补丁，把宿主依赖闭包里的包路由给 profile 树内的 importer。
- 插件 package.json 里 `@deepseek-ai/dsh*` 的 `peerDependencies` **不参与解析**，只用于兼容门：按**运行时 dsh 版本**校验，
  不满足即拦，可按 `plugin@version → runtime` 豁免。
- 这层补丁只在 dsh 进程内存在；裸 `node`（包括 `npm test`）没有。

## 2. 证据（profile 实装形态）

- profile 树（`~/.dsh/profiles/dsh-tui/`）安装的包里没有 `@deepseek-ai/`；`pnpm-workspace.yaml` 由宿主写为
  `nodeLinker: hoisted` + `autoInstallPeers: false`（模板 `DSH/packages/boot/app-boot/src/profile.ts:199-204`，
  `initProfile` 落盘 `:230-231`；本机实况一致）。
- dsh-tui v0.21.3 的源码用裸说明符：`TUI/src/dsh-adapter/plugin-storage.ts:39`
  `import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'`；src 内共值导入
  （非 `import type`）十二个 `@deepseek-ai/*` 包（`cordis`、`dsh-agent`、`dsh-agent-instructions`、
  `dsh-atomic-write`、`dsh-llm`、`dsh-scope`、`dsh-session`、`dsh-skill`、`dsh-system-prompt`、
  `dsh-tool-ask-user`、`dsh-user-questions`、`schemastery`）。
- `@deepseek-ai/dsh` 的 `dependencies` 直接含 `@deepseek-ai/dsh-atomic-write` 与 `@deepseek-ai/dsh-web-app`
  （`DSH/apps/cli/package.json`；CLI 包在仓库 `apps/cli`，95 项依赖与发布 manifest 一致，`workspace:*` 发布时物化为精确版本）。

## 3. 解析：宿主依赖闭包 + 解析器拦截

`DSH/packages/boot/app-boot/src/profile.ts`：

- `:327-330` `profileDependencyNames`：`dependencies + peerDependencies + optionalDependencies`。
- `:333-384` `collectInstallationScopePackages`：从 dsh 自身 manifest 出发对上式做 BFS，可达的每个包登记
  `{ name, packageDir, declarer, version, scope: "installation" }`（`:332` 注释："the installation packages that the
  runtime resolver supplies to every profile"）。
- `:401-436` `createRuntimeResolution`：installation 条目 + profile 自身安装的包（`scope: "profile"`）+ 链接根，
  构成不可变解析表（逐字段 `Object.freeze`）。

`DSH/packages/boot/app-boot/src/profile-resolution/resolver.ts`：

- `:858-1088` `installRuntimeInterception`：替换 Node 内部 ESM loader 的 `resolveSync`（新 Node，`:936-953`）/
  `resolve` + `resolveSync`（旧，`:954-972`）与 CJS `Module._resolveFilename`（`:1075`）。
- `:234-242` `findInterceptionLayer` 是判定谓词，`:537-549` 用它只对 importer 位于 `~/.dsh/profiles/` 树内
  （或链接根）的请求介入。
- `:567-636` `routeScoped`：先找 profile 树内的本地候选（有则原生解析，`:591-627`）；
  否则查解析表，命中 `installation`（或活动 profile 的 `profile` 条目，`:629-632`）→ **interception**：把本次解析的
  parent 偷换成 `entry.declarer`（宿主安装树内的路径；ESM `:898`、CJS `:976-993`）再跑原生解析；否则交还原生。
- `:245-256` `readPeerNames`（读 manifest 的 peerDependencies）只在 `:638-677` `routeLinked`（链接根）分支使用
  （`:649`）；profile 层路由不看 peer。
- `:1095-1101` `registerWorkerResolution` 把解析表经 `setEnvironmentData` 传给 Harness 自有的 Worker；Worker 端
  安装点是 `DSH/packages/boot/app-boot/src/profile-resolution/worker-bootstrap.ts:7-13`（读取 environment data
  装上同一套拦截）。主线程的常驻安装与注册在
  `DSH/packages/boot/app-boot/src/profile-resolution/service.ts:66-77`（`PluginPackages` 构造：`:70`
  `installRuntimeInterception`、`:71` `registerWorkerResolution`；schema 收集期
  `DSH/packages/boot/app-boot/src/config-schema/collect.ts:92` 另有一份临时安装）。带解析的 Worker bundle 以
  banner 引 `@deepseek-ai/dsh-app-boot/worker/profile-resolution-bootstrap`
  （`DSH/packages/tsdown.worker.ts:9-12`）。拦截只在 dsh 进程内（主线程 + 其 Worker）存在——进程外不存在。

## 4. 兼容门：peerDependencies 的真实用途

`DSH/packages/boot/app-boot/src/plugin-compatibility.ts`：

- 插件有 `engines.dsh` → 只按它判定，peer 忽略（`:56-61`）。
- 否则对每个 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 做 `satisfies(runtimeVersion, range)`
  （`workspace:^|~|*` 视为当前运行时，`:69-71`）；任一不满足 → `evaluatePluginCompatibility`（`:87-102`）
  返回 unmet，安装/激活被拦。
- 豁免：profile 的 `compatibility.json`（读取 `DSH/packages/boot/app-boot/src/profile-compatibility.ts:62-93`），
  形如 `{"@deepseek-harness-tui/dsh-tui@0.21.3": ["0.4.0-alpha.1"]}`（本机实况；key 须为精确
  `package-name@version`、value 为精确运行时版本列表）。dsh-tui v0.21.3 的 `peerDependencies` 逐字枚举其
  发布时已知的 dsh 版本、不含 0.4.0-alpha.1（`TUI/package.json:311-353`；`:355-372` 全标 optional）——本机
  运行 0.4.0-alpha.1 正是靠这条豁免放行：枚举一长串 dsh 版本号是在声明「兼容哪些运行时」，每个新版本都要扩一次
  或让用户豁免。

## 5. 对本仓库既有结论的修正

[dsh-tui-presets.md §2.3](dsh-tui-presets.md) 「纯 profile 树形态下 resolve 不到 `dsh-web-app`」与 §3 矛盾
（0.4.0-alpha.1 实测 `dsh-web-app` 是 dsh 的直接依赖）。该实测很可能是在 dsh 进程外用裸 node 做的；
待在 dsh 进程内复测后修订。
