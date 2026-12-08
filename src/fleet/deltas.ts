/**
 * Publish a little of what we know into the Signal K data model, so a
 * dashboard can show "two devices need updating" without an admin login.
 *
 * Deliberately a handful of values per device, not the whole record: the data
 * model is for consumers, and the detail belongs in the plugin's own API.
 */

import type {
  Meta,
  Path,
  PathValue,
  ServerAPI,
  Update,
} from "@signalk/server-api";
import type { DeviceRecord } from "../types.js";

/**
 * What each app was told: the timeout and the paths declared with it.
 *
 * The values are republished after every poll cycle, so each path gets a
 * timeout of a few poll intervals. With stale data detection on, the server's
 * 60 s default would otherwise null them whenever a cycle runs a little long,
 * while a stuck poller or a device that left the fleet still times out.
 */
const declared = new WeakMap<
  ServerAPI,
  { timeoutS: number; paths: Set<Path> }
>();

/**
 * The timeout for the fleet paths: three times the poll interval plus the
 * longest cycle seen, since a cycle probes devices one after another and each
 * address that does not answer adds its probe timeout. Whole minutes, so a
 * slightly slower cycle does not declare the paths again.
 */
export function fleetTimeoutS(
  pollIntervalS: number,
  longestCycleS: number,
): number {
  return Math.ceil((3 * (pollIntervalS + longestCycleS)) / 60) * 60;
}

/** Forgets what `app` was told, so the next publish declares every path. */
export function forgetFleetDeclarations(app: ServerAPI): void {
  declared.delete(app);
}

/** Signal K path segments must not contain dots or spaces. */
function sanitize(segment: string): string {
  return segment.replace(/[^A-Za-z0-9_-]/g, "-");
}

export function publishFleetDeltas(
  app: ServerAPI,
  pluginId: string,
  devices: DeviceRecord[],
  timeoutS: number,
): void {
  const values: PathValue[] = [];

  for (const device of devices) {
    const key = sanitize(device.identity.id);
    const base = `espos-manager.${key}`;
    values.push({
      path: `${base}.online` as Path,
      value: device.reachability === "online",
    });
    if (device.snapshot?.version !== undefined) {
      values.push({
        path: `${base}.firmwareVersion` as Path,
        value: device.snapshot.version,
      });
    }
    if (device.snapshot?.app !== undefined) {
      values.push({
        path: `${base}.project` as Path,
        value: device.snapshot.app,
      });
    }
    values.push({
      path: `${base}.updateAvailable` as Path,
      value: device.update !== undefined,
    });
  }

  values.push({
    path: "espos-manager.deviceCount" as Path,
    value: devices.length,
  });
  values.push({
    path: "espos-manager.updatesAvailable" as Path,
    value: devices.filter((device) => device.update !== undefined).length,
  });

  if (values.length === 0) return;

  let record = declared.get(app);
  if (record?.timeoutS !== timeoutS) {
    record = { timeoutS, paths: new Set() };
    declared.set(app, record);
  }
  const meta: Meta[] = [];
  for (const { path } of values) {
    if (record.paths.has(path)) continue;
    record.paths.add(path);
    meta.push({ path, value: { timeout: timeoutS } });
  }
  const updates: Update[] =
    meta.length > 0 ? [{ meta }, { values }] : [{ values }];
  app.handleMessage(pluginId, { updates });
}
