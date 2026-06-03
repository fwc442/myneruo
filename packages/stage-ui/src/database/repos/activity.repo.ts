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

import { generateText } from '@xsai/generate-text'
import { nanoid } from 'nanoid'
import { memoryRepo } from './memory.repo'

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

/** 活动属性定义——决定精力速率和玩欲方向 */
export interface ActivityDef {
  /** 精力速率（%/s）。正=恢复，负=消耗。速率 = 60% ÷ (目标持续时间分钟 × 60) */
  energyRate: number
  /** 橡皮筋回归目标值。发呆 50%（中性），看视频 30%（消费满足后玩欲偏低） */
  rubberBandTarget: number
}

// ============================================================================
// 活动定义表
//
// 精力速率：速率 = 60% ÷ (目标持续时间分钟 × 60)
//   发呆中 +0.033%/s = 60% ÷ (30×60)，30min 恢复 60%
//   看视频中 -0.00833%/s = 60% ÷ (120×60)，2h 掉 60%
//
// 玩欲橡皮筋目标值：
//   发呆中 50% = 中性回归
//   看视频中 30% = 消费娱乐后玩欲自然偏低
// ============================================================================

const ACTIVITY_DEFS: Record<string, ActivityDef> = {
  '发呆中': {
    energyRate: 0.033,
    rubberBandTarget: 50,
  },
  '看视频中': {
    energyRate: -(60 / (120 * 60)),    // -0.00833...
    rubberBandTarget: 30,
  },
}

const DEFAULT_ACTIVITY_DEF: ActivityDef = {
  energyRate: -0.02,
  rubberBandTarget: 50,
}

function getActivityDef(what: string): ActivityDef {
  // 精确匹配
  if (ACTIVITY_DEFS[what]) return ACTIVITY_DEFS[what]
  // 模糊匹配——"发呆中" 匹配任何包含"发呆"的描述
  for (const [key, def] of Object.entries(ACTIVITY_DEFS)) {
    if (what.includes(key.replace('中', '')) || what.includes(key)) return def
  }
  return DEFAULT_ACTIVITY_DEF
}

function getEnergyRate(): number {
  const current = getCurrent()
  if (!current) return DEFAULT_ACTIVITY_DEF.energyRate
  return getActivityDef(current.what).energyRate
}

function getRubberBandTarget(): number {
  const current = getCurrent()
  if (!current) return DEFAULT_ACTIVITY_DEF.rubberBandTarget
  return getActivityDef(current.what).rubberBandTarget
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
// 活动缓冲区 — 视觉帧积累 → 活动结束 → LLM 总结 → 中期记忆
//
// 蝉在看视频/打游戏时，视觉或 agent 的输出持续追加到此缓冲区。
// 活动结束时 fire-and-forget LLM 压缩成 2-3 句 → memoryRepo.upsert(fact, 0.3)。
// 缓冲区纯内存，不持久化——丢了也没关系。
// ============================================================================

let frameBuffer: string[] = []
const MAX_BUFFER_FRAMES = 200

interface SummarizeConfig {
  baseURL: string
  apiKey: string
  model: string
}

let _summarizeConfig: SummarizeConfig | null = null

function appendFrame(text: string): void {
  if (!text.trim()) return
  frameBuffer.push(text)
  if (frameBuffer.length > MAX_BUFFER_FRAMES) {
    frameBuffer.shift()
  }
}

function getFrameBuffer(): string[] {
  return [...frameBuffer]
}

function clearFrameBuffer(): void {
  frameBuffer = []
}

function bufferStatus(): { size: number; max: number; currentActivity: string | null } {
  const current = getCurrent()
  return {
    size: frameBuffer.length,
    max: MAX_BUFFER_FRAMES,
    currentActivity: current?.what || null,
  }
}

const SUMMARIZE_PROMPT = `你是蝉的活动记忆总结器。以下是她在活动中通过屏幕感知到的画面描述（每3-5秒一条）。
请用2-3句话总结她观看了什么内容。提炼关键情节或画面变化，不要逐条复述。
如果画面描述太模糊、无法判断具体内容，只说"无法识别具体内容"。`

async function summarizeActivity(
  activityWhat: string,
  frames: string[],
): Promise<string | null> {
  const cfg = _summarizeConfig
  if (!cfg) {
    console.warn('[ActivityLog] 总结失败: 无 LLM 配置。请先发一条消息。')
    return null
  }
  if (frames.length === 0) return null

  const frameList = frames.map((f, i) => `${i + 1}. ${f}`).join('\n')

  try {
    const result = await generateText({
      baseURL: cfg.baseURL,
      apiKey: cfg.apiKey,
      model: cfg.model,
      messages: [
        { role: 'system', content: SUMMARIZE_PROMPT },
        { role: 'user', content: `活动: ${activityWhat}\n\n画面描述:\n${frameList}` },
      ],
      temperature: 0.1,
    })

    const summary = (result.text || '').trim()
    if (!summary || summary === '无法识别具体内容') return null

    await memoryRepo.upsert([{
      memory_type: 'fact',
      summary: `${activityWhat}时: ${summary.slice(0, 100)}`,
      content: `蝉在${activityWhat}期间观察到: ${summary}`,
      importance: 0.3,
    }])

    console.log(`[ActivityLog] 活动总结已写入中期记忆: "${summary.slice(0, 80)}..."`)
    return summary
  }
  catch (err) {
    console.warn('[ActivityLog] 活动总结 LLM 调用失败（静默忽略）:', err)
    return null
  }
}

function setSummarizeConfig(config: SummarizeConfig): void {
  _summarizeConfig = config
}

// ============================================================================
// Core
// ============================================================================

/** 获取当前进行中的活动，没有则返回 null */
function getCurrent(): ActivityRecord | null {
  return records.find(r => r.endedAt === null) || null
}

/** 开始新活动。如果之前有进行中的活动，自动以 'interrupt' 结束它（同时触发缓冲区总结） */
function start(what: string, note?: string): ActivityRecord {
  // 结束进行中的活动（走 end() 确保缓冲区总结触发）
  end('interrupt')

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

  console.log(`[ActivityLog] ▶ "${what}" 开始`)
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

  // 活动结束时如果有缓冲帧，fire-and-forget 总结
  if (frameBuffer.length > 0) {
    const frames = [...frameBuffer]
    const activityWhat = current.what
    clearFrameBuffer()
    summarizeActivity(activityWhat, frames).catch(err => {
      console.warn('[ActivityLog] 活动总结异常（静默忽略）:', err)
    })
  }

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
  /** 按当前活动获取精力速率（%/s），无活动返回默认值 -0.02 */
  getEnergyRate: () => { ensureInit(); return getEnergyRate() },
  /** 按当前活动获取橡皮筋回归目标值，无活动返回 50 */
  getRubberBandTarget: () => { ensureInit(); return getRubberBandTarget() },
  /** 按活动名获取属性定义（用于了解活动参数） */
  getActivityDef: (what: string) => { ensureInit(); return getActivityDef(what) },
  /** 追加视觉帧到活动缓冲区（纯内存，不持久化） */
  appendFrame,
  /** 获取当前缓冲区的帧列表（调试用） */
  getFrameBuffer,
  /** 查看缓冲区状态：帧数 / 上限 / 当前活动 */
  bufferStatus: () => { ensureInit(); return bufferStatus() },
  /** 手动触发活动总结（调试用。需要先有一条聊天消息以获取 LLM 配置） */
  summarizeCurrentActivity: async () => {
    ensureInit()
    if (frameBuffer.length === 0) { console.log('[ActivityLog] 缓冲区为空，无需总结'); return null }
    const current = getCurrent()
    const what = current?.what || '未知活动'
    const frames = [...frameBuffer]
    clearFrameBuffer()
    return summarizeActivity(what, frames)
  },
  /** 设置活动总结用的 LLM 配置（chat.ts 自动调用） */
  setSummarizeConfig,
}

if (typeof window !== 'undefined') {
  ;(window as any).activityLog = activityLog
}
