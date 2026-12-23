"""The approved allow-list of server storage.

A new column or Durable Object key needs the storage design changed first, then a change here.
Types are SQLite storage classes; a trailing "?" means the column may be NULL.
"""

TABLES = {
    "accounts": {
        "account_id": "TEXT",
        "fuid_hash": "TEXT",
        "fuid_sealed": "BLOB",
        "created_day": "TEXT",
        "last_seen_day": "TEXT",
        "reset_at": "INTEGER?",
        "list_chain": "INTEGER",
        "list_head": "INTEGER",
    },
    "devices": {
        "device_id": "TEXT",
        "account_id": "TEXT",
        "kind": "TEXT",
        "client": "TEXT",
        "status": "TEXT",
        "identity_key": "BLOB",
        "noise_key": "BLOB",
        "noise_key_sig": "BLOB",
        "noise_not_after": "INTEGER",
        "proto_major": "INTEGER",
        "proto_minor": "INTEGER",
        "added_at": "INTEGER",
        "last_used_at": "INTEGER?",
        "removed_at": "INTEGER?",
        "paid_token_hash": "TEXT?",
    },
    "push_tokens": {
        "device_id": "TEXT",
        "account_id": "TEXT",
        "fcm_token": "TEXT",
        "updated_at": "INTEGER",
    },
    "device_lists": {
        "account_id": "TEXT",
        "chain": "INTEGER",
        "version": "INTEGER",
        "op": "TEXT",
        "signer": "TEXT?",
        "entry": "BLOB",
        "entry_hash": "BLOB",
        "created_at": "INTEGER",
    },
    "shares": {
        "share_id": "TEXT",
        "owner_account_id": "TEXT",
        "owner_device_id": "TEXT",
        "role": "TEXT",
        "state": "TEXT",
        "created_at": "INTEGER",
        "expires_at": "INTEGER",
        "extended": "INTEGER",
    },
    "share_members": {
        "share_id": "TEXT",
        "account_id": "TEXT",
        "device_id": "TEXT",
        "state": "TEXT",
        "requested_at": "INTEGER",
        "lapses_at": "INTEGER?",
        "allowed_at": "INTEGER?",
    },
    "purchases": {
        "token_hash": "TEXT",
        "token_sealed": "BLOB",
        "product_id": "TEXT",
        "base_plan": "TEXT?",
        "offer": "TEXT?",
        "plan": "TEXT",
        "source": "TEXT",
        "play_state": "TEXT",
        "period_end": "INTEGER?",
        "checked_at": "INTEGER",
        "next_check_at": "INTEGER",
        "acknowledged": "INTEGER",
        "account_id": "TEXT?",
        "state_since": "INTEGER",
        "created_at": "INTEGER",
        "trial": "INTEGER",
        "check_failures": "INTEGER",
        "owner_gid_hash": "TEXT?",
        "renewal_stop_for": "TEXT?",
        "renewal_stop_failures": "INTEGER",
        "test": "INTEGER",
        "claim_open": "INTEGER?",
    },
    "founder_sales": {
        "token_hash": "TEXT",
        "sold_at": "INTEGER",
        "voided_at": "INTEGER?",
        "closes_offer": "INTEGER",
    },
    "deletions": {
        "job_id": "TEXT",
        "fuid_hash": "TEXT",
        "fuid_sealed": "BLOB",
        "requested_at": "INTEGER",
        "attempts": "INTEGER",
        "last_error": "TEXT?",
    },
    "deletion_markers": {
        "fuid_hash": "TEXT",
        "deleted_at": "INTEGER",
    },
    "usage_daily": {
        "day": "TEXT",
        "metric": "TEXT",
        "value": "INTEGER",
    },
    "milestones_daily": {
        "day": "TEXT",
        "milestone": "TEXT",
        "app_version": "TEXT",
        "count": "INTEGER",
    },
}

# Durable Object storage keys. A key ending in ":" is a prefix.
DO_KEYS = frozenset({"pending:", "rate:", "idem:", "relay:", "day:", "room", "request:", "schema"})

# Durable Object keys allowed only under one source folder: folder prefix -> keys. The source repository's dev-only
# Worker lists its keys in allowlist_dev.py, held to the same rules as this file; a tree without that module has no such folder,
# so every key must be in DO_KEYS (stricter, never looser).
try:
    from allowlist_dev import SCOPED_KEYS
except ModuleNotFoundError as missing:
    if missing.name != "allowlist_dev":
        raise
    SCOPED_KEYS: dict[str, frozenset[str]] = {}

# Name parts that mean work content or personal data. Checked on every column and
# on the allow-list itself, so content cannot enter by widening the list.
DENY_PARTS = frozenset(
    {
        "address", "api", "avatar", "body", "candidate", "cmd", "code", "command", "comment", "content", "contents",
        "cwd", "description", "diff", "dir", "email", "file", "filename", "files", "history", "host", "hostname",
        "ice", "input", "invite", "ip", "label", "location", "log", "mail", "message", "msg", "name", "names", "note",
        "notes", "output", "passphrase", "password", "patch", "path", "payload", "photo", "project", "prompt",
        "prompts", "recovery", "repo", "scope", "sdp", "secret", "snapshot", "ssh", "stderr", "stdout", "terminal",
        "text", "title", "transcript", "url",
    }
)

ALLOWED_TYPES = frozenset({"TEXT", "INTEGER", "BLOB"})
