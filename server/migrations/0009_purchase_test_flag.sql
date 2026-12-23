-- 1 when Play's last answer marked the purchase as a licence tester's test purchase
-- (`purchaseType` 0 on a product, `testPurchase` on a subscription), 0 otherwise. Outside staging and dev a test
-- Founder licence grants nothing: `GET /v1/entitlement` and the device token's plan skip such rows without asking Play, and
-- the Cron re-check revokes them. Rows written before this migration read 0 until their next Play answer.
ALTER TABLE purchases ADD COLUMN test INTEGER NOT NULL DEFAULT 0;
