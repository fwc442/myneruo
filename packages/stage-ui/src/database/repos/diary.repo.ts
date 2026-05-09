import { storage } from '../storage'

export interface DiaryEntry {
  id: string
  content: string
  createdAt: number
}

const STORAGE_KEY = 'local:diary'
const BACKUP_KEY = 'airi-diary-backup'

function readBackup(): DiaryEntry[] {
  try {
    const raw = localStorage.getItem(BACKUP_KEY)
    return raw ? JSON.parse(raw) : []
  }
  catch {
    return []
  }
}

function writeBackup(entries: DiaryEntry[]) {
  try {
    localStorage.setItem(BACKUP_KEY, JSON.stringify(entries))
  }
  catch { /* localStorage full, silently skip */ }
}

/** 触发浏览器下载 diary.json */
function downloadJsonFile(entries: DiaryEntry[]) {
  const json = JSON.stringify(entries, null, 2)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = 'diary.json'
  a.click()
  URL.revokeObjectURL(url)
}

/** 直接用原生 IndexedDB API 写入，绕过 unstorage 缓存层 */
function rawIndexedDbWrite(entries: DiaryEntry[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('keyval-store')
    req.onerror = () => reject(new Error('无法打开 IndexedDB'))
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('keyval', 'readwrite')
      const store = tx.objectStore('keyval')
      // unstorage mount prefix + key: 'airi-local:diary'
      store.put(entries, 'airi-local:diary')
      tx.oncomplete = () => {
        db.close()
        resolve()
      }
      tx.onerror = () => {
        db.close()
        reject(new Error('IndexedDB 写入失败'))
      }
    }
  })
}

/** 弹出文件选择框，读取 JSON 文件返回内容 */
function pickJsonFile(): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.style.display = 'none'
    document.body.appendChild(input)

    let changed = false

    input.onchange = () => {
      changed = true
      window.removeEventListener('focus', onFocus)
      const file = input.files?.[0]
      document.body.removeChild(input)
      if (!file) return reject(new Error('未选择文件'))
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as string)
      reader.onerror = () => reject(new Error('读取文件失败'))
      reader.readAsText(file)
    }

    // 用 focus 检测取消：对话框关闭后 window 重新获得焦点，
    // 如果 onchange 没触发，说明用户取消了
    const onFocus = () => {
      setTimeout(() => {
        if (!changed) {
          document.body.removeChild(input)
          window.removeEventListener('focus', onFocus)
          reject(new Error('已取消'))
        }
      }, 300)
    }
    window.addEventListener('focus', onFocus)

    input.click()
  })
}

export const diaryRepo = {
  async getAll(): Promise<DiaryEntry[]> {
    let entries = await storage.getItemRaw<DiaryEntry[]>(STORAGE_KEY) || []

    // IndexedDB 被意外清空时，从 localStorage 恢复
    if (entries.length === 0) {
      const backup = readBackup()
      if (backup.length > 0) {
        await storage.setItemRaw(STORAGE_KEY, backup)
        console.warn(`[diary] 从备份恢复了 ${backup.length} 条日记`)
        entries = backup
      }
    }

    return entries
  },

  async add(entry: DiaryEntry): Promise<void> {
    const all = await this.getAll()
    all.push(entry)
    await storage.setItemRaw(STORAGE_KEY, all)
    writeBackup(all)
  },

  /** 返回最近 N 条日记（最新的在前），备以后读取用 */
  async getRecent(limit: number): Promise<DiaryEntry[]> {
    const all = await this.getAll()
    return all.slice(-limit).reverse()
  },

  /** 下载 diary.json 文件到电脑 */
  async exportToFile() {
    const entries = await this.getAll()
    downloadJsonFile(entries)
    return entries.length
  },

  /** 从 JSON 文件导入日记（覆盖现有数据） */
  async importFromFile(): Promise<number> {
    const json = await pickJsonFile()
    const parsed = JSON.parse(json) as DiaryEntry[]
    await rawIndexedDbWrite(parsed)
    await storage.setItemRaw(STORAGE_KEY, parsed)
    writeBackup(parsed)
    window.dispatchEvent(new CustomEvent('diary:reload'))
    console.log(`[diary] 导入了 ${parsed.length} 条`)
    return parsed.length
  },

  /** 从 JSON 字符串导入日记，调试台用 */
  async importFromJson(json: string): Promise<number> {
    const parsed = JSON.parse(json) as DiaryEntry[]
    await rawIndexedDbWrite(parsed)
    await storage.setItemRaw(STORAGE_KEY, parsed)
    writeBackup(parsed)
    window.dispatchEvent(new CustomEvent('diary:reload'))
    console.log(`[diary] 导入了 ${parsed.length} 条`)
    return parsed.length
  },

  /** 导出为 JSON 字符串，调试台用 */
  async exportAsJson(): Promise<string> {
    const entries = await this.getAll()
    return JSON.stringify(entries, null, 2)
  },
}

// 挂到 window，控制台直接调用 diaryRepo.xxxx()
if (typeof window !== 'undefined') {
  ;(window as any).diaryRepo = diaryRepo
}
