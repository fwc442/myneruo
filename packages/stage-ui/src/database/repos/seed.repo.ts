import type { ChatHistoryItem } from '../../types/chat'

import { nanoid } from 'nanoid'
import { useAiriCardStore } from '../../stores/modules/airi-card'
import { useChatSessionStore } from '../../stores/chat/session-store'

// mes_example Message type: `{{char}}: ...` | `{{user}}: ...`
type SeedMessage = `{{${'char' | 'user'}}}: ${string}`

// === Format conversion ===

/**
 * Parse raw txt conversation (球: ... / 蝉: ...) to Message[][].
 * Each blank-line-separated block becomes a turn.
 * Lines starting with （ or ( are treated as commentary and skipped.
 */
function parseTxt(txt: string): SeedMessage[][] {
  // Normalize Windows \r\n → \n so blank-line splitting works on all platforms
  const normalized = txt.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const blocks = normalized.split(/\n\n+/).filter(Boolean)
  const turns: SeedMessage[][] = []
  let currentTurn: SeedMessage[] = []

  for (const block of blocks) {
    const lines = block.split('\n').filter(l => l.trim())
    if (lines.length === 0) continue

    const firstLine = lines[0].trim()

    // Skip commentary blocks
    if (firstLine.startsWith('（') || firstLine.startsWith('('))
      continue

    // Detect speaker from first line
    const userMatch = firstLine.match(/^球[：:]\s*(.*)/)
    const charMatch = firstLine.match(/^蝉[：:]\s*(.*)/)

    if (userMatch) {
      if (currentTurn.length > 0) {
        turns.push(currentTurn)
        currentTurn = []
      }
      const content = userMatch[1] || lines.slice(1).join('\n').trim()
      currentTurn.push(`{{user}}: ${content}` as SeedMessage)
    }
    else if (charMatch) {
      if (currentTurn.length === 0) continue // orphan char line, skip
      const content = charMatch[1] || lines.slice(1).join('\n').trim()
      currentTurn.push(`{{char}}: ${content}` as SeedMessage)
    }
  }

  if (currentTurn.length > 0)
    turns.push(currentTurn)

  return turns
}

/** Convert Message[][] to ChatHistoryItem[] for injection into session. */
function toChatHistoryItems(messages: SeedMessage[][]): ChatHistoryItem[] {
  const now = Date.now()
  const items: ChatHistoryItem[] = []

  for (const turn of messages) {
    for (const line of turn) {
      if (typeof line !== 'string') continue

      if (line.startsWith('{{user}}:')) {
        items.push({
          role: 'user',
          content: line.slice('{{user}}: '.length),
          id: nanoid(),
          createdAt: now,
        } as ChatHistoryItem)
      }
      else if (line.startsWith('{{char}}:')) {
        items.push({
          role: 'assistant',
          content: line.slice('{{char}}: '.length),
          id: nanoid(),
          createdAt: now,
        } as ChatHistoryItem)
      }
    }
  }

  return items
}

/** Convert Message[][] to CCV3 mes_example string format. */
function messagesToMesExampleString(messages: SeedMessage[][]): string {
  return messages
    .map(turn => `<START>\n${turn.join('\n')}`)
    .join('\n')
}

// === File I/O ===

function downloadJsonFile(data: unknown, filename: string) {
  const json = JSON.stringify(data, null, 2)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

function pickFile(accept: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.style.display = 'none'
    document.body.appendChild(input)

    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }

    const cleanup = () => {
      window.removeEventListener('focus', onFocus)
      if (document.body.contains(input))
        document.body.removeChild(input)
    }

    input.onchange = () => {
      done(() => {
        cleanup()
        const file = input.files?.[0]
        if (!file) {
          reject(new Error('未选择文件'))
          return
        }
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = () => reject(new Error('读取文件失败'))
        reader.readAsText(file)
      })
    }

    let focusFired = false
    const onFocus = () => {
      if (focusFired) return
      focusFired = true
      // Longer delay to avoid racing with onchange on slow file dialogs
      setTimeout(() => {
        done(() => {
          cleanup()
          reject(new Error('已取消'))
        })
      }, 500)
    }
    window.addEventListener('focus', onFocus)

    // Safety timeout: 5 minutes, in case neither onchange nor focus fires
    setTimeout(() => {
      done(() => {
        cleanup()
        reject(new Error('文件选择超时'))
      })
    }, 300_000)

    input.click()
  })
}

/** Export current messageExample as JSON file download. */
function exportToFile() {
  const cardStore = useAiriCardStore()
  const messages = cardStore.activeCard?.messageExample ?? []
  downloadJsonFile(messages, 'seed-conversation.json')
  return messages.length
}

/** Open file picker, auto-detect format (JSON or txt), parse, update card's messageExample. */
async function importFromFile(): Promise<number> {
  const raw = await pickFile('.json,.txt')

  let messages: SeedMessage[][]

  // Try JSON first
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      // [{role: 'user', content: '...'}, ...] format
      if (parsed.length > 0 && typeof parsed[0] === 'object' && 'role' in parsed[0]) {
        messages = fromSimpleJson(parsed)
      }
      else {
        // Message[][] format
        messages = parsed as SeedMessage[][]
      }
    }
    else {
      throw new Error('not a valid seed JSON')
    }
  }
  catch {
    // Not JSON, parse as raw txt
    messages = parseTxt(raw)
  }

  if (messages.length === 0)
    throw new Error('种子对话包为空，未能解析出任何对话')

  const cardStore = useAiriCardStore()
  cardStore.updateMessageExample(messages)
  return messages.reduce((sum, turn) => sum + turn.length, 0)
}

/**
 * Convert simple JSON format: [{role: 'user', content: '...'}, ...]
 * to Message[][] (pairing adjacent user/assistant into turns).
 */
function fromSimpleJson(entries: { role: string, content: string }[]): SeedMessage[][] {
  const turns: SeedMessage[][] = []
  let current: SeedMessage[] = []

  for (const entry of entries) {
    if (entry.role === 'user') {
      if (current.length > 0) {
        turns.push(current)
        current = []
      }
      current.push(`{{user}}: ${entry.content}` as SeedMessage)
    }
    else if (entry.role === 'assistant') {
      current.push(`{{char}}: ${entry.content}` as SeedMessage)
    }
  }

  if (current.length > 0)
    turns.push(current)

  return turns
}

/** Import from JSON string (console use). */
function importFromJson(json: string): number {
  const parsed = JSON.parse(json)
  let messages: SeedMessage[][]

  if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object' && 'role' in parsed[0]) {
    messages = fromSimpleJson(parsed)
  }
  else {
    messages = parsed as SeedMessage[][]
  }

  const cardStore = useAiriCardStore()
  cardStore.updateMessageExample(messages)
  return messages.reduce((sum, turn) => sum + turn.length, 0)
}

/** Export current messageExample as JSON string (console use). */
function exportAsJson(): string {
  const cardStore = useAiriCardStore()
  const messages = cardStore.activeCard?.messageExample ?? []
  return JSON.stringify(messages, null, 2)
}

// === Injection ===

/** Reset current session and inject seed messages at the front of chat history. */
function inject() {
  const cardStore = useAiriCardStore()
  const messages = cardStore.activeCard?.messageExample

  if (!messages || messages.length === 0) {
    console.warn('[seedRepo] messageExample 为空，没有种子对话可注入。请先 importFromFile() 导入种子对话。')
    return
  }

  const seedItems = toChatHistoryItems(messages)
  const sessionStore = useChatSessionStore()
  sessionStore.injectSeedMessages(seedItems)
  console.log(`[seedRepo] 已注入 ${seedItems.length} 条种子消息到当前会话`)
}

/** Print seed messages to console without injecting. */
function preview() {
  const cardStore = useAiriCardStore()
  const messages = cardStore.activeCard?.messageExample

  if (!messages || messages.length === 0) {
    console.log('[seedRepo] messageExample 为空，当前没有种子对话。')
    return
  }

  const items = toChatHistoryItems(messages)
  console.group('[seedRepo] 种子对话预览')
  for (const item of items) {
    const prefix = item.role === 'user' ? '球' : '蝉'
    console.log(`${prefix}: ${item.content}`)
  }
  console.groupEnd()
  console.log(`共 ${items.length} 条消息，注入后将置于系统提示词之后、真实对话之前。`)
}

export const seedRepo = {
  parseTxt,
  toChatHistoryItems,
  messagesToMesExampleString,
  exportToFile,
  importFromFile,
  importFromJson,
  exportAsJson,
  inject,
  preview,
}

// Mount to window for console access
if (typeof window !== 'undefined') {
  ;(window as any).seedRepo = seedRepo
}
