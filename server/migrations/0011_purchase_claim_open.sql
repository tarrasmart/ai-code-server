-- 1 on a Founder row that the claim of a place inserted (pending, in the claim's own batch) until its own
-- `POST /v1/purchases/verify` has written it as bought and marked the renewal it ends; NULL otherwise. When that call
-- stops before its row write, the Cron finishes the row; the phone's next verify, the only call that carries the
-- subscription the licence replaces, then marks that renewal as the first call would have. Rows written before this
-- migration read NULL, as every row the Worker wrote whole.
ALTER TABLE purchases ADD COLUMN claim_open INTEGER;
