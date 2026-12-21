// Test-only DSH plugin: registers the manual model route used by the L4 harness.
//
// The plugin is loaded from a repository file URL, so a bare
// `@deepseek-ai/dsh-llm` specifier would resolve from the repository, not from
// the running DSH installation. Resolve the package through DSH_INSTALL_DIR,
// which the harness sets before boot. The plugin must not import `src/`.

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { modelController, type ModelRequestOptions } from './controller.js'
import type { FinishChunk, StreamChunk } from './parts.js'

function resolveDshLlm(): string {
  const install = process.env.DSH_INSTALL_DIR?.trim()
  if (install === undefined || install === '') {
    throw new Error('manual-model plugin: DSH_INSTALL_DIR is required')
  }
  const require = createRequire(join(install, 'package.json'))
  return pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
}

// The base class comes from the running DSH installation through a dynamic
// import, so it is untyped here; the overrides below mirror the adapter
// contract (`LlmAdapter`) by hand.
const { LlmAdapter } = await import(resolveDshLlm())

export const name = 'manual-model'
export const inject = ['llm']

export const MANUAL_MODEL_ROUTE = 'manual-model'
export const MANUAL_MODEL_CONTEXT_WINDOW = 128_000
export const MANUAL_MODEL_DEFAULT_MAX_TOKENS = 8192

const ABORT_FAILURE = Object.freeze({ message: 'manual model aborted', code: 'ABORTED' })

function abortedFinish(): FinishChunk {
  return { type: 'finish', reason: { kind: 'aborted', failure: ABORT_FAILURE } }
}

export class ManualModelAdapter extends LlmAdapter {
  providerInfo(provider: string) {
    return { id: provider, name: 'Manual model' }
  }

  async resolveModel(provider: string, model: string) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: MANUAL_MODEL_CONTEXT_WINDOW },
      defaultMaxTokens: MANUAL_MODEL_DEFAULT_MAX_TOKENS,
      reasoning: {
        efforts: [
          { id: 'off', name: 'Off' },
          { id: 'max', name: 'Max' },
        ],
        defaultEffort: 'max',
      },
    }
  }

  async listModels(provider: string) {
    return [await this.resolveModel(provider, MANUAL_MODEL_ROUTE)]
  }

  async *stream(options: ModelRequestOptions): AsyncGenerator<StreamChunk> {
    const request = modelController.enqueue(options)
    let failure: unknown

    try {
      const outcome = await request.ready
      if (outcome.aborted) {
        yield abortedFinish()
        return
      }

      // respond() compiles the chunks synchronously before ready resolves.
      for await (const chunk of request.chunks!) yield chunk
    } catch (error) {
      if (request.signal.aborted || options?.signal?.aborted === true) {
        yield abortedFinish()
        return
      }
      failure = error
      throw error
    } finally {
      request.finish(failure)
    }
  }
}

/** Structural subset of the cordis plugin context this plugin uses. */
interface PluginContext {
  effect(callback: () => unknown): void
  llm: {
    registerAdapter(routes: string[], adapter: ManualModelAdapter): unknown
  }
}

export function apply(ctx: PluginContext): void {
  ctx.effect(() => ctx.llm.registerAdapter(
    [MANUAL_MODEL_ROUTE],
    new ManualModelAdapter(),
  ))
}
