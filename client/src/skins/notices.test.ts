import { describe, expect, it } from "vitest";

import type { ChargeRaise, System } from "../model/system";
import { system } from "../test/system";
import { notices } from "./notices";

// Invented: a charge limit held at full for weather alerts, going back to 80% after.
const held = (raise: ChargeRaise): System => ({ ...system, battery: { ...system.battery!, charge_raise: raise } });

describe("the notices every skin shows quietly", () => {
  it("are none while the system runs as usual", () => {
    expect(notices(system)).toEqual([]);
    expect(notices({ ...system, battery: null })).toEqual([]);
  });

  it("say which weather alerts hold the charge limit at full", () => {
    expect(notices(held({ alerts: ["Winter Storm Warning", "High Wind Warning"], returns_to_percent: 80, returns_in_s: null })))
      .toEqual([{ id: "weather", title: "Winter Storm Warning and High Wind Warning", detail: "charge limit held at full" }]);
    expect(notices(held({ alerts: ["Tornado Watch", "Wind Advisory", "Flood Watch"], returns_to_percent: 80, returns_in_s: null }))[0]!
      .title).toBe("Tornado Watch, Wind Advisory and Flood Watch");
  });

  it("say when the charge limit goes back once the alerts have cleared", () => {
    expect(notices(held({ alerts: [], returns_to_percent: 80, returns_in_s: 45 * 60 })))
      .toEqual([{ id: "weather", title: "Weather alerts cleared", detail: "charge limit back to 80% in 45 min" }]);
  });

  it("say it is going back, with no time, once the wait is all but over", () => {
    expect(notices(held({ alerts: [], returns_to_percent: 80, returns_in_s: 0 }))[0]!.detail)
      .toBe("charge limit going back to 80%");
  });
});
