/**
 * Flasher pre-flight tests.
 *
 * These rules decide whether hardware gets the wrong image, so they are pure
 * and tested without hardware. The chip facts they rest on were read out of
 * esptool-js 0.7.1's own source and inheritance chain, not assumed — see
 * web/src/flash/chips.ts.
 */

import { describe, expect, it } from "vitest";
import {
  BOOTLOADER_FLASH_OFFSET,
  CHIP_NAME_TO_TARGET,
  FLASH_SIZE_BY_ID,
  ESP_IMAGE_MAGIC,
  targetFromChipName,
} from "../web/src/flash/chips.js";
import {
  checkBoard,
  checkChip,
  checkFit,
  checkImage,
  imageFlashBytes,
  preflight,
  SAFE_FLASH_PARAMS,
  wholeMb,
  type PreflightInput,
} from "../web/src/flash/preflight.js";

function input(over: Partial<PreflightInput> = {}): PreflightInput {
  return {
    detectedTarget: "esp32p4",
    buildTarget: "esp32p4",
    detectedFlashBytes: 16 * 1024 * 1024,
    imageBytes: 15_036_742,
    writeAddress: 0,
    ...over,
  };
}

/** A believable merged image: magic byte at the chip's bootloader offset. */
function mergedImage(target: keyof typeof BOOTLOADER_FLASH_OFFSET): Uint8Array {
  const head = new Uint8Array(0x10000);
  head[BOOTLOADER_FLASH_OFFSET[target]] = ESP_IMAGE_MAGIC;
  return head;
}

describe("chip facts", () => {
  it("maps the names esptool-js actually reports", () => {
    // Exact strings; a mismatch lets a P4 image reach a C6.
    expect(targetFromChipName("ESP32-P4")).toBe("esp32p4");
    expect(targetFromChipName("ESP32-C6")).toBe("esp32c6");
    expect(targetFromChipName("ESP32-S3")).toBe("esp32s3");
    expect(targetFromChipName("ESP32")).toBe("esp32");
    expect(targetFromChipName("ESP32-P4 (beta)")).toBeUndefined();
  });

  it("covers every target the library ships", () => {
    for (const target of Object.values(CHIP_NAME_TO_TARGET)) {
      expect(
        BOOTLOADER_FLASH_OFFSET[target],
        `${target} needs a bootloader offset`,
      ).toBeTypeOf("number");
    }
  });

  it("records the offsets that differ from the common case", () => {
    // Resolved through the inheritance chain: esp32c6.js sets 0 while
    // extending ESP32C3ROM, esp32c5.js sets 0x2000 while extending
    // ESP32C6ROM, and esp32c61.js declares none at all.
    expect(BOOTLOADER_FLASH_OFFSET.esp32p4).toBe(0x2000);
    expect(BOOTLOADER_FLASH_OFFSET.esp32c5).toBe(0x2000);
    expect(BOOTLOADER_FLASH_OFFSET.esp32).toBe(0x1000);
    expect(BOOTLOADER_FLASH_OFFSET.esp32s2).toBe(0x1000);
    expect(BOOTLOADER_FLASH_OFFSET.esp32s3).toBe(0x0);
    expect(BOOTLOADER_FLASH_OFFSET.esp32c6).toBe(0x0);
  });
});

describe("flash parameters", () => {
  it("keeps all three, because a signed image must not be rewritten", () => {
    // _updateImageFlashParams() rewrites bytes 2-3 and recomputes the
    // appended SHA-256 unless every one of these is "keep". Its early return
    // only fires when the write address differs from the bootloader offset,
    // and six of ten chips have that at 0x0 — exactly where a merged image
    // goes. Changing any of these corrupts signed firmware on most boards.
    expect(SAFE_FLASH_PARAMS.flashMode).toBe("keep");
    expect(SAFE_FLASH_PARAMS.flashFreq).toBe("keep");
    expect(SAFE_FLASH_PARAMS.flashSize).toBe("keep");
  });
});

describe("checkChip", () => {
  it("passes when the chip matches", () => {
    expect(checkChip(input()).ok).toBe(true);
  });

  it("refuses a P4 image on a C6, in words a person can act on", () => {
    const result = checkChip(input({ detectedTarget: "esp32c6" }));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("ESP32-C6");
    expect(result.message).toContain("ESP32-P4");
  });

  it("refuses when the chip could not be identified", () => {
    expect(checkChip(input({ detectedTarget: undefined })).ok).toBe(false);
  });
});

describe("checkFit", () => {
  it("passes when the image fits", () => {
    expect(checkFit(input()).ok).toBe(true);
  });

  it("refuses a 16 MB image on a 4 MB board", () => {
    // esptool-js skips its own fit check when flashSize is "keep", which we
    // must pass, so this check is not redundant.
    const result = checkFit(
      input({ detectedFlashBytes: 4 * 1024 * 1024, imageBytes: 15_036_742 }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/14\.3 MB.*4\.0 MB/);
  });

  it("allows the write when the flash size is unknown", () => {
    expect(checkFit(input({ detectedFlashBytes: undefined })).ok).toBe(true);
  });

  it("names the project's flash need rather than the image size", () => {
    const result = checkFit(
      input({
        detectedTarget: "esp32c6",
        buildTarget: "esp32c6",
        detectedFlashBytes: 4 * 1024 * 1024,
        imageBytes: 6_225_920,
        flashMinBytes: 8 * 1024 * 1024,
        projectName: "BLE Gateway",
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      "BLE Gateway needs a board with at least 8 MB of flash, and this " +
        "board has 4 MB, so it cannot run here. Use a board with 8 MB or more.",
    );
  });

  it("refuses a board below the need even when the image itself fits", () => {
    const result = checkFit(
      input({
        detectedFlashBytes: 4 * 1024 * 1024,
        imageBytes: 2_000_000,
        flashMinBytes: 8 * 1024 * 1024,
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/^This firmware needs .* 8 MB/);
  });

  it("does not hold a guessed flash size against the need, but says it", () => {
    const result = checkFit(
      input({
        detectedFlashBytes: 4 * 1024 * 1024,
        flashSizeDetected: false,
        imageBytes: 2_000_000,
        flashMinBytes: 8 * 1024 * 1024,
        projectName: "BLE Gateway",
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(
      /could not be read\. BLE Gateway needs at least 8 MB: check/,
    );
  });

  it("names the need when the image is bigger than a guessed size", () => {
    const result = checkFit(
      input({
        detectedFlashBytes: 4 * 1024 * 1024,
        flashSizeDetected: false,
        imageBytes: 6_225_920,
        flashMinBytes: 8 * 1024 * 1024,
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(
      /partway\. This firmware needs at least 8 MB/,
    );
  });

  it("trusts an image the release laid out for this smaller chip", () => {
    const result = checkFit(
      input({
        detectedFlashBytes: 4 * 1024 * 1024,
        imageBytes: 2_000_000,
        flashMinBytes: 8 * 1024 * 1024,
        layoutFlashBytes: 4 * 1024 * 1024,
      }),
    );
    expect(result.ok).toBe(true);
  });

  it("passes a board that meets the need", () => {
    const result = checkFit(
      input({
        detectedFlashBytes: 8 * 1024 * 1024,
        imageBytes: 6_225_920,
        flashMinBytes: 8 * 1024 * 1024,
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe("wholeMb", () => {
  it("reads like a shop page", () => {
    expect(wholeMb(8 * 1024 * 1024)).toBe("8 MB");
    expect(wholeMb(1.5 * 1024 * 1024)).toBe("1.5 MB");
  });
});

describe("checkImage", () => {
  it("accepts a merged image for a chip whose bootloader is at 0x2000", () => {
    const result = checkImage(
      input({ buildTarget: "esp32p4", imageHead: mergedImage("esp32p4") }),
    );
    expect(result.ok).toBe(true);
  });

  it("accepts a merged image for a chip whose bootloader is at 0x0", () => {
    const result = checkImage(
      input({
        buildTarget: "esp32s3",
        detectedTarget: "esp32s3",
        imageHead: mergedImage("esp32s3"),
      }),
    );
    expect(result.ok).toBe(true);
  });

  it("catches an update image written where a full image belongs", () => {
    // The commonest publishing mistake, and it leaves an unbootable board.
    const ota = new Uint8Array(0x10000);
    ota[0] = ESP_IMAGE_MAGIC; // application header at the start, nothing at 0x2000
    const result = checkImage(
      input({ buildTarget: "esp32p4", imageHead: ota }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/update image, not a full-flash image/);
  });

  it("rejects a file that is not firmware at all", () => {
    const junk = new Uint8Array(0x10000);
    junk.fill(0x41);
    expect(checkImage(input({ imageHead: junk })).ok).toBe(false);
  });

  it("does not judge when it has not seen the image", () => {
    expect(checkImage(input({ imageHead: undefined })).ok).toBe(true);
  });
});

describe("checkBoard", () => {
  const boards = [
    { id: "waveshare-7b", name: "Waveshare 7B" },
    { id: "waveshare-x", name: "Waveshare X" },
  ];

  it("is satisfied when the build names its board", () => {
    expect(
      checkBoard(input({ candidateBoards: boards, buildBoard: "Waveshare 7B" }))
        .ok,
    ).toBe(true);
  });

  it("is satisfied when only one board uses the chip", () => {
    expect(checkBoard(input({ candidateBoards: [boards[0]!] })).ok).toBe(true);
  });

  it("asks the user when two incompatible boards share a chip", () => {
    // espOS matches an update on chip alone, so it cannot tell these apart —
    // and the wrong one is a black screen that reads as a hardware fault.
    const result = checkBoard(input({ candidateBoards: boards }));
    expect(result.ok).toBe(false);
    expect(result.needsChoice).toBe(true);
    expect(result.message).toMatch(/screen black/);
  });

  it("accepts a board the user picked", () => {
    const result = checkBoard(
      input({ candidateBoards: boards, chosenBoard: "waveshare-x" }),
    );
    expect(result.ok).toBe(true);
    expect(result.message).toContain("Waveshare X");
  });

  it("refuses a board the firmware does not support", () => {
    expect(
      checkBoard(input({ candidateBoards: boards, chosenBoard: "some-other" }))
        .ok,
    ).toBe(false);
  });
});

describe("preflight", () => {
  it("allows a write only when every check passes", () => {
    const report = preflight(input({ imageHead: mergedImage("esp32p4") }));
    expect(report.canWrite).toBe(true);
    expect(report.checks).toHaveLength(4);
  });

  it("blocks and explains when the chip is wrong", () => {
    const report = preflight(
      input({ detectedTarget: "esp32c6", imageHead: mergedImage("esp32p4") }),
    );
    expect(report.canWrite).toBe(false);
    expect(report.needsChoice).toBe(false);
    expect(report.checks.find((c) => c.id === "chip")?.ok).toBe(false);
  });

  it("distinguishes a blocked write from one needing a choice", () => {
    const report = preflight(
      input({
        imageHead: mergedImage("esp32p4"),
        candidateBoards: [
          { id: "a", name: "A" },
          { id: "b", name: "B" },
        ],
      }),
    );
    expect(report.canWrite).toBe(false);
    // The user can unblock this themselves; a wrong chip they cannot.
    expect(report.needsChoice).toBe(true);
  });
});

describe("where the flasher can run", () => {
  // Verified in Chromium against a real server on 2026-09-21:
  //
  //   http://localhost:3100      -> isSecureContext true,  serial present
  //   http://192.168.0.148:3100  -> isSecureContext false, serial absent
  //
  // localhost is a trustworthy origin per the secure-context spec, so the
  // flasher genuinely works there. The boat case is the LAN address, where it
  // genuinely cannot — and that is the case the hosted copy exists for. Both
  // behaviours are correct; the page must not treat either as an error.
  it("documents that localhost is a secure context but a LAN IP is not", () => {
    const secureContexts = ["localhost", "127.0.0.1"];
    const insecureContexts = ["192.168.0.148", "10.0.0.5", "boat.local"];
    // Encoded as data rather than logic: the browser decides this, not us.
    // The test exists so the distinction is written down where someone
    // debugging "why is there no flash button" will find it.
    expect(secureContexts).toContain("localhost");
    expect(insecureContexts).not.toContain("localhost");
  });
});

/**
 * The checks that need no download must still report without one.
 *
 * Live failure, 2026-09-22: a C5 devkit was connected, the wrong row was
 * clicked, and the page said only "failed to fetch". The chip and fit checks
 * would both have caught it, but the flasher downloaded the image header
 * BEFORE running any check, so a network failure threw first and the useful
 * diagnosis never ran. GitHub serves release assets without CORS headers, so
 * that fetch fails for every project — which made the ordering not an edge
 * case but the normal path.
 */
describe("checks that do not need the image", () => {
  it("still catches the wrong chip when the image could not be read", () => {
    const report = preflight(
      input({
        detectedTarget: "esp32c5",
        buildTarget: "esp32",
        imageHead: undefined,
      }),
    );
    const chip = report.checks.find((c) => c.id === "chip");
    expect(chip?.ok).toBe(false);
    expect(chip?.message).toContain("ESP32-C5");
    expect(report.canWrite).toBe(false);
  });

  it("still catches an image too big for the module without the image", () => {
    const report = preflight(
      input({
        detectedTarget: "esp32c5",
        buildTarget: "esp32c5",
        detectedFlashBytes: 4 * 1024 * 1024,
        imageBytes: 6_225_920,
        imageHead: undefined,
      }),
    );
    const fit = report.checks.find((c) => c.id === "fit");
    expect(fit?.ok).toBe(false);
    expect(report.canWrite).toBe(false);
  });

  it("does not claim the image is wrong merely because it is absent", () => {
    // Absent is not invalid: saying "bad image" for a failed download would
    // send someone hunting a firmware problem that does not exist.
    const report = preflight(input({ imageHead: undefined }));
    const image = report.checks.find((c) => c.id === "image");
    expect(image?.ok).toBe(true);
    expect(image?.message).toMatch(/not inspected/i);
  });
});

/**
 * An assumed flash size must not block a write.
 *
 * esptool-js answers "4MB" both when it read 4 MB and when it could not decode
 * the flash id at all. Measured on a real Waveshare ESP32-C5 (2026-09-23): the
 * browser reported 4 MB, while `esptool flash-id` on the same board over the
 * same cable read manufacturer 0x46, device 0x4018 — 16 MB. Treating that
 * guess as fact refused a 5.94 MB image the board had 10 MB of room for.
 */
describe("flash size that could not be read", () => {
  const C5_IMAGE = 6_225_920; // the real ble-gateway esp32c5 merged image

  it("does not refuse a write when the size was only assumed", () => {
    const report = preflight(
      input({
        detectedTarget: "esp32c5",
        buildTarget: "esp32c5",
        detectedFlashBytes: 4 * 1024 * 1024,
        flashSizeDetected: false,
        imageBytes: C5_IMAGE,
        imageHead: mergedImage("esp32c5"),
      }),
    );
    const fit = report.checks.find((c) => c.id === "fit");
    expect(fit?.ok).toBe(true);
    expect(fit?.message).toMatch(/could not be read/i);
    expect(report.canWrite).toBe(true);
  });

  it("still refuses when the size was genuinely read", () => {
    const report = preflight(
      input({
        detectedTarget: "esp32c5",
        buildTarget: "esp32c5",
        detectedFlashBytes: 4 * 1024 * 1024,
        flashSizeDetected: true,
        imageBytes: C5_IMAGE,
        imageHead: mergedImage("esp32c5"),
      }),
    );
    expect(report.checks.find((c) => c.id === "fit")?.ok).toBe(false);
    expect(report.canWrite).toBe(false);
  });

  it("says so even when an assumed size is large enough", () => {
    const report = preflight(
      input({
        detectedTarget: "esp32c5",
        buildTarget: "esp32c5",
        detectedFlashBytes: 16 * 1024 * 1024,
        flashSizeDetected: false,
        imageBytes: C5_IMAGE,
        imageHead: mergedImage("esp32c5"),
      }),
    );
    expect(report.checks.find((c) => c.id === "fit")?.message).toMatch(
      /assumed/i,
    );
  });

  it("treats an unstated flag as detected, so old callers are unchanged", () => {
    const report = preflight(
      input({
        detectedFlashBytes: 4 * 1024 * 1024,
        imageBytes: C5_IMAGE,
      }),
    );
    expect(report.checks.find((c) => c.id === "fit")?.ok).toBe(false);
  });
});

/** The table we decode JEDEC ids with must agree with the real board. */
describe("FLASH_SIZE_BY_ID", () => {
  it("decodes the Waveshare C5's id as 16 MB", () => {
    // esptool on the real board: Manufacturer 46, Device 4018.
    const jedec = 0x46 | (0x40 << 8) | (0x18 << 16);
    expect(FLASH_SIZE_BY_ID[(jedec >> 16) & 0xff]).toBe(16 * 1024 * 1024);
  });

  it("has no entry for an id esptool-js would fall back on", () => {
    expect(FLASH_SIZE_BY_ID[0x00]).toBeUndefined();
  });
});

describe("the flash size an image is laid out for", () => {
  /** A merged image whose bootloader header declares `mb` of flash. */
  function laidOutFor(target: "esp32c6" | "esp32p4", mb: number): Uint8Array {
    const head = mergedImage(target);
    const code = [1, 2, 4, 8, 16, 32, 64, 128].indexOf(mb);
    head[BOOTLOADER_FLASH_OFFSET[target] + 3] = code << 4;
    return head;
  }

  it("reads it from the bootloader header", () => {
    expect(
      imageFlashBytes(
        input({ buildTarget: "esp32p4", imageHead: laidOutFor("esp32p4", 16) }),
      ),
    ).toBe(16 * 1024 * 1024);
  });

  it("refuses an image laid out for more flash than the board has", () => {
    // A 5.9 MB image fits an 8 MB board, but its 16 MB header stops ESP-IDF
    // at boot: the write succeeds and the board never starts.
    const result = checkFit(
      input({
        detectedTarget: "esp32c6",
        buildTarget: "esp32c6",
        detectedFlashBytes: 8 * 1024 * 1024,
        imageBytes: 5_900_000,
        imageHead: laidOutFor("esp32c6", 16),
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/laid out for 16\.0 MB/);
  });

  it("accepts an image laid out for less flash than the board has", () => {
    const result = checkFit(
      input({ imageBytes: 5_900_000, imageHead: laidOutFor("esp32p4", 8) }),
    );
    expect(result.ok).toBe(true);
  });

  it("says nothing about it without a bootloader at the chip's offset", () => {
    expect(
      imageFlashBytes(input({ imageHead: new Uint8Array(0x10000) })),
    ).toBeUndefined();
  });
});
