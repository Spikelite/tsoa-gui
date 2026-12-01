import * as f from "../skins/format";

// What tells one control from another on its panel and its screen: what its
// values are in, the presets and steps it offers, and the highest an admin may
// set for it, where it has one.

/** How a control's values are written, typed and offered. */
export interface Kind {
  format: f.Format;
  /** A preset as its key shows it. */
  preset: (value: number) => string;
  /** The finest step a value is set in. */
  step: number;
  /** The screen's steppers, the larger first. */
  nudges: readonly [number, number];
  /** Values offered with one tap, of which those it may be set to are shown. */
  presets: readonly number[];
  /** What the presets are, for a screen reader. */
  presetsName: string;
  /** What a typed value is in, as the panel's field names it. */
  unit: string;
  /** What to say when what was typed is not a number. */
  typo: string;
  /** The most the screen's rail runs to, given the most that can be set. */
  railTop: (top: number) => number;
}

/** The highest an admin lets a control be set to: what it is called, and what it stops. */
export interface Ceiling {
  name: string;
  /** Its name on the screen's sidebar and rail. */
  short: string;
  rule: string;
  lowerOnly: string;
  noneForAdmin: string;
  typo: string;
  /** What the screen's readout calls the one being set. */
  newName: string;
  /** What the screen offers first when an admin sets one. */
  start: number;
}

export interface Described {
  kind: Kind;
  /** What the control's own value is called, in "the present limit". */
  noun: string;
  ceiling: Ceiling | null;
}

const AMPS: Kind = {
  format: f.amps,
  preset: (value) => `${value} A`,
  step: 0.1,
  nudges: [1, 0.1],
  // Breaker sizes, every 5 A. Anything else is typed, to a tenth of an amp.
  presets: [10, 15, 20, 25, 30, 35, 40, 45, 50],
  presetsName: "Breaker sizes",
  unit: "Amps",
  typo: "Type a number of amps.",
  // A relay rating far above any breaker would squash everything that matters at the rail's left end.
  railTop: (top) => Math.min(Math.max(Number.isFinite(top) ? top : 60, 10), 60),
};

const percent = (presets: readonly number[]): Kind => ({
  format: f.percent,
  preset: (value) => `${value}%`,
  step: 1,
  nudges: [5, 1],
  presets,
  presetsName: "Presets",
  unit: "Percent",
  typo: "Type a whole number.",
  railTop: () => 100,
});

const BREAKER: Ceiling = {
  name: "Breaker size",
  short: "Breaker",
  rule: "Nobody can set the limit above the breaker's size.",
  lowerOnly: "Until an admin sets the breaker size, the limit can only be lowered.",
  noneForAdmin: "No breaker size set. You can go up to the device's most, which is its relay rating.",
  typo: "Type the breaker's size in amps.",
  newName: "New size",
  start: 30,
};

const OPERATORS_HIGHEST: Ceiling = {
  name: "Highest for operators",
  short: "Highest",
  rule: "No operator can set the charge limit above this.",
  lowerOnly: "Until an admin sets the highest, the charge limit can only be lowered.",
  noneForAdmin: "No highest set for operators. You can go up to the device's most.",
  typo: "Type the highest as a whole number.",
  newName: "New highest",
  start: 100,
};

export const CHARGE_CEILING = "charge-ceiling";
export const CHARGE_RESUME = "charge-resume";

/** What sets the control called name apart from the others. */
export function describe(name: string): Described {
  if (name === CHARGE_CEILING) {
    return { kind: percent([70, 75, 80, 85, 90, 95, 100]), noun: "setting", ceiling: OPERATORS_HIGHEST };
  }
  if (name === CHARGE_RESUME) {
    return { kind: percent([40, 50, 60, 65, 70, 75, 80, 85, 90]), noun: "setting", ceiling: null };
  }
  return { kind: AMPS, noun: "limit", ceiling: BREAKER };
}

/**
 * Why a recharge point needs a word, where it does: at or above the charge
 * limit it cannot work as one, and what happens then is up to the service on
 * the device, so the setting is allowed and only noted.
 */
export function rechargeNote(name: string, value: number, states: { name: string; value: number }[]): string | null {
  const limit = states.find((state) => state.name === CHARGE_CEILING)?.value;
  return name === CHARGE_RESUME && limit !== undefined && value >= limit
    ? `That is at or above the charge limit of ${limit}%.` : null;
}

// Divided rather than multiplied by a step, so that 0.3 is 0.3 and not a hair above it.
export const onStep = (value: number, step: number) => Math.round(value / step) / Math.round(1 / step);
