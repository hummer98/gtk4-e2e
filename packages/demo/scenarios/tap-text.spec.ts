// End-to-end scenario: tap by scope-selector + text (issue #20).
//
// A GtkStackSwitcher generates one *unnamed* GtkToggleButton per stack page,
// each holding a GtkBox + GtkLabel. Those tabs have no widget_name and no css
// class, so `#name` / `.class` selectors cannot reach them. `tap({ selector,
// text })` scopes to the switcher and matches a tab by its visible label,
// retargeting to the activatable ToggleButton ancestor (like an xy tap, #12).
//
// Asserts the switch by reading the driven stack's `visible-child-name` via a
// `state_eq` wait. Skipped without a GUI display.

import { describe, expect, test } from "bun:test";

import { HttpError } from "../../client/src/errors.ts";
import type { WaitCondition } from "../../client/src/types.gen.ts";

import { hasDisplay, spawnDemo } from "./_setup.ts";

const haveDisplay = hasDisplay();

function visibleChildIs(name: string): WaitCondition {
  return { kind: "state_eq", selector: "#mode-stack", property: "visible-child-name", value: name };
}

describe.skipIf(!haveDisplay)("scenarios/tap-text", () => {
  test("scope selector + text taps an unnamed StackSwitcher tab (issue #20)", async () => {
    const { client, teardown } = await spawnDemo();
    try {
      await client.wait(
        { kind: "selector_visible", selector: "#mode-switcher" },
        { timeoutMs: 5000 },
      );

      // Stack starts on the first page ("mode1"). Tapping the "Mode Two" tab —
      // reachable only by text — must switch it to "mode2".
      await client.tap({ selector: "#mode-switcher", text: "Mode Two" });
      const r = await client.wait(visibleChildIs("mode2"), { timeoutMs: 3000 });
      expect(r.elapsed_ms).toBeLessThan(3000);

      // And back again, proving it is a real tab activation, not a one-way set.
      await client.tap({ selector: "#mode-switcher", text: "Mode One" });
      await client.wait(visibleChildIs("mode1"), { timeoutMs: 3000 });
    } finally {
      await teardown();
    }
  }, 30_000);

  test("text with no match in scope returns 404 no_widget_for_text", async () => {
    const { client, teardown } = await spawnDemo();
    try {
      await client.wait(
        { kind: "selector_visible", selector: "#mode-switcher" },
        { timeoutMs: 5000 },
      );

      let thrown: unknown;
      try {
        await client.tap({ selector: "#mode-switcher", text: "No Such Tab" });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(HttpError);
      const err = thrown as InstanceType<typeof HttpError>;
      expect(err.status).toBe(404);
      expect((err.body as { error?: string }).error).toBe("no_widget_for_text");
    } finally {
      await teardown();
    }
  }, 30_000);
});
