// Test-only DSH plugin: registers the manual model route used by the L4 harness.
//
// The plugin is loaded from a repository file URL, so a bare
// `@deepseek-ai/dsh-llm` specifier would resolve from the repository, not from
// the running DSH installation. Resolve the package through DSH_INSTALL_DIR,
// which the harness sets before boot. The plugin must not import `src/`.

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { modelController } from './controller.mjs'

function resolveDshLlm() {
  const install = process.env.DSH_INSTALL_DIR?.trim()
  if (install === undefined || install === '') {
    throw new Error('manual-model plugin: DSH_INSTALL_DIR is required')
  }
  const require = createRequire(join(install, 'package.json'))
  return pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
}

const { LlmAdapter } = await import(resolveDshLlm())

export const name = 'manual-model'
export const inject = ['llm']

export const MANUAL_MODEL_ROUTE = 'manual-model'
export const MANUAL_MODEL_CONTEXT_WINDOW = 128_000
export const MANUAL_MODEL_DEFAULT_MAX_TOKENS = 8192

const ABORT_FAILURE = Object.freeze({ message: 'manual model aborted', code: 'ABORTED' })

function abortedFinish() {
  return { type: 'finish', reason: { kind: 'aborted', failure: ABORT_FAILURE } }
}

export class ManualModelAdapter extends LlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: 'Manual model' }
  }

  async resolveModel(provider, model) {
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

  async listModels(provider) {
    return [await this.resolveModel(provider, MANUAL_MODEL_ROUTE)]
  }

  async *stream(options) {
    const request = modelController.enqueue(options)
    let failure

    try {
      const outcome = await request.ready
      if (outcome.aborted) {
        yield abortedFinish()
        return
      }

      for await (const chunk of request.chunks) yield chunk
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

export function apply(ctx) {
  ctx.effect(() => ctx.llm.registerAdapter(
    [MANUAL_MODEL_ROUTE],
    new ManualModelAdapter(),
  ))
}
