import { useLiveQuery } from 'dexie-react-hooks'
import { db, loadedShop } from '@/db'

/**
 * Reactive shop title for the active shop.
 *
 * Reads the same `report.shopName` setting that reports and the lock screen use,
 * falling back to the shop registry name until a title has been set. Because it
 * is a Dexie live query, saving the title in Settings or receiving it from
 * another till updates the header immediately.
 */
export function useShopName(): string {
  const row = useLiveQuery(
    () => db.settings.where('key').equals('report.shopName').first(),
    [],
  )
  const stored = row?.value?.trim()
  return stored || loadedShop.name
}
