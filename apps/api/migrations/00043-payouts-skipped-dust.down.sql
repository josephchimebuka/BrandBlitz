-- Revert skipped_dust payouts status.
-- Rows marked skipped_dust are returned to pending for manual handling.

UPDATE payouts
SET status = 'pending',
    error_message = ''
WHERE status = 'skipped_dust';

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_status_check;
ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_amount_positive;
ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_failed_requires_message;

ALTER TABLE payouts
  ADD CONSTRAINT payouts_status_check
  CHECK (status IN (
    'pending',
    'processing',
    'completed',
    'fee_bump_pending',
    'fee_bump_failed',
    'failed'
  ));

ALTER TABLE payouts
  ADD CONSTRAINT payouts_amount_positive
  CHECK (amount_stroops > 0);

ALTER TABLE payouts
  ADD CONSTRAINT payouts_failed_requires_message
  CHECK ((status = 'failed') = (LENGTH(error_message) > 0));
