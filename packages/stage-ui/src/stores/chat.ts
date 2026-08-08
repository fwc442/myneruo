import type { WebSocketEventInputs } from '@proj-airi/server-sdk'
import type { ChatProvider } from '@xsai-ext/providers/utils'
import type { CommonContentPart, Message, ToolMessage } from '@xsai/shared-chat'

import type { ChatAssistantMessage, ChatSlices, ChatStreamEventContext, StreamingAssistantMessage } from '../types/chat'
import type { StreamEvent, StreamOptions } from './llm'

import { IOAttributes, IOEvents, IOSpanNames, IOSubsystems } from '@proj-airi/stage-shared'
import { createQueue } from '@proj-airi/stream-kit'
import { nanoid } from 'nanoid'
import { defineStore, storeToRefs } from 'pinia'
import { computed, ref, toRaw } from 'vue'

import { useAnalytics } from '../composables'
import { useLlmmarkerParser } from '../composables/llm-marker-parser'
import { categorizeResponse, createStreamingCategorizer } from '../composables/response-categoriser'
import { activeTurnSpan, startSpan } from '../composables/use-io-tracer'
import { formatContextPromptText } from './chat/context-prompt'
import { createDatetimeContext, createMinecraftContext } from './chat/context-providers'
import { useChatContextStore } from './chat/context-store'
import { createChatHooks } from './chat/hooks'
import { useChatSessionStore } from './chat/session-store'
import { useChatStreamStore } from './chat/stream-store'
import { useContextObservabilityStore } from './devtools/context-observability'
import { useLLM } from './llm'
import { useConsciousnessStore } from './modules/consciousness'
import { activityLog } from '../database/repos/activity.repo'
import { eventSynthesis } from '../database/repos/event-synthesis.repo'
import { gameAgent } from '../database/repos/game-agent.repo'
import { heartbeat } from '../database/repos/heartbeat.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { stateMachine } from '../database/repos/state-machine.repo'
import { useVisionProcessingStore } from './modules/vision'

function cloneStreamingMessage(message: StreamingAssistantMessage): StreamingAssistantMessage {
  try {
    return structuredClone(message)
  }
  catch {
    return JSON.parse(JSON.stringify(message)) as StreamingAssistantMessage
  }
}

interface SendOptions {
  model: string
  chatProvider: ChatProvider
  providerConfig?: Record<string, unknown>
  attachments?: { type: 'image', data: string, mimeType: string }[]
  tools?: StreamOptions['tools']
  input?: WebSocketEventInputs
}

interface ForkOptions {
  fromSessionId?: string
  atIndex?: number
  reason?: string
  hidden?: boolean
}

interface QueuedSend {
  sendingMessage: string
  options: SendOptions
  generation: number
  sessionId: string
  source?: 'user' | 'heartbeat' | 'agent'
  cancelled?: boolean
  deferred: {
    resolve: () => void
    reject: (error: unknown) => void
  }
}

export interface QueuedSendSnapshot {
  sessionId: string
  generation: number
  cancelled: boolean
  messagePreview: string
  hasAttachments: boolean
  inputType?: WebSocketEventInputs['type']
}

export const useChatOrchestratorStore = defineStore('chat-orchestrator', () => {
  const llmStore = useLLM()
  const consciousnessStore = useConsciousnessStore()
  const { activeProvider } = storeToRefs(consciousnessStore)
  const { trackFirstMessage } = useAnalytics()

  const chatSession = useChatSessionStore()
  const chatStream = useChatStreamStore()
  const chatContext = useChatContextStore()
  const contextObservability = useContextObservabilityStore()
  const { activeSessionId } = storeToRefs(chatSession)
  const { streamingMessage } = storeToRefs(chatStream)

  const sending = ref(false)
  const pendingQueuedSends = ref<QueuedSend[]>([])
  const pendingQueuedSendCount = computed(() => pendingQueuedSends.value.length)
  const hooks = createChatHooks()

  // M1 攒轮提取：每 N 轮对话批量提取一次中期记忆，而非每轮都调 LLM
  const EXTRACTION_BATCH_SIZE = 5
  const extractionBatch: { userMessage: string; assistantMessage: string }[] = []
  let lastExtractionConfig: { baseURL: string; apiKey: string; model: string } | null = null

  function flushExtraction() {
    if (extractionBatch.length === 0) return
    if (!lastExtractionConfig) {
      console.warn('[中期记忆] 无法 flush：没有 LLM 配置')
      return
    }
    const rounds = extractionBatch.splice(0)
    console.log(`[中期记忆] flush ${rounds.length} 轮剩余对话触发批量提取`)
    memoryRepo.extractAndStoreBatch(rounds, lastExtractionConfig)
      .catch(err => console.warn('[中期记忆] flush 提取失败:', err))
  }

  // 控制台调试：window.__flushExtraction()
  ;(window as any).__flushExtraction = flushExtraction

  const sendQueue = createQueue<QueuedSend>({
    handlers: [
      async ({ data }) => {
        const { sendingMessage, options, generation, deferred, sessionId, cancelled, source } = data

        if (cancelled)
          return

        if (chatSession.getSessionGeneration(sessionId) !== generation) {
          deferred.reject(new Error('Chat session was reset before send could start'))
          return
        }

        try {
          await performSend(sendingMessage, options, generation, sessionId, source)
          deferred.resolve()
        }
        catch (error) {
          deferred.reject(error)
        }
      },
    ],
  })

  sendQueue.on('enqueue', (queuedSend) => {
    pendingQueuedSends.value.push(queuedSend)
  })

  sendQueue.on('dequeue', (queuedSend) => {
    pendingQueuedSends.value = pendingQueuedSends.value.filter(item => item !== queuedSend)
  })

  async function performSend(
    sendingMessage: string,
    options: SendOptions,
    generation: number,
    sessionId: string,
    source: 'user' | 'heartbeat' | 'agent' = 'user',
  ) {
    // Q1 重构：心跳不创建用户消息。source='heartbeat' 时跳过空消息检查。
    if (!sendingMessage && !options.attachments?.length && source !== 'heartbeat')
      return

    chatSession.ensureSession(sessionId)

    // Inject current datetime context before composing the message
    chatContext.ingestContextMessage(createDatetimeContext())
    const minecraftContext = createMinecraftContext()
    if (minecraftContext)
      chatContext.ingestContextMessage(minecraftContext)

    const isHeartbeat = source === 'heartbeat'
    const sendingCreatedAt = Date.now()
    // Q1 重构：心跳不创建假用户消息。source='heartbeat' 时 role 用 'system' 防止污染聊天历史。
    const userMsgRole = isHeartbeat ? 'system' as const : 'user' as const
    const streamingMessageContext: ChatStreamEventContext = {
      message: { role: userMsgRole, content: sendingMessage, createdAt: sendingCreatedAt, id: nanoid() },
      contexts: chatContext.getContextsSnapshot(),
      composedMessage: [],
      input: options.input,
    }
    contextObservability.recordLifecycle({
      phase: 'before-compose',
      channel: 'chat',
      sessionId,
      textPreview: sendingMessage || '(heartbeat pulse)',
      details: {
        contexts: streamingMessageContext.contexts,
      },
    })

    const isStaleGeneration = () => chatSession.getSessionGeneration(sessionId) !== generation
    const shouldAbort = () => isStaleGeneration()
    if (shouldAbort())
      return

    sending.value = true
    let hadExistingTurn = false

    const isForegroundSession = () => sessionId === activeSessionId.value

    const buildingMessage: StreamingAssistantMessage = { role: 'assistant', content: '', slices: [], tool_results: [], createdAt: Date.now(), id: nanoid() }

    const updateUI = () => {
      if (isForegroundSession()) {
        streamingMessage.value = cloneStreamingMessage(buildingMessage)
      }
    }

    updateUI()
    trackFirstMessage()

    try {
      await hooks.emitBeforeMessageComposedHooks(sendingMessage, streamingMessageContext)

      const contentParts: CommonContentPart[] = [{ type: 'text', text: sendingMessage }]

      if (options.attachments) {
        for (const attachment of options.attachments) {
          if (attachment.type === 'image') {
            contentParts.push({
              type: 'image_url',
              image_url: {
                url: `data:${attachment.mimeType};base64,${attachment.data}`,
              },
            })
          }
        }
      }

      const finalContent = contentParts.length > 1 ? contentParts : sendingMessage
      if (!streamingMessageContext.input) {
        streamingMessageContext.input = {
          type: 'input:text',
          data: {
            text: sendingMessage,
          },
        }
      }

      if (shouldAbort())
        return

      // Q1 重构：心跳不创建假用户消息。仅外部输入写入聊天历史。
      if (!isHeartbeat) {
        chatSession.appendSessionMessage(sessionId, {
          role: 'user',
          content: finalContent,
          createdAt: sendingCreatedAt,
          id: nanoid(),
        })
      }
      const sessionMessagesForSend = chatSession.getSessionMessages(sessionId)

      const categorizer = createStreamingCategorizer(activeProvider.value)
      let streamPosition = 0

      const parser = useLlmmarkerParser({
        onLiteral: async (literal) => {
          if (shouldAbort())
            return

          categorizer.consume(literal)

          const speechOnly = categorizer.filterToSpeech(literal, streamPosition)
          streamPosition += literal.length

          if (speechOnly.trim()) {
            buildingMessage.content += speechOnly

            await hooks.emitTokenLiteralHooks(speechOnly, streamingMessageContext)

            const lastSlice = buildingMessage.slices.at(-1)
            if (lastSlice?.type === 'text') {
              lastSlice.text += speechOnly
            }
            else {
              buildingMessage.slices.push({
                type: 'text',
                text: speechOnly,
              })
            }
            updateUI()
          }
        },
        onSpecial: async (special) => {
          if (shouldAbort())
            return

          await hooks.emitTokenSpecialHooks(special, streamingMessageContext)
        },
        onEnd: async (fullText) => {
          if (isStaleGeneration())
            return

          const finalCategorization = categorizeResponse(fullText, activeProvider.value)

          buildingMessage.categorization = {
            speech: finalCategorization.speech,
            reasoning: finalCategorization.reasoning,
          }
          updateUI()
        },
        minLiteralEmitLength: 24,
      })

      const toolCallQueue = createQueue<ChatSlices>({
        handlers: [
          async (ctx) => {
            if (shouldAbort())
              return
            if (ctx.data.type === 'tool-call') {
              buildingMessage.slices.push(ctx.data)
              updateUI()
              return
            }

            if (ctx.data.type === 'tool-call-result') {
              buildingMessage.tool_results.push(ctx.data)
              updateUI()
            }
          },
        ],
      })

      const newMessages = sessionMessagesForSend.map((msg) => {
        const { context: _context, id: _id, createdAt: _createdAt, ...withoutContext } = msg
        const rawMessage = toRaw(withoutContext)

        if (rawMessage.role === 'assistant') {
          const { slices: _slices, tool_results: _toolResults, categorization: _categorization, ...rest } = rawMessage as ChatAssistantMessage
          return toRaw(rest)
        }

        return rawMessage
      })

      const contextsSnapshot = chatContext.getContextsSnapshot()
      // 视觉未运行时清除残留的视觉 context，避免蝉"看到"不存在的东西
      const visionRunning = useVisionProcessingStore().isRunning
      if (!visionRunning) {
        const visionKeys = Object.keys(contextsSnapshot).filter(k => k.startsWith('vision:'))
        if (visionKeys.length > 0) {
          console.log('[chat] 视觉未运行，清除残留 context:', visionKeys)
          for (const k of visionKeys) delete contextsSnapshot[k]
        }
      }
      const contextPromptText = formatContextPromptText(contextsSnapshot)
      if (contextPromptText) {
        // Merge context into the latest user message instead of inserting a
        // separate user message, which would create consecutive same-role
        // messages forbidden by some providers (e.g. Anthropic → 400 error).
        // Appending at the end keeps the static history prefix stable for
        // LLM KV-cache reuse.
        // See: https://github.com/moeru-ai/airi/issues/1539
        const lastMessage = newMessages.at(-1)
        if (lastMessage && lastMessage.role === 'user') {
          // Append context after the user's content, separated by a newline.
          // Keeping it at the end of the last message preserves the static
          // history prefix for LLM KV-cache reuse.
          const existingParts = typeof lastMessage.content === 'string'
            ? [{ type: 'text' as const, text: lastMessage.content }]
            : lastMessage.content

          lastMessage.content = [
            ...existingParts,
            { type: 'text' as const, text: `\n${contextPromptText}` },
          ]
        }

        contextObservability.recordLifecycle({
          phase: 'prompt-context-built',
          channel: 'chat',
          sessionId,
          details: {
            contexts: contextsSnapshot,
            promptText: contextPromptText,
          },
        })
      }

      streamingMessageContext.composedMessage = newMessages as Message[]
      contextObservability.capturePromptProjection({
        sessionId,
        message: sendingMessage,
        contexts: contextsSnapshot,
        promptMessage: undefined,
        composedMessage: newMessages as Message[],
      })
      contextObservability.recordLifecycle({
        phase: 'after-compose',
        channel: 'chat',
        sessionId,
        textPreview: sendingMessage,
        details: {
          composedMessage: newMessages,
        },
      })

      await hooks.emitAfterMessageComposedHooks(sendingMessage, streamingMessageContext)
      await hooks.emitBeforeSendHooks(sendingMessage, streamingMessageContext)

      let fullText = ''
      const headers = (options.providerConfig?.headers || {}) as Record<string, string>

      if (shouldAbort())
        return

      hadExistingTurn = !!activeTurnSpan.value
      if (!hadExistingTurn)
        activeTurnSpan.value = startSpan(IOSpanNames.InteractionTurn)

      const llmSpan = startSpan(IOSpanNames.LLMInference, activeTurnSpan.value, {
        [IOAttributes.Subsystem]: IOSubsystems.LLM,
        [IOAttributes.GenAIRequestModel]: options.model,
      })
      const llmRequestTs = performance.now()
      let llmFirstTokenEmitted = false

      try {
        // 游戏状态预注入：查询五子棋和21点，确保蝉的 [刚刚] 里有最新对局信息
        const gameState = await gameAgent.pollGameState()
        if (gameState) stateMachine.setRecentEvents(gameState)
        const bjState = await gameAgent.pollBlackjackState()
        if (bjState) stateMachine.setRecentEvents(bjState)

        // Q2: 保存 [刚刚]——Phase 1 的 stream 会消费掉它，Phase 2 需要恢复
        const savedRecentEvents = stateMachine.getRecentEvents()

        // ---- Q2: Phase 1 - 行动决策 ----
        // 蝉先决定：想做一件事，还是单纯聊天？
        // 想做 → 只调工具，不许说话。工具结果回来后再说话。
        // 只聊天 → 正常回复。零额外开销。
        const ACT_PHASE = `
══════════════
蝉(You)，你想做一件事吗(´・ω・\`)？

想做 → 先调工具，拿到真实结果后再说话。
       ⚠️ 没调工具就是没做，不许在文字里假装做了。

不想说话 → 调用 builtIn_noReply，本次直接结束。调用一次即可。

只想说话 → 正常回复就好。
══════════════`

        const phase1Messages = newMessages.map(m => ({ ...m })) as Message[]
        const p1SysIdx = phase1Messages.findIndex(m => m.role === 'system')
        if (p1SysIdx >= 0) {
          phase1Messages[p1SysIdx] = {
            ...phase1Messages[p1SysIdx],
            content: (phase1Messages[p1SysIdx].content as string) + ACT_PHASE,
          }
        }

        let phase1Text = ''
        let phase1HadTools = false
        const phase1Results: string[] = []

        // noReply 一旦调用立即中断 Phase 1，防止 waitForTools 循环中重复调用
        const phase1Abort = new AbortController()

        try {
          await llmStore.stream(options.model, options.chatProvider, phase1Messages, {
            headers,
            tools: options.tools,
            waitForTools: true,
            abortSignal: phase1Abort.signal,
            onStreamEvent: async (event: StreamEvent) => {
              switch (event.type) {
                case 'tool-call':
                  phase1HadTools = true
                  toolCallQueue.enqueue({
                    type: 'tool-call',
                    toolCall: event,
                  })
                  break
                case 'tool-result':
                  phase1Results.push(
                    typeof event.result === 'string' ? event.result : JSON.stringify(event.result),
                  )
                  toolCallQueue.enqueue({
                    type: 'tool-call-result',
                    id: event.toolCallId,
                    result: event.result,
                  })
                  if ((window as any).__suppressReply) {
                    console.log('[chat] Phase 1 noReply 已调用，中断流')
                    phase1Abort.abort()
                  }
                  break
                case 'tool-error':
                  toolCallQueue.enqueue({
                    type: 'tool-call-result',
                    id: event.toolCallId,
                    isError: true,
                    result: event.result,
                  })
                  break
                case 'text-delta':
                  phase1Text += event.text
                  break
                case 'finish':
                  break
                case 'error':
                  throw event.error ?? new Error('Stream error')
              }
            },
          })
        }
        catch (err) {
          // noReply 中断流 → AbortError 是预期行为，不是错误
          if ((err as any)?.name !== 'AbortError' || !(window as any).__suppressReply) {
            throw err
          }
        }

        if (phase1HadTools && phase1Results.length > 0) {
          // builtIn_noReply：蝉选择了不回复，跳过 Phase 2
          if ((window as any).__suppressReply) {
            fullText = ''
            console.log('[chat] Phase 1 后蝉选择了不回复，跳过 Phase 2')
          }
          else {
          // 恢复 [刚刚]——Phase 1 的 stream 消费了它，Phase 2 需要游戏状态等上下文
          if (savedRecentEvents) {
            stateMachine.setRecentEvents(savedRecentEvents)
          }

          // Phase 1 的工具可能改变了游戏状态（开局/落子/要牌），重新轮询
          const freshGameState = await gameAgent.pollGameState()
          if (freshGameState) stateMachine.setRecentEvents(freshGameState)
          const freshBjState = await gameAgent.pollBlackjackState()
          if (freshBjState) stateMachine.setRecentEvents(freshBjState)

          // 蝉想做事！注入真实工具结果，进入 Phase 2 基于事实说话
          const SPEAK_PHASE = `
══════════════
你刚才执行了操作，以下是真实结果：

${phase1Results.join('\n')}

现在基于这些真实结果，自然地说话吧(´・ω・\`)。
══════════════`

          const p2SysIdx = newMessages.findIndex(m => m.role === 'system')
          if (p2SysIdx >= 0) {
            newMessages[p2SysIdx] = {
              ...newMessages[p2SysIdx],
              content: (newMessages[p2SysIdx].content as string) + SPEAK_PHASE,
            }
          }
          // 继续走 Phase 2 stream——正常流式输出到 UI
          }
        }
        else {
          // 蝉只想聊天。Phase 1 的文字就是回复，跳过 Phase 2。
          fullText = phase1Text
          if (phase1Text) {
            await parser.consume(phase1Text)
          }
        }

        // Phase 2: 仅当蝉调了工具且未选择不回复时走这里
        if (!fullText && !(window as any).__suppressReply) {
          const phase2Abort = new AbortController()

          try {
            await llmStore.stream(options.model, options.chatProvider, newMessages as Message[], {
              headers,
              tools: options.tools,
              // NOTICE: xsai stream may emit `finish` before tool steps continue, so keep waiting until
              // the final non-tool finish to avoid ending the chat turn with no assistant reply.
              waitForTools: true,
              abortSignal: phase2Abort.signal,
              onStreamEvent: async (event: StreamEvent) => {
                switch (event.type) {
                  case 'tool-call':
                    toolCallQueue.enqueue({
                      type: 'tool-call',
                      toolCall: event,
                    })

                    break
                  case 'tool-result':
                    toolCallQueue.enqueue({
                      type: 'tool-call-result',
                      id: event.toolCallId,
                      result: event.result,
                    })
                    if ((window as any).__suppressReply) {
                      console.log('[chat] Phase 2 noReply 已调用，中断流')
                      phase2Abort.abort()
                    }

                    break
                  case 'tool-error':
                    toolCallQueue.enqueue({
                      type: 'tool-call-result',
                      id: event.toolCallId,
                      isError: true,
                      result: event.result,
                    })

                    break
                  case 'text-delta':
                    if (!llmFirstTokenEmitted) {
                      llmFirstTokenEmitted = true
                      llmSpan.addEvent(IOEvents.LLMFirstToken, {
                        [IOAttributes.LLM_TTFT]: performance.now() - llmRequestTs,
                      })
                    }
                    fullText += event.text
                    await parser.consume(event.text)
                    break
                  case 'finish':
                    break
                  case 'error':
                    throw event.error ?? new Error('Stream error')
                }
              },
            })
          }
          catch (err) {
            if ((err as any)?.name !== 'AbortError' || !(window as any).__suppressReply) {
              throw err
            }
          }
        }

        llmSpan.setAttribute(IOAttributes.LLMTextLength, fullText.length)
      }
      finally {
        // TODO: Record errors on llmSpan
        llmSpan.end()
      }

      await parser.end()

      // builtIn_noReply：蝉选择不回复，清空文字但保留工具调用切片
      // 这样下一轮聊天记录里蝉能看到自己调用了 builtIn_noReply
      if ((window as any).__suppressReply) {
        delete (window as any).__suppressReply
        fullText = ''
        buildingMessage.content = ''
        buildingMessage.slices = buildingMessage.slices.filter(s => s.type !== 'text')
        console.log('[chat] 蝉选择了不回复')
      }

      if (!isStaleGeneration() && buildingMessage.slices.length > 0) {
        chatSession.appendSessionMessage(sessionId, toRaw(buildingMessage))
      }

      await hooks.emitStreamEndHooks(streamingMessageContext)
      await hooks.emitAssistantResponseEndHooks(fullText, streamingMessageContext)

      await hooks.emitAfterSendHooks(sendingMessage, streamingMessageContext)
      await hooks.emitAssistantMessageHooks({ ...buildingMessage }, fullText, streamingMessageContext)
      await hooks.emitChatTurnCompleteHooks({
        output: { ...buildingMessage },
        outputText: fullText,
        toolCalls: sessionMessagesForSend.filter(msg => msg.role === 'tool') as ToolMessage[],
      }, streamingMessageContext)

      // 心跳无输入保活：蝉输出完毕，复原定时器
      heartbeat._scheduleNoInputTimer()

      // 中期记忆提取：fire-and-forget，不阻塞用户
      if (fullText.trim()) {
        const chatConfig = options.chatProvider.chat(options.model) as unknown as { baseURL?: string; apiKey?: string }
        const summarizeConfig = {
          baseURL: chatConfig.baseURL || '',
          apiKey: chatConfig.apiKey || '',
          model: options.model,
        }
        // 同步 LLM 配置给活动总结和中期记忆用
        activityLog.setSummarizeConfig(summarizeConfig)
        memoryRepo.setLLMConfig(summarizeConfig)
        lastExtractionConfig = summarizeConfig
        extractionBatch.push({ userMessage: sendingMessage, assistantMessage: fullText })
        if (extractionBatch.length >= EXTRACTION_BATCH_SIZE) {
          const rounds = extractionBatch.splice(0)
          console.log(`[中期记忆] 攒 ${rounds.length} 轮触发批量提取`)
          memoryRepo.extractAndStoreBatch(rounds, summarizeConfig)
            .catch(err => console.warn('[中期记忆] 批量提取失败:', err))
        }
      }

      if (isForegroundSession()) {
        streamingMessage.value = { role: 'assistant', content: '', slices: [], tool_results: [] }
      }
    }
    catch (error) {
      console.error('Error sending message:', error)
      throw error
    }
    finally {
      if (!hadExistingTurn && activeTurnSpan.value) {
        activeTurnSpan.value.end()
        activeTurnSpan.value = undefined
      }
      sending.value = false
    }
  }

  async function ingest(
    sendingMessage: string,
    options: SendOptions,
    targetSessionId?: string,
    source: 'user' | 'heartbeat' | 'agent' = 'user',
  ) {
    const sessionId = targetSessionId || activeSessionId.value
    const generation = chatSession.getSessionGeneration(sessionId)

    // P2.1：source 参数替代了旧的 window.__heartbeatTriggered hack。
    // 仅人输入更新计时和事件计数器；心跳和 agent 消息不计入。
    if (source === 'user') {
      heartbeat._noteHumanInput()
      eventSynthesis.recordHumanInput()
    }

    return new Promise<void>((resolve, reject) => {
      sendQueue.enqueue({
        sendingMessage,
        options,
        generation,
        sessionId,
        source,
        deferred: { resolve, reject },
      })
    })
  }

  async function ingestOnFork(
    sendingMessage: string,
    options: SendOptions,
    forkOptions?: ForkOptions,
  ) {
    const baseSessionId = forkOptions?.fromSessionId ?? activeSessionId.value
    if (!forkOptions)
      return ingest(sendingMessage, options, baseSessionId)

    const forkSessionId = await chatSession.forkSession({
      fromSessionId: baseSessionId,
      atIndex: forkOptions.atIndex,
      reason: forkOptions.reason,
      hidden: forkOptions.hidden,
    })
    return ingest(sendingMessage, options, forkSessionId || baseSessionId)
  }

  function cancelPendingSends(sessionId?: string) {
    for (const queued of pendingQueuedSends.value) {
      if (sessionId && queued.sessionId !== sessionId)
        continue

      queued.cancelled = true
      queued.deferred.reject(new Error('Chat session was reset before send could start'))
    }

    pendingQueuedSends.value = sessionId
      ? pendingQueuedSends.value.filter(item => item.sessionId !== sessionId)
      : []
  }

  function getPendingQueuedSendSnapshot() {
    return pendingQueuedSends.value.map(queued => ({
      sessionId: queued.sessionId,
      generation: queued.generation,
      cancelled: !!queued.cancelled,
      messagePreview: queued.sendingMessage.slice(0, 120),
      hasAttachments: !!queued.options.attachments?.length,
      inputType: queued.options.input?.type,
    } satisfies QueuedSendSnapshot))
  }

  return {
    sending,
    pendingQueuedSendCount,

    ingest,
    ingestOnFork,
    cancelPendingSends,
    getPendingQueuedSendSnapshot,

    clearHooks: hooks.clearHooks,

    emitBeforeMessageComposedHooks: hooks.emitBeforeMessageComposedHooks,
    emitAfterMessageComposedHooks: hooks.emitAfterMessageComposedHooks,
    emitBeforeSendHooks: hooks.emitBeforeSendHooks,
    emitAfterSendHooks: hooks.emitAfterSendHooks,
    emitTokenLiteralHooks: hooks.emitTokenLiteralHooks,
    emitTokenSpecialHooks: hooks.emitTokenSpecialHooks,
    emitStreamEndHooks: hooks.emitStreamEndHooks,
    emitAssistantResponseEndHooks: hooks.emitAssistantResponseEndHooks,
    emitAssistantMessageHooks: hooks.emitAssistantMessageHooks,
    emitChatTurnCompleteHooks: hooks.emitChatTurnCompleteHooks,

    onBeforeMessageComposed: hooks.onBeforeMessageComposed,
    onAfterMessageComposed: hooks.onAfterMessageComposed,
    onBeforeSend: hooks.onBeforeSend,
    onAfterSend: hooks.onAfterSend,
    onTokenLiteral: hooks.onTokenLiteral,
    onTokenSpecial: hooks.onTokenSpecial,
    onStreamEnd: hooks.onStreamEnd,
    onAssistantResponseEnd: hooks.onAssistantResponseEnd,
    onAssistantMessage: hooks.onAssistantMessage,
    onChatTurnComplete: hooks.onChatTurnComplete,
  }
})
