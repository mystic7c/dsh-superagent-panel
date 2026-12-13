/** Capture mutable JSON state without replacing the objects held by in-flight callers on rollback.
 * @param {any} root @returns {() => void} */
export function captureRollback(root) {
  const seen = new Map()
  /** @param {any} value @returns {any} */
  function capture(value) {
    if (value === null || typeof value !== 'object') return { value }
    if (seen.has(value)) return seen.get(value)
    const snapshot = { value, fields: [], length: Array.isArray(value) ? value.length : undefined }
    seen.set(value, snapshot)
    snapshot.fields = Object.keys(value).map(key => [key, capture(value[key])])
    return snapshot
  }
  const snapshot = capture(root)
  return () => {
    const restored = new Set()
    /** @param {any} entry @returns {any} */
    function restore(entry) {
      if (!entry.fields || restored.has(entry)) return entry.value
      restored.add(entry)
      for (const key of Object.keys(entry.value)) delete entry.value[key]
      if (entry.length !== undefined) entry.value.length = entry.length
      for (const [key, child] of entry.fields) Object.defineProperty(entry.value, key,
        { value: restore(child), writable: true, configurable: true, enumerable: true })
      return entry.value
    }
    restore(snapshot)
  }
}
