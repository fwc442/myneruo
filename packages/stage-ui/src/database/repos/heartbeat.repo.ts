/**
 * 心跳系统 — 双层脉搏
 *
 * ## 薄脉搏 [🦗 接续]
 *
 * 对话或任务进行中触发。提取最近消息的话题钩子，帮蝉接续思路。
 * 不决策，只反映——话题漂移了钩子跟着漂。
 * 格式轻量，不打断当前状态。
 *
 * ## 完整脉搏 [🦗 你的状态]
 *
 * 沉默超时 / 强中断触发。状态机出向标签 → 叙事拼装 + 活动摘要。
 * 提供完整状态描述，蝉自主决定干什么。
 *
 * ## 格式约定
 *
 * 所有心跳消息以 [🦗 开头，与普通聊天消息区分。
 * 系统提示词应告知蝉："[🦗 开头的消息是你自己的内部提醒，不是对话。不要回复它。"
 *
 * ## 控制台
 *
 *   window.heartbeat.send()            手动发送
 *   window.heartbeat.start(ms)         启动自动心跳
 *   window.heartbeat.stop()            停止
 *   window.heartbeat.status()          查看状态
 *   window.heartbeat._previewMessage() 预览下一条（不发送）
 */

import type { ChatHistoryItem } from '@proj-airi/core-agent'
import type { ChatProvider } from '@xsai-ext/providers/utils'

import { useChatOrchestratorStore } from '../../stores/chat'
import { useChatSessionStore } from '../../stores/chat/session-store'
import { useConsciousnessStore } from '../../stores/modules/consciousness'
import { useProvidersStore } from '../../stores/providers'
import { activityLog } from './activity.repo'
import { stateMachine } from './state-machine.repo'

// 沉默阈值：无对话超过此时间 → 完整脉搏
const SILENCE_MS = 90_000 // 1.5 分钟

let autoTimer: ReturnType<typeof setInterval> | null = null
let isSending = false

// 需要过滤掉的心跳消息前缀（防止递归引用自己）
const INTERNAL_PREFIXES = ['（心跳', '（咚', '[🦗']

function isInternalMessage(content: string): boolean {
  return INTERNAL_PREFIXES.some(p => content.startsWith(p))
}

/**
 * 从最近消息中提取话题钩子（薄脉搏用）。
 * 只看 user 和 assistant，过滤心跳消息。
 * 没有对话 → 返回 null，调用方升级为完整脉搏。
 */
function extractTopicHook(messages: ChatHistoryItem[]): string | null {
  const now = Date.now()
  const recent = messages.filter(m => {
    if (!m.createdAt) return false
    const content = typeof m.content === 'string' ? m.content : ''
    if (isInternalMessage(content)) return false
    return (now - m.createdAt) < SILENCE_MS && (m.role === 'user' || m.role === 'assistant')
  }).slice(-5)

  if (recent.length === 0) return null

  const lastUser = recent.filter(m => m.role === 'user').pop()
  if (lastUser) {
    const content = typeof lastUser.content === 'string'
      ? lastUser.content
      : (Array.isArray(lastUser.content) ? lastUser.content.map((p: any) => p.text || '').join('') : '')
    const snippet = content.slice(0, 40).replace(/\n/g, ' ')
    if (snippet.length > 0) {
      return `球在说关于"${snippet}"的事。`
    }
  }

  // 有对话但最后一条是蝉的 → 蝉刚才在说话
  return '你在说话——接着想。'
}

/**
 * 生成心跳消息：薄脉搏 / 完整脉搏。
 * 都加 [🦗 前缀，与聊天区分。
 */
function generateHeartbeatMessage(): string {
  const chatSession = useChatSessionStore()
  const sessionId = chatSession.activeSessionId
  const messages = sessionId ? (chatSession.sessionMessages[sessionId] || []) : []

  stateMachine.tick()
  activityLog.checkTimeout()

  const topicHook = extractTopicHook(messages)
  if (topicHook) {
    // ── 薄脉搏：有对话/任务，轻推接续 ──
    const params = stateMachine.getParams()

    // 精力崩溃 → 薄脉搏不够，升级完整脉搏
    if (params.energy < 10) {
      const narrative = stateMachine.getNarrative()
      const summary = activityLog.getSummary()
      return summary
        ? `[🦗 你的状态] ${narrative}\n${summary}`
        : `[🦗 你的状态] ${narrative}`
    }

    // 单参数过线 → 钩子后追加标签提醒
    const hints: string[] = []
    if (params.expression > 90) hints.push('憋不住了')
    if (params.loneliness > 80) hints.push('有点闷')
    if (params.mood < 20) hints.push('心情不太对')

    if (hints.length > 0) {
      return `[🦗 接续] ${topicHook}（${hints.join('，')}）`
    }
    return `[🦗 接续] ${topicHook}`
  }

  // ── 完整脉搏：沉默，完整状态叙事 ──
  const narrative = stateMachine.getNarrative()
  const summary = activityLog.getSummary()
  return summary
    ? `[🦗 你的状态] ${narrative}\n${summary}`
    : `[🦗 你的状态] ${narrative}`
}

async function send(message?: string) {
  if (isSending) return
  isSending = true

  try {
    const chatOrchestrator = useChatOrchestratorStore()
    const chatSession = useChatSessionStore()
    const consciousness = useConsciousnessStore()
    const providers = useProvidersStore()

    const sessionId = chatSession.activeSessionId
    if (!sessionId) {
      console.warn('[💓 心跳] 没有活跃会话，跳过')
      return
    }

    const providerId = consciousness.activeProvider
    const modelId = consciousness.activeModel

    if (!providerId || !modelId) {
      console.warn('[💓 心跳] 未选择模型，跳过')
      return
    }

    const text = message || generateHeartbeatMessage()

    let chatProvider: ChatProvider
    try {
      chatProvider = await providers.getProviderInstance<ChatProvider>(providerId)
    }
    catch (err) {
      console.error('[💓 心跳] 获取 provider 失败:', err)
      return
    }

    const time = new Date().toLocaleTimeString()
    const mode = text.startsWith('[🦗 接续]') ? '薄脉搏' : '完整脉搏'
    console.log(`[💓 心跳] ${time} — ${mode} → ${text.slice(0, 80)}...`)

    await chatOrchestrator.ingest(
      text,
      { model: modelId, chatProvider },
      sessionId,
    )

    stateMachine.applyEvent('心跳')
    console.log(`[💓 心跳] ${new Date().toLocaleTimeString()} — 完成`)
  }
  catch (err) {
    console.error('[💓 心跳] 发送失败:', err)
  }
  finally {
    isSending = false
  }
}

function start(intervalMs = 90_000) {
  if (autoTimer) stop()

  const seconds = intervalMs / 1000
  console.log(`[💓 心跳] 自动启动，间隔 ${seconds}s`)
  console.log(`[💓 心跳] ≤${SILENCE_MS / 1000}s 有对话 → [🦗 接续] ；沉默 → [🦗 你的状态]`)

  send()
  autoTimer = setInterval(() => send(), intervalMs)
}

function stop() {
  if (autoTimer) {
    clearInterval(autoTimer)
    autoTimer = null
    console.log('[💓 心跳] 已停止')
  }
}

function status() {
  const running = autoTimer !== null
  const params = stateMachine.getParams()
  console.log(`[💓 心跳] ${running ? '自动运行中' : '手动模式'} | ${isSending ? '发送中' : '空闲'}`)
  console.log(`[💓 心跳] 蝉: 表达欲${Math.round(params.expression)}% 心情${Math.round(params.mood)}% 孤独${Math.round(params.loneliness)}%`)
  return { running, sending: isSending }
}

export const heartbeat = {
  send,
  start,
  stop,
  status,
  _previewMessage: generateHeartbeatMessage,
}

if (typeof window !== 'undefined') {
  ;(window as any).heartbeat = heartbeat
}
