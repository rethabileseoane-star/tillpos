import { useEffect, useState, type FormEvent } from 'react'
import { formatMaluti, parseAmount, type Cents } from '@/domain/money'
import { newId } from '@/domain/id'
import { Portal } from '@/ui/Portal'

interface Props {
  open: boolean
  onClose: () => void
  onSave: (input: {
    barcode: string
    name: string
    unitPrice: Cents
    qty: number
  }) => void
}

/** Unique placeholder barcode for an item typed straight into the cart. */
function manualBarcode(): string {
  return `MAN-${newId().replace(/-/g, '').slice(0, 10).toUpperCase()}`
}

/**
 * Manual sale entry.
 *
 * Lets the cashier type an item name, price and quantity without a barcode.
 * The save callback receives a synthetic `MAN-…` barcode so the line travels
 * through the same ad-hoc cart and checkout path as an unknown scanned code.
 */
export function ManualSaleSheet({ open, onClose, onSave }: Props) {
  const [name, setName] = useState('')
  const [price, setPrice] = useState('')
  const [qty, setQty] = useState('1')

  useEffect(() => {
    if (open) {
      setName('')
      setPrice('')
      setQty('1')
    }
  }, [open])

  if (!open) return null

  const parsed = parseAmount(price)
  const quantity = Number(qty)
  const qtyValid = /^\d+$/.test(qty.trim()) && Number.isInteger(quantity) && quantity >= 1
  const valid = name.trim().length > 0 && parsed !== null && qtyValid

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!valid || parsed === null) return
    onSave({
      barcode: manualBarcode(),
      name: name.trim(),
      unitPrice: parsed,
      qty: quantity,
    })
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

            <h2 className="text-lg font-semibold text-surface-900">Manual item</h2>
            <p className="mt-0.5 text-xs text-surface-600">
              Type an item directly into the cart. No barcode needed.
            </p>

            <form className="mt-4 space-y-3" onSubmit={submit}>
              <div>
                <label className="label" htmlFor="manual-sale-name">
                  Item name
                </label>
                <input
                  id="manual-sale-name"
                  className="field"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Sugar 1kg"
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

              {parsed !== null && qtyValid && (
                <p className="text-xs text-surface-600">
                  Line total:{' '}
                  <span className="font-mono text-sm font-semibold text-cyan-600">
                    {formatMaluti(parsed * quantity)}
                  </span>
                </p>
              )}

              <div className="hidden" aria-hidden="true">
                <button type="submit" tabIndex={-1} />
              </div>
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
            <div className="flex gap-2">
              <button className="btn-ghost flex-1" onClick={onClose}>
                Cancel
              </button>
              <button
                className="btn-primary flex-1"
                onClick={() => submit()}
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
