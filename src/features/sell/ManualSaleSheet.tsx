import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { formatMaluti, parseAmount, type Cents } from '@/domain/money'
import { newId } from '@/domain/id'
import { parseWeightFromName } from '@/domain/weight'
import { formatStockQty, stockDeductionForManualSale, stockModeOf } from '@/domain/stock'
import { isManualSaleProduct } from '@/features/sales/salesService'
import type { Product } from '@/db/types'
import { Portal } from '@/ui/Portal'

export interface ManualSaleInput {
  barcode: string
  name: string
  unitPrice: Cents
  qty: number
  stockProductId?: string | null
  stockQty?: number
  manual: true
}

interface Props {
  open: boolean
  /** Catalog products available for optional stock deduction. */
  products: Product[]
  onClose: () => void
  onSave: (input: ManualSaleInput, options: { completeNow: boolean }) => void
}

/** Unique placeholder barcode for an item typed straight into the cart. */
function manualBarcode(): string {
  return `MAN-${newId().replace(/-/g, '').slice(0, 10).toUpperCase()}`
}

/**
 * Manual sale entry, built for counter-priced goods such as butchery cuts.
 *
 * The cashier types the item name (weight included, e.g. "1.5kg pork") and the
 * price. They can optionally link an existing stock-taken product so the
 * weight in the name reduces its stock. Leaving stock blank still completes
 * the sale immediately: stock tracking never blocks a counter sale.
 */
export function ManualSaleSheet({ open, products, onClose, onSave }: Props) {
  const [name, setName] = useState('')
  const [price, setPrice] = useState('')
  const [qty, setQty] = useState('1')
  const [stockProductId, setStockProductId] = useState('')

  const stockProducts = useMemo(
    () =>
      products
        .filter((p) => p.deletedAt == null && p.active !== false && !isManualSaleProduct(p))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [products],
  )

  useEffect(() => {
    if (open) {
      setName('')
      setPrice('')
      setQty('1')
      setStockProductId('')
    }
  }, [open])

  if (!open) return null

  const parsed = parseAmount(price)
  const quantity = Number(qty)
  const qtyValid = /^\d+$/.test(qty.trim()) && Number.isInteger(quantity) && quantity >= 1
  const valid = name.trim().length > 0 && parsed !== null && qtyValid

  const weight = parseWeightFromName(name)
  const selectedStockProduct =
    stockProducts.find((p) => p.id === stockProductId) ?? null
  const selectedStockMode = stockModeOf(selectedStockProduct)
  const lineQty = qtyValid ? quantity : 1
  const stockDeduct = stockDeductionForManualSale(
    weight,
    lineQty,
    selectedStockMode,
  )

  const submit = (completeNow: boolean, event?: FormEvent) => {
    event?.preventDefault()
    if (!valid || parsed === null) return
    onSave(
      {
        barcode: manualBarcode(),
        name: name.trim(),
        unitPrice: parsed,
        qty: quantity,
        stockProductId: selectedStockProduct ? selectedStockProduct.id : null,
        stockQty: stockDeduct,
        manual: true,
      },
      { completeNow },
    )
    onClose()
  }

  return (
    <Portal>
      <div
        className="sheet-backdrop fixed inset-0 z-50 flex items-end bg-surface-900/40"
        onClick={onClose}
      >
        <div
          className="sheet-panel glass-panel flex max-h-[92dvh] w-full animate-slideUp flex-col rounded-t-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-2">
            <div className="sheet-handle mx-auto mb-3 h-1 w-10 rounded-full bg-surface-300" />

            <h2 className="text-lg font-semibold text-surface-900">Manual sale</h2>
            <p className="mt-0.5 text-xs text-surface-600">
              Type a weighed or counter-priced item. No barcode needed.
            </p>

            <form
              className="mt-4 space-y-3"
              onSubmit={(event) => submit(false, event)}
            >
              <div>
                <label className="label" htmlFor="manual-sale-name">
                  Item name (include weight if you have it)
                </label>
                <input
                  id="manual-sale-name"
                  className="field"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. 1kg pork"
                  maxLength={80}
                  autoFocus
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label" htmlFor="manual-sale-price">
                    Price (Maluti)
                  </label>
                  <input
                    id="manual-sale-price"
                    className="field font-mono"
                    inputMode="decimal"
                    value={price}
                    onChange={(e) => setPrice(e.target.value)}
                    placeholder="0.00"
                  />
                </div>
                <div>
                  <label className="label" htmlFor="manual-sale-qty">
                    Quantity
                  </label>
                  <input
                    id="manual-sale-qty"
                    className="field font-mono"
                    inputMode="numeric"
                    value={qty}
                    onChange={(e) => setQty(e.target.value)}
                    placeholder="1"
                  />
                </div>
              </div>

              <div>
                <label className="label" htmlFor="manual-sale-stock">
                  Stock item (optional)
                </label>
                <select
                  id="manual-sale-stock"
                  className="field"
                  value={stockProductId}
                  onChange={(e) => setStockProductId(e.target.value)}
                >
                  <option value="">No stock item — just record the sale</option>
                  {stockProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({formatStockQty(p.stockQty, stockModeOf(p))} in stock)
                    </option>
                  ))}
                </select>
                <p className="mt-1.5 text-[11px] leading-relaxed text-surface-600">
                  {selectedStockProduct
                    ? selectedStockMode === 'weight'
                      ? weight !== null
                        ? `Stock for ${selectedStockProduct.name} will go down by ${formatStockQty(stockDeduct, 'weight')}. The sale still goes through if stock is low.`
                        : `No weight found in the name, so ${selectedStockProduct.name} stock will go down by ${formatStockQty(stockDeduct, 'weight')}. You can still complete the sale.`
                      : `This item is tracked in units, so ${selectedStockProduct.name} stock will go down by ${formatStockQty(stockDeduct, 'unit')}. The sale still goes through if stock is low.`
                    : 'Choose a product only if stock was counted for it. Otherwise leave this blank and just type the sale.'}
                </p>
              </div>

              {parsed !== null && qtyValid && (
                <p className="text-xs text-surface-600">
                  Line total:{' '}
                  <span className="font-mono text-sm font-semibold text-cyan-600">
                    {formatMaluti(parsed * quantity)}
                  </span>
                </p>
              )}
            </form>
          </div>

          <div
            className="glass-bar shrink-0 border-t px-4 pt-3"
            style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
          >
            {!valid && (
              <p className="mb-2 text-center text-[11px] text-surface-600">
                Add an item name, a price and a whole quantity of at least 1.
              </p>
            )}
            <button
              type="button"
              className="btn-primary w-full"
              onClick={() => submit(true)}
              disabled={!valid}
            >
              Complete sale now
            </button>
            <div className="mt-2 flex gap-2">
              <button type="button" className="btn-ghost flex-1" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn-ghost flex-1"
                onClick={() => submit(false)}
                disabled={!valid}
              >
                Add to cart
              </button>
            </div>
          </div>
        </div>
      </div>
    </Portal>
  )
}
