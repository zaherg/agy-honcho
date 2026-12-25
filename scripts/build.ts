import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ENTRYPOINTS = [
  "hooks/session-start.ts",
  "hooks/stop.ts",
  "mcp-server.ts",
  "cli.ts",
] as const;

const EXPECTED_OUTPUTS = [
  "dist/hooks/session-start.js",
  "dist/hooks/stop.js",
  "dist/mcp-server.js",
  "dist/cli.js",
] as const;

function extractNodeModulePackage(
  inputPath: string,
): { pkgName: string; installRoot: string } | null {
  const normalized = inputPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/node_modules/");
  const marker = idx === -1 ? (normalized.startsWith("node_modules/") ? 0 : -1) : idx + 1;
  if (marker === -1) return null;

  const rest = normalized.slice(marker + "node_modules/".length);
  const parts = rest.split("/");
  if (parts.length === 0 || !parts[0]) return null;

  const pkgName =
    parts[0].startsWith("@") && parts.length >= 2
      ? `${parts[0]}/${parts[1]}`
      : parts[0];
  const installRoot = normalized.slice(
    0,
    marker + "node_modules/".length + pkgName.length,
  );
  return { pkgName, installRoot };
}

function collectJsTargetsFromString(text: string): string[] {
  const matches = text.match(/(?:\.?\/)?dist\/[A-Za-z0-9_./-]+\.js/g) ?? [];
  return matches.map((m) => m.replace(/^\.\//, ""));
}

function collectStringsRecursive(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStringsRecursive(item, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectStringsRecursive(v, out);
  }
  return out;
}

async function main(): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const distDir = join(repoRoot, "dist");

  for (const rel of ENTRYPOINTS) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) {
      throw new Error(`Missing build entrypoint: ${abs}`);
    }
  }

  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  // Unify zod onto the workspace root ESM entry so @honcho-ai/sdk's pinned CJS
  // copy (zod@4.0.0) is not bundled alongside root zod@4.x in mcp-server.js.
  const dedupeZodPlugin: Bun.BunPlugin = {
    name: "dedupe-zod",
    setup(build) {
      build.onResolve({ filter: /^zod(\/.*)?$/ }, (args) => {
        if (args.importer.includes("node_modules")) {
          return build.resolve(args.path, {
            importer: join(repoRoot, "package.json"),
            kind: "import-statement",
          });
        }
        return undefined;
      });
    },
  };

  const buildResult = await Bun.build({
    entrypoints: ENTRYPOINTS.map((rel) => join(repoRoot, rel)),
    root: repoRoot,
    outdir: distDir,
    target: "node",
    format: "esm",
    splitting: false,
    minify: true,
    sourcemap: "none",
    metafile: true,
    plugins: [dedupeZodPlugin],
  });

  if (!buildResult.success) {
    for (const log of buildResult.logs) {
      console.error(log);
    }
    throw new Error("Bun.build failed");
  }

  // Ensure Node executes dist/*.js as ESM even when installed without root package.json.
  writeFileSync(
    join(distDir, "package.json"),
    `${JSON.stringify({ type: "module" })}\n`,
    "utf8",
  );

  // Duplicate-module check per output bundle via metafile.
  const duplicates: string[] = [];
  if (buildResult.metafile) {
    for (const [outputPath, outputInfo] of Object.entries(
      buildResult.metafile.outputs,
    )) {
      const byPkg = new Map<string, Set<string>>();
      for (const inputPath of Object.keys(outputInfo.inputs)) {
        const mod = extractNodeModulePackage(inputPath);
        if (!mod) continue;
        const set = byPkg.get(mod.pkgName) ?? new Set<string>();
        set.add(mod.installRoot);
        byPkg.set(mod.pkgName, set);
      }
      for (const [pkgName, roots] of byPkg) {
        if (roots.size > 1) {
          duplicates.push(
            `${outputPath}: duplicate package "${pkgName}" (${[...roots].join(", ")})`,
          );
        }
      }
    }
  }

  if (duplicates.length > 0) {
    throw new Error(
      `Duplicate bundled dependencies detected:\n${duplicates.join("\n")}`,
    );
  }

  for (const rel of EXPECTED_OUTPUTS) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) {
      throw new Error(`Expected build output missing: ${rel}`);
    }
  }

  const hooksManifest = JSON.parse(
    readFileSync(join(repoRoot, "hooks.json"), "utf8"),
  ) as unknown;
  const mcpManifest = JSON.parse(
    readFileSync(join(repoRoot, "mcp_config.json"), "utf8"),
  ) as unknown;

  const referencedTargets = new Set<string>();
  for (const str of [
    ...collectStringsRecursive(hooksManifest),
    ...collectStringsRecursive(mcpManifest),
  ]) {
    for (const target of collectJsTargetsFromString(str)) {
      referencedTargets.add(target);
    }
  }

  for (const rel of referencedTargets) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) {
      throw new Error(
        `Manifest references ${rel}, which does not exist in dist/`,
      );
    }
  }

  for (const rel of EXPECTED_OUTPUTS) {
    const sizeKb = (statSync(join(repoRoot, rel)).size / 1024).toFixed(1);
    console.log(`built ${rel} (${sizeKb} KB)`);
  }
  console.log(
    `verified ${referencedTargets.size} manifest JS target(s) and 0 duplicate modules`,
  );
}

main().catch((err) => {
  console.error(`build failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
