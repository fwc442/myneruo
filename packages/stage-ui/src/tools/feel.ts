/**
 * builtIn_feel — 蝉表达感受的工具
 *
 * ## 设计意图
 *
 * 蝉不直接改参数，也不看标签库。她通过这个工具有限的 8 个预置标签表达感受。
 * 代码收到标签 → 入向查表 → 改状态机参数。
 *
 * 这是"代码管客观，蝉管主观"的接口：心情和孤独不随时间自动变化，
 * 只有蝉通过 feel 说"我开心了"或"我闷了"时才会变。
 *
 * ## 预置标签
 *
 * 开心 / 低落 / 闷 / 想说话了 / 不想说话 / 手痒了 / 累了 / 精力满满
 *
 * ## 自定义标签
 *
 * 蝉可以写任意文字。如果未匹配已有入向标签，stateMachine.feel() 会自动创建新标签，
 * 默认映射 mood(-5) + expression(+5)。
 */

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

        // 交给状态机：先匹配入向标签，匹配不上则自动创建
        const result = stateMachine.feel(tag)
        const p = result.params

        if (result.changed) {
          // 返回简短的确认，不暴露数字
          const mood = p.mood > 70 ? '心情不错' : p.mood < 30 ? '有点低落' : '心情一般'
          const lonely = p.loneliness > 70 ? '有点闷' : '还行'
          return `✓ 知道了。${mood}，${lonely}。`
        }
        return '✓ 嗯。'
      },
    }),
  ]
}
