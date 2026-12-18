/**
 * UUID v4 generator with a fallback for older mobile browsers.
 *
 * `crypto.randomUUID` is only available in secure contexts and arrived in
 * Chrome 92. Android phones that are behind on browser updates (or a phone
 * opened over a plain-HTTP LAN address) have `crypto.getRandomValues` but not
 * `randomUUID`; calling it during a sale used to abort the save. The fallback
 * builds the same version/variant bits from getRandomValues, so records keep
 * using standard UUIDs everywhere.
 */
export function newId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    try {
      return globalThis.crypto.randomUUID()
    } catch {
      // Fall through to getRandomValues below.
    }
  }

  const bytes = new Uint8Array(16)
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
