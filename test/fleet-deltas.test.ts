/**
 * The fleet paths in the Signal K data model carry a timeout of a few poll
 * intervals, so stale data detection does not null them whenever a poll cycle
 * runs past the server's 60 s default.
 */

import type { Delta, ServerAPI } from "@signalk/server-api";
import { describe, expect, it, vi } from "vitest";
import {
  fleetTimeoutS,
  forgetFleetDeclarations,
  publishFleetDeltas,
} from "../src/fleet/deltas.js";
import type { DeviceId, DeviceRecord } from "../src/types.js";

function fakeApp() {
  const handleMessage = vi.fn<(id: string, delta: Delta) => void>();
  const app = { handleMessage } as unknown as ServerAPI;
  return { app, handleMessage };
}

function device(id: string): DeviceRecord {
  return {
    identity: { id: id as DeviceId, addresses: ["192.0.2.1"], port: 80 },
    reachability: "online",
    auth: "open",
    lastSeenAt: 0,
    consecutiveFailures: 0,
    snapshot: { version: "1.2.3", app: "demo" },
  } as unknown as DeviceRecord;
}

function sent(handleMessage: ReturnType<typeof fakeApp>["handleMessage"]) {
  const updates = handleMessage.mock.calls.at(-1)?.[1].updates ?? [];
  return {
    meta: updates.flatMap((u) => ("meta" in u ? u.meta : [])),
    values: updates.flatMap((u) => ("values" in u ? u.values : [])),
  };
}

const B_PATHS = [
  "espos-manager.b.firmwareVersion",
  "espos-manager.b.online",
  "espos-manager.b.project",
  "espos-manager.b.updateAvailable",
];

describe("fleet deltas", () => {
  it("gives every path the timeout the first time it is published", () => {
    const { app, handleMessage } = fakeApp();
    publishFleetDeltas(app, "espos-manager", [device("a"), device("b")], 180);
    const { meta, values } = sent(handleMessage);
    expect(values.length).toBe(10);
    expect(meta.map((m) => m.path).sort()).toEqual(
      values.map((v) => v.path).sort(),
    );
    for (const m of meta) expect(m.value).toEqual({ timeout: 180 });
  });

  it("declares a path once, and only the paths of a device that joined", () => {
    const { app, handleMessage } = fakeApp();
    publishFleetDeltas(app, "espos-manager", [device("a")], 180);
    publishFleetDeltas(app, "espos-manager", [device("a")], 180);
    expect(sent(handleMessage).meta).toEqual([]);
    publishFleetDeltas(app, "espos-manager", [device("a"), device("b")], 180);
    expect(
      sent(handleMessage)
        .meta.map((m) => m.path)
        .sort(),
    ).toEqual(B_PATHS);
  });

  it("declares every path again when the timeout changes", () => {
    const { app, handleMessage } = fakeApp();
    publishFleetDeltas(app, "espos-manager", [device("a")], 180);
    publishFleetDeltas(app, "espos-manager", [device("a")], 600);
    const { meta } = sent(handleMessage);
    expect(meta.length).toBe(6);
    for (const m of meta) expect(m.value).toEqual({ timeout: 600 });
  });

  it("declares every path again after the declarations are forgotten", () => {
    const { app, handleMessage } = fakeApp();
    publishFleetDeltas(app, "espos-manager", [device("a")], 180);
    forgetFleetDeclarations(app);
    publishFleetDeltas(app, "espos-manager", [device("a")], 180);
    expect(sent(handleMessage).meta.length).toBe(6);
  });

  it("allows three times the poll interval plus the longest cycle, in whole minutes", () => {
    expect(fleetTimeoutS(60, 0)).toBe(180);
    expect(fleetTimeoutS(60, 5)).toBe(240);
    // The shortest interval with 19 addresses that do not answer, 8 s each.
    expect(fleetTimeoutS(15, 152)).toBe(540);
  });

  it("keeps the record of each app apart", () => {
    const first = fakeApp();
    const second = fakeApp();
    publishFleetDeltas(first.app, "espos-manager", [device("a")], 180);
    publishFleetDeltas(second.app, "espos-manager", [device("a")], 180);
    expect(sent(second.handleMessage).meta.length).toBe(6);
  });
});
