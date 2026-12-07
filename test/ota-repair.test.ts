import { describe, expect, it } from "vitest";

import { serializeDevice } from "../src/api/serialize.js";
import type { DeviceRecord } from "../src/types.js";

/** A minimal online cockpit whose OTA status reports `manifest.url`. */
function record(
  manifestUrl: string,
  otaConfig?: {
    manifestSrc?: string;
    manifestPath?: string;
    manifestUrl?: string;
  },
): DeviceRecord {
  return {
    identity: {
      id: "2be9",
      hostname: "espos-2be9",
      port: 80,
      addresses: [{ address: "192.168.0.167", source: "mdns", seenAt: 1 }],
      sources: { mdns: 1 },
    },
    firstSeenAt: 1,
    lastSeenAt: 1,
    snapshot: {
      probedAt: 1,
      app: "cockpit",
      version: "1.3.2",
      authRequired: false,
      ota: {
        state: "idle",
        manifest: { url: manifestUrl, channel: "stable" },
      },
      otaConfig,
    },
  } as unknown as DeviceRecord;
}

describe("otaNeedsRepair", () => {
  it("says nothing when the device reports no manifest url yet", () => {
    // With ota.manifest_src = "signalk" espOS derives the URL from the server
    // it selected, and /ota/status reports manifest_eff only once a check has
    // run — so a correctly configured device that has not checked reports "".
    // Claiming it is "not looking for updates anywhere" was wrong, and was
    // what made "fix it" look like it had done nothing.
    const dto = serializeDevice(record(""));
    expect(dto.otaNeedsRepair).toBeUndefined();
    expect(dto.otaRepairReason).toBeUndefined();
  });

  it("still flags a device pointed at the admin-gated /plugins path", () => {
    const dto = serializeDevice(
      record(
        "http://192.168.0.148/plugins/signalk-espos-updates/manifest.json",
      ),
    );
    expect(dto.otaNeedsRepair).toBe(true);
    expect(dto.otaRepairReason).toContain("/plugins/");
  });

  it("accepts the path this plugin serves", () => {
    const dto = serializeDevice(
      record(
        "http://192.168.0.148/signalk-espos-manager/fw/cockpit/manifest.json",
      ),
    );
    expect(dto.otaNeedsRepair).toBe(false);
  });

  it("trusts the config over an empty status url", () => {
    // The real case that made "fix it" look broken: configured correctly,
    // never checked, so /ota/status reports "".
    const dto = serializeDevice(
      record("", {
        manifestSrc: "signalk",
        manifestPath: "/signalk-espos-manager/fw/cockpit/manifest.json",
        manifestUrl: "",
      }),
    );
    expect(dto.otaNeedsRepair).toBe(false);
  });

  it("still flags a device with no OTA config at all", () => {
    // An espOS 0.7.0 gateway: no manifest_src, no path. Genuinely pointed
    // nowhere, and the earlier "empty url means say nothing" fix hid it.
    const dto = serializeDevice(record("", {}));
    expect(dto.otaNeedsRepair).toBe(true);
  });

  it("expects a device whose board resolves to read that board's manifest", () => {
    const boardIdFor = (): string => "waveshare-p4-touch-x-7";
    const onAppPath = serializeDevice(
      record("", {
        manifestSrc: "signalk",
        manifestPath: "/signalk-espos-manager/fw/cockpit/manifest.json",
      }),
      undefined,
      boardIdFor,
    );
    // The application's manifest withholds board-specific images, so a
    // device left on it never hears of an update; "Fix this" moves it.
    expect(onAppPath.otaNeedsRepair).toBe(true);

    const onBoardPath = serializeDevice(
      record("", {
        manifestSrc: "signalk",
        manifestPath:
          "/signalk-espos-manager/fw/cockpit/manifest-waveshare-p4-touch-x-7.json",
      }),
      undefined,
      boardIdFor,
    );
    expect(onBoardPath.otaNeedsRepair).toBe(false);
  });

  it("flags a boardless device still on the app manifest of a sole-board app", () => {
    // Issue #70: a BLE gateway on a P4-ETH reads manifest.json, which lists
    // none of its builds. The target reaches boardIdFor so it can resolve.
    const seen: unknown[] = [];
    const boardIdFor = (
      _app: string | undefined,
      _board: string | undefined,
      target: string | undefined,
    ): string | undefined => {
      seen.push(target);
      return target === "esp32p4" ? "waveshare-p4-poe" : undefined;
    };
    const rec = record("", {
      manifestSrc: "signalk",
      manifestPath: "/signalk-espos-manager/fw/cockpit/manifest.json",
    });
    rec.snapshot!.target = "esp32p4";
    const dto = serializeDevice(rec, undefined, boardIdFor);
    expect(seen).toEqual(["esp32p4"]);
    expect(dto.otaNeedsRepair).toBe(true);
  });

  it("takes the chip from the OTA status when mDNS reported none", () => {
    // A device added by address has no mDNS TXT target.
    const seen: unknown[] = [];
    const rec = record("", {
      manifestSrc: "signalk",
      manifestPath: "/signalk-espos-manager/fw/cockpit/manifest.json",
    });
    rec.snapshot!.ota!.running = { target: "esp32p4" };
    serializeDevice(rec, undefined, (_app, _board, target) => {
      seen.push(target);
      return undefined;
    });
    expect(seen).toEqual(["esp32p4"]);
  });

  it("does not accuse a device on a board manifest before the index loads", () => {
    const dto = serializeDevice(
      record("", {
        manifestSrc: "signalk",
        manifestPath:
          "/signalk-espos-manager/fw/cockpit/manifest-waveshare-p4-touch-x-7.json",
      }),
      undefined,
      () => null,
    );
    expect(dto.otaNeedsRepair).toBe(false);
  });

  describe("on a firmware without a SignalK client", () => {
    // Issue #110: the Zigbee coordinator has no espos_sk, so "signalk" fails
    // every check, and only the full URL works.
    const appUrl =
      "http://192.168.0.148/signalk-espos-manager/fw/cockpit/manifest.json";
    const withoutClient = (
      otaConfig: Parameters<typeof record>[1],
    ): DeviceRecord => {
      const rec = record("", otaConfig);
      rec.snapshot!.signalkClient = false;
      return rec;
    };

    it("flags the signalk source", () => {
      const dto = serializeDevice(
        withoutClient({
          manifestSrc: "signalk",
          manifestPath: "/signalk-espos-manager/fw/cockpit/manifest.json",
        }),
      );
      expect(dto.otaNeedsRepair).toBe(true);
      expect(dto.otaRepairReason).toMatch(/no SignalK client/);
    });

    it("accepts the full URL of the expected manifest", () => {
      const dto = serializeDevice(
        withoutClient({ manifestSrc: "url", manifestUrl: appUrl }),
      );
      expect(dto.otaNeedsRepair).toBe(false);
    });

    it("flags the full URL of another server", () => {
      const originFor = (): string => "http://192.168.0.10:80";
      const elsewhere = serializeDevice(
        withoutClient({ manifestSrc: "url", manifestUrl: appUrl }),
        undefined,
        undefined,
        undefined,
        originFor,
      );
      expect(elsewhere.otaNeedsRepair).toBe(true);
      expect(elsewhere.otaRepairReason).toContain("192.168.0.148");

      const here = serializeDevice(
        withoutClient({
          manifestSrc: "url",
          manifestUrl: appUrl.replace("192.168.0.148", "192.168.0.10"),
        }),
        undefined,
        undefined,
        undefined,
        originFor,
      );
      expect(here.otaNeedsRepair).toBe(false);
    });

    it("judges a board manifest by the URL before the index loads", () => {
      const dto = serializeDevice(
        withoutClient({
          manifestSrc: "url",
          manifestPath: "/plugins/signalk-espos-updates/manifest.json",
          manifestUrl:
            "http://192.168.0.148/signalk-espos-manager/fw/cockpit/manifest-waveshare-p4-touch-x-7.json",
        }),
        undefined,
        () => null,
      );
      // The stale path is ignored in url mode, so it must not count.
      expect(dto.otaNeedsRepair).toBe(false);
    });
  });

  it("still flags a device pointed elsewhere before the index loads", () => {
    const dto = serializeDevice(
      record("", {
        manifestSrc: "signalk",
        manifestPath: "/plugins/signalk-espos-updates/manifest.json",
      }),
      undefined,
      () => null,
    );
    expect(dto.otaNeedsRepair).toBe(true);
  });
});
