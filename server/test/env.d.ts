declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../src/index");
    durableNamespaces: "SignalRoom" | "RelaySession" | "RateLimiter" | "GlobalBudget";
  }
  interface Env {
    DB: D1Database;
    SERVER_VERSION: string;
    MIN_APP: string;
    MAINTENANCE: string;
    ENVIRONMENT?: string;
    FOUNDER_ENDS_AT: string;
    RATE_LIMITER: DurableObjectNamespace<import("../src/limits/rate-limiter").RateLimiter>;
    ACCOUNT_LIMIT: RateLimit;
    FIREBASE_PROJECT_ID?: string;
    FIREBASE_PROJECT_NUMBER?: string;
    FIREBASE_APP_ID?: string;
    SESSION_KEY?: string;
    CHALLENGE_KEY?: string;
    SEAL_KEY?: string;
    OPS_TOKEN?: string;
    CF_ACCOUNT_ID?: string;
    CF_ANALYTICS_TOKEN?: string;
    FCM_SERVICE_ACCOUNT?: string;
    ENTITLEMENT_KEY?: string;
    PLAY_SERVICE_ACCOUNT?: string;
    AUTH_SERVICE_ACCOUNT?: string;
    WEB_ORIGIN?: string;
    /** Raw Ed25519 public key (base64url) of the test entitlement key, generated per run (vitest.config.ts). */
    TEST_ENTITLEMENT_PUBLIC_KEY: string;
    /** SPKI PEM of the test Play service account (vitest.config.ts). */
    TEST_PLAY_PUBLIC_KEY: string;
    /** SPKI PEM of the test FCM service account, to check the JWT the Worker signs (vitest.config.ts). */
    TEST_FCM_PUBLIC_KEY: string;
    /** A second, never-touched local D1 database for the migrations-from-empty test. */
    EMPTY_DB: D1Database;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** Name of the wrangler environment the test project runs (vitest.config.ts). */
    TEST_ENV: "dev" | "staging" | "prod";
    /** Link's objects in staging, prod and the top level. */
    SIGNAL_ROOM: DurableObjectNamespace<import("../src/link/signal-room").SignalRoom>;
    RELAY_SESSION: DurableObjectNamespace<import("../src/link/relay-session").RelaySession>;
    GLOBAL_BUDGET: DurableObjectNamespace<import("../src/link/global-budget").GlobalBudget>;
  }
}

declare module "*?raw" {
  const text: string;
  export default text;
}
