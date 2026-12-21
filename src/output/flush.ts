// 定稿管道（fifo-restructure §3.2–§3.4）：window→fifo 迁移与 flush 渲染。
// 从 machine.ts 抽出的单一职责模块（§8）；不读 host、不改 delivery/calls。
//
// 窄视图注入：state 是 machine 的结构窄视图（window/fifo/zero/status/configuredSec
// 经 machine 引用活读——zero/status/configuredSec 会被整体重赋值，不能在视图上快照）；
// deps 是 createMachine 的注入（clock/pushEvent/render/prefsSnapshot/footer）；
// deliveryEmpty/currentCtx/enqueue 是 machine 提供的三个钩子。
//
// 定稿产物是一个逻辑气泡（Bubble，media.md §5.3）：各块 parts 按序拼接、块间插 separator
// text 部件、末尾追加 footer 后与相邻 text 合并；无媒体时就是 [text(正文 + footer)]，与旧的
// 字符串拼接送等价。deps.readable（宿主路径可读判定）透传给 render，抽图 / 出文件部件用。
//
// 三条 pump 纪律（fifo-restructure §3.4，两条方向相反）：
//   pump 只 flushFifo，永不迁移窗口块（0 间隔下并行 B 不被连带封口）；
//   drainWindow 静默迁移，不逐块 pump（step/start、turn/start、idle 边界合并为一次 flush）；
//   step/end 的未结束 B 逐块 enterFifo（逐块结算——现行行为，step/end 不在合并边界清单内）。

import type { Bubble, BubblePart } from '../backends.js'
import type { CoreEvent } from '../events/queue.js'
import { cancelTimer, ensureTimer, isEmpty as fifoEmpty, push as fifoPush, spliceAll, type FifoMachineView, type FifoState } from './fifo.js'
import { footerSeparator, hasVisibleParts, joinPartSections, sectionSeparator, textPart } from './format.js'
import { isLiveItem, type BlockMetrics, type LiveBlock } from './blocks.js'
import {
  clearEmptyTarget as zeroClearEmptyTarget, clearSentTargets, effectiveSec as zeroEffectiveSec,
  settleUser as zeroSettleUser, type ZeroState,
} from './zero.js'
import type { Clock, FooterFn, RenderFn } from './machine.js'
import type { ReadableFn, RenderPrefs } from './render.js'
import type { FooterCtx } from './footer.js'

/** flush.ts 消费的状态窄视图（machine 结构满足；字段活读）。 */
export interface FlushState {
  window: LiveBlock[]
  fifo: FifoState
  zero: ZeroState
  status: 'running' | 'idle'
  configuredSec: number
}

/** flush.ts 消费的注入窄视图（machine.deps 结构满足）。 */
export interface FlushDeps {
  clock: Clock
  pushEvent: (event: CoreEvent) => void
  render: RenderFn
  prefsSnapshot: () => RenderPrefs
  footer: FooterFn
  /** 宿主路径可读判定（出文件 / 抽图用）；缺省不出媒体。 */
  readable?: ReadableFn
}

export interface FlushView {
  state: FlushState
  deps: FlushDeps
  /** settleUser 的判据：投递台账为空（用户原因可结束）。 */
  deliveryEmpty(): boolean
  currentCtx(): FooterCtx
  /** 一次 flush = 一个逻辑气泡。 */
  enqueue(bubble: Bubble): unknown
}

/** fifo.ts helper 的视图适配（fifo/deps 从 state/deps 活取）。 */
function fifoView(view: FlushView): FifoMachineView {
  return { fifo: view.state.fifo, deps: view.deps }
}

// ---------------------------------------------------------------- 迁移（window → fifo）

/**
 * 单块迁移（fifo-restructure §3.2）：取消 timer、移出 window（调用点保证成员资格，
 * 迟到 tick 靠 window 查找 no-op），入 FIFO 并立刻结算（生效 0 即入即 flush）。
 */
export function enterFifo(view: FlushView, block: LiveBlock): void {
  const index = view.state.window.indexOf(block)
  if (index !== -1) {
    view.state.window.splice(index, 1)
    view.deps.clock.clearTimeout(block.timer)
  }
  fifoPush(view.state.fifo, { block })
  pump(view)
}

/**
 * 批量静默迁移（保序规则执行体）：全部窗口块，或创建序早于 `upto` 的前缀
 * （B 因 result 迁移时的乱序兜底，fifo-restructure §3.2 规则 4）。
 * 不逐块 pump——由调用边界统一结算（合并为一次 flush）。
 */
export function drainWindow(view: FlushView, upto?: LiveBlock): void {
  const count = upto === undefined
    ? view.state.window.length
    : Math.max(0, view.state.window.indexOf(upto))
  if (count <= 0) return
  const migrated = view.state.window.splice(0, count)
  for (const block of migrated) {
    view.deps.clock.clearTimeout(block.timer)
    fifoPush(view.state.fifo, { block })
  }
}

// ---------------------------------------------------------------- pump / restart

/** 有块入 FIFO 后的处理：生效 0 只发 FIFO 已有块（不动窗口）；生效 >0 维护一次性定时器。 */
export function pump(view: FlushView): void {
  const sec = zeroEffectiveSec(view.state.zero, view.state.configuredSec)
  if (sec === 0) {
    cancelTimer(fifoView(view))
    if (!fifoEmpty(view.state.fifo)) flushFifo(view)
    return
  }
  if (!fifoEmpty(view.state.fifo)) {
    ensureTimer(fifoView(view), sec)
  }
}

/** 原因/配置变化后的处理：生效 0 完整 flush（含窗口块）；否则只维护定时器、不 flush。 */
export function restart(view: FlushView): void {
  cancelTimer(fifoView(view))
  const sec = zeroEffectiveSec(view.state.zero, view.state.configuredSec)
  if (sec === 0) {
    flush(view)
    return
  }
  if (!fifoEmpty(view.state.fifo)) ensureTimer(fifoView(view), sec)
}

// ---------------------------------------------------------------- flush（A/B 唯一渲染点）

/** 完整 flush（非 interval tick 的所有 flush）：先静默迁移窗口块，再定稿 FIFO。 */
export function flush(view: FlushView, footerStatus: 'running' | 'idle' = view.state.status): boolean {
  drainWindow(view)
  return flushFifo(view, footerStatus)
}

/**
 * 定稿 FIFO（interval tick 直调；不动窗口）。A/B 的唯一渲染点（fifo-restructure §3.3）：
 * live 项此时 render（整批统一 prefs 快照）并置 done；sealed 项透传创建时缓存部件。
 * 无可见部件的块不进发送链；空 A 走 clearEmptyTarget；全空零输出、零 footer、零清因、返回 false。
 * footer：status 取本次指定值，ctx 取 flush 时读数，tps/ttft 取最后一个非空块的创建时快照。
 */
export function flushFifo(view: FlushView, footerStatus: 'running' | 'idle' = view.state.status): boolean {
  cancelTimer(fifoView(view))
  if (fifoEmpty(view.state.fifo)) return false
  const batch = spliceAll(view.state.fifo)
  const prefs = view.deps.prefsSnapshot()
  const sent: Array<{ id: number; parts: readonly BubblePart[]; metrics: BlockMetrics }> = []
  for (const item of batch) {
    if (!isLiveItem(item)) {
      sent.push({ id: item.id, parts: item.parts, metrics: item.metrics })
      continue
    }
    const block = item.block
    const parts = view.deps.render(block, prefs, view.deps.readable)
    block.done = true // 定稿：此后不可再吸收/修改
    if (!hasVisibleParts(parts)) {
      if (block.kind === 'assistant') clearEmptyTarget(view, block.id)
      continue
    }
    sent.push({ id: block.id, parts, metrics: block.metrics })
  }
  if (sent.length === 0) return false
  const last = sent[sent.length - 1]
  view.enqueue(joinPartSections([
    joinPartSections(sent.map(entry => entry.parts), sectionSeparator(prefs)),
    [textPart(view.deps.footer(footerStatus, view.currentCtx(), last.metrics))],
  ], footerSeparator(prefs)))
  clearSentTargets(view.state.zero, new Set(sent.map(entry => entry.id)))
  return true
}

/** 空目标 A 的清因（需求 §3.2.2.2：同一 turn 内继续等下一 A，本原因不结束）。 */
function clearEmptyTarget(view: FlushView, assistantId: number): void {
  const result = zeroClearEmptyTarget(view.state.zero, assistantId)
  if (result.userCleared) zeroSettleUser(view.state.zero, view.deliveryEmpty())
}
