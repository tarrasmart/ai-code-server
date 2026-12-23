-- Before this release `POST /v1/purchases/verify` recorded a body `deviceId` without proof and never cleared the
-- other devices, so several devices of one account may hold the same `paid_token_hash`. Clear every shared hash; the
-- paying phone gets its exemption back at its next verification with its device token. One exempt phone per purchase.
UPDATE devices SET paid_token_hash = NULL
WHERE paid_token_hash IN (
  SELECT paid_token_hash FROM devices WHERE paid_token_hash IS NOT NULL GROUP BY account_id, paid_token_hash HAVING COUNT(*) > 1
);
