import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");

/** Fixed, low-entropy test keyrings and Firebase project; never a real secret or project. */
const key = (kid: string, fill: number): string => `${kid}:${Buffer.alloc(32, fill).toString("base64url")}`;
/** A throwaway FCM service account made fresh for each run; Google never sees it (the tests mock its endpoints). */
const pem = (label: string, der: ArrayBuffer): string =>
  `-----BEGIN ${label}-----\n${Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n").trimEnd()}\n-----END ${label}-----\n`;
const fcmPair = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const fcmKeys = {
  privateKey: pem("PRIVATE KEY", (await crypto.subtle.exportKey("pkcs8", fcmPair.privateKey)) as ArrayBuffer),
  publicKey: pem("PUBLIC KEY", (await crypto.subtle.exportKey("spki", fcmPair.publicKey)) as ArrayBuffer),
};
const fcmServiceAccount = JSON.stringify({
  type: "service_account",
  project_id: "tarra-code-test",
  private_key_id: "test-key-1",
  private_key: fcmKeys.privateKey,
  client_email: "fcm-wake@tarra-code-test.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token",
});

/** The Play Developer API service account: the same throwaway key under its own address (tests mock Google). */
const playServiceAccount = JSON.stringify({
  type: "service_account",
  project_id: "tarra-code-test",
  private_key_id: "test-play-key-1",
  private_key: fcmKeys.privateKey,
  client_email: "play-verify@tarra-code-test.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token",
});
/** The Firebase Authentication admin account for deletion jobs: the same throwaway key (tests mock Google). */
const authServiceAccount = JSON.stringify({
  type: "service_account",
  project_id: "tarra-code-test",
  private_key_id: "test-auth-key-1",
  private_key: fcmKeys.privateKey,
  client_email: "auth-delete@tarra-code-test.iam.gserviceaccount.com",
  token_uri: "https://oauth2.googleapis.com/token",
});
/** The entitlement statement key pair, generated fresh for each run and never written anywhere. */
const entitlementPair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const entitlementSeed = Buffer.from((await crypto.subtle.exportKey("pkcs8", entitlementPair.privateKey)) as ArrayBuffer).subarray(-32);
const entitlementPublic = Buffer.from((await crypto.subtle.exportKey("raw", entitlementPair.publicKey)) as ArrayBuffer);

const secrets = {
  FIREBASE_PROJECT_ID: "tarra-code-test",
  FIREBASE_PROJECT_NUMBER: "123456789012",
  FIREBASE_APP_ID: "1:123456789012:android:0a1b2c3d4e5f",
  SESSION_KEY: `${key("s2", 0x12)},${key("s1", 0x11)}`,
  CHALLENGE_KEY: key("ch1", 0x22),
  SEAL_KEY: key("k1", 0x33),
  OPS_TOKEN: "ops-test-token-not-a-secret-0123456789",
  FCM_SERVICE_ACCOUNT: fcmServiceAccount,
  TEST_FCM_PUBLIC_KEY: fcmKeys.publicKey,
  PLAY_SERVICE_ACCOUNT: playServiceAccount,
  AUTH_SERVICE_ACCOUNT: authServiceAccount,
  TEST_PLAY_PUBLIC_KEY: fcmKeys.publicKey,
  ENTITLEMENT_KEY: `ent-test-a:${entitlementSeed.toString("base64url")}`,
  TEST_ENTITLEMENT_PUBLIC_KEY: entitlementPublic.toString("base64url"),
};

/** One test project per wrangler environment, so each runs against its own config, entry and bindings. */
function project(environment: "dev" | "staging" | "prod", include: string[], extra: Record<string, unknown> = {}) {
  return {
    test: { name: environment, include, setupFiles: ["./test/apply-migrations.ts"], testTimeout: 90_000 },
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml", environment },
        miniflare: {
          d1Databases: ["EMPTY_DB"],
          bindings: { TEST_MIGRATIONS: migrations, TEST_ENV: environment, ...secrets, ...extra },
        },
      }),
    ],
  };
}

/**
 * The source repository's dev environment (`src/dev.ts`, tests in `test/dev/`, bindings in `test/dev/bindings.json`)
 * has its own project; a tree without it runs staging, prod and the bundles.
 */
const devProject = existsSync(new URL("./src/dev.ts", import.meta.url))
  ? [project("dev", ["test/dev/**/*.test.ts"], JSON.parse(readFileSync(new URL("./test/dev/bindings.json", import.meta.url), "utf8")))]
  : [];

export default defineConfig({
  test: {
    // Each test file starts its own workerd. With one worker per core (the default, 22 here), every file starts at once
    // and on a loaded laptop a start passes Vitest's fixed 90 s limit ("Timeout starting cloudflare-pool runner"), so
    // that file never runs. Four at a time keeps each start well inside it on a busy laptop (suite about 3 to 4 min).
    maxWorkers: 4,
    projects: [
      ...devProject,
      project("staging", ["test/*.test.ts"]),
      project("prod", ["test/environments.test.ts", "test/health.test.ts"]),
      { test: { name: "bundles", include: ["test/bundles/*.test.mjs", "test/dev/*.test.mjs"], environment: "node", testTimeout: 180_000 } },
    ],
  },
});
