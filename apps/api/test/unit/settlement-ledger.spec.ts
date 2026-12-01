import './no-database'
import { ConflictException } from '@nestjs/common'
import type { Prisma } from '@workspace/db'
import { describe, expect, it, vi } from 'vitest'
import { PaymentRunService } from '../../src/payment-run/payment-run.service'
import { DocumentNumberService } from '../../src/shared/document-number/document-number.service'

/**
 * Per-PO settlement ledger: settlement records the full amount as settled on
 * the order, releases at most that order's own unspent commitment from the
 * budget (never a sibling's), and takes the documented PO → invoice → budget
 * lock order shared with the invoice correction guard. These probes are
 * database-blocked; PostgreSQL concurrency lives in the guarded suite.
 */
describe('per-PO settlement ledger', () => {
  function fixture(
    options: {
      amountMinor?: number
      committedMinor?: number
      settledMinor?: number
      budgetCommittedMinor?: number
      invoiceStatus?: string
      /** PO the unlocked probe sees, before any correction moved the invoice. */
      probePoId?: string | null
      /** PO the invoice is on when the locks are taken. */
      currentPoId?: string | null
    } = {},
  ) {
    const state = {
      invoice: {
        id: 'inv-1',
        poId: options.currentPoId === undefined ? 'po-1' : options.currentPoId,
        status: options.invoiceStatus ?? 'matched',
        amountMinor: options.amountMinor ?? 40_000,
        currencyCode: 'PHP',
        number: 'INV-1',
      },
      po: {
        id: 'po-1',
        requisitionId: 'req-1' as string | null,
        committedMinor: options.committedMinor ?? 100_000,
        settledMinor: options.settledMinor ?? 0,
      },
      budget: {
        id: 'budget-1',
        currencyCode: 'PHP',
        committedMinor: options.budgetCommittedMinor ?? 160_000,
        spentMinor: 0,
      },
    }
    const timeline: string[] = []
    let invoiceReads = 0
    const client = {
      $queryRaw: vi.fn(async (sql: { join: (sep: string) => string }) => {
        const text = sql.join('?').replace(/\s+/g, ' ').trim()
        timeline.push(text)
        // Only the run lock returns a row; the row locks just wait their turn.
        if (text.includes('FROM "paymentRun"')) return [{ id: 'run-1' }]
        return []
      }),
      paymentRun: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: 'run-1',
          runNumber: 'RUN-1',
          status: 'executed',
        })),
        update: vi.fn(async () => ({ id: 'run-1' })),
      },
      paymentRunLine: {
        findUnique: vi.fn(async () => ({
          id: 'line-1',
          runId: 'run-1',
          invoiceId: 'inv-1',
          status: 'planned',
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
        count: vi.fn(async () => 0),
      },
      invoice: {
        findUnique: vi.fn(async () => {
          invoiceReads += 1
          if (invoiceReads === 1) {
            // The unlocked probe only learns which PO to lock first.
            return {
              id: state.invoice.id,
              poId:
                options.probePoId === undefined
                  ? state.invoice.poId
                  : options.probePoId,
            }
          }
          return state.invoice
        }),
        update: vi.fn(async ({ data }) => {
          Object.assign(state.invoice, data)
          return state.invoice
        }),
      },
      purchaseOrder: {
        findUnique: vi.fn(async () => state.po),
        update: vi.fn(async ({ data }) => {
          if (data.settledMinor?.increment) {
            state.po.settledMinor += data.settledMinor.increment
          }
          return state.po
        }),
      },
      requisition: {
        findUnique: vi.fn(async () => ({ budgetId: 'budget-1' })),
      },
      budget: {
        findUnique: vi.fn(async () => state.budget),
        update: vi.fn(async ({ data }) => {
          if (typeof data.committedMinor === 'number') {
            state.budget.committedMinor = data.committedMinor
          }
          if (data.spentMinor?.increment) {
            state.budget.spentMinor += data.spentMinor.increment
          }
          return state.budget
        }),
      },
    }
    const service = new PaymentRunService(new DocumentNumberService())
    const reconcile = () =>
      service.reconcile(
        'run-1',
        'line-1',
        'paid',
        client as unknown as Prisma.TransactionClient,
      )
    return { state, timeline, client, reconcile }
  }

  it('locks PO → invoice → budget and caps the release at the PO’s own commitment', async () => {
    // Over-billed invoice: 105_000 against a 100_000 commitment on a budget
    // that still holds 160_000 (this PO's 100_000 plus a sibling's 60_000).
    const f = fixture({ amountMinor: 105_000 })
    await f.reconcile()

    expect(f.timeline.join(' | ')).toMatch(
      /purchaseOrder.*\|.*\binvoice\b.*\|.*FROM budget/,
    )
    const poLock = f.timeline.findIndex((entry) =>
      entry.includes('FROM "purchaseOrder"'),
    )
    const invoiceLock = f.timeline.findIndex((entry) =>
      entry.includes('FROM "invoice"'),
    )
    const budgetLock = f.timeline.findIndex((entry) =>
      entry.includes('FROM budget'),
    )
    expect(poLock).toBeGreaterThanOrEqual(0)
    expect(invoiceLock).toBeGreaterThan(poLock)
    expect(budgetLock).toBeGreaterThan(invoiceLock)

    // Only the PO's own 100_000 leaves the budget — the sibling's 60_000
    // commitment is untouched — while the order records the full payment.
    expect(f.state.budget.committedMinor).toBe(60_000)
    expect(f.state.budget.spentMinor).toBe(105_000)
    expect(f.state.po.settledMinor).toBe(105_000)
    expect(f.state.invoice.status).toBe('paid')
  })

  it('releases the ordinary partial settlement against the remaining commitment', async () => {
    const f = fixture({
      amountMinor: 40_000,
      committedMinor: 100_000,
      settledMinor: 30_000,
    })
    await f.reconcile()

    expect(f.state.budget.committedMinor).toBe(120_000)
    expect(f.state.budget.spentMinor).toBe(40_000)
    expect(f.state.po.settledMinor).toBe(70_000)
  })

  it('releases nothing when the order is already fully settled', async () => {
    const f = fixture({
      amountMinor: 5_000,
      committedMinor: 100_000,
      settledMinor: 100_000,
    })
    await f.reconcile()

    expect(f.state.budget.committedMinor).toBe(160_000)
    expect(f.state.budget.spentMinor).toBe(5_000)
    expect(f.state.po.settledMinor).toBe(105_000)
  })

  it('is idempotent for an invoice that is already paid', async () => {
    const f = fixture({ invoiceStatus: 'paid' })
    await f.reconcile()

    expect(f.client.invoice.update).not.toHaveBeenCalled()
    expect(f.client.purchaseOrder.update).not.toHaveBeenCalled()
    expect(f.client.budget.update).not.toHaveBeenCalled()
    expect(f.state.budget.committedMinor).toBe(160_000)
  })

  it('marks a PO-less invoice paid without inventing a budget movement', async () => {
    const f = fixture({ probePoId: null, currentPoId: null })
    await f.reconcile()

    expect(f.state.invoice.status).toBe('paid')
    expect(f.client.budget.update).not.toHaveBeenCalled()
    expect(f.client.purchaseOrder.update).not.toHaveBeenCalled()
  })

  it('fails closed when a correction moved the invoice while the PO was locked', async () => {
    const f = fixture({ probePoId: 'po-a', currentPoId: 'po-b' })

    await expect(f.reconcile()).rejects.toBeInstanceOf(ConflictException)
    expect(f.client.invoice.update).not.toHaveBeenCalled()
    expect(f.client.budget.update).not.toHaveBeenCalled()
    expect(f.state.budget.committedMinor).toBe(160_000)
  })
})
