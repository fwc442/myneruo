/**
 * ActivityLog — 蝉的活动追踪（最小版本）
 *
 * ## 设计意图
 *
 * 记录蝉干了什么，让心跳能注入"你刚才在干什么"的上下文。
 * 蝉自己宣布活动开始/结束，代码只记录，不预设活动模板。
 *
 * ## 关键约束
 *
 * - 不预设活动类型。蝉自己发现、自己描述、自己决定活动是什么
 * - 不预设参数影响表。参数反馈由状态机入向标签统一处理
 * - 不做流程定义。留给远期大规模行为引擎
 * - 同一时间只有一个活动（新活动开始 = 旧活动自动结束）
 *
 * ## 数据模型
 *
 * ActivityRecord {
 *   id, what（蝉自己描述）, startedAt, endedAt（null=进行中）,
 *   endedBy（'self'｜'timeout'｜'interrupt'）, note（蝉的备注）
 * }
 *
 * ## 超时检测
 *
 * 活动超过 TIMEOUT_MS（2 小时）无更新 → 自动标记 timeout。
 * 心跳调用 checkTimeout() 检测。
 *
 * ## 调试
 *
 *   window.activityLog.view()          查看活动历史
 *   window.activityLog.summary()       最近活动摘要文本
 */

import { nanoid } from 'nanoid'

// ============================================================================
// Types
// ============================================================================

export interface ActivityRecord {
  id: string
  /** 蝉自己描述的活动名，如 "打红警" / "写日记" / "发呆" */
  what: string
  startedAt: number
  endedAt: number | null  // null = 仍在进行中
  endedBy: 'self' | 'timeout' | 'interrupt' | null
  note: string | null     // 蝉可选的备注
}

// ============================================================================
// Config
// ============================================================================

const STORAGE_KEY = 'airi-activity-log'
/** 活动超过此时间无更新 → 自动标记超时 */
const TIMEOUT_MS = 2 * 60 * 60 * 1000 // 2 小时
/** 摘要最多取最近几条 */
const SUMMARY_COUNT = 3

// ============================================================================
// Storage
// ============================================================================

function load(): ActivityRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? JSON.parse(raw) : []
  } catch {
    return []
  }
}

function save(records: ActivityRecord[]): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(records)) } catch { /* ignore */ }
}

// ============================================================================
// Runtime（懒加载：首次访问时才读 localStorage，避免 import 时阻塞）
// ============================================================================

let records: ActivityRecord[] = []
let _loaded = false

function ensureInit(): void {
  if (_loaded) return
  try {
    records = load()
  } catch (err) {
    console.error('[ActivityLog] 初始化失败，使用空记录:', err)
  }
  _loaded = true
}

// ============================================================================
// Core
// ============================================================================

/** 获取当前进行中的活动，没有则返回 null */
function getCurrent(): ActivityRecord | null {
  return records.find(r => r.endedAt === null) || null
}

/** 开始新活动。如果之前有进行中的活动，自动以 'interrupt' 结束它 */
function start(what: string, note?: string): ActivityRecord {
  // 结束进行中的活动
  const current = getCurrent()
  if (current) {
    current.endedAt = Date.now()
    current.endedBy = 'interrupt'
  }

  const record: ActivityRecord = {
    id: nanoid(),
    what,
    startedAt: Date.now(),
    endedAt: null,
    endedBy: null,
    note: note || null,
  }
  records.push(record)
  save(records)

  console.log(`[ActivityLog] ▶ "${what}" 开始${current ? `（中断了 "${current.what}"）` : ''}`)
  return record
}

/** 结束当前活动 */
function end(endedBy: 'self' | 'interrupt' = 'self'): ActivityRecord | null {
  const current = getCurrent()
  if (!current) {
    console.log('[ActivityLog] 没有进行中的活动')
    return null
  }
  current.endedAt = Date.now()
  current.endedBy = endedBy
  save(records)
  console.log(`[ActivityLog] ■ "${current.what}" 结束（${endedBy}）`)
  return current
}

/** 检查超时：当前活动超过 TIMEOUT_MS → 自动标记 timeout */
function checkTimeout(): ActivityRecord | null {
  const current = getCurrent()
  if (!current) return null
  if (Date.now() - current.startedAt > TIMEOUT_MS) {
    current.endedAt = Date.now()
    current.endedBy = 'timeout'
    save(records)
    console.log(`[ActivityLog] ⏰ "${current.what}" 超时自动结束`)
    return current
  }
  return null
}

// ============================================================================
// Summary
// ============================================================================

/** 将毫秒转为可读时长 */
function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60000)
  if (minutes < 1) return '不到一分钟'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const remain = minutes % 60
  return remain > 0 ? `${hours} 小时 ${remain} 分钟` : `${hours} 小时`
}

/** 生成最近活动摘要文本，供心跳注入 */
function getSummary(): string {
  const completed = records
    .filter(r => r.endedAt !== null)
    .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
    .slice(0, SUMMARY_COUNT)

  const current = getCurrent()

  if (completed.length === 0 && !current) return ''

  const parts: string[] = []

  // 已完成的活动
  for (const r of completed) {
    const duration = formatDuration((r.endedAt || 0) - r.startedAt)
    const how = r.endedBy === 'timeout' ? '（超时）' : r.endedBy === 'interrupt' ? '（被中断）' : ''
    parts.push(`${r.what}（${duration}）${how}`)
  }

  // 当前活动
  if (current) {
    const elapsed = formatDuration(Date.now() - current.startedAt)
    parts.push(`现在在${current.what}（已${elapsed}）`)
  }

  if (parts.length === 0) return ''

  return '刚才：' + parts.join('。')
}

// ============================================================================
// Console
// ============================================================================

function view(): void {
  if (records.length === 0) {
    console.log('[ActivityLog] 还没有活动记录')
    return
  }
  console.table(
    [...records].reverse().map(r => ({
      what: r.what,
      started: new Date(r.startedAt).toLocaleTimeString(),
      ended: r.endedAt ? new Date(r.endedAt).toLocaleTimeString() : '进行中',
      duration: formatDuration((r.endedAt || Date.now()) - r.startedAt),
      endedBy: r.endedBy || '—',
      note: r.note || '—',
    })),
  )
}

/** 清空活动记录（调试用） */
function clear(): void {
  records = []
  save(records)
  console.log('[ActivityLog] 已清空')
}

// ============================================================================
// Export
// ============================================================================

export const activityLog = {
  start: (what: string, note?: string) => { ensureInit(); return start(what, note) },
  end: () => { ensureInit(); return end('self') },
  getCurrent: () => { ensureInit(); return getCurrent() },
  checkTimeout: () => { ensureInit(); return checkTimeout() },
  getSummary: () => { ensureInit(); return getSummary() },
  getAll: () => { ensureInit(); return [...records!] },
  view: () => { ensureInit(); view() },
  clear: () => { ensureInit(); clear() },
}

if (typeof window !== 'undefined') {
  ;(window as any).activityLog = activityLog
}
