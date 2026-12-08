-- The purchase a phone verified through route 24 on its own Google account, for its
-- own account. While that purchase grants, the phone is outside the count of 3 that hold the account's Pro, for the
-- server's features too (device-token plan claim, route 25). Hash only (`token_hash`), never the token.
ALTER TABLE devices ADD COLUMN paid_token_hash TEXT;
