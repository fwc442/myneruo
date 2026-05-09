import { nanoid } from 'nanoid'

// ============================================================================
// Types
// ============================================================================

export interface StateParams {
  energy: number
  mood: number
  loneliness: number
  expression: number
  entertainment: number
  creativity: number
}

export interface DecayRule {
  param: keyof StateParams
  perSecond: number
  enabled: boolean
}

export interface OutboundLabel {
  id: string
  /** Human-readable comment for export */
  comment: string
  /** Condition that must be met for this label to activate */
  condition: string
  /** The tag text used in narrative composition */
  tag: string
  /** Priority: higher = appears first in narrative */
  priority: number
}

export interface InboundLabel {
  id: string
  comment: string
  /** Event name: 蝉 selects this via feel tool, or system triggers it */
  event: string
  /** Parameter changes when this event fires */
  effect: Partial<StateParams>
  /** Optional: only apply if current state meets this condition */
  condition: string | null
}

interface LabelMatch {
  tag: string
  priority: number
}

// ============================================================================
// Default decay rules
// ============================================================================

const DEFAULT_DECAY_RULES: DecayRule[] = [
  { param: 'energy', perSecond: -0.02, enabled: true },
  { param: 'mood', perSecond: 0, enabled: false },
  { param: 'loneliness', perSecond: 0, enabled: false },
  { param: 'expression', perSecond: +0.1, enabled: true },
  { param: 'entertainment', perSecond: -0.03, enabled: true },
  { param: 'creativity', perSecond: +0.02, enabled: true },
]

// ============================================================================
// Default outbound labels (param → tag)
// ============================================================================

const DEFAULT_OUTBOUND_LABELS: OutboundLabel[] = [
  // 精力
  { id: 'hi_energy', comment: '精力充沛', condition: 'p.energy > 70', tag: '精力满满', priority: 1 },
  { id: 'mid_energy', comment: '精力一般', condition: 'p.energy >= 30 && p.energy <= 70', tag: '精力还行', priority: 1 },
  { id: 'lo_energy_1', comment: '有点累了', condition: 'p.energy >= 10 && p.energy < 30', tag: '有点累了', priority: 5 },
  { id: 'lo_energy_2', comment: '累得不行，可触发强中断', condition: 'p.energy < 10', tag: '累得不行了', priority: 10 },

  // 心情
  { id: 'hi_mood', comment: '心情不错', condition: 'p.mood > 70', tag: '心情不错', priority: 3 },
  { id: 'lo_mood', comment: '有点低落', condition: 'p.mood < 30', tag: '有点低落', priority: 6 },

  // 孤独
  { id: 'hi_lonely_no_ball', comment: '球很久没来，闷', condition: 'p.loneliness > 70', tag: '球好久没来了，闷', priority: 6 },
  { id: 'hi_lonely_ball', comment: '想跟球说话', condition: 'p.loneliness > 70', tag: '想跟球说话', priority: 4 },
  { id: 'mid_lonely', comment: '有点闷', condition: 'p.loneliness >= 30 && p.loneliness <= 70', tag: '有点闷', priority: 3 },

  // 表达欲
  { id: 'hi_express', comment: '憋了一肚子话', condition: 'p.expression > 80', tag: '憋了一肚子话想说出来', priority: 7 },
  { id: 'mid_express', comment: '有点想说话', condition: 'p.expression >= 40 && p.expression <= 80', tag: '有点想说话', priority: 3 },

  // 娱乐
  { id: 'lo_entertain', comment: '好久没玩了', condition: 'p.entertainment < 20', tag: '好久没玩了', priority: 5 },

  // 创作欲
  { id: 'hi_create', comment: '手痒想造东西', condition: 'p.creativity > 70', tag: '手痒，想造点什么', priority: 5 },
  { id: 'mid_create', comment: '想做点啥但不确定', condition: 'p.creativity >= 30 && p.creativity <= 70', tag: '想做点什么但又不知道做什么', priority: 3 },
]

// ============================================================================
// Default inbound labels (event → param change)
// ============================================================================

const DEFAULT_INBOUND_LABELS: InboundLabel[] = [
  { id: 'ball_talk', comment: '球发消息了', event: '球说话', effect: { loneliness: -15, mood: +10, expression: -5 }, condition: null },
  { id: 'write_diary', comment: '蝉写了日记', event: '写日记', effect: { expression: -20, creativity: -15 }, condition: null },
  { id: 'read_diary', comment: '蝉翻了日记', event: '翻日记', effect: { loneliness: -5 }, condition: null },
  { id: 'feel_happy', comment: '蝉觉得自己开心', event: '开心', effect: { mood: +20, loneliness: -5 }, condition: null },
  { id: 'feel_low', comment: '蝉觉得自己低落', event: '低落', effect: { mood: -15, loneliness: +5 }, condition: null },
  { id: 'feel_lonely', comment: '蝉觉得闷', event: '闷', effect: { loneliness: +15, mood: -5 }, condition: null },
  { id: 'feel_talk', comment: '蝉想说点什么', event: '想说话了', effect: { expression: +10, loneliness: -5 }, condition: null },
  { id: 'feel_quiet', comment: '蝉不想说话', event: '不想说话', effect: { expression: -25 }, condition: null },
  { id: 'feel_create', comment: '蝉手痒想创作', event: '手痒了', effect: { creativity: +15, expression: -10 }, condition: null },
  { id: 'feel_tired', comment: '蝉觉得累了', event: '累了', effect: { energy: -15, mood: -5 }, condition: null },
  { id: 'feel_energetic', comment: '蝉觉得精力充沛', event: '精力满满', effect: { energy: +15, mood: +5 }, condition: null },
  { id: 'daze', comment: '蝉在发呆', event: '发呆', effect: { energy: +5 }, condition: null },
  { id: 'heartbeat', comment: '心跳到来，提醒时间流逝', event: '心跳', effect: { expression: +2 }, condition: null },
]

// ============================================================================
// Storage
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
  return structuredClone(DEFAULT_DECAY_RULES)
}

function saveRules(r: DecayRule[]): void {
  try { localStorage.setItem(STORAGE_KEY_RULES, JSON.stringify(r)) } catch { /* ignore */ }
}

function loadOutbound(): OutboundLabel[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_OUTBOUND)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_OUTBOUND_LABELS)
}

function saveOutbound(l: OutboundLabel[]): void {
  try { localStorage.setItem(STORAGE_KEY_OUTBOUND, JSON.stringify(l)) } catch { /* ignore */ }
}

function loadInbound(): InboundLabel[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_INBOUND)
    if (raw) return JSON.parse(raw)
  } catch { /* ignore */ }
  return structuredClone(DEFAULT_INBOUND_LABELS)
}

function saveInbound(l: InboundLabel[]): void {
  try { localStorage.setItem(STORAGE_KEY_INBOUND, JSON.stringify(l)) } catch { /* ignore */ }
}

// ============================================================================
// Runtime state
// ============================================================================

let params: StateParams = loadParams()
let decayRules: DecayRule[] = loadRules()
let outboundLabels: OutboundLabel[] = loadOutbound()
let inboundLabels: InboundLabel[] = loadInbound()
let lastTickAt = Date.now()

// ============================================================================
// Evaluate a condition string against params
// ============================================================================

function evalCondition(condition: string | null, p: StateParams): boolean {
  if (!condition) return true
  try {
    // eslint-disable-next-line no-new-func
    return new Function('p', `return ${condition}`)(p) as boolean
  } catch {
    console.error(`[状态机] 条件表达式无效: ${condition}`)
    return false
  }
}

// ============================================================================
// Tick: advance decay by seconds
// ============================================================================

function tick(seconds?: number): StateParams {
  if (seconds === undefined) {
    const now = Date.now()
    seconds = (now - lastTickAt) / 1000
    lastTickAt = now
  }
  const s = Math.min(seconds!, 3600) // cap at 1 hour to avoid huge jumps

  for (const rule of decayRules) {
    if (!rule.enabled) continue
    params[rule.param] = clamp(params[rule.param] + rule.perSecond * s)
  }

  saveParams(params)
  return { ...params }
}

// ============================================================================
// Outbound: params → matched labels
// ============================================================================

function getOutboundLabels(): LabelMatch[] {
  tick() // auto-tick before reading
  const matches: LabelMatch[] = []
  for (const label of outboundLabels) {
    if (evalCondition(label.condition, params)) {
      matches.push({ tag: label.tag, priority: label.priority })
    }
  }
  // Sort by priority desc, then deduplicate tags
  matches.sort((a, b) => b.priority - a.priority)
  const seen = new Set<string>()
  return matches.filter(m => {
    if (seen.has(m.tag)) return false
    seen.add(m.tag)
    return true
  })
}

// ============================================================================
// Narrative composition from matched labels
// ============================================================================

function composeNarrative(labels: LabelMatch[]): string {
  if (labels.length === 0) return '（心跳。一切如常。）'

  const tags = labels.map(l => l.tag)

  // Simple template: join tags into a narrative sentence
  const highPriority = tags.filter((_, i) => i < 3) // top 3 tags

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
// Inbound: event label → param change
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
// Set a parameter manually
// ============================================================================

function setParam(name: keyof StateParams, value: number): StateParams {
  params[name] = clamp(value)
  saveParams(params)
  return { ...params }
}

// ============================================================================
// Export / Import: rules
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
  decayRules = structuredClone(DEFAULT_DECAY_RULES)
  saveRules(decayRules)
}

// ============================================================================
// Export / Import: labels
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
  inboundLabels = structuredClone(DEFAULT_INBOUND_LABELS)
  saveOutbound(outboundLabels)
  saveInbound(inboundLabels)
}

// ============================================================================
// Console display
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
// Simulate feel (蝉 calling builtIn_feel)
// ============================================================================

function feel(tag: string): { changed: boolean; params: StateParams; narrative: string } {
  const result = applyInbound(tag)
  const labels = getOutboundLabels()
  const narrative = composeNarrative(labels)
  if (result.changed) {
    console.log(`[状态机] 蝉 feel → "${tag}" → 参数已更新`)
    console.log(`[状态机] 叙事: ${narrative}`)
  } else {
    // Custom tag: try to create a new inbound label
    const newLabel: InboundLabel = {
      id: nanoid(),
      comment: `蝉自创: ${tag}`,
      event: tag,
      effect: { mood: -5, expression: +5 },
      condition: null,
    }
    inboundLabels.push(newLabel)
    saveInbound(inboundLabels)
    // Apply it
    const result2 = applyInbound(tag)
    console.log(`[状态机] 蝉 feel → "${tag}" (新标签已创建) → 参数已更新`)
    return { changed: true, params: result2.params, narrative }
  }
  return { changed: result.changed, params: result.params, narrative }
}

// ============================================================================
// Public API
// ============================================================================

export const stateMachine = {
  /** Get current params (auto-ticks) */
  getParams: () => { tick(); return { ...params } },

  /** Advance decay by N seconds */
  tick,

  /** Manually set a parameter */
  set: setParam,

  /** Simulate 蝉 calling feel (selecting an inbound label) */
  feel,

  /** Apply an external event to params */
  applyEvent: (eventName: string) => {
    tick()
    return applyInbound(eventName)
  },

  /** Get matched outbound labels */
  getOutboundLabels,

  /** Compose narrative from current state */
  getNarrative: () => {
    const labels = getOutboundLabels()
    return composeNarrative(labels)
  },

  // Rules
  rules,
  rulesExport,
  rulesImport,
  rulesReset,

  // Labels
  labelsOut,
  labelsIn,
  labelsExport,
  labelsImport,
  labelsReset,

  // Display
  view,

  // Internals for tool integration
  getOutboundLabelsRaw: () => outboundLabels,
  getInboundLabelsRaw: () => inboundLabels,
  getDecayRules: () => decayRules,
}

// ============================================================================
// Window mount
// ============================================================================

if (typeof window !== 'undefined') {
  ;(window as any).stateMachine = stateMachine
}
