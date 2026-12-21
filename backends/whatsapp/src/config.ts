// WhatsApp backend 的配置校验（设计 §5.1）和凭据环境变量（设计 whatsapp-env-credentials.md §2）。
//
// 纯函数：不读磁盘、不读环境变量以外的运行时状态、不打印配置值（手机号和 JID 是个人信息），
// 也不打印凭据的内容（它等同于账号的私钥）。

export const TAG = 'dsh-imi whatsapp'
/** 登录脚本输出的凭据所在的环境变量。 */
export const CREDENTIALS_ENV = 'DSH_IMI_WHATSAPP_CREDENTIALS'
/** 登录脚本的运行方法；要在 dsh-imi 的包根目录（有 package.json 的那一层）下运行。 */
export const LOGIN_COMMAND = 'node dist/backends/whatsapp/login/login.js'

const PHONE_NUMBER = /^\+?[1-9]\d{4,14}$/
const USER_JID = /^(\d{5,32})@(s\.whatsapp\.net|c\.us|lid)$/i

export interface BackendConfig {
  /** 归一成 JID 的名单；为空表示只响应账号所有者本人（设计 §3.3）。 */
  readonly allowedUsers: readonly string[]
}

/**
 * 把一项名单归一成 JID：手机号（可带 `+`）、`<数字>@s.whatsapp.net`、`<数字>@lid`
 * （`@c.us` 当作 `s.whatsapp.net` 的旧写法）。不合法时返回 null。
 */
export function normalizeAllowedUser(entry: unknown): string | null {
  if (typeof entry !== 'string') return null
  const value = entry.trim()
  if (PHONE_NUMBER.test(value)) return `${value.replace(/^\+/, '')}@s.whatsapp.net`
  const match = USER_JID.exec(value)
  if (!match) return null
  const server = match[2]!.toLowerCase()
  return `${match[1]}@${server === 'c.us' ? 's.whatsapp.net' : server}`
}

function invalid(key: string, expected: string): never {
  throw new Error(`${TAG}: 配置项 "${key}" 无效：应为${expected}`)
}

function parseAllowedUsers(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) invalid('allowedUsers', '手机号或 JID 的数组')
  const allowed: string[] = []
  for (const entry of value) {
    const jid = normalizeAllowedUser(entry)
    // 错误信息不回显这一项的内容。
    if (jid === null) invalid('allowedUsers', '手机号（如 8613800138000）或 JID（如 <数字>@s.whatsapp.net、<数字>@lid）的数组')
    if (!allowed.includes(jid)) allowed.push(jid)
  }
  return allowed
}

/**
 * 校验 backend 自己的配置键；不认识的键（包括核心的键）忽略。
 * 出错时抛出带键名的 Error，让插件加载失败。
 */
export function parseBackendConfig(raw: unknown): BackendConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${TAG}: 配置无效：应为对象`)
  }
  const record = raw as Record<string, unknown>
  return Object.freeze({ allowedUsers: Object.freeze(parseAllowedUsers(record.allowedUsers)) })
}

/**
 * 读取凭据环境变量的内容。未设置或全是空白时抛错，并说明怎样登录。
 * 错误信息里只有变量名和登录脚本的运行方法，从不含变量的值。
 */
export function credentialsText(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[CREDENTIALS_ENV]
  if (value === undefined || value.trim() === '') {
    throw new Error(
      `${TAG}: 未设置环境变量 ${CREDENTIALS_ENV}。请在 dsh-imi 的包根目录运行 ${LOGIN_COMMAND} 扫码登录，再按它输出的 export 命令设置环境变量后启动 dsh`,
    )
  }
  return value
}
