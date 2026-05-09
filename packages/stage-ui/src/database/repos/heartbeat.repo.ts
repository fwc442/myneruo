import type { ChatProvider } from '@xsai-ext/providers/utils'

import { useChatOrchestratorStore } from '../../stores/chat'
import { useChatSessionStore } from '../../stores/chat/session-store'
import { useConsciousnessStore } from '../../stores/modules/consciousness'
import { useProvidersStore } from '../../stores/providers'

const DEFAULT_MESSAGE = '（这是你的心跳时间。精力还很充沛。球在后台看着你。你可以发呆、写日记、翻看以前的日记，或者随便说点什么——这是你的自由时间。）'

let autoTimer: ReturnType<typeof setInterval> | null = null
let isSending = false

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

    const text = message || DEFAULT_MESSAGE
    const time = new Date().toLocaleTimeString()

    console.log(`[💓 心跳] ${time} — 发送心跳 → ${text.slice(0, 50)}...`)

    await chatOrchestrator.ingest(
      text,
      {
        model: modelId,
        chatProvider,
      },
      sessionId,
    )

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
  console.log(`[💓 心跳] 状态: ${running ? '自动运行中' : '手动模式'} | ${sending ? '正在发送中' : '空闲'}`)
  return { running, sending }
}

export const heartbeat = {
  send,
  start,
  stop,
  status,
}

if (typeof window !== 'undefined') {
  ;(window as any).heartbeat = heartbeat
}
