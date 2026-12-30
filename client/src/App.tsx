import { Suspense, useState } from "react";

import { SignedInContext, useSession } from "./account/session";
import { ControlsContext, useControlsFor } from "./controls/controls";
import { Clock } from "./Clock";
import type { SystemState, SystemStore } from "./model/store";
import type { System } from "./model/system";
import { useSystem } from "./model/useSystem";
import { SkinBoundary, type Reloading } from "./SkinBoundary";
import { link, LINK_SENTENCES } from "./skins/link";
import { notices } from "./skins/notices";
import { addressWithSkin, chosenSkin, rememberSkin, SKINS } from "./skins/registry";
import { SkinChoiceContext } from "./skins/skinChoice";

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function App({ store, reloading }: { store?: SystemStore; reloading?: Reloading }) {
  const state = useSystem(store);
  const { session } = useSession();
  const signedIn = session?.account ?? null;
  const controls = useControlsFor(session);
  const { model, connected, busy } = state;
  const [skinId, setSkinId] = useState(() => chosenSkin(window.location.search, browserStorage()));
  const skin = SKINS.find((candidate) => candidate.id === skinId) ?? SKINS[0]!;

  const choose = (id: string) => {
    setSkinId(id);
    rememberSkin(id, browserStorage());
    const address = addressWithSkin(window.location.href, id);
    if (address !== null) {
      window.history.replaceState(null, "", address);
    }
  };

  const Skin = skin.component;
  const Holding = skin.waiting;
  const choice = { skins: SKINS.map(({ id, name }) => ({ id, name })), current: skin.id, choose };
  return (
    <div className={`app skin-${skin.id}`}>
      <header className="app-header">
        {/* A framed skin shows the name, the clock and the skin choice in its own frame. */}
        {!skin.framed && <h1>tsoa-gui</h1>}
        {/* A framed skin says how current the readings are in its own frame. */}
        {!skin.framed && <Notice model={model} connected={connected} busy={busy} />}
        {/* What the system is doing by itself, said quietly for whoever looks. */}
        {!skin.framed && model !== null && notices(model).map(({ id, title, detail }) => (
          <p key={id} className="notice notice-quiet"><b>{title}:</b> {detail}</p>
        ))}
        {!skin.framed && (
          <>
            <Clock />
            {/* Shown only once signed in: nothing here invites a kiosk's viewer to sign in. */}
            {signedIn !== null && <a className="signed-in" href="/account" title="Your account">{signedIn.name}</a>}
            <label className="skin-menu">
              Skin
              <select value={skin.id} onChange={(event) => choose(event.target.value)}>
                {SKINS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
      </header>
      <main>
        <SkinBoundary reloading={reloading}>
          <SkinChoiceContext.Provider value={choice}>
            <SignedInContext.Provider value={signedIn}>
              <ControlsContext.Provider value={controls}>
                <Suspense fallback={model === null ? <Waiting state={state} /> : <p className="waiting">Loading the skin.</p>}>
                  {model !== null ? (
                    <Skin model={model} connected={connected} busy={busy} />
                  ) : Holding ? (
                    <Holding><Waiting state={state} /></Holding>
                  ) : (
                    <Waiting state={state} />
                  )}
                </Suspense>
              </ControlsContext.Provider>
            </SignedInContext.Provider>
          </SkinChoiceContext.Provider>
        </SkinBoundary>
      </main>
    </div>
  );
}

function Notice({ model, connected, busy }: { model: System | null; connected: boolean; busy: boolean }) {
  if (model === null) {
    return null;
  }
  const state = link(model, connected, busy);
  return state === "live" ? null : <p className="notice" role="status">{LINK_SENTENCES[state]}</p>;
}

const TROUBLESHOOTING = "https://github.com/Spikelite/tsoa-gui/blob/main/docs/install.md#troubleshooting";

const WAITING_SENTENCES = {
  stream: "This page cannot reach the tsoa-gui server.",
  connecting: "The tsoa-gui server is still trying to reach the device's MQTT broker.",
  broker_unreachable: "The tsoa-gui server cannot reach the device's MQTT broker.",
  broker_silent: "The tsoa-gui server reaches the device's MQTT broker, but hears no readings from it.",
} as const;

function Waiting({ state }: { state: SystemState }) {
  // Turned away, the page knows why at once, and nothing in the install guide would help.
  if (state.busy) {
    return (
      <p className="waiting" role="status">
        No readings yet. The tsoa-gui server has as many screens open as it allows. This page tries again by itself.
      </p>
    );
  }
  if (!state.overdue) {
    return <p className="waiting">Waiting for the first readings.</p>;
  }
  const cause = state.connected ? (state.waiting ?? "connecting") : "stream";
  return (
    <div className="waiting" role="status">
      <p>No readings yet. {WAITING_SENTENCES[cause]}</p>
      <p>
        <a href={TROUBLESHOOTING}>Troubleshooting</a> in the install guide says what to check.
      </p>
    </div>
  );
}
