import { main } from "../src/hooks/stop.js";

void main().finally(() => {
  process.exit(typeof process.exitCode === "number" ? process.exitCode : 0);
});
