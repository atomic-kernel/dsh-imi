// backend 短名加载：静态白名单 + 包内相对 URL。
//
// backend 源码是 backends/<短名>/src/index.ts，由 `tsc -p backends/tsconfig.json`
// 就地编译成 src/index.js 后加载。新增 backend 只需在上表加一行；
// 不改 package exports 或 files（files 用 backends/*/src 通配）。
// 未知短名/导入失败/缺导出都让插件加载失败，不回退。
//
// 合同类型（backend-contract §1）在此声明；backend 实现是 .js，不产生 d.ts。

/** 宿主 logger（核心透传 ctx.logger；backend 合同 §1 context.logger）。 */
export interface BackendLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/** imi_backend_start 的注入 context（backend-contract §1/§2）。 */
export interface BackendContext {
  logger: BackendLogger
  /** 核心入站回调：同步入队、永不 reject、非字符串 warn+忽略。 */
  input: (text: string) => void | Promise<void>
}

/** backend 模块合同导出（三函数；运行时校验保留，类型不取代 fail-fast）。 */
export interface BackendModule {
  imi_backend_start(config: unknown, context: BackendContext): Promise<void>
  imi_backend_stop(): Promise<void>
  imi_backend_send(text: string): Promise<boolean>
}

const BACKENDS: Readonly<Record<string, URL>> = Object.freeze({
  'fake-tui': new URL('../backends/fake-tui/src/index.js', import.meta.url),
  qq: new URL('../backends/qq/src/index.js', import.meta.url),
  wechat: new URL('../backends/wechat/src/index.js', import.meta.url),
  telegram: new URL('../backends/telegram/src/index.js', import.meta.url),
  feishu: new URL('../backends/feishu/src/index.js', import.meta.url),
  wecom: new URL('../backends/wecom/src/index.js', import.meta.url),
  dingtalk: new URL('../backends/dingtalk/src/index.js', import.meta.url),
  discord: new URL('../backends/discord/src/index.js', import.meta.url),
  slack: new URL('../backends/slack/src/index.js', import.meta.url),
  whatsapp: new URL('../backends/whatsapp/src/index.js', import.meta.url),
  manual: new URL('../backends/manual/src/index.js', import.meta.url),
})

const REQUIRED_EXPORTS: readonly string[] = Object.freeze(['imi_backend_start', 'imi_backend_stop', 'imi_backend_send'])

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Known backend short names, in table order. */
export function knownBackends(): string[] {
  return Object.keys(BACKENDS)
}

/**
 * Check the backend contract exports.
 * @param module - imported backend module.
 * @param name - backend short name for the error message.
 * @returns the same module.
 */
export function assertBackendModule(module: BackendModule, name: string): BackendModule {
  // 合同校验按成员名字符串查（.mjs 版语义）；BackendModule 是声明视图。
  const view = module as unknown as Record<string, unknown> | null | undefined
  for (const fn of REQUIRED_EXPORTS) {
    if (typeof view?.[fn] !== 'function') {
      throw new Error(`dsh-imi: backend "${name}" missing export ${fn}`)
    }
  }
  return module
}

/**
 * Import one backend by short name.
 * @param name - backend short name from config.
 * @param importModule - test seam only.
 * @returns backend module with the three contract exports.
 */
export async function loadBackend(
  name: string,
  importModule: (url: string) => Promise<BackendModule> = (url) => import(url),
): Promise<BackendModule> {
  if (typeof name !== 'string' || !Object.hasOwn(BACKENDS, name)) {
    throw new Error(`dsh-imi: unknown backend "${String(name)}"; known: ${knownBackends().join(', ')}`)
  }
  let module: BackendModule
  try {
    module = await importModule(BACKENDS[name]!.href)
  } catch (error) {
    throw new Error(`dsh-imi: cannot load backend "${name}": ${reasonOf(error)}`, { cause: error })
  }
  return assertBackendModule(module, name)
}
