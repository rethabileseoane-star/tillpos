import type { Cents } from '@/domain/money'

/**
 * Every row carries sync metadata from day one even though this is a
 * single-user, single-device install. When you add a second device or a second
 * operator later, no migration or rewrite is needed.
 */
export interface SyncMeta {
  /** Client-generated UUID. Never reused, so pushes are idempotent. */
  id: string
  createdAt: number
  updatedAt: number
  /** Soft delete. Tombstones must sync, otherwise deletes resurrect remotely. */
  deletedAt: number | null
  /** Monotonic revision, bumped on every local write. */
  rev: number
  /** Identifies the install that produced the row. */
  deviceId: string
}

export type StockReason = 'sale' | 'void' | 'import' | 'adjust' | 'opening' | 'purchase'

/** How a product's stock is counted and deducted at the till. */
export type StockMode = 'unit' | 'weight'

export interface Product extends SyncMeta {
  /** Primary EAN-13, UPC-A, Code128, or any other scanned payload. Indexed. */
  barcode: string
  /** Every barcode that resolves to this product (includes `barcode`). Indexed. */
  barcodes: string[]
  name: string
  /** Human-facing description / product details shown on the catalog card. */
  details?: string
  price: Cents
  /**
   * What the shop paid per unit, used to suggest the total when buying stock
   * and later to value inventory and work out profit. Falls back to `price`
   * wherever a product predates this field or was imported without a cost.
   */
  cost: Cents
  /**
   * Cached balance, kept only as a fast read. The authoritative value is the
   * sum of stock_movements; this column is repaired from that sum on load.
   */
  stockQty: number
  lowStockThreshold: number
  category: string
  active: boolean
  /**
   * Unit products count in whole pieces; weight products count in kg and
   * accept decimal stock. Missing means 'unit' for rows from older builds.
   */
  stockMode?: StockMode
}

/**
 * How the customer settled the sale at the till.
 *
 * `credit` means the goods left and the customer owes the shop. Money received
 * later is a separate `credit_payment` cash movement, never a second sale.
 */
export type PaymentMethod = 'cash' | 'credit'

export interface Sale extends SyncMeta {
  /** Human-facing receipt number, sequential per local calendar day. */
  receiptNo: string
  /** Start of the local calendar day this sale belongs to. */
  businessDate: string
  subtotal: Cents
  total: Cents
  paymentMethod: PaymentMethod
  /** Cash actually handed over, so change can be shown. Null for non-cash. */
  amountTendered: Cents | null
  change: Cents | null
  status: 'completed' | 'voided'
  voidedAt: number | null
  note: string
  /**
   * Staff account that made the sale. Optional only because rows written before
   * staff accounts existed have no name; every new sale gets one.
   */
  cashierName?: string
  /** Customer who owes the money on a `credit` sale. Empty for cash sales. */
  customerName?: string
  /**
   * Customer tab used to pay part of a cash sale. A tab is money the shop owes
   * the customer (usually change kept when the drawer had none), the opposite
   * of a `credit` sale. Optional on rows written before tabs existed.
   */
  tabId?: string
  /** Amount taken off this sale from the customer's tab. */
  tabApplied?: Cents
  /** Change the customer chose to leave on their tab instead of taking in cash. */
  tabChangeKept?: Cents
  /**
   * Bad-debt write-off. A credit sale keeps its revenue and status; the unpaid
   * balance is removed by a bad-debt expense and recorded here for the journal.
   */
  writtenOffAt?: number | null
  writeOffDate?: string | null
  writtenOffAmount?: Cents
  writeOffReason?: string
  writtenOffBy?: string
}

export interface SaleLine extends SyncMeta {
  saleId: string
  productId: string
  /** Snapshots, so a later price edit never rewrites historical records. */
  barcode: string
  name: string
  unitPrice: Cents
  qty: number
  lineTotal: Cents
  /** True when the product was not in the catalog at scan time. */
  adHoc: boolean
}

export interface StockMovement extends SyncMeta {
  productId: string
  /** Signed. Negative for a sale, positive for a void or restock. */
  delta: number
  reason: StockReason
  /** Sale id for 'sale'/'void'; cash movement id for a 'purchase'. */
  refId: string | null
  note: string
}

export type CashReason =
  | 'sale'
  | 'void'
  | 'float'
  | 'cash_in'
  | 'purchase'
  | 'drawing'
  | 'expense'
  | 'loan_repay'
  /** Money received against a credit sale (a deposit or a later part-payment). */
  | 'credit_payment'
  /** Cash left with the shop to put on a customer tab. */
  | 'tab_credit'
  /** Cash handed back to a customer from their tab. */
  | 'tab_payout'

/**
 * What a "money in" movement represents. Own money is capital (owner equity);
 * borrowed money is a loan (a liability the shop owes back). Repayments drop
 * the loan balance. Rows written before this field existed are treated as
 * capital.
 */
export type CashInKind = 'capital' | 'loan'

/**
 * The cash drawer ledger.
 *
 * Stock is traced with `StockMovement` rows; the money in the drawer is traced
 * the same way. Nothing edits a balance in place — a sale appends a positive
 * row, a void appends a negative one, and the operator's float and cash-in/out
 * are simply more rows. The drawer balance is the sum of `delta`, so it can be
 * rebuilt from the ledger exactly like `products.stockQty` is.
 */
export interface CashMovement extends SyncMeta {
  reason: CashReason
  /** Signed count of tambala. Positive puts cash in the drawer, negative takes it out. */
  delta: Cents
  /** Sale id when reason is 'sale' or 'void'. */
  refId: string | null
  /** 'capital' or 'loan' when reason is 'cash_in'. Undefined rows are capital. */
  kind?: CashInKind
  businessDate: string
  note: string
  /** Staff member who handled this movement, for credit payments and audits. */
  staffName?: string
}

/**
 * A customer tab: money the shop owes the customer.
 *
 * This is deliberately the opposite direction from a credit sale. It records
 * change the customer left behind when the till had none, a deposit they asked
 * the shop to hold, and the running balance they spend down later. The name is
 * the only required identity; a phone number is optional.
 */
export interface CustomerTab extends SyncMeta {
  name: string
  phone?: string
  note?: string
}

export type TabEntryKind = 'credit' | 'sale' | 'payout' | 'void'

/**
 * One movement on a customer tab. Positive amounts increase what the shop owes
 * the customer; negative amounts reduce it. Entries are append-only, so the
 * balance is always the sum and the history explains every tambala.
 */
export interface TabEntry extends SyncMeta {
  tabId: string
  kind: TabEntryKind
  amount: Cents
  /** Set when the entry came from a sale (used or change kept). */
  saleId: string | null
  /** Set when cash moved in or out with this entry. */
  cashMovementId: string | null
  businessDate: string
  note: string
  staffName?: string
}

/**
 * The synced tables. The name doubles as the remote table name, which is why
 * the snake_case members read the way they do.
 *
 * `settings` is synced too, but only the keys listed in
 * `src/sync/shared.ts`; the app lock and this device's session never leave it.
 */
export type SyncEntity =
  | 'customer_tabs'
  | 'products'
  | 'sales'
  | 'sale_lines'
  | 'stock_movements'
  | 'cash_movements'
  | 'tab_entries'
  | 'settings'
export type SyncOp = 'upsert' | 'delete'

export interface OutboxItem {
  id?: number
  entity: SyncEntity
  entityId: string
  op: SyncOp
  payload: string
  createdAt: number
  attempts: number
  lastError: string | null
}

export interface AppSettings extends SyncMeta {
  key: string
  value: string
}

export interface ProductDraft {
  barcode: string
  /** Additional barcodes that resolve to this product. */
  barcodes?: string[]
  name: string
  /** Human-facing product details / description. */
  details?: string
  price: Cents
  /**
   * What the shop paid per unit. `null` means the file did not state a cost,
   * which should fall back to the selling price rather than inventing M0.
   */
  cost: Cents | null
  /**
   * `null` means the file did not state a stock figure, which is not the same
   * as stating zero. Treating them alike meant a price-only re-import wiped the
   * stock of every product it touched.
   */
  stockQty: number | null
  /**
   * `null` means the file did not state a threshold, which is not the same as
   * stating zero. Treating them alike made it impossible to clear a threshold
   * with a re-import.
   */
  lowStockThreshold: number | null
  category: string
  /** `null` means the file did not state a stock type; keep the existing one. */
  stockMode: StockMode | null
}