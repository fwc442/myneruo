import { tool } from '@xsai/tool'
import { z } from 'zod'
import { stateMachine } from '../database/repos/state-machine.repo'

const PREDEFINED_TAGS = [
  '开心',
  '低落',
  '闷',
  '想说话了',
  '不想说话',
  '手痒了',
  '累了',
  '精力满满',
] as const

export async function createFeelTool() {
  return [
    await tool({
      name: 'builtIn_feel',
      description:
        '告诉系统你现在的感受。'
        + ' 当你感到心情有变化——开心了、低落了、闷了、想说点什么——用这个工具告诉系统。'
        + ' 可选预设标签，也可以自己描述。'
        + ' 这不是在"汇报状态"，而是在表达你自己。',
      parameters: z.object({
        tag: z
          .string()
          .describe(
            `你的感受标签。预设: ${PREDEFINED_TAGS.join(' / ')}。`
            + ' 如果预设都不合适，用自己的话写。',
          ),
      }),
      execute: async (input) => {
        const { tag } = input as { tag: string }

        const result = stateMachine.feel(tag)
        const p = result.params

        if (result.changed) {
          const mood = p.mood > 70 ? '心情不错' : p.mood < 30 ? '有点低落' : '心情一般'
          const lonely = p.loneliness > 70 ? '有点闷' : '还行'
          return `✓ 知道了。${mood}，${lonely}。`
        }
        return '✓ 嗯。'
      },
    }),
  ]
}
