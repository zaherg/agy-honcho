#!/usr/bin/env node
import { runCli } from "./src/cli.js";

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(
      `agy-honcho: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
