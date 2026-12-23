-- Play re-checks that failed in a row for this purchase alone. The Cron moves the row on by a
-- delay that grows with it (15 minutes, doubling, at most 6 hours) and goes on to the next row; a check Play answers
-- sets it back to 0. A count only.
ALTER TABLE purchases ADD COLUMN check_failures INTEGER NOT NULL DEFAULT 0;
-- Set when an account deletion unlinks a live purchase: the deleted account's
-- keyed Google identity tag (`<kid>:<HMAC-SHA-256>` under a subkey of SEAL_KEY, server/src/account/google-id.ts), never
-- the account ID, an email, the Firebase UID or the Google ID, and not recomputable from a Google ID alone. `POST /v1/purchases/verify`
-- links the row again only to an account of the same Google account. Cleared when the row links or ends (expired,
-- revoked); deleted with the row at the end of its retention.
ALTER TABLE purchases ADD COLUMN owner_gid_hash TEXT;
