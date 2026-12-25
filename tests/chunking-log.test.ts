import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkContent } from "../src/chunking.js";
import { LOG_MAX_BYTES, createLogger } from "../src/log.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "agy-honcho-chunk-log-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function stripPrefixes(parts: string[]): string {
  return parts.map((p) => p.replace(/^\[Part \d+\/\d+\] /, "")).join("");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("chunkContent", () => {
  test("preserves exact whitespace and delimiters across newline, space, and hard splits", () => {
    const newlineText = `${"alpha\n".repeat(5000)}tail`;
    const newlineParts = chunkContent(newlineText);
    expect(newlineParts.length).toBeGreaterThan(1);
    for (const part of newlineParts) {
      expect(part.length).toBeLessThanOrEqual(25_000);
    }
    expect(stripPrefixes(newlineParts)).toBe(newlineText);

    const spaceText = `${"word ".repeat(6000)}end`;
    const spaceParts = chunkContent(spaceText);
    expect(spaceParts.length).toBeGreaterThan(1);
    expect(stripPrefixes(spaceParts)).toBe(spaceText);

    const hardText = "X".repeat(55_000);
    const hardParts = chunkContent(hardText);
    expect(hardParts.length).toBeGreaterThan(2);
    for (const part of hardParts) {
      expect(part.length).toBeLessThanOrEqual(25_000);
    }
    expect(stripPrefixes(hardParts)).toBe(hardText);
  });

  test("handles exact-boundary delimiters and maxSize=1 without looping", () => {
    const exactNewline = `${"a".repeat(23_999)}\n${"b".repeat(1000)}`;
    expect(stripPrefixes(chunkContent(exactNewline))).toBe(exactNewline);

    const atWindowEnd = `${"a".repeat(24_000)}\n${"b".repeat(1000)}`;
    expect(stripPrefixes(chunkContent(atWindowEnd))).toBe(atWindowEnd);

    const tiny = chunkContent("a\nb c", 1);
    expect(tiny.length).toBe(5);
    expect(stripPrefixes(tiny)).toBe("a\nb c");
  });

  test("never splits UTF-16 surrogate pairs across hard chunk boundaries", () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    // Place a 2-code-unit emoji ("🚀" = \uD83D\uDE80) straddling index 23_999..24_000 (default bodyLimit = 24_000).
    const boundaryEmoji = `${"x".repeat(23_999)}🚀${"y".repeat(500)}`;
    const parts = chunkContent(boundaryEmoji);
    expect(parts.length).toBe(2);
    for (const part of parts) {
      expect(loneSurrogateRe.test(part)).toBe(false);
    }
    expect(stripPrefixes(parts)).toBe(boundaryEmoji);

    const smallSurrogate = chunkContent("a🚀b", 2);
    for (const part of smallSurrogate) {
      expect(loneSurrogateRe.test(part)).toBe(false);
    }
    expect(stripPrefixes(smallSurrogate)).toBe("a🚀b");
  });
});

describe("JSONL log rotation", () => {
  test("writes valid redacted JSONL for info, warn, and error including nested metadata", () => {
    const dir = makeTempDir();
    const logPath = join(dir, "agy-honcho.log");
    const logger = createLogger({ logPath });

    const secret = "sk-testsecretvalue1234567890abcdef";
    const bearer = "Bearer super-secret-bearer-token-999";
    logger.info(`Used ${secret}`, {
      nested: {
        header: bearer,
        items: [secret, 42, true],
      },
    });
    logger.warn("Scope membership warning", { sessionName: "s-1" });
    const circular: Record<string, unknown> = { note: secret };
    circular.self = circular;
    logger.error(`Failed with ${secret}`, new Error(`err ${secret}`), {
      circular,
    });
    const nullProtoErr = Object.create(null) as Record<string, unknown>;
    expect(() => logger.error("Null-prototype error", nullProtoErr)).not.toThrow();

    const raw = readFileSync(logPath, "utf8");
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain("super-secret-bearer-token-999");

    const entries = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    expect(entries).toHaveLength(4);
    expect(entries[0]!.level).toBe("info");
    expect(entries[0]!.event).toBe("Used [REDACTED_API_KEY]");
    expect(entries[0]!.nested.header).toBe("Bearer [REDACTED]");
    expect(entries[0]!.nested.items).toEqual(["[REDACTED_API_KEY]", 42, true]);
    expect(entries[1]!.level).toBe("warn");
    expect(entries[1]!.sessionName).toBe("s-1");
    expect(entries[2]!.level).toBe("error");
    expect(entries[2]!.error).toBe("err [REDACTED_API_KEY]");
    expect(entries[2]!.circular.self).toBe("[Circular]");
    expect(entries[3]!.level).toBe("error");
    expect(entries[3]!.error).toBe("[unstringifiable error]");

    if (process.platform !== "win32") {
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
    }
  });

  test("rotates to .log.1 when file size reaches LOG_MAX_BYTES", () => {
    const dir = makeTempDir();
    const logPath = join(dir, "agy-honcho.log");
    const backupPath = `${logPath}.1`;
    const filler = `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", level: "info", event: "old" })}\n`;
    writeFileSync(logPath, filler.repeat(Math.ceil(LOG_MAX_BYTES / filler.length) + 1));

    const logger = createLogger({ logPath });
    logger.info("after rotation");

    expect(existsSync(backupPath)).toBe(true);
    expect(statSync(backupPath).size).toBeGreaterThanOrEqual(LOG_MAX_BYTES);

    const currentLines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(currentLines).toHaveLength(1);
    const parsed = JSON.parse(currentLines[0]!) as { level: string; event: string };
    expect(parsed.level).toBe("info");
    expect(parsed.event).toBe("after rotation");
  });
});
