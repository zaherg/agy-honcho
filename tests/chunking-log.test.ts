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
import type { MessageInput } from "@honcho-ai/sdk";
import {
  addMessagesBatchedStopOnError,
  chunkContent,
  redactSecrets,
} from "../src/chunking.js";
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
    const newlineText = `${"alpha1\n".repeat(4500)}tail`;
    const newlineParts = chunkContent(newlineText);
    expect(newlineParts.length).toBeGreaterThan(1);
    for (const part of newlineParts) {
      expect(part.length).toBeLessThanOrEqual(25_000);
    }
    expect(newlineParts[0]!.replace(/^\[Part \d+\/\d+\] /, "").endsWith("\n")).toBe(true);
    expect(stripPrefixes(newlineParts)).toBe(newlineText);

    const spaceText = `${"word12 ".repeat(4500)}end`;
    const spaceParts = chunkContent(spaceText);
    expect(spaceParts.length).toBeGreaterThan(1);
    for (const part of spaceParts) {
      expect(part.length).toBeLessThanOrEqual(25_000);
    }
    expect(spaceParts[0]!.replace(/^\[Part \d+\/\d+\] /, "").endsWith(" ")).toBe(true);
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
    const exactParts = chunkContent(exactNewline);
    expect(exactParts).toHaveLength(2);
    for (const part of exactParts) {
      expect(part.length).toBeLessThanOrEqual(25_000);
    }
    expect(stripPrefixes(exactParts)).toBe(exactNewline);

    const atWindowEnd = `${"a".repeat(24_000)}\n${"b".repeat(1000)}`;
    const windowEndParts = chunkContent(atWindowEnd);
    expect(windowEndParts).toHaveLength(2);
    for (const part of windowEndParts) {
      expect(part.length).toBeLessThanOrEqual(25_000);
    }
    expect(stripPrefixes(windowEndParts)).toBe(atWindowEnd);

    const tiny = chunkContent("a\nb c", 1);
    expect(tiny.length).toBe(5);
    expect(stripPrefixes(tiny)).toBe("a\nb c");
  });

  test("never splits UTF-16 surrogate pairs across hard chunk boundaries", () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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

describe("redactSecrets", () => {
  test("redacts credentials, userinfo, and truncated quotes without harming prose, emails, or ReDoS latency", () => {
    const prose =
      "User prefers basic authentication. Basic configuration steps and Basic settings.";
    expect(redactSecrets(prose)).toBe(prose);

    const mixed =
      'HONCHO_API_KEY=my-secret-value-123 Authorization: Basic dXNlcjpwYXNzMTIz Basic dXNlcjpwYXNz https://user:p@ssword@honcho.example.com https://:secret@honcho.example.com {"apiKey":"abc\\"defghijklmno"} {"url":"https://host:8080","email":"a@b.com"} https://host:8080?email=a@b.com';
    const redacted = redactSecrets(mixed);
    expect(redacted).not.toContain("my-secret-value-123");
    expect(redacted).not.toContain("dXNlcjpwYXNzMTIz");
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain("p@ssword");
    expect(redacted).not.toContain("secret@honcho");
    expect(redacted).not.toContain("defghijklmno");
    expect(redacted).toContain('{"url":"https://host:8080","email":"a@b.com"}');
    expect(redacted).toContain("https://host:8080?email=a@b.com");
    expect(redactSecrets(redacted)).toBe(redacted);

    for (const truncated of [
      'apiKey="my_super_secret_token',
      '{"apiKey": "my_super_secret_token',
      "password='my_super_secret_value",
      'apiKey="my_super_secret_token\\',
      'apiKey="my_super_secret_token\\\nnext=ok',
    ]) {
      const once = redactSecrets(truncated);
      expect(once).not.toContain("my_super_secret");
      expect(once).toContain("[REDACTED]");
      expect(redactSecrets(once)).toBe(once);
    }

    const multiline = redactSecrets('apiKey="my_super_secret_token\nnext=line');
    expect(multiline).toBe('apiKey="[REDACTED]\nnext=line');
    expect(redactSecrets(multiline)).toBe(multiline);

    const underscores = "_".repeat(24_000);
    const startMs = Date.now();
    expect(redactSecrets(underscores)).toBe(underscores);
    expect(Date.now() - startMs).toBeLessThan(500);
  });
});

describe("addMessagesBatchedStopOnError", () => {
  test("stops on first failed chunk or item without marking a partially uploaded message or later messages complete", async () => {
    const sentChunks: string[] = [];
    const multiPartMessages: MessageInput[] = [
      { content: "msg-0", peerId: "user" },
      { content: "A".repeat(25_000), peerId: "user" },
      { content: "msg-2", peerId: "user" },
    ];
    const chunkedResult = await addMessagesBatchedStopOnError(
      {
        async addMessages(payload) {
          const list = Array.isArray(payload) ? payload : [payload];
          if (list.length > 1) {
            throw new Error("batch rejected");
          }
          const item = list[0]!;
          if (item.content.startsWith("[Part 2/2]")) {
            throw new Error("part 2 failed");
          }
          sentChunks.push(item.content);
        },
      },
      multiPartMessages,
    );
    expect(chunkedResult.ok).toBe(false);
    if (!chunkedResult.ok) {
      expect(chunkedResult.uploadedParts).toBe(2);
      expect(chunkedResult.completedMessages).toBe(1);
      expect(chunkedResult.failedIndex).toBe(1);
      expect(String(chunkedResult.error)).toContain("part 2 failed");
    }
    expect(sentChunks).toHaveLength(2);
    expect(sentChunks[0]).toBe("msg-0");
    expect(sentChunks[1]?.startsWith("[Part 1/2]")).toBe(true);

    const multiBatchSent: string[] = [];
    const manyMessages: MessageInput[] = Array.from({ length: 105 }, (_, i) => ({
      content: `item-${i}`,
      peerId: "user",
    }));
    const batchResult = await addMessagesBatchedStopOnError(
      {
        async addMessages(payload) {
          const list = Array.isArray(payload) ? payload : [payload];
          if (list.some((m) => m.content === "item-102")) {
            throw new Error("poison item-102");
          }
          for (const item of list) {
            multiBatchSent.push(item.content);
          }
        },
      },
      manyMessages,
    );
    expect(batchResult.ok).toBe(false);
    if (!batchResult.ok) {
      expect(batchResult.uploadedParts).toBe(102);
      expect(batchResult.completedMessages).toBe(102);
      expect(batchResult.failedIndex).toBe(102);
      expect(String(batchResult.error)).toContain("poison item-102");
    }
    expect(multiBatchSent).toHaveLength(102);
    expect(multiBatchSent.at(-1)).toBe("item-101");
  });
});
