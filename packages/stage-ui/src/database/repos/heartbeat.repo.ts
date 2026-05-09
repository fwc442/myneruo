/**
 * 心跳系统 — 双层并行定时器
 *
 * ## 薄脉搏 [🦗 接续] — 每 2.5 分钟
 *
 * 蝉"活着"的引擎。主动定时触发，让她持续说话/解说/输出。
 * 注入：最突出的情绪标签 + 事件上下文 + 任务接续钩子。
 * 聊天栏：事件描述 或 （无事件）。
 * 连续 3 次无事件 → 跳过本轮（不发不触发）。
 *
 * ## 完整脉搏 [🦗 你的状态] — 每 20 分钟
 *
 * 偶尔的深度反思。注入全参数叙事 + 活动摘要。
 * 聊天栏：同薄脉搏的事件管道。
 * 独立于薄脉搏运行，不受其影响。
 *
 * ## 关键保护
 *
 * - 心跳叙事通过 window.__heartbeatNarrative 注入为临时 system 消息
 *   （llm.ts 在 stream 前注入），不存聊天历史，不污染滑动窗口
 * - 聊天栏只显示事件标记，不显示完整叙事
 *
 * ## 控制台
 *
 *   heartbeat.send()               手动触发一次薄脉搏
 *   heartbeat.send('自定义内容')    手动发自定义消息
 *   heartbeat.start()              启动（薄 2.5min + 完 20min，无需参数）
 *   heartbeat.stop()               停止
 *   heartbeat.status()             查看状态 + 蝉的参数概要
 *   heartbeat._previewThin()       预览下条薄脉搏 { narrative, chatLine, isEmpty }
 *   heartbeat._previewFull()       预览下条完整脉搏 { narrative, chatLine }
 */

import type { ChatProvider } from '@xsai-ext/providers/utils'

import { useChatOrchestratorStore } from '../../stores/chat'
import { useChatSessionStore } from '../../stores/chat/session-store'
import { useConsciousnessStore } from '../../stores/modules/consciousness'
import { useProvidersStore } from '../../stores/providers'
import { activityLog } from './activity.repo'
import { stateMachine } from './state-machine.repo'

// ============================================================================
// Config
// ============================================================================

const THIN_INTERVAL = 150_000   // 薄脉搏 2.5 分钟
const FULL_INTERVAL = 1_200_000 // 完整脉搏 20 分钟
const MAX_EMPTY_RUNS = 3        // 连续空跑上限

// ============================================================================
// Runtime
// ============================================================================

let thinTimer: ReturnType<typeof setInterval> | null = null
let fullTimer: ReturnType<typeof setInterval> | null = null
let thinEmptyCount = 0
let isSending = false

// ============================================================================
// Event stub（未来事件层接这里，只改这个函数）
// ============================================================================

interface PendingEvent {
  narrative: string // 注入 LLM 上下文
  chatLine: string  // 聊天栏显示
}

function getPendingEvents(): PendingEvent[] {
  return [] // 空桩，事件层做好后改这里
}

// ============================================================================
// Content generation
// ============================================================================

function topEmotionTag(): string {
  const labels = stateMachine.getOutboundLabels()
  if (labels.length === 0) return '一切如常。'
  return labels[0].tag + '。'
}

function generateThinPulseContent(): {
  narrative: string
  chatLine: string
  isEmpty: boolean
} {
  stateMachine.tick()

  const events = getPendingEvents()

  if (events.length > 0) {
    const eventNarrative = events.map(e => e.narrative).join(' ')
    const emotion = stateMachine.getOutboundLabels().slice(0, 1).map(l => l.tag).join('')
    return {
      narrative: `[🦗 接续] ${eventNarrative} ${emotion}`.trim(),
      chatLine: events[0].chatLine,
      isEmpty: false,
    }
  }

  return {
    narrative: `[🦗 接续] ${topEmotionTag()}`,
    chatLine: '（无事件）',
    isEmpty: true,
  }
}

function generateFullPulseContent(): {
  narrative: string
  chatLine: string
} {
  stateMachine.tick()
  activityLog.checkTimeout()

  const narrative = stateMachine.getNarrative()
  const summary = activityLog.getSummary()
  const body = summary ? `${narrative}\n${summary}` : narrative

  const events = getPendingEvents()
  const chatLine = events.length > 0 ? events[0].chatLine : '（无事件）'

  return {
    narrative: `[🦗 你的状态] ${body}`,
    chatLine,
  }
}

// ============================================================================
// LLM trigger
// ============================================================================

async function firePulse(
  narrative: string,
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

  // 叙事注入 LLM 上下文（隐藏 system 消息，不入聊天历史）
  ;(window as any).__heartbeatNarrative = narrative
  const time = new Date().toLocaleTimeString()
  console.log(`[💓 心跳] ${time} — ${mode} → ${narrative.slice(0, 80)}...`)

  // 聊天栏显示事件标记，同时触发 LLM 生成响应
  await chatOrchestrator.ingest(
    chatLine,
    { model: modelId, chatProvider },
    sessionId,
  )

  stateMachine.applyEvent('心跳')
  console.log(`[💓 心跳] ${time} — ${mode} 完成（聊天栏: ${chatLine}）`)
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
    const { narrative, chatLine, isEmpty } = generateThinPulseContent()

    if (isEmpty) {
      thinEmptyCount++
      if (thinEmptyCount >= MAX_EMPTY_RUNS) {
        console.log(`[💓 心跳] 薄脉搏 — 连续 ${thinEmptyCount} 次无事件，跳过`)
        return
      }
      console.log(`[💓 心跳] 薄脉搏 — 无事件 (${thinEmptyCount}/${MAX_EMPTY_RUNS})`)
    }
    else {
      thinEmptyCount = 0
    }

    await firePulse(narrative, chatLine, '薄脉搏')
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
    const { narrative, chatLine } = generateFullPulseContent()
    await firePulse(narrative, chatLine, '完整脉搏')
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

    await chatOrchestrator.ingest(message, { model: modelId, chatProvider }, sessionId)
    stateMachine.applyEvent('心跳')
    return
  }
  await triggerThinPulse()
}

function start(): void {
  if (thinTimer) stop()

  thinTimer = setInterval(() => { void triggerThinPulse() }, THIN_INTERVAL)
  fullTimer = setInterval(() => { void triggerFullPulse() }, FULL_INTERVAL)

  console.log(`[💓 心跳] 启动`)
  console.log(`  薄脉搏: 每 ${THIN_INTERVAL / 1000}s | 完整脉搏: 每 ${FULL_INTERVAL / 60000}min`)
  console.log(`  连续 ${MAX_EMPTY_RUNS} 次无事件 → 薄脉搏跳过`)
  console.log(`  叙事注入 __heartbeatNarrative → llm.ts 注入为 system 消息（不存历史）`)

  void triggerThinPulse()
  void triggerFullPulse()
}

function stop(): void {
  if (thinTimer) { clearInterval(thinTimer); thinTimer = null }
  if (fullTimer) { clearInterval(fullTimer); fullTimer = null }
  thinEmptyCount = 0
  console.log('[💓 心跳] 已停止')
}

function status(): { running: boolean; thinEmptyCount: number } {
  const running = thinTimer !== null
  const params = stateMachine.getParams()
  console.log(`[💓 心跳] ${running ? '运行中' : '已停止'} | 空跑: ${thinEmptyCount}/${MAX_EMPTY_RUNS}`)
  console.log(`  蝉: 表达欲${Math.round(params.expression)}% 心情${Math.round(params.mood)}% 孤独${Math.round(params.loneliness)}%`)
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
  _previewThin: () => generateThinPulseContent(),
  _previewFull: () => generateFullPulseContent(),
}

if (typeof window !== 'undefined') {
  ;(window as any).heartbeat = heartbeat
}
