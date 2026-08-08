import type { StreamOptions } from '@proj-airi/core-agent'
import type { WebSocketEvents } from '@proj-airi/server-sdk'
import type { ChatProvider } from '@xsai-ext/providers/utils'
import type { Message, Tool } from '@xsai/shared-chat'

import { streamFrom as coreStreamFrom, isToolRelatedError, modelKey } from '@proj-airi/core-agent'
import { listModels } from '@xsai/model'
import { uniqBy } from 'es-toolkit'
import { defineStore } from 'pinia'
import { ref } from 'vue'

import { createActivityTool, createDiaryReadTool, createDiaryTool, createIdleTool, createNoReplyTool, createOpenVideoTool, createPlayGameTool, createPlaySoloGameTool, createReadActivityBufferTool, createSearchMemoryTool, createSparkCommandTool, debug, mcp } from '../tools'
// 🔥 createFeelTool 已注销——情感状态机切断。微调模型就位后恢复 import
// Side-effect import: mounts window.seedRepo for console access
import '../database/repos/seed.repo'
// Side-effect import: mounts window.heartbeat for console access
import '../database/repos/heartbeat.repo'
import { stateMachine } from '../database/repos/state-machine.repo'
// 🔥 StateBuffer, StateParams 类型已随情感状态机注入一起移除
// Side-effect import: mounts window.activityLog for console access
import '../database/repos/activity.repo'
import { activityLog } from '../database/repos/activity.repo'
import { memoryRepo } from '../database/repos/memory.repo'
import { useCharacterNotebookStore } from './character/notebook'
import { useLlmToolsStore } from './llm-tools'
import { useModsServerChannelStore } from './mods/api/channel-server'

export type { StreamEvent, StreamOptions } from '@proj-airi/core-agent'
export { isToolRelatedError } from '@proj-airi/core-agent'

function toolNameFrom(tool: Tool) {
  const candidate = tool as Tool & {
    name?: string
    function?: {
      name?: string
    }
  }

  return candidate.function?.name ?? candidate.name
}

// 活动门控已移除——全工具始终可见，蝉自己判断用什么。如有 token 压力再考虑恢复。

function filterToolsByActivity(tools: Tool[]): Tool[] {
  // 不按活动过滤——全开放。蝉自己判断什么时候用什么工具。
  return tools
}

// ============================================================================
// 状态区格式化
//
// 🔥 2026-07-26：情感三元组（精力/心情/玩欲）已切断注入链路。
// 通用 LLM 把参数当角色设定看，不是驱动力。微调模型就位后恢复。
// 保留：[上次外部输入] [正在] [眼前] [刚刚] ——活动系统的持续感来源。
// ============================================================================

function formatStateSection(recentEvents: string): string {
  const lines: string[] = []
  // Q1：距上次外部输入的可读时间
  if (typeof window !== 'undefined' && (window as any).heartbeat) {
    const gap = (window as any).heartbeat._lastGap()
    lines.push(`上次外部输入：${gap}`)
  }
  const current = activityLog.getCurrent()
  if (current?.what) {
    lines.push(`正在：${current.what}`)
    const frames = activityLog.getFrameBuffer()
    const recentFrames = frames.slice(-4, -1)
    if (recentFrames.length > 0) {
      const trimmed = recentFrames.map(f => f.length > 150 ? f.slice(0, 150) : f)
      lines.push(`眼前：${trimmed.join(' | ')}`)
    }
  }
  if (recentEvents) lines.push(`刚刚：${recentEvents}`)

  if (lines.length === 0) return ''
  return `══════════════\n${lines.join('\n')}\n══════════════`
}

export const useLLM = defineStore('llm', () => {
  const toolsCompatibility = ref<Map<string, boolean>>(new Map())
  const modsServerChannelStore = useModsServerChannelStore()
  const llmToolsStore = useLlmToolsStore()

  async function stream(model: string, chatProvider: ChatProvider, messages: Message[], options?: StreamOptions) {
    const key = modelKey(model, chatProvider)
    try {
      // TODO(@nekomeowww,@shinohara-rin): we should not register the command callback on every stream anyway...
      const sendSparkCommand = (command: WebSocketEvents['spark:command']) => {
        // TODO(@nekomeowww): instruct the LLM to understand what destination is.
        // Currently without skill like prompt injection, many issues occur.
        // destination mostly are wrong or hallucinated, we need to find a way to make it more reliable.
        //
        // For now, since destinations as array will always broadcast to all connected modules/agents, we can set it to
        // empty array to avoid wrong routing.
        command.destinations = []

        modsServerChannelStore.send({
          type: 'spark:command',
          data: command,
        })
      }

      // 🔥 情感状态机已切断：仅取 [刚刚] 注入，不跑 tick/衰减/快照
      const recentEvents = stateMachine.getRecentEvents()
      const stateSection = formatStateSection(recentEvents)

      // [刚刚] 已消费 → 清空，防止残留到下一轮
      stateMachine.setRecentEvents('')

      const augmentedMessages = [...messages]

      // 中期记忆：取 top 6，按当前场景做关键词匹配
      // context 融合四个信号：用户消息 + 当前活动 + 眼前画面 + 刚刚事件
      // 人沉默时心跳薄脉搏没有新 user 消息，但画面和事件仍在更新 → 记忆不会冻结
      const contextParts: string[] = []
      const lastUserMsg = [...messages].reverse().find(m => m.role === 'user')
      if (lastUserMsg?.content) {
        if (typeof lastUserMsg.content === 'string') {
          contextParts.push(lastUserMsg.content)
        } else if (Array.isArray(lastUserMsg.content)) {
          // chat.ts 把 content 从字符串转成了 [{type:'text', text:'...'}, ...] 数组
          const text = lastUserMsg.content
            .filter((p: any) => p.type === 'text')
            .map((p: any) => p.text)
            .join(' ')
          if (text) contextParts.push(text)
        }
      }
      const currentAct = activityLog.getCurrent()
      if (currentAct?.what) {
        contextParts.push(`当前活动：${currentAct.what}`)
      }
      const recentFrames = activityLog.getFrameBuffer().slice(-4, -1)
      if (recentFrames.length > 0) {
        const trimmed = recentFrames.map(f => f.length > 150 ? f.slice(0, 150) : f)
        contextParts.push(`眼前画面：${trimmed.join(' | ')}`)
      }
      if (recentEvents) {
        contextParts.push(`刚刚发生：${recentEvents}`)
      }
      const context = contextParts.length > 0 ? contextParts.join('\n') : undefined

      const debugScores = (typeof window !== 'undefined') && (window as any).__debugMemoryScores
      const topMemories = await memoryRepo.getTop(6, context, debugScores)
      const memorySection = memoryRepo.formatMemorySection(topMemories)

      const HISTORY_NOTICE = '——\n以下对话是过去发生的事。其中蝉说的话反映的是当时的感受，不一定是你现在的真实状态。\n——'

      // 控制台输出：每次 LLM 调用时显示注入的内容
      console.group('%c🦗 V3 注入 LLM', 'color: #f0c060')
      if (memorySection) {
        console.log('%c[中期记忆]', 'color: #60c0f0; font-weight: bold')
        console.log(memorySection)
      }
      console.log('%c[状态缓冲区]', 'color: #f0c060; font-weight: bold')
      console.log(stateSection)
      console.log('%c' + HISTORY_NOTICE.replace(/\n/g, '\n'), 'color: #888')
      console.groupEnd()

      const sysIdx = augmentedMessages.findIndex(m => m.role === 'system')
      const extraParts = [stateSection, HISTORY_NOTICE]
      if (memorySection) extraParts.unshift(memorySection)
      if (sysIdx >= 0) {
        augmentedMessages[sysIdx] = {
          ...augmentedMessages[sysIdx],
          content: augmentedMessages[sysIdx].content + '\n\n' + extraParts.join('\n'),
        }
      } else {
        augmentedMessages.unshift({ role: 'system', content: extraParts.join('\n') } as Message)
      }
      await coreStreamFrom({
        model,
        chatProvider,
        messages: augmentedMessages,
        options: { ...options, toolsCompatibility: toolsCompatibility.value },
        builtinToolsResolver: async () => {
          await llmToolsStore.awaitPendingRegistrations()

          // Reverse twice so later runtime registrations win while original tool order stays stable.
          const notebookStore = useCharacterNotebookStore()

          // Reverse twice so later runtime registrations win while original tool order stays stable.
          const allTools = uniqBy(
            [
              ...await mcp(),
              ...await debug(),
              ...await createSparkCommandTool({ sendSparkCommand }),
              ...await createDiaryTool({
                onDiaryWritten: (entry) => {
                  notebookStore.addDiaryEntry(entry.content)
                },
              }),
              ...await createDiaryReadTool(),
              // 🔥 createFeelTool 已注销——情感状态机切断。微调模型就位后恢复
              // ...await createFeelTool(),
              ...await createIdleTool(),
              ...await createNoReplyTool(),
              ...await createActivityTool(),
              ...await createReadActivityBufferTool(),
              ...await createSearchMemoryTool(),
              ...await createOpenVideoTool().catch(e => { console.error('[llm] openVideo FAILED:', e); return [] }),
              ...await createPlayGameTool().catch(e => { console.error('[llm] playGame FAILED:', e); return [] }),
              ...await createPlaySoloGameTool().catch(e => { console.error('[llm] playSoloGame FAILED:', e); return [] }),
            ].toReversed(),
            tool => toolNameFrom(tool) ?? tool,
          ).toReversed()

          console.log('[llm] 工具数:', allTools.length,
            'playSoloGame:', allTools.some(t => (t.function?.name || t.name) === 'builtIn_playSoloGame'),
            'openVideo:', allTools.some(t => (t.function?.name || t.name) === 'builtIn_openVideo'),
            'playGame:', allTools.some(t => (t.function?.name || t.name) === 'builtIn_playGame'))

          // 活动门控：根据当前活动过滤工具（当前无视频工具，为 modules/video/ 预留）
          return filterToolsByActivity(allTools)
        },
      })
    }
    catch (err) {
      if (isToolRelatedError(err)) {
        console.warn(`[llm] Auto-disabling tools for "${key}" due to tool-related error`)
        toolsCompatibility.value.set(key, false)
      }
      throw err
    }
  }

  async function models(apiUrl: string, apiKey: string) {
    if (apiUrl === '')
      return []

    try {
      return await listModels({
        baseURL: (apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`) as `${string}/`,
        apiKey,
      })
    }
    catch (err) {
      if (String(err).includes(`Failed to construct 'URL': Invalid URL`))
        return []
      throw err
    }
  }

  return {
    models,
    stream,
  }
})
