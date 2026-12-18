// dingtalk backend 的合同表面：只导出 imi_backend_start / imi_backend_stop / imi_backend_send。
//
// 官方 SDK dingtalk-stream 只在 imi_backend_start 内部动态导入：模块顶层不引用它，编译期也不
// 依赖它的类型（说明符用变量），没有安装 SDK 时模块照样能被加载。

import { parseConfig } from './config.js'
import { createRuntime } from './runtime.js'
import type { Input, Logger, Runtime, StreamSdk } from './runtime.js'
import { isRecord, prop, reasonOf } from './util.js'

const ERROR_PREFIX = 'dsh-imi dingtalk: '
const SDK_SPECIFIER = 'dingtalk-stream'
/** SDK 是 dsh-imi 的运行时依赖，正常安装后就有；缺失时提示重新安装。 */
const SDK_INSTALL_HINT = 'npm install'

let runtime: Runtime | null = null
let starting = false

async function loadSdk(): Promise<StreamSdk> {
  try {
    return (await import(SDK_SPECIFIER)) as unknown as StreamSdk
  } catch (error) {
    if (prop(error, 'code') === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(
        `${ERROR_PREFIX}未安装 ${SDK_SPECIFIER}。请在已安装的 dsh-imi 包目录执行：${SDK_INSTALL_HINT}`,
        { cause: error },
      )
    }
    throw new Error(`${ERROR_PREFIX}加载 ${SDK_SPECIFIER} 失败：${reasonOf(error)}`, { cause: error })
  }
}

export async function imi_backend_start(config: unknown, context: unknown): Promise<void> {
  const view = isRecord(context) ? context : {}
  const logger = prop(view, 'logger') as Partial<Logger> | undefined
  if (typeof logger?.info !== 'function' || typeof logger?.warn !== 'function') {
    throw new Error(`${ERROR_PREFIX}imi_backend_start: missing context.logger`)
  }
  const input = prop(view, 'input')
  if (typeof input !== 'function') throw new Error(`${ERROR_PREFIX}imi_backend_start: missing context.input`)
  if (runtime !== null || starting) throw new Error(`${ERROR_PREFIX}backend already started`)

  starting = true
  try {
    const parsed = parseConfig(config)
    const sdk = await loadSdk()
    const next = createRuntime({ config: parsed, logger: logger as Logger, input: input as Input, sdk })
    try {
      next.start()
    } catch (error) {
      next.stop()
      throw error
    }
    runtime = next
  } finally {
    starting = false
  }
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // 之后的 send 立即观察到「未运行」
  current?.stop()
}

export async function imi_backend_send(text: string): Promise<boolean> {
  return runtime === null ? false : runtime.send(text)
}
