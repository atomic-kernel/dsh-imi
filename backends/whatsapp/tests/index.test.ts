import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import * as backend from '../src/index.js'
import { CREDENTIALS_ENV, LOGIN_COMMAND } from '../src/config.js'
import { SDK_MISSING_MESSAGE } from '../src/session.js'
import { createLogger } from './helpers.js'

function context(): backend.BackendContext {
  return { logger: createLogger(), input: () => undefined }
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
    assert.equal(await backend.imi_backend_send('x'), false)
    await backend.imi_backend_stop()
    // 失败后的状态已复位：再次 start 得到同样的错误，而不是 already started。
    await assert.rejects(backend.imi_backend_start({}, context()), /未设置/)
  })
})

test('index: 未 start、已 stop 时 send 返回 false', async () => {
  assert.equal(await backend.imi_backend_send('x'), false)
  await backend.imi_backend_stop()
  assert.equal(await backend.imi_backend_send('x'), false)
})

test('源码: 不引用文件系统，也没有凭据目录、凭据文件或协议库的文件式存储', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const sources = ['src', 'login'].flatMap((dir) =>
    readdirSync(join(root, dir))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => join(dir, name)),
  )
  assert.ok(sources.includes('src/index.ts') && sources.includes('login/login.ts'))
  for (const name of sources) {
    const text = readFileSync(join(root, name), 'utf8')
    assert.equal(/['"](node:)?fs(\/promises)?['"]/.test(text), false, `${name} 引用了文件系统`)
    for (const forbidden of ['.dsh-imi', 'authDir', 'creds.json', 'whatsapp-auth', 'useMultiFileAuthState']) {
      assert.equal(text.includes(forbidden), false, `${name} 含有 ${forbidden}`)
    }
  }
})
