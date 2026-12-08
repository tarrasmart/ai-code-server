import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

/**
 * Rate limits count in fixed windows aligned to the clock (`src/limits/rate-limiter.ts`: hour and day windows, and a day
 * starts on an hour). A test that crosses a window's end sees its counter reset and its 429 never comes, so a test
 * never starts within 120 s of an hour's end: it waits for the next hour first. Each test is bounded at 90 s
 * (`vitest.config.ts`): a test that takes 2 s alone took up to 50 s while the laptop also ran a Gradle build.
 */
beforeEach(async () => {
  const hour = 3_600_000;
  const left = hour - (Date.now() % hour);
  if (left < 120_000) await new Promise((r) => setTimeout(r, left + 1_000));
}, 180_000);
