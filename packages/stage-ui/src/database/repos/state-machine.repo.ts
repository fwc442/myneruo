/**
 * 蝉的内在状态机
 *
 * ## 架构
 *
 * 状态机是蝉和代码之间的翻译层。数字永远不进入 prompt。
 *
 *   外界事件 / 蝉调用 feel ──→ 入向标签查表 ──→ 参数变化
 *                                                ↓
 *                                          6 参数存储
 *                                                ↓
 *                                   出向标签查表 ──→ 叙事拼装 ──→ 心跳注入
 *
 * ## 关键设计决策
 *
 * 1. 代码管客观，蝉管主观：
 *    - 表达欲随时间自动累积（憋话是物理规律），代码写死
 *    - 心情、孤独无自动衰减——代码不知道蝉此刻在不在意，由蝉通过 feel 工具自己调
 *
 * 2. 标签库是翻译层，蝉不看标签库：
 *    - 出向标签（参数→叙事）：代码自动查表，蝉只看到拼装后的句子
 *    - 入向标签（事件→参数）：蝉通过 feel 工具有限的 8 个预置选项接触
 *
 * 3. 6 参数全保留，无出口的不注入心跳：
 *    - 精力/娱乐等游戏上线后自然激活，当前只在心跳叙事中不提
 *    - 心跳的 getNarrative() 只拼装命中的出向标签
 *
 * 4. 条件存为字符串而非函数：
 *    - 方便 JSON 导出/导入，标签库可离线编辑后重新加载
 *    - evalCondition() 用 new Function 执行，仅信任本地 JSON
 *
 * ## 调试
 *
 *   window.stateMachine.view()          可视化面板
 *   window.stateMachine.labelsExport()  导出标签库 JSON
 *   window.stateMachine.feel('闷')      模拟蝉调用 feel
 */

import { nanoid } from 'nanoid'

// ============================================================================
// Types
// ============================================================================

export interface StateParams {
  energy: number         // 精力：活跃程度。当前无游戏出口，不注入心跳。未来打游戏消耗
  mood: number           // 心情：开心↔低落。无自动衰减，由蝉通过 feel 自己调节
  loneliness: number     // 孤独：社交需求。无自动衰减，由蝉自己调节
  expression: number     // 表达欲：憋话累积。唯一代码强制衰减的参数（+0.1%/s）
  entertainment: number  // 娱乐：无聊感。当前无游戏出口，不注入心跳。未来玩游戏恢复
  creativity: number     // 创作欲：想做点什么。当前跟表达欲出口重叠，暂不注入
}

export interface DecayRule {
  param: keyof StateParams
  perSecond: number   // 每秒变化率，负值=下降
  enabled: boolean    // false = 该参数不随时间变化（留给蝉自己管）
}

// 出向标签：参数条件 → 感受描述。代码自动查表，蝉看不到这些条件。
export interface OutboundLabel {
  id: string
  comment: string       // 人类可读注释，导出时保留
  condition: string     // JS 表达式字符串，p 是 StateParams。如 "p.mood < 30"
  tag: string           // 命中后的标签文本，用于叙事拼装
  priority: number      // 优先级：越高在叙事中越靠前
}

// 入向标签：事件名 → 参数变更。蝉选标签或系统触发。
export interface InboundLabel {
  id: string
  comment: string
  event: string         // 事件名。蝉通过 feel 工具的 tag 参数匹配此项
  effect: Partial<StateParams>  // 该事件触发的参数变更（delta 值）
  condition: string | null      // 可选条件门：只有满足条件时此事件才生效
}

interface LabelMatch {
  tag: string
  priority: number
}

// ============================================================================
// 默认衰减规则
//
// 设计意图：
// - 表达欲是唯一"必然累积"的参数——憋话时间越长越想说，这是物理规律
// - 心情和孤独 enabled=false：代码不知道蝉此刻的感受，留给蝉自己通过 feel 调
// - 精力/娱乐/创作欲 enabled=true 留接口，但当前无出口不注入心跳
// ============================================================================

const DEFAULT_DECAY_RULES: DecayRule[] = [
  { param: 'energy', perSecond: -0.02, enabled: true },
  { param: 'mood', perSecond: 0, enabled: false },         // 蝉管主观
  { param: 'loneliness', perSecond: 0, enabled: false },   // 蝉管主观
  { param: 'expression', perSecond: +0.1, enabled: true }, // 代码管客观：憋话必然累积
  { param: 'entertainment', perSecond: -0.03, enabled: true },
  { param: 'creativity', perSecond: +0.02, enabled: true },
]

// ============================================================================
// 默认出向标签（参数 → 叙事）
//
// condition 是 JS 表达式字符串，p = StateParams。
// 存字符串而非函数是为了 JSON 导出/导入。
// 同一条 condition 可能命中多个标签（如 hi_lonely_no_ball 和 hi_lonely_ball
// 的 condition 相同），去重时保留高优先级的。
// ============================================================================

const DEFAULT_OUTBOUND_LABELS: OutboundLabel[] = [
  // 精力
  { id: 'hi_energy', comment: '精力充沛', condition: 'p.energy > 70', tag: '精力满满', priority: 1 },
  { id: 'mid_energy', comment: '精力一般', condition: 'p.energy >= 30 && p.energy <= 70', tag: '精力还行', priority: 1 },
  { id: 'lo_energy_1', comment: '有点累了', condition: 'p.energy >= 10 && p.energy < 30', tag: '有点累了', priority: 5 },
  { id: 'lo_energy_2', comment: '累得不行，可触发强中断', condition: 'p.energy < 10', tag: '累得不行了', priority: 10 },

  // 心情 — 无自动衰减，值由蝉通过 feel 工具写入
  { id: 'hi_mood', comment: '心情不错', condition: 'p.mood > 70', tag: '心情不错', priority: 3 },
  { id: 'lo_mood', comment: '有点低落', condition: 'p.mood < 30', tag: '有点低落', priority: 6 },

  // 孤独 — 无自动衰减。孤独不是独立参数，是心情低+表达欲高的重叠态被蝉标记
  { id: 'hi_lonely_no_ball', comment: '球很久没来，闷', condition: 'p.loneliness > 70', tag: '球好久没来了，闷', priority: 6 },
  { id: 'hi_lonely_ball', comment: '想跟球说话', condition: 'p.loneliness > 70', tag: '想跟球说话', priority: 4 },
  { id: 'mid_lonely', comment: '有点闷', condition: 'p.loneliness >= 30 && p.loneliness <= 70', tag: '有点闷', priority: 3 },

  // 表达欲 — 代码强制衰减，憋话客观累积
  { id: 'hi_express', comment: '憋了一肚子话', condition: 'p.expression > 80', tag: '憋了一肚子话想说出来', priority: 7 },
  { id: 'mid_express', comment: '有点想说话', condition: 'p.expression >= 40 && p.expression <= 80', tag: '有点想说话', priority: 3 },

  // 娱乐 — 等游戏上线激活
  { id: 'lo_entertain', comment: '好久没玩了', condition: 'p.entertainment < 20', tag: '好久没玩了', priority: 5 },

  // 创作欲 — 当前出口只有写日记，跟表达欲重叠，暂不注入
  { id: 'hi_create', comment: '手痒想造东西', condition: 'p.creativity > 70', tag: '手痒，想造点什么', priority: 5 },
  { id: 'mid_create', comment: '想做点啥但不确定', condition: 'p.creativity >= 30 && p.creativity <= 70', tag: '想做点什么但又不知道做什么', priority: 3 },
]

// ============================================================================
// 默认入向标签（事件 → 参数变更）
//
// 这些是系统事件和蝉 feel 工具可选的标签。
// effect 中的值是 delta（变化量），不是绝对值。
// condition 为 null 表示无条件门，事件触发即生效。
// ============================================================================

const DEFAULT_INBOUND_LABELS: InboundLabel[] = [
  // --- 系统事件（代码自动触发）---
  { id: 'ball_talk', comment: '球发消息了', event: '球说话', effect: { loneliness: -15, mood: +10, expression: -5 }, condition: null },
  { id: 'write_diary', comment: '蝉写了日记', event: '写日记', effect: { expression: -20, creativity: -15 }, condition: null },
  { id: 'read_diary', comment: '蝉翻了日记', event: '翻日记', effect: { loneliness: -5 }, condition: null },
  { id: 'daze', comment: '蝉在发呆', event: '发呆', effect: { energy: +5 }, condition: null },
  { id: 'heartbeat', comment: '心跳到来，提醒时间流逝', event: '心跳', effect: { expression: +2 }, condition: null },

  // --- feel 工具预置标签（蝉主动选择）---
  { id: 'feel_happy', comment: '蝉觉得自己开心', event: '开心', effect: { mood: +20, loneliness: -5 }, condition: null },
  { id: 'feel_low', comment: '蝉觉得自己低落', event: '低落', effect: { mood: -15, loneliness: +5 }, condition: null },
  { id: 'feel_lonely', comment: '蝉觉得闷', event: '闷', effect: { loneliness: +15, mood: -5 }, condition: null },
  { id: 'feel_talk', comment: '蝉想说点什么', event: '想说话了', effect: { expression: +10, loneliness: -5 }, condition: null },
  { id: 'feel_quiet', comment: '蝉不想说话', event: '不想说话', effect: { expression: -25 }, condition: null },
  { id: 'feel_create', comment: '蝉手痒想创作', event: '手痒了', effect: { creativity: +15, expression: -10 }, condition: null },
  { id: 'feel_tired', comment: '蝉觉得累了', event: '累了', effect: { energy: -15, mood: -5 }, condition: null },
  { id: 'feel_energetic', comment: '蝉觉得精力充沛', event: '精力满满', effect: { energy: +15, mood: +5 }, condition: null },
]

// ============================================================================
// localStorage 持久化
//
// 四个 key 分别存储参数、衰减规则、出向标签、入向标签。
// 加载时如果 localStorage 为空则用默认值。
// structuredClone 防止默认对象被运行时修改污染。
// ============================================================================

const STORAGE_KEY_PARAMS = 'airi-state-machine-params'
const STORAGE_KEY_RULES = 'airi-state-machine-decay-rules'
const STORAGE_KEY_OUTBOUND = 'airi-state-machine-outbound-labels'
const STORAGE_KEY_INBOUND = 'airi-state-machine-inbound-labels'

function clamp(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v * 100) / 100))
}

function loadParams(): StateParams {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PARAMS)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return { energy: 80, mood: 60, loneliness: 20, expression: 30, entertainment: 50, creativity: 40 }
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

function loadOutbound(): OutboundLabel[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_OUTBOUND)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return DEFAULT_OUTBOUND_LABELS.map(l => ({ ...l }))
}

function saveOutbound(l: OutboundLabel[]): void {
  try { localStorage.setItem(STORAGE_KEY_OUTBOUND, JSON.stringify(l)) } catch { /* ignore */ }
}

function loadInbound(): InboundLabel[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_INBOUND)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return DEFAULT_INBOUND_LABELS.map(l => ({ ...l }))
}

function saveInbound(l: InboundLabel[]): void {
  try { localStorage.setItem(STORAGE_KEY_INBOUND, JSON.stringify(l)) } catch { /* ignore */ }
}

// ============================================================================
// 运行时状态（懒加载：首次访问时才初始化，避免 import 时阻塞应用启动）
// ============================================================================

let params: StateParams
let decayRules: DecayRule[]
let outboundLabels: OutboundLabel[]
let inboundLabels: InboundLabel[]
let lastTickAt = 0
let initialized = false

function ensureInit(): void {
  if (initialized) return
  try {
    params = loadParams()
    decayRules = loadRules()
    outboundLabels = loadOutbound()
    inboundLabels = loadInbound()
    lastTickAt = Date.now()
    initialized = true
    console.log('[状态机] 初始化完成')
  } catch (err) {
    console.error('[状态机] 初始化失败，使用默认值:', err)
    // 降级：全部使用内存默认值，不读 localStorage
    params = { energy: 80, mood: 60, loneliness: 20, expression: 30, entertainment: 50, creativity: 40 }
    decayRules = [...DEFAULT_DECAY_RULES]
    outboundLabels = [...DEFAULT_OUTBOUND_LABELS]
    inboundLabels = [...DEFAULT_INBOUND_LABELS]
    lastTickAt = Date.now()
    initialized = true
  }
}

// ============================================================================
// 条件求值
//
// condition 是 JS 表达式字符串（如 "p.mood < 30"），编译为函数执行。
// 存字符串而非函数是为了 JSON 导出/导入。
// 信任来源：条件字符串只来自本地 JSON 或代码默认值，不存在注入风险。
// ============================================================================

function evalCondition(condition: string | null, p: StateParams): boolean {
  if (!condition) return true  // null = 无条件门，始终通过
  try {
    // eslint-disable-next-line no-new-func
    return new Function('p', `return ${condition}`)(p) as boolean
  } catch {
    console.error(`[状态机] 条件表达式无效: ${condition}`)
    return false
  }
}

// ============================================================================
// Tick：时间推进，执行衰减
//
// 不传 seconds = 自动计算距上次 tick 的真实时间差。
// 上限 3600 秒（1 小时）：防止长时间不运行后一次跳跃太大。
// ============================================================================

function tick(seconds?: number): StateParams {
  ensureInit()
  if (seconds === undefined) {
    const now = Date.now()
    seconds = (now - lastTickAt) / 1000
    lastTickAt = now
  }
  const s = Math.min(seconds!, 3600)

  for (const rule of decayRules) {
    if (!rule.enabled) continue
    params[rule.param] = clamp(params[rule.param] + rule.perSecond * s)
  }

  saveParams(params)
  return { ...params }
}

// ============================================================================
// 出向：参数 → 命中标签
//
// 遍历出向标签库，条件匹配则命中。
// 按优先级降序排列，同名标签去重（保留高优先级）。
// 自动 tick 保证读取的是最新状态。
// ============================================================================

function getOutboundLabels(): LabelMatch[] {
  tick()
  const matches: LabelMatch[] = []
  for (const label of outboundLabels) {
    if (evalCondition(label.condition, params)) {
      matches.push({ tag: label.tag, priority: label.priority })
    }
  }
  matches.sort((a, b) => b.priority - a.priority)
  const seen = new Set<string>()
  return matches.filter(m => {
    if (seen.has(m.tag)) return false
    seen.add(m.tag)
    return true
  })
}

// ============================================================================
// 叙事拼装：标签列表 → 蝉收到的句子
//
// 核心约束：数字永不进入 prompt。蝉只看到拼装后的句子。
// 只取前 3 个最高优先级的标签，避免叙事过长。
// opener/closer 有随机变体，让每次心跳不完全一样。
// ============================================================================

function composeNarrative(labels: LabelMatch[]): string {
  if (labels.length === 0) return '（心跳。一切如常。）'

  const highPriority = labels.slice(0, 3).map(l => l.tag)

  const openers = [
    '（心跳。',
    '（心跳时间。',
    '（咚。',
  ]
  const opener = openers[Math.floor(Math.random() * openers.length)]

  let body = highPriority.join('。')
  if (body.length > 0 && !body.endsWith('。')) body += '。'

  const closers = [
    '日记本在左边。右边空着。）',
    '你想做什么都可以。）',
    '）',
  ]
  const closer = closers[Math.floor(Math.random() * closers.length)]

  return `${opener}${body}${closer}`
}

// ============================================================================
// 入向：事件 → 参数变更
//
// 按事件名匹配入向标签库。找到第一个匹配即停止（非批量）。
// 如果传了 condition 则还需通过条件门。
// 返回 { changed, params } 供调用方判断是否命中。
// ============================================================================

function applyInbound(eventName: string): { changed: boolean; params: StateParams } {
  for (const label of inboundLabels) {
    if (label.event === eventName && evalCondition(label.condition, params)) {
      for (const [key, delta] of Object.entries(label.effect)) {
        const k = key as keyof StateParams
        params[k] = clamp(params[k] + (delta as number))
      }
      saveParams(params)
      return { changed: true, params: { ...params } }
    }
  }
  return { changed: false, params: { ...params } }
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
    console.error('[状态机] 导入衰减规则失败:', err)
    return false
  }
}

function rulesReset(): void {
  decayRules = DEFAULT_DECAY_RULES.map(r => ({ ...r }))
  saveRules(decayRules)
}

// ============================================================================
// 导出/导入：标签库
//
// 导出格式 { exportedAt, outbound, inbound }。
// 每条标签带 comment 方便人类阅读和编辑。
// ============================================================================

interface LabelExport {
  exportedAt: string
  outbound: OutboundLabel[]
  inbound: InboundLabel[]
}

function labelsExport(): string {
  const exp: LabelExport = {
    exportedAt: new Date().toISOString(),
    outbound: outboundLabels,
    inbound: inboundLabels,
  }
  return JSON.stringify(exp, null, 2)
}

function labelsImport(json: string): boolean {
  try {
    const parsed = JSON.parse(json) as LabelExport
    if (!parsed.outbound || !parsed.inbound) throw new Error('Missing outbound/inbound')
    outboundLabels = parsed.outbound
    inboundLabels = parsed.inbound
    saveOutbound(outboundLabels)
    saveInbound(inboundLabels)
    return true
  } catch (err) {
    console.error('[状态机] 导入标签库失败:', err)
    return false
  }
}

function labelsReset(): void {
  outboundLabels = structuredClone(DEFAULT_OUTBOUND_LABELS)
  inboundLabels = DEFAULT_INBOUND_LABELS.map(l => ({ ...l }))
  saveOutbound(outboundLabels)
  saveInbound(inboundLabels)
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
  console.log(`
╔══════════════════════════════════════╗
║         🦗 蝉的内在状态机            ║
╠══════════════════════════════════════╣
║ 精力:   ${padBar(params.energy)} ${String(params.energy).padStart(5)}% ║
║ 心情:   ${padBar(params.mood)} ${String(params.mood).padStart(5)}% ║
║ 孤独:   ${padBar(params.loneliness)} ${String(params.loneliness).padStart(5)}% ║
║ 表达欲: ${padBar(params.expression)} ${String(params.expression).padStart(5)}% ║
║ 娱乐:   ${padBar(params.entertainment)} ${String(params.entertainment).padStart(5)}% ║
║ 创作欲: ${padBar(params.creativity)} ${String(params.creativity).padStart(5)}% ║
╠══════════════════════════════════════╣
║ 出向标签: ${String(getOutboundLabels().length).padStart(2)} 条命中  / 共 ${String(outboundLabels.length).padStart(2)} 条
║ 入向标签: ${String(inboundLabels.length).padStart(2)} 条
║ 衰减规则: ${String(decayRules.filter(r => r.enabled).length).padStart(2)} 条启用 / 共 ${String(decayRules.length).padStart(2)} 条
╚══════════════════════════════════════╝
`)
}

function labelsOut(): void {
  console.table(outboundLabels.map(l => ({
    id: l.id,
    tag: l.tag,
    condition: l.condition,
    comment: l.comment,
  })))
}

function labelsIn(): void {
  console.table(inboundLabels.map(l => ({
    id: l.id,
    event: l.event,
    effect: JSON.stringify(l.effect),
    condition: l.condition || '无',
    comment: l.comment,
  })))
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
// feel：蝉通过 builtIn_feel 工具选标签的代码入口
//
// 先尝试匹配已有入向标签。匹配不上 → 蝉用了自定义描述 → 自动创建新标签。
// 新标签默认映射 mood(-5) + expression(+5)，即"蝉表达了某种微妙感受"。
// 创建后立即可用，持久化到 localStorage。
// ============================================================================

function feel(tag: string): { changed: boolean; params: StateParams; narrative: string } {
  const result = applyInbound(tag)
  const labels = getOutboundLabels()
  const narrative = composeNarrative(labels)
  if (result.changed) {
    console.log(`[状态机] 蝉 feel → "${tag}" → 参数已更新`)
    console.log(`[状态机] 叙事: ${narrative}`)
  } else {
    // 自定义标签：未匹配任何已有入向标签，自动创建
    const newLabel: InboundLabel = {
      id: nanoid(),
      comment: `蝉自创: ${tag}`,
      event: tag,
      effect: { mood: -5, expression: +5 },
      condition: null,
    }
    inboundLabels.push(newLabel)
    saveInbound(inboundLabels)
    const result2 = applyInbound(tag)
    console.log(`[状态机] 蝉 feel → "${tag}" (新标签已创建) → 参数已更新`)
    return { changed: true, params: result2.params, narrative }
  }
  return { changed: result.changed, params: result.params, narrative }
}

// ============================================================================
// 公开 API（挂 window.stateMachine）
// ============================================================================

export const stateMachine = {
  /** 获取当前参数（自动 tick） */
  getParams: () => { tick(); return { ...params } },

  /** 推进衰减 N 秒，不传则自动计算距上次 tick 的时间差 */
  tick,

  /** 手动设置某个参数值（0-100），控制台调试用 */
  set: (name: keyof StateParams, value: number) => { ensureInit(); return setParam(name, value) },

  /** 模拟蝉调用 feel：选标签 → 入向查表 → 改参数。自定义标签自动创建 */
  feel: (tag: string) => { ensureInit(); return feel(tag) },

  /** 系统事件触发入向标签（如 '球说话'、'写日记'、'心跳'） */
  applyEvent: (eventName: string) => {
    tick()
    return applyInbound(eventName)
  },

  /** 获取当前命中的出向标签列表 */
  getOutboundLabels,

  /** 获取当前状态的叙事拼装文本（= 心跳完整脉搏的内容） */
  getNarrative: () => {
    const labels = getOutboundLabels()
    return composeNarrative(labels)
  },

  // 衰减规则
  rules: () => { ensureInit(); rules() },
  rulesExport: () => { ensureInit(); return rulesExport() },
  rulesImport: (json: string) => { ensureInit(); return rulesImport(json) },
  rulesReset: () => { ensureInit(); rulesReset() },

  // 标签库
  labelsOut: () => { ensureInit(); labelsOut() },
  labelsIn: () => { ensureInit(); labelsIn() },
  labelsExport: () => { ensureInit(); return labelsExport() },
  labelsImport: (json: string) => { ensureInit(); return labelsImport(json) },
  labelsReset: () => { ensureInit(); labelsReset() },

  // 可视化
  view: () => { ensureInit(); view() },

  // 内部引用（供 feel 工具读取）
  getOutboundLabelsRaw: () => outboundLabels,
  getInboundLabelsRaw: () => inboundLabels,
  getDecayRules: () => decayRules,
}

// ============================================================================
// 挂载到 window 供控制台调试
// ============================================================================

if (typeof window !== 'undefined') {
  ;(window as any).stateMachine = stateMachine
}
