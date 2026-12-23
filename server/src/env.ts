import type { RateLimiter } from "./limits/rate-limiter";
import type { GlobalBudget } from "./link/global-budget";
import type { RelaySession } from "./link/relay-session";
import type { SignalRoom } from "./link/signal-room";

/** Bindings of every environment (wrangler.toml). Values of `vars` arrive as strings; secrets are optional strings. */
export interface Env {
  DB: D1Database;
  /** Deployed Worker tag, `server-v<n>`. */
  SERVER_VERSION: string;
  /** Lowest app versionCode served. */
  MIN_APP: string;
  /** `dev`, `staging` or `prod` (wrangler.toml vars). Only staging and dev keep purchase seed rows. */
  ENVIRONMENT?: string;
  /** "1" puts the Worker in maintenance mode. */
  MAINTENANCE: string;
  /** End of the Founder window, Unix ms: 23:59 UTC 30 days after launch. */
  FOUNDER_ENDS_AT: string;
  /** Hourly fixed-window counters. */
  RATE_LIMITER: DurableObjectNamespace<RateLimiter>;
  /** Workers rate-limiting binding: 120 per minute per account. */
  ACCOUNT_LIMIT: RateLimit;
  /** Firebase project of the environment; set with `wrangler secret put`. */
  FIREBASE_PROJECT_ID?: string;
  FIREBASE_PROJECT_NUMBER?: string;
  /** The environment's Android app ID, the only App Check `sub` accepted; a public value in wrangler.toml. */
  FIREBASE_APP_ID?: string;
  /** Keyrings "<kid>:<base64url 32 bytes>[,...]". */
  SESSION_KEY?: string;
  CHALLENGE_KEY?: string;
  SEAL_KEY?: string;
  /** Bearer of the read-only quota route for the alert workflow. */
  OPS_TOKEN?: string;
  /** Cloudflare GraphQL Analytics API: account tag and a read-only analytics token. */
  CF_ACCOUNT_ID?: string;
  CF_ANALYTICS_TOKEN?: string;
  /** The FCM service account's JSON key for wake pushes. */
  FCM_SERVICE_ACCOUNT?: string;
  /** Ed25519 signing keys of entitlement statements, "<kid>:<base64url 32-byte seed>[,...]", newest first. */
  ENTITLEMENT_KEY?: string;
  /** The Play Developer API service account's JSON key. */
  PLAY_SERVICE_ACCOUNT?: string;
  /**
   * The Firebase Authentication admin service account's JSON key, only for deleting the Firebase Auth user of a
   * deleted account (deletion jobs). Role "Firebase Authentication Admin" only.
   */
  AUTH_SERVICE_ACCOUNT?: string;
  /**
   * Origin of the public pages (`https://code.tarrasmart.com`): the only origin a browser may call `POST /v1/account/session`,
   * `GET /v1/account/export` and `DELETE /v1/account` from (the web deletion page). Empty: no cross-origin access at all.
   */
  WEB_ORIGIN?: string;
}

/** Staging, prod and the local top level: Link's rooms, relays and the global relay budget. */
export interface LinkEnv extends Env {
  SIGNAL_ROOM: DurableObjectNamespace<SignalRoom>;
  RELAY_SESSION: DurableObjectNamespace<RelaySession>;
  GLOBAL_BUDGET: DurableObjectNamespace<GlobalBudget>;
}

