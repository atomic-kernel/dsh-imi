// 普通消息统一投递（design §5）。零 DSH import；UserMessage 是 plain object。
// 已有 agent 路径全程同步；无会话路径唯一 await 是 ensureSession。
// 三条路径只在 DeliveryPath 上分叉：steer（next-step）/ wake（空闲唤醒 followup，记直接唤醒）/
// queued（/pending 排队 followup，不记直接唤醒——它不是直接唤醒）。
// content 由 admitBubble 产（text / image / file 块，media.md §4.3）；本模块不看部件。

import { randomUUID } from 'node:crypto'
import type { FileAttachmentRef, ImageAttachmentRef, Logger } from '../host.js'
import type { InputBeginOptions } from '../output/machine.js'
import type { QueuedMeta } from '../output/delivery.js'

/** 投递给宿主的消息内容：text / image / file 块按用户看到的顺序（与 DSH UserMessage.content 同形，本地收窄视图）。 */
export type UserContent = Array<
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: ImageAttachmentRef }
  | { type: 'file'; attachment: FileAttachmentRef }
>

/** 投递给宿主的 UserMessage 形状（plain object；agent.steer/followup 消费）。 */
export interface UserMessage {
  id: string
  role: 'user'
  content: UserContent
  source: { kind: 'user' }
}

/** 宿主 agent 的投递面（host.Agent 的 steer/followup 投递子集）。
 *  方法缺失时与 .mjs 版同路径：直调抛 TypeError → 调用处 catch → warn + 投递失败。 */
export interface DeliveryAgent {
  status: string
  steer(message: UserMessage): void
  followup(message: UserMessage): void
}

export interface DeliveryDeps {
  session: {
    currentAgent(): (DeliveryAgent & { status: string }) | null
    ensureSession(): Promise<DeliveryAgent & { status: string }>
  }
  output: {
    inputBegin(id: string, options?: InputBeginOptions): boolean
    noteDirectWake(id: string): void
    clearDirectWake(id: string): void
    inputDeliveryFailed(id: string, reason: string): void
  }
  logger: Logger
  isClosed: () => boolean
}

/** 投递路径（input 层概念）。 */
type DeliveryPath = 'steer' | 'wake' | 'queued'

export function makeUserMessage(content: UserContent): UserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content,
    source: { kind: 'user' },
  }
}

/** 台账登记：路径 → inputBegin 选项（queued 带排队消息的正文与媒体摘要，machine 据此跳过用户输入原因与 restart）。 */
function inputBeginFor(deps: DeliveryDeps, message: UserMessage, path: DeliveryPath, queued?: QueuedMeta): boolean {
  if (path === 'queued') {
    return deps.output.inputBegin(message.id, { steer: false, queued })
  }
  return deps.output.inputBegin(message.id, { steer: path === 'steer' })
}

/**
 * 宿主投递（调用点保证同步段内）：路径 steer → agent.steer；wake/queued → agent.followup。
 * 宿主同步抛错 → inputDeliveryFailed（steer 用「投递失败」，followup 用「会话不可用」）。
 * @returns 是否投递成功
 */
function deliverNow(deps: DeliveryDeps, agent: DeliveryAgent, message: UserMessage, path: DeliveryPath): boolean {
  const { output, logger } = deps
  if (path === 'steer') {
    try {
      agent.steer(message)
    } catch (error) {
      logger.warn('[dsh-imi:input] steer failed: %o', error)
      output.inputDeliveryFailed(message.id, '投递失败')
      return false
    }
    return true
  }
  if (path === 'wake') output.noteDirectWake(message.id)
  let delivered = true
  try {
    agent.followup(message)
  } catch (error) {
    logger.warn('[dsh-imi:input] followup failed: %o', error)
    output.inputDeliveryFailed(message.id, '会话不可用')
    delivered = false
  }
  if (path === 'wake' && agent.status === 'idle') output.clearDirectWake(message.id)
  return delivered
}

/**
 * /pending add：把消息排到 next-turn（commands-and-config `/pending`）。同步；agent 由 inTurn 门禁
 * 保证存在，缺失按失败。`queued` 是 /pending list 用的摘要（正文预览 + 图片宿主路径 + 文件名）。
 * @returns 同步投递是否成功（false = 未登记或宿主抛错，失败提示已由 machine 发出）
 */
export function deliverQueued(deps: DeliveryDeps, content: UserContent, queued: QueuedMeta): boolean {
  const agent = deps.session.currentAgent()
  if (agent === null) return false
  const message = makeUserMessage(content)
  // ---- 同一同步段：从这里到投递结束禁止 await ----
  return inputBeginFor(deps, message, 'queued', queued) && deliverNow(deps, agent, message, 'queued')
}

export async function deliverMessage(deps: DeliveryDeps, content: UserContent): Promise<void> {
  const agent = deps.session.currentAgent()
  const message = makeUserMessage(content)

  if (agent !== null) {
    const path: DeliveryPath = agent.status === 'running' ? 'steer' : 'wake'
    // ---- 同一同步段：从这里到投递结束禁止 await ----
    if (inputBeginFor(deps, message, path)) deliverNow(deps, agent, message, path)
    return
  }

  if (!inputBeginFor(deps, message, 'wake')) return
  let created: DeliveryAgent
  try {
    created = await deps.session.ensureSession()
  } catch (error) {
    deps.logger.warn('[dsh-imi:input] ensureSession failed: %o', error)
    deps.output.inputDeliveryFailed(message.id, '会话不可用')
    return
  }
  if (deps.isClosed()) return
  // ---- 同一同步段：从这里到投递结束禁止 await ----
  deliverNow(deps, created, message, 'wake')
}
