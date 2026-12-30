import type { ChargeRaise, System } from "../model/system";
import * as f from "./format";

/**
 * Something the system is doing by itself that changes how it runs, which
 * every skin shows quietly where its frame has room: for whoever looks, not
 * to draw the eye, and not an alarm. The detail carries on from the title
 * after a colon, so it starts in lower case.
 */
export type Notice = { id: string; title: string; detail: string };

export function notices(model: System): Notice[] {
  const raise = model.battery?.charge_raise ?? null;
  return raise === null ? [] : [weather(raise)];
}

function weather(raise: ChargeRaise): Notice {
  if (raise.alerts.length > 0) {
    return { id: "weather", title: listed(raise.alerts), detail: "charge limit held at full" };
  }
  const back = f.percent(raise.returns_to_percent);
  return {
    id: "weather",
    title: "Weather alerts cleared",
    detail: raise.returns_in_s === null || raise.returns_in_s < 60
      ? `charge limit going back to ${back}`
      : `charge limit back to ${back} in ${f.duration(raise.returns_in_s)}`,
  };
}

/** Names in a list a sentence can hold: one, two joined by "and", or more with commas before the "and". */
function listed(names: string[]): string {
  return names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
