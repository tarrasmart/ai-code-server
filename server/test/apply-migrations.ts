import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";
import type { GlobalBudget } from "../src/link/global-budget";
import { forgetGuard } from "../src/link/rows";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

/**
 * The global budget counts the Durable Object requests and rows every test makes, and the
 * staging project runs with staging's guard at 10 % of the free day, which one test file's limiter calls pass. Each
 * test therefore starts from an empty budget day and no remembered guard; a test of the guard sets its own figures.
 * Every hook is bounded at 90 s as every test (`hookTimeout` in `vitest.config.ts`): on a busy machine this reset can
 * take longer than Vitest's default of 10 s.
 */
beforeEach(async () => {
  if (env.GLOBAL_BUDGET === undefined) return;
  await runInDurableObject(env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day")), async (o: GlobalBudget, state) => {
    await o.flush();
    await state.storage.deleteAll();
  });
  forgetGuard();
});

/**
 * Rate limits count in fixed windows aligned to the clock (`src/limits/rate-limiter.ts`: hour and day windows, and a day
 * starts on an hour). A test that crosses a window's end sees its counter reset and its 429 never comes, so a test
 * never starts within 120 s of an hour's end: it waits for the next hour first. Each test is bounded at 90 s
 * (`vitest.config.ts`): on a busy machine a test that takes 2 s alone can take up to 50 s. This hook comes after the
 * budget reset, so a slow reset never carries a test past the guard.
 */
beforeEach(async () => {
  const hour = 3_600_000;
  const left = hour - (Date.now() % hour);
  if (left < 120_000) await new Promise((r) => setTimeout(r, left + 1_000));
}, 180_000);
