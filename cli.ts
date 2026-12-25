#!/usr/bin/env node
import { redactSecrets } from "./src/chunking.js";
import { runCli } from "./src/cli.js";

function formatFatalError(err: unknown): string {
  try {
    return redactSecrets(err instanceof Error ? err.message : String(err));
  } catch {
    return "unexpected fatal error";
  }
}

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`agy-honcho: ${formatFatalError(err)}\n`);
    process.exitCode = 1;
  });
