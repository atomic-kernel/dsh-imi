// dsh-imi Cordis 插件入口：只做 composition root + 单实例守卫 + shutdown effect。
// 装配顺序/失败语义在 lifecycle.mjs；这里静态 import 驱动全部模块工厂。
// 零 DSH import：宿主能力全部来自 ctx；模块只接收 ctx/注入对象。

import { parseConfig } from './config.js'
import { createInstanceGuard, createRuntime } from './lifecycle.js'
import { loadBackend } from './backends.js'
import { createEventQueue } from './events/queue.js'
import { createEventLoop } from './events/loop.js'
import { createMachine } from './output/machine.js'
import { render } from './output/render.js'
import { footer, formatCtx } from './output/footer.js'
import {
  expandAssistantStream,
  isTokenDelta,
  firstRecordTime,
  firstTokenTime,
} from './output/stream.js'
import { computeTtft, computeTps, computeThinkingMs } from './output/metrics.js'
import { createSessionController } from './session/index.js'
import { createInteractions } from './interactions/index.js'
import { createInputController } from './input/index.js'
import { createPresetController } from './presets/index.js'
import { createCuaController } from './cua.js'
import type { HostContext } from './host.js'

export const name = 'dsh-imi'

// bot profile = dsh-base（服务齐全）。除 workingDirectory 外全部 required：缺失时插件不加载，
// 不静默降级成 `--`。workingDirectory 自 DSH 0.2.1-alpha.2 才有，消费点都是可选访问
// （header.cwd → workingDirectory → state.cwd 回退链），不列入 inject，老版 DSH 上插件才加载得起来。
export const inject = [
  'agents',
  'commands',
  'sessionPersistence',
  'sessionProjections',
  'tokenMeter',
  'permissionPresets',
  'skills',
  'llm',
  'agentDefaultModel',
  'agentPresets',
  'loader',
  'attachments',
]

const STREAM = Object.freeze({
  expandAssistantStream,
  isTokenDelta,
  firstRecordTime,
  firstTokenTime,
})
const METRICS = Object.freeze({ computeTtft, computeTps, computeThinkingMs })

const MODULES = Object.freeze({
  loadBackend,
  createEventQueue,
  createEventLoop,
  createMachine,
  createSessionController,
  createInteractions,
  createInputController,
  createPresetController,
  createCuaController,
  render,
  footer,
  formatCtx,
  stream: STREAM,
  metrics: METRICS,
})

const guard = createInstanceGuard()

/**
 * Cordis plugin entry.
 * @param ctx - host context.
 * @param rawConfig - flat plugin row config.
 */
export async function apply(ctx: HostContext, rawConfig: unknown): Promise<void> {
  guard.claim()
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined
  try {
    const { raw, core } = parseConfig(rawConfig)
    runtime = await createRuntime({ ctx, raw, core, modules: MODULES })
    ctx.effect(() => async () => {
      try {
        await runtime?.shutdown()
      } finally {
        guard.release()
      }
    })
    ctx.logger.info(`dsh-imi: ready (backend=${core.backend})`)
  } catch (error) {
    try {
      await runtime?.shutdown()
    } catch {
      // runtime.shutdown logs internally; keep the original apply error.
    }
    guard.release()
    throw error
  }
}
