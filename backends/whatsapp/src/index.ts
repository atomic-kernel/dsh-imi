// WhatsApp backend 的公共接口：合同要求的三个导出（backend-contract §1）。
//
// 核心通过 start 的 context 注入 logger 和入站回调 input；backend 不 import 核心的运行时模块。
// 凭据只从环境变量 DSH_IMI_WHATSAPP_CREDENTIALS 读取（设计 whatsapp-env-credentials.md §4），只在 start 里读取，
// 所以没设置它或者没安装 Baileys 时本模块也能被加载。运行时不写任何文件。

import { credentialsText, parseBackendConfig } from './config.js'
import type { RuntimeLogger } from './log.js'
import { createRuntime } from './runtime.js'
import type { Runtime } from './runtime.js'
import { loadBaileys, openSession, restoreAuth } from './session.js'

export interface BackendContext {
  logger: RuntimeLogger
  input: (text: string) => unknown
}

let runtime: Runtime | null = null
let starting = false

export async function imi_backend_start(config: unknown, context: BackendContext): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime !== null || starting) throw new Error('dsh-imi whatsapp: backend already started')
  starting = true
  try {
    // 配置错误、没有设置凭据、凭据无效、没安装 Baileys 都在这里抛出，让插件加载失败。
    // 先检查凭据环境变量再导入 Baileys：没有登录时的错误信息更有用。
    const parsed = parseBackendConfig(config)
    const text = credentialsText(process.env)
    const sdk = await loadBaileys()
    const auth = await restoreAuth(sdk, text)
    const next = createRuntime({ config: parsed, auth, logger, input, openSession })
    await next.start()
    runtime = next
  } finally {
    starting = false
  }
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null
  if (current !== null) await current.stop()
}

export async function imi_backend_send(text: string): Promise<boolean> {
  if (runtime === null) return false
  try {
    return await runtime.send(text)
  } catch {
    // 投递失败不向核心抛出。
    return false
  }
}
