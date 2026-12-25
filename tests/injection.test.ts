import { describe, expect, test } from "bun:test";
import { honchoDirectives, renderSessionStart } from "../src/injection.js";

describe("injection", () => {
  test("honchoDirectives includes repo and machine scopes, tool names, and never mentions Claude Code or OpenCode", () => {
    const text = honchoDirectives(["agy-honcho", "macbook"]);
    expect(text).toContain("honcho_chat");
    expect(text).toContain("honcho_search");
    expect(text).toContain("honcho_create_conclusion");
    expect(text).toContain("agy-honcho");
    expect(text).toContain("macbook");
    expect(text).toContain("workspace: true");
    expect(text.toLowerCase()).toContain("background");
    expect(text.toLowerCase()).not.toContain("claude code");
    expect(text.toLowerCase()).not.toContain("opencode");
    expect(text).not.toContain("\u2014");
  });

  test("renderSessionStart formats peer card items and scopes cleanly", () => {
    const out = renderSessionStart({
      peerName: "zaher",
      peerCard: ["  Prefers Bun and TypeScript ", "Uses macOS", ""],
      scopes: ["agy-honcho", "macbook"],
    });

    expect(out.labels).toEqual(["Prefers Bun and TypeScript", "Uses macOS"]);
    expect(out.content).toContain("[Honcho Memory for zaher]:");
    expect(out.content).toContain("- Prefers Bun and TypeScript");
    expect(out.content).toContain("- Uses macOS");
    expect(out.content).toContain("Scopes: agy-honcho, macbook");
    expect(out.content).not.toContain("\u2014");
  });

  test("renderSessionStart handles null peerCard and unconfigured notices", () => {
    const emptyCard = renderSessionStart({
      peerName: "alice",
      peerCard: null,
      scopes: ["my-repo"],
    });
    expect(emptyCard.labels).toEqual([]);
    expect(emptyCard.content).toContain("[Honcho Memory for alice]:");
    expect(emptyCard.content).toContain("No peer card entries recorded yet.");

    const unconfigured = renderSessionStart({
      peerName: "alice",
      peerCard: null,
      scopes: ["my-repo"],
      unconfiguredNotice: "[honcho] Run /honcho:setup to configure Honcho.",
    });
    expect(unconfigured.labels).toEqual([]);
    expect(unconfigured.content).toBe(
      "[honcho] Run /honcho:setup to configure Honcho.",
    );
    expect(unconfigured.notes).toEqual([
      "[honcho] Run /honcho:setup to configure Honcho.",
    ]);
  });
});
