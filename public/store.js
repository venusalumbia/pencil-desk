// Each edit is durable on this device before synchronization with the Mac.
const cache = new Promise((resolve, reject) => {
  const r = indexedDB.open('pencil-desk-v1', 1)
  r.onupgradeneeded = () => r.result.createObjectStore('records')
  r.onsuccess = () => resolve(r.result)
  r.onerror = () => reject(r.error)
})
export async function read(key) {
  const db = await cache
  return new Promise((resolve, reject) => {
    const r = db.transaction('records').objectStore('records').get(key)
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
}
export async function write(key, value) {
  const db = await cache
  return new Promise((resolve, reject) => {
    const tx = db.transaction('records', 'readwrite')
    tx.objectStore('records').put(value, key)
    tx.oncomplete = resolve
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}
export async function entries(prefix) {
  const db = await cache
  return new Promise((resolve, reject) => {
    const r = db
        .transaction('records')
        .objectStore('records')
        .openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff')),
      all = []
    r.onsuccess = () => {
      const c = r.result
      if (c) {
        all.push([c.key.slice(prefix.length), c.value])
        c.continue()
      } else resolve(all)
    }
    r.onerror = () => reject(r.error)
  })
}
