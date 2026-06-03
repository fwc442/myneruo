import type { CommonContentPart } from '@xsai/shared-chat'

import type { VisionWorkloadId } from '../../../composables/vision/use-vision-workloads'

import { ContextUpdateStrategy } from '@proj-airi/server-sdk'
import { nanoid } from 'nanoid'
import { defineStore, storeToRefs } from 'pinia'
import { ref } from 'vue'

import { useVisionInference } from '../../../composables/vision'
import { getVisionWorkload } from '../../../composables/vision/use-vision-workloads'
import { useModsServerChannelStore } from '../../mods/api/channel-server'
import { useChatContextStore } from '../../chat/context-store'
import { useVisionStore } from './store'
import { activityLog } from '../../../database/repos/activity.repo'
import { eventSynthesis } from '../../../database/repos/event-synthesis.repo'

export interface VisionCapturePayload {
  imageDataUrl: string
  workloadId: VisionWorkloadId
  sourceId?: string
  capturedAt?: number
  publishContext?: boolean
}

function getVisionContextId(payload: Pick<VisionCapturePayload, 'workloadId' | 'sourceId'>) {
  return payload.sourceId
    ? `vision:${payload.workloadId}:${payload.sourceId}`
    : `vision:${payload.workloadId}`
}

export const useVisionOrchestratorStore = defineStore('vision-orchestrator', () => {
  const visionStore = useVisionStore()
  const { activeProvider, activeModel } = storeToRefs(visionStore)
  const modsServerChannelStore = useModsServerChannelStore()
  const { runVisionInference, lastText } = useVisionInference()

  const lastResultText = ref('')
  const lastResultAt = ref<number | null>(null)
  const lastError = ref<string | null>(null)
  const lastWorkloadId = ref<VisionWorkloadId>('screen:interpret')

  // ==========================================================================
  // 视频检测 — 不对称消抖
  //
  // 进入快（30s = 10 tick），退出中等（60s = 20 tick）。
  // 吸收 Alt-Tab 短时中断和视频自动播放下一个（黑屏几秒）。
  // 心跳安全网兜底：视觉关闭/异常超 3min 自动切回发呆。
  // ==========================================================================

  let videoCounter = 0
  let noVideoCounter = 0
  const VIDEO_ENTER_TICKS = 10
  const VIDEO_EXIT_TICKS = 20

  // 视觉模型输出末尾带 [视频]/[游戏]/[网页]/[代码]/[桌面] 标签
  // 只检测 [视频] 标签——其他类型暂无对应活动

  function detectVideoContent(text: string): boolean {
    if (!text) return false
    return text.includes('[视频]')
  }

  function handleActivityDetection(text: string): void {
    const hasVideo = detectVideoContent(text)

    if (hasVideo) {
      videoCounter++
      noVideoCounter = 0
    } else {
      noVideoCounter++
      videoCounter = 0
    }

    const current = activityLog.getCurrent()
    const isWatchingVideo = current?.what === '看视频中'

    if (videoCounter >= VIDEO_ENTER_TICKS && !isWatchingVideo) {
      activityLog.start('看视频中')
      console.log('[视觉] 🎬 检测到视频内容 → 切换活动: 看视频中')
    } else if (noVideoCounter >= VIDEO_EXIT_TICKS && isWatchingVideo) {
      const ended = activityLog.end()
      if (ended) {
        eventSynthesis.recordActivityCompleted(ended.what, Date.now() - ended.startedAt)
      }
      activityLog.start('发呆中')
      console.log('[视觉] 🛑 视频内容消失 → 切换活动: 发呆中')
    }
  }

  async function processCapture(payload: VisionCapturePayload) {
    if (!activeProvider.value || !activeModel.value)
      throw new Error('Vision model is not configured')

    lastWorkloadId.value = payload.workloadId

    const text = await runVisionInference({
      imageDataUrl: payload.imageDataUrl,
      workloadId: payload.workloadId,
    })

    lastResultText.value = text
    lastResultAt.value = Date.now()
    lastError.value = null

    // 视觉帧追加到活动缓冲区（供活动结束时 LLM 总结用）
    activityLog.appendFrame(text)

    // 视觉活动检测：根据画面内容自动切换活动（发呆中 ↔ 看视频中）
    handleActivityDetection(text)

    if (payload.publishContext) {
      const workload = getVisionWorkload(payload.workloadId)
      const content: CommonContentPart[] = [
        { type: 'text', text },
        {
          type: 'image_url',
          image_url: {
            url: payload.imageDataUrl,
          },
        },
      ]

      modsServerChannelStore.sendContextUpdate({
        strategy: ContextUpdateStrategy.ReplaceSelf,
        contextId: getVisionContextId(payload),
        text,
        content,
        metadata: {
          module: 'vision',
          workload: workload.id,
          workloadLabel: workload.label,
          sourceId: payload.sourceId,
          capturedAt: payload.capturedAt,
          provider: activeProvider.value,
          model: activeModel.value,
        },
      })

      // 直接注入 context store，绕过 WebSocket 往返（单窗口可靠送达）
      const chatContext = useChatContextStore()
      chatContext.ingestContextMessage({
        id: nanoid(),
        contextId: getVisionContextId(payload),
        strategy: ContextUpdateStrategy.ReplaceSelf,
        text,
        createdAt: Date.now(),
        metadata: {
          source: {
            id: 'airi:vision',
            kind: 'plugin',
            plugin: { id: 'airi:vision' },
          },
        },
      })

      return { contextUpdates: 1, text }
    }

    return { contextUpdates: 0, text }
  }

  function recordError(error: unknown) {
    lastError.value = error instanceof Error ? error.message : String(error)
  }

  return {
    lastText,
    lastResultText,
    lastResultAt,
    lastError,
    lastWorkloadId,
    processCapture,
    recordError,
  }
})
