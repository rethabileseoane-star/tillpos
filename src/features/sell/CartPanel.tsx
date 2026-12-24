import type { CartLine } from '@/features/cart/cartStore'
import { lineTotal, linesExceedingStock } from '@/features/cart/cartStore'
import { formatMaluti } from '@/domain/money'
import { formatStockQty, stockModeOf } from '@/domain/stock'
import type { Product } from '@/db/types'

interface Props {
  lines: CartLine[]
  products: Product[]
  onChangeQty: (key: string, qty: number) => void
  onRemove: (key: string) => void
  onClear: () => void
}

export function CartPanel({ lines, products, onChangeQty, onRemove, onClear }: Props) {
  if (lines.length === 0) {
    return (
      <div className="glass-card mx-4 my-3 px-4 py-8 text-center">
        <p className="text-sm text-surface-600">
          Scan a barcode to add an item
        </p>
      </div>
    )
  }

  const overStock = linesExceedingStock(lines)

  return (
    <div className="px-4 py-3">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-surface-600">
          Cart
        </h2>
        <button onClick={onClear} className="text-xs text-surface-600 underline">
          Clear all
        </button>
      </div>

      <ul className="space-y-2">
        {lines.map((line) => {
          const product = products.find((p) => p.id === line.productId)
          const tracking = stockModeOf(product)
          const priceUnit =
            product && tracking === 'weight' && !line.adHoc ? 'per kg' : 'each'
          const exceeds = line.stockAtAdd !== null && line.qty > line.stockAtAdd
          const low =
            !exceeds &&
            line.stockAtAdd !== null &&
            line.stockAtAdd - line.qty <= (product?.lowStockThreshold ?? 0)

          return (
            <li key={line.key} className="card-white flex items-center gap-3 !py-2.5">
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-surface-900">{line.name}</p>
                <p className="font-mono text-xs text-surface-600">
                  {formatMaluti(line.unitPrice)} {priceUnit}
                  {line.adHoc && (
                    <span className="chip ml-1.5 bg-cyan-400/20 text-cyan-600">
                      {line.manual ? 'manual' : 'ad-hoc'}
                    </span>
                  )}
                </p>
                {exceeds && (
                  <p className="mt-0.5 text-[11px] text-surface-700">
                    Only{' '}
                    {formatStockQty(line.stockAtAdd ?? line.qty, tracking)} in stock
                  </p>
                )}
                {low && (
                  <p className="mt-0.5 text-[11px] text-surface-600">Low stock after this sale</p>
                )}
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => onChangeQty(line.key, line.qty - 1)}
                  aria-label="Decrease quantity"
                  className="flex h-11 w-11 items-center justify-center rounded-lg bg-surface-300 text-lg active:bg-surface-400"
                >
                  −
                </button>
                <span className="w-8 text-center font-mono text-lg">{line.qty}</span>
                <button
                  onClick={() => onChangeQty(line.key, line.qty + 1)}
                  aria-label="Increase quantity"
                  className="flex h-11 w-11 items-center justify-center rounded-lg bg-surface-300 text-lg active:bg-surface-400"
                >
                  +
                </button>
              </div>

              <div className="w-24 shrink-0 text-right">
                <p className="font-mono font-semibold text-surface-900">
                  {formatMaluti(lineTotal(line))}
                </p>
                <button
                  onClick={() => onRemove(line.key)}
                  className="text-[11px] text-surface-600 underline"
                >
                  remove
                </button>
              </div>
            </li>
          )
        })}
      </ul>

      {overStock.length > 0 && (
        <p className="glass-inset mt-3 rounded-lg px-3 py-2 text-xs text-surface-700">
          {overStock.length} line{overStock.length === 1 ? '' : 's'} exceed available stock.
          The sale will still go through and stock will go negative so you can
          reconcile later.
        </p>
      )}
    </div>
  )
}
