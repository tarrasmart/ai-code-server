-- The purchase a phone verified through `POST /v1/purchases/verify` on its own Google account, for its
-- own account. While that purchase grants, the phone is outside the count of 3 that hold the account's Pro, for the
-- server's features too (device-token plan claim, `GET /v1/entitlement`). Hash only (`token_hash`), never the token.
ALTER TABLE devices ADD COLUMN paid_token_hash TEXT;
