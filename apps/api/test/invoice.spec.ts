import { db } from '@workspace/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { InvoiceService } from '../src/invoice/invoice.service'
import { PolicyService } from '../src/policy/policy.service'
import { ReceiptService } from '../src/receipt/receipt.service'
import { DocumentNumberService } from '../src/shared/document-number/document-number.service'
import { EventEmitterService } from '../src/shared/events/event-emitter.service'

import { capturePolicyActivation } from './policy-activation.fixture'

let restorePolicies = async () => {}
beforeAll(async () => {
  restorePolicies = await capturePolicyActivation()
})

/**
 * @workspace invoice service — deterministic §8.4 tax foot + §9 three-way
 * match against local Postgres.
 */

const suffix = Math.random().toString(36).slice(2, 8)
const actorId = `test-user-${suffix}`

const created: Record<string, string[]> = {
  invoice: [],
  po: [],
  vendor: [],
  policy: [],
  receipt: [],
}

const policyService = new PolicyService()
const invoiceService = new InvoiceService(
  policyService,
  new EventEmitterService(),
)

const receiptService = new ReceiptService(
  new DocumentNumberService(),
  new EventEmitterService(),
  invoiceService,
)

afterAll(async () => {
  await db.invoice.deleteMany({ where: { id: { in: created.invoice } } })
  await db.receipt.deleteMany({ where: { id: { in: created.receipt } } })
  await db.purchaseOrder.deleteMany({ where: { id: { in: created.po } } })
  await db.vendor.deleteMany({ where: { id: { in: created.vendor } } })
  await db.policy.deleteMany({ where: { id: { in: created.policy } } })
  await restorePolicies()
  await db.$disconnect()
})

async function makeVendor() {
  const vendor = await db.vendor.create({
    data: {
      name: `Vendor ${suffix}`,
      status: 'active',
      taxId: `TAX-${suffix}`,
    },
  })
  created.vendor.push(vendor.id)
  return vendor
}

async function makePo(vendorId: string, totalMinor: number, tag: string) {
  const po = await db.purchaseOrder.create({
    data: {
      poNumber: `PO-INV-${tag}-${suffix}`,
      vendorId,
      status: 'issued',
      totalMinor,
      committedMinor: totalMinor,
      issuedBy: actorId,
    },
  })
  created.po.push(po.id)
  return po
}

const line = { amountMinor: 100_000, class: 'goods' as const }

describe('Deterministic tax (§8.4)', () => {
  it('computes VAT + EWT foot for an invoice against the default PH policy', async () => {
    const comp = await invoiceService.compute({ lines: [line] })
    expect(comp.vatMinor).toBe(12_000) // 12% of ₱1,000.00
    expect(comp.ewtMinor).toBe(1_000) // 1% goods
    expect(comp.netPayableMinor).toBe(100_000 + 12_000 - 1_000)
  })

  it('honours a configured taxRule policy (config-over-fork)', async () => {
    const policy = await policyService.create({
      name: `Tax ${suffix}`,
      kind: 'taxRule',
      updatedBy: actorId,
      config: { vatRateBps: 1200, ewtRatesBps: { goods: 100, services: 300 } },
    })
    created.policy.push(policy.id)
    const comp = await invoiceService.compute({ lines: [line] })
    expect(comp.vatMinor).toBe(12_000)
    expect(comp.ewtMinor).toBe(1_000)
    expect(comp.taxPolicyVersion).toBe(`policy:${policy.id}@v${policy.version}`)
  })
})

describe('Three-way match + invoice registration', () => {
  it('registers a clean invoice as awaiting_receipt until goods arrive, then matches', async () => {
    const vendor = await makeVendor()
    const po = await db.purchaseOrder.create({
      data: {
        poNumber: `PO-INV-3W-${suffix}`,
        vendorId: vendor.id,
        status: 'issued',
        totalMinor: 100_000,
        committedMinor: 100_000,
        issuedBy: actorId,
        lines: {
          create: [
            {
              lineNo: 1,
              description: 'A4 bond paper',
              quantity: 10,
              unitPriceMinor: 10_000,
              lineTotalMinor: 100_000,
            },
          ],
        },
      },
    })
    created.po.push(po.id)

    const { invoice, match } = await invoiceService.register({
      vendorId: vendor.id,
      number: `INV-OK-${suffix}`,
      poId: po.id,
      lines: [line],
    })
    created.invoice.push((invoice as { id: string }).id)

    expect((invoice as { amountMinor: number }).amountMinor).toBe(100_000)
    expect((invoice as { vatMinor: number }).vatMinor).toBe(12_000)
    expect((invoice as { ewtMinor: number }).ewtMinor).toBe(1_000)
    // Clean against the PO but no goods booked yet — parked, not an exception.
    expect((invoice as { status: string }).status).toBe('received')
    expect(match?.outcome).toBe('awaiting_receipt')

    // §8.1 goods arrive — the receipt re-matches the parked invoice.
    const { receipt, rematch } = await receiptService.record({
      poId: po.id,
      lines: [{ lineNo: 1, description: 'A4 bond paper', quantity: 10 }],
      recordedBy: actorId,
    })
    created.receipt.push((receipt as { id: string }).id)
    expect(rematch.matched).toBe(1)

    const after = await db.invoice.findUnique({
      where: { id: (invoice as { id: string }).id },
    })
    expect(after?.status).toBe('matched')
    const stored = after?.matchResult as {
      outcome: string
      receivedValueMinor: number
    }
    expect(stored.outcome).toBe('matched')
    expect(stored.receivedValueMinor).toBe(100_000)
  })

  it('flags an amount variance beyond tolerance as an exception', async () => {
    const vendor = await makeVendor()
    const po = await makePo(vendor.id, 80_000, 'amt') // invoice is 100_000

    const { invoice, match } = await invoiceService.register({
      vendorId: vendor.id,
      number: `INV-002-${suffix}`,
      poId: po.id,
      lines: [line],
    })
    created.invoice.push((invoice as { id: string }).id)

    expect((invoice as { status: string }).status).toBe('exception')
    expect(match?.outcome).toBe('amount_mismatch')
    expect(match?.amountMatched).toBe(false)
  })

  it('flags a vendor mismatch as an exception', async () => {
    const poVendor = await makeVendor()
    const otherVendor = await makeVendor()
    const po = await makePo(poVendor.id, 100_000, 'vm')

    const { invoice, match } = await invoiceService.register({
      vendorId: otherVendor.id,
      number: `INV-003-${suffix}`,
      poId: po.id,
      lines: [line],
    })
    created.invoice.push((invoice as { id: string }).id)

    expect((invoice as { status: string }).status).toBe('exception')
    expect(match?.outcome).toBe('vendor_mismatch')
    expect(match?.vendorMatched).toBe(false)
  })

  it('dedupes a re-ingested [vendor, number] to the existing invoice', async () => {
    const vendor = await makeVendor()
    const first = await invoiceService.register({
      vendorId: vendor.id,
      number: `INV-004-${suffix}`,
      lines: [line],
    })
    created.invoice.push((first.invoice as { id: string }).id)

    const again = await invoiceService.register({
      vendorId: vendor.id,
      number: `INV-004-${suffix}`,
      lines: [line],
    })
    expect((again.invoice as { id: string }).id).toBe(
      (first.invoice as { id: string }).id,
    )
  })
})
