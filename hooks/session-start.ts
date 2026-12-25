import { main } from "../src/hooks/session-start.js";

void main().finally(() => {
  process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
});
