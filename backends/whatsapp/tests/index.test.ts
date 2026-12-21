import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Bubble } from '../../../src/backends.js'
import * as backend from '../src/index.js'
import { textBubble } from '../../shared/src/bubble.js'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from '../src/config.js'
import { SDK_MISSING_MESSAGE } from '../src/session.js'
import { createLogger } from './helpers.js'

function context(): backend.BackendContext {
  return { logger: createLogger(), input: () => undefined, stage: async () => '' }
}

/** 在 `run` 运行期间把凭据环境变量设为 `value`（undefined 表示删除），结束后恢复原值。 */
async function withCredentials(value: string | undefined, run: () => Promise<void>): Promise<void> {
  const previous = process.env[CREDENTIALS_ENV]
  if (value === undefined) delete process.env[CREDENTIALS_ENV]
  else process.env[CREDENTIALS_ENV] = value
  try {
    await run()
  } finally {
    if (previous === undefined) delete process.env[CREDENTIALS_ENV]
    else process.env[CREDENTIALS_ENV] = previous
  }
}

test('index: 只导出合同要求的三个函数', () => {
  assert.deepEqual(Object.keys(backend).sort(), ['imi_backend_send', 'imi_backend_start', 'imi_backend_stop'])
})

test('index: 缺 logger 或 input 时 start 抛错', async () => {
  await assert.rejects(backend.imi_backend_start({}, undefined as unknown as backend.BackendContext), /missing context.logger/)
  await assert.rejects(backend.imi_backend_start({}, { logger: createLogger() } as unknown as backend.BackendContext), /missing context.input/)
  await assert.rejects(backend.imi_backend_start({}, { logger: createLogger(), input: () => undefined } as unknown as backend.BackendContext), /missing context.stage/)
})

test('index: 未设置凭据环境变量时 start 抛出含变量名和登录命令的错误，此时还没有加载 Baileys', async () => {
  // 本仓库的测试环境没有安装 Baileys：如果 start 先去加载它，得到的会是「未安装」的错误。
  for (const value of [undefined, '', '   ']) {
    await withCredentials(value, async () => {
      await assert.rejects(
        backend.imi_backend_start({}, context()),
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes(CREDENTIALS_ENV) &&
          error.message.includes('未设置') &&
          error.message.includes(LOGIN_COMMAND) &&
          !error.message.includes(SDK_MISSING_MESSAGE),
        JSON.stringify(value),
      )
    })
  }
})

test('index: 配置错误时 start 抛出带键名的错误', async () => {
  await assert.rejects(backend.imi_backend_start({ allowedUsers: 'everyone' }, context()), /"allowedUsers"/)
  await assert.rejects(backend.imi_backend_start(null, context()), /配置无效/)
})

test('index: 设置了凭据但没安装 Baileys 时 start 抛出带安装命令的错误', async (t) => {
  // 装了 Baileys 的环境里跳过：那会真的去连接 WhatsApp。
  const installed = await import('@whiskeysockets/baileys').then(() => true, () => false)
  if (installed) return t.skip('Baileys 已安装')
  await withCredentials('{"creds":{},"keys":{}}', async () => {
    await assert.rejects(backend.imi_backend_start({}, context()), (error: unknown) => error instanceof Error && error.message === SDK_MISSING_MESSAGE)
  })
})

test('index: start 失败之后 send 返回 false，stop 没有副作用，之后可以再次 start', async () => {
  await withCredentials(undefined, async () => {
    await assert.rejects(backend.imi_backend_start({}, context()), /未设置/)
    assert.equal(await backend.imi_backend_send(textBubble('x')), false)
    await backend.imi_backend_stop()
    // 失败后的状态已复位：再次 start 得到同样的错误，而不是 already started。
    await assert.rejects(backend.imi_backend_start({}, context()), /未设置/)
  })
})

test('index: 未 start、已 stop 时 send 返回 false', async () => {
  assert.equal(await backend.imi_backend_send(textBubble('x')), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send(textBubble('x')), false)
  assert.equal(await backend.imi_backend_send('x' as unknown as Bubble), false)
})

test('源码: 运行时不写磁盘，只有 runtime.ts 为出站媒体读文件；没有凭据目录、凭据文件或协议库的文件式存储；stage 与气泡原样交给 runtime', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const sources = new Map(
    ['src', 'login'].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => [`${dir}/${name}`, readFileSync(join(root, dir, name), 'utf8')] as const),
    ),
  )
  assert.ok(sources.has('src/index.ts') && sources.has('login/login.ts'))
  for (const [name, text] of sources) {
    for (const forbidden of ['.dsh-imi', 'authDir', 'creds.json', 'whatsapp-auth', 'useMultiFileAuthState']) {
      assert.equal(text.includes(forbidden), false, `${name} 含有 ${forbidden}`)
    }
    // 合同 §16 / backends/README §8：backend 自己不写任何文件
    assert.doesNotMatch(text, /\b(writeFile|appendFile|mkdir|mkdtemp|createWriteStream|rename|unlink|rm|rmSync)\b/, `${name} 不得写文件系统`)
    // 读文件系统只允许出现在 runtime.ts：出站媒体的 stat + createReadStream
    if (name !== 'src/runtime.ts') assert.doesNotMatch(text, /from\s+['"]node:fs/, `${name} 不得读文件系统`)
  }
  const runtime = sources.get('src/runtime.ts')!
  assert.match(runtime, /import \{ createReadStream \} from 'node:fs'/)
  assert.match(runtime, /import \{ stat \} from 'node:fs\/promises'/)
  const index = sources.get('src/index.ts')!
  assert.match(index, /createRuntime\(\{ config: parsed, auth, logger, input, stage, openSession \}\)/, "the core's stage reaches the runtime")
  assert.match(index, /runtime\.send\(bubble\)/, 'imi_backend_send forwards the bubble untouched')
  assert.doesNotMatch(index, /bubbleToText/, 'the text-only fallback is gone')
})
