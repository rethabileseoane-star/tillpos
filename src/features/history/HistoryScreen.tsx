import { useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '@/db'
import type { CashMovement } from '@/db/types'
import { formatMaluti, parseAmount } from '@/domain/money'
import { businessDate, voidSale } from '@/features/sales/salesService'
import { useAppLock } from '@/features/security/LockContext'
import { saleCashierName } from '@/features/security/staff'
import { incomeStatement, windowMillis } from '@/features/reports/accounts'
import { downloadBlob } from '@/features/catalog/csvImport'
import { feedbackError, feedbackSuccess } from '@/ui/feedback'
import { Portal } from '@/ui/Portal'
import {
  recordCreditPayment,
  writeOffCreditSale,
} from '@/features/credit/creditService'
import {
  CREDIT_STATE_LABEL,
  creditBalance,
  creditPaidMap,
  creditState,
  effectiveWriteOffAmount,
  outstandingCreditRows,
  type CreditRow,
} from '@/features/credit/credit'

const UNASSIGNED = 'Unassigned'

export function HistoryScreen() {
  const { isOwner, accounts } = useAppLock()
  const today = businessDate()
  const [date, setDate] = useState(today)
  const [cashierFilter, setCashierFilter] = useState('all')
  const [openSaleId, setOpenSaleId] = useState<string | null>(null)
  const [creditOpen, setCreditOpen] = useState(false)
  const [payRow, setPayRow] = useState<CreditRow | null>(null)
  const [writeOffRow, setWriteOffRow] = useState<CreditRow | null>(null)

  const dayData =
    useLiveQuery(async () => {
      const rows = await db.sales.where('businessDate').equals(date).toArray()
      rows.sort((a, b) => b.createdAt - a.createdAt)
      const ids = rows.map((sale) => sale.id)
      const lines = ids.length
        ? await db.saleLines.where('saleId').anyOf(ids).toArray()
        : []
      return { sales: rows, lines }
    }, [date]) ?? { sales: [], lines: [] }
  const sales = dayData.sales

  const creditPayments =
    useLiveQuery(
      () => db.cashMovements.where('reason').equals('credit_payment').toArray(),
      [],
    ) ?? []

  const allSales = useLiveQuery(() => db.sales.toArray(), []) ?? []
  const products = useLiveQuery(() => db.products.toArray(), []) ?? []
  const dayExtras =
    useLiveQuery(async () => {
      const cash = await db.cashMovements.where('businessDate').equals(date).toArray()
      const purchaseIds = cash
        .filter((movement) => movement.reason === 'purchase')
        .map((movement) => movement.id)
      const range = windowMillis([date]) ?? [0, 0]
      const [purchaseMoves, windowMoves] = await Promise.all([
        purchaseIds.length
          ? db.stockMovements.where('refId').anyOf(purchaseIds).toArray()
          : Promise.resolve([]),
        db.stockMovements
          .where('createdAt')
          .between(range[0], range[1], true, false)
          .toArray(),
      ])
      const moves = new Map<string, (typeof purchaseMoves)[number]>()
      for (const move of [...purchaseMoves, ...windowMoves]) {
        if (move.reason === 'purchase' || move.reason === 'adjust') {
          moves.set(move.id, move)
        }
      }
      return { cash, stockMoves: [...moves.values()] }
    }, [date]) ?? { cash: [], stockMoves: [] }
  const paidMap = useMemo(() => creditPaidMap(creditPayments), [creditPayments])
  const book = useMemo(
    () => outstandingCreditRows(allSales, creditPayments),
    [allSales, creditPayments],
  )
  const owed = book.reduce((sum, row) => sum + row.balance, 0)
  const lastPaymentBySale = useMemo(() => {
    const map = new Map<string, CashMovement>()
    for (const movement of creditPayments) {
      if (!movement.refId) continue
      const current = map.get(movement.refId)
      if (!current || movement.createdAt > current.createdAt) {
        map.set(movement.refId, movement)
      }
    }
    return map
  }, [creditPayments])

  const staffNames = useMemo(() => {
    const names = new Set<string>()
    for (const account of accounts) names.add(account.name)
    for (const sale of allSales) names.add(sale.cashierName?.trim() || UNASSIGNED)
    return [...names].sort((a, b) => a.localeCompare(b))
  }, [accounts, allSales])
  const activeFilter = staffNames.includes(cashierFilter) ? cashierFilter : 'all'
  const shownSales = useMemo(() => {
    if (activeFilter === 'all') return sales
    return sales.filter(
      (sale) => (sale.cashierName?.trim() || UNASSIGNED) === activeFilter,
    )
  }, [activeFilter, sales])

  const totals = shownSales.reduce(
    (acc, s) => {
      if (s.status === 'completed') {
        acc.count++
        acc.net += s.total
        if (s.paymentMethod === 'credit') acc.creditCount++
      } else {
        acc.voided += s.total
        acc.voidCount++
      }
      return acc
    },
    { count: 0, net: 0, creditCount: 0, voided: 0, voidCount: 0 },
  )

  const cashForJournal = useMemo(() => {
    const byId = new Map<string, CashMovement>()
    for (const movement of creditPayments) byId.set(movement.id, movement)
    for (const movement of dayExtras.cash) byId.set(movement.id, movement)
    return [...byId.values()]
  }, [creditPayments, dayExtras.cash])
  const dayStatement = useMemo(
    () =>
      incomeStatement(
        allSales,
        dayData.lines,
        products,
        cashForJournal,
        [date],
        dayExtras.stockMoves,
      ),
    [allSales, dayData.lines, products, cashForJournal, date, dayExtras.stockMoves],
  )
  const dayTotals = useMemo(() => {
    let cashSales = 0
    let creditSales = 0
    let voided = 0
    let voidCount = 0
    for (const sale of sales) {
      if (sale.status === 'completed') {
        if (sale.paymentMethod === 'credit') creditSales += sale.total
        else cashSales += sale.total
      } else {
        voided += sale.total
        voidCount++
      }
    }
    return { cashSales, creditSales, voided, voidCount }
  }, [sales])

  return (
    <div className="relative min-h-[calc(100dvh-84px)] overflow-hidden">
      {/* Background image — Reference Image 3 */}
      <div className="absolute inset-0 z-0 bg-ice-100 screen-bg bg-ref-3">
        <div className="absolute inset-0 screen-veil" />
      </div>

      <div className="relative z-10 mx-auto w-full max-w-5xl px-4 py-4 tablet:px-6 tablet:py-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-bold text-surface-900">Sales</h1>
            <p className="text-[11px] text-surface-600">
              Every sale by cashier, and the credit book
            </p>
          </div>
          {isOwner && (
            <button
              onClick={() => {
                void import('@/features/reports/exportDayPdf')
                  .then(({ exportDaySalesPdf }) => exportDaySalesPdf(date))
                  .then((blob) => downloadBlob(blob, `sales-${date}.pdf`))
                  .catch(() => feedbackError())
              }}
              className="text-xs text-surface-600 underline"
            >
              Export day
            </button>
          )}
        </div>

        <input
          type="date"
          value={date}
          max={today}
          onChange={(e) => {
            setDate(e.target.value || today)
            setOpenSaleId(null)
          }}
          className="field mt-3 font-mono"
        />
        <label className="mt-2 block">
          <span className="text-[10px] uppercase tracking-wider text-surface-600">
            Cashier
          </span>
          <select
            value={activeFilter}
            onChange={(e) => {
              setCashierFilter(e.target.value)
              setOpenSaleId(null)
            }}
            className="field mt-1 font-mono"
          >
            <option value="all">All staff</option>
            {staffNames.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
        </label>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <div className="glass-card !p-2.5">
            <p className="text-[10px] uppercase tracking-wider text-surface-600">Sales</p>
            <p className="font-mono text-lg font-semibold">{totals.count}</p>
          </div>
          <div className="glass-card !p-2.5">
            <p className="text-[10px] uppercase tracking-wider text-surface-600">Net sales</p>
            <p className="font-mono text-lg font-semibold text-cyan-600">
              {formatMaluti(totals.net)}
            </p>
          </div>
          <div className="glass-card !p-2.5">
            <p className="text-[10px] uppercase tracking-wider text-surface-600">Owed now</p>
            <p className="font-mono text-lg font-semibold text-surface-700">
              {formatMaluti(owed)}
            </p>
          </div>
          <div className="glass-card !p-2.5">
            <p className="text-[10px] uppercase tracking-wider text-surface-600">Voided</p>
            <p className="font-mono text-lg font-semibold text-surface-700">{totals.voidCount}</p>
          </div>
        </div>

        <button
          onClick={() => setCreditOpen(true)}
          className="glass-card mt-2 flex w-full items-center justify-between !border-cyan-400/40 !py-3 text-left active:scale-[0.99]"
        >
          <span>
            <span className="block text-sm font-semibold text-cyan-600">Credit book</span>
            <span className="block text-[11px] text-surface-600">
              {book.length} open · {formatMaluti(owed)} owed
            </span>
          </span>
          <span className="font-mono text-xs text-cyan-600">Open ›</span>
        </button>

        <ul className="mt-3 space-y-2 tablet:grid tablet:grid-cols-2 tablet:items-start tablet:gap-2 tablet:space-y-0">
          {shownSales.map((sale) => {
            const credit = sale.paymentMethod === 'credit'
            const balance = creditBalance(sale, paidMap)
            const writtenOff = (sale.writtenOffAmount ?? 0) > 0
            const hasTab =
              (sale.tabApplied ?? 0) > 0 || (sale.tabChangeKept ?? 0) > 0
            return (
              <li key={sale.id}>
                <button
                  onClick={() => setOpenSaleId(openSaleId === sale.id ? null : sale.id)}
                  className={`card-white w-full !py-3 text-left ${
                    sale.status === 'voided' ? 'opacity-60' : ''
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-1.5 font-mono text-sm font-semibold">
                        #{sale.receiptNo}
                        {sale.status === 'voided' && (
                          <span className="chip bg-surface-300 text-surface-700">VOIDED</span>
                        )}
                        {credit && sale.status === 'completed' && (
                          <span className="chip bg-cyan-400/20 text-cyan-600">CREDIT</span>
                        )}
                        {hasTab && (
                          <span className="chip bg-cyan-400/20 text-cyan-600">TAB</span>
                        )}
                        {writtenOff && (
                          <span className="chip bg-surface-300 text-surface-700">WRITTEN OFF</span>
                        )}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-surface-600">
                        {new Date(sale.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                        {' · '}
                        {credit ? 'Credit' : hasTab ? 'Cash + tab' : 'Cash'}
                        {' · '}
                        {sale.cashierName?.trim()
                          ? `Cashier: ${sale.cashierName.trim()}`
                          : 'Cashier: Unassigned'}
                        {credit && sale.customerName ? ` · ${sale.customerName}` : ''}
                      </p>
                      {credit && balance > 0 && (
                        <p className="mt-0.5 text-[11px] text-surface-700">
                          {formatMaluti(balance)} still owed
                        </p>
                      )}
                    </div>
                    <p
                      className={`shrink-0 font-mono text-lg font-semibold ${
                        sale.status === 'voided'
                          ? 'text-surface-500 line-through'
                          : 'text-cyan-600'
                      }`}
                    >
                      {formatMaluti(sale.total)}
                    </p>
                  </div>
                </button>

                {openSaleId === sale.id && (
                  <SaleDetail
                    saleId={sale.id}
                    isOwner={isOwner}
                    onVoided={() => setOpenSaleId(null)}
                    onPay={setPayRow}
                    onWriteOff={setWriteOffRow}
                  />
                )}
              </li>
            )
          })}
          {shownSales.length === 0 && (
            <li className="py-8 text-center text-sm text-surface-500">
              {activeFilter !== 'all'
                ? `No sales by ${activeFilter} on ${date}`
                : `No sales on ${date}`}
            </li>
          )}
        </ul>

        <section className="glass-card mt-5 !p-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-surface-900">Day totals</h2>
              <p className="text-[11px] text-surface-600">
                {date} · all staff
              </p>
            </div>
            <span className="rounded-full bg-cyan-400/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-cyan-600">
              Summary
            </span>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2">
            <div className="rounded-xl bg-cyan-400/10 p-3">
              <p className="text-[10px] uppercase tracking-wider text-surface-600">
                Total revenue
              </p>
              <p className="mt-1 font-mono text-xl font-bold text-cyan-600">
                {formatMaluti(dayStatement.netRevenue)}
              </p>
              <p className="mt-0.5 text-[10px] text-surface-600">
                Gross {formatMaluti(dayStatement.revenue)} · voided{' '}
                {formatMaluti(dayStatement.returns)}
              </p>
            </div>
            <div className="rounded-xl bg-cyan-400/10 p-3">
              <p className="text-[10px] uppercase tracking-wider text-surface-600">
                Net profit
              </p>
              <p
                className={`mt-1 font-mono text-xl font-bold ${
                  dayStatement.netProfit < 0 ? 'text-surface-700' : 'text-cyan-600'
                }`}
              >
                {formatMaluti(dayStatement.netProfit)}
              </p>
              <p className="mt-0.5 text-[10px] text-surface-600">
                Gross profit {formatMaluti(dayStatement.grossProfit)}
              </p>
            </div>
          </div>

          <div className="mt-3 space-y-1.5 text-xs">
            <SummaryRow label="Cost of goods sold" value={formatMaluti(dayStatement.cogs)} />
            <SummaryRow label="Expenses paid" value={formatMaluti(dayStatement.expenses)} />
            {dayStatement.badDebts !== 0 && (
              <SummaryRow label="Bad debts written off" value={formatMaluti(dayStatement.badDebts)} />
            )}
            {dayStatement.stockAdjust !== 0 && (
              <SummaryRow
                label="Stock adjustments"
                value={formatMaluti(-dayStatement.stockAdjust)}
              />
            )}
            {dayStatement.purchaseVariance !== 0 && (
              <SummaryRow
                label="Purchase variance"
                value={formatMaluti(dayStatement.purchaseVariance)}
              />
            )}
            <SummaryRow label="Cash sales" value={formatMaluti(dayTotals.cashSales)} />
            <SummaryRow label="Credit sales" value={formatMaluti(dayTotals.creditSales)} />
            <SummaryRow
              label="Voided sales"
              value={`${dayTotals.voidCount} · ${formatMaluti(dayTotals.voided)}`}
            />
            <SummaryRow
              label="Completed sales"
              value={String(dayStatement.saleCount)}
            />
            <SummaryRow label="Items sold" value={String(dayStatement.itemsSold)} />
          </div>
        </section>

        {creditOpen && (
          <CreditBookSheet
            rows={book}
            lastPayments={lastPaymentBySale}
            owed={owed}
            onClose={() => setCreditOpen(false)}
            onPay={setPayRow}
            onWriteOff={setWriteOffRow}
          />
        )}

        {payRow && (
          <CreditPaymentSheet row={payRow} onClose={() => setPayRow(null)} />
        )}

        {writeOffRow && (
          <WriteOffSheet row={writeOffRow} onClose={() => setWriteOffRow(null)} />
        )}
      </div>
    </div>
  )
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-surface-600">{label}</span>
      <span className="font-mono text-surface-900">{value}</span>
    </div>
  )
}

function SaleDetail({
  saleId,
  isOwner,
  onVoided,
  onPay,
  onWriteOff,
}: {
  saleId: string
  isOwner: boolean
  onVoided: () => void
  onPay: (row: CreditRow) => void
  onWriteOff: (row: CreditRow) => void
}) {
  const sale = useLiveQuery(() => db.sales.get(saleId), [saleId])
  const lines = useLiveQuery(
    () => db.saleLines.where('saleId').equals(saleId).toArray(),
    [saleId],
  )
  const payments =
    useLiveQuery(
      async () =>
        (await db.cashMovements.where('refId').equals(saleId).toArray()).filter(
          (m) => m.reason === 'credit_payment',
        ),
      [saleId],
    ) ?? []

  const tab = useLiveQuery(
    async () => {
      const current = await db.sales.get(saleId)
      return current?.tabId ? db.customerTabs.get(current.tabId) : undefined
    },
    [saleId],
  )

  const paid = payments.reduce((sum, m) => sum + m.delta, 0)
  const paidMap = useMemo(() => new Map([[saleId, paid]]), [saleId, paid])

  if (!sale) return null
  const credit = sale.paymentMethod === 'credit'
  const hasTab =
    (sale.tabApplied ?? 0) > 0 || (sale.tabChangeKept ?? 0) > 0
  const cashChange = Math.max(0, (sale.change ?? 0) - (sale.tabChangeKept ?? 0))
  const balance = creditBalance(sale, paidMap)
  const state = creditState(sale, paidMap)
  const writtenOff = (sale.writtenOffAmount ?? 0) > 0
  const writtenOffAmount = effectiveWriteOffAmount(sale, paid)
  const row: CreditRow = { sale, paid, balance, state }

  return (
    <div className="glass-inset mt-2 animate-slideUp rounded-xl p-3">
      <ul className="space-y-1.5 text-sm">
        {(lines ?? []).map((l) => (
          <li key={l.id} className="flex justify-between gap-2">
            <span className="min-w-0 flex-1 truncate text-surface-600">
              {l.qty} × {l.name}
            </span>
            <span className="font-mono text-surface-600">{formatMaluti(l.lineTotal)}</span>
          </li>
        ))}
      </ul>

      <div className="mt-3 border-t border-surface-300 pt-2 text-sm">
        <div className="flex justify-between text-surface-600">
          <span>Cashier</span>
          <span>{sale.cashierName?.trim() || 'Unassigned'}</span>
        </div>
        <div className="flex justify-between text-surface-600">
          <span>Payment</span>
          <span>{credit ? 'Credit' : hasTab ? 'Cash + tab' : 'Cash'}</span>
        </div>
        {credit && (
          <div className="flex justify-between text-surface-600">
            <span>Customer</span>
            <span className="ml-2 truncate text-surface-900">{sale.customerName || '—'}</span>
          </div>
        )}
        {hasTab && tab && (
          <div className="flex justify-between text-surface-600">
            <span>Tab</span>
            <span className="ml-2 truncate text-surface-900">{tab.name}</span>
          </div>
        )}

        <div className="flex justify-between">
          <span className="text-surface-600">Subtotal</span>
          <span className="font-mono text-surface-900">{formatMaluti(sale.subtotal)}</span>
        </div>
        {(sale.tabApplied ?? 0) > 0 && (
          <div className="flex justify-between text-surface-600">
            <span>Paid from tab</span>
            <span className="font-mono text-cyan-600">
              {formatMaluti(sale.tabApplied ?? 0)}
            </span>
          </div>
        )}
        {sale.amountTendered !== null && (
          <>
            <div className="flex justify-between text-surface-600">
              <span>Cash received</span>
              <span className="font-mono text-surface-900">{formatMaluti(sale.amountTendered)}</span>
            </div>
            <div className="flex justify-between text-surface-600">
              <span>Cash change</span>
              <span className="font-mono text-surface-900">{formatMaluti(cashChange)}</span>
            </div>
          </>
        )}
        {(sale.tabChangeKept ?? 0) > 0 && (
          <div className="flex justify-between text-surface-600">
            <span>Change kept on tab</span>
            <span className="font-mono text-cyan-600">
              {formatMaluti(sale.tabChangeKept ?? 0)}
            </span>
          </div>
        )}
        {credit && sale.status === 'completed' && (
          <>
            <div className="flex justify-between text-surface-600">
              <span>Paid so far</span>
              <span className="font-mono text-surface-900">{formatMaluti(paid)}</span>
            </div>
            <div className="flex justify-between text-surface-600">
              <span>Balance</span>
              <span className="font-mono text-surface-900">{formatMaluti(balance)}</span>
            </div>
          </>
        )}
        {credit && sale.status === 'voided' && (
          <div className="flex justify-between text-surface-600">
            <span>Refunded</span>
            <span className="font-mono text-surface-900">{formatMaluti(paid)}</span>
          </div>
        )}
        <div className="mt-1 flex justify-between font-semibold">
          <span>Total</span>
          <span className="font-mono text-cyan-600">{formatMaluti(sale.total)}</span>
        </div>

        {payments.length > 0 && (
          <div className="glass-inset mt-2 rounded-lg p-2">
            <p className="text-[10px] uppercase tracking-wider text-surface-600">
              Credit payments received
            </p>
            <ul className="mt-1 space-y-1">
              {[...payments]
                .sort((a, b) => a.createdAt - b.createdAt)
                .map((m) => (
                  <li
                    key={m.id}
                    className="flex items-baseline justify-between gap-2 text-[11px]"
                  >
                    <span className="min-w-0 truncate text-surface-500">
                      {m.businessDate} · {m.staffName?.trim() || 'Not recorded'}
                    </span>
                    <span className="shrink-0 font-mono text-surface-600">
                      {formatMaluti(m.delta)}
                    </span>
                  </li>
                ))}
            </ul>
          </div>
        )}

        {!isOwner && credit && (
          <div className="mt-1 flex justify-between font-semibold">
            <span>Credit status</span>
            <span className="text-surface-900">{CREDIT_STATE_LABEL[state]}</span>
          </div>
        )}

        {writtenOff && (
          <p className="glass-inset mt-2 rounded-lg px-2.5 py-2 text-[11px] text-surface-700">
            {writtenOffAmount > 0
              ? `Written off ${formatMaluti(writtenOffAmount)}`
              : 'Written off · recovered in full'}
            {sale.writeOffReason ? ` · ${sale.writeOffReason}` : ''}
            {sale.writtenOffBy ? ` · by ${sale.writtenOffBy}` : ''}
          </p>
        )}
      </div>

      {sale.note && <p className="mt-2 text-xs text-surface-600">{sale.note}</p>}

      {credit && sale.status === 'completed' && balance > 0 && (
        <div className="mt-3 flex gap-2">
          <button
            className="btn-primary flex-1 !py-2.5 text-sm"
            onClick={() => onPay(row)}
          >
            Receive payment
          </button>
          <button
            className="btn-ghost flex-1 !py-2.5 text-sm"
            onClick={() => onWriteOff(row)}
          >
            Write off
          </button>
        </div>
      )}

      {isOwner && sale.status === 'completed' && !writtenOff && (
        <button
          className="btn-danger mt-3 w-full !py-2.5 text-sm"
          onClick={async () => {
            const reason = window.prompt('Reason for voiding this sale')
            if (reason === null) return
            try {
              await voidSale(sale.id, reason)
              onVoided()
            } catch (err) {
              window.alert(err instanceof Error ? err.message : 'Could not void the sale')
            }
          }}
        >
          Void sale
        </button>
      )}
    </div>
  )
}

function CreditBookSheet({
  rows,
  lastPayments,
  owed,
  onClose,
  onPay,
  onWriteOff,
}: {
  rows: CreditRow[]
  lastPayments: Map<string, CashMovement>
  owed: number
  onClose: () => void
  onPay: (row: CreditRow) => void
  onWriteOff: (row: CreditRow) => void
}) {
  return (
    <Portal>
    <div className="sheet-backdrop fixed inset-0 z-50 flex items-end bg-surface-900/40" onClick={onClose}>
      <div
        className="sheet-panel sheet-panel--wide glass-panel max-h-[88vh] w-full animate-slideUp overflow-y-auto rounded-t-2xl p-4 pb-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-handle mx-auto mb-3 h-1 w-10 rounded-full bg-surface-300" />
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-surface-900">Credit book</h2>
            <p className="text-[11px] text-surface-600">
              {rows.length} open · {formatMaluti(owed)} owed
            </p>
          </div>
          <button className="text-xs text-surface-600 underline" onClick={onClose}>
            Close
          </button>
        </div>

        <ul className="mt-3 space-y-2">
          {rows.map((row) => {
            const lastPayment = lastPayments.get(row.sale.id)
            return (
              <li key={row.sale.id} className="card-white !py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-semibold text-surface-900">
                      {row.sale.customerName || 'Customer'}
                    </p>
                    <p className="text-xs text-surface-600">
                      #{row.sale.receiptNo} · {row.sale.businessDate} ·{' '}
                      {CREDIT_STATE_LABEL[row.state]}
                    </p>
                    <p className="mt-0.5 text-[11px] text-surface-500">
                      Sold by {row.sale.cashierName?.trim() || 'Unassigned'}
                    </p>
                    {lastPayment && (
                      <p className="mt-0.5 text-[11px] text-surface-500">
                        Last payment {lastPayment.businessDate} ·{' '}
                        {lastPayment.staffName?.trim() || 'Not recorded'}
                      </p>
                    )}
                  </div>
                  <p className="shrink-0 font-mono text-lg font-semibold text-cyan-600">
                    {formatMaluti(row.balance)}
                  </p>
                </div>
                <div className="mt-2 flex gap-2">
                  <button
                    className="btn-primary flex-1 !py-2 text-xs"
                    onClick={() => onPay(row)}
                  >
                    Payment
                  </button>
                  <button
                    className="btn-ghost flex-1 !py-2 text-xs"
                    onClick={() => onWriteOff(row)}
                  >
                    Write off
                  </button>
                </div>
              </li>
            )
          })}
          {rows.length === 0 && (
            <li className="py-8 text-center text-sm text-surface-500">
              No customer owes anything.
            </li>
          )}
        </ul>
      </div>
    </div>
    </Portal>
  )
}

function CreditPaymentSheet({ row, onClose }: { row: CreditRow; onClose: () => void }) {
  const { session } = useAppLock()
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const cents = parseAmount(amount)
  const valid = cents !== null && cents > 0 && cents <= row.balance
  const remaining = valid ? row.balance - (cents as number) : row.balance

  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setError(null)
    try {
      await recordCreditPayment({
        saleId: row.sale.id,
        amount: cents as number,
        note,
        staffName: saleCashierName(session),
      })
      feedbackSuccess()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the payment')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Portal>
    <div className="sheet-backdrop fixed inset-0 z-[60] flex items-end bg-surface-900/40" onClick={onClose}>
      <div
        className="sheet-panel glass-panel w-full animate-slideUp rounded-t-2xl p-4 pb-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-handle mx-auto mb-3 h-1 w-10 rounded-full bg-surface-300" />
        <p className="text-xs uppercase tracking-wider text-surface-600">Credit payment</p>
        <p className="mt-1 text-lg font-semibold text-surface-900">
          {row.sale.customerName || 'Customer'}
        </p>
        <p className="text-xs text-surface-600">
          Receipt #{row.sale.receiptNo} · balance{' '}
          <span className="font-mono text-cyan-600">{formatMaluti(row.balance)}</span>
        </p>

        <input
          className="field mt-4 text-center font-mono text-2xl"
          inputMode="decimal"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="Amount received"
          autoFocus
        />
        <button
          className="mt-2 text-xs text-surface-600 underline"
          onClick={() => setAmount(String(row.balance / 100))}
        >
          Pay full balance
        </button>

        <input
          className="field mt-3 text-sm"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Note (optional)"
        />

        <p className="mt-2 text-center text-sm text-surface-600">
          {valid
            ? `Balance after this: ${formatMaluti(remaining)}`
            : `Enter up to ${formatMaluti(row.balance)}`}
        </p>

        {error && (
          <p className="glass-inset mt-2 rounded-lg px-3 py-2 text-xs text-surface-700">{error}</p>
        )}

        <div className="mt-4 flex gap-2">
          <button className="btn-ghost flex-1" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn-primary flex-1"
            disabled={busy || !valid}
            onClick={() => void submit()}
          >
            {busy ? 'Saving…' : 'Record payment'}
          </button>
        </div>
      </div>
    </div>
    </Portal>
  )
}

function WriteOffSheet({ row, onClose }: { row: CreditRow; onClose: () => void }) {
  const { session } = useAppLock()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    if (!reason.trim()) return
    setBusy(true)
    setError(null)
    try {
      await writeOffCreditSale({
        saleId: row.sale.id,
        reason,
        staffName: saleCashierName(session),
      })
      feedbackSuccess()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not write off the debt')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Portal>
    <div className="sheet-backdrop fixed inset-0 z-[60] flex items-end bg-surface-900/40" onClick={onClose}>
      <div
        className="sheet-panel glass-panel w-full animate-slideUp rounded-t-2xl p-4 pb-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-handle mx-auto mb-3 h-1 w-10 rounded-full bg-surface-300" />
        <p className="text-xs uppercase tracking-wider text-surface-600">Write off a debt</p>
        <p className="mt-1 text-lg font-semibold text-surface-900">
          {row.sale.customerName || 'Customer'}
        </p>
        <p className="text-xs text-surface-600">
          Receipt #{row.sale.receiptNo} · balance to write off{' '}
          <span className="font-mono text-cyan-600">{formatMaluti(row.balance)}</span>
        </p>

        <p className="glass-inset mt-3 rounded-lg px-3 py-2 text-[11px] leading-relaxed text-surface-700">
          This cancels the debt and records a bad-debt expense. No cash leaves the
          drawer. It cannot be undone from this screen.
        </p>

        <textarea
          className="field mt-3 min-h-[80px] text-sm"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why is this debt uncollectible?"
          autoFocus
        />

        {error && (
          <p className="glass-inset mt-2 rounded-lg px-3 py-2 text-xs text-surface-700">{error}</p>
        )}

        <div className="mt-4 flex gap-2">
          <button className="btn-ghost flex-1" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn-danger flex-1"
            disabled={busy || !reason.trim()}
            onClick={() => void submit()}
          >
            {busy ? 'Saving…' : `Write off ${formatMaluti(row.balance)}`}
          </button>
        </div>
      </div>
    </div>
    </Portal>
  )
}
