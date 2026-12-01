import { BadRequestException, ConflictException } from '@nestjs/common'
import { db } from '@workspace/db'
import { afterAll, describe, expect, it } from 'vitest'
import { BudgetService } from '../src/budget/budget.service'
import { ErpService } from '../src/erp/erp.service'
import { InvoiceService } from '../src/invoice/invoice.service'
import { PaymentRunService } from '../src/payment-run/payment-run.service'
import { PolicyService } from '../src/policy/policy.service'
import { ReceiptService } from '../src/receipt/receipt.service'
import { DocumentNumberService } from '../src/shared/document-number/document-number.service'
import { EventEmitterService } from '../src/shared/events/event-emitter.service'
import { VendorService } from '../src/vendor/vendor.service'

/**
 * Payment reservations and ERP dispatch (§8.5, §8.6):
 *
 * - claims are reservations: voided runs and terminally reconciled lines
 *   release their invoices for replacement runs; paid invoices never return;
 * - reconciliation is serialized per run with planned→terminal-only line
 *   transitions; concurrent closes cannot strand the run;
 * - ERP exports survive reconciliation as frozen artifacts, and settled
 *   pushes are refused before any second provider POST.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const maker = `maker-pr-${suffix}`
const checker = `checker-pr-${suffix}`

const created: Record<string, string[]> = {
  run: [],
  invoice: [],
  po: [],
  vendor: [],
  receipt: [],
  erpExport: [],
  requisition: [],
  budget: [],
}

const numbers = new DocumentNumberService()
const events = new EventEmitterService()
const invoiceService = new InvoiceService(new PolicyService(), events)
const receipts = new ReceiptService(numbers, events, invoiceService)
const vendors = new VendorService()
const runs = new PaymentRunService(numbers)
const erp = new ErpService(events)

afterAll(async () => {
  await db.erpJournalExport.deleteMany({
    where: { id: { in: created.erpExport } },
  })
  await db.paymentRun.deleteMany({ where: { id: { in: created.run } } })
  await db.invoice.deleteMany({ where: { id: { in: created.invoice } } })
  await db.receipt.deleteMany({ where: { id: { in: created.receipt } } })
  await db.purchaseOrder.deleteMany({ where: { id: { in: created.po } } })
  await db.requisition.deleteMany({
    where: { id: { in: created.requisition } },
  })
  await db.budget.deleteMany({ where: { id: { in: created.budget } } })
  await db.vendor.deleteMany({ where: { id: { in: created.vendor } } })
  await db.$disconnect()
})

async function makeVendorBanked(tag: string) {
  const vendor = await db.vendor.create({
    data: { name: `PR Vendor ${tag} ${suffix}`, status: 'active' },
  })
  created.vendor.push(vendor.id)
  const account = {
    bank: 'BDO',
    holder: `PR Vendor ${tag} ${suffix}`,
    accountNo: `pr-${tag}-${suffix}`.slice(0, 20),
  }
  await vendors.verifyBankAccount(vendor.id, account, `${maker}-bank-maker`)
  await vendors.verifyBankAccount(vendor.id, account, `${maker}-bank-checker`)
  return vendor
}

async function makeMatchedInvoice(vendorId: string, tag: string) {
  const po = await db.purchaseOrder.create({
    data: {
      poNumber: `PO-PR-${tag}-${suffix}`,
      vendorId,
      status: 'issued',
      totalMinor: 100_000,
      committedMinor: 100_000,
      issuedBy: maker,
      lines: {
        create: [
          {
            lineNo: 1,
            description: 'goods',
            quantity: 10,
            unitPriceMinor: 10_000,
            lineTotalMinor: 100_000,
          },
        ],
      },
    },
  })
  created.po.push(po.id)
  const { receipt } = await receipts.record({
    poId: po.id,
    lines: [{ lineNo: 1, description: 'goods', quantity: 10 }],
    recordedBy: maker,
  })
  created.receipt.push((receipt as { id: string }).id)
  const { invoice } = await invoiceService.register({
    vendorId,
    number: `INV-PR-${tag}-${suffix}`,
    poId: po.id,
    lines: [{ amountMinor: 100_000, class: 'goods' }],
  })
  created.invoice.push((invoice as { id: string }).id)
  expect((invoice as { status: string }).status).toBe('matched')
  return invoice as { id: string }
}

async function makeExecutedRun(invoiceIds: string[]) {
  const { run } = await runs.create({ invoiceIds }, maker)
  created.run.push(run.id)
  await runs.approve(run.id, checker)
  return runs.execute(run.id, checker)
}

describe('Claim release (§8.6 reservations)', () => {
  it('releases voided runs so a replacement run can proceed', async () => {
    const vendor = await makeVendorBanked('void')
    const inv = await makeMatchedInvoice(vendor.id, 'void')

    const first = await runs.create({ invoiceIds: [inv.id] }, maker)
    created.run.push(first.run.id)
    await expect(runs.create({ invoiceIds: [inv.id] }, maker)).rejects.toThrow(
      ConflictException,
    )

    await runs.voidRun(first.run.id, 'finance-checker', 'replace failed run')
    const replacement = await runs.create({ invoiceIds: [inv.id] }, maker)
    created.run.push(replacement.run.id)
    expect(replacement.run.status).toBe('draft')
  })

  it('requires a different checker to void an approved run', async () => {
    const vendor = await makeVendorBanked('approved-void')
    const inv = await makeMatchedInvoice(vendor.id, 'approved-void')
    const { run } = await runs.create({ invoiceIds: [inv.id] }, maker)
    created.run.push(run.id)
    await runs.approve(run.id, checker)

    await expect(
      runs.voidRun(run.id, maker, 'maker changed their mind'),
    ).rejects.toThrow(/maker cannot override/i)
    const voided = await runs.voidRun(
      run.id,
      checker,
      'checker cancelled after review',
    )
    expect(voided.status).toBe('voided')
    expect(voided.voidedBy).toBe(checker)
    expect(voided.voidReason).toBe('checker cancelled after review')
  })

  it('releases dishonored lines but never paid invoices', async () => {
    const vendor = await makeVendorBanked('dish')
    const inv = await makeMatchedInvoice(vendor.id, 'dish')
    const executed = await makeExecutedRun([inv.id])
    const line = (await runs.detail(executed.id)).lines[0]
    if (!line) throw new Error('expected a line')

    await runs.reconcile(executed.id, line.id, 'dishonored')
    expect((await invoiceService.detail(inv.id)).status).toBe('matched')
    const replacement = await runs.create({ invoiceIds: [inv.id] }, maker)
    created.run.push(replacement.run.id)

    // A paid invoice is consumed permanently, not released.
    const vendor2 = await makeVendorBanked('paid')
    const inv2 = await makeMatchedInvoice(vendor2.id, 'paid')
    const executed2 = await makeExecutedRun([inv2.id])
    const line2 = (await runs.detail(executed2.id)).lines[0]
    if (!line2) throw new Error('expected a line')
    await runs.reconcile(executed2.id, line2.id, 'paid')
    await expect(runs.create({ invoiceIds: [inv2.id] }, maker)).rejects.toThrow(
      BadRequestException,
    )
  })
})

describe('Reconciliation terminal rules (§8.6)', () => {
  it('refuses to move an already decided line', async () => {
    const vendor = await makeVendorBanked('decided')
    const a = await makeMatchedInvoice(vendor.id, 'decided-a')
    const b = await makeMatchedInvoice(vendor.id, 'decided-b')
    const executed = await makeExecutedRun([a.id, b.id])
    const lines = (await runs.detail(executed.id)).lines
    const line = lines.find((l) => l.invoiceId === a.id)
    if (!line) throw new Error('expected a line')

    await runs.reconcile(executed.id, line.id, 'paid')
    await expect(
      runs.reconcile(executed.id, line.id, 'rejected'),
    ).rejects.toThrow(/already reconciled/)
    // The paid invoice was not rewritten by the refused transition.
    expect((await invoiceService.detail(a.id)).status).toBe('paid')
    expect((await runs.detail(executed.id)).status).toBe('executed')
  })

  it('closes the run exactly once under concurrent reconciliations', async () => {
    const vendor = await makeVendorBanked('conc')
    const a = await makeMatchedInvoice(vendor.id, 'conc-a')
    const b = await makeMatchedInvoice(vendor.id, 'conc-b')
    const executed = await makeExecutedRun([a.id, b.id])
    const lines = (await runs.detail(executed.id)).lines
    if (lines.length !== 2) throw new Error('expected two lines')

    const outcomes = await Promise.all(
      lines.map((line) => runs.reconcile(executed.id, line.id, 'paid')),
    )
    expect(outcomes).toHaveLength(2)
    expect((await runs.detail(executed.id)).status).toBe('reconciled')
  })
})

describe('Per-PO settlement ledger (§9)', () => {
  const budgetService = new BudgetService()

  /**
   * A budget with two live commitments: the 100_000 PO under test and a
   * 60_000 sibling PO, both frozen on the budget row the way PO issue
   * writes them.
   */
  async function makeLedgerFixture(tag: string) {
    const vendor = await makeVendorBanked(`ledger-${tag}`)
    const budget = await db.budget.create({
      data: {
        name: `Ledger ${tag} ${suffix}`,
        costCenter: `LDG-${tag}-${suffix}`,
        period: '2026-12',
        currencyCode: 'PHP',
        limitMinor: 1_000_000_00,
        committedMinor: 160_000,
      },
    })
    created.budget.push(budget.id)
    const requisition = await db.requisition.create({
      data: {
        requestNumber: `REQ-LDG-${tag}-${suffix}`,
        requestedBy: maker,
        status: 'approved',
        costCenter: budget.costCenter,
        budgetId: budget.id,
      },
    })
    created.requisition.push(requisition.id)
    const po = await db.purchaseOrder.create({
      data: {
        poNumber: `PO-LDG-${tag}-${suffix}`,
        requisitionId: requisition.id,
        vendorId: vendor.id,
        status: 'issued',
        totalMinor: 100_000,
        committedMinor: 100_000,
        issuedBy: maker,
        lines: {
          create: [
            {
              lineNo: 1,
              description: 'goods',
              quantity: 10,
              unitPriceMinor: 10_000,
              lineTotalMinor: 100_000,
            },
          ],
        },
      },
    })
    created.po.push(po.id)
    const sibling = await db.purchaseOrder.create({
      data: {
        poNumber: `PO-LDG-${tag}-SIB-${suffix}`,
        requisitionId: requisition.id,
        vendorId: vendor.id,
        status: 'confirmed',
        totalMinor: 60_000,
        committedMinor: 60_000,
        issuedBy: maker,
        lines: {
          create: [
            {
              lineNo: 1,
              description: 'sibling goods',
              quantity: 1,
              unitPriceMinor: 60_000,
              lineTotalMinor: 60_000,
            },
          ],
        },
      },
    })
    created.po.push(sibling.id)
    return { vendor, budget, po, sibling }
  }

  async function receiveAndInvoice(
    f: Awaited<ReturnType<typeof makeLedgerFixture>>,
    invoiceNumber: string,
    amountMinor: number,
    allowPartial = false,
    // The first invoice books the full goods receipt; later invoices draw on
    // the value that receipt already delivered (the over-receipt gate blocks
    // recording the same ordered quantity twice).
    receive = true,
  ) {
    if (receive) {
      const { receipt } = await receipts.record({
        poId: f.po.id,
        lines: [{ lineNo: 1, description: 'goods', quantity: 10 }],
        recordedBy: maker,
      })
      created.receipt.push((receipt as { id: string }).id)
    }
    const { invoice } = await invoiceService.register({
      vendorId: f.vendor.id,
      number: invoiceNumber,
      poId: f.po.id,
      lines: [{ amountMinor, class: 'goods' }],
      ...(allowPartial ? { allowPartial: true } : {}),
    })
    created.invoice.push((invoice as { id: string }).id)
    return invoice as { id: string; status: string }
  }

  it('caps the budget release at the PO commitment when a tolerance over-bill settles', async () => {
    const f = await makeLedgerFixture('cap')
    // 104_000 against a 100_000 PO: within the ±5% match tolerance, so it
    // registers as matched and pays for more than the PO ever committed.
    const invoice = await receiveAndInvoice(f, `INV-LDG-CAP-${suffix}`, 104_000)
    expect(invoice.status).toBe('matched')

    const run = await makeExecutedRun([invoice.id])
    const line = (await runs.detail(run.id)).lines[0]
    if (!line) throw new Error('expected a line')
    await runs.reconcile(run.id, line.id, 'paid')

    // The PO records the full payment; the budget released only this PO's
    // own 100_000 — the sibling's 60_000 commitment was not eaten.
    expect(
      await db.purchaseOrder.findUniqueOrThrow({ where: { id: f.po.id } }),
    ).toMatchObject({ committedMinor: 100_000, settledMinor: 104_000 })
    expect(
      await db.budget.findUniqueOrThrow({ where: { id: f.budget.id } }),
    ).toMatchObject({ committedMinor: 60_000, spentMinor: 104_000 })

    // The over-settlement is recorded, not floored away: reconciliation
    // flags it as drift plus a per-PO issue instead of hiding it.
    const report = await budgetService.reconciliation(f.budget.id)
    expect(report.issues).toContain(
      `${f.po.poNumber} settled exceeds its commitment by 4000`,
    )
    expect(report.committedDriftMinor).toBe(4_000)
    expect(report.spentDriftMinor).toBe(0)
    expect(report.ok).toBe(false)
  })

  it('serializes concurrent settlements of one PO and leaves the sibling commitment intact', async () => {
    const f = await makeLedgerFixture('race')
    // Two partial invoices fill the PO exactly; each holds a claim on a
    // different run, so both settlements race for the same PO row.
    const first = await receiveAndInvoice(
      f,
      `INV-LDG-RACE-1-${suffix}`,
      60_000,
      true,
    )
    const second = await receiveAndInvoice(
      f,
      `INV-LDG-RACE-2-${suffix}`,
      40_000,
      true,
      false,
    )
    expect(first.status).toBe('matched')
    expect(second.status).toBe('matched')

    const runA = await makeExecutedRun([first.id])
    const runB = await makeExecutedRun([second.id])
    const lineA = (await runs.detail(runA.id)).lines[0]
    const lineB = (await runs.detail(runB.id)).lines[0]
    if (!lineA || !lineB) throw new Error('expected lines')

    await Promise.all([
      runs.reconcile(runA.id, lineA.id, 'paid'),
      runs.reconcile(runB.id, lineB.id, 'paid'),
    ])

    expect(
      await db.purchaseOrder.findUniqueOrThrow({ where: { id: f.po.id } }),
    ).toMatchObject({ committedMinor: 100_000, settledMinor: 100_000 })
    expect(
      await db.budget.findUniqueOrThrow({ where: { id: f.budget.id } }),
    ).toMatchObject({ committedMinor: 60_000, spentMinor: 100_000 })
    expect((await runs.detail(runA.id)).status).toBe('reconciled')
    expect((await runs.detail(runB.id)).status).toBe('reconciled')

    // All three layers agree: counters, PO columns and paid invoices.
    const report = await budgetService.reconciliation(f.budget.id)
    expect(report).toMatchObject({
      committedDriftMinor: 0,
      spentDriftMinor: 0,
      ok: true,
    })
    expect(report.issues).toEqual([])
  })
})

describe('ERP artifacts across reconciliation (§8.5)', () => {
  it('exports and reads manifests after the run reconciles', async () => {
    const vendor = await makeVendorBanked('erp')
    const inv = await makeMatchedInvoice(vendor.id, 'erp')
    const executed = await makeExecutedRun([inv.id])

    const first = await erp.exportRun(executed.id, 'finance-erp')
    created.erpExport.push(first.export.id)
    expect(first.created).toBe(true)

    const line = (await runs.detail(executed.id)).lines[0]
    if (!line) throw new Error('expected a line')
    await runs.reconcile(executed.id, line.id, 'paid')
    expect((await runs.detail(executed.id)).status).toBe('reconciled')

    // Export and manifest stay available once reconciled.
    const again = await erp.exportRun(executed.id, 'finance-erp')
    expect(again.created).toBe(false)
    expect(again.export.id).toBe(first.export.id)
    const viewed = await erp.manifest(first.export.id)
    expect(viewed.json).toBe(first.json)
  })

  it('serves the frozen artifact after master-data edits', async () => {
    const vendor = await makeVendorBanked('frozen')
    const inv = await makeMatchedInvoice(vendor.id, 'frozen')
    const executed = await makeExecutedRun([inv.id])
    const exported = await erp.exportRun(executed.id, 'finance-erp')
    created.erpExport.push(exported.export.id)

    await db.vendor.update({
      where: { id: vendor.id },
      data: { name: `Renamed ${suffix}`, taxId: '000-000-000-000' },
    })
    const viewed = await erp.manifest(exported.export.id)
    expect(viewed.json).toBe(exported.json)
    expect(viewed.json).toContain(`PR Vendor frozen ${suffix}`)
  })

  it('retains ambiguous QBO failures for manual acknowledgement', async () => {
    const vendor = await makeVendorBanked('qbo-failed')
    const inv = await makeMatchedInvoice(vendor.id, 'qbo-failed')
    const executed = await makeExecutedRun([inv.id])
    const exported = await erp.exportRun(executed.id, 'finance-erp')
    created.erpExport.push(exported.export.id)

    const ready = await erp.prepareQboPush(exported.export.id, 'finance-qbo')
    const failed = await erp.markQboPushFailed(
      exported.export.id,
      ready.claimId,
      'connection reset after write',
    )
    expect(failed.dispatchFailure).toMatch(/connection reset/)
    await expect(
      erp.prepareQboPush(exported.export.id, 'finance-qbo-2'),
    ).rejects.toThrow(/ambiguous QBO dispatch/)

    await expect(
      erp.acknowledge(
        {
          exportId: exported.export.id,
          status: 'posted',
          externalRef: 'QB-MANUAL-1',
        },
        'finance-reviewer',
      ),
    ).rejects.toThrow(/explicit manual resolution/)

    await expect(
      erp.acknowledge(
        {
          exportId: exported.export.id,
          status: 'posted',
          externalRef: 'QB-MANUAL-1',
          resolveDispatchClaim: true,
        },
        'finance-qbo',
      ),
    ).rejects.toThrow(/maker and manual-resolution checker/i)

    const resolved = await erp.acknowledge(
      {
        exportId: exported.export.id,
        status: 'posted',
        externalRef: 'QB-MANUAL-1',
        resolveDispatchClaim: true,
      },
      'finance-reviewer',
    )
    expect(resolved.status).toBe('posted')
    expect(resolved.dispatchResolvedBy).toBe('finance-reviewer')
  })

  it('refuses a second push once the export settles, before any POST', async () => {
    const vendor = await makeVendorBanked('push')
    const inv = await makeMatchedInvoice(vendor.id, 'push')
    const executed = await makeExecutedRun([inv.id])
    const exported = await erp.exportRun(executed.id, 'finance-erp')
    created.erpExport.push(exported.export.id)

    const ready = await erp.prepareQboPush(exported.export.id, 'finance-qbo')
    expect(typeof ready.json).toBe('string')
    await expect(
      erp.prepareQboPush(exported.export.id, 'finance-qbo-2'),
    ).rejects.toThrow(/already being pushed/)

    await erp.completeQboPush(exported.export.id, ready.claimId, 'QB-JE-1')
    await expect(
      erp.prepareQboPush(exported.export.id, 'finance-qbo-2'),
    ).rejects.toThrow(/already posted/)
  })
})
