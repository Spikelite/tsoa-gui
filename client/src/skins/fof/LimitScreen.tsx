import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { Refused } from "../../account/api";
import type { ControlState } from "../../controls/api";
import { useChange } from "../../controls/change";
import { highest, useControl, type Controls } from "../../controls/controls";
import { CHARGE_CEILING, CHARGE_RESUME, describe, onStep } from "../../controls/kinds";
import type { System } from "../../model/system";
import { inputOfLimit } from "../details";
import * as f from "../format";
import type { Link } from "../link";
import { inputName, type Confirm, type Measured } from "../readings";
import { Frame } from "./Frame";

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "Del"];

/** The most a current is drawn on any phase of an input, if it is the input in use. */
function drawing(model: System, input: 1 | 2): number | null {
  const inverter = model.inverter_charger;
  if (inverter === null || ((inverter.ac_inputs ?? 1) >= 2 && inverter.active_input !== input)) {
    return null;
  }
  const currents = inverter.input_phases.flatMap((phase) => (phase.current_a === null ? [] : [phase.current_a]));
  return currents.length > 0 ? Math.max(...currents) : null;
}

/** What is typed so far with one more key, to three figures and, where a value has them, a tenth. */
function typedWith(typed: string, key: string, tenths: boolean): string {
  if (key === "Del") {
    return typed.slice(0, -1);
  }
  if (key === ".") {
    return !tenths || typed.includes(".") ? typed : `${typed || "0"}.`;
  }
  const [whole = "", part] = typed.split(".");
  return (part === undefined ? whole.length < 3 : part.length < 1) ? typed + key : typed;
}

type Fact = { label: string; value: string; tone: string; word?: boolean };

/** What a setting is about: its name, what the sidebar says beside it, and the reading its rail marks. */
interface Subject {
  title: string;
  /** The setting's own value, as the sidebar and the readout name it. */
  name: string;
  newName: string;
  facts: Fact[];
  marker: { value: number; lead: string; figure: string } | null;
}

function subjectOf(state: ControlState, model: System, label: string): Subject {
  if (state.name === CHARGE_CEILING || state.name === CHARGE_RESUME) {
    const battery = model.battery;
    const soc = battery?.soc_percent ?? null;
    const other = state.name === CHARGE_CEILING
      ? { label: "Recharge point", value: battery?.charge_resume_percent ?? null }
      : { label: "Charge limit", value: battery?.charge_ceiling_percent ?? null };
    return {
      title: label,
      name: label,
      newName: label,
      facts: [
        { label: "Battery now", value: soc === null ? "Not known" : f.percent(soc), tone: "periwinkle" },
        { label: other.label, value: other.value === null ? "Not set" : f.percent(other.value), tone: "teal" },
      ],
      marker: soc === null ? null : { value: soc, lead: "Battery at", figure: f.percent(soc) },
    };
  }
  const input = inputOfLimit(state.name);
  const draw = drawing(model, input);
  return {
    title: `${inputName(input, model)} limit`,
    name: "Limit",
    newName: "New limit",
    facts: [
      { label: "Now drawing", value: draw === null ? "Not in use" : f.amps(draw), tone: "periwinkle" },
      { label: "Wired to", value: `AC input ${input}`, tone: "teal", word: true },
    ],
    marker: draw === null ? null : { value: draw, lead: "Drawing", figure: f.amps(draw) },
  };
}

// Changing a setting is a job of its own, so it takes over the frame: the
// sidebar becomes what the job needs, and the frame's inside holds the
// readout, the presets, the keys and a deliberate Set. Nothing reaches the
// device until Set, and the device's answer, which can differ from what was
// asked for, is what the screen then shows. A change that ends something,
// such as a weather alert's hold, is asked about first, with the answers in
// place of the presets.
export function LimitScreen({ model, link, reading, onClose }: {
  model: System;
  link: Link;
  reading: Measured;
  onClose: () => void;
}) {
  const control = useControl(reading.control);
  const gone = control === null;
  // Signing out, or the device no longer offering it, ends the job.
  useEffect(() => {
    if (gone) {
      onClose();
    }
  }, [gone, onClose]);
  return control && (
    <Job model={model} link={link} label={reading.label} note={reading.note} confirm={reading.confirm}
      state={control.state} controls={control.controls} onClose={onClose} />
  );
}

function Job({ model, link, label, note: remarkOn, confirm, state, controls, onClose }: {
  model: System;
  link: Link;
  label: string;
  note?: (value: number) => string | null;
  confirm?: (value: number) => Confirm | null;
  state: ControlState;
  controls: Controls;
  onClose: () => void;
}) {
  const { kind, noun, ceiling: limited } = describe(state.name);
  const { format } = kind;
  const subject = subjectOf(state, model, label);
  const root = useRef<HTMLDivElement>(null);
  const { status, set, clear } = useChange(state.name, controls, kind);
  const [mode, setMode] = useState<"value" | "ceiling">("value");
  const [staged, setStaged] = useState(state.value);
  const [typed, setTyped] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ text: string; failed: boolean } | null>(null);
  const [asking, setAsking] = useState<Confirm | null>(null);
  const [kept, setKept] = useState(false);

  // Keys work from the moment the screen opens, and focus goes back after.
  useEffect(() => {
    const before = document.activeElement;
    root.current?.focus();
    return () => {
      if (before instanceof HTMLElement && before.isConnected) {
        before.focus();
      }
    };
  }, []);

  const setting = mode === "ceiling" && limited !== null;
  const current = setting ? state.ceiling : state.value;
  const top = setting ? (state.high ?? Infinity) : highest(state, controls.admin);
  const low = setting ? null : state.low;
  const pending = status.kind === "pending";
  const locked = !setting && !state.adjustable;
  const frozen = pending || locked;
  const invalid = !(staged > 0) || staged > top || (low !== null && staged < low);
  const unchanged = staged === current;

  const stage = (value: number, text: string | null = null) => {
    setStaged(onStep(Math.max(0, value), kind.step));
    setTyped(text);
    setSaved(null);
    setAsking(null);
    setKept(false);
    clear();
  };
  const press = (key: string) => {
    const next = typedWith(typed ?? "", key, kind.step < 1);
    stage(Number.parseFloat(next) || 0, next);
  };
  const switchTo = (next: "value" | "ceiling") => {
    setMode(next);
    stage(next === "ceiling" ? (state.ceiling ?? limited?.start ?? state.value) : state.value);
  };

  async function saveCeiling(value: number | null) {
    if (limited === null) {
      return;
    }
    try {
      const after = await controls.setCeiling(state.name, value);
      setMode("value");
      setStaged(state.value);
      setTyped(null);
      setSaved({
        text: after.ceiling === null ? `No ${limited.name.toLowerCase()} set.` : `${limited.name} saved: ${format(after.ceiling)}.`,
        failed: false,
      });
    } catch (error) {
      setSaved({ text: error instanceof Refused ? error.message : "Not saved.", failed: true });
    }
  }

  async function go(answered = false) {
    if (frozen || invalid || unchanged) {
      return;
    }
    if (setting) {
      await saveCeiling(staged);
      return;
    }
    const question = answered ? null : confirm?.(staged) ?? null;
    if (question !== null) {
      setAsking(question);
      setKept(false);
      return;
    }
    setAsking(null);
    const now = await set(staged, answered);
    if (now !== null) {
      setStaged(now);
      setTyped(null);
    }
  }

  function keep() {
    setAsking(null);
    setKept(true);
  }

  function key(event: KeyboardEvent) {
    if (/^[0-9.]$/.test(event.key)) {
      press(event.key);
    } else if (event.key === "Backspace") {
      press("Del");
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      const step = event.shiftKey ? kind.nudges[0] : kind.nudges[1];
      stage(staged + (event.key === "ArrowUp" ? step : -step));
    } else if (event.key === "Enter" && !(event.target instanceof HTMLButtonElement)) {
      if (asking === null) {
        void go();
      }
    } else if (event.key === "Escape") {
      if (asking !== null) {
        keep();
      } else {
        onClose();
      }
    } else {
      return;
    }
    event.preventDefault();
  }

  const ceiling = limited === null ? null : state.ceiling;
  // An admin with no highest set, or past one set for operators, has the device's own.
  const open = controls.admin && (ceiling === null || limited?.bindsAdmins === false);
  const [note, tone] = ((): [string, string] => {
    if (locked) {
      return ["The device does not allow this to be changed now, as when a remote panel sets it.", "unsure"];
    }
    if (status.kind === "pending") {
      return [`Sending ${format(status.value)}. Waiting for the device.`, "busy"];
    }
    if (asking !== null) {
      return [asking.question, "unsure"];
    }
    if (kept) {
      return ["Not changed.", ""];
    }
    if (status.kind === "done") {
      return [status.text, status.tone];
    }
    if (saved !== null) {
      return [saved.text, saved.failed ? "failed" : "good"];
    }
    if (staged > top) {
      const why = setting || limited === null || open ? `the device's ${format(top)}`
        : ceiling !== null ? `the ${limited.name.toLowerCase()} of ${format(ceiling)}` : `the present ${noun}`;
      return [`That is above ${why}.`, "failed"];
    }
    if (low !== null && staged < low) {
      return [`That is below the device's ${format(low)}.`, "failed"];
    }
    const remark = setting ? null : remarkOn?.(staged) ?? null;
    if (remark !== null) {
      return [remark, "unsure"];
    }
    if (setting) {
      return [limited.rule, ""];
    }
    if (limited !== null && ceiling === null) {
      return controls.admin ? [limited.noneForAdmin, "unsure"] : [limited.lowerOnly, "unsure"];
    }
    return ["", ""];
  })();

  const goWords = pending ? "Sending" : locked ? "Locked" : asking !== null ? "Answer first"
    : unchanged && !setting ? "No change" : `${setting ? "Save" : "Set"} ${format(staged)}`;
  const presets = kind.presets.filter((preset) => preset >= (low ?? 0) && preset <= top);
  const railTop = kind.railTop(top);
  const railEnd = setting || limited === null || open ? `Device most ${format(state.high ?? 0)}`
    : ceiling !== null ? `${limited.short} ${format(ceiling)}` : `Now ${format(state.value)}`;
  const marker = setting ? null : subject.marker;
  const [big, small] = kind.nudges;
  const nudges = [[`-${big}`, -big], [`-${small}`, -small], [`+${small}`, small], [`+${big}`, big]] as const;
  const keys = KEYS.map((name) => (name === "." && kind.step >= 1 ? null : name));

  const side = (
    <>
      <button type="button" className="fof-tone-sand" aria-pressed={!setting} onClick={() => switchTo("value")}>
        {subject.name}<b>{format(state.value)}</b>
      </button>
      {limited !== null && (controls.admin ? (
        <button type="button" className="fof-tone-lavender" aria-pressed={setting}
          onClick={() => switchTo(setting ? "value" : "ceiling")}>
          {limited.short}<b>{ceiling === null ? "Not set" : format(ceiling)}</b>
        </button>
      ) : (
        <div className="fof-tone-lavender">{limited.short}<b>{ceiling === null ? "Not set" : format(ceiling)}</b></div>
      ))}
      {subject.facts.map((fact) => (
        <div key={fact.label} className={`fof-tone-${fact.tone}`}>
          {fact.label}<b className={fact.word ? "fof-word" : undefined}>{fact.value}</b>
        </div>
      ))}
    </>
  );

  return (
    <>
      <Frame model={model} state={link}
        job={{ title: setting ? limited.name : subject.title, side, onCancel: onClose }} />
      <div className="fof-well">
        <div className="fof-limit-area">
          <div ref={root} className="fof-limit" tabIndex={-1} onKeyDown={key}>
            <div className="fof-limit-main">
              <div className="fof-limit-readout">
                <div className="fof-limit-now">
                  <span>Now</span>
                  <b>{current === null ? "None" : format(current)}</b>
                </div>
                <span className="fof-limit-arrow" aria-hidden="true" />
                <div className={`fof-limit-new${unchanged ? " fof-limit-same" : ""}`}>
                  <span>{setting ? limited.newName : subject.newName}</span>
                  <b>{format(staged)}</b>
                </div>
              </div>
              <div>
                <div className={`fof-limit-rail${pending ? " fof-limit-rail-pending" : ""}`} aria-hidden="true">
                  <span style={{ width: `${Math.min(100, (staged / railTop) * 100)}%` }} />
                  {marker !== null && <i style={{ left: `${Math.min(100, (marker.value / railTop) * 100)}%` }} />}
                </div>
                <div className="fof-limit-legend">
                  {marker !== null ? <span>{marker.lead} <b>{marker.figure}</b> now</span> : <span />}
                  <span>{railEnd}</span>
                </div>
              </div>
              <div className={`fof-limit-note${tone ? ` fof-limit-note-${tone}` : ""}`} role="status">{note}</div>
              {asking !== null ? (
                <div className="fof-limit-presets fof-limit-answers" role="group"
                  aria-label={`Before setting ${format(staged)}`}>
                  <button type="button" className="fof-key fof-key-pill" onClick={() => void go(true)}>
                    {asking.go}
                  </button>
                  <button type="button" className="fof-key fof-key-pill fof-tone-lavender" onClick={keep}>
                    {asking.keep}
                  </button>
                </div>
              ) : (
                <div className="fof-limit-presets" role="group" aria-label={kind.presetsName}>
                  {presets.map((preset) => (
                    <button key={preset} type="button" className="fof-key fof-key-pill" aria-pressed={preset === staged}
                      disabled={frozen} onClick={() => stage(preset)}>
                      {kind.preset(preset)}
                    </button>
                  ))}
                </div>
              )}
              {setting && ceiling !== null && (
                <button type="button" className="fof-key fof-key-pill fof-tone-lavender fof-limit-remove"
                  onClick={() => void saveCeiling(null)}>
                  Remove
                </button>
              )}
            </div>
            <div className="fof-limit-pad">
              <div className="fof-limit-nudges">
                {nudges.map(([words, amount]) => (
                  <button key={words} type="button" className="fof-key fof-tone-lavender"
                    aria-label={`${words} ${kind.unit.toLowerCase()}`} disabled={frozen} onClick={() => stage(staged + amount)}>
                    {words}
                  </button>
                ))}
              </div>
              <div className="fof-limit-keys">
                {keys.map((name, index) => name === null ? <span key={index} aria-hidden="true" /> : (
                  <button key={name} type="button" disabled={frozen} onClick={() => press(name)}
                    className={`fof-key fof-limit-key ${name === "." || name === "Del" ? "fof-tone-lavender" : "fof-tone-periwinkle"}`}>
                    {name}
                  </button>
                ))}
              </div>
              <button type="button" className={`fof-key fof-limit-go${pending ? " fof-key-waiting" : ""}`}
                disabled={frozen || invalid || unchanged || asking !== null} onClick={() => void go()}>
                {goWords}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
