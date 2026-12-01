import { useCallback, useState } from "react";

import { Refused } from "../account/api";
import type { Controls } from "./controls";
import type { Kind } from "./kinds";

export type ChangeStatus =
  | { kind: "idle" }
  | { kind: "pending"; value: number }
  | { kind: "done"; text: string; tone: "good" | "unsure" | "failed" };

/**
 * Sending a value to the device and saying what became of it, which can be
 * other than what was asked for. `set` answers with the value the device now
 * has, as far as it is known.
 */
export function useChange(name: string, controls: Controls, kind: Kind) {
  const [status, setStatus] = useState<ChangeStatus>({ kind: "idle" });
  const clear = useCallback(() => setStatus({ kind: "idle" }), []);
  const { format, step } = kind;

  const set = useCallback(async (value: number, endRaise = false): Promise<number | null> => {
    setStatus({ kind: "pending", value });
    try {
      const result = await controls.set(name, value, endRaise);
      if (result.outcome === "unconfirmed") {
        setStatus({ kind: "done", tone: "unsure", text: `Sent ${format(value)}. The device has not confirmed it yet.` });
        return null;
      }
      if (result.reported !== null && Math.abs(result.reported - value) >= step / 2) {
        setStatus({ kind: "done", tone: "good", text: `The device set ${format(result.reported)} rather than ${format(value)}.` });
        return result.reported;
      }
      setStatus({ kind: "done", tone: "good", text: `Set to ${format(value)}.` });
      return value;
    } catch (error) {
      setStatus({ kind: "done", tone: "failed", text: error instanceof Refused ? error.message : "Not changed." });
      return null;
    }
  }, [controls, name, format, step]);

  return { status, set, clear };
}
