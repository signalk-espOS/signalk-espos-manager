/**
 * The webapp-facing HTTP API.
 *
 * Everything here lives under `/plugins/signalk-espos-manager/*`, which the
 * Signal K server gates to administrators. That is correct for a tool that
 * reconfigures and reflashes hardware — and it is exactly why the firmware
 * manifest a DEVICE fetches must not live here (a device holds a device
 * token, not an admin one). That goes under the public webapp mount instead.
 */

import type { ManagerService } from "../service.js";
import { PLUGIN_ID, PUBLIC_FW_BASE } from "../config.js";
import { configureOta } from "../ota/configure.js";
import { matchDevice, projectForApp } from "../registry/resolve.js";
import { summariseReleaseNotes } from "../mirror/manifest.js";
import { DeviceClient } from "../device/client.js";
import { FleetKeyChangedError, generateFleetKey } from "../device/fleetKey.js";
import { fleetKeyUsable } from "../device/provision.js";
import { boardSettled } from "../fleet/state.js";
import { deviceTarget, serializeDevice, serializeFleet } from "./serialize.js";

interface ResponseLike {
  status(code: number): ResponseLike;
  json(body: unknown): unknown;
}

interface RequestLike {
  params?: Record<string, string>;
  body?: unknown;
}

type Handler = (req: RequestLike, res: ResponseLike) => unknown;

export interface PluginRouter {
  get(path: string, handler: Handler): unknown;
  post(path: string, handler: Handler): unknown;
  delete(path: string, handler: Handler): unknown;
  /** Permission registrar (Signal K >= 2.x); feature-detect before use. */
  access?(level: "readonly" | "readwrite"): PluginRouter;
}

/** What a refused write says in demo mode. */
export const DEMO_REFUSAL = "Not available in the demo";

function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // Node's fetch reports every network failure as "fetch failed" and keeps
  // the reason (ECONNREFUSED, ENOTFOUND, ...) in `cause`, where a JSON reply
  // would otherwise drop it.
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && !error.message.includes(code)
    ? `${error.message} (${code})`
    : error.message;
}

export function registerRoutes(
  router: PluginRouter,
  getService: () => ManagerService,
): void {
  // registerWithRouter outlives stop(), so every handler that needs a running
  // plugin says 503 rather than acting on a stopped one.
  const guard =
    (handler: Handler): Handler =>
    (req, res) => {
      if (!getService().isRunning) {
        return res.status(503).json({ error: `${PLUGIN_ID} is not running` });
      }
      return handler(req, res);
    };

  const readonly =
    typeof router.access === "function" ? router.access("readonly") : router;

  // Every route that changes something. In demo mode each is refused here,
  // administrators included: the page's disabled buttons are a courtesy, this
  // is the lock.
  const refuseInDemo =
    (handler: Handler): Handler =>
    (req, res) => {
      if (getService().isDemo) {
        return res.status(403).json({ error: DEMO_REFUSAL });
      }
      return handler(req, res);
    };
  const writes = {
    post: (path: string, handler: Handler) =>
      router.post(path, refuseInDemo(handler)),
    delete: (path: string, handler: Handler) =>
      router.delete(path, refuseInDemo(handler)),
  };

  // GET /api/fleet — the device list behind the Fleet page.
  readonly.get(
    "/api/fleet",
    guard((_req, res) => {
      const service = getService();
      return res.json({
        ...serializeFleet(
          service.fleet.list(),
          service.fleet.getWarnings(),
          service.getKeys(),
          (app, board, target, boardRead) =>
            service.boardIdFor(app, board, target, boardRead),
          (app, board) => service.hardwareFor(app, board),
          (address) => service.originReachableFrom(address),
        ),
        fleetKey: service.fleetKeyStatus(),
        // With the devices, so the web app never shows one mode's fleet
        // with the other mode's controls.
        demo: service.isDemo,
      });
    }),
  );

  // GET /api/fleet/:id — one device in full.
  readonly.get(
    "/api/fleet/:id",
    guard((req, res) => {
      const id = req.params?.id ?? "";
      const service = getService();
      const device = service.fleet.get(id);
      if (device === undefined) {
        return res.status(404).json({ error: `no device ${id}` });
      }
      return res.json(
        serializeDevice(
          device,
          service.getKeys(),
          (app, board, target, boardRead) =>
            service.boardIdFor(app, board, target, boardRead),
          (app, board) => service.hardwareFor(app, board),
          (address) => service.originReachableFrom(address),
        ),
      );
    }),
  );

  // POST /api/discovery/rescan — re-query mDNS and poll now.
  writes.post(
    "/api/discovery/rescan",
    guard((_req, res) => {
      void (async () => {
        try {
          await getService().rescan();
          res.json({ ok: true, devices: getService().fleet.size });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // POST /api/fleet/:id/key — store a key for one device and try it once.
  writes.post(
    "/api/fleet/:id/key",
    guard((req, res) => {
      void (async () => {
        const id = req.params?.id ?? "";
        const body =
          typeof req.body === "object" && req.body !== null
            ? (req.body as Record<string, unknown>)
            : {};
        const key = typeof body.key === "string" ? body.key.trim() : "";
        if (key === "") {
          res.status(400).json({ error: "a key is required" });
          return;
        }
        const service = getService();
        const keys = service.getKeys();
        if (keys === undefined) {
          res.status(503).json({ error: "key store unavailable" });
          return;
        }
        const lockedUntil = keys.lockedOutUntil(id);
        if (lockedUntil !== undefined) {
          // Saying this plainly beats silently queueing an attempt that the
          // device will refuse anyway.
          res.status(409).json({
            error: "device is locked out after failed key attempts",
            retryAt: new Date(lockedUntil).toISOString(),
          });
          return;
        }
        try {
          await keys.setKeyFor(id, key);
          await service.rescan();
          res.json({ ok: true, auth: service.fleet.get(id)?.auth });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // POST /api/fleet-key — generate a fleet key ({generate: true}) or set a
  // given one ({key}), moving the devices that use the old one along.
  writes.post(
    "/api/fleet-key",
    guard((req, res) => {
      void (async () => {
        const body =
          typeof req.body === "object" && req.body !== null
            ? (req.body as Record<string, unknown>)
            : {};
        const generated = body.generate === true;
        const key = generated
          ? generateFleetKey()
          : typeof body.key === "string"
            ? body.key.trim()
            : "";
        if (!fleetKeyUsable(key)) {
          res
            .status(400)
            .json({ error: "the fleet key must be 8 to 64 bytes" });
          return;
        }
        const service = getService();
        if (service.fleetKeyBusy) {
          res
            .status(409)
            .json({ error: "the fleet key is already being changed" });
          return;
        }
        try {
          const result = await service.setFleetKey(key);
          // A generated key is returned once, so it can be copied into a
          // device's own web login; the admin can read it again in the plugin
          // configuration, which this route is no less protected than.
          res.json({ ok: true, ...result, key: generated ? key : undefined });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // DELETE /api/fleet-key — stop using a fleet key. Devices that used it keep
  // it as their own key; none is opened.
  writes.delete(
    "/api/fleet-key",
    guard((req, res) => {
      void (async () => {
        // body: { revision } from GET /api/fleet, so only the key the page
        // showed is removed. Without it any key is removed, as before.
        const body =
          typeof req.body === "object" && req.body !== null
            ? (req.body as Record<string, unknown>)
            : {};
        const revision =
          typeof body.revision === "string" ? body.revision : undefined;
        const service = getService();
        if (service.fleetKeyBusy) {
          res
            .status(409)
            .json({ error: "the fleet key is already being changed" });
          return;
        }
        try {
          const result = await service.setFleetKey("", revision);
          res.json({ ok: true, ...result });
        } catch (error) {
          res
            .status(error instanceof FleetKeyChangedError ? 409 : 500)
            .json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // GET /api/mirror — what firmware is cached and whether devices can reach it.
  readonly.get(
    "/api/mirror",
    guard((_req, res) => {
      void (async () => {
        try {
          const service = getService();
          const status = service.getMirrorStatus();
          const store = service.getStore();
          const files = store === undefined ? [] : await store.list();
          res.json({
            ...status,
            cachedBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0),
            files: files.map((f) => ({
              app: f.app,
              version: f.version,
              filename: f.filename,
              sizeBytes: f.sizeBytes,
            })),
          });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // GET /api/registry — the project list behind the Store page.
  readonly.get(
    "/api/registry",
    guard((_req, res) => {
      void (async () => {
        try {
          const result = await getService().getIndex();
          res.json({
            projects: result.index.projects,
            useCases: (result.index.useCases ?? []).map(
              ({ id, title, projects }) => ({ id, title, projects }),
            ),
            updated: result.index.updated,
            stale: result.stale,
            fetchedAt:
              result.fetchedAt === undefined
                ? undefined
                : new Date(result.fetchedAt).toISOString(),
            reason: result.reason,
            warnings: result.warnings,
          });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // GET /api/registry/index — the merged index whole, for the flasher this
  // plugin serves, so it offers the registries configured here and lists
  // firmware from the cached copy when the boat is offline.
  readonly.get(
    "/api/registry/index",
    guard((_req, res) => {
      void (async () => {
        try {
          const { index } = await getService().getIndex();
          res.json({
            esposLatest: index.esposLatest,
            projects: index.projects,
            boards: index.boards ?? [],
            useCases: index.useCases ?? [],
          });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // POST /api/registry/refresh — re-read the registry now.
  writes.post(
    "/api/registry/refresh",
    guard((_req, res) => {
      void (async () => {
        try {
          const result = await getService().getIndex(true);
          res.json({
            ok: !result.stale,
            projects: result.index.projects.length,
            stale: result.stale,
            reason: result.reason,
          });
        } catch (error) {
          res.status(502).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // GET /api/fleet/:id/available — what this device could be updated to.
  readonly.get(
    "/api/fleet/:id/available",
    guard((req, res) => {
      void (async () => {
        try {
          const id = req.params?.id ?? "";
          const service = getService();
          const device = service.fleet.get(id);
          if (device === undefined) {
            res.status(404).json({ error: `no device ${id}` });
            return;
          }
          const app = device.snapshot?.app;
          if (app === undefined) {
            res.json({
              reason: "this device has not reported which firmware it runs yet",
            });
            return;
          }
          const { index } = await service.getIndex();
          const project = projectForApp(index, app);
          if (project === undefined) {
            res.json({
              reason: `no registry project provides "${app}"`,
            });
            return;
          }
          const settings = service.getSettings();
          const match = matchDevice(project, {
            app,
            target: deviceTarget(device),
            board: device.snapshot?.board,
            boardRead: boardSettled(device.snapshot),
            runningVersion: device.snapshot?.version ?? "",
            channel: settings?.ota.channel ?? "stable",
            keyFp: device.snapshot?.ota?.running?.keyFp,
            includePrerelease: settings?.registry.includePrerelease,
          });
          // A release body is markdown — headings, commit links, bullet lists.
          // Rendered raw it buries the page (seen in the browser check), so
          // the same one-line summary the device gets is what the UI shows,
          // with the full notes a click away.
          const build =
            match.build === undefined
              ? undefined
              : {
                  ...match.build,
                  notes: summariseReleaseNotes(match.build.notes),
                };
          res.json({
            project: {
              id: project.id,
              name: project.name,
              repo: project.repo,
              official: project.official === true,
            },
            ...match,
            build,
          });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // POST /api/fleet/:id/configure-ota — point a device at this server.
  writes.post(
    "/api/fleet/:id/configure-ota",
    guard((req, res) => {
      void (async () => {
        try {
          const id = req.params?.id ?? "";
          const service = getService();
          const device = service.fleet.get(id);
          if (device === undefined) {
            res.status(404).json({ error: `no device ${id}` });
            return;
          }
          const app = device.snapshot?.app;
          if (app === undefined) {
            res.status(409).json({
              error:
                "this device has not reported which firmware it runs yet — " +
                "wait for the next poll",
            });
            return;
          }
          const address = device.identity.addresses[0];
          if (address === undefined) {
            res.status(409).json({ error: "no address known for this device" });
            return;
          }
          const settings = service.getSettings();
          const keys = service.getKeys();
          const client = new DeviceClient({
            address,
            port: device.identity.port,
            key: keys?.keyFor(id),
          });
          // Loaded first: the board a device resolves to picks its manifest,
          // and right after a restart the index may not be held yet.
          const { index } = await service.getIndex();
          // Without the project its board cannot resolve, and the app
          // manifest a multi-board or sole-board project leaves nearly empty
          // would quietly stop this device's updates.
          if (projectForApp(index, app) === undefined) {
            res.status(409).json({
              error:
                `no registry project provides "${app}" — ` +
                "retry when the registry is available",
            });
            return;
          }
          await service.manifestsSettled(app);
          const resolved = service.boardIdFor(
            app,
            device.snapshot?.board,
            deviceTarget(device),
            boardSettled(device.snapshot),
          );
          // A device that names no board may read the manifest of the board
          // its chip's silent devices are (manifestBoardId), so until it
          // reports the chip the path is a guess.
          if (resolved === null) {
            res.status(409).json({
              error:
                deviceTarget(device) === undefined
                  ? "this device has not reported its chip yet — " +
                    "wait for the next poll"
                  : !boardSettled(device.snapshot)
                    ? "this device's board could not be read yet — " +
                      "wait for the next poll"
                    : "the registry is not loaded yet — retry in a moment",
            });
            return;
          }
          const boardId = resolved ?? undefined;
          // A manifest whose write failed would leave the device fetching a
          // 404 on every check, with nothing on screen saying why.
          if (await service.manifestMissing(app, boardId)) {
            res.status(503).json({
              error:
                (boardId === undefined
                  ? `the update manifest for "${app}"`
                  : `the update manifest for board "${boardId}"`) +
                " could not be written — see the plugin log",
            });
            return;
          }
          const result = await configureOta({
            client,
            app,
            channel: settings?.ota.channel ?? "stable",
            publicBase: PUBLIC_FW_BASE,
            boardId,
            origin: service.originReachableFrom(address),
            signalkClient: device.snapshot?.signalkClient !== false,
          });
          service.fleet.setOtaConfig(id, {
            manifestSrc: result.applied.manifestSrc,
            manifestPath: result.applied.manifestPath,
            manifestUrl: result.applied.manifestUrl,
          });
          res.json({ ok: true, ...result });
        } catch (error) {
          // A firmware without the setting rejects the write as an unknown key.
          // Naming that is the difference between a dead end and an explanation:
          // the device cannot be pointed at a manifest until it is updated, and
          // the update must go over USB because it cannot fetch one. Seen on an
          // espOS 0.7.0 gateway.
          const message = errorMessage(error);
          res.status(502).json({
            error: /unknown key/i.test(message)
              ? `${message} — this firmware is too old to be pointed at an ` +
                `update manifest, so it has to be updated over USB first`
              : message,
          });
        }
      })();
    }),
  );

  // GET /api/jobs — every update this session knows about.
  readonly.get(
    "/api/jobs",
    guard((_req, res) => {
      const orch = getService().getOrchestrator();
      res.json({
        jobs: orch?.list() ?? [],
        paused: orch?.isPaused ?? false,
        pausedReason: orch?.getPausedReason(),
      });
    }),
  );

  // POST /api/jobs/resume — continue a queue paused by a failure.
  writes.post(
    "/api/jobs/resume",
    guard((_req, res) => {
      const orch = getService().getOrchestrator();
      if (orch === undefined) {
        res.status(503).json({ error: "no update queue" });
        return;
      }
      orch.resume();
      res.json({ ok: true, paused: orch.isPaused });
    }),
  );

  // POST /api/fleet/:id/update — mirror the firmware, then install it.
  writes.post(
    "/api/fleet/:id/update",
    guard((req, res) => {
      void (async () => {
        try {
          const id = req.params?.id ?? "";
          const body =
            typeof req.body === "object" && req.body !== null
              ? (req.body as Record<string, unknown>)
              : {};
          const result = await getService().startUpdate(id, {
            confirmDowngrade: body.confirmDowngrade === true,
          });
          if (!result.ok) {
            res.status(result.status ?? 409).json({ error: result.error });
            return;
          }
          res.json({ ok: true, job: result.job });
        } catch (error) {
          res.status(502).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // DELETE /api/fleet/:id/job — drop a queued update.
  writes.delete(
    "/api/fleet/:id/job",
    guard((req, res) => {
      const id = req.params?.id ?? "";
      const orch = getService().getOrchestrator();
      const result = orch?.cancel(id) ?? {
        cancelled: false,
        reason: "no update queue",
      };
      res.status(result.cancelled ? 200 : 409).json(result);
    }),
  );

  // POST /api/fleet/:id/confirm — accept a pending image.
  writes.post(
    "/api/fleet/:id/confirm",
    guard((req, res) => {
      void (async () => {
        try {
          const client = getService().clientFor(req.params?.id ?? "");
          if (client === undefined) {
            res.status(404).json({ error: "no such device" });
            return;
          }
          await client.otaConfirm();
          res.json({ ok: true });
        } catch (error) {
          res.status(502).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // POST /api/fleet/:id/rollback — go back to the previous image.
  writes.post(
    "/api/fleet/:id/rollback",
    guard((req, res) => {
      void (async () => {
        try {
          const client = getService().clientFor(req.params?.id ?? "");
          if (client === undefined) {
            res.status(404).json({ error: "no such device" });
            return;
          }
          await client.otaRollback();
          res.json({ ok: true });
        } catch (error) {
          res.status(502).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // GET /api/fleet/:id/coprocessor — the radio co-processor update's status.
  readonly.get(
    "/api/fleet/:id/coprocessor",
    guard((req, res) => {
      void (async () => {
        try {
          const result = await getService().coprocessorStatus(
            req.params?.id ?? "",
          );
          if (!result.ok) {
            res.status(result.status ?? 409).json({ error: result.error });
            return;
          }
          res.json(result.status);
        } catch (error) {
          res.status(502).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // POST /api/fleet/:id/coprocessor — flash the radio co-processor.
  writes.post(
    "/api/fleet/:id/coprocessor",
    guard((req, res) => {
      void (async () => {
        try {
          const result = await getService().startCoprocessorUpdate(
            req.params?.id ?? "",
          );
          if (!result.ok) {
            res.status(result.status ?? 409).json({ error: result.error });
            return;
          }
          res.json({ ok: true });
        } catch (error) {
          res.status(502).json({ error: errorMessage(error) });
        }
      })();
    }),
  );

  // DELETE /api/fleet/:id — forget a device and its key.
  writes.delete(
    "/api/fleet/:id",
    guard((req, res) => {
      void (async () => {
        const id = req.params?.id ?? "";
        try {
          const service = getService();
          // Deleting the key touches the disk and can fail (permissions, a
          // full card). Unhandled, the rejection escapes this un-awaited IIFE
          // and the request simply never answers.
          await service.getKeys()?.removeKeyFor(id);
          const removed = service.fleet.forget(id);
          res.json({ ok: removed });
        } catch (error) {
          res.status(500).json({ error: errorMessage(error) });
        }
      })();
    }),
  );
}
