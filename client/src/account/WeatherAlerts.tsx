import { useEffect, useState, type FormEvent } from "react";

import { Refused } from "./api";
import { Field, Problem } from "./parts";
import { getWeather, setWeather, type WeatherSettings, type WeatherState } from "./weather";

// The server checks the alerts every few minutes, and at once after a save,
// so what it last found is asked for again this often while the page is open.
const REFRESH_MS = 15000;

type Draft = { on: boolean; latitude: string; longitude: string; wait: string; listed: string[]; chosen: string[] };

const draftOf = (state: WeatherState): Draft => ({
  on: state.on,
  latitude: state.latitude === null ? "" : String(state.latitude),
  longitude: state.longitude === null ? "" : String(state.longitude),
  wait: String(state.wait_minutes),
  listed: state.alerts,
  chosen: state.alerts,
});

const why = (error: unknown) => (error instanceof Refused ? error.message : String(error));

/** A number typed in, null for nothing typed, or undefined for something that is not a number. */
function numberIn(text: string): number | null | undefined {
  if (text.trim() === "") {
    return null;
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

function ago(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  return minutes < 1 ? "just now" : `${minutes} min ago`;
}

// For an admin, on the account page: whether weather alerts hold the charge
// limit at full, where they are asked about, which kinds count, and how long
// after the last one the limit goes back. Shown only where the device has a
// charge limit for them to raise.
export function WeatherAlerts({ csrf, confirm = (question: string) => window.confirm(question) }: {
  csrf: string;
  confirm?: (question: string) => boolean;
}) {
  const [state, setState] = useState<WeatherState | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [adding, setAdding] = useState("");

  useEffect(() => {
    let current = true;
    const load = () => getWeather(csrf).then(
      (answer) => {
        if (current) {
          setState(answer);
          // What has been typed is kept while the status is brought up to date.
          setDraft((before) => before ?? draftOf(answer));
        }
      },
      (error: unknown) => {
        // A server without weather alerts has nothing to show here.
        if (current && !(error instanceof Refused && error.status === 404)) {
          setProblem(why(error));
        }
      },
    );
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => {
      current = false;
      window.clearInterval(timer);
    };
  }, [csrf]);

  if (state === null || draft === null) {
    return problem === null ? null : (
      <section className="account-section">
        <h2>Weather alerts</h2>
        <Problem text={problem} />
      </section>
    );
  }
  if (!state.charge_limit && !state.on) {
    return null;
  }

  const change = (update: Partial<Draft>) => {
    setDraft({ ...draft, ...update });
    setSaved(false);
  };
  const others = state.alert_types.filter((name) => !draft.listed.includes(name));

  async function save(event: FormEvent) {
    event.preventDefault();
    if (state === null || draft === null) {
      return;
    }
    const latitude = numberIn(draft.latitude);
    const longitude = numberIn(draft.longitude);
    const wait = numberIn(draft.wait);
    if (latitude === undefined || longitude === undefined) {
      setProblem("A latitude and a longitude are numbers of degrees, such as 38.889 and -77.035.");
      return;
    }
    if (wait === undefined || wait === null || !Number.isInteger(wait)) {
      setProblem("The wait is a whole number of minutes.");
      return;
    }
    if (state.raised && !draft.on
      && !confirm("Turning this off puts the charge limit back now, to what it was before the alert.")) {
      return;
    }
    const settings: WeatherSettings = {
      on: draft.on, latitude, longitude, wait_minutes: wait,
      alerts: draft.listed.filter((name) => draft.chosen.includes(name)),
    };
    setProblem(null);
    try {
      const answer = await setWeather(csrf, settings);
      setState(answer);
      setDraft(draftOf(answer));
      setSaved(true);
    } catch (error) {
      setProblem(why(error));
    }
  }

  return (
    <section className="account-section">
      <h2>Weather alerts</h2>
      <p className="account-note">
        While an alert of a kind chosen here is in force at the location, the charge limit is held at full, so the
        battery is full if the supply fails. Once none has been in force for the wait, the limit goes back to what it
        was, and the battery drains down to it in use. The alerts are the National Weather Service's, for the United
        States only, and the device asks for them over the internet.
      </p>
      {state.on && <Checked state={state} />}
      <form className="account-form" onSubmit={save}>
        <label className="account-check">
          <input type="checkbox" checked={draft.on} onChange={(event) => change({ on: event.target.checked })} />
          Hold the charge limit at full during these alerts
        </label>
        <fieldset className="account-fieldset">
          <legend>Location</legend>
          {state.gps && (
            <p className="account-note">The device's GPS has a position, which is used in place of this one while it has a fix.</p>
          )}
          <Field label="Latitude" value={draft.latitude} onChange={(latitude) => change({ latitude })}
            inputMode="decimal" hint="Degrees north, such as 38.889. South is below zero." />
          <Field label="Longitude" value={draft.longitude} onChange={(longitude) => change({ longitude })}
            inputMode="decimal" hint="Degrees east, such as -77.035. West is below zero." />
        </fieldset>
        <Field label="Wait after the last alert clears" value={draft.wait} onChange={(wait) => change({ wait })}
          inputMode="numeric"
          hint="In minutes, up to two days. Lowering the limit only stops charging, so the wait is for one alert ending just before the next is issued." />
        <fieldset className="account-fieldset">
          <legend>Alerts that hold it at full</legend>
          <ul className="account-alerts">
            {draft.listed.map((name) => (
              <li key={name}>
                <label className="account-check">
                  <input type="checkbox" checked={draft.chosen.includes(name)} onChange={(event) => change({
                    chosen: event.target.checked ? [...draft.chosen, name] : draft.chosen.filter((other) => other !== name),
                  })} />
                  {name}
                </label>
              </li>
            ))}
          </ul>
          <div className="account-add">
            <label className="account-field">
              Add a kind of alert
              <select value={adding} onChange={(event) => setAdding(event.target.value)}>
                <option value="">Choose one</option>
                {others.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <button type="button" disabled={adding === ""} onClick={() => {
              change({ listed: [...draft.listed, adding], chosen: [...draft.chosen, adding] });
              setAdding("");
            }}>Add it</button>
          </div>
        </fieldset>
        <Problem text={problem} />
        {saved && <p className="account-done" role="status">Saved.</p>}
        <button type="submit">Save</button>
      </form>
    </section>
  );
}

/** What the server found when it last checked, while the setting is on. */
function Checked({ state }: { state: WeatherState }) {
  const checked = state.problem === null && state.checked_s_ago !== null;
  return (
    <div className="account-checked" role="status">
      {state.problem !== null && <p className="account-problem">{state.problem}</p>}
      {checked && <p className="account-note">Checked {ago(state.checked_s_ago ?? 0)}.</p>}
      {state.in_force.length > 0 ? (
        <ul className="account-in-force">
          {state.in_force.map((alert, index) => <li key={index}>{alert.headline ?? alert.event}</li>)}
        </ul>
      ) : checked && <p className="account-note">None of these alerts is in force there.</p>}
      {state.raised && <p>The charge limit is held at full now.</p>}
    </div>
  );
}
