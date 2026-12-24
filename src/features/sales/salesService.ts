import { db, withSyncMeta, getDeviceId } from '@/db'
import type {
  CashMovement,
  CustomerTab,
  Product,
  Sale,
  SaleLine,
  StockMovement,
  TabEntry,
} from '@/db/types'
import type { Cents } from '@/domain/money'
import { normalizeBarcode } from '@/domain/barcode'
import { localDate } from '@/domain/time'
import type { CartLine } from '@/features/cart/cartStore'
import { cartSubtotal } from '@/features/cart/cartStore'
import { loadTillLabel } from '@/features/settings/tillLabel'
import { cleanTabName, tabBalance } from '@/features/tabs/tabs'
import { queueEntity } from '@/sync/outbox'
import { roundStock } from '@/domain/weight'
import { isValidStockAmount, stockModeOf } from '@/domain/stock'

/**
 * Hidden holding product for manual sale lines that are not linked to a
 * catalog item. It keeps sale lines and the accounting journal consistent
 * without creating a new visible product on every counter sale.
 */
export const MANUAL_SALE_BARCODE = 'MANUAL-SALE'

export function isManualSaleProduct(product: { barcode?: string }): boolean {
  return product.barcode === MANUAL_SALE_BARCODE
}

/** Local calendar day as YYYY-MM-DD. Day boundaries follow the device clock. */
export function businessDate(d: Date = new Date()): string {
  return localDate(d)
}

/**
 * The next receipt number for this till, on this day.
 *
 * Only this device's own sales are counted. Counting the whole day would make a
 * second till skip numbers (it would see the first till's, which synced in) and
 * hand out the same number as the first till if it had not synced yet. The
 * label is what separates two tills selling at the same moment: A-0001 next to
 * B-0001. A device with no label keeps plain numbering.
 */
async function nextReceiptNo(date: string, deviceId: string, label: string): Promise<string> {
  const todays = await db.sales.where('businessDate').equals(date).toArray()
  const mine = todays.filter((sale) => sale.deviceId === deviceId).length
  const sequence = String(mine + 1).padStart(4, '0')
  return label ? `${label}-${sequence}` : sequence
}

export interface CommitInput {
  lines: CartLine[]
  paymentMethod: Sale['paymentMethod']
  amountTendered: Cents | null
  /** Credit sale only: customer who owes the balance. */
  customerName?: string
  /** Credit sale only: cash handed over at the till. */
  amountPaidNow?: Cents
  /** Cash sale only: tab used to pay part of the sale. */
  tabId?: string
  /** How much of the sale to take from the selected tab. */
  tabApplied?: Cents
  /** Keep the change on a tab instead of handing cash back. */
  changeToTab?: boolean
  /** Create this tab when change is kept and no existing tab was selected. */
  newTabName?: string
  note?: string
  /** Staff name for the sale. Defaults to "Owner" for legacy callers. */
  cashierName?: string
}

/**
 * Commit a sale.
 *
 * The sale, its lines, and the resulting stock movements are written in a single
 * transaction so the ledger can never end up with a sale that has no lines or a
 * stock change with no sale. Ad-hoc lines create a product first so stock and
 * reprints still work later.
 *
 * A credit sale bills the full total as revenue and leaves the customer owing
 * it. Any cash handed over at the till is a `credit_payment` movement, so the
 * drawer and the debt ledger agree from the first second.
 */
export async function commitSale(input: CommitInput): Promise<Sale> {
  if (input.lines.length === 0) throw new Error('Cart is empty')

  const subtotal = cartSubtotal(input.lines)
  const isCredit = input.paymentMethod === 'credit'
  const customerName = isCredit
    ? (input.customerName ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)
    : ''
  if (isCredit && !customerName) {
    throw new Error('Enter the customer name for a credit sale.')
  }

  const paidNow = isCredit ? (input.amountPaidNow ?? 0) : 0
  if (paidNow < 0) throw new Error('Paid now cannot be negative.')
  if (paidNow > subtotal) {
    throw new Error('Paid now cannot be more than the sale total.')
  }

  // A tab is a tender, not a second credit sale. It can only pay a cash sale,
  // and only up to the amount actually on the tab. The drawer receives the
  // remainder; the tab ledger receives the rest of the consideration.
  const tabId = isCredit ? undefined : input.tabId
  const requestedTab = isCredit ? 0 : (input.tabApplied ?? 0)
  if (requestedTab < 0) throw new Error('The tab amount cannot be negative.')
  if (requestedTab > subtotal) {
    throw new Error('The tab cannot pay more than the sale total.')
  }
  if (requestedTab > 0 && !tabId) {
    throw new Error('Choose a customer tab before taking money from one.')
  }

  const cashDue = subtotal - requestedTab
  if (!isCredit && input.amountTendered !== null && input.amountTendered < cashDue) {
    // The UI blocks this; refuse here too so no path can record a short payment
    // as a fully paid sale.
    throw new Error(`Cash tendered is short by ${cashDue - input.amountTendered} tambala`)
  }
  const change =
    !isCredit && input.amountTendered !== null
      ? Math.max(0, input.amountTendered - cashDue)
      : null
  const changeKept = !isCredit && input.changeToTab ? (change ?? 0) : 0
  const newTabName = !isCredit && !tabId ? cleanTabName(input.newTabName ?? '') : ''
  if (changeKept > 0 && !tabId && !newTabName) {
    throw new Error('Enter a customer name for the new tab.')
  }

  const date = businessDate()
  // Read before the transaction opens: the label lives in settings, and a
  // Dexie transaction refuses any table it was not told about.
  const deviceId = getDeviceId()
  const tillLabel = await loadTillLabel()
  // Every new sale is attributed. Older callers (and the integration tests)
  // omit the field; they are the owner's sale by definition.
  const cashierName = input.cashierName?.trim().slice(0, 60) || 'Owner'

  // The whole sale, including its receipt number, is produced inside the
  // transaction. Allocating the number beforehand let two commits racing read
  // the same row count and hand out the same receipt number.
  const sale = await db.transaction(
    'rw',
    [
      db.sales,
      db.saleLines,
      db.products,
      db.stockMovements,
      db.cashMovements,
      db.customerTabs,
      db.tabEntries,
      db.outbox,
    ],
    async () => {
      let resolvedTabId = tabId

      // Resolve and validate the tab inside the transaction, where another
      // device's sync cannot change the balance between the check and the sale.
      if (resolvedTabId) {
        const tab = await db.customerTabs.get(resolvedTabId)
        if (!tab || tab.deletedAt != null) throw new Error('That customer tab no longer exists.')
        if (requestedTab > 0) {
          const entries = await db.tabEntries.where('tabId').equals(resolvedTabId).toArray()
          const available = tabBalance(entries, resolvedTabId)
          if (requestedTab > available) {
            throw new Error('That tab does not have enough money on it.')
          }
        }
      }

      if (!resolvedTabId && changeKept > 0 && newTabName) {
        const createdTab = withSyncMeta(undefined, { name: newTabName }) as CustomerTab
        await db.customerTabs.put(createdTab)
        await queueEntity('customer_tabs', createdTab.id, 'upsert', createdTab)
        resolvedTabId = createdTab.id
      }

      const receiptNo = await nextReceiptNo(date, deviceId, tillLabel)
      const created = withSyncMeta(undefined, {
        receiptNo,
        businessDate: date,
        subtotal,
        total: subtotal,
        paymentMethod: input.paymentMethod,
        amountTendered: isCredit ? null : input.amountTendered,
        change,
        status: 'completed' as const,
        voidedAt: null,
        note: input.note ?? '',
        cashierName,
        customerName: customerName || undefined,
        tabId: resolvedTabId,
        tabApplied: requestedTab > 0 ? requestedTab : undefined,
        tabChangeKept: changeKept > 0 ? changeKept : undefined,
      }) as Sale

      await db.sales.put(created)
      await queueEntity('sales', created.id, 'upsert', created)

      // Cash goes into the drawer. A tab reduces the cash side of the sale; a
      // change kept on the tab is a separate cash-in movement so the drawer,
      // the tab and the sale all reconcile without pretending the change was a
      // sale. On a credit sale only the deposit goes in now.
      if (!isCredit) {
        if (cashDue > 0) {
          const cash = withSyncMeta(undefined, {
            reason: 'sale' as const,
            delta: cashDue,
            refId: created.id,
            businessDate: date,
            note: `Sale #${receiptNo}${requestedTab > 0 ? ` · tab ${requestedTab}` : ''}`,
            staffName: cashierName,
          }) as CashMovement
          await db.cashMovements.put(cash)
          await queueEntity('cash_movements', cash.id, 'upsert', cash)
        }

        if (requestedTab > 0 && resolvedTabId) {
          const used = withSyncMeta(undefined, {
            tabId: resolvedTabId,
            kind: 'sale' as const,
            amount: -requestedTab,
            saleId: created.id,
            cashMovementId: null,
            businessDate: date,
            note: `Sale #${receiptNo}`,
            staffName: cashierName,
          }) as TabEntry
          await db.tabEntries.put(used)
          await queueEntity('tab_entries', used.id, 'upsert', used)
        }

        if (changeKept > 0 && resolvedTabId) {
          const keptCash = withSyncMeta(undefined, {
            reason: 'tab_credit' as const,
            delta: changeKept,
            refId: created.id,
            businessDate: date,
            note: `Change kept · #${receiptNo}`,
            staffName: cashierName,
          }) as CashMovement
          await db.cashMovements.put(keptCash)
          await queueEntity('cash_movements', keptCash.id, 'upsert', keptCash)

          const kept = withSyncMeta(undefined, {
            tabId: resolvedTabId,
            kind: 'credit' as const,
            amount: changeKept,
            saleId: created.id,
            cashMovementId: keptCash.id,
            businessDate: date,
            note: `Change kept · #${receiptNo}`,
            staffName: cashierName,
          }) as TabEntry
          await db.tabEntries.put(kept)
          await queueEntity('tab_entries', kept.id, 'upsert', kept)
        }
      } else if (paidNow > 0) {
        const deposit = withSyncMeta(undefined, {
          reason: 'credit_payment' as const,
          delta: paidNow,
          refId: created.id,
          businessDate: date,
          note: `Deposit · ${customerName} · #${receiptNo}`,
          staffName: cashierName,
        }) as CashMovement
        await db.cashMovements.put(deposit)
        await queueEntity('cash_movements', deposit.id, 'upsert', deposit)
      }

      for (const line of input.lines) {
        let productId = line.productId
        const stockDeduct = line.stockQty ?? line.qty

        if (line.manual) {
          // Manual sale lines can optionally point at an existing catalog
          // product so its stock goes down by the typed weight. If no product
          // is linked (or it disappeared mid-sale), fall back to the hidden
          // manual-sale holder instead of blocking the sale.
          let linked: Product | undefined
          if (line.stockProductId) {
            linked = await db.products.get(line.stockProductId)
            if (linked && linked.deletedAt != null) linked = undefined
          }
          if (linked) {
            productId = linked.id
          } else {
            let holder = await db.products
              .where('barcode')
              .equals(MANUAL_SALE_BARCODE)
              .first()
            if (!holder) {
              holder = withSyncMeta(undefined, {
                barcode: MANUAL_SALE_BARCODE,
                name: 'Manual sale',
                price: 0,
                cost: 0,
                stockQty: 0,
                lowStockThreshold: 0,
                category: 'Manual sales',
                active: false,
                stockMode: 'unit' as const,
              }) as Product
              await db.products.put(holder)
              await queueEntity('products', holder.id, 'upsert', holder)
            }
            productId = holder.id
          }
        } else if (!productId) {
          // An ad-hoc barcode becomes a real product so the item is scannable next time.
          const product = withSyncMeta(undefined, {
            barcode: normalizeBarcode(line.barcode),
            name: line.name,
            price: line.unitPrice,
            // Unknown cost: assume it sells at what it costs until the owner
            // edits it, rather than leaving a hole that reads as "M0 cost".
            cost: line.unitPrice,
            stockQty: 0,
            lowStockThreshold: 0,
            category: 'Uncategorised',
            active: true,
            stockMode: 'unit' as const,
          }) as Product
          await db.products.put(product)
          await queueEntity('products', product.id, 'upsert', product)
          productId = product.id
        }

        const saleLine = withSyncMeta(undefined, {
          saleId: created.id,
          productId,
          barcode: line.barcode,
          name: line.name,
          unitPrice: line.unitPrice,
          qty: line.qty,
          lineTotal: line.unitPrice * line.qty,
          adHoc: line.adHoc,
        }) as SaleLine
        await db.saleLines.put(saleLine)
        await queueEntity('sale_lines', saleLine.id, 'upsert', saleLine)

        // Deduct stock for every line, including items already at zero or
        // negative. The shop allows overselling, so the ledger has to record
        // it — otherwise repairStockCache would silently disagree with sales.
        // Read the balance inside the transaction rather than trusting
        // `stockAtAdd`, which is only a snapshot taken at scan time.
        const current = await db.products.get(productId)
        const movement = withSyncMeta(undefined, {
          productId,
          delta: -stockDeduct,
          reason: 'sale' as const,
          refId: created.id,
          note: `Sale #${receiptNo}`,
        }) as StockMovement
        await db.stockMovements.put(movement)
        await queueEntity('stock_movements', movement.id, 'upsert', movement)
        await db.products.update(productId, {
          stockQty: roundStock((current?.stockQty ?? 0) - stockDeduct),
        })
      }

      return created
    },
  )

  return sale
}

/**
 * Void a sale.
 *
 * Nothing is deleted. The sale is flagged and reversing stock movements are
 * appended, so the ledger explains why a sale stopped counting.
 */
export async function voidSale(saleId: string, reason = ''): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.sales,
      db.saleLines,
      db.products,
      db.stockMovements,
      db.cashMovements,
      db.tabEntries,
      db.outbox,
    ],
    async () => {
      const sale = await db.sales.get(saleId)
      if (!sale || sale.status === 'voided') return
      if ((sale.writtenOffAmount ?? 0) > 0) {
        throw new Error('A written-off debt cannot be voided. Record a correcting sale instead.')
      }

      const originals = await db.stockMovements
        .where('refId')
        .equals(saleId)
        .filter((m) => m.reason === 'sale')
        .toArray()

      // Reverse every movement exactly once. Matching per sale line by product
      // reused the same original movement when one product appeared on several
      // lines (for example two aliases scanned separately) and gave its stock
      // back more than once.
      for (const original of originals) {
        const reversal = withSyncMeta(undefined, {
          productId: original.productId,
          delta: -original.delta,
          reason: 'void' as const,
          refId: saleId,
          note: `Void sale #${sale.receiptNo}${reason ? `: ${reason}` : ''}`,
        }) as StockMovement
        await db.stockMovements.put(reversal)
        await queueEntity('stock_movements', reversal.id, 'upsert', reversal)

        // original.delta is negative, so subtracting it gives the stock back.
        const product = await db.products.get(original.productId)
        if (product) {
          // Cache only. A void queues its reversing movement but does not edit
          // the product, so its LWW timestamp must stay untouched — otherwise
          // a newer catalog change from another till is rejected forever.
          await db.products.update(original.productId, {
            stockQty: roundStock(product.stockQty - original.delta),
          })
        }
      }

      const updated = withSyncMeta(sale, {
        ...sale,
        status: 'voided' as const,
        voidedAt: Date.now(),
        note: reason ? `${sale.note}\nVoid: ${reason}`.trim() : sale.note,
      }) as Sale
      await db.sales.put(updated)
      await queueEntity('sales', saleId, 'upsert', updated)

      // Hand the cash back. A cash sale returns what actually went into the
      // drawer: the total minus any tab tender, plus any change the customer
      // chose to leave on their tab. A credit sale returns only what the
      // customer actually paid, because the unpaid part was never in the
      // drawer. Recorded against the sale's own day so that day's net figure
      // stays honest; the running drawer balance is unaffected.
      let refund = 0
      if (sale.paymentMethod === 'cash') {
        refund =
          sale.total -
          (sale.tabApplied ?? 0) +
          (sale.tabChangeKept ?? 0)
      } else {
        refund = (
          await db.cashMovements.where('refId').equals(saleId).toArray()
        )
          .filter((m) => m.reason === 'credit_payment')
          .reduce((sum, m) => sum + m.delta, 0)
      }
      if (refund > 0) {
        const cash = withSyncMeta(undefined, {
          reason: 'void' as const,
          delta: -refund,
          refId: saleId,
          businessDate: sale.businessDate,
          note: `Void sale #${sale.receiptNo}${reason ? `: ${reason}` : ''}`,
          staffName: sale.cashierName || undefined,
        }) as CashMovement
        await db.cashMovements.put(cash)
        await queueEntity('cash_movements', cash.id, 'upsert', cash)
      }

      // Restore the tab side of the sale. If the customer paid part of the
      // bill from their tab, the void gives that amount back to the tab; if
      // they left change on it, the void removes that credit. The cash movement
      // above already covers the cash leg, so these entries carry no cash.
      if (sale.tabId) {
        const tabApplied = sale.tabApplied ?? 0
        const changeKept = sale.tabChangeKept ?? 0
        if (tabApplied > 0) {
          const restore = withSyncMeta(undefined, {
            tabId: sale.tabId,
            kind: 'void' as const,
            amount: tabApplied,
            saleId,
            cashMovementId: null,
            businessDate: sale.businessDate,
            note: `Void sale #${sale.receiptNo}`,
            staffName: sale.cashierName || undefined,
          }) as TabEntry
          await db.tabEntries.put(restore)
          await queueEntity('tab_entries', restore.id, 'upsert', restore)
        }
        if (changeKept > 0) {
          const remove = withSyncMeta(undefined, {
            tabId: sale.tabId,
            kind: 'void' as const,
            amount: -changeKept,
            saleId,
            cashMovementId: null,
            businessDate: sale.businessDate,
            note: `Void sale #${sale.receiptNo}`,
            staffName: sale.cashierName || undefined,
          }) as TabEntry
          await db.tabEntries.put(remove)
          await queueEntity('tab_entries', remove.id, 'upsert', remove)
        }
      }
    },
  )
}

/**
 * Append an adjustment movement and move the cached shelf balance by `delta`.
 * Must run inside a transaction that includes products, stockMovements and outbox.
 */
async function writeStockAdjustment(
  product: Product,
  delta: number,
  note: string,
): Promise<void> {
  const movement = withSyncMeta(undefined, {
    productId: product.id,
    delta,
    reason: 'adjust' as const,
    refId: null,
    note,
  }) as StockMovement

  await db.stockMovements.put(movement)
  await queueEntity('stock_movements', movement.id, 'upsert', movement)
  // The movement is the edit; the cached balance is not. Keep updatedAt and
  // rev unchanged so other tills' catalog edits still win a merge.
  await db.products.update(product.id, {
    stockQty: roundStock(product.stockQty + delta),
  })
}

function assertStockAmount(qty: number, mode: 'unit' | 'weight', allowZero = false): void {
  if (!Number.isFinite(qty) || !isValidStockAmount(qty, mode)) {
    throw new Error(
      mode === 'weight'
        ? allowZero
          ? 'Enter a weight in kg with up to 3 decimals'
          : 'Enter a weight in kg greater than zero'
        : allowZero
          ? 'Enter a whole number'
          : 'Enter a whole number greater than zero',
    )
  }
  if (!allowZero && qty <= 0) {
    throw new Error(
      mode === 'weight'
        ? 'Enter a weight greater than zero'
        : 'Enter a whole number greater than zero',
    )
  }
}

/** Manual stock correction. Always appends a movement, never edits history. */
export async function adjustStock(
  productId: string,
  newQty: number,
  note: string,
): Promise<void> {
  await db.transaction('rw', db.products, db.stockMovements, db.outbox, async () => {
    const product = await db.products.get(productId)
    if (!product) throw new Error('Product not found')
    assertStockAmount(newQty, stockModeOf(product), true)
    const delta = roundStock(newQty - product.stockQty)
    if (delta === 0) return
    await writeStockAdjustment(product, delta, note)
  })
}

/**
 * Add received stock on top of the current shelf balance.
 *
 * Reads the product inside the write transaction so a sale committed while the
 * sheet was open is not overwritten.
 */
export async function addStock(
  productId: string,
  qty: number,
  note: string,
): Promise<void> {
  await db.transaction('rw', db.products, db.stockMovements, db.outbox, async () => {
    const product = await db.products.get(productId)
    if (!product) throw new Error('Product not found')
    assertStockAmount(qty, stockModeOf(product))
    await writeStockAdjustment(product, roundStock(qty), note)
  })
}

/**
 * Remove damaged, expired or missing stock from the current shelf balance.
 * Refuses to take the balance below zero.
 */
export async function removeStock(
  productId: string,
  qty: number,
  note: string,
): Promise<void> {
  await db.transaction('rw', db.products, db.stockMovements, db.outbox, async () => {
    const product = await db.products.get(productId)
    if (!product) throw new Error('Product not found')
    assertStockAmount(qty, stockModeOf(product))
    if (qty > product.stockQty) {
      throw new Error(`Only ${Math.max(0, product.stockQty)} in stock`)
    }
    await writeStockAdjustment(product, -roundStock(qty), note)
  })
}

export { getDeviceId }