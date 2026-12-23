-- Founder ends the Pro renewal. On a `code_pro` row, the token hash of the Founder licence whose purchase
-- asks the Worker to cancel this subscription's renewal (`purchases.subscriptions.cancel`); null otherwise. The Cron
-- retries the cancel until Play answers the subscription as no longer renewing, and drops the mark when that Founder
-- licence no longer grants (refunded or revoked: Play cannot restart a cancelled renewal, so nothing is undone).
ALTER TABLE purchases ADD COLUMN renewal_stop_for TEXT;
-- Cancels Play refused or could not take in a row for this row; the retry waits 15 minutes, doubling, at most 6 hours.
ALTER TABLE purchases ADD COLUMN renewal_stop_failures INTEGER NOT NULL DEFAULT 0;
