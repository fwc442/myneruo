import type { ChatHistoryItem } from '@proj-airi/core-agent'
import type { ChatProvider } from '@xsai-ext/providers/utils'

import { useChatOrchestratorStore } from '../../stores/chat'
import { useChatSessionStore } from '../../stores/chat/session-store'
import { useConsciousnessStore } from '../../stores/modules/consciousness'
import { useProvidersStore } from '../../stores/providers'
import { stateMachine } from './state-machine.repo'

// Silence threshold: if no conversation in this many ms → full pulse
const SILENCE_MS = 120_000 // 2 minutes

let autoTimer: ReturnType<typeof setInterval> | null = null
let isSending = false

/**
 * Extract a topic hook from recent messages for thin pulse.
 */
function extractTopicHook(messages: ChatHistoryItem[]): string | null {
  const now = Date.now()
  const recent = messages.filter(m => {
    if (!m.createdAt) return false
    return (now - m.createdAt) < SILENCE_MS && (m.role === 'user' || m.role === 'assistant')
  }).slice(-5)

  if (recent.length === 0) return null

  // Find the last user message for topic reference
  const lastUser = recent.filter(m => m.role === 'user').pop()
  if (lastUser) {
    const content = typeof lastUser.content === 'string'
      ? lastUser.content
      : (Array.isArray(lastUser.content) ? lastUser.content.map((p: any) => p.text || '').join('') : '')
    const snippet = content.slice(0, 40).replace(/\n/g, ' ')
    if (snippet.length > 0) {
      return `（心跳。球还在说关于"${snippet}"的事。）`
    }
  }

  // Conversation happening but last message was 蝉's
  return '（心跳。你刚才正在说话。接着想。）'
}

/**
 * Generate the heartbeat message.
 * Thin pulse (topic hook) when conversation is active,
 * full pulse (state narrative) when silent.
 */
function generateHeartbeatMessage(): string {
  const chatSession = useChatSessionStore()
  const sessionId = chatSession.activeSessionId
  const messages = sessionId ? (chatSession.sessionMessages[sessionId] || []) : []

  // Auto-tick the state machine
  stateMachine.tick()

  // Try thin pulse first
  const topicHook = extractTopicHook(messages)
  if (topicHook) {
    // Check if any parameter crossed a threshold → thin pulse + label hint
    const params = stateMachine.getParams()
    const hints: string[] = []
    if (params.expression > 90) hints.push('憋不住了')
    if (params.loneliness > 80) hints.push('有点闷')
    if (params.mood < 20) hints.push('心情不太对')
    if (params.energy < 10) {
      // Strong interrupt: energy critically low → full pulse instead
      return stateMachine.getNarrative()
    }

    if (hints.length > 0) {
      return `${topicHook.slice(0, -1)} ${hints.join('，')}。）`
    }
    return topicHook
  }

  // No recent conversation → full pulse: state narrative
  return stateMachine.getNarrative()
}

async function send(message?: string) {
  if (isSending) {
    console.warn('[💓 心跳] 上一条心跳尚未完成，跳过本次发送')
    return
  }
  isSending = true

  try {
    const chatOrchestrator = useChatOrchestratorStore()
    const chatSession = useChatSessionStore()
    const consciousness = useConsciousnessStore()
    const providers = useProvidersStore()

    const sessionId = chatSession.activeSessionId
    if (!sessionId) {
      console.warn('[💓 心跳] 没有活跃的聊天会话，跳过')
      return
    }

    const providerId = consciousness.activeProvider
    const modelId = consciousness.activeModel

    if (!providerId || !modelId) {
      console.warn('[💓 心跳] 未选择模型或提供商，跳过')
      return
    }

    let chatProvider: ChatProvider
    try {
      chatProvider = await providers.getProviderInstance<ChatProvider>(providerId)
    }
    catch (err) {
      console.error('[💓 心跳] 获取 provider 实例失败:', err)
      return
    }

    // Use provided message or generate from state machine
    const text = message || generateHeartbeatMessage()
    const time = new Date().toLocaleTimeString()

    // Log which mode we're in
    const isFullPulse = text.includes('心跳。') && !text.includes('还在说') && !text.includes('刚才正在说话')
    const mode = message ? '手动' : isFullPulse ? '完整脉搏' : '薄脉搏'
    console.log(`[💓 心跳] ${time} — ${mode} → ${text.slice(0, 60)}...`)

    await chatOrchestrator.ingest(
      text,
      {
        model: modelId,
        chatProvider,
      },
      sessionId,
    )

    // After heartbeat, apply the heartbeat event (expression +2)
    stateMachine.applyEvent('心跳')

    console.log(`[💓 心跳] ${new Date().toLocaleTimeString()} — 心跳完成`)
  }
  catch (err) {
    console.error('[💓 心跳] 发送失败:', err)
  }
  finally {
    isSending = false
  }
}

function start(intervalMs = 60_000) {
  if (autoTimer) {
    console.log('[💓 心跳] 自动心跳已在运行中，先停止旧定时器')
    stop()
  }

  const seconds = intervalMs / 1000
  console.log(`[💓 心跳] 自动心跳已启动，间隔 ${seconds}s（${seconds < 30 ? '高频' : seconds < 120 ? '正常' : '低频'}）`)
  console.log(`[💓 心跳] 模式: ≤${SILENCE_MS / 1000}s 无对话 → 完整脉搏，有对话 → 薄脉搏`)

  // 立即发送第一条
  send()

  autoTimer = setInterval(() => {
    send()
  }, intervalMs)

  console.log('[💓 心跳] 定时器 ID:', String(autoTimer))
}

function stop() {
  if (autoTimer) {
    clearInterval(autoTimer)
    const id = String(autoTimer)
    autoTimer = null
    console.log(`[💓 心跳] 自动心跳已停止（定时器 ${id} 已清除）`)
  }
  else {
    console.log('[💓 心跳] 没有正在运行的自动心跳')
  }
}

function status() {
  const running = autoTimer !== null
  const sending = isSending
  const params = stateMachine.getParams()
  console.log(`[💓 心跳] 状态: ${running ? '自动运行中' : '手动模式'} | ${sending ? '正在发送中' : '空闲'}`)
  console.log(`[💓 心跳] 蝉: 表达欲${Math.round(params.expression)}% 心情${Math.round(params.mood)}% 孤独${Math.round(params.loneliness)}%`)
  return { running, sending }
}

export const heartbeat = {
  send,
  start,
  stop,
  status,
  /** Expose the message generator for debugging */
  _previewMessage: generateHeartbeatMessage,
}

if (typeof window !== 'undefined') {
  ;(window as any).heartbeat = heartbeat
}
