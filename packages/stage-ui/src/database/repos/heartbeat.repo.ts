/**
 * 心跳系统 — 蝉的"活着的感觉"
 *
 * ## 双层心跳模式
 *
 * 薄脉搏（话题钩子）：
 *   对话进行中触发。提取最近消息的话题，帮蝉接续思路。
 *   不决策，只反映——话题漂移了钩子跟着漂。
 *   例："（心跳。球还在说关于"咸咖啡"的事。）"
 *
 * 完整脉搏（状态叙事）：
 *   沉默超时 / 强中断触发。读取状态机出向标签 → 叙事拼装。
 *   提供完整状态描述，蝉自主决定干什么。
 *   例："（心跳。憋了一肚子话。有点闷。日记本在左边。右边空着。）"
 *
 * ## 模式切换逻辑
 *
 *   心跳触发
 *      ↓
 *   最近 2 分钟内有对话？
 *     ├── 有 → 薄脉搏（话题钩子）
 *     │        + 参数过线 → 追加标签提醒
 *     │        + 精力 < 10% → 升级为完整脉搏
 *     └── 无 → 完整脉搏（状态叙事）
 *
 * ## 控制台
 *
 *   window.heartbeat.send()          手动发送（可选自定义消息）
 *   window.heartbeat.start(ms)       启动自动心跳
 *   window.heartbeat.stop()          停止
 *   window.heartbeat.status()        查看运行状态 + 蝉的概要
 *   window.heartbeat._previewMessage() 预览下一条心跳内容（不发送）
 */

import type { ChatHistoryItem } from '@proj-airi/core-agent'
import type { ChatProvider } from '@xsai-ext/providers/utils'

import { useChatOrchestratorStore } from '../../stores/chat'
import { useChatSessionStore } from '../../stores/chat/session-store'
import { useConsciousnessStore } from '../../stores/modules/consciousness'
import { useProvidersStore } from '../../stores/providers'
import { activityLog } from './activity.repo'
import { stateMachine } from './state-machine.repo'

// 沉默阈值：此时间内无 user/assistant 消息 → 完整脉搏
const SILENCE_MS = 120_000 // 2 分钟

let autoTimer: ReturnType<typeof setInterval> | null = null
let isSending = false

/**
 * 从最近消息中提取话题钩子（薄脉搏用）
 *
 * 只看最近 5 条 2 分钟内的 user/assistant 消息。
 * 找到最后一条 user 消息 → 截取其内容前 40 字作为话题引用。
 * 没有 user 消息（蝉自己在说话）→ 用通用钩子。
 * 完全没消息 → 返回 null，调用方升级为完整脉搏。
 */
function extractTopicHook(messages: ChatHistoryItem[]): string | null {
  const now = Date.now()
  const recent = messages.filter(m => {
    if (!m.createdAt) return false
    // 过滤掉心跳消息本身，防止递归引用
    const content = typeof m.content === 'string' ? m.content : ''
    if (content.startsWith('（心跳') || content.startsWith('（咚')) return false
    return (now - m.createdAt) < SILENCE_MS && (m.role === 'user' || m.role === 'assistant')
  }).slice(-5)

  if (recent.length === 0) return null

  const lastUser = recent.filter(m => m.role === 'user').pop()
  if (lastUser) {
    // content 可能是 string 或 ContentPart[]（多模态用）
    const content = typeof lastUser.content === 'string'
      ? lastUser.content
      : (Array.isArray(lastUser.content) ? lastUser.content.map((p: any) => p.text || '').join('') : '')
    const snippet = content.slice(0, 40).replace(/\n/g, ' ')
    if (snippet.length > 0) {
      return `（心跳。球还在说关于"${snippet}"的事。）`
    }
  }

  // 有对话但最后一条是蝉的 → 蝉之前在说话
  return '（心跳。你刚才正在说话。接着想。）'
}

/**
 * 生成心跳消息：自动判断薄脉搏 / 完整脉搏
 */
function generateHeartbeatMessage(): string {
  const chatSession = useChatSessionStore()
  const sessionId = chatSession.activeSessionId
  const messages = sessionId ? (chatSession.sessionMessages[sessionId] || []) : []

  stateMachine.tick()
  activityLog.checkTimeout()

  const topicHook = extractTopicHook(messages)
  if (topicHook) {
    // 薄脉搏模式：检查是否有参数越过阈值需要追加提醒
    const params = stateMachine.getParams()
    const hints: string[] = []
    if (params.expression > 90) hints.push('憋不住了')
    if (params.loneliness > 80) hints.push('有点闷')
    if (params.mood < 20) hints.push('心情不太对')
    if (params.energy < 10) {
      // 精力崩溃 → 薄脉搏不足以描述状态，升级为完整脉搏
      const narrative = stateMachine.getNarrative()
      const activitySummary = activityLog.getSummary()
      return activitySummary ? `${narrative}\n${activitySummary}` : narrative
    }

    if (hints.length > 0) {
      return `${topicHook.slice(0, -1)} ${hints.join('，')}。）`
    }
    return topicHook
  }

  // 沉默 → 完整脉搏：状态叙事 + 活动摘要
  const narrative = stateMachine.getNarrative()
  const activitySummary = activityLog.getSummary()
  return activitySummary ? `${narrative}\n${activitySummary}` : narrative
}

/**
 * 发送心跳消息。
 *
 * @param message 可选。手动指定消息内容（调试用）。不传则自动生成。
 *
 * 走 chatOrchestrator.ingest() 完整发送管线，触发 LLM 响应。
 * 重叠保护：isSending 标志防止并发心跳。
 * 发送后自动触发 stateMachine.applyEvent('心跳') → 表达欲 +2。
 */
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

    const text = message || generateHeartbeatMessage()
    const time = new Date().toLocaleTimeString()

    // 日志标注当前模式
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

    // 心跳后触发入向事件：表达欲 +2（提醒时间流逝）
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

/**
 * 启动自动心跳定时器。
 * 启动后立即发送第一条（不等定时器）。
 * 已有定时器时先停旧再启新。
 */
function start(intervalMs = 60_000) {
  if (autoTimer) {
    console.log('[💓 心跳] 自动心跳已在运行中，先停止旧定时器')
    stop()
  }

  const seconds = intervalMs / 1000
  console.log(`[💓 心跳] 自动心跳已启动，间隔 ${seconds}s（${seconds < 30 ? '高频' : seconds < 120 ? '正常' : '低频'}）`)
  console.log(`[💓 心跳] 模式: ≤${SILENCE_MS / 1000}s 无对话 → 完整脉搏，有对话 → 薄脉搏`)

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
  _previewMessage: generateHeartbeatMessage,
}

if (typeof window !== 'undefined') {
  ;(window as any).heartbeat = heartbeat
}
