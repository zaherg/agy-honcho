import { describe, expect, test } from "bun:test";
import {
  cleanUserPrompt,
  isHarnessInjected,
  isSlashCommand,
  unwrapUserRequest,
} from "../src/prompt-filters.js";

describe("prompt-filters", () => {
  test("unwrapUserRequest extracts <USER_REQUEST> and strips metadata wrappers", () => {
    const raw = [
      "<SYSTEM_MESSAGE>Injected system context mentioning <USER_REQUEST>ignored</USER_REQUEST></SYSTEM_MESSAGE>",
      "<USER_REQUEST>",
      "  Fix the session timeout bug in stop.ts",
      "</USER_REQUEST>",
      "",
      "The following is <ADDITIONAL_METADATA>workspace=/tmp/app</ADDITIONAL_METADATA>",
      "The following is <USER_SETTINGS_CHANGE>model=gemini</USER_SETTINGS_CHANGE>",
      "<system-reminder>Do not leak</system-reminder>",
    ].join("\n");

    expect(unwrapUserRequest(raw)).toBe("Fix the session timeout bug in stop.ts");
  });

  test("unwrapUserRequest strips metadata blocks when no <USER_REQUEST> tag is present", () => {
    const raw =
      "Check src/config.ts\n<system-reminder>reminder</system-reminder>\n<ADDITIONAL_METADATA>{}</ADDITIONAL_METADATA>";
    expect(unwrapUserRequest(raw)).toBe("Check src/config.ts");
  });

  test("unwrapUserRequest handles nested <SYSTEM_MESSAGE> blocks cleanly", () => {
    const raw =
      "<SYSTEM_MESSAGE>outer <SYSTEM_MESSAGE>inner</SYSTEM_MESSAGE> trailing</SYSTEM_MESSAGE>\n<USER_REQUEST>Real question</USER_REQUEST>";
    expect(unwrapUserRequest(raw)).toBe("Real question");
  });

  test("isHarnessInjected detects empty text, harness tags, and <<...>> sentinels", () => {
    expect(isHarnessInjected("")).toBe(true);
    expect(isHarnessInjected("   \n\t  ")).toBe(true);
    expect(isHarnessInjected("<task-notification>bg done</task-notification>")).toBe(
      true,
    );
    expect(isHarnessInjected("<command-name>/status</command-name>")).toBe(true);
    expect(isHarnessInjected("<command-message>running</command-message>")).toBe(
      true,
    );
    expect(
      isHarnessInjected("<local-command-stdout>ok</local-command-stdout>"),
    ).toBe(true);
    expect(isHarnessInjected("<system-reminder>note</system-reminder>")).toBe(true);
    expect(
      isHarnessInjected("<cross-session-message>ping</cross-session-message>"),
    ).toBe(true);
    expect(isHarnessInjected("<agent-message>hello</agent-message>")).toBe(true);
    expect(isHarnessInjected("<<HONCHO_SKIP>>")).toBe(true);
    expect(isHarnessInjected("<<sentinel>>\npayload")).toBe(true);

    expect(isHarnessInjected("Explain how stream parsing works")).toBe(false);
    expect(isHarnessInjected("Replace <<TOKEN>> in the config file")).toBe(false);
  });

  test("isSlashCommand detects /cmd and /plugin:cmd while preserving real filesystem paths", () => {
    expect(isSlashCommand("/help")).toBe(true);
    expect(isSlashCommand("/honcho:setup")).toBe(true);
    expect(isSlashCommand("/honcho:status")).toBe(true);
    expect(isSlashCommand("/honcho-setup --workspace dev")).toBe(true);
    expect(isSlashCommand("  /plugin:cmd arg1 arg2")).toBe(true);

    expect(isSlashCommand("/tmp is full")).toBe(false);
    expect(isSlashCommand("/tmp")).toBe(false);
    expect(isSlashCommand("/Users/me/file.ts")).toBe(false);
    expect(isSlashCommand("/nonexistent/nested/path.ts")).toBe(false);
    expect(isSlashCommand("/")).toBe(false);
    expect(isSlashCommand("// comment")).toBe(false);
    expect(isSlashCommand("Run /help for details")).toBe(false);
  });

  test("cleanUserPrompt combines unwrapping, harness filtering, and slash-command detection", () => {
    expect(
      cleanUserPrompt(
        "<USER_REQUEST>Summarize our auth setup</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
      ),
    ).toBe("Summarize our auth setup");

    expect(cleanUserPrompt("<USER_REQUEST>/clear</USER_REQUEST>")).toBeNull();
    expect(cleanUserPrompt("<USER_REQUEST>/honcho:status</USER_REQUEST>")).toBeNull();
    expect(cleanUserPrompt("<SYSTEM_MESSAGE>only system</SYSTEM_MESSAGE>")).toBeNull();
    expect(cleanUserPrompt("<task-notification>done</task-notification>")).toBeNull();
    expect(cleanUserPrompt("<USER_REQUEST>/tmp is full</USER_REQUEST>")).toBe(
      "/tmp is full",
    );
    expect(
      cleanUserPrompt("<USER_REQUEST>/Users/me/file.ts failed to compile</USER_REQUEST>"),
    ).toBe("/Users/me/file.ts failed to compile");
  });
});
