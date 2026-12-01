-- Per-PO settlement ledger (§9): the frozen commitment and the settled
-- amount now live on the purchase order, so settlement and cancellation
-- can do per-PO arithmetic instead of trusting the incrementally maintained
-- budget counters.

ALTER TABLE "purchaseOrder" ADD COLUMN "committedMinor" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "purchaseOrder" ADD COLUMN "settledMinor" INTEGER NOT NULL DEFAULT 0;

-- Backfill from the source records only. The budget counters are NOT touched:
-- any drift they carry stays visible in budget.reconciliation as a deliberate
-- operator decision (docs/financial-corrections.md).
UPDATE "purchaseOrder" SET "committedMinor" = "totalMinor";

UPDATE "purchaseOrder" po
SET "settledMinor" = COALESCE(
  (SELECT SUM(i."amountMinor")
     FROM "invoice" i
    WHERE i."poId" = po.id
      AND i."status" = 'paid'),
  0);
