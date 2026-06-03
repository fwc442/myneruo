/**
 * S6 事件合成引擎
 *
 * ## 三层模型
 *
 *   第一层：独立事件计数器（各自独立，互不干扰）
 *     silence 计数器 + user_spoke 计数器。沉默不被说话清零，说话不被沉默清零。
 *
 *   第二层：合成事件（一次性的，弹出即消）
 *     计数器达阈值 → 合成事件写入队列 → 被薄脉搏搬运到 buffer [刚刚] → 用完即清
 *
 *   第三层：进度条（累积的，制衡在这里发生）
 *     合成事件推动进度条。进度条不随时间自然衰减——只被合成事件推动。
 *     进度条过线 → 触发叠加标签 + paramEffect。
 *
 * ## 关键区分
 *
 *   - 人输入：球/人主动说话 → recordHumanInput() → user_spoke 计数 + silence 降权
 *   - agent 报告：蝉让 agent 做事后的回报 → 当前不接入，待 S7 后单独通道
 *
 * ## 合成规则（第一批）
 *
 *   silence ×6 → "没人理" → 社交温度 -1
 *   user_spoke ×8 → "有人关心" → 社交温度 +2
 *   人说话时 silence 计数器 -3（不清零）
 *
 * ## 控制台
 *
 *   window.eventSynthesis.status()  查看计数器 + 进度条
 *   window.eventSynthesis.reset()   重置全部状态
 */

import { ContextUpdateStrategy } from '@proj-airi/server-sdk'
import { nanoid } from 'nanoid'

import { useChatContextStore } from '../../stores/chat/context-store'
import { stateMachine } from './state-machine.repo'

// ============================================================================
// 配置
// ============================================================================

const SILENCE_THRESHOLD = 6 // silence 累积次数 → 触发"没人理"
const USER_SPOKE_THRESHOLD = 8 // user_spoke 累积次数 → 触发"有人关心"
const SILENCE_REDUCTION_PER_SPEECH = 3 // 每次人说话 silence 计数器减几（不清零）

// ============================================================================
// 第一层：独立事件计数器
// ============================================================================

let silenceCounter = 0
let userSpokeCounter = 0

// ============================================================================
// 第二层：合成事件队列（一次性的）
// ============================================================================

interface SynthesizedEvent {
  narrative: string // 注入 LLM 上下文（写入 [刚刚]）
  chatLine: string // 聊天栏显示
}

const pendingEvents: SynthesizedEvent[] = []

function pushEvent(narrative: string, chatLine: string): void {
  pendingEvents.push({ narrative, chatLine })
}

// ============================================================================
// 第三层：社交温度进度条
// ============================================================================

interface ProgressThreshold {
  at: number // 阈值点
  label: string // 叠加标签。空字符串 = 不显示但记录状态
  paramEffect?: Partial<{ energy: number; mood: number; playDrive: number }>
}

interface ProgressBar {
  name: string
  value: number
  thresholds: ProgressThreshold[]
  lastActiveLabel: string // 上次活跃的标签文本，用于检测变化
}

const socialWarmth: ProgressBar = {
  name: '社交温度',
  value: 50,
  thresholds: [
    { at: 70, label: '有人在。球在。不孤单。' },
    { at: 30, label: '' },
    { at: 10, label: '有点冷清。好久没人说话了。', paramEffect: { mood: -5 } },
    { at: 0, label: '没有人来。好安静。想有观众，或者球来陪陪你。', paramEffect: { mood: -15 } },
  ],
  lastActiveLabel: '',
}

/** 根据进度条当前值，找到应该活跃的标签 */
function resolveActiveLabel(bar: ProgressBar): string {
  const sorted = [...bar.thresholds].sort((a, b) => a.at - b.at)

  // 上方标签：值高于阈值时触发（如"有人在" at 70）
  let aboveLabel = ''
  for (const t of sorted) {
    if (bar.value >= t.at && t.label) aboveLabel = t.label
  }

  // 下方标签：值低于阈值时触发，取第一个匹配（最低 at）
  // 如温暖度 5 → 5 ≤ 10 → "有点冷清"（0 的标签只在 ≤ 0 时触发）
  let belowLabel = ''
  for (const t of sorted) {
    if (bar.value <= t.at && t.label) {
      belowLabel = t.label
      break
    }
  }

  // 处于上方区域 → 用上方标签；下方区域 → 用下方标签
  // 中性区（30-70）→ 无标签
  const highestAt = sorted[sorted.length - 1].at
  if (bar.value >= highestAt) return aboveLabel
  if (bar.value <= 30) return belowLabel
  return ''
}

function applyParamEffect(effect: NonNullable<ProgressThreshold['paramEffect']>): void {
  const params = stateMachine.getParams()
  if (effect.mood) stateMachine.set('mood', params.mood + effect.mood)
  if (effect.energy) stateMachine.set('energy', params.energy + effect.energy)
  if (effect.playDrive) stateMachine.set('playDrive', params.playDrive + effect.playDrive)
}

/** 社交温度标签变化时推送 context:update 到侧通道 */
function syncSocialContext(): void {
  const chatContext = useChatContextStore()
  const label = resolveActiveLabel(socialWarmth)
  console.log(`[S6 事件引擎] context:update → "${label || '(清除)'}"`)
  chatContext.ingestContextMessage({
    id: nanoid(),
    contextId: 'system:social-temperature',
    strategy: ContextUpdateStrategy.ReplaceSelf,
    text: label || '',
    createdAt: Date.now(),
  })
}

function adjustProgressBar(bar: ProgressBar, delta: number): void {
  const oldValue = bar.value
  const oldLabel = resolveActiveLabel(bar)

  bar.value = Math.max(0, Math.min(100, bar.value + delta))

  const newLabel = resolveActiveLabel(bar)

  // 检测标签变化：过线时通知
  if (newLabel !== oldLabel && newLabel) {
    // 找到触发这个标签的阈值，应用 paramEffect
    for (const t of bar.thresholds) {
      if (t.label === newLabel && t.paramEffect) {
        // 只在向下跨过阈值时应用 effect（value 变小 → 负面标签触发）
        if (bar.value < oldValue) {
          applyParamEffect(t.paramEffect)
          console.log(`[S6 事件引擎] 进度条"${bar.name}" ${oldValue}→${bar.value}，触发标签"${newLabel}"，应用 paramEffect`)
        }
      }
    }
  }

  if (newLabel !== oldLabel) {
    bar.lastActiveLabel = newLabel
    console.log(`[S6 事件引擎] 进度条"${bar.name}" ${oldValue}→${bar.value}，标签: "${bar.lastActiveLabel}"`)
    syncSocialContext()
  }
}

// ============================================================================
// 合成逻辑
// ============================================================================

function synthesizeSilence(): void {
  pushEvent('没人理。', '没人理')
  adjustProgressBar(socialWarmth, -1)
  console.log(`[S6 事件引擎] 合成事件: "没人理" (silence ×${SILENCE_THRESHOLD})，社交温度 ${socialWarmth.value}`)
}

function synthesizeUserSpoke(): void {
  pushEvent('有人关心。', '有人关心')
  adjustProgressBar(socialWarmth, +2)
  console.log(`[S6 事件引擎] 合成事件: "有人关心" (user_spoke ×${USER_SPOKE_THRESHOLD})，社交温度 ${socialWarmth.value}`)
}

/** 活动完成时调用：推入合成事件，让心跳写入 [刚刚]。
 *  不调参数——玩欲变化由橡皮筋目标切换处理（看视频 30%→发呆 50%）。 */
function recordActivityCompleted(what: string, durationMs: number): void {
  const minutes = Math.round(durationMs / 60000)
  const durationStr = minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`
  pushEvent(`${what}了${durationStr}。`, `完成了${what}`)
  console.log(`[S6 事件引擎] 活动完成: "${what}" (${durationStr})`)
}

// ============================================================================
// 公开 API
// ============================================================================

/** 人说话时调用：user_spoke 计数 + silence 降权 + 检查合成阈值 */
function recordHumanInput(): void {
  userSpokeCounter++
  silenceCounter = Math.max(0, silenceCounter - SILENCE_REDUCTION_PER_SPEECH)

  if (userSpokeCounter >= USER_SPOKE_THRESHOLD) {
    userSpokeCounter = 0
    synthesizeUserSpoke()
  }
}

/** 心跳 tick 时调用：silence 计数 + 检查合成阈值 */
function tickSilence(): void {
  silenceCounter++

  if (silenceCounter >= SILENCE_THRESHOLD) {
    silenceCounter = 0
    synthesizeSilence()
  }
}

/** 薄脉搏调用：返回待搬运的合成事件（消费后清空） */
function getPendingEvents(): SynthesizedEvent[] {
  const events = [...pendingEvents]
  pendingEvents.length = 0
  return events
}

/** 获取当前活跃的进度条标签（持久注入状态区，不消费） */
function getActiveProgressLabels(): string[] {
  const labels: string[] = []
  const label = resolveActiveLabel(socialWarmth)
  if (label) labels.push(label)
  return labels
}

// ============================================================================
// 调试
// ============================================================================

function reset(): void {
  silenceCounter = 0
  userSpokeCounter = 0
  pendingEvents.length = 0
  socialWarmth.value = 50
  socialWarmth.lastActiveLabel = ''
  syncSocialContext()
  console.log('[S6 事件引擎] 已重置')
}

function status(): void {
  console.log(`[S6 事件引擎]
  silence 计数器: ${silenceCounter}/${SILENCE_THRESHOLD}
  user_spoke 计数器: ${userSpokeCounter}/${USER_SPOKE_THRESHOLD}
  待搬运事件: ${pendingEvents.length} 条
  社交温度: ${socialWarmth.value}/100 → "${resolveActiveLabel(socialWarmth)}"`)
}

// ============================================================================
// 导出
// ============================================================================

export const eventSynthesis = {
  recordHumanInput,
  tickSilence,
  getPendingEvents,
  getActiveProgressLabels,
  reset,
  status,
  // 调试用：直接读写内部状态
  _warmth: () => socialWarmth.value,
  _setWarmth: (v: number) => adjustProgressBar(socialWarmth, v - socialWarmth.value),
  recordActivityCompleted,
  _silenceCount: () => silenceCounter,
  _userSpokeCount: () => userSpokeCounter,
}

if (typeof window !== 'undefined') {
  ;(window as any).eventSynthesis = eventSynthesis
}
