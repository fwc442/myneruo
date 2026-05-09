import type { StreamOptions } from '@proj-airi/core-agent'
import type { WebSocketEvents } from '@proj-airi/server-sdk'
import type { ChatProvider } from '@xsai-ext/providers/utils'
import type { Message, Tool } from '@xsai/shared-chat'

import { streamFrom as coreStreamFrom, isToolRelatedError, modelKey } from '@proj-airi/core-agent'
import { listModels } from '@xsai/model'
import { uniqBy } from 'es-toolkit'
import { defineStore } from 'pinia'
import { ref } from 'vue'

import { createActivityTool, createDiaryReadTool, createDiaryTool, createFeelTool, createSparkCommandTool, debug, mcp } from '../tools'
// Side-effect import: mounts window.seedRepo for console access
import '../database/repos/seed.repo'
// Side-effect import: mounts window.heartbeat for console access
import '../database/repos/heartbeat.repo'
// Side-effect import: mounts window.stateMachine for console access
import '../database/repos/state-machine.repo'
// Side-effect import: mounts window.activityLog for console access
import '../database/repos/activity.repo'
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

      // 注入待处理的心跳叙事（作为系统消息，不在聊天栏显示）
      const pendingHeartbeat = (window as any).__heartbeatNarrative as string | undefined
      const augmentedMessages = [...messages]
      if (pendingHeartbeat) {
        augmentedMessages.push({ role: 'system', content: pendingHeartbeat } as Message)
        delete (window as any).__heartbeatNarrative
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
          return uniqBy(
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
              ...await createFeelTool(),
              ...await createActivityTool(),
            ].toReversed(),
            tool => toolNameFrom(tool) ?? tool,
          ).toReversed()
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
