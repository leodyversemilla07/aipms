import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { db, isSqlite, Prisma } from '@workspace/db'
import { InvoiceService } from '../invoice/invoice.service'
import { EventEmitterService } from '../shared/events/event-emitter.service'
import { lockSelection } from '../shared/locks'
import {
  assertDatabaseInt,
  normalizeCurrencyCode,
} from '../shared/money/minor-units'
import type { ListInput, ListResult } from '../trpc/list-input'
import { paginate } from '../trpc/list-input'

export type DecideVerdict = 'approve' | 'reject' | 'override'

export interface DecideResult {
  approval: Prisma.ApprovalGetPayload<object>
  outcome: 'APPROVED' | 'REJECTED' | 'OVERRIDDEN' | 'PO_CANCELLED' | 'KEPT'
  requisitionStatus?: string
  poStatus?: string
}

/**
 * §10 gate resolution. Each pending Approval is a ticket in the exception
 * queue; a human decides it. Approving a gate lets the workflow proceed;
 * rejecting closes it; overriding (with a reason, never silent) records the
 * exception. Cancelling a PO releases its committed budget — the compensating
 * action for the issue-time commit (§13 saga shape).
 */
@Injectable()
export class ApprovalService {
  constructor(
    private readonly events: EventEmitterService,
    private readonly invoice: InvoiceService,
  ) {}
  /** Count-backed pending gate queue; always read with a bounded page. */
  async pendingList(
    input: Partial<Pick<ListInput, 'page' | 'pageSize'>> = {},
  ): Promise<
    ListResult<
      Prisma.ApprovalGetPayload<{
        include: { requisition: { include: { lines: true } } }
      }>
    >
  > {
    const { skip, take } = paginate({
      page: input.page ?? 1,
      pageSize: input.pageSize ?? 25,
    })
    const where = { status: 'pending' } as const
    return Promise.all([
      db.approval.findMany({
        where,
        include: {
          requisition: { include: { lines: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip,
        take,
      }),
      db.approval.count({ where }),
    ]).then(([rows, total]) => ({ rows, total, facetCounts: {} }))
  }

  async detail(id: string) {
    const approval = await db.approval.findUnique({
      where: { id },
      include: { requisition: { include: { lines: true } } },
    })
    if (!approval) throw new NotFoundException(`Approval ${id} not found`)
    return approval
  }

  async decide(
    id: string,
    verdict: DecideVerdict,
    actorId: string,
    evidence?: string,
    outerTx?: Prisma.TransactionClient,
  ): Promise<DecideResult> {
    const run = async (tx: Prisma.TransactionClient): Promise<DecideResult> => {
      const approval = await tx.approval.findUnique({ where: { id } })
      if (!approval) throw new NotFoundException(`Approval ${id} not found`)
      if (approval.status !== 'pending') {
        throw new ConflictException('Approval already decided')
      }
      if (verdict === 'override' && !evidence?.trim()) {
        throw new BadRequestException(
          'An explicit evidence reason is required to override an approval',
        )
      }

      // §10 authorization: the deciding actor must be a human whose role is on
      // the approval's route (or an admin). Unknown principals (e.g. the
      // service-token agent) can never decide human gates.
      const actor = await tx.user.findUnique({
        where: { id: actorId },
        select: { role: true },
      })
      if (!actor) {
        throw new ForbiddenException(
          `Principal ${actorId} is not authorized to decide approvals`,
        )
      }
      const route = (approval.route ?? []) as string[]
      if (actor.role !== 'admin' && !route.includes(actor.role)) {
        throw new ForbiddenException(
          `Role ${actor.role} is not on this approval's route (${route.join(', ') || 'admin only'})`,
        )
      }

      // Maker/checker: no principal may decide a gate they opened.
      if (approval.requestedBy === actorId) {
        throw new ForbiddenException(
          'Approval maker and checker must be different principals',
        )
      }

      const now = new Date()
      const decidedStatus =
        verdict === 'reject'
          ? 'rejected'
          : verdict === 'override'
            ? 'overridden'
            : 'approved'
      const changed = await tx.approval.updateMany({
        where: { id, status: 'pending' },
        data: {
          status: decidedStatus,
          decidedBy: actorId,
          decidedAt: now,
          evidence: evidence ?? null,
        },
      })
      if (changed.count !== 1) {
        throw new ConflictException('Approval changed; reload before deciding')
      }
      const updated = await tx.approval.findUniqueOrThrow({ where: { id } })
      await this.events.emit(
        {
          type: 'approval.decided',
          entityType: 'Approval',
          entityId: id,
          payload: { verdict, outcome: decidedStatus, kind: approval.kind },
        },
        tx,
      )

      // --- PO cancellation gate (§10.1) --------------------------------
      if (approval.kind === 'poCancellation') {
        if (verdict === 'reject') {
          return { approval: updated, outcome: 'KEPT' }
        }
        if (!approval.poId) {
          throw new ConflictException(
            'PO cancellation approval has no purchase order',
          )
        }
        // The row lock serialises the decision against a concurrent one.
        // SQLite serialises writers for the whole transaction, so the lock
        // statement is a no-op there.
        if (!isSqlite()) {
          await tx.$queryRaw(
            lockSelection(
              Prisma.sql`
            SELECT id FROM "purchaseOrder"
            WHERE id = ${approval.poId}`,
            ),
          )
        }
        const poBefore = await tx.purchaseOrder.findUnique({
          where: { id: approval.poId },
        })
        if (!poBefore) {
          throw new NotFoundException(
            `PurchaseOrder ${approval.poId} not found`,
          )
        }
        if (poBefore.status === 'cancelled') {
          return {
            approval: updated,
            outcome: 'KEPT',
            poStatus: poBefore.status,
          }
        }
        if (poBefore.status !== 'issued' && poBefore.status !== 'confirmed') {
          throw new ConflictException(
            `PO is ${poBefore.status} — only issued/confirmed POs can be cancelled`,
          )
        }
        if (approval.requisitionId !== poBefore.requisitionId) {
          throw new ConflictException(
            'Cancellation approval does not match the purchase order requisition',
          )
        }
        await this.invoice.assertPoCorrectionAllowed(poBefore.id, tx)
        const receipt = await tx.receipt.findFirst({
          where: { poId: poBefore.id, status: 'recorded' },
          select: { receiptNumber: true },
        })
        if (receipt) {
          throw new ConflictException(
            `PO has recorded receipt ${receipt.receiptNumber} — resolve its receipts before cancellation`,
          )
        }
        const po = await tx.purchaseOrder.update({
          where: { id: approval.poId },
          data: { status: 'cancelled' },
          include: { lines: true },
        })
        await this.invoice.reevaluateMatchedForPo(po.id, tx)
        // Release exactly what this PO still holds unspent: its frozen
        // commitment minus what settlement already moved to actual spend.
        // A paid invoice blocks cancellation above, so settled is normally
        // zero here. A negative result (corrupt or over-settled row) is not
        // clamped away — assertDatabaseInt fails the transaction closed.
        await this.releaseCommittedBudget(
          tx,
          po.requisitionId,
          po.committedMinor - po.settledMinor,
          po.currencyCode,
        )
        await this.events.emit(
          {
            type: 'po.cancelled',
            entityType: 'PurchaseOrder',
            entityId: approval.poId,
            payload: { status: 'cancelled' },
          },
          tx,
        )
        return {
          approval: updated,
          outcome: 'PO_CANCELLED',
          poStatus: po.status,
        }
      }

      // --- Vendor qualification gate (§10.1) ---------------------------
      if (approval.kind === 'vendorGate' && approval.vendorId) {
        if (verdict === 'reject') {
          return { approval: updated, outcome: 'REJECTED' }
        }
        await tx.vendor.update({
          where: { id: approval.vendorId },
          data: { status: 'active' },
        })
        return {
          approval: updated,
          outcome: verdict === 'override' ? 'OVERRIDDEN' : 'APPROVED',
        }
      }

      // --- Requisition gates (threshold / budgetOverride / policyGate) -
      if (approval.requisitionId) {
        // §10.1, Finding 8: serialize sibling approval decisions on this requisition
        // so concurrent approvals on sibling gates never race or miscount pending gates.
        // SQLite serialises writers for the whole transaction.
        if (!isSqlite()) {
          await tx.$queryRaw(
            lockSelection(
              Prisma.sql`
            SELECT id FROM "requisition" WHERE id = ${approval.requisitionId}`,
            ),
          )
        }

        if (verdict === 'reject') {
          const req = await tx.requisition.update({
            where: { id: approval.requisitionId },
            data: { status: 'rejected', decidedAt: now },
          })
          await this.events.emit(
            {
              type: 'requisition.rejected',
              entityType: 'Requisition',
              entityId: approval.requisitionId,
              payload: { status: 'rejected' },
            },
            tx,
          )
          return {
            approval: updated,
            outcome: 'REJECTED',
            requisitionStatus: req.status,
          }
        }

        const [remainingPending, rejected] = await Promise.all([
          tx.approval.count({
            where: {
              requisitionId: approval.requisitionId,
              status: 'pending',
            },
          }),
          tx.approval.count({
            where: {
              requisitionId: approval.requisitionId,
              status: 'rejected',
            },
          }),
        ])
        const nextStatus =
          rejected > 0
            ? 'rejected'
            : remainingPending === 0
              ? 'approved'
              : 'submitted'
        const req = await tx.requisition.update({
          where: { id: approval.requisitionId },
          data: { status: nextStatus, decidedAt: now },
        })
        if (nextStatus === 'approved') {
          await this.events.emit(
            {
              type: 'requisition.approved',
              entityType: 'Requisition',
              entityId: approval.requisitionId,
              payload: { status: 'approved' },
            },
            tx,
          )
        }
        return {
          approval: updated,
          outcome: verdict === 'override' ? 'OVERRIDDEN' : 'APPROVED',
          requisitionStatus: req.status,
        }
      }

      return { approval: updated, outcome: 'KEPT' }
    }
    if (outerTx) return run(outerTx)
    return db.$transaction(run)
  }

  /**
   * Releases the PO's own unspent commitment (committed − settled) from the
   * budget. The caller computes the amount from the per-PO ledger columns;
   * this locks the budget and decrements it exactly, never below zero.
   */
  private async releaseCommittedBudget(
    tx: Prisma.TransactionClient,
    requisitionId: string | null,
    amountMinor: number,
    currencyCode: string,
  ) {
    assertDatabaseInt(amountMinor, 'Purchase order commitment')
    if (!requisitionId) return
    const req = await tx.requisition.findUnique({
      where: { id: requisitionId },
      select: { budgetId: true },
    })
    if (!req)
      throw new NotFoundException('Purchase order requisition not found')
    if (!req.budgetId) {
      throw new ConflictException('Purchase order requisition has no budget')
    }
    // The budget row is locked while it is committed against; SQLite
    // serialises writers for the whole transaction.
    if (!isSqlite()) {
      await tx.$queryRaw(
        lockSelection(
          Prisma.sql`
        SELECT id FROM budget WHERE id = ${req.budgetId}`,
        ),
      )
    }
    const budget = await tx.budget.findUnique({ where: { id: req.budgetId } })
    if (!budget) throw new NotFoundException('Purchase order budget not found')
    if (
      normalizeCurrencyCode(budget.currencyCode, 'Budget currency') !==
      normalizeCurrencyCode(currencyCode, 'Purchase order currency')
    ) {
      throw new ConflictException('Purchase order and budget currencies differ')
    }
    if (budget.committedMinor < amountMinor) {
      throw new ConflictException(
        'Budget commitment is inconsistent — reconcile it before cancelling the purchase order',
      )
    }
    await tx.budget.update({
      where: { id: req.budgetId },
      data: {
        committedMinor: { decrement: amountMinor },
      },
    })
  }
}
