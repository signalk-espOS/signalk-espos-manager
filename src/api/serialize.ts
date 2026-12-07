/**
 * Domain records to wire DTOs.
 *
 * Pure, and deliberately narrow: keys never appear in any response, only
 * whether one is held. An admin session is powerful enough already.
 */

import type { KeyStore } from "../device/auth.js";
import { PUBLIC_FW_BASE } from "../config.js";
import { isProvisionalId } from "../fleet/poller.js";
import { boardSettled, snapshotTarget } from "../fleet/state.js";
import { manifestPathFor } from "../mirror/manifest.js";
import { needsOtaRepair, pathOf } from "../ota/configure.js";
import type { DeviceHardware } from "../registry/hardware.js";
import type { HardwareBoard } from "../registry/types.js";
import type { CoprocessorInfo, DeviceRecord, Target } from "../types.js";

export interface DeviceDto {
  id: string;
  /** False when the plugin invented the id because mDNS has not named it. */
  identified: boolean;
  hostname?: string;
  addresses: string[];
  port: number;
  reachability: DeviceRecord["reachability"];
  auth: DeviceRecord["auth"];
  hasKey: boolean;
  lockedOutUntil?: string;
  lastSeenAt: string;
  lastOkProbeAt?: string;
  lastError?: string;
  project?: string;
  app?: string;
  version?: string;
  esposVersion?: string;
  target?: string;
  board?: string;
  /** The catalogue product `board` names, when exactly one does. */
  hardware?: HardwareBoard;
  /** The jobs this device's firmware does on its board, in owners' words. */
  useCases?: { id: string; title: string }[];
  chip?: string;
  mac?: string;
  /** The size the firmware image was built for. */
  flashBytes?: number;
  /** The chip's own size, when espOS reports it. */
  flashPhysicalBytes?: number;
  /** How much of the chip the partition table uses, when espOS reports it. */
  flashPartitionedBytes?: number;
  psramBytes?: number;
  /** A separate radio chip's firmware, when the board has one. */
  coprocessor?: CoprocessorInfo;
  /** Lifted out so the fleet list can flag it without reading the object. */
  coprocessorStale?: boolean;
  uptimeS?: number;
  freeHeap?: number;
  otaState?: string;
  otaError?: string;
  manifestUrl?: string;
  /** True when this device is looking for updates somewhere it cannot read. */
  otaNeedsRepair?: boolean;
  /** Plain-language reason, for the UI to show beside a repair button. */
  otaRepairReason?: string;
  sources: string[];
}

function iso(value: number | undefined): string | undefined {
  return value === undefined || value === 0
    ? undefined
    : new Date(value).toISOString();
}

/**
 * The registry board id whose manifest a device reads, undefined for the
 * application's manifest, and null when no index is held to decide with or
 * the device's chip, which the answer depends on, is not known yet.
 */
export type BoardIdFor = (
  app: string | undefined,
  reported: string | undefined,
  target: Target | undefined,
  boardRead: boolean,
) => string | undefined | null;

/** How a device at this address reaches this server, scheme://host[:port]. */
export type OriginFor = (address: string | undefined) => string;

/** The catalogue board and jobs for a device's app and reported board. */
export type HardwareFor = (
  app: string | undefined,
  reported: string | undefined,
) => DeviceHardware;

/**
 * The device's chip: from mDNS, or from its OTA status where mDNS gave none,
 * as for a device added by address.
 */
export function deviceTarget(record: DeviceRecord): Target | undefined {
  return snapshotTarget(record.snapshot);
}

export function serializeDevice(
  record: DeviceRecord,
  keys?: KeyStore,
  boardIdFor?: BoardIdFor,
  hardwareFor?: HardwareFor,
  originFor?: OriginFor,
): DeviceDto {
  const snapshot = record.snapshot;
  const info = snapshot?.info;
  const board = snapshot?.board ?? info?.hardware?.board;
  const hardware = hardwareFor?.(snapshot?.app, board);
  return {
    id: record.identity.id,
    identified: !isProvisionalId(record.identity.id),
    hostname: record.identity.hostname,
    addresses: record.identity.addresses,
    port: record.identity.port,
    reachability: record.reachability,
    auth: record.auth,
    hasKey: keys?.hasKey(record.identity.id) ?? false,
    lockedOutUntil: iso(record.lockedOutUntil),
    lastSeenAt: new Date(record.lastSeenAt).toISOString(),
    lastOkProbeAt: iso(record.lastOkProbeAt),
    lastError: record.lastError,
    project: record.project,
    app: snapshot?.app,
    version: snapshot?.version,
    // Only mDNS reports this; /system/info does not carry it.
    esposVersion: snapshot?.esposVersion,
    target: deviceTarget(record),
    board,
    hardware: hardware?.board,
    useCases:
      hardware === undefined || hardware.useCases.length === 0
        ? undefined
        : hardware.useCases,
    chip: info?.chip,
    // Hardware the device measures about itself. Worth surfacing because
    // "which board is this and what is in it" is the first question when
    // a panel misbehaves, and the alternative is curl plus a datasheet.
    mac: info?.hardware?.mac,
    flashBytes: info?.hardware?.flashBytes,
    flashPhysicalBytes: info?.hardware?.flashPhysicalBytes,
    flashPartitionedBytes: info?.hardware?.flashPartitionedBytes,
    psramBytes: info?.hardware?.ramPsramBytes,
    coprocessor: info?.hardware?.coprocessor,
    coprocessorStale: info?.hardware?.coprocessor?.stale,
    uptimeS: info?.uptimeS,
    freeHeap: info?.freeHeap,
    otaState: snapshot?.ota?.state,
    otaError: snapshot?.ota?.lastError,
    manifestUrl: snapshot?.ota?.manifest?.url,
    ...otaRepair(record, boardIdFor, originFor),
    sources: Object.keys(record.identity.sources),
  };
}

/**
 * Whether this device can actually reach an update manifest.
 *
 * Only decidable once we know which firmware it runs, because the expected
 * path is per-application. A device that has not reported its app yet is left
 * unflagged rather than accused.
 */
function otaRepair(
  record: DeviceRecord,
  boardIdFor?: BoardIdFor,
  originFor?: OriginFor,
): {
  otaNeedsRepair?: boolean;
  otaRepairReason?: string;
} {
  const app = record.snapshot?.app;
  const manifest = record.snapshot?.ota?.manifest;
  if (app === undefined || manifest === undefined) return {};
  const boardId = boardIdFor?.(
    app,
    record.snapshot?.board,
    deviceTarget(record),
    boardSettled(record.snapshot),
  );
  const cfg = record.snapshot?.otaConfig;
  // A firmware without a SignalK client reads the URL, never the path.
  const signalkClient = record.snapshot?.signalkClient !== false;
  const configuredPath = signalkClient
    ? (cfg?.manifestPath ?? pathOf(manifest.url))
    : pathOf(cfg?.manifestUrl ?? manifest.url);
  // Without an index the right board cannot be named. A device already on one
  // of this app's manifests may well be right, and flagging it would invite a
  // "fix" that moves it to the wrong file.
  const expected =
    boardId === null && isManifestOf(app, configuredPath)
      ? (configuredPath ?? "")
      : manifestPathFor(app, PUBLIC_FW_BASE, boardId ?? undefined);
  // Judge from the device's own `ota` config when we could read it, never from
  // the status URL alone. In `signalk` mode espOS derives the URL from the
  // server it picked and `/ota/status` reports it only after a check has run
  // (espos_ota.c: `s.manifest_eff[0] ? s.manifest_eff : s.manifest_url`), so an
  // empty URL means "configured but not checked yet" just as often as
  // "pointed nowhere". Inferring from it reported "not looking for updates
  // anywhere" about a device configured seconds earlier.
  if (cfg !== undefined) {
    const result = needsOtaRepair(
      cfg.manifestSrc,
      cfg.manifestPath,
      cfg.manifestUrl,
      expected,
      {
        signalkClient,
        origin: signalkClient
          ? undefined
          : originFor?.(record.identity.addresses[0]),
      },
    );
    return result.needed
      ? { otaNeedsRepair: true, otaRepairReason: result.reason }
      : { otaNeedsRepair: false };
  }
  // No config (unauthorized, or firmware without the endpoint). An empty URL
  // is then genuinely unknown, so say nothing rather than guess either way.
  if ((manifest.url ?? "") === "") return {};
  // The device reports the ASSEMBLED url, so compare on the path portion.
  const reportedPath = pathOf(manifest.url);
  const result = needsOtaRepair(
    reportedPath === expected ? "signalk" : "url",
    reportedPath,
    manifest.url,
    expected,
  );
  return result.needed
    ? { otaNeedsRepair: true, otaRepairReason: result.reason }
    : { otaNeedsRepair: false };
}

/** True for this app's manifest path or any of its boards'. */
function isManifestOf(app: string, path: string | undefined): boolean {
  if (path === undefined) return false;
  const prefix = manifestPathFor(app, PUBLIC_FW_BASE).replace(
    /manifest\.json$/,
    "manifest",
  );
  return path.startsWith(prefix) && path.endsWith(".json");
}

export interface FleetDto {
  devices: DeviceDto[];
  summary: {
    total: number;
    online: number;
    offline: number;
    needKey: number;
    updatesAvailable: number;
  };
  warnings: string[];
}

export function serializeFleet(
  records: DeviceRecord[],
  warnings: string[],
  keys?: KeyStore,
  boardIdFor?: BoardIdFor,
  hardwareFor?: HardwareFor,
  originFor?: OriginFor,
): FleetDto {
  const devices = records.map((record) =>
    serializeDevice(record, keys, boardIdFor, hardwareFor, originFor),
  );
  return {
    devices,
    summary: {
      total: devices.length,
      online: devices.filter((d) => d.reachability === "online").length,
      offline: devices.filter((d) => d.reachability === "offline").length,
      needKey: devices.filter((d) => d.auth === "needs-key").length,
      updatesAvailable: records.filter((r) => r.update !== undefined).length,
    },
    warnings,
  };
}
