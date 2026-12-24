import { useEffect, useState, type FormEvent } from 'react'
import { loadedShop } from '@/db'
import { feedbackError, feedbackSuccess } from '@/ui/feedback'
import { loadShopName, saveShopName } from './shopName'
import { useShopName } from './useShopName'

/**
 * Shop title editor.
 *
 * Writes through the existing shared `report.shopName` setting, so the title
 * appears on report headers, the lock screen and the app header, and follows
 * the shop to other tills when cloud sync is on.
 */
export function ShopTitleCard() {
  const current = useShopName()
  const [name, setName] = useState(current)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  // Load the explicitly saved title on mount (falls back to the shop name).
  useEffect(() => {
    let alive = true
    void loadShopName()
      .then((savedName) => {
        if (!alive || dirty) return
        setName(savedName || loadedShop.name)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // Deliberately mount-only: typing must not be overwritten by a live refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Follow changes that arrive from another till while the field is untouched.
  useEffect(() => {
    if (!dirty) setName(current)
  }, [current, dirty])

  const clean = name.trim()
  const valid = clean.length > 0 && clean.length <= 60

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      await saveShopName(clean)
      setName(clean)
      setDirty(false)
      setSaved(true)
      feedbackSuccess()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the shop title.')
      feedbackError()
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="card mt-3" onSubmit={(event) => void submit(event)}>
      <h2 className="text-sm font-semibold text-surface-900">Shop title</h2>
      <p className="mt-1 text-xs leading-relaxed text-surface-600">
        The name shown at the top of the app, on the lock screen and on report
        headers. It is shared with the other tills in this shop.
      </p>

      <label className="label mt-3" htmlFor="shop-title">
        Title
      </label>
      <div className="flex gap-2">
        <input
          id="shop-title"
          className="field min-w-0 flex-1"
          value={name}
          onChange={(event) => {
            setName(event.target.value)
            setDirty(true)
            setSaved(false)
            setError(null)
          }}
          placeholder="e.g. Maluti Traders"
          maxLength={60}
          autoComplete="off"
        />
        <button
          type="submit"
          className="btn-primary shrink-0 !px-4 !py-2.5 text-sm"
          disabled={busy || !dirty || !valid}
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>

      {!valid && name.length > 0 && (
        <p className="mt-1.5 text-xs text-surface-700">
          Use 60 characters or fewer.
        </p>
      )}
      {name.trim().length === 0 && (
        <p className="mt-1.5 text-xs text-surface-700">Enter a shop title to save.</p>
      )}
      {error && (
        <p className="glass-inset mt-2 rounded-lg px-3 py-2 text-xs text-surface-700">
          {error}
        </p>
      )}
      {saved && !dirty && (
        <p className="mt-2 text-xs text-cyan-600">Shop title saved.</p>
      )}
    </form>
  )
}
