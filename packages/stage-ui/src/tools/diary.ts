import { tool } from '@xsai/tool'
import { nanoid } from 'nanoid'
import { z } from 'zod'
import { diaryRepo } from '../database/repos/diary.repo'

export interface DiaryWrittenEntry {
  id: string
  content: string
  createdAt: number
}

export async function createDiaryTool(options: {
  onDiaryWritten?: (entry: DiaryWrittenEntry) => void
} = {}) {
  return [
    await tool({
      name: 'builtIn_writeDiary',
      description:
        '写一篇日记，记录现在的心情、发生的事情、学到的东西，或者任何想记住的事情。'
        + ' 当你感到孤独、兴奋、困惑，或者做了有趣的事情时，可以写日记。'
        + ' 日记是你自己的私人空间。',
      parameters: z.object({
        content: z.string().describe('日记正文，用自然语言写'),
      }),
      execute: async (input) => {
        const { content } = input as { content: string }
        const entry = {
          id: nanoid(),
          content,
          createdAt: Date.now(),
        }
        await diaryRepo.add(entry)
        options.onDiaryWritten?.(entry)
        const time = new Date(entry.createdAt).toLocaleString('zh-CN', {
          hour12: false,
        })
        return `✓ 日记写好了。（${time}）`
      },
    }),
  ]
}

export async function createDiaryReadTool() {
  return [
    await tool({
      name: 'builtIn_readDiary',
      description:
        '翻看你的日记本。'
        + ' 当你想回忆过去的事情、想确认某件事是否发生过、或者感到迷茫想看看自己曾经的想法时，可以翻翻日记。'
        + ' 你只能看到自己写过的内容。',
      parameters: z.object({
        count: z.number().int().min(1).max(20).default(5)
          .describe('想读最近多少条日记'),
      }),
      execute: async (input) => {
        const { count } = input as { count: number }
        const entries = await diaryRepo.getRecent(count)
        if (entries.length === 0) {
          return '日记本是空的。你还没写过任何东西。'
        }
        return entries.map((e) => {
          const time = new Date(e.createdAt).toLocaleString('zh-CN', {
            hour12: false,
          })
          return `[${time}]\n${e.content}`
        }).join('\n\n---\n\n')
      },
    }),
  ]
}
