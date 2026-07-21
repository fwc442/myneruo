/**
 * builtIn_readActivityBuffer — 蝉回顾当前活动的画面记录
 *
 * 蝉在长时间活动中（看视频/打游戏）可以用这个工具回顾
 * "刚才发生了什么"，避免滑动窗口+对话把早期画面信息淹没。
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'
import { activityLog } from '../database/repos/activity.repo'

export async function createReadActivityBufferTool() {
  return [
    await tool({
      name: 'builtIn_readActivityBuffer',
      description:
        '查看你在当前活动中看到过的画面记录（视觉系统每隔几秒记录的屏幕描述）。'
        + '当你需要回忆起活动早期的内容、或者不确定刚才发生了什么时使用。'
        + '只能看最近几条，用于保持对当前活动的记忆连续性。',
      parameters: z.object({
        count: z.number().min(1).max(10).default(5).describe('查看最近几条画面记录，默认 5 条'),
      }),
      execute: async ({ count }) => {
        return activityLog.readBuffer(count)
      },
    }),
  ]
}
