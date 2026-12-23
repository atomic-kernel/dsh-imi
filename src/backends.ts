// backend 短名加载：静态白名单 + 包内相对 URL。
//
// backend 源码是 backends/<短名>/src/index.ts，与核心同一次 `tsc -p tsconfig.build.json`
// 按仓库目录镜像编译到 dist/backends/<短名>/src/index.js；本文件编译后位于
// dist/src/backends.js，所以表里的相对路径是 ../backends/<短名>/src/index.js。
// 新增 backend 只需在上表加一行；不改 package exports 或 files（files 已含 dist）。
// 未知短名/导入失败/缺导出都让插件加载失败，不回退。
//
// 合同类型（backend-contract §1）在此声明；backend 以编译后的 .js 加载，其 .d.ts 不随包发布。

/** 宿主 logger（核心透传 ctx.logger；backend 合同 §1 context.logger）。 */
export interface BackendLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
}

/**
 * 一条气泡的部件（backend-contract §16）：数组顺序 = 用户看到 / 收到的顺序。
 * 不变量：不出现连续的 text 部件——相邻文字必须合并成一个（多段用 `\n` 连接），
 * 这样「第一个部件是不是 text」「是否恰好一个 text」才有确定含义。
 * 由调用方保证（入站 backend、出站核心）；被调用方不检查、不合并。
 */
export type BubblePart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Uint8Array; mediaType?: string; name?: string }  // 入站：平台字节
  | { type: 'image'; path: string; name?: string }                          // 出站：宿主路径
  | { type: 'file'; path: string; name?: string }                           // 入站：stage 路径；出站：宿主路径

/** 一条气泡 = 一条逻辑消息（入站一次 input / 出站一次 send）。 */
export type Bubble = readonly BubblePart[]

/** 纯文本气泡：实时旁路、状态气泡、失败补偿等只有一段文字的场合。 */
export function textBubble(text: string): Bubble {
  return [{ type: 'text', text }]
}

/**
 * 信任边界上的形状检查（backend-contract §2）：数组且每项 type ∈ {text, image, file}。
 * 只看部件类型，不查载荷字段——畸形载荷由 backend 负责，漏过去也走事件循环的逐事件 catch。
 */
export function isBubble(value: unknown): value is Bubble {
  return Array.isArray(value) && value.every(part => {
    if (part === null || typeof part !== 'object') return false
    const type = (part as { type?: unknown }).type
    return type === 'text' || type === 'image' || type === 'file'
  })
}

/**
 * 入站媒体暂存（backend-contract §16 `stage`）：核心实现并经 start context 注入，
 * backend 把平台下载流原样交进来（字节模式的异步可迭代），拿到临时文件绝对路径放进气泡。
 */
export type StageFn = (name: string, data: AsyncIterable<Uint8Array>) => Promise<string>

/** imi_backend_start 的注入 context（backend-contract §1/§2）。 */
export interface BackendContext {
  logger: BackendLogger
  /** 核心入站回调：两参必填，`[]` 表示空（无引用传 `[]`）；bubble 与 quote 至少一个有可见部件，两者都空核心 warn + 丢弃。
   *  同步入队、永不 reject；非气泡（非数组 / 未知部件类型）先删暂存文件再 warn + 忽略。 */
  input: (bubble: Bubble, quote: Bubble) => void | Promise<void>
  /** 入站媒体暂存（§16）。 */
  stage: StageFn
}

/** backend 模块合同导出（三函数；运行时校验保留，类型不取代 fail-fast）。 */
export interface BackendModule {
  imi_backend_start(config: unknown, context: BackendContext): Promise<void>
  imi_backend_stop(): Promise<void>
  /** 一次调用 = 一条逻辑气泡（§1/§16）；核心保证传入的 bubble 满足不变量。 */
  imi_backend_send(bubble: Bubble): Promise<boolean>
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
