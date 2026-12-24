import { useRef, useState } from 'react'
import { db, withSyncMeta } from '@/db'
import type { Product, StockMode, StockMovement } from '@/db/types'
import { formatMaluti, parseAmount } from '@/domain/money'
import { parseStockQuantity } from '@/domain/stock'
import { normalizeBarcode, validateProductBarcodes } from '@/domain/barcode'
import { queueEntity } from '@/sync/outbox'
import { BarcodeScanSheet } from '@/features/scanner/BarcodeScanSheet'
import { Portal } from '@/ui/Portal'

interface Props {
  product: Product | null
  onClose: () => void
}

export function ProductEditor({ product, onClose }: Props) {
  const [barcodes, setBarcodes] = useState<string[]>(() => {
    if (!product) return ['']
    if (product.barcodes && product.barcodes.length > 0) return product.barcodes
    return product.barcode ? [product.barcode] : ['']
  })
  const [name, setName] = useState(product?.name ?? '')
  const [details, setDetails] = useState(product?.details ?? '')
  const [price, setPrice] = useState(product ? String(product.price / 100) : '')
  const [cost, setCost] = useState(
    product ? String((product.cost ?? product.price) / 100) : '',
  )
  const [stockMode, setStockMode] = useState<StockMode>(product?.stockMode ?? 'unit')
  const [stock, setStock] = useState(product ? String(product.stockQty) : '0')
  const [threshold, setThreshold] = useState(
    product ? String(product.lowStockThreshold) : '0',
  )
  const [category, setCategory] = useState(product?.category ?? '')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [scanOpen, setScanOpen] = useState(false)
  const nameRef = useRef<HTMLInputElement | null>(null)

  const weightStock = stockMode === 'weight'
  const parsedPrice = parseAmount(price)
  const parsedCost = parseAmount(cost)
  const profit = parsedPrice !== null && parsedCost !== null ? parsedPrice - parsedCost : null
  const parsedStock = stock.trim() === '' ? 0 : parseStockQuantity(stock, stockMode)
  const parsedThreshold =
    threshold.trim() === '' ? 0 : parseStockQuantity(threshold, stockMode)
  const stockValid = parsedStock !== null
  const thresholdValid = parsedThreshold !== null && parsedThreshold >= 0
  const parsedBarcodes = validateProductBarcodes(barcodes)
  const allValid =
    name.trim().length > 0 &&
    parsedPrice !== null &&
    stockValid &&
    thresholdValid &&
    parsedBarcodes.valid

  const addBarcode = () => {
    const next = [...barcodes, '']
    setBarcodes(next)
    setError(null)
  }

  const removeBarcode = (index: number) => {
    if (barcodes.length <= 1) {
      setError('Clear the barcode field to save without one')
      return
    }
    setBarcodes(barcodes.filter((_, i) => i !== index))
    setError(null)
  }

  const setBarcodeAt = (index: number, value: string) => {
    const next = [...barcodes]
    next[index] = value
    setBarcodes(next)
    setError(null)
  }

  const save = async () => {
    if (!allValid || parsedPrice === null || parsedStock === null) return
    setBusy(true)
    setError(null)
    try {
      await db.transaction('rw', db.products, db.stockMovements, db.outbox, async () => {
        const normalized = validateProductBarcodes(barcodes).barcodes

        const clash =
          normalized.length > 0
            ? await db.products.where('barcodes').anyOf(...normalized).first()
            : undefined
        if (clash && clash.id !== product?.id) {
          throw new Error('That barcode is already used by another item')
        }

        if (product) {
          const newStock = parsedStock
          const stockChanged = newStock !== product.stockQty
          const updated = withSyncMeta(product, {
            ...product,
            barcode: normalized[0] ?? '',
            barcodes: normalized,
            name: name.trim(),
            details: details.trim() || undefined,
            price: parsedPrice,
            cost: parsedCost ?? parsedPrice,
            lowStockThreshold: Math.max(0, parsedThreshold ?? 0),
            category: category.trim() || 'Uncategorised',
            stockQty: newStock,
            stockMode,
          }) as Product
          await db.products.put(updated)
          await queueEntity('products', updated.id, 'upsert', updated)

          if (stockChanged) {
            const movement = withSyncMeta(undefined, {
              productId: product.id,
              delta: newStock - product.stockQty,
              reason: 'adjust' as const,
              refId: null,
              note: note.trim() || 'Manual edit',
            }) as StockMovement
            await db.stockMovements.put(movement)
            await queueEntity('stock_movements', movement.id, 'upsert', movement)
          }
        } else {
          const created = withSyncMeta(undefined, {
            barcode: normalized[0] ?? '',
            barcodes: normalized,
            name: name.trim(),
            details: details.trim() || undefined,
            price: parsedPrice,
            cost: parsedCost ?? parsedPrice,
            stockQty: parsedStock,
            lowStockThreshold: Math.max(0, parsedThreshold ?? 0),
            category: category.trim() || 'Uncategorised',
            active: true,
            stockMode,
          }) as Product
          await db.products.put(created)
          await queueEntity('products', created.id, 'upsert', created)

          if (created.stockQty !== 0) {
            const movement = withSyncMeta(undefined, {
              productId: created.id,
              delta: created.stockQty,
              reason: 'opening' as const,
              refId: null,
              note: note.trim() || 'Opening stock',
            }) as StockMovement
            await db.stockMovements.put(movement)
            await queueEntity('stock_movements', movement.id, 'upsert', movement)
          }
        }
      })
      onClose()
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not save. Is a barcode already used?',
      )
    } finally {
      setBusy(false)
    }
  }

  const onScanned = async (code: string) => {
    const normalized = normalizeBarcode(code)
    setScanOpen(false)
    if (!normalized) return

    if (barcodes.map((b) => normalizeBarcode(b)).includes(normalized)) {
      setError(null)
      nameRef.current?.focus()
      return
    }

    const existing = await db.products.where('barcodes').anyOf(normalized).first()
    if (existing) {
      setError(`"${existing.name}" already uses that barcode — open it from the list and edit instead.`)
    } else if (barcodes.length === 0 || (barcodes.length === 1 && barcodes[0] === '')) {
      setBarcodes([normalized])
    } else {
      setBarcodes([...barcodes, normalized])
    }
    nameRef.current?.focus()
  }

  return (
    <Portal>
    <div className="sheet-backdrop fixed inset-0 z-50 flex items-end bg-surface-900/40" onClick={onClose}>
      <div
        className="sheet-panel glass-panel flex max-h-[92dvh] w-full animate-slideUp flex-col rounded-t-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-2">
        <div className="sheet-handle mx-auto mb-3 h-1 w-10 rounded-full bg-surface-300" />
        <h2 className="text-lg font-semibold text-surface-900">
          {product ? 'Edit item' : 'Add item'}
        </h2>

        <div className="mt-4 space-y-3">
          <div>
            <label className="label" htmlFor="pe-barcodes">Barcodes (optional)</label>
            <p className="text-[10px] text-surface-600 mb-1">
              Scan or type each barcode. The first is the primary. Leave blank
              for items sold manually or by weight without a barcode.
            </p>
            <div className="space-y-2">
              {barcodes.map((bc, i) => (
                <div key={i} className="flex gap-2">
                  <input
                    id={`pe-barcode-${i}`}
                    className="field min-w-0 flex-1 font-mono"
                    inputMode="numeric"
                    value={bc}
                    onChange={(e) => setBarcodeAt(i, e.target.value)}
                    placeholder={`Barcode ${i + 1}`}
                  />
                  <button
                    type="button"
                    onClick={() => removeBarcode(i)}
                    disabled={barcodes.length <= 1}
                    className="shrink-0 h-9 w-9 rounded-lg bg-surface-300 active:bg-surface-400 text-surface-700"
                    aria-label="Remove barcode"
                  >
                    −
                  </button>
                </div>
              ))}
              <button
                type="button"
                onClick={addBarcode}
                className="w-fit text-xs text-cyan-600 underline"
              >
                + Add another barcode
              </button>
              <button
                type="button"
                className="btn-ghost shrink-0"
                onClick={() => setScanOpen(true)}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} className="mr-1 inline h-4 w-4">
                  <path d="M3 7V5a2 2 0 012-2h2m10 0h2a2 2 0 012 2v2m0 10v2a2 2 0 01-2 2h-2M7 20H5a2 2 0 01-2-2v-2M3 12h18" />
                </svg>
                Scan barcode
              </button>
              {!parsedBarcodes.valid && (
                <p className="mt-1 text-xs text-surface-700">One or more barcodes look invalid</p>
              )}
            </div>
          </div>

          <div>
            <label className="label" htmlFor="pe-name">Name</label>
            <input
              id="pe-name"
              ref={nameRef}
              className="field"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Item name"
            />
          </div>

          <div>
            <label className="label" htmlFor="pe-details">Product details</label>
            <textarea
              id="pe-details"
              className="field font-mono"
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              placeholder="Description, size, variant, etc."
              rows={2}
            />
          </div>

          <div>
            <label className="label" htmlFor="pe-stock-mode">Stock type</label>
            <select
              id="pe-stock-mode"
              className="field"
              value={stockMode}
              onChange={(e) => {
                setStockMode(e.target.value === 'weight' ? 'weight' : 'unit')
                setError(null)
              }}
            >
              <option value="unit">Units (pieces)</option>
              <option value="weight">Weight (kg)</option>
            </select>
            <p className="mt-1 text-[11px] leading-relaxed text-surface-600">
              {weightStock
                ? 'Tracked in kilograms. Stock can go down by weight, e.g. 1.5kg.'
                : 'Tracked in whole units. Stock uses whole numbers only.'}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="pe-price">
                Selling price (M{weightStock ? ' per kg' : ''})
              </label>
              <input
                id="pe-price"
                className="field font-mono"
                inputMode="decimal"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                placeholder="0.00"
              />
              {parsedPrice !== null && (
                <p className="mt-1 text-xs text-cyan-600">{formatMaluti(parsedPrice)}</p>
              )}
            </div>
            <div>
              <label className="label" htmlFor="pe-cost">
                Cost (M{weightStock ? ' per kg' : ''})
              </label>
              <input
                id="pe-cost"
                className="field font-mono"
                inputMode="decimal"
                value={cost}
                onChange={(e) => setCost(e.target.value)}
                placeholder="Same as price"
              />
              {parsedCost !== null && (
                <p className="mt-1 text-xs text-surface-600">
                  {formatMaluti(parsedCost)} {weightStock ? 'per kg' : 'each'}
                </p>
              )}
            </div>
          </div>

          {parsedPrice !== null && parsedCost !== null && (
            <div className="glass-inset rounded-lg p-2">
              <p className="text-[10px] uppercase tracking-wider text-surface-600 mb-1">
                Profit per {weightStock ? 'kg' : 'unit'}
              </p>
              <p className={`font-mono text-sm font-semibold ${
                profit !== null && profit < 0 ? 'text-surface-700' : 'text-cyan-600'
              }`}>
                {formatMaluti(profit ?? 0)}
              </p>
            </div>
          )}

          <div>
            <label className="label" htmlFor="pe-cat">Category</label>
            <input
              id="pe-cat"
              className="field"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="Optional"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="pe-stock">
                Stock{weightStock ? ' (kg)' : ''}
              </label>
              <input
                id="pe-stock"
                className="field font-mono"
                inputMode={weightStock ? 'decimal' : 'numeric'}
                value={stock}
                onChange={(e) => setStock(e.target.value)}
                placeholder={weightStock ? '0.0' : '0'}
              />
              {!stockValid && (
                <p className="mt-1 text-[11px] text-surface-700">
                  {weightStock
                    ? 'Use kg with up to 3 decimals, e.g. 12.5'
                    : 'Use a whole number'}
                </p>
              )}
            </div>
            <div>
              <label className="label" htmlFor="pe-threshold">
                Low-stock alert at{weightStock ? ' (kg)' : ''}
              </label>
              <input
                id="pe-threshold"
                className="field font-mono"
                inputMode={weightStock ? 'decimal' : 'numeric'}
                value={threshold}
                onChange={(e) => setThreshold(e.target.value)}
                placeholder="0"
              />
              {!thresholdValid && (
                <p className="mt-1 text-[11px] text-surface-700">
                  {weightStock
                    ? 'Use kg with up to 3 decimals, e.g. 5.5'
                    : 'Use a whole number of zero or more'}
                </p>
              )}
            </div>
          </div>

          {product && (
            <div>
              <label className="label" htmlFor="pe-note">Stock note</label>
              <input
                id="pe-note"
                className="field"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Why is stock changing?"
              />
            </div>
          )}
        </div>

        {error && (
          <p className="glass-inset mt-3 rounded-lg px-3 py-2 text-xs text-surface-700">{error}</p>
        )}
        </div>

        <div
          className="glass-bar shrink-0 border-t px-4 pt-3"
          style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
        >
          {!allValid && !error && (
            <p className="mb-2 text-center text-[11px] text-surface-600">
              Add a name, a price, and valid stock and low-stock alert to save. Barcodes are optional.
            </p>
          )}
          <div className="flex gap-2">
            <button className="btn-ghost flex-1" onClick={onClose}>
              Cancel
            </button>
            <button className="btn-primary flex-1" onClick={() => void save()} disabled={!allValid || busy}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>

      {scanOpen && (
        <BarcodeScanSheet
          title="Scan the item's barcode"
          onDetected={(code) => void onScanned(code)}
          onClose={() => setScanOpen(false)}
        />
      )}
    </div>
    </Portal>
  )
}
