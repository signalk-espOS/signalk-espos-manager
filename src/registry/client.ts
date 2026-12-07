/**
 * Fetch and cache the registry index.
 *
 * A boat is offline more often than not, and a store that empties itself the
 * moment the connection drops is useless exactly when someone is trying to fix
 * something. So the last good copy is kept on disk and served with a `stale`
 * flag; only a completely absent cache produces "unavailable".
 *
 * One conditional request per refresh, from raw.githubusercontent.com, with no
 * token and no API rate limit — the registry's own CI pre-resolves each
 * project's releases into the index so the plugin never calls the GitHub API.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mergeIndexes } from "./resolve.js";
import type { Channel } from "../types.js";
import type {
  HardwareBoard,
  RegistryBoard,
  RegistryBuild,
  RegistryIndex,
  RegistryProject,
  RegistryRelease,
  UseCase,
} from "./types.js";

export interface RegistryClientOptions {
  /** Where to cache; usually <dataDir>/cache. */
  cacheDir: string;
  indexUrl: string;
  extraIndexUrls?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  now?: () => number;
}

export interface IndexResult {
  index: RegistryIndex;
  /** True when this came from cache after a failed or skipped refresh. */
  stale: boolean;
  fetchedAt?: number;
  /** Why the live fetch did not happen or did not work. */
  reason?: string;
  warnings: string[];
}

interface CacheEntry {
  url: string;
  etag?: string;
  fetchedAt: number;
  body: string;
}

/** How often to look for a new index, in hours, unless configured. */
export const DEFAULT_REFRESH_H = 1;

interface FetchResult {
  index: RegistryIndex;
  stale: boolean;
  fetchedAt?: number;
  reason?: string;
}

const EMPTY: RegistryIndex = { schema: 1, projects: [] };

/** Validate enough of an index to trust it; unknown fields are ignored. */
export function parseIndex(raw: unknown): RegistryIndex {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("the registry index is not an object");
  }
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.projects)) {
    throw new Error("the registry index has no projects array");
  }
  const projects: RegistryProject[] = [];
  for (const entry of body.projects) {
    if (typeof entry !== "object" || entry === null) continue;
    const project = entry as Record<string, unknown>;
    const id = project.id;
    const app = project.app;
    const repo = project.repo;
    const name = project.name;
    // id, app and targets are load-bearing: without them an entry can neither
    // be matched to a device nor mirrored. Skip rather than fail the whole
    // index, so one bad third-party entry cannot empty the store.
    if (
      typeof id !== "string" ||
      typeof app !== "string" ||
      !Array.isArray(project.targets)
    ) {
      continue;
    }
    const boards = parseBoards(project.boards);
    if (boards === null) continue;
    projects.push({
      ...(project as unknown as RegistryProject),
      id,
      app,
      name: typeof name === "string" ? name : id,
      repo: typeof repo === "string" ? repo : "",
      targets: project.targets.filter(
        (t): t is string => typeof t === "string",
      ),
      boards,
      releases: parseReleases(project.releases),
    });
  }
  return {
    schema: 1,
    updated: typeof body.updated === "string" ? body.updated : undefined,
    esposLatest: optionalString(body.esposLatest),
    projects,
    boards: parseHardware(body.boards),
    useCases: parseUseCases(body.useCases),
  };
}

function records(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null,
  );
}

// Every consumer filters and indexes these lists, so a shape the code cannot
// walk is dropped here, once, rather than guarded wherever it is read.
//
// A board list is all or nothing. Dropping one unreadable board would leave
// its chip looking like it has a single board, and a build that names no
// board would then be offered to a device it was not built for. So a project
// with any unreadable board is skipped (null), like one without an id.
function parseBoards(raw: unknown): RegistryBoard[] | undefined | null {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return null;
  const boards: RegistryBoard[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const board = entry as Record<string, unknown>;
    if (typeof board.id !== "string" || typeof board.target !== "string") {
      return null;
    }
    boards.push({
      ...(board as unknown as RegistryBoard),
      id: board.id,
      target: board.target,
      name: typeof board.name === "string" ? board.name : board.id,
      reportedAs: optionalString(board.reportedAs),
      reportsNoBoard: board.reportsNoBoard === true ? true : undefined,
      runsOn: Array.isArray(board.runsOn) ? strings(board.runsOn) : undefined,
      flashMinBytes: positiveNumber(board.flashMinBytes),
    });
  }
  return boards;
}

function parseReleases(raw: unknown): RegistryRelease[] | undefined {
  if (raw === undefined) return undefined;
  return records(raw).flatMap((release) => {
    // An absent channel is stable, as in the registry schema.
    const channel = release.channel ?? "stable";
    if (typeof release.version !== "string" || typeof channel !== "string") {
      return [];
    }
    return [
      {
        ...(release as unknown as RegistryRelease),
        version: release.version,
        tag: typeof release.tag === "string" ? release.tag : release.version,
        channel: channel as Channel,
        builds: records(release.builds).filter(
          (build): build is Record<string, unknown> & RegistryBuild =>
            typeof build.target === "string",
        ),
      },
    ];
  });
}

// Compared and printed as a size; a string or 0 would read as "NaN MB" and
// pass every comparison.
function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// Rendered as a link and an image source, so a third-party index must not be
// able to slip in a javascript: URL; the registry's schema allows only https.
function httpsUrl(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("https://")
    ? value
    : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

// The catalogue only labels devices; nothing installs from it. So a malformed
// entry is dropped quietly, and an index without one still serves the store.
// Fields this side does not read are kept for the flasher, which reads the
// merged index from here and checks its own.
function parseHardware(raw: unknown): HardwareBoard[] {
  return records(raw).flatMap((board) => {
    if (typeof board.id !== "string" || typeof board.name !== "string") {
      return [];
    }
    return [
      {
        ...board,
        id: board.id,
        name: board.name,
        vendor: optionalString(board.vendor),
        model: optionalString(board.model),
        image: httpsUrl(board.image),
        imageCredit: optionalString(board.imageCredit),
        buyUrl: httpsUrl(board.buyUrl),
      },
    ];
  });
}

function parseUseCases(raw: unknown): UseCase[] {
  return records(raw).flatMap((useCase) => {
    if (typeof useCase.id !== "string" || typeof useCase.title !== "string") {
      return [];
    }
    return [
      {
        ...useCase,
        id: useCase.id,
        title: useCase.title,
        projects: strings(useCase.projects),
        boards: records(useCase.boards).flatMap((board) =>
          typeof board.id === "string"
            ? [
                {
                  ...board,
                  id: board.id,
                  fits:
                    typeof board.fits === "boolean" ? board.fits : undefined,
                },
              ]
            : [],
        ),
      },
    ];
  });
}

/**
 * Parse a cached body, returning undefined rather than throwing.
 *
 * A cache file can be valid JSON at the envelope level and still not be an
 * index — a truncated write, or a schema that moved on. Left unguarded, a
 * corrupt-but-fresh cache throws out of getIndex() into a route handler and
 * the poll loop, and nothing short of deleting the file by hand recovers it.
 */
function tryParse(body: string): RegistryIndex | undefined {
  try {
    return parseIndex(JSON.parse(body));
  } catch {
    return undefined;
  }
}

export class RegistryClient {
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  /**
   * One live fetch per URL at a time. The UI poll, an update check and Check
   * now can all ask at once; each would write the cache, and on Windows a
   * rename onto a file another rename is replacing fails with EPERM, which
   * reads as an unreachable registry. Later callers share the first answer.
   */
  private readonly inflight = new Map<string, Promise<FetchResult>>();

  constructor(private readonly options: RegistryClientOptions) {
    this.log = options.log ?? ((): void => {});
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private cachePath(url: string): string {
    // One cache file per URL, named from a SHA-256 prefix so any URL is
    // filesystem-safe. A 32-bit rolling hash was not good enough: two
    // configured index URLs that collided would share a cache entry and each
    // would serve the other's projects, which is a wrong answer rather than a
    // slow one.
    const digest = createHash("sha256").update(url, "utf8").digest("hex");
    return join(this.options.cacheDir, `registry-${digest.slice(0, 32)}.json`);
  }

  private async readCache(url: string): Promise<CacheEntry | undefined> {
    try {
      const raw: unknown = JSON.parse(
        await readFile(this.cachePath(url), "utf8"),
      );
      if (
        typeof raw === "object" &&
        raw !== null &&
        typeof (raw as CacheEntry).body === "string"
      ) {
        return raw as CacheEntry;
      }
    } catch {
      // No cache yet, or unreadable.
    }
    return undefined;
  }

  private async writeCache(entry: CacheEntry): Promise<void> {
    await mkdir(this.options.cacheDir, { recursive: true });
    const path = this.cachePath(entry.url);
    // A name of its own, for two clients sharing one cache directory; one
    // client's own writes are already one at a time (`inflight`).
    const tmp = `${path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(entry), "utf8");
    await rename(tmp, path);
  }

  /** Fetch one index URL, falling back to its cache. */
  private fetchOne(
    url: string,
    maxAgeMs: number,
    force: boolean,
  ): Promise<FetchResult> {
    const running = this.inflight.get(url);
    if (running !== undefined) return running;
    const started = this.fetchFresh(url, maxAgeMs, force).finally(() => {
      this.inflight.delete(url);
    });
    this.inflight.set(url, started);
    return started;
  }

  private async fetchFresh(
    url: string,
    maxAgeMs: number,
    force: boolean,
  ): Promise<FetchResult> {
    const cached = await this.readCache(url);
    const cachedIndex =
      cached === undefined ? undefined : tryParse(cached.body);
    const fresh =
      cached !== undefined &&
      cachedIndex !== undefined &&
      this.now() - cached.fetchedAt < maxAgeMs;
    if (fresh && cachedIndex !== undefined && !force) {
      return {
        index: cachedIndex,
        stale: false,
        fetchedAt: cached?.fetchedAt,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.options.timeoutMs ?? 15_000);
    try {
      const headers: Record<string, string> = {};
      if (cached?.etag !== undefined) headers["if-none-match"] = cached.etag;
      const response = await this.fetchImpl(url, {
        headers,
        signal: controller.signal,
      });

      if (
        response.status === 304 &&
        cached !== undefined &&
        cachedIndex !== undefined
      ) {
        // Unchanged: refresh the timestamp so we do not re-ask immediately.
        await this.writeCache({ ...cached, fetchedAt: this.now() });
        return { index: cachedIndex, stale: false, fetchedAt: this.now() };
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const body = await response.text();
      const index = parseIndex(JSON.parse(body));
      await this.writeCache({
        url,
        etag: response.headers.get("etag") ?? undefined,
        fetchedAt: this.now(),
        body,
      });
      this.log(`registry ${url}: ${index.projects.length} project(s)`);
      return { index, stale: false, fetchedAt: this.now() };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (cached !== undefined && cachedIndex !== undefined) {
        // The whole point: a store that still works at anchor.
        this.log(`registry ${url} unreachable (${reason}); using the cache`);
        return {
          index: cachedIndex,
          stale: true,
          fetchedAt: cached.fetchedAt,
          reason,
        };
      }
      return { index: EMPTY, stale: true, reason };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The merged registry. Never throws: an unreachable registry is a degraded
   * state that still serves whatever was cached.
   */
  async getIndex(
    options: { maxAgeMs?: number; force?: boolean } = {},
  ): Promise<IndexResult> {
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_REFRESH_H * 3600 * 1000;
    const urls = [
      this.options.indexUrl,
      ...(this.options.extraIndexUrls ?? []),
    ];
    const sources: { url: string; index: RegistryIndex }[] = [];
    const warnings: string[] = [];
    let stale = false;
    let fetchedAt: number | undefined;
    let reason: string | undefined;

    for (const url of urls) {
      const result = await this.fetchOne(url, maxAgeMs, options.force ?? false);
      sources.push({ url, index: result.index });
      if (result.stale) {
        stale = true;
        if (reason === undefined) reason = result.reason;
      }
      if (
        result.fetchedAt !== undefined &&
        (fetchedAt === undefined || result.fetchedAt < fetchedAt)
      ) {
        fetchedAt = result.fetchedAt;
      }
      if (result.index.projects.length === 0 && result.reason !== undefined) {
        warnings.push(`${url}: ${result.reason}`);
      }
    }

    const merged = mergeIndexes(sources);
    // Record which index each project came from, so the UI can show provenance.
    for (const source of sources) {
      for (const project of source.index.projects) {
        const kept = merged.index.projects.find((p) => p.id === project.id);
        if (kept !== undefined && kept === project) {
          (kept as RegistryProject & { sourceUrl?: string }).sourceUrl =
            source.url;
        }
      }
    }

    return {
      index: merged.index,
      stale,
      fetchedAt,
      reason,
      warnings: [...warnings, ...merged.warnings],
    };
  }
}
