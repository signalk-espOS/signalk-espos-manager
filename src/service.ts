/**
 * The long-lived service object: owns the fleet, the key store and the poll
 * loop, and reports what it knows to the Signal K status line and data model.
 */

import type { ServerAPI } from "@signalk/server-api";
import { randomBytes } from "node:crypto";
import os from "node:os";
import { join } from "node:path";
import type { ManagerSettings } from "./config.js";
import { PLUGIN_ID, PUBLIC_FW_BASE } from "./config.js";
import { KeyStore } from "./device/auth.js";
import { FleetPoller } from "./fleet/poller.js";
import {
  BROKER_GLOBAL,
  createBroker,
  type EsposDeviceBroker,
} from "./broker/index.js";
import { boardSettled, FleetState, snapshotTarget } from "./fleet/state.js";
import {
  fleetTimeoutS,
  forgetFleetDeclarations,
  publishFleetDeltas,
} from "./fleet/deltas.js";
import { DayNightPublisher } from "./sky/dayNight.js";
import { FirmwareStore } from "./mirror/store.js";
import {
  DEFAULT_REFRESH_H,
  RegistryClient,
  type IndexResult,
} from "./registry/client.js";
import { OtaOrchestrator } from "./ota/orchestrator.js";
import type { JobView } from "./ota/job.js";
import type { CoprocessorUpdateStatus, DeviceRecord, Target } from "./types.js";
import { DeviceClient, DeviceHttpError } from "./device/client.js";
import { fleetKeyUsable, provisionFleetKey } from "./device/provision.js";
import {
  changeFleetKey,
  moveToFleetKey,
  type FleetKeyChange,
  assertFleetKeyRevision,
  fleetKeyRevision,
} from "./device/fleetKey.js";
import {
  manifestBoardId,
  matchDevice,
  projectForApp,
} from "./registry/resolve.js";
import { hardwareFor, type DeviceHardware } from "./registry/hardware.js";
import {
  DEMO_DEVICES,
  demoBoardId,
  demoDevice,
  demoRecord,
} from "./demo/fixtures.js";
import type { RegistryIndex, RegistryProject } from "./registry/types.js";
import {
  filenameFromUrl,
  firmwareUrlFor,
  generateManifest,
  isReleaseVersion,
  planManifests,
} from "./mirror/manifest.js";
import {
  ensureFirmwareLink,
  verifyMountServed,
  type MirrorMode,
} from "./mirror/publish.js";

export class ManagerService {
  readonly fleet = new FleetState();
  private broker?: EsposDeviceBroker;
  private keys?: KeyStore;
  private poller?: FleetPoller;
  private settings?: ManagerSettings;
  /** The last poll cycles' durations, for the fleet paths' timeout. */
  private recentCyclesS: number[] = [];
  private started = false;
  /** Devices auto-provisioning gave up on; one try each per plugin start. */
  private provisionTried = new Set<string>();
  private provisioning = false;
  private provisionKeyWarned = false;
  private fleetKeyChanging = false;
  private readonly fleetKeySecret = randomBytes(16);
  /** The running provisioning + catch-up pass, one at a time. */
  private keyWork?: Promise<void>;
  /** Bumped by stop(), so a provisioning run from before it stands down. */
  private generation = 0;
  private store?: FirmwareStore;
  private registry?: RegistryClient;
  private registryState?: IndexResult;
  private readonly manifestWrites = new Map<string, Promise<void>>();
  /**
   * Co-processor updates this server started, by device: when, and whether
   * the device was sent to the mirror. Ends with a device restart, which a
   * firmware update must not race, and a device that could not download from
   * the mirror is sent to its own URL next time.
   */
  private readonly coprocessorRuns = new Map<
    string,
    { at: number; mirrored: boolean }
  >();
  private manifestRefresh?: Promise<void>;
  private orchestrator?: OtaOrchestrator;
  private dayNight?: DayNightPublisher;
  private demoTimer?: ReturnType<typeof setInterval>;
  private mirror: { mode: MirrorMode; reason?: string } = {
    mode: "upstream",
    reason: "not started",
  };

  constructor(private readonly app: ServerAPI) {}

  get isRunning(): boolean {
    return this.started;
  }

  /**
   * Demo mode: virtual devices, nothing written. Routes refuse every write
   * while this is true, and the service itself contacts no device.
   */
  get isDemo(): boolean {
    return this.started && this.settings?.demo === true;
  }

  getSettings(): ManagerSettings | undefined {
    return this.settings;
  }

  async start(settings: ManagerSettings): Promise<void> {
    // A config change restarts us; make that idempotent rather than layering
    // a second poll loop on top of the first.
    if (this.started) await this.stop();
    this.settings = settings;
    this.started = true;
    const generation = this.generation;
    // The user may have edited the paths' metadata since the last start.
    forgetFleetDeclarations(this.app);
    this.recentCyclesS = [];

    // First, so a key store or mirror failure below cannot take the panels'
    // night dimming down with it.
    if (settings.dayNight.publishMode) {
      this.dayNight = new DayNightPublisher(this.app, PLUGIN_ID);
      this.dayNight.start();
    }

    try {
      const dataDir = this.app.getDataDirPath();
      this.keys = new KeyStore({ dataDir });
      await this.keys.load();
      this.keys.setFleetKey(settings.auth.fleetKey ?? "");
      if (!settings.demo) this.publishBroker();

      this.orchestrator = new OtaOrchestrator({
        maxConcurrent: settings.ota.maxConcurrent,
        log: (message) => {
          this.app.debug(message);
        },
        onChange: () => {
          this.report();
        },
      });

      this.registry = new RegistryClient({
        cacheDir: join(dataDir, "cache"),
        indexUrl: settings.registry.indexUrl,
        extraIndexUrls: settings.registry.extraIndexUrls,
        log: (message) => {
          this.app.debug(message);
        },
      });

      if (settings.demo) {
        // No discovery, no poll, no mirror, no provisioning: the fleet is the
        // demo's fixtures and nothing on the network is touched beyond
        // reading the registry index.
        this.mirror = {
          mode: "upstream",
          reason: "demo mode: no firmware is downloaded",
        };
        this.startDemo();
        return;
      }

      if (settings.mirror.enabled) {
        await this.startMirror(dataDir, settings);
        this.manifestRefresh = this.refreshManifests();
      } else {
        this.mirror = {
          mode: "upstream",
          reason: "the firmware mirror is switched off in the settings",
        };
      }

      this.poller = new FleetPoller({
        fleet: this.fleet,
        keys: this.keys,
        settings: settings.discovery,
        log: (message) => {
          this.app.debug(message);
        },
        onError: (message) => {
          // A discovery hiccup is a logged event, not a red plugin.
          this.app.debug(message);
        },
        onCycle: (durationMs) => {
          // A window, so one outage does not raise the timeout for good. A
          // cycle of the poller before a restart does not count.
          if (generation === this.generation) {
            this.recentCyclesS = [
              ...this.recentCyclesS,
              durationMs / 1000,
            ].slice(-RECENT_CYCLES);
          }
          this.report();
          this.runKeyWork();
        },
      });
      await this.poller.start();
    } catch (error) {
      this.app.setPluginError(
        `startup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async stop(): Promise<void> {
    const wasDemo = this.isDemo;
    this.started = false;
    clearInterval(this.demoTimer);
    this.demoTimer = undefined;
    // The fixtures must not outlive demo mode: switched off, the list starts
    // empty and fills from discovery like any other start.
    if (wasDemo) this.fleet.replaceAll([]);
    this.generation += 1;
    this.provisioning = false;
    this.provisionKeyWarned = false;
    this.provisionTried.clear();
    this.keyWork = undefined;
    // Pause before discarding: a queued job left running would keep polling a
    // device, and calling report() on a stopped plugin, long after the user
    // disabled it. A job already writing flash is deliberately NOT interrupted
    // — the device is mid-update and stopping now is worse than letting it
    // finish; it is simply no longer watched.
    this.orchestrator?.pause("the plugin was stopped");
    this.orchestrator = undefined;
    this.dayNight?.stop();
    this.dayNight = undefined;
    await this.poller?.stop();
    this.poller = undefined;
    this.withdrawBroker();
    this.keys = undefined;
    this.store = undefined;
    this.registry = undefined;
  }

  /**
   * Fill the fleet with the demo devices and keep them current: their
   * uptime counts on and their versions follow the registry index.
   */
  private startDemo(): void {
    const generation = this.generation;
    const startedAt = Date.now();
    // Whatever a previous non-demo run found is not shown beside fixtures.
    this.fleet.replaceAll([]);
    // The fixtures from whatever index is at hand, so the fleet is never empty
    // while a slow registry is awaited; the fresh index replaces them after.
    const records = (index: RegistryIndex, now: number): DeviceRecord[] =>
      DEMO_DEVICES.map((device) =>
        demoRecord(
          device,
          index,
          demoBoardId(index, device) ?? undefined,
          startedAt,
          now,
        ),
      );
    const build = (): void => {
      const now = Date.now();
      let fleet: DeviceRecord[];
      try {
        fleet = records(
          this.registryState?.index ?? { schema: 1, projects: [] },
          now,
        );
      } catch (error) {
        // An index this cannot read still leaves the devices on show, at
        // the fallback version, and the next refresh tries again.
        this.app.debug(`demo: registry index unusable: ${String(error)}`);
        fleet = records({ schema: 1, projects: [] }, now);
      }
      this.fleet.replaceAll(fleet);
      this.fleet.markPolled();
      this.report();
    };
    const seed = async (): Promise<void> => {
      try {
        await this.getIndex();
      } catch (error) {
        this.app.debug(`demo: registry index unavailable: ${String(error)}`);
      }
      if (generation !== this.generation || !this.isDemo) return;
      build();
    };
    build();
    void seed();
    this.demoTimer = setInterval(() => {
      void seed();
    }, 15_000);
  }

  /** Force an immediate mDNS re-query and poll. */
  async rescan(): Promise<void> {
    await this.poller?.rescan();
  }

  getKeys(): KeyStore | undefined {
    return this.keys;
  }

  getStore(): FirmwareStore | undefined {
    return this.store;
  }

  getRegistry(): RegistryClient | undefined {
    return this.registry;
  }

  getOrchestrator(): OtaOrchestrator | undefined {
    return this.orchestrator;
  }

  /** The registry as last read, including whether it came from cache. */
  async getIndex(force = false): Promise<IndexResult> {
    const client = this.registry;
    if (client === undefined) {
      return {
        index: { schema: 1, projects: [] },
        stale: true,
        reason: "the plugin is not running",
        warnings: [],
      };
    }
    const maxAgeMs =
      (this.settings?.registry.refreshH ?? DEFAULT_REFRESH_H) * 3600 * 1000;
    this.registryState = await client.getIndex({ maxAgeMs, force });
    return this.registryState;
  }

  /** Whether firmware is served from here or devices are sent to GitHub. */
  getMirrorStatus(): { mode: MirrorMode; reason?: string; publicBase: string } {
    return { ...this.mirror, publicBase: PUBLIC_FW_BASE };
  }

  /**
   * Bring up the firmware cache and its public mount.
   *
   * The mount is verified over HTTP rather than on disk: a correct symlink
   * still fails if the server mounted this package before the link existed, or
   * if something in front of it rewrites the path, and a device fetching a 404
   * is exactly the failure this check exists to catch. A failure here is a
   * degraded mode, never a dead plugin.
   */
  private async startMirror(
    dataDir: string,
    settings: ManagerSettings,
  ): Promise<void> {
    this.store = new FirmwareStore({
      root: join(dataDir, "fw"),
      maxBytes: settings.mirror.maxCacheMb * 1024 * 1024,
      keepVersions: settings.mirror.keepVersions,
      log: (message) => {
        this.app.debug(message);
      },
    });

    const linked = await ensureFirmwareLink({
      dataDir,
      log: (message) => {
        this.app.debug(message);
      },
    });
    if (linked.mode === "upstream") {
      this.mirror = linked;
      this.app.debug(`firmware mirror unavailable: ${String(linked.reason)}`);
      return;
    }

    // Write a probe file and fetch it back through the server's own URL.
    //
    // NOT a dotfile: serve-static ignores dotfiles by default, so a
    // ".mount-probe" 404s even when the mount is working perfectly — verified
    // by serving the same bytes under both names against signalk-server
    // 2.32.0 (dotted 404, undotted 200). A probe that reports a healthy mirror
    // as broken is worse than no probe.
    const probeName = "mount-probe.txt";
    const probeBody = `espos-manager ${Date.now()}`;
    try {
      await this.store.writeProbe(probeName, probeBody);
    } catch (error) {
      this.mirror = { mode: "upstream", reason: String(error) };
      return;
    }

    const origin = this.serverOrigin();
    const verified = await verifyMountServed(async (relative) => {
      const response = await fetch(`${origin}${PUBLIC_FW_BASE}/${relative}`);
      if (!response.ok) return false;
      return (await response.text()).trim() === probeBody;
    }, probeName);

    this.mirror = verified;
    if (verified.mode === "mirror") {
      this.app.debug(`firmware mirror serving at ${origin}${PUBLIC_FW_BASE}`);
    } else {
      this.app.debug(
        `firmware mirror not reachable: ${String(verified.reason)} — devices ` +
          `will be pointed at their upstream release instead`,
      );
    }
  }

  /** This server's own base URL, for the mount probe. */
  private serverOrigin(): string {
    const config = (
      this.app as unknown as {
        config?: { settings?: { port?: number } };
      }
    ).config;
    const port = config?.settings?.port ?? 3000;
    // Deliberately plain http on loopback even when the server also serves
    // https: a self-signed certificate — the common case on a boat, via
    // signalk-ssl — would fail verification for reasons that have nothing to
    // do with whether the mount serves, and the probe would then report a
    // working mirror as broken. The plain listener keeps running alongside.
    return `http://127.0.0.1:${port}`;
  }

  /**
   * `auth.autoProvision`: give every open device the fleet key. Runs after a
   * poll cycle, never alongside another run. A device that refused is tried
   * once per plugin start -- it would refuse every minute, and the log line
   * saying why is enough; one that did not answer is tried again next cycle.
   */
  private async provisionOpenDevices(): Promise<void> {
    const settings = this.settings;
    const keys = this.keys;
    if (
      !this.started ||
      this.provisioning ||
      this.fleetKeyChanging ||
      settings === undefined ||
      keys === undefined ||
      !settings.auth.autoProvision
    ) {
      return;
    }
    const fleetKey = settings.auth.fleetKey ?? "";
    if (!fleetKeyUsable(fleetKey)) {
      if (!this.provisionKeyWarned) {
        this.provisionKeyWarned = true;
        this.app.debug(
          "auto-provisioning is on but the fleet key is not 8-64 bytes; " +
            "no device was changed",
        );
      }
      return;
    }
    const generation = this.generation;
    this.provisioning = true;
    let changed = false;
    try {
      for (const device of this.fleet.list()) {
        // A stop() or settings change mid-run must not keep writing the old key.
        if (!this.started || generation !== this.generation) return;
        const id = device.identity.id;
        if (device.auth !== "open" || device.reachability !== "online")
          continue;
        // Its stored key would win in keyFor(), locking us out of it.
        if (keys.hasOwnKey(id) || this.provisionTried.has(id)) continue;
        const address = device.identity.addresses[0];
        if (address === undefined) continue;
        const client = new DeviceClient({
          address,
          port: device.identity.port,
        });
        const outcome = await provisionFleetKey(
          client,
          fleetKey,
          () => this.started && generation === this.generation,
        );
        // Cancelled mid-write: not a refusal, so leave it untried.
        if (!this.started || generation !== this.generation) return;
        if (outcome.result === "provisioned") {
          changed = true;
          // No longer open: until the next poll says otherwise it may hold
          // the fleet key, and a fleet key change must carry it along.
          this.fleet.setAuth(id, "unknown");
          this.app.debug(`${id}: fleet key set on an open device`);
        } else {
          if (outcome.result !== "unreachable") this.provisionTried.add(id);
          this.app.debug(`${id}: fleet key not set: ${outcome.reason}`);
        }
      }
    } catch (error) {
      this.app.debug(`auto-provisioning failed: ${String(error)}`);
    } finally {
      if (generation === this.generation) this.provisioning = false;
    }
    // The next poll reads the device's new auth state; report only so the
    // log and status reflect a run that changed something.
    if (changed && this.started && generation === this.generation) {
      this.report();
    }
  }

  /**
   * What the webapp may know about the fleet key: whether one is set, and a
   * revision that changes with the key but reveals nothing about it.
   */
  fleetKeyStatus(): { set: boolean; autoProvision: boolean; revision: string } {
    const key = this.settings?.auth.fleetKey ?? "";
    return {
      set: key.trim() !== "",
      autoProvision: this.settings?.auth.autoProvision ?? false,
      revision: fleetKeyRevision(key, this.fleetKeySecret),
    };
  }

  /**
   * Auto-provisioning, then moving devices left on a previous fleet key to
   * the current one. Never alongside a fleet key change, which waits for it.
   */
  private runKeyWork(): void {
    if (this.keyWork !== undefined || this.fleetKeyChanging) return;
    const run = (async () => {
      await this.provisionOpenDevices();
      await this.catchUpPinnedDevices();
    })().finally(() => {
      if (this.keyWork === run) this.keyWork = undefined;
    });
    this.keyWork = run;
  }

  /** A device offline when the fleet key changed gets it once it answers. */
  private async catchUpPinnedDevices(): Promise<void> {
    const keys = this.keys;
    if (
      !this.started ||
      this.fleetKeyChanging ||
      keys === undefined ||
      keys.fleetKey === ""
    ) {
      return;
    }
    try {
      const { updated } = await moveToFleetKey({
        keys,
        devices: this.fleet.list(),
        clientFor: (id) => this.clientFor(id),
      });
      for (const id of updated) {
        this.app.debug(`${id}: moved to the current fleet key`);
      }
    } catch (error) {
      this.app.debug(
        `moving devices to the fleet key failed: ${String(error)}`,
      );
    }
  }

  get fleetKeyBusy(): boolean {
    return this.fleetKeyChanging;
  }

  /**
   * Replace the fleet key ("" removes it), carrying the devices that use it
   * along, and save it to the plugin configuration without a restart.
   */
  async setFleetKey(
    next: string,
    expectRevision?: string,
  ): Promise<FleetKeyChange> {
    const settings = this.settings;
    const keys = this.keys;
    if (!this.started || settings === undefined || keys === undefined) {
      throw new Error("the plugin is not running");
    }
    if (this.fleetKeyChanging) {
      throw new Error("the fleet key is already being changed");
    }
    // Checked here, not in the route, so no other change can slip in between.
    assertFleetKeyRevision(
      settings.auth.fleetKey ?? "",
      expectRevision,
      this.fleetKeySecret,
    );
    this.fleetKeyChanging = true;
    try {
      // A provisioning write already on the wire would land the old key on a
      // device the change did not see; let it finish so it is carried along.
      await this.keyWork;
      this.provisionKeyWarned = false;
      this.provisionTried.clear();
      const result = await changeFleetKey({
        keys,
        devices: this.fleet.list(),
        newKey: next,
        save: async (key) => {
          await this.saveFleetKey(key);
          settings.auth.fleetKey = key;
        },
        clientFor: (id) => this.clientFor(id),
      });
      for (const id of result.updated) {
        this.app.debug(`${id}: moved to the new fleet key`);
      }
      for (const id of result.kept) {
        this.app.debug(`${id}: still on a previous fleet key`);
      }
      return result;
    } finally {
      this.fleetKeyChanging = false;
    }
  }

  /**
   * Write auth.fleetKey into the saved configuration, leaving every other
   * field as the user saved it: writing the merged settings back would freeze
   * today's defaults into the file.
   */
  private async saveFleetKey(key: string): Promise<void> {
    const stored = this.app.readPluginOptions() as {
      configuration?: Record<string, unknown>;
    };
    const configuration = stored.configuration ?? {};
    const auth =
      typeof configuration.auth === "object" && configuration.auth !== null
        ? (configuration.auth as Record<string, unknown>)
        : {};
    await new Promise<void>((resolve, reject) => {
      this.app.savePluginOptions(
        { ...configuration, auth: { ...auth, fleetKey: key } },
        (error) => {
          if (error) reject(error);
          else resolve();
        },
      );
    });
  }

  /** Offer other plugins requests to our devices with their keys (broker/). */
  private publishBroker(): void {
    // Bound to this run's key store: a broker another plugin kept from an
    // earlier run must not reach the keys of a later one.
    const keys = this.keys;
    const broker = createBroker({
      isCurrent: () => this.broker === broker,
      devices: () => (this.isDemo ? [] : this.fleet.list()),
      keyToSend: (id) => keys?.keyToSend(id),
      keyAccepted: (id, key) => keys?.keyAccepted(id, key) ?? false,
      noteRefused: (id, key) => keys?.noteRefused(id, key),
      markLockedOut: (id, retryAfterS) => keys?.markLockedOut(id, retryAfterS),
    });
    this.broker = broker;
    (globalThis as Record<string, unknown>)[BROKER_GLOBAL] = broker;
  }

  private withdrawBroker(): void {
    const g = globalThis as Record<string, unknown>;
    // Only our own: a manager loaded twice must not remove the other's.
    if (this.broker !== undefined && g[BROKER_GLOBAL] === this.broker) {
      delete g[BROKER_GLOBAL];
    }
    this.broker = undefined;
  }

  /** A client for one device, with its key attached when we have one. */
  clientFor(id: string): DeviceClient | undefined {
    // The demo's addresses are fixtures; no client is ever made for one.
    if (this.isDemo) return undefined;
    const device = this.fleet.get(id);
    const address = device?.identity.addresses[0];
    if (device === undefined || address === undefined) return undefined;
    return new DeviceClient({
      address,
      port: device.identity.port,
      key: this.keys?.keyFor(id),
    });
  }

  /**
   * Mirror the firmware a device needs, publish a manifest for it, and queue
   * the install.
   *
   * The image is downloaded here rather than by the device from GitHub, which
   * is the whole point of the mirror: the update then works at anchor. The
   * manifest is written too, so a device configured with
   * `manifest_src = signalk` also finds the same build on its own schedule.
   */
  async startUpdate(
    id: string,
    options: { confirmDowngrade?: boolean } = {},
  ): Promise<{
    ok: boolean;
    status?: number;
    error?: string;
    job?: JobView;
  }> {
    const settings = this.settings;
    const device = this.fleet.get(id);
    const orch = this.orchestrator;
    const store = this.store;
    if (settings === undefined || orch === undefined) {
      return { ok: false, status: 503, error: "the plugin is not running" };
    }
    if (device === undefined) {
      return { ok: false, status: 404, error: `no device ${id}` };
    }
    const snapshot = device.snapshot;
    if (snapshot === undefined) {
      return {
        ok: false,
        error: "this device has not been reached yet — wait for the next poll",
      };
    }
    if (orch.isBusy(id)) {
      return {
        ok: false,
        error: "an update is already running for this device",
      };
    }
    if (this.coprocessorBusy(id)) {
      return {
        ok: false,
        error:
          "the radio co-processor is being updated and the device restarts " +
          "when it is done; install the firmware after that",
      };
    }

    const { index } = await this.getIndex();
    const project = projectForApp(index, snapshot.app);
    if (project === undefined) {
      return {
        ok: false,
        error: `no registry project provides "${snapshot.app}"`,
      };
    }
    const match = matchDevice(project, {
      app: snapshot.app,
      target: snapshotTarget(snapshot),
      board: snapshot.board,
      boardRead: boardSettled(snapshot),
      runningVersion: snapshot.version,
      channel: settings.ota.channel,
      keyFp: snapshot.ota?.running?.keyFp,
      includePrerelease: settings.registry.includePrerelease,
    });
    if (match.build === undefined) {
      return { ok: false, error: match.reason ?? "no update is available" };
    }
    if (match.requiresUsb === true) {
      return {
        ok: false,
        error:
          match.reason ??
          "this update cannot be installed over the air — it needs a USB cable",
      };
    }
    // A device running an unreleased build compares below its own release, so
    // installing "newer" firmware is a downgrade in practice. Require an
    // explicit acknowledgement rather than deciding for the operator.
    if (
      !isReleaseVersion(snapshot.version) &&
      options.confirmDowngrade !== true
    ) {
      return {
        ok: false,
        error:
          `this device is running ${snapshot.version}, which is not a released ` +
          `version — installing ${match.build.version} may replace a newer ` +
          `build with an older one. Confirm to proceed.`,
      };
    }

    const build = match.build;
    let url = build.otaUrl;

    if (store !== undefined && this.mirror.mode === "mirror") {
      const filename = filenameFromUrl(build.otaUrl);
      try {
        await store.ensure({
          url: build.otaUrl,
          app: snapshot.app,
          version: build.version,
          filename,
          expectedBytes: build.otaBytes,
          sha256: build.otaSha256,
        });
        url = firmwareUrlFor(
          snapshot.app,
          build.version,
          filename,
          PUBLIC_FW_BASE,
        );
        await this.writeManifestsFor(project);
      } catch (error) {
        // Mirroring failed: fall back to the upstream URL, which needs the
        // device to have internet but is better than refusing outright.
        this.app.debug(
          `could not mirror ${filename}: ${String(error)} — pointing the ` +
            `device at the upstream release instead`,
        );
      }
    }

    const client = this.clientFor(id);
    if (client === undefined) {
      return { ok: false, error: "no address known for this device" };
    }

    const queued = orch.enqueue({
      deviceId: id,
      client,
      fromVersion: snapshot.version,
      toVersion: build.version,
      url: url.startsWith("/")
        ? `${this.originReachableFrom(device.identity.addresses[0])}${url}`
        : url,
      timeoutMs: settings.ota.installTimeoutS * 1000,
      confirmGraceMs: settings.ota.confirmGraceS * 1000,
      autoConfirm: settings.ota.autoConfirm,
      log: (message) => {
        this.app.debug(message);
      },
    });
    if (!queued.queued) {
      return { ok: false, error: queued.reason };
    }
    return { ok: true, job: orch.get(id) };
  }

  /**
   * The co-processor update status, or why this device cannot do one: its
   * firmware predates the endpoint (espOS before 0.17.0), or it has no
   * co-processor to update.
   */
  async coprocessorStatus(
    id: string,
  ): Promise<
    | { ok: true; status: CoprocessorUpdateStatus }
    | { ok: false; status?: number; error: string }
  > {
    if (this.isDemo) {
      const device = demoDevice(id);
      return device?.coprocessor === undefined
        ? { ok: false, status: 404, error: COPROCESSOR_UNSUPPORTED }
        : {
            ok: true,
            status: {
              state: "idle",
              image: {
                version: device.coprocessor.version,
                sha256: "",
                url: "",
              },
            },
          };
    }
    const client = this.clientFor(id);
    if (client === undefined) {
      return {
        ok: false,
        status: 404,
        error: "no address known for this device",
      };
    }
    try {
      const status = await client.coprocessorStatus();
      const run = this.coprocessorRuns.get(id);
      if (
        run !== undefined &&
        (status.state === "idle" || status.state === "failed")
      ) {
        // Over, so a firmware update may go ahead; how it went still decides
        // where the next attempt downloads from.
        this.coprocessorRuns.set(id, { ...run, at: 0 });
      }
      return { ok: true, status };
    } catch (error) {
      if (error instanceof DeviceHttpError && error.status === 404) {
        return { ok: false, status: 404, error: COPROCESSOR_UNSUPPORTED };
      }
      throw error;
    }
  }

  /**
   * Have the device flash its radio co-processor, from this server's mirror
   * when there is one so it works at anchor.
   *
   * The device names the image (its firmware pins version and SHA-256), the
   * mirror downloads it and checks that hash, and the device checks it again
   * before writing a byte to the co-processor. A mirror that cannot fetch it
   * leaves the device to use its own built-in URL, which needs internet.
   */
  async startCoprocessorUpdate(
    id: string,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    const device = this.fleet.get(id);
    if (device === undefined) {
      return { ok: false, status: 404, error: `no device ${id}` };
    }
    if (this.orchestrator?.isBusy(id) === true) {
      return {
        ok: false,
        error:
          "a firmware update is running for this device; wait for it to finish",
      };
    }
    const current = await this.coprocessorStatus(id);
    if (!current.ok) return current;
    const { image, state, error: lastError } = current.status;
    if (state !== "idle" && state !== "failed") {
      return { ok: false, error: "the co-processor update is already running" };
    }
    // Shape-checked before the server fetches anything: the device names the
    // image, and only an https release with a well-formed hash is mirrored.
    if (
      image === undefined ||
      !/^https:\/\//.test(image.url) ||
      !/^[0-9a-f]{64}$/.test(image.sha256)
    ) {
      return {
        ok: false,
        error: "the device did not say which co-processor image it accepts",
      };
    }

    // The last run from our mirror failed to download: the device cannot reach
    // this server's address, so let it fetch the image itself this time.
    const previous = this.coprocessorRuns.get(id);
    const mirrorUnreachable =
      state === "failed" &&
      previous?.mirrored === true &&
      /^(could not connect|the server answered|the download stopped|no usable Content-Length)/.test(
        lastError ?? "",
      );

    let url: string | undefined;
    const store = this.store;
    if (
      store !== undefined &&
      this.mirror.mode === "mirror" &&
      !mirrorUnreachable
    ) {
      const filename = filenameFromUrl(image.url);
      // The hash in the folder name keeps two images that share a version
      // (another co-processor chip, a rebuilt pin) from sharing a file.
      const version = `${image.version}-${image.sha256.slice(0, 12)}`;
      try {
        await store.ensure({
          url: image.url,
          app: COPROCESSOR_APP,
          version,
          filename,
          expectedBytes: COPROCESSOR_IMAGE_MAX_BYTES,
          sha256: image.sha256,
        });
        url = `${this.originReachableFrom(device.identity.addresses[0])}${firmwareUrlFor(
          COPROCESSOR_APP,
          version,
          filename,
          PUBLIC_FW_BASE,
        )}`;
      } catch (error) {
        this.app.debug(
          `could not mirror the co-processor image ${filename}: ` +
            `${String(error)} — the device will fetch it itself`,
        );
      }
    }

    const client = this.clientFor(id);
    if (client === undefined) {
      return { ok: false, error: "no address known for this device" };
    }
    try {
      await client.coprocessorUpdate(url);
    } catch (error) {
      // busy, unconfirmed, a URL it cannot use: the device's own answer.
      if (error instanceof DeviceHttpError && error.status < 500) {
        return {
          ok: false,
          status: error.status === 404 ? 404 : 409,
          error: error.message,
        };
      }
      throw error;
    }
    this.coprocessorRuns.set(id, {
      at: Date.now(),
      mirrored: url !== undefined,
    });
    return { ok: true };
  }

  /** Whether a co-processor update this server started may still be running. */
  private coprocessorBusy(id: string): boolean {
    const run = this.coprocessorRuns.get(id);
    return run !== undefined && Date.now() - run.at < COPROCESSOR_RUN_MS;
  }

  /**
   * Regenerate an application's manifests from whatever is cached for it: the
   * board-agnostic one and one per declared board. Every one is rewritten,
   * even when empty, so a manifest written before an image moved to a
   * per-board file cannot keep offering it.
   */
  private writeManifestsFor(project: RegistryProject): Promise<void> {
    // One regeneration per app at a time: the start-up refresh and an update
    // both write the same files through the same temporary path, and a plan
    // taken before the other's download landed must not overwrite its result.
    const previous = this.manifestWrites.get(project.app) ?? Promise.resolve();
    const next = previous.then(() => this.regenerateManifests(project));
    const tail = next.catch(() => undefined);
    this.manifestWrites.set(project.app, tail);
    void tail.then(() => {
      if (this.manifestWrites.get(project.app) === tail) {
        this.manifestWrites.delete(project.app);
      }
    });
    return next;
  }

  private async regenerateManifests(project: RegistryProject): Promise<void> {
    const store = this.store;
    if (store === undefined) return;
    const cached = (await store.list()).filter((f) => f.app === project.app);
    const plan = planManifests(project, cached, PUBLIC_FW_BASE);
    const outputs: [string | undefined, typeof plan.app][] = [
      [undefined, plan.app],
      ...plan.boards.entries(),
    ];
    for (const [boardId, builds] of outputs) {
      const { json, warnings } = generateManifest(project.app, builds);
      for (const warning of warnings) this.app.debug(warning);
      try {
        await store.writeManifest(project.app, json, boardId);
      } catch (error) {
        // A board id is registry content; one the store refuses must not
        // keep the other boards' manifests stale, nor fail the update that
        // asked for them.
        this.app.debug(
          `could not write the ${project.app} manifest for board ` +
            `${String(boardId)}: ${String(error)}`,
        );
      }
    }
    // A board the registry dropped or renamed keeps no manifest: a device
    // still pointed at it would otherwise go on being offered what it lists.
    for (const boardId of await store.manifestBoards(project.app)) {
      if (plan.boards.has(boardId)) continue;
      try {
        await store.removeManifest(project.app, boardId);
      } catch (error) {
        this.app.debug(
          `could not remove the ${project.app} manifest for board ` +
            `${boardId}: ${String(error)}`,
        );
      }
    }
  }

  /**
   * Rewrite every mirrored application's manifests against the current index.
   *
   * Run at start so a manifest written by an earlier version of this plugin,
   * or against an older index, does not keep offering what it no longer
   * should until the next plugin-driven update. Also loads the index the
   * fleet view resolves boards with.
   */
  private async refreshManifests(): Promise<void> {
    const store = this.store;
    if (store === undefined || this.mirror.mode !== "mirror") return;
    try {
      const { index } = await this.getIndex();
      // Apps whose last image went still hold a manifest, which must be
      // emptied rather than left listing files that are gone. An app the
      // index omits is left alone: an outage or a malformed entry omits it
      // as well as a removal does.
      const apps = new Set([
        ...(await store.list()).map((f) => f.app),
        ...(await store.manifestApps()),
      ]);
      for (const app of apps) {
        const project = projectForApp(index, app);
        if (project !== undefined) await this.writeManifestsFor(project);
      }
    } catch (error) {
      this.app.debug(
        `could not refresh the update manifests: ${String(error)}`,
      );
    }
  }

  /**
   * Whether this mirror should serve the manifest a device will be pointed
   * at (the board's, or the app's without a board) and still has none after
   * writing the app's manifests once more. An app nothing was mirrored for
   * yet has never had them written; a failed write is retried here.
   */
  async manifestMissing(app: string, boardId?: string): Promise<boolean> {
    const store = this.store;
    if (store === undefined || this.mirror.mode !== "mirror") return false;
    const has = async (): Promise<boolean> => {
      try {
        return (await store.readManifest(app, boardId)) !== undefined;
      } catch {
        return false;
      }
    };
    if (await has()) return false;
    const index = this.registryState?.index;
    const project = index === undefined ? undefined : projectForApp(index, app);
    if (project === undefined) return true;
    try {
      await this.writeManifestsFor(project);
    } catch (error) {
      this.app.debug(`could not write the ${app} manifests: ${String(error)}`);
    }
    return !(await has());
  }

  /**
   * Resolves once the start-up refresh and any queued regeneration for this
   * app have written its manifests, so a path handed to a device exists.
   */
  async manifestsSettled(app: string): Promise<void> {
    await this.manifestRefresh;
    await this.manifestWrites.get(app);
  }

  /**
   * The registry's id for the board whose manifest a device reads, from the
   * index already held. Undefined means "the application's manifest"; null
   * means the answer is not known yet: no index has been fetched, the index
   * lacks the app's project, or the device has not reported the chip the
   * answer depends on. A caller can so tell "no board" from "cannot say".
   */
  boardIdFor(
    app: string | undefined,
    reported: string | undefined,
    target: Target | undefined,
    boardRead = true,
  ): string | undefined | null {
    if (app === undefined) return undefined;
    const index = this.registryState?.index;
    if (index === undefined) return null;
    const project = projectForApp(index, app);
    if (project === undefined) return null;
    return manifestBoardId(project.boards, target, reported, boardRead);
  }

  /**
   * The catalogue board and jobs for a device, from the index already held.
   * Nothing before the first fetch: a label can wait for the registry.
   */
  hardwareFor(
    app: string | undefined,
    reported: string | undefined,
  ): DeviceHardware {
    const index = this.registryState?.index;
    if (index === undefined) return { useCases: [] };
    return hardwareFor(index, app, reported);
  }

  /**
   * A base URL for THIS server that the given device can actually reach.
   *
   * serverOrigin() is loopback, which is right for our own mount probe and
   * catastrophic in a firmware URL: a device resolving 127.0.0.1 looks at
   * itself and finds nothing. The address is therefore derived from the route
   * the device already uses to reach us — the local interface address on the
   * same network as the device — so the URL works from where the device sits.
   */
  originReachableFrom(deviceAddress: string | undefined): string {
    const config = (
      this.app as unknown as { config?: { settings?: { port?: number } } }
    ).config;
    const port = config?.settings?.port ?? 3000;
    const host = localAddressFor(deviceAddress);
    return `http://${host}:${port}`;
  }

  /** Status line plus deltas, after every cycle. */
  private report(): void {
    // A poll cycle or OTA job still running when the plugin stops ends later.
    if (!this.started) return;
    try {
      this.app.setPluginStatus(
        this.isDemo
          ? `demo mode: ${this.fleet.summary()}`
          : this.fleet.summary(),
      );
      // Virtual devices stay out of the server's data model, where they
      // would read as real ones to every other client.
      const settings = this.settings;
      if (!this.isDemo && settings !== undefined) {
        publishFleetDeltas(
          this.app,
          PLUGIN_ID,
          this.fleet.list(),
          fleetTimeoutS(
            settings.discovery.pollIntervalS,
            Math.max(0, ...this.recentCyclesS),
          ),
        );
      }
    } catch (error) {
      this.app.debug(`reporting failed: ${String(error)}`);
    }
  }
}

/** How many poll cycles the fleet paths' timeout looks back on. */
const RECENT_CYCLES = 10;

/** The mirror's folder for co-processor images, beside the apps' own. */
const COPROCESSOR_APP = "espos-coprocessor";

/** espOS refuses a larger image; the cache budget is checked against it. */
const COPROCESSOR_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Download, write and restart take a minute or two over SDIO; a firmware
 * update is held off this long after one starts, unless a status read
 * says it ended sooner.
 */
const COPROCESSOR_RUN_MS = 5 * 60 * 1000;

const COPROCESSOR_UNSUPPORTED =
  "this device's firmware cannot update its radio co-processor; install a " +
  "firmware release built on espOS 0.17.0 or newer first";

export { filenameFromUrl };

/**
 * The address of the local interface that shares a network with `peer`.
 *
 * A device on the boat LAN must be handed the server's LAN address, not
 * loopback and not a container-internal address. Matching on the longest
 * shared prefix picks the right interface on a host with several (a boat
 * server commonly has both wifi and ethernet).
 */
export function localAddressFor(
  peer: string | undefined,
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string {
  const candidates: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const entry of list ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      candidates.push(entry.address);
    }
  }
  if (candidates.length === 0) return "127.0.0.1";
  if (peer === undefined) return candidates[0] ?? "127.0.0.1";

  const peerParts = peer.split(".");
  let best = candidates[0] ?? "127.0.0.1";
  let bestScore = -1;
  for (const candidate of candidates) {
    const parts = candidate.split(".");
    let score = 0;
    while (
      score < 4 &&
      parts[score] !== undefined &&
      parts[score] === peerParts[score]
    ) {
      score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}
