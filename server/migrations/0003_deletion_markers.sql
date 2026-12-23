-- A deleted account's hashed Firebase UID and its deletion time, kept 24 hours after the
-- deletion. The `deletions` job row goes as soon as the Firebase user is gone, but an ID token minted
-- before the deletion stays valid for up to an hour; `POST /v1/account/session` refuses any token issued before `deleted_at`, so a phone's
-- cached token never re-creates the account. Holds no UID, only its hash.
CREATE TABLE deletion_markers (
  fuid_hash  TEXT    NOT NULL PRIMARY KEY,
  deleted_at INTEGER NOT NULL
) STRICT;
