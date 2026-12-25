import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseTranscriptContent,
  parseTranscriptFile,
  parseTranscriptLine,
} from "../src/transcript.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-honcho-transcript-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("transcript parser", () => {
  test("parseTranscriptLine handles USER_INPUT with USER_EXPLICIT or omitted source", () => {
    const explicit = parseTranscriptLine(
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-24T09:00:00Z",
        content:
          "<USER_REQUEST>Add retry logic</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
      }),
    );

    expect(explicit).toEqual({
      stepIndex: 0,
      role: "user",
      text: "Add retry logic",
      createdAt: "2026-12-24T09:00:00Z",
      source: "USER_EXPLICIT",
      raw: "<USER_REQUEST>Add retry logic</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
    });

    const omittedSource = parseTranscriptLine(
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        content: [{ type: "text", text: "From text blocks" }],
      }),
    );
    expect(omittedSource?.role).toBe("user");
    expect(omittedSource?.text).toBe("From text blocks");

    const systemInput = parseTranscriptLine(
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "USER_INPUT",
        content: "Automated prompt",
      }),
    );
    expect(systemInput).toBeNull();

    const slashInput = parseTranscriptLine(
      JSON.stringify({
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>/honcho:status</USER_REQUEST>",
      }),
    );
    expect(slashInput).toBeNull();
  });

  test("parseTranscriptLine omits thinking/tool_calls and errored/aborted PLANNER_RESPONSE entries", () => {
    const plannerWithThinking = parseTranscriptLine(
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-24T09:01:00Z",
        thinking: "Internal secret chain of thought",
        tool_calls: [{ name: "read_file", args: { path: "foo" } }],
        content: "Final user-visible answer.",
      }),
    );
    expect(plannerWithThinking).toEqual({
      stepIndex: 5,
      role: "assistant",
      text: "Final user-visible answer.",
      createdAt: "2026-12-24T09:01:00Z",
      source: "MODEL",
    });

    const toolOnlyPlanner = parseTranscriptLine(
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "Thinking...",
        tool_calls: [{ name: "run_command" }],
      }),
    );
    expect(toolOnlyPlanner).toBeNull();

    const responsePriority = parseTranscriptLine(
      JSON.stringify({
        step_index: 7,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        response: "Preferred response",
        modified_response: "Modified",
        content: "Fallback content",
      }),
    );
    expect(responsePriority?.text).toBe("Preferred response");

    const blockArray = parseTranscriptLine(
      JSON.stringify({
        step_index: 8,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        modified_response: [
          { type: "thinking", text: "skip me" },
          { type: "text", text: "Part A" },
          { type: "tool_use", name: "x" },
          { type: "text", text: "Part B" },
        ],
      }),
    );
    expect(blockArray?.text).toBe("Part A\nPart B");

    for (const status of ["ERROR", "CANCELED", "CANCELLED", "ABORTED", "FAILED"]) {
      const skipped = parseTranscriptLine(
        JSON.stringify({
          step_index: 9,
          type: "PLANNER_RESPONSE",
          status,
          content: "Partial output",
        }),
      );
      expect(skipped).toBeNull();
    }
  });

  test("parseTranscriptContent skips malformed JSONL, filters by afterStepIndex, and tracks monotonic maxStepIndex", () => {
    const jsonl = [
      "not-valid-json{{{",
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Turn 1 user",
      }),
      JSON.stringify({
        step_index: 1,
        type: "GENERIC",
        content: "tool stdout",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        thinking: "hidden",
        content: "Turn 1 assistant",
      }),
      "",
      "{truncated line",
      JSON.stringify({
        step_index: 10,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Turn 2 user",
      }),
      JSON.stringify({
        step_index: 12,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Turn 2 assistant",
      }),
    ].join("\n");

    const full = parseTranscriptContent(jsonl);
    expect(full.maxStepIndex).toBe(12);
    expect(full.hasAnyMessage).toBe(true);
    expect(full.messages.map((m) => [m.stepIndex, m.role, m.text])).toEqual([
      [0, "user", "Turn 1 user"],
      [2, "assistant", "Turn 1 assistant"],
      [10, "user", "Turn 2 user"],
      [12, "assistant", "Turn 2 assistant"],
    ]);

    const incremental = parseTranscriptContent(jsonl, { afterStepIndex: 2 });
    expect(incremental.maxStepIndex).toBe(12);
    expect(incremental.hasAnyMessage).toBe(true);
    expect(incremental.messages.map((m) => m.stepIndex)).toEqual([10, 12]);

    const caughtUp = parseTranscriptContent(jsonl, { afterStepIndex: 20 });
    expect(caughtUp.messages).toEqual([]);
    expect(caughtUp.maxStepIndex).toBe(20);
    expect(caughtUp.hasAnyMessage).toBe(true);

    const nonConversational = parseTranscriptContent(
      [
        "not-json",
        JSON.stringify({ step_index: 0, type: "GENERIC", content: "ignored" }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "<USER_REQUEST>/honcho:status</USER_REQUEST>",
        }),
      ].join("\n"),
    );
    expect(nonConversational).toEqual({
      messages: [],
      maxStepIndex: -1,
      hasAnyMessage: false,
    });
    expect(parseTranscriptContent("")).toEqual({
      messages: [],
      maxStepIndex: -1,
      hasAnyMessage: false,
    });
  });

  test("parseTranscriptFile reads from disk and fails gracefully when missing", () => {
    const dir = makeTempDir();
    const file = join(dir, "transcript.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "Hello from disk",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Reply from disk",
        }),
      ].join("\n"),
      "utf8",
    );

    const parsed = parseTranscriptFile(file);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.maxStepIndex).toBe(1);
    expect(parsed.hasAnyMessage).toBe(true);
    expect(parsed.endByteOffset).toBe(statSync(file).size);

    const missing = parseTranscriptFile(join(dir, "does-not-exist.jsonl"), {
      afterStepIndex: 4,
    });
    expect(missing).toEqual({
      messages: [],
      maxStepIndex: 4,
      hasAnyMessage: false,
      endByteOffset: 0,
    });
  });

  test("parseTranscriptFile supports incremental startByteOffset and fallback modes", () => {
    const dir = makeTempDir();
    const file = join(dir, "incremental.jsonl");
    const turn1 = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Turn 1 with UTF-8 café 🚀",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Turn 1 reply ✓",
      }),
    ].join("\n");
    writeFileSync(file, turn1, "utf8");

    const first = parseTranscriptFile(file);
    expect(first.messages).toHaveLength(2);
    expect(first.hasAnyMessage).toBe(true);
    expect(first.endByteOffset).toBe(Buffer.byteLength(turn1, "utf8"));

    // 1. No-change: size === startByteOffset returns empty without falling back.
    const unchanged = parseTranscriptFile(file, {
      afterStepIndex: first.maxStepIndex,
      startByteOffset: first.endByteOffset,
    });
    expect(unchanged).toEqual({
      messages: [],
      maxStepIndex: 1,
      hasAnyMessage: true,
      endByteOffset: first.endByteOffset,
    });

    // 2. Appended turn: size > startByteOffset reads only the newly appended bytes.
    const turn2 =
      "\n" +
      [
        JSON.stringify({
          step_index: 2,
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          content: "Turn 2 question",
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Turn 2 answer",
        }),
      ].join("\n");
    appendFileSync(file, turn2, "utf8");

    const appended = parseTranscriptFile(file, {
      afterStepIndex: first.maxStepIndex,
      startByteOffset: first.endByteOffset,
    });
    expect(appended.hasAnyMessage).toBe(true);
    expect(appended.maxStepIndex).toBe(3);
    expect(appended.endByteOffset).toBe(statSync(file).size);
    expect(appended.messages.map((m) => [m.stepIndex, m.text])).toEqual([
      [2, "Turn 2 question"],
      [3, "Turn 2 answer"],
    ]);

    // 3. Misaligned offset fallback: rewrite line 0 longer so old offset lands mid-line.
    const rewritten = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Rewritten much longer first turn message that shifts all byte offsets forward",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Rewritten reply",
      }),
      JSON.stringify({
        step_index: 4,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "Turn 3 after rewrite",
      }),
    ].join("\n");
    writeFileSync(file, rewritten, "utf8");

    const misaligned = parseTranscriptFile(file, {
      afterStepIndex: 1,
      startByteOffset: 25,
    });
    expect(misaligned.hasAnyMessage).toBe(true);
    expect(misaligned.maxStepIndex).toBe(4);
    expect(misaligned.endByteOffset).toBe(Buffer.byteLength(rewritten, "utf8"));
    expect(misaligned.messages.map((m) => [m.stepIndex, m.text])).toEqual([
      [4, "Turn 3 after rewrite"],
    ]);

    // 4. Truncated file fallback: size < startByteOffset falls back to full read.
    const truncated = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: "Fresh rotated transcript",
    });
    writeFileSync(file, truncated, "utf8");

    const afterTruncate = parseTranscriptFile(file, {
      afterStepIndex: -1,
      startByteOffset: 1000,
    });
    expect(afterTruncate.hasAnyMessage).toBe(true);
    expect(afterTruncate.maxStepIndex).toBe(0);
    expect(afterTruncate.endByteOffset).toBe(Buffer.byteLength(truncated, "utf8"));
    expect(afterTruncate.messages.map((m) => m.text)).toEqual([
      "Fresh rotated transcript",
    ]);

    // Truncated to empty file reports hasAnyMessage: false.
    writeFileSync(file, "", "utf8");
    const emptyTruncated = parseTranscriptFile(file, {
      afterStepIndex: 0,
      startByteOffset: 50,
    });
    expect(emptyTruncated).toEqual({
      messages: [],
      maxStepIndex: 0,
      hasAnyMessage: false,
      endByteOffset: 0,
    });
  });
});
