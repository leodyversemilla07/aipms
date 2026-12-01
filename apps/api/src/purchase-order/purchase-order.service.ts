import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { containsInsensitive, db, Prisma } from '@workspace/db'
import { evaluateVendorGate } from '../policy/policy-engine'
import { DocumentNumberService } from '../shared/document-number/document-number.service'
import { EventEmitterService } from '../shared/events/event-emitter.service'
import { lockScope, lockSelection } from '../shared/locks'
import {
  assertDatabaseInt,
  assertSingleCurrency,
  normalizeCurrencyCode,
} from '../shared/money/minor-units'
import { paginate } from '../trpc/list-input'

export type PurchaseOrderWith = Prisma.PurchaseOrderGetPayload<{
  include: { lines: true }
}>

export interface IssueInput {
  requisitionId: string
  vendorId: string
  terms?: Record<string, unknown>
}

export type IssueResult =
  | { outcome: 'ISSUED'; purchaseOrder: PurchaseOrderWith }
  | { outcome: 'NEED_APPROVAL'; vendorId: string; requisitionId: string }

/** True when a Prisma unique-constraint error is a sequential-number race. */
function isSequentialNumberRace(error: unknown): boolean {
  return (
    error != null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  )
}

function linesFromAwardedQuote(
  quote: { id: string; totalMinor: number | null; lines: Prisma.JsonValue },
  currencyCode: string,
) {
  if (quote.totalMinor == null) {
    throw new ConflictException('Accepted quote has no commercial total')
  }
  const totalMinor = assertDatabaseInt(quote.totalMinor, 'Accepted quote total')
  if (totalMinor <= 0) {
    throw new BadRequestException('Accepted quote total must be positive')
  }
  if (!Array.isArray(quote.lines) || quote.lines.length === 0) {
    return [
      {
        lineNo: 1,
        sku: null,
        description: `Awarded quote ${quote.id}`,
        quantity: 1,
        unit: 'ea',
        unitPriceMinor: totalMinor,
        currencyCode,
        lineTotalMinor: totalMinor,
      },
    ]
  }

  const lines = quote.lines.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('Accepted quote contains invalid lines')
    }
    const line = value as Record<string, unknown>
    const amountMinor = assertDatabaseInt(
      Number(line.amountMinor),
      `Accepted quote line ${index + 1} amount`,
    )
    const suppliedQuantity = Number(line.quantity)
    const suppliedUnitPrice = Number(line.unitPriceMinor)
    const useSuppliedBreakdown =
      Number.isSafeInteger(suppliedQuantity) &&
      suppliedQuantity > 0 &&
      Number.isSafeInteger(suppliedUnitPrice) &&
      suppliedUnitPrice >= 0 &&
      suppliedQuantity * suppliedUnitPrice === amountMinor
    return {
      lineNo: index + 1,
      sku: typeof line.sku === 'string' ? line.sku : null,
      description:
        typeof line.description === 'string' && line.description.trim()
          ? line.description.trim()
          : `Awarded quote line ${index + 1}`,
      quantity: useSuppliedBreakdown ? suppliedQuantity : 1,
      unit: 'ea',
      unitPriceMinor: useSuppliedBreakdown ? suppliedUnitPrice : amountMinor,
      currencyCode,
      lineTotalMinor: amountMinor,
    }
  })
  const lineTotal = assertDatabaseInt(
    lines.reduce((sum, line) => sum + line.lineTotalMinor, 0),
    'Accepted quote line total',
  )
  if (lineTotal !== totalMinor) {
    throw new BadRequestException(
      'Accepted quote lines do not equal its commercial total',
    )
  }
  return lines
}

@Injectable()
export class PurchaseOrderService {
  constructor(
    private readonly numbers: DocumentNumberService,
    private readonly events: EventEmitterService,
  ) {}

  async detail(id: string): Promise<PurchaseOrderWith> {
    const po = await db.purchaseOrder.findUnique({
      where: { id },
      include: { lines: true },
    })
    if (!po) throw new NotFoundException(`PurchaseOrder ${id} not found`)
    return po
  }

  async list(input: {
    q?: string
    sort?: string
    dir?: 'asc' | 'desc'
    page: number
    pageSize: number
  }) {
    const { skip, take } = paginate(input)
    const where: Prisma.PurchaseOrderWhereInput = {}
    if (input.q) {
      where.OR = [
        { poNumber: containsInsensitive(input.q) },
        { vendorId: containsInsensitive(input.q) },
      ]
    }
    const primaryOrderBy: Prisma.PurchaseOrderOrderByWithRelationInput = (
      {
        poNumber: { poNumber: input.dir },
        createdAt: { createdAt: input.dir },
        status: { status: input.dir },
        totalMinor: { totalMinor: input.dir },
      } as Record<string, Prisma.PurchaseOrderOrderByWithRelationInput>
    )[input.sort ?? ''] ?? { createdAt: input.dir }
    const orderBy: Prisma.PurchaseOrderOrderByWithRelationInput[] = [
      primaryOrderBy,
      { id: 'desc' },
    ]

    const [rows, total] = await Promise.all([
      db.purchaseOrder.findMany({
        where,
        skip,
        take,
        orderBy,
        include: { lines: true },
      }),
      db.purchaseOrder.count({ where }),
    ])
    return { rows, total, facetCounts: {} }
  }

  async issue(
    input: IssueInput,
    actorId: string,
    outerTx?: Prisma.TransactionClient,
  ): Promise<IssueResult> {
    const contextDb = outerTx ?? db
    const requisition = await contextDb.requisition.findUnique({
      where: { id: input.requisitionId },
      include: { lines: true, approvals: true },
    })
    if (!requisition) {
      throw new NotFoundException('Requisition not found')
    }
    if (requisition.status !== 'approved') {
      throw new ConflictException(
        'Requisition must be approved before a PO is issued',
      )
    }
    const budgetId = requisition.budgetId
    if (!budgetId) {
      throw new ConflictException(
        'Requisition has no budget — cannot commit spend',
      )
    }

    const vendor = await contextDb.vendor.findUnique({
      where: { id: input.vendorId },
    })
    if (!vendor) throw new NotFoundException('Vendor not found')

    const attempt = async (tx: Prisma.TransactionClient) => {
      // Serialize issuance per requisition and revalidate mutable gates after
      // acquiring locks. Different idempotency keys must not double-order.
      await tx.$queryRaw(
        lockSelection(
          Prisma.sql`SELECT id FROM requisition WHERE id = ${input.requisitionId}`,
        ),
      )
      const requisition = await tx.requisition.findUnique({
        where: { id: input.requisitionId },
        include: { lines: true },
      })
      if (requisition?.status !== 'approved') {
        throw new ConflictException(
          'Requisition must be approved before a PO is issued',
        )
      }
      const budgetId = requisition.budgetId
      if (!budgetId) throw new ConflictException('Requisition has no budget')
      const existing = await tx.purchaseOrder.findFirst({
        where: {
          requisitionId: requisition.id,
          status: { not: 'cancelled' },
        },
      })
      if (existing)
        throw new ConflictException('Requisition already has a purchase order')

      const sourcingQuotes = await tx.quote.findMany({
        where: { requisitionId: requisition.id },
      })
      const acceptedQuotes = sourcingQuotes.filter(
        (quote) => quote.status === 'accepted',
      )
      if (sourcingQuotes.length > 0 && acceptedQuotes.length !== 1) {
        throw new ConflictException(
          'Sourced requisition requires exactly one accepted quote before PO issue',
        )
      }
      const awardedQuote = acceptedQuotes[0] ?? null
      if (awardedQuote && awardedQuote.vendorId !== input.vendorId) {
        throw new ConflictException(
          'PO vendor must match the vendor on the accepted quote',
        )
      }
      if (
        awardedQuote &&
        awardedQuote.validUntil != null &&
        awardedQuote.validUntil.getTime() < Date.now()
      ) {
        throw new ConflictException(
          'Accepted quote has expired — re-quote required before PO issue',
        )
      }

      await tx.$queryRaw(
        lockSelection(
          Prisma.sql`SELECT id FROM vendor WHERE id = ${input.vendorId}`,
        ),
      )
      const vendor = await tx.vendor.findUnique({
        where: { id: input.vendorId },
      })
      if (!vendor) throw new NotFoundException('Vendor not found')
      const vendorDecision = evaluateVendorGate(vendor.status)
      await tx.$queryRaw(
        lockSelection(Prisma.sql`SELECT id FROM budget WHERE id = ${budgetId}`),
      )
      // Vendor gate: BLACKLIST is a hard block; unqualified needs human approval.
      if (vendorDecision.outcome === 'BLOCK') {
        throw new ConflictException(vendorDecision.reason)
      }
      if (vendorDecision.outcome === 'NEED_APPROVAL') {
        const existingGate = await tx.approval.findFirst({
          where: {
            requisitionId: requisition.id,
            vendorId: vendor.id,
            kind: 'vendorGate',
            status: 'pending',
          },
        })
        if (!existingGate) {
          await tx.approval.create({
            data: {
              requisitionId: requisition.id,
              poId: null,
              vendorId: vendor.id,
              kind: 'vendorGate',
              gateOutcome: 'NEED_APPROVAL',
              route: (vendorDecision.approvers ?? []) as string[],
              citations: vendorDecision.citations as string[],
              status: 'pending',
              requestedBy: actorId,
              evidence: vendorDecision.reason,
            },
          })
        }
        return {
          outcome: 'NEED_APPROVAL',
          vendorId: vendor.id,
          requisitionId: requisition.id,
        } as const
      }

      // Budget commit — held in the same transaction, never read-then-write.
      const budget = await tx.budget.findUnique({
        where: { id: budgetId },
      })
      if (!budget) throw new NotFoundException('Budget not found')

      const currencyCode = assertSingleCurrency(
        requisition.lines.map((line) => line.currencyCode),
        'Requisition lines',
      )
      if (
        normalizeCurrencyCode(budget.currencyCode, 'Budget currency') !==
        currencyCode
      ) {
        throw new BadRequestException(
          'Requisition currency must match its budget currency',
        )
      }
      if (
        awardedQuote &&
        normalizeCurrencyCode(
          awardedQuote.currencyCode,
          'Accepted quote currency',
        ) !== currencyCode
      ) {
        throw new BadRequestException(
          'Accepted quote currency must match the requisition and budget',
        )
      }

      const poLines = awardedQuote
        ? linesFromAwardedQuote(awardedQuote, currencyCode)
        : requisition.lines.map((line, i) => ({
            lineNo: i + 1,
            sku: line.sku,
            description: line.description,
            quantity: line.quantity,
            unit: line.unit,
            unitPriceMinor: line.unitPriceMinor,
            currencyCode: normalizeCurrencyCode(
              line.currencyCode,
              `Requisition line ${i + 1} currency`,
            ),
            lineTotalMinor: line.lineTotalMinor,
          }))
      const totalMinor = assertDatabaseInt(
        poLines.reduce((sum, line) => sum + line.lineTotalMinor, 0),
        'Purchase order total',
      )
      if (
        budget.committedMinor + budget.spentMinor + totalMinor >
        budget.limitMinor
      ) {
        throw new ConflictException(
          'Budget overrun — commit would exceed the remaining limit',
        )
      }

      await lockScope(tx, 'purchase_order_number')
      const poNumber = await this.numbers.next('PO-', () =>
        tx.purchaseOrder
          .findFirst({
            orderBy: { poNumber: 'desc' },
            select: { poNumber: true },
          })
          .then((r) => r?.poNumber ?? null),
      )

      const purchaseOrder = await tx.purchaseOrder.create({
        data: {
          poNumber,
          requisitionId: requisition.id,
          awardedQuoteId: awardedQuote?.id ?? null,
          vendorId: vendor.id,
          status: 'issued',
          currencyCode,
          totalMinor,
          // The commitment is frozen at issue; settlement and cancellation
          // release against this per-PO figure, never against the total.
          committedMinor: totalMinor,
          terms: input.terms as Prisma.InputJsonValue | undefined,
          issuedBy: actorId,
          issuedAt: new Date(),
          lines: { create: poLines },
        },
        include: { lines: true },
      })

      await tx.budget.update({
        where: { id: budgetId },
        data: { committedMinor: { increment: totalMinor } },
      })

      await this.events.emit(
        {
          type: 'po.issued',
          entityType: 'PurchaseOrder',
          entityId: purchaseOrder.id,
          payload: {
            poNumber,
            vendorId: vendor.id,
            awardedQuoteId: awardedQuote?.id ?? null,
            totalMinor,
          },
        },
        tx,
      )

      return { outcome: 'ISSUED', purchaseOrder } as const
    }

    // §11 sequential PO number is read-then-write; under concurrency two
    // issues may pick the same next number. Retry on that unique-key race.
    // With an outer (idempotent/atomic) transaction a collision aborts the
    // whole transaction, so attempt once and let the caller retry the key.
    if (outerTx) return attempt(outerTx)
    for (let retries = 1; ; retries++) {
      try {
        return await db.$transaction((tx) => attempt(tx))
      } catch (error) {
        if (retries < 3 && isSequentialNumberRace(error)) continue
        throw error
      }
    }
  }

  async confirm(
    id: string,
    tx: Prisma.TransactionClient = db,
  ): Promise<PurchaseOrderWith> {
    const po = await tx.purchaseOrder.findUnique({
      where: { id },
      include: { lines: true },
    })
    if (!po) throw new NotFoundException(`PurchaseOrder ${id} not found`)
    if (po.status !== 'issued') {
      throw new ConflictException('Only an issued PO can be confirmed')
    }
    // Conditional update: concurrent transitions must not overwrite each other.
    const updated = await tx.purchaseOrder.updateMany({
      where: { id, status: 'issued' },
      data: { status: 'confirmed' },
    })
    if (updated.count !== 1) {
      throw new ConflictException(
        'Purchase order changed; reload before confirming',
      )
    }
    const confirmed = await tx.purchaseOrder.findUniqueOrThrow({
      where: { id },
      include: { lines: true },
    })
    await this.events.emit(
      {
        type: 'po.confirmed',
        entityType: 'PurchaseOrder',
        entityId: confirmed.id,
        payload: { status: 'confirmed' },
      },
      tx,
    )
    return confirmed
  }

  /** §10.1 — PO cancellation after vendor confirmation needs a human gate. */
  async requestCancellation(
    id: string,
    reason: string,
    requestedBy: string,
    tx: Prisma.TransactionClient = db,
  ) {
    await tx.$queryRaw(
      lockSelection(
        Prisma.sql`
      SELECT id FROM "purchaseOrder" WHERE id = ${id}`,
      ),
    )
    const po = await tx.purchaseOrder.findUnique({ where: { id } })
    if (!po) throw new NotFoundException(`PurchaseOrder ${id} not found`)
    if (po.status !== 'confirmed' && po.status !== 'issued') {
      throw new ConflictException('Only issued/confirmed POs can be cancelled')
    }
    const existing = await tx.approval.findFirst({
      where: { poId: po.id, kind: 'poCancellation', status: 'pending' },
      orderBy: { createdAt: 'asc' },
    })
    if (existing) return existing
    return tx.approval.create({
      data: {
        poId: po.id,
        requisitionId: po.requisitionId,
        kind: 'poCancellation',
        gateOutcome: 'NEED_APPROVAL',
        route: ['finance'],
        citations: ['policy:po-cancellation'],
        status: 'pending',
        requestedBy,
        evidence: reason,
      },
    })
  }
}
