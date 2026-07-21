/**
 * builtIn_searchMemory — 蝉主动搜索自己的中期记忆库
 *
 * 蝉想知道什么、想回忆什么的时候，自己搜自己的记忆。
 * 不是代码替她检索塞进上下文——是她主动去找。
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'
import { memoryRepo } from '../database/repos/memory.repo'

export async function createSearchMemoryTool() {
  return [
    await tool({
      name: 'builtIn_searchMemory',
      description:
        '搜索你的中长期记忆库。当你需要回忆某件事、查找某个信息、'
        + '或者不确定自己是否知道某件事时使用。'
        + '你只能搜到自己记忆库里已有的内容——这些是你和用户之前聊过、被记录下来的事情。'
        + '搜索结果按相关度排序，最相关的排在最前面。',
      parameters: z.object({
        query: z.string().describe('搜索关键词或问题，用自然语言描述你想找什么'),
        limit: z.number().min(1).max(10).default(5).describe('返回几条结果，默认 5 条'),
      }),
      execute: async ({ query, limit }) => {
        const results = await memoryRepo.search(query, limit)
        if (results.length === 0) {
          return '记忆库里没有找到相关内容。可能是还没记录过这方面的事情。'
        }
        return results.map((m, i) => {
          const time = new Date(m.created_at).toLocaleString('zh-CN', { hour12: false })
          const typeLabel: Record<string, string> = {
            fact: '事实', decision: '决定', preference: '偏好',
            todo: '待办', constraint: '限制', glossary: '术语',
          }
          return `[${i + 1}] [${typeLabel[m.memory_type] || m.memory_type}] ${m.content}\n   （${time}，相关度约 ${Math.round((m.importance || 0.5) * 100)}%）`
        }).join('\n\n')
      },
    }),
  ]
}
