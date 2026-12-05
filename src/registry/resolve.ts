/**
 * Pure resolution: registry entries plus a device's identity to the build that
 * device should be offered.
 *
 * The rule that governs everything here is that guessing is worse than
 * declining. A build offered to the wrong target is an image the device rejects
 * after pulling it over boat wifi; a build offered for the wrong board variant
 * is a black screen. So an asset whose target cannot be established is skipped
 * and reported, never assumed.
 */

import { compareVersions, isReleaseVersion } from "../mirror/manifest.js";
import { isUnsignedBuild } from "./unsigned.js";
import type { AppName, Channel, Target } from "../types.js";
import type {
  RegistryBoard,
  RegistryBuild,
  RegistryIndex,
  RegistryProject,
  RegistryRelease,
  ResolvedBuild,
} from "./types.js";

/** Known IDF targets, longest first so `esp32c6` wins over `esp32`. */
const KNOWN_TARGETS: readonly Target[] = [
  "esp32c61",
  "esp32h21",
  "esp32s31",
  "esp32e22",
  "esp32c2",
  "esp32c3",
  "esp32c5",
  "esp32c6",
  "esp32h2",
  "esp32h4",
  "esp32p4",
  "esp32s2",
  "esp32s3",
  "esp32",
];

/**
 * Infer a build's target from an asset name.
 *
 * Returns undefined rather than a guess when the name carries no target: the
 * cockpit's real assets are named `p4_cockpit-v1.2.0-ota.bin`, where `p4` is
 * part of the project name and not a reliable target marker.
 */
export function targetFromAssetName(name: string): Target | undefined {
  const lower = name.toLowerCase();
  for (const target of KNOWN_TARGETS) {
    // Require a separator so "esp32" inside "esp32p4" cannot match.
    const pattern = new RegExp(`(^|[^a-z0-9])${target}([^a-z0-9]|$)`);
    if (pattern.test(lower)) return target;
  }
  return undefined;
}

/**
 * The declared board id a device's own report names, or undefined.
 *
 * A device reports the string its firmware was built with
 * (`hardware.board`); the registry keys builds by `id`. Only the explicit
 * `reportedAs` mapping joins them, and it is compared EXACTLY. Matching on the
 * display `name` instead would look like it worked -- the strings are similar
 * -- and would eventually offer an image built for a different display,
 * because names get edited for readability while `reportedAs` is a contract
 * with the firmware.
 *
 * Whitespace is trimmed because it is invisible in a JSON file and a trailing
 * space is a silent no-match; nothing else is normalised. Case is significant:
 * two boards in one project could legitimately differ only in case, and
 * folding it would make that pair ambiguous rather than distinct.
 */
export function boardIdFromReport(
  boards: readonly RegistryBoard[] | undefined,
  reported: string | undefined,
): string | undefined {
  if (reported === undefined) return undefined;
  const wanted = reported.trim();
  if (wanted === "") return undefined;
  const hits = (boards ?? []).filter(
    (board) =>
      board.reportedAs !== undefined && board.reportedAs.trim() === wanted,
  );
  // Two boards claiming one reported string is a registry bug, and resolving
  // it either way would be a guess about which display the device has.
  return hits.length === 1 ? hits[0]?.id : undefined;
}

/**
 * The board whose manifest a device reads on its own: undefined for the
 * application's manifest, null when its chip is not known yet and the answer
 * depends on it.
 *
 * Follows `matchDevice()`'s rule for a device that reports no board: on a
 * chip for which the project declares exactly one board, or one whose
 * firmware reports none (`reportsNoBoard`), it is that board. Its labelled
 * builds are in that board's manifest only, and the application's manifest
 * leaves them out. A device that reports a board nobody claims keeps the
 * application's manifest, which offers it only board-agnostic builds, as
 * `matchDevice()` does.
 */
export function manifestBoardId(
  boards: readonly RegistryBoard[] | undefined,
  target: Target | undefined,
  reported: string | undefined,
  boardRead = true,
): string | undefined | null {
  if (reported !== undefined && reported.trim() !== "") {
    return boardIdFromReport(boards, reported);
  }
  if (target !== undefined) {
    const unreported = unreportedBoardOn(boards, target);
    if (unreported === undefined) return undefined;
    // No board without a successful read may still be a board nobody claims.
    return boardRead ? unreported : null;
  }
  const chips = new Set((boards ?? []).map((board) => board.target));
  const someUnreported = [...chips].some(
    (chip) => unreportedBoardOn(boards, chip) !== undefined,
  );
  return someUnreported ? null : undefined;
}

/**
 * The board a device on this chip is when it reports none: the project's
 * only board there, or, where it declares several, the one whose firmware
 * reports no board (`reportsNoBoard`) while every other one declares what it
 * reports (`reportedAs`). Undefined when neither settles it.
 */
function unreportedBoardOn(
  boards: readonly RegistryBoard[] | undefined,
  target: Target | undefined,
): string | undefined {
  const onTarget = (boards ?? []).filter((board) => board.target === target);
  if (onTarget.length === 1) return onTarget[0]?.id;
  // A blank reportedAs names nothing: a device reporting blanks is silent
  // (boardIdFromReport trims), so it must not count as a name here either.
  const named = (board: RegistryBoard) =>
    board.reportedAs !== undefined && board.reportedAs.trim() !== "";
  // Exactly one flagged board, and one that does not also name itself. Two
  // flags, or a flag beside reportedAs, contradict each other: a silent device
  // could be either board (a named board's older firmware may say nothing),
  // and picking one is the guess this module refuses.
  const flagged = onTarget.filter((board) => board.reportsNoBoard === true);
  const [only] = flagged;
  if (flagged.length !== 1 || only === undefined || named(only)) {
    return undefined;
  }
  // And only while every other board on the chip names itself: one that
  // declares neither may report nothing as well, and its devices would be
  // sent the flagged board's image.
  const othersNamed = onTarget.every((board) => board === only || named(board));
  return othersNamed ? only.id : undefined;
}

export interface MatchDeviceOptions {
  app: AppName;
  target?: Target;
  board?: string;
  runningVersion: string;
  channel: Channel;
  /** The key fingerprint the device trusts, when the firmware reports one. */
  keyFp?: string;
  includePrerelease?: boolean;
  /**
   * False while the device's board is unknown because its info could not be
   * read: the sole-board rule then waits, as the board may be one nobody
   * claims. Defaults to true.
   */
  boardRead?: boolean;
}

export interface MatchResult {
  build?: ResolvedBuild;
  /** Why no build was offered, for the UI to show instead of silence. */
  reason?: string;
  /** True when installing this needs a USB cable, not an OTA. */
  requiresUsb?: boolean;
  /**
   * True when the running version is not a known release (a git-describe
   * build), so "newer" is a downgrade in practice and needs confirmation.
   */
  needsConfirmation?: boolean;
}

/** Find the project in an index that serves a device's application. */
export function projectForApp(
  index: RegistryIndex,
  app: AppName,
): RegistryProject | undefined {
  return index.projects.find((project) => project.app === app);
}

function channelAllows(
  release: RegistryRelease,
  wanted: Channel,
  includePrerelease: boolean,
): boolean {
  if (release.channel === wanted) return true;
  // Opting into prereleases means beta is acceptable while on stable.
  return includePrerelease && release.channel === "beta";
}

function buildForTarget(
  release: RegistryRelease,
  target: Target | undefined,
  board: string | undefined,
  boardsOnTarget: number,
  unreportedBoardId?: string,
  boardReported = false,
): RegistryBuild | undefined {
  // No established target means no offer. Treating undefined as "anything
  // matches" hands out whichever build happens to be listed first — a C6 image
  // to a P4 — which is the guess this module exists to refuse. A device that
  // has not reported its chip yet is asked again next poll.
  if (target === undefined) return undefined;
  const candidates = release.builds.filter((build) => build.target === target);
  if (candidates.length === 0) return undefined;

  // A build naming this exact board is unambiguous.
  const exact = candidates.find(
    (build) => board !== undefined && build.boardId === board,
  );
  if (exact !== undefined) return exact;

  // A build that names no board is only safe when the project supports a
  // single board on this chip. Where it declares several, that one binary was
  // built for exactly one of them and espOS cannot tell them apart — it
  // matches an update on app, target and channel, never on board. Offering it
  // anyway is how a panel is sent firmware for a different display and comes
  // back with a black screen, which reads as dead hardware rather than a
  // wrong download. Verified the hard way on a Waveshare Touch-LCD-X.
  const agnostic = candidates.find((build) => build.boardId === undefined);
  if (agnostic !== undefined && boardsOnTarget <= 1) return agnostic;

  // Where the project declares one board on this chip, a build labelled with
  // that board is for every device of this app and target that reports no
  // board. Requiring the report here withheld every update from firmware that
  // never sets `hardware.board`, the BLE gateway's among them, although no
  // other board could be meant. The same holds where the chip has several
  // boards and exactly one of them reports none (`reportsNoBoard`): the others
  // name themselves. A device that names a board nobody claims is not one of
  // these: it may be different hardware.
  if (!boardReported && unreportedBoardId !== undefined) {
    const labelled = candidates.find(
      (build) => build.boardId === unreportedBoardId,
    );
    if (labelled !== undefined) return labelled;
  }

  return undefined;
}

/**
 * Decide what to offer one device.
 *
 * Returns a reason rather than an empty result whenever something is
 * deliberately withheld, so the UI can explain itself.
 */
export function matchDevice(
  project: RegistryProject,
  options: MatchDeviceOptions,
): MatchResult {
  if (project.deprecated === true || typeof project.deprecated === "string") {
    const why =
      typeof project.deprecated === "string"
        ? project.deprecated
        : "this project is no longer maintained";
    return { reason: why };
  }

  const releases = (project.releases ?? []).filter((release) =>
    channelAllows(release, options.channel, options.includePrerelease ?? false),
  );
  if (releases.length === 0) {
    return {
      reason:
        project.releases === undefined || project.releases.length === 0
          ? "this project has not published any firmware yet"
          : `no ${options.channel} release is available`,
    };
  }

  // Newest first.
  const ordered = [...releases].sort((a, b) =>
    compareVersions(b.version, a.version),
  );

  const onTarget = (project.boards ?? []).filter(
    (board) => board.target === options.target,
  );
  const boardsOnTarget = onTarget.length;
  const unreportedBoardId = unreportedBoardOn(project.boards, options.target);

  // options.board is what the DEVICE reported (a firmware-chosen name); builds
  // are keyed by the registry's board id. Resolve one to the other through the
  // explicit `reportedAs` mapping, and treat an unresolvable report as "board
  // unknown" -- which withholds an ambiguous build instead of guessing.
  const boardId = boardIdFromReport(project.boards, options.board);

  for (const release of ordered) {
    const build = buildForTarget(
      release,
      options.target,
      boardId,
      boardsOnTarget,
      options.boardRead === false ? undefined : unreportedBoardId,
      options.board !== undefined && options.board.trim() !== "",
    );
    if (build === undefined) continue;
    if (build.otaUrl === undefined) {
      // A release with only a full-flash image cannot be installed over the
      // air; saying so beats silently skipping it.
      return {
        reason: `${release.version} ships no over-the-air image — it must be flashed over USB`,
        requiresUsb: true,
      };
    }
    if (compareVersions(release.version, options.runningVersion) <= 0) {
      return { reason: "this device is up to date" };
    }

    const resolved: ResolvedBuild = {
      projectId: project.id,
      app: project.app,
      version: release.version,
      target: build.target,
      channel: release.channel,
      boardId: build.boardId,
      otaUrl: build.otaUrl,
      otaBytes: build.otaBytes,
      otaSha256: build.otaSha256,
      mergedUrl: build.mergedUrl,
      mergedBytes: build.mergedBytes,
      notes: release.notes,
      notesUrl: release.notesUrl,
      publishedAt: release.publishedAt,
      unsigned: isUnsignedBuild(project, build) || undefined,
    };

    // A device only accepts an image signed with the key it was flashed with,
    // so a key mismatch means USB, not OTA. Only decidable when both sides
    // report a fingerprint; unknown is reported as unknown, not as safe.
    const keyMismatch =
      options.keyFp !== undefined &&
      project.signingKeyId !== undefined &&
      options.keyFp.toLowerCase() !== project.signingKeyId.toLowerCase();

    return {
      build: resolved,
      requiresUsb: keyMismatch || resolved.unsigned === true,
      reason: keyMismatch
        ? "this device trusts a different signing key, so the update must be " +
          "flashed over USB"
        : resolved.unsigned === true
          ? "this build is unsigned and will not be accepted over the air"
          : undefined,
      // A git-describe running version compares below its own release, so the
      // "update" would be a downgrade unless the user says otherwise.
      needsConfirmation: !isReleaseVersion(options.runningVersion),
    };
  }

  // Say which of the two it is: "nothing built for your chip" and "several
  // boards share your chip and the build does not say which it is for" need
  // different actions from the reader.
  if (
    options.target !== undefined &&
    boardsOnTarget > 1 &&
    boardId === undefined
  ) {
    // A device that named a board nobody recognises needs a different action
    // from one that named none: the first is a registry entry to add (or a
    // typo in `reportedAs`), the second is firmware too old to say.
    const unrecognised =
      options.board !== undefined && options.board.trim() !== "";
    return {
      requiresUsb: true,
      reason: unrecognised
        ? `this device reports its board as "${options.board}", which no ` +
          `${project.name} entry claims, so the right firmware for it cannot ` +
          `be identified. Installing the wrong one usually leaves the screen ` +
          `black, so it is not offered over the air.`
        : `${project.name} supports ${boardsOnTarget} different boards with ` +
          `the ${options.target} chip, and this device does not report which ` +
          `one it is. Installing the wrong firmware usually leaves the screen ` +
          `black, so it is not offered over the air.`,
    };
  }

  return {
    reason:
      options.target === undefined
        ? "this device has not reported which chip it runs"
        : `no ${options.channel} build for ${options.target}`,
  };
}

/** Merge several indexes by project id, first one winning. */
export function mergeIndexes(
  sources: { url: string; index: RegistryIndex }[],
): { index: RegistryIndex; warnings: string[] } {
  const byId = new Map<string, RegistryProject>();
  const byApp = new Map<AppName, string>();
  const warnings: string[] = [];

  for (const source of sources) {
    for (const project of source.index.projects) {
      if (byId.has(project.id)) {
        warnings.push(
          `ignored a second entry for ${project.id} from ${source.url}`,
        );
        continue;
      }
      const owner = byApp.get(project.app);
      if (owner !== undefined) {
        // Two projects claiming one app name would fight over the same
        // manifest, since a manifest serves exactly one app.
        warnings.push(
          `${project.id} and ${owner} both claim the application name ` +
            `"${project.app}" — only ${owner} will be offered`,
        );
        continue;
      }
      byId.set(project.id, project);
      byApp.set(project.app, project.id);
    }
  }

  return {
    index: {
      schema: 1,
      esposLatest: sources.find((s) => s.index.esposLatest !== undefined)?.index
        .esposLatest,
      projects: [...byId.values()],
      boards: firstById(sources.map((s) => s.index.boards ?? [])),
      // A source may only say what ITS projects do; otherwise any index could
      // label the official firmware with jobs of its choosing.
      useCases: firstById(
        sources.map((s) => {
          const owned = new Set(
            s.index.projects
              .filter((p) => byId.get(p.id) === p)
              .map((p) => p.id),
          );
          return (s.index.useCases ?? []).map((useCase) => ({
            ...useCase,
            projects: useCase.projects.filter((id) => owned.has(id)),
          }));
        }),
      ),
    },
    warnings,
  };
}

/** One entry per id, the earliest source's winning, as for projects. */
function firstById<T extends { id: string }>(lists: T[][]): T[] {
  const byId = new Map<string, T>();
  for (const entry of lists.flat()) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}
