import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "../App";
import { fakeServer } from "../test/fakeServer";
import { fakeStore } from "../test/fakeStore";
import { system } from "../test/system";
import type { ControlState } from "./api";

const session = (role: "operator" | "admin" | null) => ({
  account: role === null ? null : { name: role === "admin" ? "owner" : "crew", role },
  setup_needed: false,
  csrf: role === null ? null : "token",
});
// Invented settings of a charge service on the device, as the server offers them.
const limit = (change: Partial<ControlState> = {}): ControlState => ({
  name: "charge-ceiling", value: 90, adjustable: true, low: 65, high: 100, ceiling: null, ...change,
});
const recharge = (change: Partial<ControlState> = {}): ControlState => ({
  name: "charge-resume", value: 70, adjustable: true, low: 25, high: 95, ceiling: null, ...change,
});

async function batteryPage(skin: string) {
  localStorage.setItem("tsoa-gui.skin", skin);
  window.history.replaceState(null, "", "/?part=battery");
  const { store, emit } = fakeStore();
  render(<App store={store} />);
  await act(async () => {
    emit("model", system);
  });
}

// Sci-Fi FOF loads only once chosen, so its rows are waited for.
const rowOf = async (label: string) =>
  (await screen.findAllByText(label, { selector: "dt, dt *" }))[0]!.closest(".fof-row, .reading, tr, div")!;

describe.each(["minimal", "sci-fi-fof"])("the battery's charge settings in %s", (skin) => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("are plain readings to someone signed out", async () => {
    fakeServer({ "GET /api/session": { body: session(null) } });
    await batteryPage(skin);
    expect(await rowOf("Charge limit")).toHaveTextContent("90%");
    expect(await rowOf("Recharge point")).toHaveTextContent("70%");
    expect(screen.queryByRole("button", { description: /^Change the/ })).toBeNull();
  });

  it("let an operator change the charge limit and not the recharge point", async () => {
    fakeServer({ "GET /api/session": { body: session("operator") }, "GET /api/controls": { body: [limit()] } });
    await batteryPage(skin);
    expect((await screen.findAllByRole("button", { description: "Change the Charge limit" })).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { description: "Change the Recharge point" })).toBeNull();
  });
});

describe("the charge limit's panel in the minimal skin", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("offers whole percentages within the device's range and the admin's highest, and sends one on Set", async () => {
    const sent = fakeServer({
      "GET /api/session": { body: session("operator") },
      "GET /api/controls": { body: [limit({ ceiling: 95 })] },
      "POST /api/controls/charge-ceiling": { body: { outcome: "confirmed", new: 85, reported: 85 } },
    });
    await batteryPage("minimal");
    const [first] = await screen.findAllByRole("button", { description: "Change the Charge limit" });
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByRole("group", { name: "Charge limit" });
    expect(within(within(panel).getByRole("group", { name: "Presets" })).getAllByRole("button").map((key) => key.textContent))
      .toEqual(["70%", "75%", "80%", "85%", "90%", "95%"]);
    fireEvent.change(within(panel).getByLabelText("Percent"), { target: { value: "85" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Set" }));
    expect(await within(panel).findByText("Set to 85%.")).toBeInTheDocument();
    expect(sent.find((request) => request.method === "POST")).toMatchObject({ body: { value: 85 } });
  });

  it("notes a charge limit at or below the recharge point, and offers an admin the device's highest", async () => {
    fakeServer({ "GET /api/session": { body: session("operator") }, "GET /api/controls": { body: [limit({ ceiling: 95 })] } });
    await batteryPage("minimal");
    const [first] = await screen.findAllByRole("button", { description: "Change the Charge limit" });
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByRole("group", { name: "Charge limit" });
    fireEvent.change(within(panel).getByLabelText("Percent"), { target: { value: "65" } });
    expect(within(panel).getByText("That is at or below the recharge point of 70%.")).toBeInTheDocument();
  });

  it("offers an admin the presets up to the device's highest, past the one set for operators", async () => {
    fakeServer({ "GET /api/session": { body: session("admin") }, "GET /api/controls": { body: [limit({ ceiling: 95 }), recharge()] } });
    await batteryPage("minimal");
    const [first] = await screen.findAllByRole("button", { description: "Change the Charge limit" });
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByRole("group", { name: "Charge limit" });
    expect(within(within(panel).getByRole("group", { name: "Presets" })).getAllByRole("button").at(-1)).toHaveTextContent("100%");
  });

  it("notes a recharge point at or above the charge limit", async () => {
    fakeServer({ "GET /api/session": { body: session("admin") }, "GET /api/controls": { body: [limit(), recharge()] } });
    await batteryPage("minimal");
    const [first] = await screen.findAllByRole("button", { description: "Change the Recharge point" });
    fireEvent.click(first as HTMLElement);
    const panel = screen.getByRole("group", { name: "Recharge point" });
    expect(within(panel).queryByText(/at or above the charge limit/)).toBeNull();
    fireEvent.change(within(panel).getByLabelText("Percent"), { target: { value: "92" } });
    expect(within(panel).getByText("That is at or above the charge limit of 90%.")).toBeInTheDocument();
    expect(within(panel).getByRole("button", { name: "Set" })).toBeEnabled();
  });
});

describe("the charge settings' screen in Sci-Fi FOF", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  const button = (name: string | RegExp) => screen.getByRole("button", { name });
  const note = () => screen.getAllByRole("status").find((element) => element.classList.contains("fof-limit-note"))!;
  const open = async (name: RegExp) => {
    await batteryPage("sci-fi-fof");
    const controls = await screen.findByRole("region", { name: "Controls" });
    fireEvent.click(within(controls).getByRole("button", { name }));
  };

  it("puts each setting the account may change at the head of the battery's page", async () => {
    fakeServer({ "GET /api/session": { body: session("admin") }, "GET /api/controls": { body: [limit(), recharge()] } });
    await batteryPage("sci-fi-fof");
    const controls = await screen.findByRole("region", { name: "Controls" });
    expect(within(controls).getAllByRole("button").map((key) => key.textContent)).toEqual(["Charge limit90%", "Recharge point70%"]);
  });

  it("shows the battery beside the charge limit, and sends a whole percentage on Set", async () => {
    const sent = fakeServer({
      "GET /api/session": { body: session("operator") },
      "GET /api/controls": { body: [limit({ ceiling: 95 })] },
      "POST /api/controls/charge-ceiling": { body: { outcome: "confirmed", new: 85, reported: 85 } },
    });
    await open(/^Charge limit/);
    const side = screen.getByRole("navigation", { name: "Charge limit" });
    expect(within(side).getByText("Battery now")).toHaveTextContent("65%");
    expect(within(side).getByText("Recharge point")).toHaveTextContent("70%");
    expect(within(side).getByText("Highest")).toHaveTextContent("95%");
    expect(screen.queryByRole("button", { name: "." })).toBeNull();
    expect(within(screen.getByRole("group", { name: "Presets" })).getAllByRole("button").map((key) => key.textContent))
      .toEqual(["70%", "75%", "80%", "85%", "90%", "95%"]);

    fireEvent.click(button("85%"));
    fireEvent.click(button("Set 85%"));
    expect(await screen.findByText("Set to 85%.")).toBeInTheDocument();
    expect(sent.find((request) => request.method === "POST")).toMatchObject({
      path: "/api/controls/charge-ceiling", body: { value: 85 },
    });
  });

  it("refuses a charge limit below the device's lowest, and says so", async () => {
    fakeServer({ "GET /api/session": { body: session("operator") }, "GET /api/controls": { body: [limit({ ceiling: 95 })] } });
    await open(/^Charge limit/);
    fireEvent.click(button("Del"));
    fireEvent.click(button("6"));
    fireEvent.click(button("0"));
    expect(note()).toHaveTextContent("That is below the device's 65%.");
    expect(button("Set 60%")).toBeDisabled();
  });

  it("lets an admin set the highest operators can charge to", async () => {
    const sent = fakeServer({
      "GET /api/session": { body: session("admin") },
      "GET /api/controls": { body: [limit(), recharge()] },
      "PUT /api/controls/charge-ceiling/ceiling": { body: limit({ ceiling: 95 }) },
    });
    await open(/^Charge limit/);
    fireEvent.click(button(/^Highest/));
    expect(screen.getByRole("navigation", { name: "Highest for operators" })).toBeInTheDocument();
    fireEvent.click(button("95%"));
    fireEvent.click(button("Save 95%"));
    expect(await screen.findByText("Highest for operators saved: 95%.")).toBeInTheDocument();
    expect(sent.find((request) => request.method === "PUT")).toMatchObject({ body: { value: 95 } });
  });

  it("notes a recharge point at or above the charge limit, and still lets it be set", async () => {
    fakeServer({ "GET /api/session": { body: session("admin") }, "GET /api/controls": { body: [limit(), recharge()] } });
    await open(/^Recharge point/);
    fireEvent.click(button("+5 percent"));
    fireEvent.click(button("+5 percent"));
    fireEvent.click(button("+5 percent"));
    fireEvent.click(button("+5 percent"));
    expect(note()).toHaveTextContent("That is at or above the charge limit of 90%.");
    expect(button("Set 90%")).toBeEnabled();
  });

  it("lets an admin set the charge limit past the highest set for operators, up to the device's own", async () => {
    fakeServer({ "GET /api/session": { body: session("admin") }, "GET /api/controls": { body: [limit({ ceiling: 95 }), recharge()] } });
    await open(/^Charge limit/);
    fireEvent.click(button("Del"));
    fireEvent.click(button("Del"));
    fireEvent.click(button("9"));
    fireEvent.click(button("8"));
    expect(button("Set 98%")).toBeEnabled();
  });

  it("notes a charge limit at or below the recharge point to an operator, who cannot move that point", async () => {
    fakeServer({ "GET /api/session": { body: session("operator") }, "GET /api/controls": { body: [limit({ ceiling: 95 })] } });
    await open(/^Charge limit/);
    fireEvent.click(button("Del"));
    fireEvent.click(button("Del"));
    fireEvent.click(button("6"));
    fireEvent.click(button("5"));
    expect(note()).toHaveTextContent("That is at or below the recharge point of 70%.");
    expect(button("Set 65%")).toBeEnabled();
  });

  it("gives the recharge point no highest of its own, since only an admin sets it", async () => {
    fakeServer({ "GET /api/session": { body: session("admin") }, "GET /api/controls": { body: [limit(), recharge()] } });
    await open(/^Recharge point/);
    const side = screen.getByRole("navigation", { name: "Recharge point" });
    expect(within(side).queryByText("Highest")).toBeNull();
    expect(within(side).getByText("Charge limit")).toHaveTextContent("90%");
  });
});
