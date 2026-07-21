/**
 * 21 点单人游戏服务器
 *
 * 启动：node server.mjs
 * 游戏：http://localhost:3457
 *
 * API:
 *   GET  /api/state    → { phase, playerHand, dealerHand, playerValue, dealerValue, result, message }
 *   POST /api/action   ← { action: 'start' | 'hit' | 'stand' }
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PORT = 3457

// ============================================================================
// 21 点逻辑
// ============================================================================

const SUITS = ['♠', '♥', '♦', '♣']
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']

function cardValue(rank) {
  if (rank === 'A') return 11
  if (['K', 'Q', 'J'].includes(rank)) return 10
  return parseInt(rank)
}

function freshDeck() {
  const deck = []
  for (const suit of SUITS)
    for (const rank of RANKS)
      deck.push({ suit, rank, value: cardValue(rank) })
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]]
  }
  return deck
}

function handValue(cards) {
  let total = 0, aces = 0
  for (const c of cards) {
    total += c.value
    if (c.rank === 'A') aces++
  }
  while (total > 21 && aces > 0) { total -= 10; aces-- }
  return { total, isSoft: aces > 0 }
}

function cardStr(c) { return `${c.suit}${c.rank}` }
function cardsStr(cards) { return cards.map(cardStr).join(' ') }

// ============================================================================
// 游戏状态
// ============================================================================

let deck = []
let playerHand = []
let dealerHand = []
let phase = 'waiting'  // 'waiting' | 'player_turn' | 'dealer_turn' | 'done'
let result = null      // 'win' | 'lose' | 'push' | 'bust'
let message = ''

function getState() {
  const pv = handValue(playerHand)
  const dv = handValue(dealerHand)
  const showDealer = phase === 'dealer_turn' || phase === 'done'
  return {
    phase,
    playerHand: playerHand.map(c => `${c.suit}${c.rank}`),
    dealerHand: dealerHand.map((c, i) => i === 0 || showDealer ? `${c.suit}${c.rank}` : '🂠'),
    playerValue: pv.total,
    dealerValue: dealerHand.length > 0 ? (showDealer ? dv.total : cardValue(dealerHand[0].rank)) : 0,
    result,
    message,
  }
}

function startGame() {
  deck = freshDeck()
  playerHand = [deck.pop(), deck.pop()]
  dealerHand = [deck.pop(), deck.pop()]
  phase = 'player_turn'
  result = null

  const pv = handValue(playerHand)
  if (pv.total === 21) {
    // 自然 21 点——庄家回合
    return dealerTurn()
  }

  message = '你的回合。要牌(Hit)还是停牌(Stand)？'
  return getState()
}

function hit() {
  if (phase !== 'player_turn') return getState()

  playerHand.push(deck.pop())
  const pv = handValue(playerHand)

  if (pv.total > 21) {
    phase = 'done'
    result = 'bust'
    message = `爆了！(${pv.total}点) 庄家胜。`
    return getState()
  }
  if (pv.total === 21) {
    return dealerTurn()
  }

  message = `${cardsStr(playerHand)} (${pv.total}点)。要牌还是停牌？`
  return getState()
}

function stand() {
  if (phase !== 'player_turn') return getState()
  return dealerTurn()
}

function dealerTurn() {
  phase = 'dealer_turn'

  // 庄家补到 ≥17
  while (handValue(dealerHand).total < 17) {
    dealerHand.push(deck.pop())
  }

  const pv = handValue(playerHand)
  const dv = handValue(dealerHand)

  if (pv.total > 21) {
    result = 'bust'
    message = `爆了！(${pv.total}点)`
  } else if (dv.total > 21) {
    result = 'win'
    message = `庄家爆了 (${dv.total}点)！你赢了！`
  } else if (pv.total > dv.total) {
    result = 'win'
    message = `你 ${pv.total} 点 vs 庄家 ${dv.total} 点。你赢了！`
  } else if (pv.total < dv.total) {
    result = 'lose'
    message = `你 ${pv.total} 点 vs 庄家 ${dv.total} 点。庄家胜。`
  } else {
    result = 'push'
    message = `平局！都是 ${pv.total} 点。`
  }

  phase = 'done'
  return getState()
}

// ============================================================================
// HTTP 服务器
// ============================================================================

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css' }

function serveFile(res, path, mime) {
  try {
    res.writeHead(200, { 'Content-Type': mime })
    res.end(readFileSync(path, 'utf-8'))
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
      try { resolve(JSON.parse(body)) } catch { resolve(null) }
    })
  })
}

const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')

  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }

  const url = new URL(req.url, `http://localhost:${PORT}`)

  if (url.pathname === '/api/state' && req.method === 'GET') {
    return json(res, getState())
  }

  if (url.pathname === '/api/action' && req.method === 'POST') {
    const body = await readBody(req)
    if (!body || !body.action) return json(res, { error: '缺少 action' }, 400)

    switch (body.action) {
      case 'start': return json(res, startGame())
      case 'hit': return json(res, hit())
      case 'stand': return json(res, stand())
      default: return json(res, { error: '未知 action' }, 400)
    }
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    return serveFile(res, join(__dirname, 'index.html'), MIME['.html'])
  }

  res.writeHead(404)
  res.end('Not found')
})

server.listen(PORT, () => {
  console.log(`🃏 21 点服务器已启动: http://localhost:${PORT}`)
})
