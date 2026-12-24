/**
 * Weight helpers for manual butchery-style sales.
 *
 * Cashiers type the weight into the item name ("1.5kg pork", "500g beef").
 * Stock is deducted in kilograms; when no weight is written the caller falls
 * back to a plain quantity, and the sale is never blocked.
 */
export function parseWeightFromName(name: string): number | null {
  const match = name.match(
    /(\d+(?:[.,]\d+)?)\s*(kilograms?|kgs?|grams?|gms?|g)\b/i,
  )
  if (!match) return null
  const value = Number(match[1]!.replace(',', '.'))
  if (!Number.isFinite(value) || value <= 0) return null
  const unit = match[2]!.toLowerCase()
  const kg = unit.startsWith('k') ? value : value / 1000
  return Math.round(kg * 1000) / 1000
}

/** Compact display for a stock weight (up to 3 decimals). */
export function formatWeight(kg: number): string {
  return String(Math.round(kg * 1000) / 1000)
}

/** Keep stock arithmetic free of floating-point noise (e.g. 1.5 + 1.5). */
export function roundStock(value: number): number {
  return Math.round(value * 1000) / 1000
}
