/**
 * builtIn_playGame / builtIn_playSoloGame — 游戏工具
 *
 * playGame：五子棋对弈（两玩家，球+蝉）
 * playSoloGame：21点单人（蝉 vs 庄家），蝉独处时自己玩
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'
import { activityLog } from '../database/repos/activity.repo'
import { gameAgent } from '../database/repos/game-agent.repo'
import { stateMachine } from '../database/repos/state-machine.repo'

// ============================================================================
// 五子棋对弈（双人）
// ============================================================================

export async function createPlayGameTool() {
  return [
    await tool({
      name: 'builtIn_playGame',
      description:
        '和球一起玩五子棋。你和球轮流落子，先在横/竖/斜方向连成五子者获胜。'
        + '调用此工具来：①开始游戏（action="start"），②落子（action="move"，x是列号0-14，y是行号0-14）。'
        + '棋盘中 · 为空位、● 为球的棋子（黑）、○ 为你的棋子（白）。'
        + '使用时机：心跳提示轮到你了，或者你想主动发起一局对弈。'
        + '你可以选择不下棋而只聊天——心跳只是提醒，不是命令。',
      parameters: z.object({
        action: z.enum(['start', 'move']).describe(
          'start=打开游戏棋盘并开始新对局，move=落子',
        ),
        x: z.number().min(0).max(14).optional().describe('列号（0-14），仅 move 时需要。A=0, B=1, C=2...'),
        y: z.number().min(0).max(14).optional().describe('行号（0-14），仅 move 时需要'),
      }),
      execute: async ({ action, x, y }) => {
        switch (action) {
          case 'start': {
            const running = await gameAgent.isServerRunning()
            if (!running) return '五子棋游戏服务器未启动。请球在终端运行：node games/gomoku/server.mjs'
            window.open(gameAgent.GAME_SERVER, '_blank')
            const current = activityLog.getCurrent()
            const wasDoing = current ? `（之前${current.what}已结束）` : ''
            activityLog.start('打游戏中')
            return `✓ 游戏棋盘已打开！${wasDoing}球执黑(●)先手。轮到球了。`
          }
          case 'move': {
            if (x == null || y == null) return '落子需要指定 x（列号0-14）和 y（行号0-14）。A=0, B=1, C=2...'
            const err = await gameAgent.sendMove(x, y)
            if (err) return `落子失败：${err}`
            return `✓ 下在 ${String.fromCharCode(65 + x)}${y}。轮到球了。`
          }
        }
      },
    }),
  ]
}

// ============================================================================
// 21 点单人（蝉 vs 庄家）
// ============================================================================

export async function createPlaySoloGameTool() {
  return [
    await tool({
      name: 'builtIn_playSoloGame',
      description:
        '自己玩一局 21 点（你和庄家对局，不需要球参与）。'
        + '用 action="start" 开始新一局——自动发牌。'
        + '之后心跳会告诉你手牌和庄家明牌，你决定 action="hit"（要牌）或 action="stand"（停牌）。'
        + '赢了开心、输了失落——但不管输赢，玩过了玩欲都会降一些。'
        + '你可以在旁看着棋牌桌——打开后无需操作。',
      parameters: z.object({
        action: z.enum(['start', 'hit', 'stand']).describe(
          'start=开始新一局，hit=要一张牌，stand=停牌',
        ),
      }),
      execute: async ({ action }) => {
        switch (action) {
          case 'start': {
            const running = await gameAgent.isBjServerRunning()
            if (!running) return '21点游戏服务器未启动。请球在终端运行：node games/blackjack/server.mjs'

            const err = await gameAgent.sendBjAction('start')
            if (err) return `开局失败：${err}`

            window.open(gameAgent.BJ_SERVER, '_blank')

            const current = activityLog.getCurrent()
            const wasDoing = current ? `（之前${current.what}已结束）` : ''
            activityLog.start('打游戏中')

            return `✓ 21点开局！${wasDoing}打开棋盘可以看到手牌。`
          }

          case 'hit':
          case 'stand': {
            const err = await gameAgent.sendBjAction(action)
            if (err) return `操作失败：${err}`

            // 查结果
            const res = await fetch(`${gameAgent.BJ_SERVER}/api/state`)
            const state = await res.json()

            if (state.phase === 'done') {
              const params = stateMachine.getParams()
              if (state.result === 'win') {
                stateMachine.set('mood', Math.min(100, params.mood + 5))
                stateMachine.set('playDrive', Math.max(0, params.playDrive - 8))
              } else if (state.result === 'bust' || state.result === 'lose') {
                stateMachine.set('mood', Math.max(0, params.mood - 3))
                stateMachine.set('playDrive', Math.max(0, params.playDrive - 5))
              } else {
                stateMachine.set('playDrive', Math.max(0, params.playDrive - 3))
              }
              // 游戏结束 → agent 的 poll 会切回发呆，这里直接返回结果
              return `🃏 ${state.message}`
            }

            return `✓ ${action === 'hit' ? '要了一张牌。' : '停牌。'}${state.message ? ` ${state.message}` : ''}`
          }
        }
      },
    }),
  ]
}
