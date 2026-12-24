import Papa from 'papaparse'
import * as XLSX from 'xlsx'
import { db, withSyncMeta } from '@/db'
import { unparseSafe } from '@/domain/csv'
import type { Product, ProductDraft, StockMode } from '@/db/types'
import { parseAmount, type Cents } from '@/domain/money'
import { normalizeBarcode, isValidBarcode } from '@/domain/barcode'
import { parseStockQuantity, stockModeOf } from '@/domain/stock'
import { roundStock } from '@/domain/weight'
import { queueEntity } from '@/sync/outbox'

export interface ImportResult {
  created: number
  updated: number
  skipped: number
  errors: { row: number; barcode: string; reason: string }[]
  /** Barcodes seen more than once in the file. */
  duplicates: string[]
}

const COLUMN_ALIASES: Record<keyof ProductDraft | 'barcodes' | 'details' | 'barcode', string[]> = {
  barcode: ['barcode', 'ean', 'ean13', 'upc', 'upca', 'code', 'sku', 'item code'],
  barcodes: ['barcodes', 'additional barcodes', 'alias barcodes', 'other barcodes'],
  name: ['name', 'item', 'product', 'description', 'item name'],
  details: ['details', 'product details', 'description', 'notes', 'item details'],
  price: ['price', 'amount', 'unit price', 'selling price', 'rate'],
  cost: ['cost', 'cost price', 'unit cost', 'buy price', 'purchase price', 'what we paid'],
  stockQty: ['stock', 'qty', 'quantity', 'stock qty', 'on hand', 'count'],
  lowStockThreshold: ['low stock', 'lowstock', 'reorder', 'min', 'threshold'],
  category: ['category', 'cat', 'group', 'department', 'section'],
  stockMode: ['stock mode', 'stockmode', 'stock type', 'sold by', 'tracking'],
}

function parseStockMode(raw: unknown): StockMode | null | 'invalid' {
  const text = String(raw ?? '').trim().toLowerCase()
  if (text === '') return null
  if (['weight', 'weighed', 'kg', 'kgs', 'kilogram', 'kilograms', 'per kg'].includes(text)) {
    return 'weight'
  }
  if (['unit', 'units', 'piece', 'pieces', 'each', 'whole'].includes(text)) {
    return 'unit'
  }
  return 'invalid'
}

/** Accept the obvious header spellings so most files work with no mapping UI. */
function mapHeaders(fields: string[]): Record<string, string> {
  const map: Record<string, string> = {}
  for (const raw of fields) {
    const normalized = String(raw).toLowerCase().replace(/[_\s]+/g, ' ').trim()
    for (const [key, aliases] of Object.entries(COLUMN_ALIASES)) {
      // First column wins: a file with both "name" and "description" must keep
      // the name column as the name and use the description for details, not
      // let the later column overwrite the earlier one.
      if (map[key]) continue
      if (aliases.some((a) => a.replace(/[_\s]+/g, ' ') === normalized)) {
        map[key] = raw
        break
      }
    }
  }
  return map
}

function rowsToDrafts(rows: Record<string, unknown>[]): {
  drafts: ProductDraft[]
  errors: ImportResult['errors']
  duplicates: string[]
} {
  const first = rows[0] ?? {}
  const headerMap = mapHeaders(Object.keys(first))
  const errors: ImportResult['errors'] = []
  const drafts: ProductDraft[] = []
  const seen = new Map<string, number>()
  const seenDuplicates = new Set<string>()

  rows.forEach((row, i) => {
    const rowNo = i + 2 // +1 for the header, +1 for 1-based
    const get = (key: keyof ProductDraft): unknown =>
      headerMap[key] ? row[headerMap[key]] : (row[key as string] ?? undefined)

    const barcode = normalizeBarcode(String(get('barcode') ?? ''))
    if (!barcode || !isValidBarcode(barcode)) {
      errors.push({ row: rowNo, barcode, reason: 'missing or invalid barcode' })
      return
    }

    // Additional barcodes from a "barcodes" column, semicolon or comma separated.
    // Our own export writes the primary barcode into this column as well, and a
    // natural file often repeats it, so that is normal rather than a duplicate.
    const extraRaw = headerMap['barcodes'] ? String(get('barcodes') ?? '') : ''
    const extraBarcodes: string[] = []
    for (const part of extraRaw.split(/[;,]/)) {
      const bc = normalizeBarcode(part.trim())
      if (!bc || !isValidBarcode(bc)) continue
      if (bc === barcode || extraBarcodes.includes(bc)) continue
      extraBarcodes.push(bc)
    }

    const name = String(get('name') ?? '').trim()
    if (!name) {
      errors.push({ row: rowNo, barcode, reason: 'missing name' })
      return
    }

    const price = parseAmount(String(get('price') ?? ''))
    if (price === null) {
      errors.push({ row: rowNo, barcode, reason: `bad price "${String(get('price') ?? '')}"` })
      return
    }

    const stockMode = parseStockMode(get('stockMode'))
    if (stockMode === 'invalid') {
      errors.push({
        row: rowNo,
        barcode,
        reason: `bad stock type "${String(get('stockMode') ?? '')}"`,
      })
      return
    }
    const trackingMode: StockMode = stockMode ?? 'unit'

    // `null` records that the file says nothing about stock. A missing column
    // must not be read as "set the stock to zero": re-importing a price list
    // would otherwise wipe every product's stock. A malformed figure is skipped
    // for the same reason — a typo must not silently zero the shelf either.
    const stockRaw = get('stockQty')
    const stockText =
      stockRaw === undefined || stockRaw === null ? '' : String(stockRaw).trim()
    let stockQty: number | null = null
    if (stockText !== '') {
      const parsed = parseStockQuantity(
        trackingMode === 'unit' ? stockText.replace(/,/g, '') : stockText,
        trackingMode,
      )
      if (parsed === null) {
        errors.push({ row: rowNo, barcode, reason: `bad stock "${stockText}"` })
        return
      }
      stockQty = parsed
    }
    const thresholdRaw = get('lowStockThreshold')
    const thresholdText =
      thresholdRaw === undefined || thresholdRaw === null
        ? ''
        : String(thresholdRaw).trim()
    const parsedThreshold =
      thresholdText === '' ? null : parseStockQuantity(thresholdText, trackingMode)

    let cost: Cents | null = null
    if (headerMap['cost']) {
      const raw = String(get('cost') ?? '')
      const parsed = parseAmount(raw)
      if (parsed === null) {
        errors.push({ row: rowNo, barcode, reason: `bad cost "${raw}"` })
        return
      }
      cost = parsed
    }

    // Claim the barcodes only once the row is known to be good. Registering
    // before validation meant a row skipped for a bad price still reserved its
    // barcode, so a later valid row with the same code was called a duplicate.
    const claimed = [barcode, ...extraBarcodes]
    const clash = claimed.find((bc) => seen.has(bc))
    if (clash) {
      seenDuplicates.add(clash)
      errors.push({ row: rowNo, barcode: clash, reason: `duplicate of row ${seen.get(clash)}` })
      return
    }
    for (const bc of claimed) seen.set(bc, rowNo)

    drafts.push({
      barcode,
      barcodes: extraBarcodes.length > 0 ? [barcode, ...extraBarcodes] : [barcode],
      name,
      details: headerMap['details'] ? String(get('details') ?? '').trim() || undefined : undefined,
      price,
      cost,
      stockQty,
      lowStockThreshold:
        thresholdText === '' ? null : Math.max(0, parsedThreshold ?? 0),
      category: String(get('category') ?? '').trim() || 'Uncategorised',
      stockMode,
    })
  })

  return { drafts, errors, duplicates: [...seenDuplicates] }
}

/** Read a .csv, .xlsx, or .xls file into raw row objects. */
export async function readTabularFile(file: File): Promise<Record<string, unknown>[]> {
  const name = file.name.toLowerCase()
  const buffer = await file.arrayBuffer()

  if (name.endsWith('.csv') || name.endsWith('.txt')) {
    const text = new TextDecoder('utf-8').decode(buffer)
    const parsed = Papa.parse<Record<string, unknown>>(text, {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (h) => h.trim(),
    })
    if (parsed.errors.length) {
      // Non-fatal: report but continue with whatever parsed.
      console.warn('CSV parse warnings', parsed.errors)
    }
    return parsed.data
  }

  const wb = XLSX.read(buffer, { type: 'array' })
  const sheet = wb.Sheets[wb.SheetNames[0]!]
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })
}

/**
 * Import products.
 *
 * Existing barcodes are updated rather than duplicated, and a re-import with a
 * stock number is recorded as an `import` movement so the ledger explains the
 * change. Overwriting stock silently would make the movement history useless.
 */
export async function importProducts(file: File): Promise<ImportResult> {
  const rows = await readTabularFile(file)
  const { drafts, errors, duplicates } = rowsToDrafts(rows)

  const result: ImportResult = {
    created: 0,
    updated: 0,
    skipped: errors.length,
    errors,
    duplicates,
  }

  await db.transaction('rw', db.products, db.stockMovements, db.outbox, async () => {
    for (const draft of drafts) {
      const existing = await db.products.where('barcode').equals(draft.barcode).first()

      if (!existing) {
        const openingStock = draft.stockQty ?? 0
        const product = withSyncMeta(undefined, {
          ...draft,
          stockQty: openingStock,
          cost: draft.cost ?? draft.price,
          lowStockThreshold: draft.lowStockThreshold ?? 0,
          stockMode: draft.stockMode ?? 'unit',
          active: true,
        }) as Product
        await db.products.put(product)
        await queueEntity('products', product.id, 'upsert', product)

        if (openingStock !== 0) {
          const movement = withSyncMeta(undefined, {
            productId: product.id,
            delta: openingStock,
            reason: 'import' as const,
            refId: null,
            note: `Opening stock from ${file.name}`,
          })
          await db.stockMovements.put(movement)
          await queueEntity('stock_movements', movement.id, 'upsert', movement)
        }
        result.created++
        continue
      }

      // Update price and name. Stock moves only when the file states a figure.
      const stockChanged =
        draft.stockQty !== null && draft.stockQty !== existing.stockQty
      const newStock = draft.stockQty ?? existing.stockQty
      const updated = withSyncMeta(existing, {
        ...existing,
        barcodes: draft.barcodes ?? [draft.barcode],
        name: draft.name,
        details: draft.details ?? existing.details,
        price: draft.price,
        cost: draft.cost ?? existing.cost ?? draft.price,
        category: draft.category || existing.category,
        lowStockThreshold: draft.lowStockThreshold ?? existing.lowStockThreshold,
        stockQty: newStock,
        stockMode: draft.stockMode ?? stockModeOf(existing),
        active: true,
      }) as Product
      await db.products.put(updated)
      await queueEntity('products', existing.id, 'upsert', updated)

      if (stockChanged) {
        const movement = withSyncMeta(undefined, {
          productId: existing.id,
          delta: roundStock(newStock - existing.stockQty),
          reason: 'import' as const,
          refId: null,
          note: `Reconciled from ${file.name}`,
        })
        await db.stockMovements.put(movement)
        await queueEntity('stock_movements', movement.id, 'upsert', movement)
      }
      result.updated++
    }
  })

  return result
}

/** CSV of the current catalog, for round-tripping through Excel. */
export async function exportProductsCsv(): Promise<Blob> {
  const products = await db.products.orderBy('name').toArray()
  const rows = products.map((p) => ({
    barcode: p.barcode,
    barcodes: (p.barcodes ?? [p.barcode]).filter(Boolean).join('; '),
    name: p.name,
    details: p.details ?? '',
    price: (p.price / 100).toFixed(2),
    cost: ((p.cost ?? p.price) / 100).toFixed(2),
    stockQty: p.stockQty,
    lowStockThreshold: p.lowStockThreshold,
    category: p.category,
    stockMode: stockModeOf(p),
  }))
  return new Blob([unparseSafe(rows)], { type: 'text/csv;charset=utf-8' })
}

/** Trigger a browser download without a server round-trip. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revoke on the next tick so Safari has time to start the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}