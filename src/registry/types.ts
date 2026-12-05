/**
 * The firmware registry: what a project entry looks like and what a resolved
 * build looks like.
 *
 * Shaped around what real releases actually contain rather than a convention
 * we wish they followed. As of 2026-09-20 the cockpit publishes
 * `p4_cockpit-v1.2.0-ota.bin` — no target segment — and the BLE gateway's
 * v0.2.0 release has no assets at all. Both must be describable: the first
 * because it is the only firmware anyone can install today, the second because
 * a project with nothing published yet is the normal state of a new entry, not
 * an error.
 */

import type { AppName, Channel, ProjectId, Target } from "../types.js";

/** A board a project supports, for matching and for the flasher's warnings. */
export interface RegistryBoard {
  id: string;
  target: Target;
  /** Human name, ideally the project's own Kconfig prompt. */
  name: string;
  /** Minimum flash size the image needs, in bytes. */
  flashMinBytes?: number;
  notes?: string;
  buyUrl?: string;
  /**
   * The string this board's firmware reports verbatim in
   * `/api/v1/system/info` -> `hardware.board` (espOS `opts.board`).
   *
   * A device reports a human name chosen by its firmware; the registry keys
   * builds by `id`. Only an explicit, exact mapping can join the two: names
   * are edited for readability and a fuzzy match would eventually install
   * firmware for a different display. Absent means the board cannot be
   * identified from a device's own report, and an update is withheld rather
   * than guessed.
   */
  reportedAs?: string;
  /**
   * This board's firmware reports no board, so a device of the project on
   * this chip that reports none is this board. A chip with one board needs no
   * flag: that board is the answer. Where a project adds a second board on a
   * chip whose image never reported one (the BLE gateway's ESP32 dev kit
   * image beside the Aptinex IsolPoE's), the flag keeps the devices already
   * in the field on their updates, which would otherwise be withheld as
   * ambiguous. Counts only when it is the one flag on the chip, on a board
   * that does not also declare `reportedAs`, and while every other board on
   * the chip declares `reportedAs`: one that declares neither may be silent
   * too.
   */
  reportsNoBoard?: boolean;
  /**
   * Catalogue boards (`HardwareBoard.id`) this entry's image runs on, when one
   * image serves several boards. Absent means the entry's own id.
   */
  runsOn?: string[];
}

/** How to find the firmware files in a release's asset list. */
export interface AssetPatterns {
  /** Anchored regex with a `version` group; `target` and `board` optional. */
  ota?: string;
  merged?: string;
}

export interface RegistryProject {
  id: ProjectId;
  /**
   * The device's runtime application name: the firmware's CMake `project()`
   * name, which is what espOS matches a manifest's `app` against and what
   * mDNS and /system/ping report. NOT the repository name.
   */
  app: AppName;
  name: string;
  summary?: string;
  description?: string;
  /** owner/repo on GitHub. */
  repo: string;
  homepage?: string;
  license?: string;
  targets: Target[];
  boards?: RegistryBoard[];
  channels?: Channel[];
  assets?: AssetPatterns;
  /**
   * Opaque identity of the signing key these releases use. A device only
   * accepts an image signed with the key it was flashed with, so a change here
   * strands every already-flashed device for OTA.
   */
  signingKeyId?: string;
  /** False when releases are built with a throwaway key (no future OTA). */
  signed?: boolean;
  /** True for projects maintained by the signalk-espOS organisation. */
  official?: boolean;
  deprecated?: boolean | string;
  screenshots?: string[];
  minEsposVersion?: string;
  /** Pre-resolved by the registry's CI so the plugin makes no API calls. */
  releases?: RegistryRelease[];
}

export interface RegistryRelease {
  version: string;
  tag: string;
  channel: Channel;
  publishedAt?: string;
  notes?: string;
  notesUrl?: string;
  builds: RegistryBuild[];
}

export interface RegistryBuild {
  target: Target;
  boardId?: string;
  otaUrl?: string;
  otaBytes?: number;
  otaSha256?: string;
  mergedUrl?: string;
  mergedBytes?: number;
  mergedSha256?: string;
  /** The image was built with a throwaway key: it will take no future OTA. */
  unsigned?: boolean;
}

/**
 * A physical product from the registry's board catalogue: what the board is,
 * as opposed to `RegistryBoard`, which is one firmware's view of it.
 */
export interface HardwareBoard {
  id: string;
  name: string;
  vendor?: string;
  model?: string;
  image?: string;
  imageCredit?: string;
  buyUrl?: string;
}

/** A job an owner wants done, and the catalogue boards that can do it. */
export interface UseCase {
  id: string;
  title: string;
  projects: ProjectId[];
  /** Whether each board has every feature the job needs, as the index ranks them. */
  boards: { id: string; fits?: boolean }[];
}

export interface RegistryIndex {
  schema: 1;
  updated?: string;
  /** The newest espOS release, which the flasher compares each build against. */
  esposLatest?: string;
  projects: RegistryProject[];
  /** The board catalogue; absent from indexes older than registry #18. */
  boards?: HardwareBoard[];
  useCases?: UseCase[];
}

/** A build resolved for one device, ready to mirror and offer. */
export interface ResolvedBuild {
  projectId: ProjectId;
  app: AppName;
  version: string;
  target: Target;
  channel: Channel;
  boardId?: string;
  otaUrl: string;
  otaBytes?: number;
  otaSha256?: string;
  mergedUrl?: string;
  mergedBytes?: number;
  notes?: string;
  notesUrl?: string;
  publishedAt?: string;
  unsigned?: boolean;
  /** Where this entry came from, when several indexes are merged. */
  sourceUrl?: string;
}
