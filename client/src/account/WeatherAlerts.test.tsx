import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fakeServer } from "../test/fakeServer";
import type { WeatherState } from "./weather";
import { WeatherAlerts } from "./WeatherAlerts";

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

// Invented settings, at the example place in the documentation.
const state = (change: Partial<WeatherState> = {}): WeatherState => ({
  on: false, latitude: null, longitude: null, alerts: ["Wind Advisory", "High Wind Warning"], wait_minutes: 60,
  gps: false, charge_limit: true, checked_s_ago: null, problem: null, in_force: [], raised: false,
  alert_types: ["Dense Fog Advisory", "High Wind Warning", "Ice Storm Warning", "Wind Advisory"], ...change,
});

describe("the weather alert settings", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("are left out where the device has no charge limit for alerts to raise", async () => {
    const sent = fakeServer({ "GET /api/weather": { body: state({ charge_limit: false }) } });
    const { container } = render(<WeatherAlerts csrf="token" />);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });

  it("are left out by a server that has none", async () => {
    const sent = fakeServer({});
    const { container } = render(<WeatherAlerts csrf="token" />);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
  });

  it("send what an admin chose: on, the location, the kinds of alert and the wait", async () => {
    const sent = fakeServer({
      "GET /api/weather": { body: state() },
      "PUT /api/weather": ({ body }) => ({ body: state(body as Partial<WeatherState>) }),
    });
    render(<WeatherAlerts csrf="token" />);
    fireEvent.click(await screen.findByLabelText("Hold the charge limit at full during these alerts"));
    type(screen.getByLabelText("Latitude"), "38.889");
    type(screen.getByLabelText("Longitude"), "-77.035");
    type(screen.getByLabelText("Wait after the last alert clears"), "90");
    fireEvent.click(screen.getByLabelText("High Wind Warning"));
    fireEvent.change(screen.getByLabelText("Add a kind of alert"), { target: { value: "Ice Storm Warning" } });
    fireEvent.click(screen.getByRole("button", { name: "Add it" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByText("Saved.")).toBeInTheDocument();
    expect(sent.at(-1)).toMatchObject({
      method: "PUT", path: "/api/weather", csrf: "token",
      body: { on: true, latitude: 38.889, longitude: -77.035, alerts: ["Wind Advisory", "Ice Storm Warning"], wait_minutes: 90 },
    });
    // What was saved is what the list now holds.
    expect(within(screen.getByRole("group", { name: "Alerts that hold it at full" })).getAllByRole("checkbox")
      .map((box) => box.closest("label")?.textContent)).toEqual(["Wind Advisory", "Ice Storm Warning"]);
  });

  it("refuse a location that is not a number without sending it", async () => {
    const sent = fakeServer({ "GET /api/weather": { body: state() } });
    render(<WeatherAlerts csrf="token" />);
    type(await screen.findByLabelText("Latitude"), "north");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent("A latitude and a longitude are numbers of degrees");
    expect(sent.filter((request) => request.method === "PUT")).toEqual([]);
  });

  it("show the server's reason for refusing them", async () => {
    fakeServer({
      "GET /api/weather": { body: state() },
      "PUT /api/weather": { status: 400, body: { detail: "A latitude runs from -90 to 90." } },
    });
    render(<WeatherAlerts csrf="token" />);
    type(await screen.findByLabelText("Latitude"), "91");
    type(screen.getByLabelText("Longitude"), "0");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A latitude runs from -90 to 90.");
  });

  it("say what the server last found, and that the limit is held at full", async () => {
    fakeServer({
      "GET /api/weather": {
        body: state({
          on: true, latitude: 38.889, longitude: -77.035, checked_s_ago: 120, raised: true,
          in_force: [{ event: "Wind Advisory", headline: "Wind Advisory until 4:00 AM" }],
        }),
      },
    });
    render(<WeatherAlerts csrf="token" />);
    expect(await screen.findByText("Checked 2 min ago.")).toBeInTheDocument();
    expect(screen.getByText("Wind Advisory until 4:00 AM")).toBeInTheDocument();
    expect(screen.getByText("The charge limit is held at full now.")).toBeInTheDocument();
  });

  it("say why the alerts cannot be checked", async () => {
    fakeServer({
      "GET /api/weather": { body: state({ on: true, problem: "The weather service could not be reached." }) },
    });
    render(<WeatherAlerts csrf="token" />);
    expect(await screen.findByText("The weather service could not be reached.")).toBeInTheDocument();
    expect(screen.queryByText(/Checked/)).toBeNull();
  });

  it("ask before turning off while the limit is held at full, and send nothing if told no", async () => {
    const sent = fakeServer({
      "GET /api/weather": { body: state({ on: true, latitude: 38.889, longitude: -77.035, raised: true }) },
    });
    const confirm = vi.fn(() => false);
    render(<WeatherAlerts csrf="token" confirm={confirm} />);
    fireEvent.click(await screen.findByLabelText("Hold the charge limit at full during these alerts"));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(confirm).toHaveBeenCalledWith("Turning this off puts the charge limit back now, to what it was before the alert.");
    expect(sent.filter((request) => request.method === "PUT")).toEqual([]);
  });

  it("tell an admin that the device's GPS is used in place of the location entered", async () => {
    fakeServer({ "GET /api/weather": { body: state({ gps: true }) } });
    render(<WeatherAlerts csrf="token" />);
    expect(await screen.findByText(/The device's GPS has a position/)).toBeInTheDocument();
  });
});
