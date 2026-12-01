import './no-database'
import { NotFoundException } from '@nestjs/common'
import type { Prisma } from '@workspace/db'
import { describe, expect, it, vi } from 'vitest'
import { BudgetService } from '../../src/budget/budget.service'

/**
 * The reconciliation report compares three layers without a database: the
 * stored budget counters against each PO's ledger columns, those columns
 * against the order totals and paid invoices behind them, and the per-PO
 * rule that settlement never exceeds the frozen commitment. These fixtures
 * pin the derivation; the integration spec checks it against real records.
 */
describe('budget commitment reconciliation', () => {
  const budget = {
    id: 'budget-1',
    name: 'Materials',
    costCenter: 'IT-PROD',
    period: '2026-01',
    currencyCode: 'PHP',
    limitMinor: 1_000_000,
    committedMinor: 160_000,
    spentMinor: 100_000,
    status: 'open',
    updatedAt: new Date(0),
  }

  function fixture(
    overrides: {
      budget?: object | null
      requisitions?: Array<{ id: string }>
      orders?: Array<{
        id: string
        poNumber: string
        status: string
        currencyCode: string
        totalMinor: number
        committedMinor: number
        settledMinor: number
      }>
      paid?: Array<{
        poId: string | null
        amountMinor: number
        currencyCode: string
      }>
    } = {},
  ) {
    const client = {
      budget: {
        findUnique: vi.fn(async () =>
          overrides.budget === undefined ? budget : overrides.budget,
        ),
      },
      requisition: {
        findMany: vi.fn(async () => overrides.requisitions ?? []),
      },
      purchaseOrder: {
        findMany: vi.fn(async () => overrides.orders ?? []),
      },
      invoice: {
        findMany: vi.fn(async () => overrides.paid ?? []),
      },
    }
    return {
      service: new BudgetService(),
      client: client as unknown as Prisma.TransactionClient,
      calls: client,
    }
  }

  it('refuses a budget that does not exist', async () => {
    const f = fixture({ budget: null })
    await expect(
      f.service.reconciliation('missing', f.client),
    ).rejects.toBeInstanceOf(NotFoundException)
  })

  it('derives committed and spent from the orders and paid invoices', async () => {
    const f = fixture({
      requisitions: [{ id: 'req-1' }],
      orders: [
        {
          id: 'po-1',
          poNumber: 'PO-1',
          status: 'issued',
          currencyCode: 'PHP',
          totalMinor: 160_000,
          committedMinor: 160_000,
          settledMinor: 100_000,
        },
      ],
      paid: [
        { poId: 'po-1', amountMinor: 60_000, currencyCode: 'PHP' },
        { poId: 'po-1', amountMinor: 40_000, currencyCode: 'PHP' },
      ],
      budget: { ...budget, committedMinor: 60_000, spentMinor: 100_000 },
    })

    const report = await f.service.reconciliation('budget-1', f.client)

    expect(report).toMatchObject({
      expectedCommittedMinor: 60_000,
      expectedSpentMinor: 100_000,
      committedDriftMinor: 0,
      spentDriftMinor: 0,
      ok: true,
    })
    expect(report.rows).toEqual([
      {
        purchaseOrderId: 'po-1',
        poNumber: 'PO-1',
        status: 'issued',
        currencyCode: 'PHP',
        committedMinor: 160_000,
        settledMinor: 100_000,
        remainingMinor: 60_000,
        sourceSettledMinor: 100_000,
        overSettledMinor: 0,
        live: true,
      },
    ])
  })

  it('excludes cancelled orders from the commitment but keeps their settlements', async () => {
    const f = fixture({
      requisitions: [{ id: 'req-1' }],
      orders: [
        {
          id: 'po-1',
          poNumber: 'PO-1',
          status: 'cancelled',
          currencyCode: 'PHP',
          totalMinor: 160_000,
          committedMinor: 160_000,
          settledMinor: 0,
        },
        {
          id: 'po-2',
          poNumber: 'PO-2',
          status: 'confirmed',
          currencyCode: 'PHP',
          totalMinor: 40_000,
          committedMinor: 40_000,
          settledMinor: 10_000,
        },
      ],
      paid: [{ poId: 'po-2', amountMinor: 10_000, currencyCode: 'PHP' }],
      budget: { ...budget, committedMinor: 30_000, spentMinor: 10_000 },
    })

    const report = await f.service.reconciliation('budget-1', f.client)

    expect(report.expectedCommittedMinor).toBe(30_000)
    expect(report.rows.map((row) => row.live)).toEqual([false, true])
    expect(report.ok).toBe(true)
  })

  it('reports stored drift without changing anything', async () => {
    const f = fixture({
      requisitions: [{ id: 'req-1' }],
      orders: [
        {
          id: 'po-1',
          poNumber: 'PO-1',
          status: 'issued',
          currencyCode: 'PHP',
          totalMinor: 160_000,
          committedMinor: 160_000,
          settledMinor: 0,
        },
      ],
    })

    const report = await f.service.reconciliation('budget-1', f.client)

    expect(report.expectedCommittedMinor).toBe(160_000)
    expect(report.expectedSpentMinor).toBe(0)
    expect(report.committedDriftMinor).toBe(0)
    expect(report.spentDriftMinor).toBe(100_000)
    expect(report.ok).toBe(false)
    expect(f.calls.budget.findUnique).toHaveBeenCalledTimes(1)
  })

  it('flags a currency mismatch instead of throwing on malformed legacy codes', async () => {
    const f = fixture({
      requisitions: [{ id: 'req-1' }],
      orders: [
        {
          id: 'po-1',
          poNumber: 'PO-1',
          status: 'issued',
          currencyCode: 'usd',
          totalMinor: 160_000,
          committedMinor: 160_000,
          settledMinor: 100_000,
        },
      ],
      paid: [{ poId: 'po-1', amountMinor: 100_000, currencyCode: 'bad' }],
    })

    const report = await f.service.reconciliation('budget-1', f.client)

    expect(report.issues).toEqual([
      'PO-1 uses usd',
      'PO-1 has an invoice in bad',
    ])
    expect(report.ok).toBe(false)
  })

  it('flags ledger columns that disagree with the source records', async () => {
    const f = fixture({
      requisitions: [{ id: 'req-1' }],
      orders: [
        {
          id: 'po-1',
          poNumber: 'PO-1',
          status: 'issued',
          currencyCode: 'PHP',
          totalMinor: 160_000,
          // Legacy drift: committed below the order total, settled above
          // what the paid invoices actually say.
          committedMinor: 150_000,
          settledMinor: 70_000,
        },
      ],
      paid: [{ poId: 'po-1', amountMinor: 60_000, currencyCode: 'PHP' }],
    })

    const report = await f.service.reconciliation('budget-1', f.client)

    expect(report.issues).toEqual([
      'PO-1 committed 150000 but its order total is 160000',
      'PO-1 settled 70000 but its paid invoices total 60000',
    ])
    expect(report.ok).toBe(false)
  })

  it('flags settlement that exceeds the frozen commitment', async () => {
    const f = fixture({
      requisitions: [{ id: 'req-1' }],
      orders: [
        {
          id: 'po-1',
          poNumber: 'PO-1',
          status: 'issued',
          currencyCode: 'PHP',
          totalMinor: 100_000,
          committedMinor: 100_000,
          settledMinor: 120_000,
        },
      ],
      paid: [{ poId: 'po-1', amountMinor: 120_000, currencyCode: 'PHP' }],
      // The budget released only the PO's own 100_000, so the stored
      // counters still balance — only the per-PO layer catches this.
      budget: { ...budget, committedMinor: 0, spentMinor: 120_000 },
    })

    const report = await f.service.reconciliation('budget-1', f.client)

    expect(report.issues).toEqual([
      'PO-1 settled exceeds its commitment by 20000',
    ])
    expect(report.rows[0]).toMatchObject({
      remainingMinor: -20_000,
      overSettledMinor: 20_000,
    })
    expect(report.committedDriftMinor).toBe(20_000)
    expect(report.ok).toBe(false)
  })

  it('returns an empty, inconsistent report when nothing is linked', async () => {
    const f = fixture()
    const report = await f.service.reconciliation('budget-1', f.client)
    expect(report.rows).toEqual([])
    expect(report.expectedCommittedMinor).toBe(0)
    expect(report.committedDriftMinor).toBe(160_000)
    expect(report.ok).toBe(false)
  })
})
