/**
 * Barcode normalisation.
 *
 * Scanners differ in what they emit: some pad EAN-13 to 14 digits, some return
 * UPC-A as 12 digits where the leading zero was stripped, and the same physical
 * label can come back with a leading or trailing space. If we store codes
 * exactly as received, the same product ends up in the catalog two or three
 * times and the scanner "loses" products it already knows.
 *
 * The rules below are deliberately conservative: we only strip whitespace and
 * normalise known UPC/EAN padding, never re-encode or checksum-guess.
 */

/** Formats the native BarcodeDetector API can read. */
export const DETECTOR_FORMATS = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'code_93',
  'itf',
  'codabar',
  'qr_code',
  'data_matrix',
] as const

/** Retail line labels, tried first. Far fewer false positives than QR. */
export const RETAIL_FORMATS = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'itf',
] as const

/**
 * Canonical form: 13-digit EAN codes that merely pad a UPC-A drop the padding
 * zero, so the same product scanned on hardware that reports 12 digits and on
 * hardware that reports 13 stores under one key.
 */
export function normalizeBarcode(raw: string): string {
  const code = raw.trim().replace(/\s+/g, '')
  if (/^\d{13}$/.test(code) && code.startsWith('0')) return code.slice(1)
  return code
}

/**
 * Every spelling of a barcode worth trying when looking a product up.
 *
 * Storage keeps the canonical form, but a catalog imported with 13-digit codes
 * and a scanner reporting 12 must still meet. Order matters: exact match first.
 */
export function barcodeVariants(raw: string): string[] {
  const code = normalizeBarcode(raw)
  if (!code) return []
  const variants = [code]
  if (/^\d{12}$/.test(code)) variants.push(`0${code}`)
  return variants
}

export function isValidBarcode(code: string): boolean {
  if (code.length < 4 || code.length > 64) return false
  // Alphanumeric covers Code128/Code39 payloads and QR text.
  return /^[0-9A-Za-z\-.$/+%]+$/.test(code)
}

/**
 * Clean a product's barcode list for saving.
 *
 * Blank rows are ignored because items sold manually or by weight may have no
 * barcode at all. Any non-blank code still has to look like a barcode.
 */
export function validateProductBarcodes(raw: readonly string[]): {
  barcodes: string[]
  valid: boolean
} {
  const barcodes = [...new Set(raw.map(normalizeBarcode).filter(Boolean))]
  return { barcodes, valid: barcodes.every(isValidBarcode) }
}

/**
 * GS1 modulo-10 check digit for a payload (everything except the check digit).
 * Works from the right, so it covers EAN-8, UPC-A, EAN-13 and GTIN-14.
 */
export function gtinCheckDigit(payload: string): number | null {
  if (!/^\d+$/.test(payload)) return null
  let sum = 0
  let weight = 3
  for (let i = payload.length - 1; i >= 0; i--) {
    sum += (payload.charCodeAt(i) - 48) * weight
    weight = weight === 3 ? 1 : 3
  }
  return (10 - (sum % 10)) % 10
}

export function isValidGtin(code: string): boolean {
  if (!/^(?:\d{8}|\d{12}|\d{13}|\d{14})$/.test(code)) return false
  const check = code.charCodeAt(code.length - 1) - 48
  return gtinCheckDigit(code.slice(0, -1)) === check
}

/** EAN-13 check digit. Returns null when the code is not 13 digits. */
export function ean13CheckDigit(first12: string): number | null {
  if (!/^\d{12}$/.test(first12)) return null
  return gtinCheckDigit(first12)
}

export function isValidEan13(code: string): boolean {
  return /^\d{13}$/.test(code) && isValidGtin(code)
}

/** Expand an 8-digit UPC-E code to its 12-digit UPC-A equivalent. */
export function expandUpcE(code: string): string | null {
  if (!/^\d{8}$/.test(code)) return null
  const numberSystem = code[0]
  if (numberSystem !== '0' && numberSystem !== '1') return null
  const d1 = code[1]!
  const d2 = code[2]!
  const d3 = code[3]!
  const d4 = code[4]!
  const d5 = code[5]!
  const d6 = code[6]!
  let body: string
  if (d6 === '0' || d6 === '1' || d6 === '2') {
    body = `${d1}${d2}${d6}0000${d3}${d4}${d5}`
  } else if (d6 === '3') {
    body = `${d1}${d2}${d3}00000${d4}${d5}`
  } else if (d6 === '4') {
    body = `${d1}${d2}${d3}${d4}00000${d5}`
  } else {
    body = `${d1}${d2}${d3}${d4}${d5}0000${d6}`
  }
  return `${numberSystem}${body}`
}

export function isValidUpcE(code: string): boolean {
  if (!/^\d{8}$/.test(code)) return false
  const body = expandUpcE(code)
  if (!body) return false
  return isValidGtin(body + code[7])
}

/**
 * Is a decoder's result a plausible retail barcode?
 *
 * Cameras occasionally invent one-off reads from blur, glare or a partial
 * barcode. Before a scan goes to the cart or the barcode field it must pass the
 * format's own rules — check digits for EAN/UPC, valid alphabet for Code39/128
 * — so a single noisy frame cannot become a random product code.
 */
export function isPlausibleScan(raw: string, format: string): boolean {
  const text = raw.trim()
  if (!text) return false
  const code = normalizeBarcode(text)
  if (!isValidBarcode(code)) return false

  const kind = format.toLowerCase().replace(/[-_\s]/g, '')
  switch (kind) {
    case 'ean13':
      return /^\d{13}$/.test(text) && isValidGtin(text)
    case 'ean8':
      return /^\d{8}$/.test(text) && isValidGtin(text)
    case 'upca':
      return /^\d{12}$/.test(text) && isValidGtin(text)
    case 'upce':
      // Some decoders expand UPC-E to its 12-digit UPC-A equivalent while
      // still reporting the UPC-E format.
      return (
        isValidUpcE(text) || (/^\d{12}$/.test(text) && isValidGtin(text))
      )
    case 'itf': {
      if (!/^\d{6,14}$/.test(text) || text.length % 2 !== 0) return false
      return (
        gtinCheckDigit(text.slice(0, -1)) ===
        text.charCodeAt(text.length - 1) - 48
      )
    }
    case 'code39':
      return code.length >= 4 && /^[0-9A-Z\-.$/+% ]+$/.test(text)
    case 'code128':
    case 'code93':
      return code.length >= 4
    case 'codabar':
      return code.length >= 4 && /^[0-9A-D\-.$/+:]+$/.test(text)
    case 'none':
      return false
    default:
      return true
  }
}

/**
 * How many characters a human must type before the scan is considered
 * unambiguous. Only used to decide whether to show a "did you mean" hint.
 */
export function isPrefixOf(typed: string, candidate: string): boolean {
  return candidate.startsWith(typed)
}