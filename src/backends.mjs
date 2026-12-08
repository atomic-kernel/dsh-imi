// backend 短名加载：静态白名单 + 包内相对 URL。
//
// 新增 backend 只需在上表加一行并放到 backends/<短名>/src/index.mjs；
// 不改 package exports 或 files（files 用 backends/*/src 通配）。
// 未知短名/导入失败/缺导出都让插件加载失败，不回退。

const BACKENDS = Object.freeze({
  'fake-tui': new URL('../backends/fake-tui/src/index.mjs', import.meta.url),
  qq: new URL('../backends/qq/src/index.mjs', import.meta.url),
  wechat: new URL('../backends/wechat/src/index.mjs', import.meta.url),
  telegram: new URL('../backends/telegram/src/index.mjs', import.meta.url),
  feishu: new URL('../backends/feishu/src/index.mjs', import.meta.url),
})

const REQUIRED_EXPORTS = Object.freeze(['imi_backend_start', 'imi_backend_stop', 'imi_backend_send'])

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Known backend short names, in table order. */
export function knownBackends() {
  return Object.keys(BACKENDS)
}

/**
 * Check the backend contract exports.
 * @param {object} module - imported backend module.
 * @param {string} name - backend short name for the error message.
 * @returns {object} the same module.
 */
export function assertBackendModule(module, name) {
  for (const fn of REQUIRED_EXPORTS) {
    if (typeof module?.[fn] !== 'function') {
      throw new Error(`dsh-imi: backend "${name}" missing export ${fn}`)
    }
  }
  return module
}

/**
 * Import one backend by short name.
 * @param {string} name - backend short name from config.
 * @param {(url: string) => Promise<object>} [importModule] - test seam only.
 * @returns {Promise<object>} backend module with the three contract exports.
 */
export async function loadBackend(name, importModule = (url) => import(url)) {
  if (typeof name !== 'string' || !Object.hasOwn(BACKENDS, name)) {
    throw new Error(`dsh-imi: unknown backend "${String(name)}"; known: ${knownBackends().join(', ')}`)
  }
  let module
  try {
    module = await importModule(BACKENDS[name].href)
  } catch (error) {
    throw new Error(`dsh-imi: cannot load backend "${name}": ${reasonOf(error)}`, { cause: error })
  }
  return assertBackendModule(module, name)
}
