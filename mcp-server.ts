import { createLogger } from "./src/log.js";
import { startMcpServer } from "./src/mcp/server.js";

const logger = createLogger();

startMcpServer().catch((err) => {
  logger.error("Fatal MCP server startup error", err);
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`honcho mcp-server failed: ${message}\n`);
  process.exit(1);
});
