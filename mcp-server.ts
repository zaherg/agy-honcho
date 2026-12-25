import { redactSecrets } from "./src/chunking.js";
import { createLogger } from "./src/log.js";
import { startMcpServer } from "./src/mcp/server.js";

const logger = createLogger();

function formatFatalError(err: unknown): string {
  try {
    return redactSecrets(err instanceof Error ? err.message : String(err));
  } catch {
    return "unexpected fatal error";
  }
}

startMcpServer().catch((err) => {
  logger.error("Fatal MCP server startup error", err);
  process.stderr.write(`honcho mcp-server failed: ${formatFatalError(err)}\n`);
  process.exit(1);
});
