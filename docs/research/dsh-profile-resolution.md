# DSH profile 插件的模块解析与兼容门

> 研究记录，基于 DSH 0.3.0-rc.4（Windows 本机 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh`，
> 下文仍缩写为 `DSH`，行号为该安装的编译产物）与 dsh-tui 0.21.3（profile 实装 + `TSRC`）。
> 本文只记录 DSH 事实，不是 dsh-imi 的需求或设计。2026-12-19 新写。

## 1. 结论

- profile 树（`dsh plugin --profile <p> add …`）里**没有**宿主的包，但插件源码里 `import '@deepseek-ai/dsh-xxx'`
  在 dsh 进程内可以解析：宿主启动时给 Node 的 ESM/CJS 解析器打补丁，把宿主依赖闭包里的包路由给 profile 树内的 importer。
- 插件 package.json 里 `@deepseek-ai/dsh*` 的 `peerDependencies` **不参与解析**，只用于兼容门：按**运行时 dsh 版本**校验，
  不满足即拦，可按 `plugin@version → runtime` 豁免。
- 这层补丁只在 dsh 进程内存在；裸 `node`（包括 `npm test`）没有。

## 2. 证据（profile 实装形态）

- `~/.dsh/profiles/dsh-tui/node_modules/` 下没有 `@deepseek-ai/`；`pnpm-workspace.yaml` 由宿主写为
  `nodeLinker: hoisted` + `autoInstallPeers: false`（`DSH/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:2550-2551`）。
- dsh-tui 0.21.3 的产物是裸说明符：`TUI/lib/bundle/chunks/chunk-UR6WAFNV.js`
  `import { writeFileAtomic, withFileLock } from "@deepseek-ai/dsh-atomic-write"`；lib 内共 import 十二个 `@deepseek-ai/*`
  （`cordis`、`dsh-agent`、`dsh-agent-instructions`、`dsh-atomic-write`、`dsh-llm`、`dsh-scope`、`dsh-session`、`dsh-skill`、
  `dsh-system-prompt`、`dsh-tool-ask-user`、`dsh-user-questions`、`schemastery`）。
- `@deepseek-ai/dsh` 的 `dependencies` 直接含 `@deepseek-ai/dsh-atomic-write` 与 `@deepseek-ai/dsh-web-app`（均 0.3.0-rc.4）。

## 3. 解析：宿主依赖闭包 + 解析器拦截

`DSH/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js`：

- `:2660-2667` `profileDependencyNames`：`dependencies + peerDependencies + optionalDependencies`。
- `:2668-2713` `collectInstallationScopePackages`：从 dsh 自身 manifest 出发对上式做 BFS，可达的每个包登记
  `{ name, packageDir, declarer, version, scope: "installation" }`（注释："the installation packages that the runtime
  resolver supplies to every profile"）。
- `:2719-2757` `createRuntimeResolution`：installation 条目 + profile 自身安装的包（`scope: "profile"`）+ 链接根，构成不可变解析表。

`DSH/node_modules/@deepseek-ai/dsh-app-boot/lib/worker/profile-resolution-bootstrap.js`：

- `:653-866` `installRuntimeInterception`：替换 Node 内部 ESM loader 的 `resolveSync`（新 Node）/`resolve` + `resolveSync`（旧，`:745-759`）与 CJS `Module._resolveFilename`。
- `:122-130` `findInterceptionLayer` 是判定谓词，`:368-397` 用它只对 importer 位于 `~/.dsh/profiles/` 树内（或链接根）的请求介入。
- `:398-460` `routeScoped`：先找 profile 自己 `node_modules` 里的本地候选（有则原生解析）；否则查解析表，命中 `installation`
  （或活动 profile 的 `profile` 条目）→ **interception**：把本次解析的 parent 偷换成 `entry.declarer`（宿主安装树内的路径）再跑原生解析；
  否则交还原生。
- `:131-139` `readPeerNames`（读插件 manifest 的 peerDependencies）只在 `:461-515` `routeLinked`（链接根）分支使用；profile 层路由不看 peer。
- `:868-871` 是 Worker 端的安装点：主线程在 `index.js:2240` 有一份同样的 `installRuntimeInterception`（`:4502` / `:4725` 调用），
  `registerWorkerResolution`（`index.js:2459-2465`）把解析表经 `setEnvironmentData` 传给 Harness 自有的 Worker，worker 端再按上式装上。
  拦截只在 dsh 进程内（主线程 + 其 Worker）存在——进程外不存在。

## 4. 兼容门：peerDependencies 的真实用途

`DSH/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js:1426-1473`：

- 插件有 `engines.dsh` → 只按它判定，peer 忽略。
- 否则对每个 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` peer 做 `satisfies(runtimeVersion, range)`（`workspace:^|~|*` 视为当前运行时）；
  任一不满足 → `evaluatePluginCompatibility` 返回 unmet，安装/激活被拦。
- 豁免：profile 的 `compatibility.json`，形如 `{"@deepseek-harness-tui/dsh-tui@0.21.3": ["0.3.0-rc.4"]}`（本机实况）。
  dsh-tui 0.21.3 的 peer range 止于 `0.3.0-rc.2`（`TSRC/package.json:324`；`:404-406` 标 optional），运行 rc.4 正是靠这条豁免放行——
  枚举一长串 dsh 版本号是在声明「兼容哪些运行时」，每个新 rc 都要扩一次或让用户豁免。

## 5. 对本仓库既有结论的修正

[dsh-tui-presets.md §2.3](dsh-tui-presets.md) 「纯 profile 树形态下 resolve 不到 `dsh-web-app`」与 §3 矛盾（rc.4 实测 `dsh-web-app` 是 dsh 的直接依赖）。
该实测很可能是在 dsh 进程外用裸 node 做的；待在 dsh 进程内复测后修订。
