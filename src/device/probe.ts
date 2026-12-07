/**
 * One probe cycle against one device: ping (public) then, if we are allowed
 * to, the protected endpoints.
 *
 * The ordering matters. `ping` is public and cheap and tells us whether a key
 * is needed at all, so it runs first and never spends an auth attempt. Only
 * then do we decide whether to use the one authenticated call this device is
 * allowed this cycle.
 */

import type { AuthState, DeviceIdentity, DeviceSnapshot } from "../types.js";
import { DeviceClient, DeviceHttpError } from "./client.js";
import type { KeyStore } from "./auth.js";

export interface ProbeResult {
  ok: boolean;
  /** The address that answered, so it can be promoted for next time. */
  address?: string;
  snapshot?: DeviceSnapshot;
  auth: AuthState;
  lockedOutUntil?: number;
  error?: string;
}

export interface ProbeOptions {
  identity: DeviceIdentity;
  keys: KeyStore;
  /** mDNS TXT values, which carry facts /system/info does not report. */
  hints?: { espos?: string; target?: string; board?: string };
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Probe a device across its candidate addresses, stopping at the first that
 * answers. Returns the state to fold into the fleet, never throws.
 */
export async function probeDevice(options: ProbeOptions): Promise<ProbeResult> {
  const { identity, keys } = options;
  const now = options.now ?? Date.now;
  const addresses =
    identity.addresses.length > 0
      ? identity.addresses
      : identity.hostname !== undefined
        ? [`${identity.hostname}.local`]
        : [];

  if (addresses.length === 0) {
    return { ok: false, auth: "unknown", error: "no address known" };
  }

  let lastError = "unreachable";

  for (const address of addresses) {
    const publicClient = new DeviceClient({
      address,
      port: identity.port,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
    });

    let ping;
    try {
      ping = await publicClient.ping();
    } catch (error) {
      lastError = message(error);
      continue; // Try the next address.
    }

    const snapshot: DeviceSnapshot = {
      probedAt: now(),
      app: ping.app,
      version: ping.version,
      authRequired: ping.authRequired,
      // /system/info does not report the espOS version — only mDNS does.
      esposVersion: options.hints?.espos,
      target: options.hints?.target,
      board: options.hints?.board,
    };

    if (!ping.authRequired) {
      // Open device: the protected endpoints are readable without a key.
      const open = new DeviceClient({
        address,
        port: identity.port,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
      });
      await enrich(snapshot, open);
      return { ok: true, address, snapshot, auth: "open" };
    }

    // The device wants a key.
    const lockedUntil = keys.lockedOutUntil(identity.id);
    if (lockedUntil !== undefined) {
      return {
        ok: true,
        address,
        snapshot,
        auth: "locked-out",
        lockedOutUntil: lockedUntil,
      };
    }
    if (!keys.canAttempt(identity.id)) {
      // We hold a key but have already spent this cycle's attempt, so it is
      // untested. Reporting "authorized" here would show a green device whose
      // key may well be refused by the next OTA; "unknown" is the truth until
      // a call actually succeeds.
      return {
        ok: true,
        address,
        snapshot,
        auth: keys.hasKey(identity.id) ? "unknown" : "needs-key",
      };
    }

    // This is the device's one authenticated attempt for this cycle.
    keys.noteAttempt(identity.id);
    const sentKey = keys.keyFor(identity.id);
    const since = keys.verdictMark();
    const authed = new DeviceClient({
      address,
      port: identity.port,
      key: sentKey,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
    });
    try {
      // Deliberately NOT inside enrich(): enrich swallows every error, and
      // this call is the authorization probe -- a 401 or 429 has to reach the
      // catch below so the key store can record a refusal or a lockout.
      snapshot.info = await authed.systemInfo();
      // Promoted here as well: if enrich()'s own read then fails, a board
      // left only in `info` would read as "no board" and could resolve to a
      // sole board's images meant for other hardware.
      promoteBoard(snapshot);
      // enrich(), not a second copy of the same fetches: it also promotes
      // hardware.board onto the snapshot and reads the ota config, and a
      // key-protected device silently missing both is exactly the divergence
      // that duplicating this caused once already.
      await enrich(snapshot, authed, true);
      keys.noteSuccess(identity.id, sentKey, since);
      // A broker request can have been throttled while enrich() ran; that
      // lockout outlives this success, and the device must read as such.
      const lockedOutUntil = keys.lockedOutUntil(identity.id);
      if (lockedOutUntil !== undefined) {
        return {
          ok: true,
          address,
          snapshot,
          auth: "locked-out",
          lockedOutUntil,
          error: "device is throttling us after failed key attempts",
        };
      }
      // Likewise a refusal of this key recorded meanwhile: noteSuccess kept
      // it, and the key is not one the device takes now.
      if (sentKey !== undefined && !keys.keyAccepted(identity.id, sentKey)) {
        return {
          ok: true,
          address,
          snapshot,
          auth: "needs-key",
          error: "the stored key was rejected",
        };
      }
      return { ok: true, address, snapshot, auth: "authorized" };
    } catch (error) {
      if (error instanceof DeviceHttpError) {
        if (error.status === 429) {
          const until = keys.markLockedOut(identity.id, error.retryAfterS);
          return {
            ok: true,
            address,
            snapshot,
            auth: "locked-out",
            lockedOutUntil: until,
            error: "device is throttling us after failed key attempts",
          };
        }
        if (error.status === 401 || error.status === 403) {
          // Do NOT try another key. That is how a device gets locked out.
          // Only a 401 judges the key; espOS's 403 is about the Origin or a
          // build that wants a key set at all.
          if (error.status === 401 && sentKey !== undefined) {
            keys.noteRefused(identity.id, sentKey);
          }
          return {
            ok: true,
            address,
            snapshot,
            auth: "needs-key",
            error: "the stored key was rejected",
          };
        }
      }
      // Reachable, answered ping, but the protected call failed for some
      // other reason — still a live device, just less is known about it.
      return {
        ok: true,
        address,
        snapshot,
        auth: "authorized",
        error: message(error),
      };
    }
  }

  return { ok: false, auth: "unknown", error: lastError };
}

/** The firmware's own board report, preferred over the mDNS hint. */
function promoteBoard(snapshot: DeviceSnapshot): void {
  const reported = snapshot.info?.hardware?.board;
  if (reported !== undefined && reported !== "") {
    snapshot.board = reported;
  }
}

/**
 * Best-effort extras; a failure here must not fail the probe. With a key,
 * except a refusal or a throttle: systemInfo() took the key, so a 401 or 429
 * now is a verdict on it the key store has to record (the key changed, or a
 * broker request was throttled meanwhile).
 */
async function enrich(
  snapshot: DeviceSnapshot,
  client: DeviceClient,
  keyed = false,
): Promise<void> {
  const verdict = (error: unknown): void => {
    if (
      keyed &&
      error instanceof DeviceHttpError &&
      (error.status === 401 || error.status === 429)
    ) {
      throw error;
    }
  };
  try {
    snapshot.info = await client.systemInfo();
    // The board decides whether an update may be offered at all, and the
    // firmware's own report is the authoritative one: espOS 0.10+ answers
    // `hardware.board` with the string the image was built for (opts.board),
    // which no amount of probing can otherwise discover -- IDF knows the chip,
    // not what it is soldered to.
    //
    // Preferred over the mDNS hint rather than merged with it, because the TXT
    // record does not carry a board at all today (v/app/espos/target/id/api/
    // auth only), so the hint is a fallback for a future firmware that adds
    // one, and for a device whose info we cannot read.
    promoteBoard(snapshot);
  } catch (error) {
    verdict(error);
    // Older or busy firmware; ping already told us it is alive.
  }
  try {
    snapshot.ota = await client.otaStatus();
  } catch (error) {
    verdict(error);
    // Same.
  }
  try {
    // The OTA config, because the status cannot answer "is this device set up
    // to find updates". With `manifest_src = "signalk"` espOS derives the URL
    // from the server it picked and `/ota/status` reports it only after a check
    // has run, so a correctly configured device that has not checked yet is
    // indistinguishable from one pointed nowhere -- unless we read the config
    // that actually holds the answer.
    const config = await client.getConfig();
    const ota = config["ota"];
    if (typeof ota === "object" && ota !== null) {
      const o = ota as Record<string, unknown>;
      snapshot.otaConfig = {
        manifestSrc:
          typeof o["manifest_src"] === "string" ? o["manifest_src"] : undefined,
        manifestPath:
          typeof o["manifest_path"] === "string"
            ? o["manifest_path"]
            : undefined,
        manifestUrl:
          typeof o["manifest_url"] === "string" ? o["manifest_url"] : undefined,
      };
      snapshot.signalkClient = "sk" in config;
    }
  } catch (error) {
    verdict(error);
    // A key-protected device we are not authorized for, or firmware without
    // the endpoint. The repair check stays quiet rather than guessing.
  }
}
