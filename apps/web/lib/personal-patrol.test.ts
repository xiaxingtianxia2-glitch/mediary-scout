import { expect, it } from "vitest";
import { runScheduledType3 } from "./workflow-runtime";

it("does not admit worker ticks, wake-up or unforced cron requests", async () => {
  for (const input of [undefined, { force: false }, {}]) {
    expect(await runScheduledType3(input)).toEqual({ skipped: "manual_only", outcomes: [] });
  }
});
