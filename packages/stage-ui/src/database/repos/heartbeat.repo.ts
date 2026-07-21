/**
 * 心跳系统 — S5 快递员模式
 *
 * ## 薄脉搏（快递员）
 *
 * 人说话时触发，全程走完整链路。没人说话时由无输入定时器替身触发。
 * 不再自己生成叙事——改为检查变化 → 写入 buffer [刚刚] → 触发 LLM。
 *
 * 检查六件事：
 *   1. 状态标签是否变化（精力/心情/玩欲跨了阈值）
 *   2. 活动是否切换
 *   3. 事件队列是否有新事件（S6 事件合成引擎）
 *   4. 人输入间隔（超过阈值时注入上下文 + tick silence 计数器）
 *   5. 进度条标签是否变化（S6 社交温度等）
 *   6. 视觉结果是否变化（V4 视觉变化检测）
 * 有变化 → chatLine 为变化摘要。无变化 → chatLine 为 "（心跳）"。
 *
 * P2.1：`firePulse()` 通过 `chatOrchestrator.ingest()` 发送，传入 `source: 'heartbeat'`。
 * chat.ts 据此区分人输入与心跳——不再使用 `window.__heartbeatTriggered` hack。
 *
 * ## 无输入保活定时器
 *
 * 心跳启动时开始倒数。人输入 → 暂停 → 蝉输出完毕（finish）→ 复原重新倒数。
 * 超时无人输入 → 替身触发薄脉搏，保证蝉最多沉默 `noInputInterval` 毫秒。
 * 默认 5 分钟，可通过 `_setNoInputInterval(ms)` 更改。
 *
 * ## 完整脉搏 — 每 20 分钟（S5 弱化）
 *
 * 只做 tick + activity timeout check，不生成叙事、不触发 LLM。
 * S7 后恢复完整功能。
 *
 * ## 人输入追踪
 *
 * chat.ts 收到人输入时调 `_noteHumanInput()`：更新时间戳 + 暂停无输入定时器。
 * chat.ts 流结束时调 `_scheduleNoInputTimer()`：复原定时器。
 * 心跳触发时（source='heartbeat'）不更新人输入时间戳。
 *
 * ## 控制台
 *
 *   heartbeat.send()                 手动触发一次薄脉搏
 *   heartbeat.send('自定义内容')      手动发自定义消息
 *   heartbeat.start()                启动（完整脉搏 20min，无输入定时器开始倒数）
 *   heartbeat.stop()                 停止
 *   heartbeat.status()               查看状态 + 蝉的参数概要
 *   heartbeat._previewThin()         预览下条薄脉搏 { hasChanges, chatLine }
 *   heartbeat._previewFull()         预览下条完整脉搏
 *   heartbeat._setNoInputInterval(ms) 修改无输入触发间隔（毫秒）
 *   heartbeat._lastGap()             距上次外部输入的可读时间字符串
 *
 * ## S6 事件合成引擎（event-synthesis.repo.ts）
 *
 *   window.eventSynthesis.status()   查看计数器 + 进度条
 *   window.eventSynthesis.reset()    重置全部状态
 */

import type { ChatProvider } from '@xsai-ext/providers/utils'

import { useChatOrchestratorStore } from '../../stores/chat'
import { useChatSessionStore } from '../../stores/chat/session-store'
import { useConsciousnessStore } from '../../stores/modules/consciousness'
import { useProvidersStore } from '../../stores/providers'
import { useVisionOrchestratorStore } from '../../stores/modules/vision'
import { activityLog } from './activity.repo'
import { eventSynthesis } from './event-synthesis.repo'
import { gameAgent } from './game-agent.repo'
import { stateMachine } from './state-machine.repo'

// ============================================================================
// Config
// ============================================================================

const FULL_INTERVAL = 1_200_000 // 完整脉搏 20 分钟

/**
 * 无输入触发间隔（毫秒）。
 * 可通过 `heartbeat._setNoInputInterval(ms)` 运行时修改。
 */
let noInputInterval = 5 * 60 * 1000

// ============================================================================
// Runtime
// ============================================================================

let fullTimer: ReturnType<typeof setInterval> | null = null
let noInputTimer: ReturnType<typeof setTimeout> | null = null
let thinEmptyCount = 0
let isSending = false

// 标签变化追踪：缓存上次 tick 的 label 文本，比对判断是否跨阈值
let lastLabelSnapshot: { energy: string; mood: string; playDrive: string } | null = null
let lastActivity = ''
let lastProgressLabel = '' // S6：进度条标签变化追踪

// 无输入保活：追踪上次人输入时间
let lastHumanInputTime = Date.now()

// ============================================================================
// S6 事件合成引擎接入（原空桩已替换）
// ============================================================================

function getPendingEvents(): { narrative: string; chatLine: string }[] {
  return eventSynthesis.getPendingEvents()
}

// ============================================================================
// Content generation
// ============================================================================

async function checkForChanges(): Promise<{
  hasChanges: boolean
  chatLine: string
}> {
  stateMachine.tick()

  // 清空上一轮 [刚刚]——已被上一次 LLM 调用消费
  stateMachine.setRecentEvents('')

  const events = getPendingEvents()
  const buffer = stateMachine.getBuffer()

  const parts: string[] = []

  // 标签变化检测：直接比较 label.state 文本，不侵入状态机的阈值逻辑
  if (lastLabelSnapshot) {
    if (buffer.energy.state !== lastLabelSnapshot.energy) {
      parts.push(buffer.energy.state || '精力恢复。')
    }
    if (buffer.mood.state !== lastLabelSnapshot.mood) {
      parts.push(buffer.mood.state || '心情平复。')
    }
    if (buffer.playDrive.state !== lastLabelSnapshot.playDrive) {
      parts.push(buffer.playDrive.state || '玩欲回归中性。')
    }
  }

  // 活动变化检测
  if (buffer.activity !== lastActivity) {
    if (buffer.activity) {
      parts.push(`正在${buffer.activity}`)
    }
    else if (lastActivity) {
      parts.push('活动结束。')
    }
    lastActivity = buffer.activity
  }

  // 事件（S6 事件合成引擎接入点）
  for (const e of events) {
    parts.push(e.narrative)
  }

  // 人输入间隔检测：超过阈值时告诉蝉，同时 tick silence 计数器
  const humanGapSec = (Date.now() - lastHumanInputTime) / 1000
  if (humanGapSec > noInputInterval / 1000) {
    parts.push(`已经${Math.round(humanGapSec / 60)}分钟没人说话了。`)
    eventSynthesis.tickSilence()
  }

  // S6 进度条标签变化检测
  const progressLabels = eventSynthesis.getActiveProgressLabels()
  const progressText = progressLabels.join(' ')
  if (progressText !== lastProgressLabel) {
    if (progressText) parts.push(progressText)
    lastProgressLabel = progressText
  }

  // 活动安全网：如果活动是"看视频中"但视觉已超 3min 无更新（关闭/异常），自动切回发呆
  const visionStore = useVisionOrchestratorStore()
  const currentActivity = activityLog.getCurrent()
  if (currentActivity?.what === '看视频中') {
    const visionAge = visionStore.lastResultAt ? Date.now() - visionStore.lastResultAt : Infinity
    if (visionAge > 3 * 60 * 1000) {
      const ended = activityLog.end()
      if (ended) {
        eventSynthesis.recordActivityCompleted(ended.what, Date.now() - ended.startedAt)
      }
      activityLog.start('发呆中')
      parts.push('活动结束。')
      console.log('[💓 心跳] 安全网：视觉超时，看视频中 → 发呆中')
    }
  }


	  // 游戏状态轮询：打游戏中时查询棋局，蝉的回合 → 推入 [刚刚]
	  const gameSummary = await gameAgent.pollGameState()
	  if (gameSummary) {
	    parts.push(gameSummary)
	    console.log("[💓 心跳] 游戏状态已注入 [刚刚]")
	  }
  		  const bjSummary = await gameAgent.pollBlackjackState()
  		  if (bjSummary) {
  		    parts.push(bjSummary)
  		    console.log("[💓 心跳] 21点状态已注入 [刚刚]")
  		  }
  // 保存快照供下次对比
  lastLabelSnapshot = {
    energy: buffer.energy.state,
    mood: buffer.mood.state,
    playDrive: buffer.playDrive.state,
  }

  if (parts.length > 0) {
    const summary = parts.join(' ')
    stateMachine.setRecentEvents(summary)
    return { hasChanges: true, chatLine: summary.slice(0, 60) }
  }

  return { hasChanges: false, chatLine: '' }
}

// ============================================================================
// 无输入保活定时器
// ============================================================================

/** 启动/复原无输入定时器。仅心跳运行时有效，人输入暂停，finish 复原，超时替身触发薄脉搏。 */
function scheduleNoInputTimer(): void {
  if (!fullTimer) return
  if (noInputTimer) clearTimeout(noInputTimer)
  noInputTimer = setTimeout(() => {
    console.log(`[💓 心跳] ${noInputInterval / 60000}min 无输入，替身触发`)
    void triggerThinPulse()
  }, noInputInterval)
}

/** 暂停无输入定时器。人输入时由 _noteHumanInput 调用。 */
function stopNoInputTimer(): void {
  if (noInputTimer) {
    clearTimeout(noInputTimer)
    noInputTimer = null
  }
}

/** chat.ts 在收到人输入时调用：更新时间戳 + 暂停定时器 */
function noteHumanInput(): void {
  lastHumanInputTime = Date.now()
  stopNoInputTimer()
}

/**
 * 运行时修改无输入触发间隔。
 * @param ms 毫秒数。例如 2 分钟 = 120000，5 分钟 = 300000。
 *
 * 用法（控制台）：heartbeat._setNoInputInterval(300000)
 */
function setNoInputInterval(ms: number): void {
  noInputInterval = ms
  console.log(`[💓 心跳] 无输入触发间隔已改为 ${ms / 60000}min`)
}

// ============================================================================
// LLM trigger
// ============================================================================

/** 距上次外部输入的可读时间字符串，供 llm.ts 注入状态缓冲区 */
function lastGap(): string {
  const sec = (Date.now() - lastHumanInputTime) / 1000
  if (sec < 60) return '刚刚'
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr} 小时前`
  return '> 24 小时'
}

async function firePulse(
  chatLine: string,
  mode: string,
): Promise<void> {
  const chatOrchestrator = useChatOrchestratorStore()
  const chatSession = useChatSessionStore()
  const consciousness = useConsciousnessStore()
  const providers = useProvidersStore()

  const sessionId = chatSession.activeSessionId
  if (!sessionId) {
    console.warn(`[💓 心跳] ${mode} — 无会话，跳过`)
    return
  }

  const providerId = consciousness.activeProvider
  const modelId = consciousness.activeModel
  if (!providerId || !modelId) {
    console.warn(`[💓 心跳] ${mode} — 无模型，跳过`)
    return
  }

  let chatProvider: ChatProvider
  try {
    chatProvider = await providers.getProviderInstance<ChatProvider>(providerId)
  }
  catch (err) {
    console.error(`[💓 心跳] ${mode} — provider 失败:`, err)
    return
  }

  const time = new Date().toLocaleTimeString()
  console.log(`[💓 心跳] ${time} — ${mode} → ${chatLine}`)

  // Q1 重构：心跳不再创建假用户消息。传入 source='heartbeat'，
  // chat.ts 的 performSend 检测到后跳过用户消息创建，仅调用 LLM。
  // 变化内容已在 checkForChanges 中写入 stateMachine.setRecentEvents()，
  // 通过状态缓冲区的 [刚刚] 字段自然注入。
  await chatOrchestrator.ingest(
    '',
    { model: modelId, chatProvider },
    sessionId,
    'heartbeat',
  )

  console.log(`[💓 心跳] ${time} — ${mode} 完成`)
}

// ============================================================================
// Pulse triggers
// ============================================================================

async function triggerThinPulse(): Promise<void> {
  if (isSending) {
    console.log('[💓 心跳] 薄脉搏 — 上一条未完成，跳过')
    return
  }
  isSending = true

  try {
    const { hasChanges, chatLine } = await checkForChanges()

    if (hasChanges) {
      thinEmptyCount = 0
      await firePulse(chatLine, '薄脉搏')
    }
    else {
      thinEmptyCount++
      console.log(`[💓 心跳] 薄脉搏 — 无变化 (${thinEmptyCount})`)
      // 即使无变化也触发——心跳的意义就是让她在没有外部输入时仍然活着
      await firePulse('（心跳）', '薄脉搏')
    }
  }
  catch (err) {
    console.error('[💓 心跳] 薄脉搏失败:', err)
  }
  finally {
    isSending = false
  }
}

async function triggerFullPulse(): Promise<void> {
  try {
    stateMachine.tick()
    activityLog.checkTimeout()
    console.log('[💓 心跳] 完整脉搏 — tick + activity check（S5 弱化，S7 恢复）')
  }
  catch (err) {
    console.error('[💓 心跳] 完整脉搏失败:', err)
  }
}

// ============================================================================
// Public API
// ============================================================================

async function send(message?: string): Promise<void> {
  if (message) {
    const chatOrchestrator = useChatOrchestratorStore()
    const chatSession = useChatSessionStore()
    const consciousness = useConsciousnessStore()
    const providers = useProvidersStore()

    const sessionId = chatSession.activeSessionId
    if (!sessionId) return
    const providerId = consciousness.activeProvider
    const modelId = consciousness.activeModel
    if (!providerId || !modelId) return

    let chatProvider: ChatProvider
    try {
      chatProvider = await providers.getProviderInstance<ChatProvider>(providerId)
    }
    catch { return }

    // 手动自定义消息走 ingest，作为外部输入
    await chatOrchestrator.ingest(message, { model: modelId, chatProvider }, sessionId, 'heartbeat')
    return
  }
  await triggerThinPulse()
}

function start(): void {
  if (fullTimer) stop()

  fullTimer = setInterval(() => { void triggerFullPulse() }, FULL_INTERVAL)
  scheduleNoInputTimer()

  console.log(`[💓 心跳] 启动 (S5 快递员模式)`)
  console.log(`  薄脉搏: 人输入时 / ${noInputInterval / 60000}min 无输入时 替身触发 → 检查变化 → 写入 [刚刚] → 触发 LLM`)
  console.log(`  无变化时仍触发（保持主动性），永不停止`)
  console.log(`  人输入 → 暂停定时器；finish → 复原定时器`)
  console.log(`  完整脉搏: 每 ${FULL_INTERVAL / 60000}min tick + activity check（弱化）`)
}

function stop(): void {
  if (fullTimer) { clearInterval(fullTimer); fullTimer = null }
  stopNoInputTimer()
  thinEmptyCount = 0
  console.log('[💓 心跳] 已停止')
}

function status(): { running: boolean; thinEmptyCount: number } {
  const running = fullTimer !== null
  const params = stateMachine.getParams()
  const gap = ((Date.now() - lastHumanInputTime) / 60000).toFixed(1)
  console.log(`[💓 心跳] ${running ? '运行中' : '已停止'} | 空跑: ${thinEmptyCount} | 距上次人输入: ${gap}min`)
  console.log(`  蝉: 精力${Math.round(params.energy)}% 心情${Math.round(params.mood)}% 玩欲${Math.round(params.playDrive)}%`)
  return { running, thinEmptyCount }
}

// ============================================================================
// Export
// ============================================================================

export const heartbeat = {
  send,
  start,
  stop,
  status,
  _previewThin: () => checkForChanges(), // 返回 Promise
  _previewFull: () => {
    stateMachine.tick()
    activityLog.checkTimeout()
    const b = stateMachine.getBuffer()
    return { activity: b.activity, recentEvents: b.recentEvents, params: stateMachine.getParams() }
  },
  /** chat.ts 在收到人输入时调用 */
  _noteHumanInput: noteHumanInput,
  /** chat.ts 在流结束时调用 */
  _scheduleNoInputTimer: scheduleNoInputTimer,
  /** 修改无输入触发间隔（毫秒），默认 2min 测试 */
  _setNoInputInterval: setNoInputInterval,
  /** 距上次外部输入的可读时间字符串，供 llm.ts 注入状态缓冲区 */
  _lastGap: lastGap,
}

if (typeof window !== 'undefined') {
  ;(window as any).heartbeat = heartbeat
}
