/**
 * 蝉的内在状态机 V3
 *
 * ## 架构
 *
 *   事件引擎 → 状态机 3 参数 → 独立参数标签库 → 状态缓冲区（常驻 system prompt）
 *
 * ## V3 vs V1 关键变化
 *
 *   6 参数 → 3 参数（精力/心情/玩欲）
 *   双向标签库 → 独立参数标签（每参数独立输出状态+想+不想，空则略过）
 *   叙事拼装 → 状态缓冲区（getBuffer()，常驻 LLM prompt）
 *
 * ## 参数分工
 *
 *   精力（代码管）：活动决定速率（发呆 +0.033%/s，默认 -0.02%/s），管"能不能做"
 *   心情（蝉管）  ：无自动衰减，feel 工具调节，管"怎么做"
 *   玩欲（代码管）：橡皮筋回归 50% + 进度条推拉（S5），管"做什么"
 *
 * ## 调试
 *
 *   window.stateMachine.view()          可视化面板（3 参数）
 *   window.stateMachine.getBuffer()     当前状态缓冲区
 *   window.stateMachine._debugLabels()  查看每条标签的输出
 *   window.stateMachine.feel('闷')      模拟蝉调用 feel
 */

import { nanoid } from 'nanoid'
import { activityLog } from './activity.repo'

// ============================================================================
// Types
// ============================================================================

export interface StateParams {
  energy: number    // 精力：代码管，-0.02%/s 线性衰减
  mood: number      // 心情：蝉管，feel 工具调节
  playDrive: number // 玩欲：橡皮筋回归 50% + 进度条推拉（S5 实现）
}

/** 单个参数的标签输出：状态描述 + 想做什么 + 不想做什么 */
export interface ParamLabel {
  state: string       // 状态描述。空字符串 = 不输出整块
  desires: string[]   // 想做的。空数组 = 省略此行
  aversions: string[] // 不想做的。空数组 = 省略此行
}

/** 状态缓冲区：每次 LLM 调用注入 system prompt 末尾 */
export interface StateBuffer {
  energy: ParamLabel
  mood: ParamLabel
  playDrive: ParamLabel
  activity: string      // [正在] 当前活动 + 时长
  recentEvents: string  // [刚刚] 事件摘要
}

interface DecayRule {
  param: keyof StateParams
  perSecond: number
  enabled: boolean
}

// ============================================================================
// 默认衰减规则
//
// 仅精力时间衰减。玩欲由橡皮筋 tick 管，不由 decayRules 驱动。
// ============================================================================

const DEFAULT_DECAY_RULES: DecayRule[] = [
  { param: 'energy', perSecond: -0.02, enabled: true },
  { param: 'mood', perSecond: 0, enabled: false },
]

// 玩欲橡皮筋回归速率（每秒）
const RUBBER_BAND = {
  strong: 0.05,   // 极端区 <10% 或 >90%
  medium: 0.015,  // 过渡区 10-20% 或 80-90%
  weak: 0.01,     // 中性区 20-80%（0.01≈1.5h 走完 55%，与精力 30min 恢复匹配）
}

// ============================================================================
// 独立参数标签库
//
// 每参数独立输出状态+想+不想。没有就不写。LLM 自己合成跨参数感受。
// 强度由参数落入的标签带自然决定，不需要单独的"很"系统。
// ============================================================================

function getEnergyLabel(p: StateParams): ParamLabel {
  if (p.energy < 10) {
    return {
      state: '你很累了。眼皮打架，脑子转不太动。',
      aversions: ['不想玩游戏', '不想创作 [创作工具未就绪]'],
      desires: ['想看视频放松 [视频工具未就绪]', '想纯聊天 [√]', '想睡觉/发呆 [idle S3]'],
    }
  }
  if (p.energy < 30) {
    return {
      state: '你有点累了。',
      aversions: ['不想创作 [创作工具未就绪]'],
      desires: ['想看视频放松 [视频工具未就绪]'],
    }
  }
  if (p.energy > 90) return { state: '你现在精力充沛。', desires: [], aversions: [] }
  if (p.energy > 70) return { state: '你现在精力不错。', desires: [], aversions: [] }
  return { state: '', desires: [], aversions: [] }
}

function getMoodLabel(p: StateParams): ParamLabel {
  if (p.mood < 10) return { state: '你很难过。什么都不想干。', desires: [], aversions: [] }
  if (p.mood < 30) return { state: '你有点低落。', desires: [], aversions: [] }
  if (p.mood > 90) return { state: '你非常开心。嘴角压不住。', desires: [], aversions: [] }
  if (p.mood > 70) return { state: '你很开心。', desires: [], aversions: [] }
  return { state: '', desires: [], aversions: [] }
}

function getPlayDriveLabel(p: StateParams): ParamLabel {
  if (p.playDrive > 80) {
    return {
      state: '你现在很想玩。手指有点痒。',
      aversions: ['不想创作 [创作工具未就绪]', '不想干正事'],
      desires: ['想打游戏', '想看视频 [视频工具未就绪]'],
    }
  }
  if (p.playDrive < 20) {
    return {
      state: '你不太想玩了，想做点正事。',
      aversions: ['不想打游戏', '不想看视频 [视频工具未就绪]'],
      desires: ['想写日记 [√]', '想创作 [创作工具未就绪]'],
    }
  }
  return {
    state: '你什么都愿意做。玩也行，干正事也行。',
    desires: [],
    aversions: [],
  }
}

// ============================================================================
// 状态缓冲区拼装
// ============================================================================

let currentActivity = ''
let currentRecentEvents = ''

// 上次发送给 LLM 的参数快照，用于追踪参数变化
let lastSentParams: StateParams | null = null

function assembleBuffer(p: StateParams, activity: string, recentEvents: string): StateBuffer {
  return {
    energy: getEnergyLabel(p),
    mood: getMoodLabel(p),
    playDrive: getPlayDriveLabel(p),
    activity,
    recentEvents,
  }
}

function getBuffer(): StateBuffer {
  return assembleBuffer({ ...params }, currentActivity, currentRecentEvents)
}

/** 获取参数变化 delta：{ current, previous }。previous 为 null 表示这是第一次发送 */
function getParamsDelta(): { current: StateParams; previous: StateParams | null } {
  tick()
  return {
    current: { ...params },
    previous: lastSentParams ? { ...lastSentParams } : null,
  }
}

/** getBuffer 的包装：先拍快照，返回 buffer + 更新 lastSentParams */
function getBufferAndSnapshot(): StateBuffer {
  const buffer = getBuffer()
  lastSentParams = { ...params }
  return buffer
}

/** 外部可调用：更新当前活动描述（S2 起由调用方维护） */
function setActivity(text: string): void {
  currentActivity = text
}

/** 外部可调用：更新最近事件摘要（S4-S5 起由事件引擎维护） */
function setRecentEvents(text: string): void {
  currentRecentEvents = text
}

// ============================================================================
// localStorage 持久化
// ============================================================================

const STORAGE_KEY_PARAMS = 'airi-state-machine-params'
const STORAGE_KEY_RULES = 'airi-state-machine-decay-rules'

function clamp(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v * 100) / 100))
}

function loadParams(): StateParams {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PARAMS)
    if (raw) {
      const parsed = JSON.parse(raw)
      return {
        energy: typeof parsed.energy === 'number' ? parsed.energy : 80,
        mood: typeof parsed.mood === 'number' ? parsed.mood : 60,
        playDrive: typeof parsed.playDrive === 'number' ? parsed.playDrive : 50,
      }
    }
  } catch { /* ignore */ }
  return { energy: 80, mood: 60, playDrive: 50 }
}

function saveParams(p: StateParams): void {
  try { localStorage.setItem(STORAGE_KEY_PARAMS, JSON.stringify(p)) } catch { /* ignore */ }
}

function loadRules(): DecayRule[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_RULES)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return DEFAULT_DECAY_RULES.map(r => ({ ...r }))
}

function saveRules(r: DecayRule[]): void {
  try { localStorage.setItem(STORAGE_KEY_RULES, JSON.stringify(r)) } catch { /* ignore */ }
}

// ============================================================================
// 运行时状态（懒加载）
// ============================================================================

let params: StateParams
let decayRules: DecayRule[]
let lastTickAt = 0
let initialized = false

function ensureInit(): void {
  if (initialized) return
  try {
    params = loadParams()
    decayRules = loadRules()
    loadCustomFeels()
    lastTickAt = Date.now()
    initialized = true
    console.log('[状态机 V3] 初始化完成')
  } catch (err) {
    console.error('[状态机 V3] 初始化失败，使用默认值:', err)
    params = { energy: 80, mood: 60, playDrive: 50 }
    decayRules = [...DEFAULT_DECAY_RULES]
    lastTickAt = Date.now()
    initialized = true
  }
}

// ============================================================================
// Tick：时间推进
//
// - 精力：由当前活动决定速率（发呆 +0.033%/s，默认 -0.02%/s）
// - 玩欲：橡皮筋回归 50%，力度分三个区间
// - 心情：无自动变化
// ============================================================================

function tick(seconds?: number): StateParams {
  ensureInit()
  if (seconds === undefined) {
    const now = Date.now()
    seconds = (now - lastTickAt) / 1000
    lastTickAt = now
  }
  const s = Math.min(seconds!, 3600)

  // 同步活动：从 ActivityLog 读取当前活动
  const active = activityLog.getCurrent()
  currentActivity = active ? active.what : ''

  // 精力：由当前活动决定速率
  params.energy = clamp(params.energy + activityLog.getEnergyRate() * s)

  // 玩欲：橡皮筋回归——目标值由当前活动决定（发呆 50%，看视频 30%）
  const applyRubberBand = (pd: number, sec: number): number => {
    const target = activityLog.getRubberBandTarget()
    const dir = pd < target ? 1 : -1
    let rate: number
    if (pd < 10 || pd > 90) rate = RUBBER_BAND.strong
    else if (pd < 20 || pd > 80) rate = RUBBER_BAND.medium
    else rate = RUBBER_BAND.weak
    const delta = rate * sec * dir
    // 不越过目标值
    if (dir > 0) return Math.min(pd + delta, target)
    else return Math.max(pd + delta, target)
  }
  params.playDrive = clamp(applyRubberBand(params.playDrive, s))

  saveParams(params)
  return { ...params }
}

// ============================================================================
// feel：蝉通过 builtIn_feel 工具表达感受
//
// 预置标签匹配 → 改参数。未匹配 → 自动创建新标签，默认 mood -3。
// V3 中心情是唯一的主观参数，精力/玩欲由代码管。
// ============================================================================

const PREDEFINED_FEEL_EFFECTS: Record<string, Partial<StateParams>> = {
  '开心': { mood: +20 },
  '低落': { mood: -15 },
  '闷': { mood: -10 },
  '想说话了': { mood: +5 },
  '不想说话': { mood: -5 },
  '手痒了': { playDrive: -10 },    // 想创作方向
  '累了': { energy: -15, mood: -5 },
  '精力满满': { energy: +15, mood: +5 },
}

// 自定义标签持久化（只存事件名→effect，格式兼容旧版 InboundLabel 的子集）
interface FeelEntry {
  id: string
  event: string
  effect: Partial<StateParams>
}
const STORAGE_KEY_CUSTOM_FEELS = 'airi-state-machine-custom-feels'

let customFeels: FeelEntry[] = []

function loadCustomFeels(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_CUSTOM_FEELS)
    if (raw) customFeels = JSON.parse(raw)
  } catch { customFeels = [] }
}

function saveCustomFeels(): void {
  try { localStorage.setItem(STORAGE_KEY_CUSTOM_FEELS, JSON.stringify(customFeels)) } catch { /* ignore */ }
}

function findFeelEffect(tag: string): Partial<StateParams> | null {
  // 先查预置
  if (PREDEFINED_FEEL_EFFECTS[tag]) return PREDEFINED_FEEL_EFFECTS[tag]
  // 再查自定义
  const entry = customFeels.find(e => e.event === tag)
  if (entry) return entry.effect
  return null
}

function feel(tag: string): { changed: boolean; params: StateParams } {
  ensureInit()
  const effect = findFeelEffect(tag)
  if (effect) {
    for (const [key, delta] of Object.entries(effect)) {
      const k = key as keyof StateParams
      params[k] = clamp(params[k] + (delta as number))
    }
    saveParams(params)
    console.log(`[状态机 V3] 蝉 feel → "${tag}" → 参数已更新`)
    return { changed: true, params: { ...params } }
  }

  // 自定义标签：自动创建，默认 mood -3
  const newEntry: FeelEntry = {
    id: nanoid(),
    event: tag,
    effect: { mood: -3 },
  }
  customFeels.push(newEntry)
  saveCustomFeels()
  params.mood = clamp(params.mood - 3)
  saveParams(params)
  console.log(`[状态机 V3] 蝉 feel → "${tag}" (新标签已创建) → mood -3`)
  return { changed: true, params: { ...params } }
}

// ============================================================================
// 手动设置参数（控制台调试用）
// ============================================================================

function setParam(name: keyof StateParams, value: number): StateParams {
  params[name] = clamp(value)
  saveParams(params)
  return { ...params }
}

// ============================================================================
// 导出/导入：衰减规则
// ============================================================================

function rulesExport(): string {
  return JSON.stringify(decayRules, null, 2)
}

function rulesImport(json: string): boolean {
  try {
    const parsed = JSON.parse(json) as DecayRule[]
    if (!Array.isArray(parsed)) throw new Error('Not an array')
    decayRules = parsed
    saveRules(decayRules)
    return true
  } catch (err) {
    console.error('[状态机 V3] 导入衰减规则失败:', err)
    return false
  }
}

function rulesReset(): void {
  decayRules = DEFAULT_DECAY_RULES.map(r => ({ ...r }))
  saveRules(decayRules)
}

// ============================================================================
// 控制台可视化
// ============================================================================

function padBar(value: number, width = 20): string {
  const filled = Math.round((value / 100) * width)
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}

function view(): void {
  tick()
  const b = getBuffer()
  console.log(`
╔══════════════════════════════════════╗
║       🦗 蝉的内在状态机 V3          ║
╠══════════════════════════════════════╣
║ 精力: ${padBar(params.energy)} ${String(params.energy).padStart(5)}% ║
║ 心情: ${padBar(params.mood)} ${String(params.mood).padStart(5)}% ║
║ 玩欲: ${padBar(params.playDrive)} ${String(params.playDrive).padStart(5)}% ║
╠══════════════════════════════════════╣
║ [正在] ${b.activity || '(无)'}
║ [刚刚] ${b.recentEvents || '(无)'}
╠══════════════════════════════════════╣
║ 标签: 精力${b.energy.state ? '✓' : '✗'} 心情${b.mood.state ? '✓' : '✗'} 玩欲${b.playDrive.state ? '✓' : '✗'}
║ 衰减: ${String(decayRules.filter(r => r.enabled).length)} 条启用 / 共 ${String(decayRules.length)} 条
╚══════════════════════════════════════╝
`)
}

/** 调试：查看每条标签的完整输出 */
function debugLabels(): void {
  tick()
  const b = getBuffer()
  console.group('🦗 独立参数标签')
  console.log('[精力]', b.energy)
  console.log('[心情]', b.mood)
  console.log('[玩欲]', b.playDrive)
  console.groupEnd()
}

function rules(): void {
  console.table(decayRules.map(r => ({
    param: r.param,
    perSecond: r.perSecond,
    perMinute: (r.perSecond * 60).toFixed(2),
    perHour: (r.perSecond * 3600).toFixed(1),
    enabled: r.enabled ? '✅' : '❌',
  })))
}

// ============================================================================
// 公开 API（挂 window.stateMachine）
// ============================================================================

export const stateMachine = {
  /** 获取当前参数（自动 tick） */
  getParams: () => { tick(); return { ...params } },

  /** 推进时间 N 秒，不传则自动计算距上次 tick 的时间差 */
  tick,

  /** 手动设置某个参数值（0-100），控制台调试用 */
  set: (name: keyof StateParams, value: number) => { ensureInit(); return setParam(name, value) },

  /** 蝉通过 feel 工具表达感受，改心情（也可影响精力/玩欲） */
  feel: (tag: string) => { ensureInit(); return feel(tag) },

  /** V3 核心：获取当前状态缓冲区（同时记录快照用于下次 delta 比较） */
  getBuffer: () => { tick(); return getBufferAndSnapshot() },

  /** 🔥 轻量访问器：仅返回 recentEvents，不触发 tick/衰减/快照。
   *  情感状态机切断后仍需要 [刚刚] 注入。 */
  getRecentEvents: () => { ensureInit(); return currentRecentEvents },

  /** 获取参数变化 delta：{ current, previous }，previous 为 null 表示首次 */
  getParamsDelta: () => { ensureInit(); return getParamsDelta() },

  /** 更新当前活动描述（[正在]） */
  setActivity: (text: string) => { ensureInit(); setActivity(text) },

  /** 更新最近事件摘要（[刚刚]） */
  setRecentEvents: (text: string) => { ensureInit(); setRecentEvents(text) },

  // 衰减规则
  rules: () => { ensureInit(); rules() },
  rulesExport: () => { ensureInit(); return rulesExport() },
  rulesImport: (json: string) => { ensureInit(); return rulesImport(json) },
  rulesReset: () => { ensureInit(); rulesReset() },

  // 可视化
  view: () => { ensureInit(); view() },
  _debugLabels: () => { ensureInit(); debugLabels() },

  // 内部引用
  getDecayRules: () => decayRules,
}

// ============================================================================
// 挂载到 window 供控制台调试
// ============================================================================

if (typeof window !== 'undefined') {
  ;(window as any).stateMachine = stateMachine
}
