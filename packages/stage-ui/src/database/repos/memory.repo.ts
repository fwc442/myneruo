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
 *   window.memoryRepo.consolidate() 手动触发合并整理（需先有消息往来，LLM 配置可用）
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

async function getTop(k = 6): Promise<MemoryItem[]> {
  const active = await getActive()
  // 按 importance + 时间加权排序
  const now = Date.now()
  const scored = active.map(m => {
    const hoursSinceUpdate = (now - m.updated_at) / 3600000
    const recency = Math.max(0, 1 - hoursSinceUpdate / 336) // 两周内衰减到 0
    return { item: m, score: m.importance * 2 + recency }
  })
  scored.sort((a, b) => b.score - a.score)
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
    // 保存 LLM 配置供手动 consolidate 使用
    lastLLMConfig = config

    const items = await extractFromChat(userMessage, assistantMessage, config)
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
  catch (err) {
    console.error('[中期记忆] 提取失败:', err)
    return 0
  }
}

// ============================================================================
// 记忆合并（Consolidation）
//
// 心跳持续运行 → 记忆不断提取 → 同类记忆碎片化（如数十条关于同一话题）。
// consolidate 把同类型的相似记忆压成几条精炼版本——不是删除，是整理。
//
// 流程：
//   1. 按类型分组
//   2. 类型条目 > MIN_GROUP_SIZE → 送给 LLM 识别可合并的簇
//   3. 每个簇 → 1-3 条合并记忆
//   4. 旧条目标记 superseded，合并后的新条目写入
// ============================================================================

const MIN_GROUP_SIZE = 5 // 某类型条目少于此数不合并

let lastLLMConfig: ExtractionConfig | null = null

const CONSOLIDATION_PROMPT = `你是一个记忆整理器。用户给了你某一类型的所有记忆条目，你需要找出其中"本质上在说同一件事"的条目组，把每组合并成 1-3 条精炼记忆。

规则：
- 只有真正说同一件事的才合并。不同话题、不同事实不要强行合并。
- 合并后的记忆要保留所有独特信息——不能丢细节。
- 每条合并记忆的 summary 是对内容的一句话概括，content 是完整描述。
- importance 取被合并条目中最高的那个。
- 如果一个条目和任何其他条目都不重复，就不要动它。
- 如果没有任何可合并的，返回 []。

返回 JSON 数组（不要 markdown 代码块包裹，直接返回裸 JSON）：

[{
  "supersede_ids": ["要被替换的原始 id 列表"],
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

      // 应用合并结果
      let mergedCount = 0
      const all = await readAll()
      const now = Date.now()

      for (const cg of result) {
        if (!cg.supersede_ids?.length || !cg.merged?.length) continue

        // 标记原始条目为 superseded（importance > 0.5 的受保护，不准删）
        const supersedeSet = new Set(cg.supersede_ids)
        for (const m of all) {
          if (supersedeSet.has(m.id) && m.status === 'active') {
            if (m.importance > 0.5) {
              console.log(`[中期记忆] 保护: "${m.summary}" importance=${m.importance.toFixed(2)} > 0.5，拒绝 supersede，保留 active`)
              continue
            }
            m.status = 'superseded'
            m.updated_at = now
          }
        }

        // 写入合并后的条目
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

      if (mergedCount > 0) {
        await writeAll(all)
        totalSuperseded += result.reduce((sum, cg) => sum + cg.supersede_ids.length, 0)
        console.log(`[中期记忆] 类型"${type}"合并完成: ${totalSuperseded} 条 → ${mergedCount} 条`)
      }
      else {
        console.log(`[中期记忆] 类型"${type}"无可合并的条目`)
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

// ============================================================================
// 遗忘（Prune）
//
// 清理长期未被引用的低重要性记忆。手动触发——不挂完整脉搏。
// 先用 prunePreview() 预览会被清理的条目，确认后再 prune()。
//
// 两档阈值：
//   importance < 0.2 且 3 天未更新 → superseded
//   importance < 0.35 且 7 天未更新 → superseded
//
// importance >= 0.35 的条目永远不会被 prune 清理。
// ============================================================================

async function prunePreview(): Promise<MemoryItem[]> {
  const all = await readAll()
  const now = Date.now()
  const candidates: MemoryItem[] = []

  for (const m of all) {
    if (m.status !== 'active') continue
    const daysSinceUpdate = (now - m.updated_at) / (1000 * 60 * 60 * 24)

    if (m.importance < 0.2 && daysSinceUpdate > 3) {
      candidates.push(m)
    }
    else if (m.importance < 0.35 && daysSinceUpdate > 7) {
      candidates.push(m)
    }
  }

  if (candidates.length === 0) {
    console.log('[中期记忆] prune 预览: 没有候选条目')
  }
  else {
    console.group(`[中期记忆] prune 预览: ${candidates.length} 条候选`)
    console.table(candidates.map(m => ({
      id: m.id.slice(0, 8),
      type: m.memory_type,
      summary: m.summary,
      importance: m.importance.toFixed(2),
      daysSinceUpdate: ((now - m.updated_at) / (1000 * 60 * 60 * 24)).toFixed(1),
      updated: new Date(m.updated_at).toLocaleString('zh-CN'),
    })))
    console.groupEnd()
  }

  return candidates
}

async function prune(): Promise<number> {
  const candidates = await prunePreview()
  if (candidates.length === 0) return 0

  const all = await readAll()
  const now = Date.now()
  const candidateIds = new Set(candidates.map(c => c.id))
  let pruned = 0

  for (const m of all) {
    if (candidateIds.has(m.id) && m.status === 'active') {
      m.status = 'superseded'
      m.updated_at = now
      pruned++
    }
  }

  if (pruned > 0) {
    await writeAll(all)
    console.log(`[中期记忆] prune: ${pruned} 条低重要性记忆已移除`)
  }
  return pruned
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

export const memoryRepo = {
  getAll,
  getActive,
  getTop,
  upsert,
  invalidate,
  clearAll,
  consolidate,
  extractFromChat,
  extractAndStore,
  formatMemorySection,
  prunePreview,
  prune,
  view,
  stats,
}

// 挂载到 window
if (typeof window !== 'undefined') {
  ;(window as any).memoryRepo = memoryRepo
}
