// Builds the staging and prod bundles and checks that each carries Link's production classes.
import { describe, expect, it } from "vitest";
import { bundle } from "./bundle.mjs";

const LINK = ["class SignalRoom", "class RelaySession", "class GlobalBudget", "class RateLimiter", "relay_cap", "relay_busy", "messages:send"];

describe("deploy bundles", () => {
  for (const environment of ["staging", "prod"]) {
    it(`${environment} holds Link's classes`, () => {
      const text = bundle(environment);
      for (const marker of LINK) {
        expect(text).toContain(marker);
      }
    });
  }
});
