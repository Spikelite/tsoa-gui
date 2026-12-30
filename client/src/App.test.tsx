import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";
import { EXPLAIN_AFTER_MS } from "./model/store";
import { fakeStore } from "./test/fakeStore";
import { system } from "./test/system";

describe("App", () => {
  // The browser remembers the last skin chosen, so each test starts from none.
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("names the application and waits for the first readings", () => {
    render(<App store={fakeStore().store} />);
    expect(screen.getByRole("heading", { level: 1, name: "tsoa-gui" })).toBeInTheDocument();
    expect(screen.getByText("Waiting for the first readings.")).toBeInTheDocument();
  });

  it("says why there are no readings once it has waited a while", async () => {
    vi.useFakeTimers();
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("release", { version: "1.0.0", client: "aaaa" });
    emit("status", { waiting: "broker_unreachable" });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(EXPLAIN_AFTER_MS));
    expect(screen.getByRole("status")).toHaveTextContent("cannot reach the device's MQTT broker");
    expect(screen.getByRole("link", { name: "Troubleshooting" })).toHaveAttribute(
      "href", expect.stringContaining("install.md#troubleshooting"));
    emit("status", { waiting: "broker_silent" });
    expect(screen.getByRole("status")).toHaveTextContent("hears no readings from it");
    emit("model", system);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("says at once when the server turns the page away for want of a place", () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("busy", { retry_after_s: 30 });
    expect(screen.getByRole("status")).toHaveTextContent("has as many screens open as it allows");
    expect(screen.queryByText("This page cannot reach the tsoa-gui server.", { exact: false })).not.toBeInTheDocument();
    emit("error");
    expect(screen.getByRole("status")).toHaveTextContent("has as many screens open as it allows");
  });

  it("says the server is busy, not lost, when it turns away a page that had readings", () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    emit("error");
    emit("busy", { retry_after_s: 30 });
    expect(screen.getByRole("status")).toHaveTextContent("has as many screens open as it allows");
    expect(screen.getByRole("status")).not.toHaveTextContent("Lost the connection");
  });

  it("says when the page cannot reach the server for the first readings", async () => {
    vi.useFakeTimers();
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("error");
    await act(() => vi.advanceTimersByTimeAsync(EXPLAIN_AFTER_MS));
    expect(screen.getByRole("status")).toHaveTextContent("This page cannot reach the tsoa-gui server");
  });

  it("draws the system once readings arrive", () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    expect(screen.getByRole("heading", { name: "Battery" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("says when the readings are no longer current", () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", { ...system, live: false });
    expect(screen.getByRole("status")).toHaveTextContent("stopped hearing from the device");
    emit("error");
    expect(screen.getByRole("status")).toHaveTextContent("Lost the connection to the server");
  });

  it("says quietly in the header what the system is doing by itself, in the minimal skin", () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    expect(screen.queryByText(/charge limit held at full/)).toBeNull();
    // Invented: a charge limit held at full for two weather alerts.
    emit("model", { ...system, battery: { ...system.battery!, charge_raise: {
      alerts: ["Winter Storm Warning", "High Wind Warning"], returns_to_percent: 80, returns_in_s: null } } });
    const notice = screen.getByText(/charge limit held at full/);
    expect(notice).toHaveTextContent("Winter Storm Warning and High Wind Warning: charge limit held at full");
    expect(notice.closest(".app-header")).not.toBeNull();
    // An indicator for whoever looks, not something to be read out the moment it appears.
    expect(notice.closest("[role], [aria-live]")).toBeNull();
  });

  it("says in a framed skin's own frame, not a notice, when the readings are no longer current", async () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    fireEvent.change(screen.getByRole("combobox", { name: "Skin" }), { target: { value: "sci-fi-fof" } });
    const state = await screen.findByRole("status");
    expect(state).toHaveTextContent("Live");
    emit("model", { ...system, live: false });
    expect(screen.getByRole("status")).toHaveTextContent("Stale");
    expect(screen.getByRole("status")).toHaveTextContent("stopped hearing from the device");
    emit("error");
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Offline");
    expect(screen.getByRole("status")).toHaveTextContent("Lost the connection to the server");
    expect(screen.getByRole("status").closest(".fof-top")).not.toBeNull();
    emit("busy", { retry_after_s: 30 });
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Busy");
    expect(screen.getByRole("status")).toHaveTextContent("as many screens open as it allows");
  });

  it("switches skins from the menu", async () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox", { name: "Skin" }), { target: { value: "sci-fi-fof" } });
    expect(await screen.findByRole("meter", { name: "State of charge" })).toBeInTheDocument();
  });

  it("moves the name, the clock and the skin choice into a framed skin's own frame, and switches back from there", async () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    fireEvent.change(screen.getByRole("combobox", { name: "Skin" }), { target: { value: "sci-fi-fof" } });
    const choice = await screen.findByRole("button", { name: "Skin: Sci-Fi FOF" });
    // Like the bar's other segments, it shows only its value.
    expect(choice).toHaveTextContent(/^Sci-Fi FOF$/);
    expect(screen.queryByRole("combobox", { name: "Skin" })).not.toBeInTheDocument();
    expect(screen.getAllByLabelText("Time of day")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1, name: "tsoa-gui" })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveClass("fof-elbow-foot");

    // From the keyboard: open, move to the other skin, pick it.
    expect(choice).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(choice, { key: "ArrowDown" });
    expect(choice).toHaveAttribute("aria-expanded", "true");
    const list = screen.getByRole("listbox", { name: "Skin" });
    expect(screen.getByRole("option", { name: "Sci-Fi FOF" })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(list, { key: "ArrowUp" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(await screen.findByRole("combobox", { name: "Skin" })).toHaveValue("minimal");
    expect(screen.queryByRole("meter")).not.toBeInTheDocument();
  });

  it("folds the frame's skin list away on Escape without changing skin", async () => {
    const { store, emit } = fakeStore();
    render(<App store={store} />);
    emit("model", system);
    fireEvent.change(screen.getByRole("combobox", { name: "Skin" }), { target: { value: "sci-fi-fof" } });
    const choice = await screen.findByRole("button", { name: "Skin: Sci-Fi FOF" });
    fireEvent.click(choice);
    fireEvent.keyDown(screen.getByRole("listbox", { name: "Skin" }), { key: "Escape" });
    expect(choice).toHaveAttribute("aria-expanded", "false");
    expect(choice).toHaveFocus();
    expect(screen.getByRole("meter", { name: "State of charge" })).toBeInTheDocument();
  });
});
