import { useId, useState, type FormEvent } from "react";

import { Refused } from "../account/api";
import type { Confirm } from "../skins/readings";
import type { ControlState } from "./api";
import { useChange } from "./change";
import { highest, type Controls } from "./controls";
import { describe, onStep, type Ceiling, type Kind } from "./kinds";

// A setting's panel: the presets, which fill in the setting without sending
// it, and a finer setting, the change shown as pending until the device
// reports on it, and for an admin the highest it may be set to, where it has
// one. A change that ends something, such as a weather alert's hold, is asked
// about first.
export function LimitPanel(props: {
  label: string;
  note?: (value: number) => string | null;
  confirm?: (value: number) => Confirm | null;
  state: ControlState;
  controls: Controls;
  onClose: () => void;
}) {
  const { state, controls } = props;
  const { kind, ceiling } = describe(state.name);
  const heading = useId();
  const said = useId();
  const low = state.low ?? 0;
  const top = highest(state, controls.admin);
  const [typed, setTyped] = useState(String(state.value));
  const { status, set, clear } = useChange(state.name, controls, kind);
  const [typo, setTypo] = useState(false);
  const [asking, setAsking] = useState<(Confirm & { value: number }) | null>(null);
  const [kept, setKept] = useState(false);
  const pending = status.kind === "pending";
  const remark = typed.trim() === "" ? null : props.note?.(Number(typed)) ?? null;

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = Number(typed);
    const unreadable = typed.trim() === "" || !Number.isFinite(value);
    setTypo(unreadable);
    setKept(false);
    if (unreadable) {
      return;
    }
    const stepped = onStep(value, kind.step);
    const question = props.confirm?.(stepped) ?? null;
    if (question !== null) {
      setAsking({ ...question, value: stepped });
      clear();
      return;
    }
    void set(stepped);
  }

  return (
    <section className="control-panel" role="group" aria-labelledby={heading}>
      <h4 id={heading}>{props.label}</h4>
      {!state.adjustable ? (
        <p>The device does not allow this to be changed now, as when a remote panel sets it.</p>
      ) : (
        <>
          <div className="control-presets" role="group" aria-label={kind.presetsName}>
            {kind.presets.filter((preset) => preset >= low && preset <= top).map((preset) => (
              <button key={preset} type="button" disabled={pending} aria-pressed={String(preset) === typed}
                onClick={() => {
                  setTyped(String(preset));
                  setTypo(false);
                  clear();
                }}>
                {kind.preset(preset)}
              </button>
            ))}
          </div>
          <form className="control-form" onSubmit={submit}>
            <label>
              {kind.unit}
              <input type="number" inputMode={kind.step < 1 ? "decimal" : "numeric"} step={kind.step} min={low} max={top}
                value={typed} disabled={pending} onChange={(event) => setTyped(event.target.value)} />
            </label>
            <button type="submit" disabled={pending || asking !== null}>Set</button>
          </form>
          {ceiling !== null && state.ceiling === null && !controls.admin && (
            <p className="control-note">{ceiling.lowerOnly}</p>
          )}
          {remark !== null && <p className="control-note">{remark}</p>}
        </>
      )}
      {/* A question before a change is said where the status is, so it is read out as it appears. */}
      <p id={said} role="status" className={`control-status${asking !== null ? " control-asking" : ""}${
        typo || (status.kind === "done" && status.tone === "failed") ? " control-failed" : ""}`}>
        {asking !== null ? asking.question : typo ? kind.typo : kept ? "Not changed."
          : status.kind === "pending" ? `Setting ${kind.format(status.value)}.` : status.kind === "done" ? status.text : ""}
      </p>
      {asking !== null && (
        <div className="control-confirm" role="group" aria-label={`Before setting ${kind.format(asking.value)}`}
          aria-describedby={said}>
          <button type="button" onClick={() => {
            setAsking(null);
            void set(asking.value, true);
          }}>{asking.go}</button>
          <button type="button" onClick={() => {
            setAsking(null);
            setKept(true);
          }}>{asking.keep}</button>
        </div>
      )}
      {controls.admin && ceiling !== null && <CeilingForm state={state} controls={controls} kind={kind} ceiling={ceiling} />}
      <button type="button" className="control-close" onClick={props.onClose}>Close</button>
    </section>
  );
}

function CeilingForm({ state, controls, kind, ceiling }: {
  state: ControlState;
  controls: Controls;
  kind: Kind;
  ceiling: Ceiling;
}) {
  const [typed, setTyped] = useState(state.ceiling === null ? "" : String(state.ceiling));
  const [words, setWords] = useState("");

  async function save(value: number | null) {
    try {
      const saved = await controls.setCeiling(state.name, value);
      setWords(saved.ceiling === null ? `No ${ceiling.name.toLowerCase()} set.` : `${ceiling.name} ${kind.format(saved.ceiling)}.`);
    } catch (error) {
      setWords(error instanceof Refused ? error.message : "Not saved.");
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const value = Number(typed);
    if (typed.trim() === "" || !Number.isFinite(value) || value <= 0) {
      setWords(ceiling.typo);
      return;
    }
    void save(onStep(value, kind.step));
  }

  return (
    <form className="control-form control-ceiling" onSubmit={submit}>
      <label>
        {ceiling.name}
        <input type="number" inputMode={kind.step < 1 ? "decimal" : "numeric"} step={kind.step} min={0}
          max={state.high ?? undefined} value={typed} onChange={(event) => setTyped(event.target.value)} />
      </label>
      <button type="submit">Save</button>
      {state.ceiling !== null && <button type="button" onClick={() => void save(null)}>Remove</button>}
      <p className="control-note" role="status">
        {words || ceiling.rule}
      </p>
    </form>
  );
}
