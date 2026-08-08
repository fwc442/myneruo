/**
 * 蝉的中期记忆（Group Memory）
 *
 * 借鉴 super-agent-party 的 Group Memory 方案：
 *   每轮对话 → LLM 提取结构化记忆 → 存 IndexedDB → 下次对话注入 system prompt
 *
 * ## 记忆类型
 *
 *   fact       — 事实（用户说过什么、蝉知道什么）
 *   decision   — 决定（双方约定过的事）
 *   preference — 偏好（用户/蝉喜欢什么、不喜欢什么）
 *   todo       — 待办（后续要做的事）
 *   constraint — 限制（不能做什么、必须遵守什么）
 *   glossary   — 术语（特定词汇的含义）
 *
 * ## 调试
 *
 *   window.memoryRepo.view()        查看所有活跃记忆
 *   window.memoryRepo.stats()       统计
 *   window.memoryRepo.invalidate(id) 废弃某一条（id 前 8 位即可）
 *   window.memoryRepo.consolidate() 手动整理（合并/择一/删除，需先有消息往来）
 *   window.memoryRepo.previewPurge() 预览待物理删除的 superseded 条目
 *   window.memoryRepo.purgeSuperseded() 物理删除所有 superseded 条目
 *   window.memoryRepo.clearAll()    清空
 */

import { generateText } from '@xsai/generate-text'
import { nanoid } from 'nanoid'
import { storage } from '../storage'

// ============================================================================
// Types
// ============================================================================

export type MemoryType = 'fact' | 'decision' | 'preference' | 'todo' | 'constraint' | 'glossary'

export interface MemoryItem {
  id: string
  memory_type: MemoryType
  summary: string
  content: string
  importance: number // 0-1
  status: 'active' | 'superseded'
  created_at: number
  updated_at: number
}

const VALID_TYPES: Set<string> = new Set(['fact', 'decision', 'preference', 'todo', 'constraint', 'glossary'])

// Extraction prompt — 从 SAP 移植，适配蝉的中文语境
const EXTRACTION_PROMPT = `你是一个结构化记忆提取器。只提取后续对话可复用的长期信息，
不要总结整段聊天，不要保留闲聊、猜测、情绪宣泄、不确定信息和重复信息。

只允许 memory_type 为 fact、decision、preference、todo、constraint、glossary。
返回 JSON 数组，每项字段必须包含 memory_type、content、summary、importance。
importance 取 0 到 1。若没有可提取记忆，返回 []。

记忆类型说明：
- fact: 客观事实（用户说过自己的信息、发生过的事）
- decision: 双方做的决定或约定
- preference: 用户或你表达过的偏好
- todo: 之后要做的事
- constraint: 限制条件、不能做的事
- glossary: 特殊词汇或术语的含义

输出格式：
\`\`\`json
[{"memory_type":"preference","summary":"用户喜欢短回复","content":"用户说回复太长，以后注意控制字数","importance":0.8}]
\`\`\``

// ============================================================================
// Storage helpers
// ============================================================================

/** 活跃记忆上限。超出后按重要性从低到高标记 superseded。 */
const MAX_ACTIVE_MEMORIES = 100

const STORAGE_KEY = 'local:memory'

function normalize(text: string): string {
  return (text || '').trim().toLowerCase().replace(/\s+/g, ' ')
}

async function readAll(): Promise<MemoryItem[]> {
  return (await storage.getItemRaw<MemoryItem[]>(STORAGE_KEY)) || []
}

async function writeAll(items: MemoryItem[]): Promise<void> {
  await storage.setItemRaw(STORAGE_KEY, items)
}

// ============================================================================
// CRUD
// ============================================================================

async function getAll(): Promise<MemoryItem[]> {
  return readAll()
}

async function getActive(): Promise<MemoryItem[]> {
  const all = await readAll()
  return all
    .filter(m => m.status === 'active')
    .sort((a, b) => b.updated_at - a.updated_at)
}

function extractNgrams(text: string): Set<string> {
  const ngrams = new Set<string>()
  for (let len = 2; len <= 4; len++) {
    for (let i = 0; i <= text.length - len; i++) {
      ngrams.add(text.slice(i, i + len))
    }
  }
  return ngrams
}

/** 计算 context 与记忆的语义相关性。双向 n-gram 匹配 + 自缩放阈值 */
function calcRelevance(context: string, memory: MemoryItem): number {
  const memText = (memory.summary + ' ' + memory.content).toLowerCase()
  const ctx = context.toLowerCase()

  // 方向 1：context → 记忆全文。每个 context n-gram 是否出现在记忆中
  const ctxNgrams = extractNgrams(ctx)
  let hits1 = 0
  for (const ng of ctxNgrams) {
    if (memText.includes(ng)) hits1++
  }
  const score1 = ctxNgrams.size > 0 ? hits1 / Math.max(ctxNgrams.size * 0.6, 4) : 0

  // 方向 2：记忆摘要 → context。摘要更聚焦，反向匹配降低短消息劣势
  const memSummary = memory.summary.toLowerCase()
  const memNgrams = extractNgrams(memSummary)
  let hits2 = 0
  for (const ng of memNgrams) {
    if (ctx.includes(ng)) hits2++
  }
  const score2 = memNgrams.size > 0 ? hits2 / Math.max(memNgrams.size * 0.6, 4) : 0

  return Math.min(1, (score1 + score2) / 2)
}

async function getTop(k = 6, context?: string, debug = false): Promise<MemoryItem[]> {
  const active = await getActive()
  const now = Date.now()
  const scored = active.map(m => {
    const hoursSinceUpdate = (now - m.updated_at) / 3600000
    const recency = Math.max(0, 1 - hoursSinceUpdate / 336) // 两周内衰减到 0
    const relevance = context ? calcRelevance(context, m) : 0
    const impScore = m.importance * 1.5
    const relScore = relevance * 3
    return { item: m, importance: m.importance, recency, relevance, impScore, relScore, score: impScore + recency + relScore }
  })
  scored.sort((a, b) => b.score - a.score)

  if (debug) {
    const ctxPreview = context ? (context.length > 80 ? context.slice(0, 80) + '...' : context) : '(none)'
    console.group(`%c🔍 getTop 评分明细 (context: "${ctxPreview}")`, 'color: #f0c060')
    console.table(scored.map((s, i) => ({
      '#': i + 1,
      id: s.item.id.slice(0, 8),
      type: s.item.memory_type,
      summary: s.item.summary.length > 40 ? s.item.summary.slice(0, 40) + '...' : s.item.summary,
      imp: s.importance.toFixed(2),
      'imp*1.5': s.impScore.toFixed(2),
      rec: s.recency.toFixed(2),
      rel: s.relevance.toFixed(2),
      'rel*3': s.relScore.toFixed(2),
      total: s.score.toFixed(2),
      selected: i < k ? '⬤' : '',
    })))
    console.log(`入选 top ${k}:`, scored.slice(0, k).map(s => `[${s.item.memory_type}] ${s.item.summary.slice(0, 30)}`).join(', '))
    console.groupEnd()
  }

  return scored.slice(0, k).map(s => s.item)
}

async function upsert(incoming: Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[]): Promise<number> {
  if (!incoming.length) return 0

  const all = await readAll()
  const now = Date.now()
  let added = 0

  for (const item of incoming) {
    const normSummary = normalize(item.summary)
    const normContent = normalize(item.content)

    // 去重：同类型 + 归一化后完全匹配
    const duplicate = all.find(m =>
      m.status === 'active' &&
      m.memory_type === item.memory_type &&
      (normalize(m.summary) === normSummary || normalize(m.content) === normContent),
    )

    if (duplicate) {
      // 更新 importance + 时间戳
      duplicate.importance = Math.max(duplicate.importance, item.importance)
      duplicate.updated_at = now
      continue
    }

    // 决策/偏好/todo/约束：检查是否有被取代的旧条目
    if (['decision', 'preference', 'constraint', 'todo'].includes(item.memory_type)) {
      for (const old of all) {
        if (old.status !== 'active' || old.memory_type !== item.memory_type) continue
        const oldSummary = normalize(old.summary)
        if (oldSummary.includes(normSummary) || normSummary.includes(oldSummary)) {
          old.status = 'superseded'
          old.updated_at = now
        }
      }
    }

    // todo 类：检查是否已完成
    if (item.memory_type === 'todo') {
      const doneHints = ['完成', '做完', '搞定', '好了', 'done', 'finished']
      if (doneHints.some(h => normContent.includes(h))) {
        // 标记所有旧 todo 为 superseded
        for (const old of all) {
          if (old.status === 'active' && old.memory_type === 'todo') {
            old.status = 'superseded'
            old.updated_at = now
          }
        }
        continue // 不存这条完成提示本身
      }
    }

    all.push({
      id: nanoid(),
      memory_type: item.memory_type,
      summary: item.summary,
      content: item.content,
      importance: Math.max(0, Math.min(1, item.importance)),
      status: 'active',
      created_at: now,
      updated_at: now,
    })
    added++
  }

  await writeAll(all)

  // 上限控制：活跃记忆超过 MAX_ACTIVE_MEMORIES 时，重要性最低的标记 superseded
  const actives = all.filter(m => m.status === 'active')
  if (actives.length > MAX_ACTIVE_MEMORIES) {
    const sorted = [...actives].sort((a, b) => a.importance - b.importance)
    const toRemove = sorted.slice(0, actives.length - MAX_ACTIVE_MEMORIES)
    for (const m of toRemove) {
      m.status = 'superseded'
      m.updated_at = now
    }
    await writeAll(all)
    console.log(`[中期记忆] 上限控制: ${toRemove.length} 条低重要性记忆标记为 superseded (活跃 ${actives.length} → ${MAX_ACTIVE_MEMORIES})`)
  }

  return added
}

async function invalidate(id: string): Promise<{ found: boolean; id: string; summary?: string }> {
  const all = await readAll()
  // 支持前 8 位模糊匹配
  const target = all.find(m => m.id === id || m.id.startsWith(id))
  if (target && target.status === 'active') {
    target.status = 'superseded'
    target.updated_at = Date.now()
    await writeAll(all)
    console.log(`[中期记忆] ✓ 已废弃: [${target.memory_type}] ${target.summary} (${target.id.slice(0, 8)})`)
    return { found: true, id: target.id, summary: target.summary }
  }
  if (target && target.status === 'superseded') {
    console.warn(`[中期记忆] 该条目早已被废弃: ${target.summary} (${target.id.slice(0, 8)})`)
    return { found: true, id: target.id, summary: target.summary }
  }
  console.warn(`[中期记忆] ✗ 未找到匹配 ID: "${id}"`)
  return { found: false, id }
}

async function clearAll(): Promise<void> {
  await storage.setItemRaw(STORAGE_KEY, [])
}

// ============================================================================
// LLM 提取
// ============================================================================

interface ExtractionConfig {
  baseURL: string
  apiKey: string
  model: string
}

/**
 * 从一轮对话中提取记忆。
 * chatConfig 来自 chatProvider.chat(model) 的返回值。
 */
async function extractFromChat(
  userMessage: string,
  assistantMessage: string,
  config: ExtractionConfig,
): Promise<Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[]> {
  if (!userMessage.trim() || !assistantMessage.trim()) return []

  const exampleInput = `用户消息:\n${userMessage}\n\n蝉的回复:\n${assistantMessage}`

  // 后备提取：纯关键词匹配，LLM 调用失败时用
  function fallback(): Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[] {
    const combined = `${userMessage}\n${assistantMessage}`
    const results: Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[] = []

    if (/决定|约定|说好|以后|采用|确认/.test(combined)) {
      results.push({
        memory_type: 'decision',
        summary: assistantMessage.slice(0, 120) || userMessage.slice(0, 120),
        content: assistantMessage || userMessage,
        importance: 0.82,
      })
    }
    if (/喜欢|偏好|讨厌|不喜欢|更.*喜欢/.test(combined)) {
      results.push({
        memory_type: 'preference',
        summary: userMessage.slice(0, 120),
        content: userMessage,
        importance: 0.72,
      })
    }
    if (/不能|必须|限制|不可以|禁止|不要/.test(combined)) {
      results.push({
        memory_type: 'constraint',
        summary: (userMessage || assistantMessage).slice(0, 120),
        content: userMessage || assistantMessage,
        importance: 0.78,
      })
    }
    if (/待办|后续|下次|之后|todo|需要.*做/.test(combined)) {
      results.push({
        memory_type: 'todo',
        summary: userMessage.slice(0, 120),
        content: userMessage,
        importance: 0.68,
      })
    }

    return results
  }

  try {
    const result = await generateText({
      baseURL: config.baseURL,
      apiKey: config.apiKey,
      model: config.model,
      messages: [
        { role: 'system', content: EXTRACTION_PROMPT },
        { role: 'user', content: exampleInput },
      ],
      temperature: 0.1,
    })

    let content = result.text || '[]'

    // 清理 markdown 代码块
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (jsonMatch) content = jsonMatch[1]
    else content = content.replace(/```/g, '').trim()

    const data = JSON.parse(content)

    if (!Array.isArray(data)) return fallback()

    const cleaned: Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[] = []
    for (const item of data) {
      if (!item || typeof item !== 'object') continue
      const memory_type = (item.memory_type || '').toString().trim().toLowerCase()
      const summary = (item.summary || '').toString().trim()
      const content = (item.content || '').toString().trim()
      const importance = parseFloat(item.importance) || 0.5

      if (!VALID_TYPES.has(memory_type) || !summary || !content) continue
      cleaned.push({
        memory_type: memory_type as MemoryType,
        summary,
        content,
        importance: Math.max(0, Math.min(1, importance)),
      })
    }

    return cleaned.length ? cleaned : fallback()
  }
  catch (err) {
    console.warn('[中期记忆] LLM 提取失败，使用后备规则:', err)
    return fallback()
  }
}

/** 完整提取 + 存储流程。fire-and-forget，不抛异常。 */
async function extractAndStore(
  userMessage: string,
  assistantMessage: string,
  config: ExtractionConfig,
): Promise<number> {
  try {
    lastLLMConfig = config
    const items = await extractFromChat(userMessage, assistantMessage, config)
    return await storeItems(items)
  }
  catch (err) {
    console.error('[中期记忆] 提取失败:', err)
    return 0
  }
}

/** 批量提取：攒 N 轮对话一起发给 LLM。fire-and-forget。 */
async function extractAndStoreBatch(
  rounds: { userMessage: string; assistantMessage: string }[],
  config: ExtractionConfig,
): Promise<number> {
  const valid = rounds.filter(r => r.userMessage.trim() && r.assistantMessage.trim())
  if (valid.length === 0) return 0

  // 单轮直接走原逻辑
  if (valid.length === 1) {
    return extractAndStore(valid[0].userMessage, valid[0].assistantMessage, config)
  }

  try {
    lastLLMConfig = config

    // 格式化多轮对话
    const batchInput = valid
      .map((r, i) => `第${i + 1}轮\n用户消息:\n${r.userMessage}\n\n蝉的回复:\n${r.assistantMessage}`)
      .join('\n\n---\n\n')

    const result = await generateText({
      baseURL: config.baseURL,
      apiKey: config.apiKey,
      model: config.model,
      messages: [
        { role: 'system', content: EXTRACTION_PROMPT },
        { role: 'user', content: batchInput },
      ],
      temperature: 0.1,
    })

    let content = result.text || '[]'
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (jsonMatch) content = jsonMatch[1]
    else content = content.replace(/```/g, '').trim()

    const data = JSON.parse(content)
    if (!Array.isArray(data)) return 0

    const cleaned: Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[] = []
    for (const item of data) {
      if (!item || typeof item !== 'object') continue
      const memory_type = (item.memory_type || '').toString().trim().toLowerCase()
      const summary = (item.summary || '').toString().trim()
      const content = (item.content || '').toString().trim()
      const importance = parseFloat(item.importance) || 0.5
      if (!VALID_TYPES.has(memory_type) || !summary || !content) continue
      cleaned.push({
        memory_type: memory_type as MemoryType,
        summary,
        content,
        importance: Math.max(0, Math.min(1, importance)),
      })
    }

    return await storeItems(cleaned)
  }
  catch (err) {
    console.warn('[中期记忆] 批量提取失败，使用后备规则:', err)
    // 后备：每轮单独走 fallback 逻辑
    let total = 0
    for (const r of valid) {
      const items = await extractFromChat(r.userMessage, r.assistantMessage, config)
      total += await storeItems(items)
    }
    return total
  }
}

async function storeItems(items: Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[]): Promise<number> {
  if (items.length === 0) return 0
  const count = await upsert(items)
  if (count > 0) {
    console.log(`[中期记忆] 提取了 ${count} 条新记忆 (共 ${items.length} 条候选)`)
    for (const item of items) {
      console.log(`  [${item.memory_type}] ${item.summary}`)
    }
  }
  return count
}

// ============================================================================
// 记忆整理（Consolidation）—— 合并 / 择一保留 / 删除
//
// 手动调用（控制台 `window.memoryRepo.consolidate()`），不挂心跳。
// 按类型分组，>= MIN_GROUP_SIZE 的组送给 LLM，LLM 对每组可以做三件事：
//
//   1. 合并 — 多条同义 → 1-3 条新条目，旧条目标记 superseded
//   2. 择一保留 — 多条相似 → 保留最有代表性的那条，其余标记 superseded
//   3. 删除 — 过时/无长期价值的条目 → 标记 superseded，不产生新条目
//
//   supersede_ids 有值、merged 有值 → 合并
//   supersede_ids 有值、merged 为空 → 择一保留或删除（保留的不出现在 supersede_ids 里）
//
//   调用 `purgeSuperseded()` 物理清理已标记条目。
// ============================================================================

const MIN_GROUP_SIZE = 5 // 某类型条目少于此数不合并

let lastLLMConfig: ExtractionConfig | null = null

const CONSOLIDATION_PROMPT = `你是一个记忆整理器。用户给了你某一类型的所有记忆条目，你需要找出需要处理的条目组。对每组你可以做三件事之一：

合并 — 多条在说同一件事，合并成 1-3 条精炼记忆。merged 数组有内容，supersede_ids 列出被替换的旧条目。
择一保留 — 多条相似但不必融合，保留最有代表性的那条不动，其余放进 supersede_ids。merged 为空数组。
删除 — 条目过时、无长期价值、不会再被引用，直接放进 supersede_ids。merged 为空数组。

判定标准：
- 旧事实被新条目完全覆盖（如"在看第3集"→"在看第5集"）→ 删除旧的
- 一次性的琐碎闲聊内容，不会再次被提及 → 删除
- 已完成且无存档价值的待办 → 删除
- 多条本质上说同一件事 → 合并或择一保留
- 不同话题、不同事实 → 不要强行放在同一组

合并规则：
- 保留所有独特信息，不能丢细节
- summary 一句话（不超过 40 字），content 完整描述（不超过 150 字）
- 原始条目 content 超 150 字且含多个独立事实 → 拆分为多条
- importance 取被处理条目中最高的

不动规则：
- 和任何其他条目都不重复的，不要动它
- 没有任何需要处理的，返回 []

返回 JSON 数组（不要 markdown 代码块，直接返回裸 JSON）：

[{
  "supersede_ids": ["要标记为废弃的原始 id 列表"],
  "merged": [
    {"memory_type": "类型", "summary": "一句话", "content": "完整描述", "importance": 0.8}
  ]
}]`

interface ConsolidationGroup {
  supersede_ids: string[]
  merged: Omit<MemoryItem, 'id' | 'created_at' | 'updated_at' | 'status'>[]
}

/** 合并同类型记忆。返回被 supersede 的条目数。不抛异常。config 可选，默认用上次 extractAndStore 的配置。 */
async function consolidate(config?: ExtractionConfig): Promise<number> {
  const cfg = config || lastLLMConfig
  if (!cfg) {
    console.warn('[中期记忆] 合并失败: 没有可用的 LLM 配置。请先发一条消息。')
    return 0
  }
  try {
    const active = await getActive()
    if (active.length < MIN_GROUP_SIZE) {
      console.log(`[中期记忆] 活跃记忆仅 ${active.length} 条，无需合并`)
      return 0
    }

    // 按类型分组
    const byType: Record<string, MemoryItem[]> = {}
    for (const m of active) {
      (byType[m.memory_type] ||= []).push(m)
    }

    let totalSuperseded = 0

    for (const [type, group] of Object.entries(byType)) {
      if (group.length < MIN_GROUP_SIZE) continue

      console.log(`[中期记忆] 合并类型"${type}" (${group.length} 条)...`)

      // 组装 LLM 输入：每条记忆的 id + summary + content
      const entries = group.map(m =>
        `[id: ${m.id}] summary: ${m.summary}\ncontent: ${m.content}\nimportance: ${m.importance}`,
      ).join('\n\n')

      let result: ConsolidationGroup[]
      try {
        const response = await generateText({
          baseURL: cfg.baseURL,
          apiKey: cfg.apiKey,
          model: cfg.model,
          messages: [
            { role: 'system', content: CONSOLIDATION_PROMPT },
            { role: 'user', content: `类型: ${type}\n\n条目:\n${entries}` },
          ],
          temperature: 0.1,
        })

        let text = response.text || '[]'
        // 清理可能的 markdown 代码块
        const jsonMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/)
        if (jsonMatch) text = jsonMatch[1]
        else text = text.replace(/```/g, '').trim()

        result = JSON.parse(text)
        if (!Array.isArray(result)) result = []
      }
      catch (err) {
        console.warn(`[中期记忆] 合并"${type}"时 LLM 调用失败:`, err)
        continue
      }

      // 应用整理结果
      let mergedCount = 0
      let deletedCount = 0
      const all = await readAll()
      const now = Date.now()

      for (const cg of result) {
        if (!cg.supersede_ids?.length) continue

        // 标记原始条目为 superseded
        const supersedeSet = new Set(cg.supersede_ids)
        for (const m of all) {
          if (supersedeSet.has(m.id) && m.status === 'active') {
            m.status = 'superseded'
            m.updated_at = now
          }
        }

        // 有 merged → 合并模式，写入新条目；无 merged → 择一保留或纯删除
        if (cg.merged?.length) {
          for (const item of cg.merged) {
            if (!VALID_TYPES.has(item.memory_type) || !item.summary || !item.content) continue
            all.push({
              id: nanoid(),
              memory_type: item.memory_type as MemoryType,
              summary: item.summary,
              content: item.content,
              importance: Math.max(0, Math.min(1, item.importance || 0.5)),
              status: 'active',
              created_at: now,
              updated_at: now,
            })
            mergedCount++
          }
        }
        else {
          deletedCount += cg.supersede_ids.length
        }
      }

      if (mergedCount > 0 || deletedCount > 0) {
        await writeAll(all)
        totalSuperseded += result.reduce((sum, cg) => sum + (cg.supersede_ids?.length || 0), 0)
        const parts: string[] = []
        if (mergedCount > 0) parts.push(`${mergedCount} 条合并`)
        if (deletedCount > 0) parts.push(`${deletedCount} 条删除/择一`)
        console.log(`[中期记忆] 类型"${type}"整理完成: ${parts.join('，')}`)
      }
      else {
        console.log(`[中期记忆] 类型"${type}"无需整理`)
      }
    }

    if (totalSuperseded > 0) {
      console.log(`[中期记忆] 合并完成: 共精简 ${totalSuperseded} 条记忆`)
    }

    return totalSuperseded
  }
  catch (err) {
    console.error('[中期记忆] 合并失败:', err)
    return 0
  }
}

/** 预览将被 purgeSuperseded 物理删除的条目。console.table 输出。 */
async function previewPurge(): Promise<MemoryItem[]> {
  const all = await readAll()
  const superseded = all.filter(m => m.status === 'superseded')

  if (superseded.length === 0) {
    console.log('[中期记忆] 没有待清理的 superseded 条目')
  }
  else {
    console.group(`[中期记忆] 待清理: ${superseded.length} 条 superseded`)
    console.table(superseded.map(m => ({
      id: m.id.slice(0, 8),
      type: m.memory_type,
      summary: m.summary,
      importance: m.importance.toFixed(2),
      updated: new Date(m.updated_at).toLocaleString('zh-CN'),
    })))
    console.groupEnd()
  }

  return superseded
}

/** 物理删除所有 superseded 条目。只留 active。 */
async function purgeSuperseded(): Promise<{ before: number; after: number; removed: number }> {
  const all = await readAll()
  const before = all.length
  const kept = all.filter(m => m.status === 'active')
  const removed = before - kept.length
  if (removed > 0) {
    await writeAll(kept)
    console.log(`[中期记忆] 清理完成: ${before} 条 → ${kept.length} 条 (删除 ${removed} 条 superseded)`)
  } else {
    console.log('[中期记忆] 没有 superseded 条目需要清理')
  }
  return { before, after: kept.length, removed }
}

// ============================================================================
// 控制台调试
// ============================================================================

async function view(): Promise<void> {
  const active = await getActive()
  console.group('🧠 蝉的中期记忆')
  if (active.length === 0) {
    console.log('(空 — 还没有提取到任何记忆)')
  }
  else {
    console.table(active.map(m => ({
      id: m.id.slice(0, 8),
      type: m.memory_type,
      summary: m.summary,
      importance: m.importance.toFixed(2),
      updated: new Date(m.updated_at).toLocaleString('zh-CN'),
    })))
  }
  console.groupEnd()
}

async function stats(): Promise<void> {
  const all = await readAll()
  const active = all.filter(m => m.status === 'active')
  const byType: Record<string, number> = {}
  for (const m of active) {
    byType[m.memory_type] = (byType[m.memory_type] || 0) + 1
  }
  console.group('🧠 中期记忆统计')
  console.log(`活跃: ${active.length} / 总计: ${all.length}`)
  console.table(byType)
  console.groupEnd()
}

// ============================================================================
// 格式化注入（供 llm.ts 使用）
// ============================================================================

function formatMemorySection(memories: MemoryItem[]): string {
  if (!memories.length) return ''

  const lines: string[] = []
  for (let i = 0; i < memories.length; i++) {
    const m = memories[i]
    if (m.summary && m.content && m.summary !== m.content) {
      lines.push(`${i + 1}. [${m.memory_type}] ${m.summary}`)
      lines.push(`   具体: ${m.content}`)
    }
    else {
      lines.push(`${i + 1}. [${m.memory_type}] ${m.content || m.summary}`)
    }
  }

  return [
    '══════════════',
    '【以下是关于你和用户的长期记忆——与当前对话不同的持久信息。如果与当前对话矛盾，以当前对话为准。】',
    ...lines,
    '══════════════',
  ].join('\n')
}

// ============================================================================
// 公开 API
// ============================================================================

/** 蝉主动搜索自己的记忆库。返回按 relevance 排序的结果 */
async function search(query: string, limit = 5): Promise<MemoryItem[]> {
  const active = await getActive()
  if (!query || active.length === 0) return active.slice(0, limit)
  const scored = active.map(m => ({
    item: m,
    score: calcRelevance(query, m) * 3 + m.importance * 0.5,
  }))
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit).map(s => s.item)
}

/** M1 攒轮提取期间，chat.ts 每轮调用，确保 consolidate 等手动命令总有配置可用。 */
function setLLMConfig(config: ExtractionConfig): void {
  lastLLMConfig = config
}

export const memoryRepo = {
  getAll,
  getActive,
  getTop,
  search,
  upsert,
  invalidate,
  clearAll,
  consolidate,
  setLLMConfig,
  extractFromChat,
  extractAndStore,
  extractAndStoreBatch,
  formatMemorySection,
  previewPurge,
  purgeSuperseded,
  view,
  stats,
}

// 挂载到 window
if (typeof window !== 'undefined') {
  ;(window as any).memoryRepo = memoryRepo
}
