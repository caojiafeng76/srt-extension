import { lifetime, type CachedLine, type StoredLine } from './cache'

let connection: Promise<IDBDatabase> | undefined
function database() {
  return (connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('shuangmu-subtitles', 1)
    request.onupgradeneeded = () => {
      const lines = request.result.createObjectStore('lines', {
        keyPath: ['video', 'source', 'start'],
      })
      lines.createIndex('expires', 'expires')
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close()
        connection = undefined
      }
      db.onclose = () => {
        connection = undefined
      }
      resolve(db)
    }
    request.onerror = () => {
      connection = undefined
      reject(request.error)
    }
  }))
}

async function transaction(run: (store: IDBObjectStore) => void) {
  const db = await database()
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('lines', 'readwrite')
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error)
    const store = tx.objectStore('lines')
    const expired = store.index('expires').openKeyCursor(IDBKeyRange.upperBound(Date.now()))
    expired.onsuccess = () => {
      const cursor = expired.result
      if (cursor) {
        store.delete(cursor.primaryKey)
        cursor.continue()
      } else {
        try {
          run(store)
        } catch {
          tx.abort()
        }
      }
    }
  })
}

type Command =
  | { type: 'cacheRead'; id: string; source: string }
  | { type: 'cacheWrite'; id: string; source: string; lines: CachedLine[]; started: number }
  | { type: 'cacheClear'; id?: string }
  | { type: 'prune' }

// The clear barrier must survive service worker suspension, but never needs
// to outlive this browser session. No subtitle content goes in session storage.
async function execute(m: Command) {
  if (m.type === 'prune') return transaction(() => {})
  const session = chrome.storage.session
  const global = 'subtitleClear'
  const key = global + ':' + m.id
  if (m.type === 'cacheClear') {
    await session.set({ [m.id ? key : global]: Date.now() })
    await transaction((store) => {
      if (m.id) store.delete(IDBKeyRange.bound([m.id], [m.id, []]))
      else store.clear()
    })
    return {}
  }
  if (!m.source || typeof m.source !== 'string' || m.source.length > 1024) throw Error('read')
  const prefix = [m.id, m.source]
  if (m.type === 'cacheRead') {
    let rows: StoredLine[] = []
    await transaction((store) => {
      const request = store.getAll(IDBKeyRange.bound(prefix, [...prefix, []]))
      request.onsuccess = () => {
        rows = request.result
      }
    })
    return { lines: rows.filter((row) => row.expires > Date.now()) }
  }
  const cleared = await session.get([global, key])
  if (
    !Number.isFinite(m.started) ||
    m.started <= Math.max(Number(cleared[global] ?? 0), Number(cleared[key] ?? 0))
  )
    return {}
  const expires = Date.now() + lifetime
  await transaction((store) => {
    for (const { start, end, text, zh, cues } of m.lines) {
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end <= start ||
        typeof text !== 'string' ||
        typeof zh !== 'string' ||
        (!zh && text)
      )
        continue
      // An overlapping tab completing later must not renew the first write.
      const request = store.get([...prefix, start])
      request.onsuccess = () => {
        const old = request.result
        if (
          old?.expires > Date.now() &&
          old.end === end &&
          old.text === text &&
          JSON.stringify(old.cues) === JSON.stringify(cues)
        )
          return
        store.put({ video: m.id, source: m.source, start, end, text, zh, cues, expires })
      }
    }
  })
  return {}
}

let pending: Promise<unknown> = Promise.resolve()
export function cacheCommand(command: Command) {
  const result = pending.then(() => execute(command))
  pending = result.catch(() => {})
  return result
}
