-- Add skipped_dust status for payouts below MIN_TRANSFERABLE (1 stroop).
-- Backfill historical pending dust rows so they are not retried forever.

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_status_check;
ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_status_check1;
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
    'failed',
    'sent',
    'confirmed',
    'skipped_dust'
  ));

ALTER TABLE payouts
  ADD CONSTRAINT payouts_amount_positive
  CHECK (amount_stroops > 0 OR status = 'skipped_dust');

ALTER TABLE payouts
  ADD CONSTRAINT payouts_failed_requires_message
  CHECK (
    ((status = 'failed') = (LENGTH(error_message) > 0))
    OR (status = 'skipped_dust' AND error_message = 'amount below MIN_TRANSFERABLE')
  );

UPDATE payouts
SET status = 'skipped_dust',
    error_message = 'amount below MIN_TRANSFERABLE'
WHERE status = 'pending'
  AND amount_stroops < 1;
