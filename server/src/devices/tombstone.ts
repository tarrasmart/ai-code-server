// Removed device rows and their tombstones. Its own module: route.ts and
// phones.ts both read it, and they import each other through list.ts.

/**
 * Removed device rows are kept this long after `removed_at` (their tokens, sockets and
 * pushes were refused at once); then they leave the account's [MAX_ACCOUNT_ROWS] and only a tombstone is kept. The
 * removal itself clears the plan-check columns (`last_used_at`, `paid_token_hash`; privacy policy: kept
 * "until you remove the phone"); the keys and dates stay until the account is deleted, as the policy says.
 */
export const REMOVED_PRUNE_MS = 30 * 24 * 3_600_000;
/**
 * Removed rows of one account kept past [REMOVED_PRUNE_MS] as tombstones, the newest by `removed_at`
 * (older ones are deleted). A tombstone keeps `POST /v1/device/token` and `POST /v1/devices/register` answering `device_removed` for that device ID, so a
 * computer removed while its connector was off and started again later still hears that it was removed, makes new
 * keys and pairs again (tarra-link `internal/app/pair.go`); without it the connector hears
 * `unauthenticated`, takes the account for deleted and registers the refused old ID again. Tombstones are not among
 * the counted rows of `POST /v1/devices/register`, so an account holds at most 100 counted rows plus 50 tombstones.
 */
export const MAX_TOMBSTONES = 50;

/** A removed row past [REMOVED_PRUNE_MS] (`?1` is that cutoff): a tombstone, outside every row count of `POST /v1/devices/register`. */
export const TOMBSTONE = "status = 'removed' AND COALESCE(removed_at, added_at) < ?1";
