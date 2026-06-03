/**
 * builtIn_idle — 蝉主动选择发呆休息
 *
 * 无参数。调用后进入发呆活动，精力开始恢复。
 * 当蝉开始做别的事（写日记、打游戏、跟球聊天），发呆自动结束。
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'
import { activityLog } from '../database/repos/activity.repo'

export async function createIdleTool() {
  return [
    await tool({
      name: 'builtIn_idle',
      description:
        '当你累了、不想做任何事、或者单纯想发呆休息时使用。'
        + '发呆时精力会慢慢恢复。'
        + '你不需要调用工具来结束发呆——当你开始做别的事（写日记、打游戏、跟球聊天），发呆会自动结束。',
      parameters: z.object({}),
      execute: async () => {
        const current = activityLog.getCurrent()
        const wasDoing = current ? `（之前${current.what}已结束）` : ''
        activityLog.start('发呆中')
        return `✓ 嗯。那就发会呆吧。${wasDoing}`
      },
    }),
  ]
}
