import { describe, expect, test } from "bun:test";
import { honchoDirectives, renderSessionStart } from "../src/injection.js";

describe("injection", () => {
  test("honchoDirectives formats scope hints for 0, 1, and 2 scopes", () => {
    const none = honchoDirectives([]);
    expect(none).toContain("workspace: true");
    expect(none).not.toContain("scope:");

    const single = honchoDirectives(["agy-honcho"]);
    expect(single).toContain('scope: "agy-honcho"');
    expect(single).toContain("workspace: true");

    const both = honchoDirectives(["agy-honcho", "macbook"]);
    expect(both).toContain('scope: "agy-honcho"');
    expect(both).toContain('scope: "macbook"');
    expect(both).toContain('scope: ["agy-honcho","macbook"]');
    expect(both).toContain("workspace: true");
  });

  test("renderSessionStart trims peer card items, handles null card, and returns unconfigured notices directly", () => {
    const populated = renderSessionStart({
      peerName: "zaher",
      peerCard: ["  Prefers Bun and TypeScript ", "Uses macOS", ""],
      scopes: ["agy-honcho", "macbook"],
    });
    expect(populated.labels).toEqual(["Prefers Bun and TypeScript", "Uses macOS"]);
    expect(populated.content).toContain("[Honcho Memory for zaher]:");
    expect(populated.content).toContain("- Prefers Bun and TypeScript");
    expect(populated.content).toContain("Scopes: agy-honcho, macbook");

    const emptyCard = renderSessionStart({
      peerName: "alice",
      peerCard: null,
      scopes: ["my-repo"],
    });
    expect(emptyCard.labels).toEqual([]);
    expect(emptyCard.content).toContain("No peer card entries recorded yet.");

    const notice = "[honcho] Run /honcho:setup to configure Honcho.";
    const unconfigured = renderSessionStart({
      peerName: "alice",
      peerCard: null,
      scopes: ["my-repo"],
      unconfiguredNotice: notice,
    });
    expect(unconfigured.labels).toEqual([]);
    expect(unconfigured.content).toBe(notice);
    expect(unconfigured.notes).toEqual([notice]);
  });
});
