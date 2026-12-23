-- The subscription is in the 14-day trial's free phase, whatever its
-- Play state. A trial cancelled in Play is stored `canceled` until its end and keeps half the relay allowance.
ALTER TABLE purchases ADD COLUMN trial INTEGER NOT NULL DEFAULT 0;
