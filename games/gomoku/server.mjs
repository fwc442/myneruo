/**
 * 五子棋游戏服务器
 *
 * 启动：node server.mjs
 * 游戏：http://localhost:3456
 *
 * API:
 *   GET  /api/state   → { board, turn, winner, moveCount, lastMove }
 *   POST /api/move    ← { player: 'user'|'chan', x: 0-14, y: 0-14 }
 *   POST /api/reset   → 重置棋盘
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PORT = 3456
const SIZE = 15

// ============================================================================
// 游戏状态
// ============================================================================

let board = Array.from({ length: SIZE }, () => Array(SIZE).fill(null))
let turn = 'user'       // 'user' | 'chan'
let winner = null       // 'user' | 'chan' | 'draw' | null
let moveCount = 0
let lastMove = null     // { x, y, player }
let gameStarted = false

function reset() {
  board = Array.from({ length: SIZE }, () => Array(SIZE).fill(null))
  turn = 'user'
  winner = null
  moveCount = 0
  lastMove = null
  gameStarted = true
}

// ============================================================================
// 输赢判定
// ============================================================================

const DIRECTIONS = [[1, 0], [0, 1], [1, 1], [1, -1]]

function checkWin(x, y, player) {
  for (const [dx, dy] of DIRECTIONS) {
    let count = 1
    // 正方向
    for (let i = 1; i < 5; i++) {
      const nx = x + dx * i, ny = y + dy * i
      if (nx >= 0 && nx < SIZE && ny >= 0 && ny < SIZE && board[ny][nx] === player) count++
      else break
    }
    // 反方向
    for (let i = 1; i < 5; i++) {
      const nx = x - dx * i, ny = y - dy * i
      if (nx >= 0 && nx < SIZE && ny >= 0 && ny < SIZE && board[ny][nx] === player) count++
      else break
    }
    if (count >= 5) return true
  }
  return false
}

// ============================================================================
// HTTP 服务器
// ============================================================================

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
}

function serveFile(res, path, mime) {
  try {
    const content = readFileSync(path, 'utf-8')
    res.writeHead(200, { 'Content-Type': mime })
    res.end(content)
  } catch {
    res.writeHead(404)
    res.end('Not found')
  }
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', c => body += c)
    req.on('end', () => {
      try { resolve(JSON.parse(body)) }
      catch { resolve(null) }
    })
  })
}

const server = createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }

  const url = new URL(req.url, `http://localhost:${PORT}`)

  // API: 游戏状态
  if (url.pathname === '/api/state' && req.method === 'GET') {
    return json(res, { board, turn, winner, moveCount, lastMove, gameStarted, size: SIZE })
  }

  // API: 落子
  if (url.pathname === '/api/move' && req.method === 'POST') {
    const body = await readBody(req)
    if (!body || body.x == null || body.y == null || !body.player) {
      return json(res, { error: '缺少参数 x, y, player' }, 400)
    }

    const { x, y, player } = body

    if (!gameStarted) reset()
    if (winner) return json(res, { error: '游戏已结束，请重置' }, 400)
    if (player !== turn) return json(res, { error: `不是 ${player} 的回合，当前是 ${turn} 的回合` }, 400)
    if (x < 0 || x >= SIZE || y < 0 || y >= SIZE) return json(res, { error: '坐标越界' }, 400)
    if (board[y][x] !== null) return json(res, { error: '此位置已有棋子' }, 400)

    board[y][x] = player
    moveCount++
    lastMove = { x, y, player }

    if (checkWin(x, y, player)) {
      winner = player
      return json(res, { ok: true, winner, board, turn, lastMove })
    }

    if (moveCount >= SIZE * SIZE) {
      winner = 'draw'
      return json(res, { ok: true, winner: 'draw', board, turn, lastMove })
    }

    turn = turn === 'user' ? 'chan' : 'user'
    return json(res, { ok: true, board, turn, lastMove })
  }

  // API: 重置
  if (url.pathname === '/api/reset' && req.method === 'POST') {
    reset()
    return json(res, { ok: true, board, turn })
  }

  // 静态文件
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return serveFile(res, join(__dirname, 'index.html'), MIME['.html'])
  }

  res.writeHead(404)
  res.end('Not found')
})

reset()
server.listen(PORT, () => {
  console.log(`🎮 五子棋服务器已启动: http://localhost:${PORT}`)
  console.log(`   你执黑先手。关闭此窗口停止服务器。`)
})
