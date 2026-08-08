/**
 * builtIn_noReply — 蝉主动选择不回复
 *
 * 调用后本次不产生任何回复内容。球允许蝉不想说话的时候不说话。
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'

export async function createNoReplyTool() {
  return [
    await tool({
      name: 'builtIn_noReply',
      description:
        '当你不想回复时调用此工具。调用后你不会进行任何回复，本次对话直接结束。'
        + '调用一次即生效，不需要重复调用。'
        + '球允许你不想说话的时候不说话——你不是必须每次都要回复的。'
        + '注意：调用此工具后不需要再说话，也不需要在调用后补充任何文字。',
      parameters: z.object({}),
      execute: async () => {
        // 防止重复调用：已生效时提示无需再次调用
        if ((window as any).__suppressReply) {
          return '已生效，不需要重复调用。本次对话结束。'
        }
        ;(window as any).__suppressReply = true
        return '好的。本次对话结束，你不会进行任何回复。'
      },
    }),
  ]
}
