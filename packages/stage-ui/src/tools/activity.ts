/**
 * builtIn_activity — 蝉宣布活动的工具
 *
 * ## 设计意图
 *
 * 蝉自己决定在干什么——写日记、打游戏、发呆、跟球聊天。
 * 代码只记录，不预设活动类型、不影响参数（参数变更走 feel 和入向标签）。
 *
 * ## 工具行为
 *
 * - 开始新活动 → 旧活动自动结束（endedBy='interrupt'）
 * - 结束活动 → 标记 endedBy='self'
 * - action 参数让蝉选择"开始"还是"结束"
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'
import { activityLog } from '../database/repos/activity.repo'

export async function createActivityTool() {
  return [
    await tool({
      name: 'builtIn_activity',
      description:
        '告诉系统你现在在做什么。'
        + ' 当你开始做一件事——打游戏、写日记、发呆、跟球聊天——用这个工具记录。'
        + ' 做完一件事也可以标记结束。'
        + ' 这不会改变你的状态参数，只是记录。',
      parameters: z.object({
        action: z
          .enum(['start', 'end'])
          .describe('"start" = 开始做一件事，"end" = 做完当前的事'),
        what: z
          .string()
          .optional()
          .describe('你在做什么。start 时需要。用你自己的话描述。如 "打红警"、"写日记"、"发呆"'),
        note: z
          .string()
          .optional()
          .describe('可选的备注。如 "赢了第一局" 或 "写到一半不想写了"'),
      }),
      execute: async (input) => {
        const { action, what, note } = input as { action: 'start' | 'end'; what?: string; note?: string }

        if (action === 'start') {
          if (!what) return '✗ 开始什么？你需要说在做什么。'
          const record = activityLog.start(what, note)
          const current = activityLog.getAll().filter(r => r.endedAt === null && r.id !== record.id)
          if (current.length > 0) {
            return `✓ 知道了。开始${what}。（之前的${current[0].what}已结束）`
          }
          return `✓ 知道了。开始${what}。`
        }

        if (action === 'end') {
          const ended = activityLog.end()
          if (!ended) return '✓ 你没有在做的事。'
          return `✓ 知道了。${ended.what}结束了。`
        }

        return '✓ 嗯。'
      },
    }),
  ]
}
