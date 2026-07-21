/**
 * Game Agent — 游戏状态查询
 *
 * 心跳在"打游戏中"时调用 pollGameState()，读取游戏进程的状态。
 * 不决策、不强制落子——只把棋局现状搬运到 [刚刚]，让蝉自己决定。
 *
 * 当前支持：五子棋（localhost:3456）
 * 通信：HTTP GET /api/state → { board, turn, winner, moveCount, lastMove }
 */

import { activityLog } from './activity.repo'

const GAME_SERVER = 'http://localhost:3456'
const BJ_SERVER = 'http://localhost:3457'

interface BlackjackState {
  phase: string
  playerHand: string[]
  dealerHand: string[]
  playerValue: number
  dealerValue: number
  result: string | null
  message: string
}

interface GomokuState {
  board: (string | null)[][]
  turn: 'user' | 'chan'
  winner: string | null
  moveCount: number
  lastMove: { x: number; y: number; player: string } | null
  gameStarted: boolean
  size: number
}

// ============================================================================
// 格式化：把棋盘转成 LLM 能理解的文字
// ============================================================================

function formatBoard(state: GomokuState): string {
  const { board, turn, winner, lastMove, moveCount, size } = state

  // 把棋子的 player 值映射为可读符号
  const symbol = (player: string | null) => {
    if (player === 'user') return '●' // 球（黑）
    if (player === 'chan') return '○' // 蝉（白）
    return '·'
  }

  // 列标签
  const colLabels = Array.from({ length: size }, (_, i) => String.fromCharCode(65 + i)).join(' ')
  const header = `   ${colLabels}`

  // 棋盘行
  const rows: string[] = []
  for (let y = 0; y < size; y++) {
    const rowNum = String(y).padStart(2)
    const cells = board[y].map(symbol).join(' ')
    rows.push(`${rowNum} ${cells}`)
  }

  const boardStr = [header, ...rows].join('\n')

  // 状态行
  let status: string
  if (winner) {
    status = winner === 'user' ? '球赢了。' : winner === 'chan' ? '你赢了！' : '平局。'
  } else if (turn === 'chan') {
    status = `轮到你了。你是白棋(○)，球是黑棋(●)。`
  } else {
    status = `轮到球了。`
  }

  const lastStr = lastMove
    ? `上一手：${lastMove.player === 'user' ? '球' : '你'} 下在 ${String.fromCharCode(65 + lastMove.x)}${lastMove.y}（第 ${moveCount} 手）`
    : ''

  const hint = (turn === 'chan' && !winner)
    ? `\n落子：调用 builtIn_playGame({ action: "move", x: <列号0-14>, y: <行号0-14> })。列 A=${0} B=${1} ...`
    : ''

  return `五子棋 ${size}×${size}。${status}${lastStr ? ` ${lastStr}` : ''}${hint}\n\n${boardStr}`
}

// ============================================================================
// 公开 API
// ============================================================================

async function pollGameState(): Promise<string | null> {
  try {
    const current = activityLog.getCurrent()
    if (!current || current.what !== '打游戏中') return null

    const res = await fetch(`${GAME_SERVER}/api/state`)
    if (!res.ok) return null

    const state: GomokuState = await res.json()
    if (!state.gameStarted) return null

    // 游戏已结束 → 不再推棋局
    if (state.winner) {
      // 切回发呆
      activityLog.end()
      activityLog.start('发呆中')
      return state.winner === 'chan' ? '五子棋赢了！' : state.winner === 'user' ? '五子棋输了。' : '五子棋平局。'
    }

    // 蝉的回合 → 推棋局
    if (state.turn === 'chan') {
      return formatBoard(state)
    }

    // 球的回合 → 不推，等待
    return null
  } catch {
    // 游戏服务器不在 → 静默
    return null
  }
}

/** 21 点：查询游戏状态，蝉的回合时格式化为文字。 */
async function pollBlackjackState(): Promise<string | null> {
  try {
    const current = activityLog.getCurrent()
    if (!current || current.what !== '打游戏中') return null

    const res = await fetch(`${BJ_SERVER}/api/state`)
    if (!res.ok) return null

    const state: BlackjackState = await res.json()
    if (state.phase === 'waiting') return null

    // 游戏结束
    if (state.phase === 'done') {
      activityLog.end()
      activityLog.start('发呆中')
      return state.result === 'win' ? '21点赢了！'
        : state.result === 'bust' ? '21点爆牌输了。'
        : state.result === 'lose' ? '21点输了。'
        : '21点平局。'
    }

    // 蝉的回合
    if (state.phase === 'player_turn') {
      const playerStr = (state.playerHand || []).join(' ')
      const dealerUp = (state.dealerHand || [])[0] || '?'
      return `21点：你的手牌 ${playerStr} (${state.playerValue}点)。庄家明牌 ${dealerUp}。要牌还是停牌？调用 builtIn_playSoloGame hit 或 stand。`
    }

    return null
  } catch { return null }
}

/** 发送 21 点操作到游戏服务器。 */
async function sendBjAction(action: 'start' | 'hit' | 'stand'): Promise<string | null> {
  try {
    const res = await fetch(`${BJ_SERVER}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    })
    const data = await res.json()
    if (data.error) return data.error
    return null
  } catch { return '21点服务器连接失败' }
}

async function isBjServerRunning(): Promise<boolean> {
  try { const res = await fetch(`${BJ_SERVER}/api/state`); return res.ok }
  catch { return false }
}

/** 发送落子到游戏服务器。返回 null 表示成功，返回字符串表示错误消息。 */
async function sendMove(x: number, y: number): Promise<string | null> {
  try {
    const res = await fetch(`${GAME_SERVER}/api/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'chan', x, y }),
    })
    const data = await res.json()
    if (data.error) return data.error
    return null
  } catch {
    return '游戏服务器连接失败'
  }
}

async function isServerRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${GAME_SERVER}/api/state`)
    return res.ok
  } catch {
    return false
  }
}

export const gameAgent = {
  pollGameState,
  sendMove,
  isServerRunning,
  GAME_SERVER,
  // 21 点
  pollBlackjackState,
  sendBjAction,
  isBjServerRunning,
  BJ_SERVER,
}

if (typeof window !== 'undefined') {
  ;(window as any).gameAgent = gameAgent
}
