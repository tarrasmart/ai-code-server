// The limiter objects and the global budget keep their counts in memory and write them at most every
// 10 s (60 s for the budget). A test that reads their storage first writes what they hold.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { GlobalBudget } from "../src/link/global-budget";
import type { RateLimiter } from "../src/limits/rate-limiter";

/** Writes the counts the limiter object `name` (`<scope>:<subject>`) holds in memory. */
export async function flushLimiter(name: string): Promise<void> {
  await runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name)), (o: RateLimiter) => o.flush());
}

/** Writes the counts the global budget object holds in memory. */
export async function flushBudget(): Promise<void> {
  await runInDurableObject(env.GLOBAL_BUDGET.get(env.GLOBAL_BUDGET.idFromName("day")), (o: GlobalBudget) => o.flush());
}

/** A limiter object's stored value under `rate:<scope>:<window>`, after writing what it holds. */
export async function storedCount<T = number>(name: string, scope: string, windowMs: number): Promise<T | undefined> {
  await flushLimiter(name);
  return runInDurableObject(env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(name)), (_o, state) =>
    state.storage.get<T>(`rate:${scope}:${Math.floor(Date.now() / windowMs)}`),
  );
}

/** Storage rows written in this isolate, by object label (every `put` entry, `delete` key, `setAlarm`, `deleteAlarm`). */
export const written = new Map<string, number>();
const labels = new WeakMap<object, string>();
let patched = false;

/**
 * Counts every storage write of every object from now on; `label` names the object of `stub` apart from the others
 * ("other"). A fired alarm shows as the test harness's `deleteAlarm` before it, so it is counted as a row too.
 */
export async function countWrites(label: string, stub: DurableObjectStub): Promise<void> {
  await runInDurableObject(stub, async (_o, state) => {
    labels.set(state.storage, label);
    if (patched) {
      return;
    }
    patched = true;
    const proto = Object.getPrototypeOf(state.storage) as Record<string, (...a: unknown[]) => unknown>;
    const add = (storage: object, n: number) => {
      const name = labels.get(storage) ?? "other";
      written.set(name, (written.get(name) ?? 0) + n);
    };
    for (const method of ["put", "delete", "setAlarm", "deleteAlarm"] as const) {
      const real = proto[method] as (...a: unknown[]) => unknown;
      proto[method] = function (this: object, ...args: unknown[]) {
        const first = args[0];
        add(this, method === "put" && typeof first === "object" && first !== null ? Object.keys(first).length : method === "delete" && Array.isArray(first) ? first.length : 1);
        return real.apply(this, args);
      };
    }
  });
}

/** Rows written since the counts were last cleared, all objects together. */
export const totalWritten = (): number => [...written.values()].reduce((s, n) => s + n, 0);
