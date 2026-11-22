// dsh-imi Cordis 插件入口：只做 composition root + 单实例守卫 + shutdown effect。
// 装配顺序/失败语义在 lifecycle.mjs；这里静态 import 驱动全部模块工厂。
// 零 DSH import：宿主能力全部来自 ctx；模块只接收 ctx/注入对象。

import { parseConfig } from './config.mjs'
import { createInstanceGuard, createRuntime } from './lifecycle.mjs'
import { loadBackend } from './backends.mjs'
import { bindCoreInput } from './port.mjs'
import { createMachine } from './output/machine.mjs'
import { render } from './output/render.mjs'
import { footer, formatCtx } from './output/footer.mjs'
import {
  expandAssistantStream,
  isTokenDelta,
  firstRecordTime,
  firstTokenTime,
} from './output/stream.mjs'
import { computeTtft, computeTps, computeThinkingMs } from './output/metrics.mjs'
import { createSessionController } from './session/index.mjs'
import { createInteractions } from './interactions/index.mjs'
import { createInputController } from './input/index.mjs'
import { createPresetController } from './presets/index.mjs'

export const name = 'dsh-imi'

// bot profile = dsh-base（服务齐全）。全部 required：缺失时插件不加载，
// 不静默降级成 `--`。
export const inject = [
  'agents',
  'commands',
  'sessionPersistence',
  'sessionProjections',
  'tokenMeter',
  'workingDirectory',
  'permissionPresets',
  'skills',
  'llm',
  'agentDefaultModel',
  'agentPresets',
  'loader',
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
  bindCoreInput,
  createMachine,
  createSessionController,
  createInteractions,
  createInputController,
  createPresetController,
  render,
  footer,
  formatCtx,
  stream: STREAM,
  metrics: METRICS,
})

const guard = createInstanceGuard()

/**
 * Cordis plugin entry.
 * @param {object} ctx - host context.
 * @param {object} rawConfig - flat plugin row config.
 */
export async function apply(ctx, rawConfig) {
  guard.claim()
  let runtime
  try {
    const { raw, core } = parseConfig(rawConfig)
    runtime = await createRuntime({ ctx, raw, core, modules: MODULES })
    ctx.effect(() => async () => {
      try {
        await runtime.shutdown()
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
