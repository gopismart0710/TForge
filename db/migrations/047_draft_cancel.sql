-- Stage 5 drafts: a draft stock count, adjustment or transfer can be cancelled before it is approved.
-- Posted documents are never changed. Approval already refuses anything that is not a draft.
BEGIN;
ALTER TABLE stock_count DROP CONSTRAINT stock_count_status_check;
ALTER TABLE stock_count ADD CONSTRAINT stock_count_status_check CHECK (status IN ('DRAFT','POSTED','CANCELLED'));
ALTER TABLE stock_adjustment DROP CONSTRAINT stock_adjustment_status_check;
ALTER TABLE stock_adjustment ADD CONSTRAINT stock_adjustment_status_check CHECK (status IN ('DRAFT','POSTED','CANCELLED'));
ALTER TABLE stock_transfer DROP CONSTRAINT stock_transfer_status_check;
ALTER TABLE stock_transfer ADD CONSTRAINT stock_transfer_status_check CHECK (status IN ('DRAFT','APPROVED','IN_TRANSIT','RECEIVED','CANCELLED'));
COMMIT;
