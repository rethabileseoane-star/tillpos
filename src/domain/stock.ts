import type { StockMode } from '@/db/types'
import { formatWeight, roundStock } from './weight'

/** Products saved before stock modes existed are tracked in whole units. */
export function stockModeOf(
  product: { stockMode?: StockMode | null } | null | undefined,
): StockMode {
  return product?.stockMode === 'weight' ? 'weight' : 'unit'
}

/** Human-readable stock amount, e.g. "98.5 kg" or "40 units". */
export function formatStockQty(qty: number, mode: StockMode): string {
  if (mode === 'weight') return `${formatWeight(qty)} kg`
  return `${qty} ${Math.abs(qty) === 1 ? 'unit' : 'units'}`
}

/** Units must be whole numbers; weight stock may carry up to 3 decimals. */
export function isValidStockAmount(qty: number, mode: StockMode): boolean {
  if (!Number.isFinite(qty)) return false
  if (mode === 'unit') return Number.isInteger(qty)
  return Math.abs(qty * 1000 - Math.round(qty * 1000)) < 1e-6
}

/**
 * How much stock a manual sale reduces. Weight-tracked products use the
 * weight typed in the item name (falling back to quantity); unit-tracked
 * products always use the whole quantity, ignoring any weight text.
 */
export function stockDeductionForManualSale(
  weight: number | null,
  quantity: number,
  mode: StockMode,
): number {
  return mode === 'weight' ? roundStock((weight ?? 1) * quantity) : quantity
}

/** Parse a typed stock amount according to the product's stock mode. */
export function parseStockQuantity(raw: string, mode: StockMode): number | null {
  const text = raw.trim()
  const match = text.match(/^-?\d+(?:[.,]\d+)?$/)
  if (!match) return null
  const value = Number(text.replace(',', '.'))
  if (!Number.isFinite(value) || !isValidStockAmount(value, mode)) return null
  return mode === 'weight' ? roundStock(value) : value
}
