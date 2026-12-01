import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import type { ChargeRaise, System } from "../model/system";
import { fakeServer } from "../test/fakeServer";
import { fakeStore } from "../test/fakeStore";
import { system } from "../test/system";
import type { ControlState } from "./api";

const operator = { account: { name: "crew", role: "operator" }, setup_needed: false, csrf: "token" };
const viewer = { account: null, setup_needed: false, csrf: null };
// Invented: a charge limit a weather alert holds at full, which goes back to 80% after.
const held: ChargeRaise = { alerts: ["Wind Advisory"], returns_to_percent: 80, returns_in_s: null };
const limit: ControlState = { name: "charge-ceiling", value: 100, adjustable: true, low: 65, high: 100, ceiling: 95 };

const withRaise = (raise: ChargeRaise): System => ({
  ...system, battery: { ...system.battery!, charge_ceiling_percent: 100, charge_raise: raise },
});

async function batteryPage(skin: string, model: System) {
  localStorage.setItem("tsoa-gui.skin", skin);
  window.history.replaceState(null, "", "/?part=battery");
  const { store, emit } = fakeStore();
  render(<App store={store} />);
  await act(async () => {
    emit("model", model);
  });
}

// Sci-Fi FOF loads only once chosen, so its rows are waited for.
const rowOf = async (label: string) =>
  (await screen.findAllByText(label, { selector: "dt, dt *" }))[0]!.closest(".fof-row, .reading, tr, div")!;

const posted = (sent: { method: string; body: unknown }[]) => sent.filter((request) => request.method === "POST");

describe.each(["minimal", "sci-fi-fof"])("a charge limit held at full for a weather alert in %s", (skin) => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("says which alert holds it and what it goes back to, to everyone", async () => {
    fakeServer({ "GET /api/session": { body: viewer } });
    await batteryPage(skin, withRaise(held));
    expect(await rowOf("Charge limit")).toHaveTextContent("100%");
    expect(await rowOf("Weather alert")).toHaveTextContent(/Wind Advisory/i);
    expect(await rowOf("Goes back to")).toHaveTextContent("80%");
    expect(screen.queryByText("Goes back in")).toBeNull();
  });

  it("says when it goes back once the alerts have cleared", async () => {
    fakeServer({ "GET /api/session": { body: viewer } });
    await batteryPage(skin, withRaise({ alerts: [], returns_to_percent: 80, returns_in_s: 45 * 60 }));
    expect(await rowOf("Weather alert")).toHaveTextContent(/Cleared/i);
    expect(await rowOf("Goes back in")).toHaveTextContent("45 min");
  });

  it("shows nothing of the kind while no alert holds it", async () => {
    fakeServer({ "GET /api/session": { body: viewer } });
    await batteryPage(skin, system);
    await rowOf("Charge limit");
    expect(screen.queryByText("Weather alert")).toBeNull();
  });
});

describe("changing a charge limit held at full, in the minimal skin's panel", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("asks first, sends nothing on Keep, and on Set sends the change saying to end the hold", async () => {
    const sent = fakeServer({
      "GET /api/session": { body: operator },
      "GET /api/controls": { body: [limit] },
      "POST /api/controls/charge-ceiling": { body: { outcome: "confirmed", new: 85, reported: 85 } },
    });
    await batteryPage("minimal", withRaise(held));
    const [first] = await screen.findAllByRole("button", { description: "Change the Charge limit" });
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByRole("group", { name: "Charge limit" });
    fireEvent.change(within(panel).getByLabelText("Percent"), { target: { value: "85" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Set" }));

    const question =
      "The charge limit is held at full for a Wind Advisory. Set 85% instead, and stop holding it for this alert?";
    // Said where the status is read out, and describing the answers for whoever moves on to them.
    expect(within(panel).getByRole("status")).toHaveTextContent(question);
    const asking = within(panel).getByRole("group", { name: "Before setting 85%", description: question });
    fireEvent.click(within(asking).getByRole("button", { name: "Keep it full" }));
    expect(within(panel).getByText("Not changed.")).toBeInTheDocument();
    expect(posted(sent)).toEqual([]);

    fireEvent.click(within(panel).getByRole("button", { name: "Set" }));
    fireEvent.click(within(within(panel).getByRole("group", { name: "Before setting 85%" }))
      .getByRole("button", { name: "Set 85%" }));
    expect(await within(panel).findByText("Set to 85%.")).toBeInTheDocument();
    expect(posted(sent)).toMatchObject([{ path: "/api/controls/charge-ceiling", body: { value: 85, end_raise: true } }]);
  });

  it("asks nothing while no alert holds it", async () => {
    const sent = fakeServer({
      "GET /api/session": { body: operator },
      "GET /api/controls": { body: [{ ...limit, value: 90 }] },
      "POST /api/controls/charge-ceiling": { body: { outcome: "confirmed", new: 85, reported: 85 } },
    });
    await batteryPage("minimal", system);
    const [first] = await screen.findAllByRole("button", { description: "Change the Charge limit" });
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByRole("group", { name: "Charge limit" });
    fireEvent.change(within(panel).getByLabelText("Percent"), { target: { value: "85" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Set" }));
    expect(await within(panel).findByText("Set to 85%.")).toBeInTheDocument();
    expect(posted(sent)).toMatchObject([{ body: { value: 85 } }]);
    expect(posted(sent)[0]!.body).not.toHaveProperty("end_raise");
  });
});

describe("changing a charge limit held at full, on Sci-Fi FOF's screen", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  const note = () => screen.getAllByRole("status").find((element) => element.classList.contains("fof-limit-note"))!;
  const open = async (sent: Parameters<typeof fakeServer>[0]) => {
    const requests = fakeServer(sent);
    await batteryPage("sci-fi-fof", withRaise(held));
    const controls = await screen.findByRole("region", { name: "Controls" });
    fireEvent.click(within(controls).getByRole("button", { name: /^Charge limit/ }));
    return requests;
  };
  const answers = () => screen.getByRole("group", { name: "Before setting 85%" });

  it("puts the question in the note and the answers in place of the presets", async () => {
    const sent = await open({
      "GET /api/session": { body: operator },
      "GET /api/controls": { body: [limit] },
      "POST /api/controls/charge-ceiling": { body: { outcome: "confirmed", new: 85, reported: 85 } },
    });
    fireEvent.click(screen.getByRole("button", { name: "85%" }));
    fireEvent.click(screen.getByRole("button", { name: "Set 85%" }));
    expect(note()).toHaveTextContent("The charge limit is held at full for a Wind Advisory.");
    expect(screen.queryByRole("group", { name: "Presets" })).toBeNull();
    expect(screen.getByRole("button", { name: "Answer first" })).toBeDisabled();
    fireEvent.click(within(answers()).getByRole("button", { name: "Keep it full" }));
    expect(note()).toHaveTextContent("Not changed.");
    expect(posted(sent)).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Set 85%" }));
    fireEvent.click(within(answers()).getByRole("button", { name: "Set 85%" }));
    expect(await screen.findByText("Set to 85%.")).toBeInTheDocument();
    expect(posted(sent)).toMatchObject([{ body: { value: 85, end_raise: true } }]);
  });

  it("takes Escape as Keep while asking, and leaves the screen open", async () => {
    const sent = await open({ "GET /api/session": { body: operator }, "GET /api/controls": { body: [limit] } });
    fireEvent.click(screen.getByRole("button", { name: "85%" }));
    fireEvent.click(screen.getByRole("button", { name: "Set 85%" }));
    fireEvent.keyDown(answers(), { key: "Escape" });
    expect(note()).toHaveTextContent("Not changed.");
    expect(screen.getByRole("group", { name: "Presets" })).toBeInTheDocument();
    expect(posted(sent)).toEqual([]);
  });
});
