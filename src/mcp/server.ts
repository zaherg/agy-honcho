import { McpServer, type SdkLogger } from "@modelcontextprotocol/server";
import { serveStdio, type StdioServerHandle } from "@modelcontextprotocol/server/stdio";
import { createLogger } from "../log.js";
import { registerHonchoTools, type McpToolContextOptions } from "./tools.js";

export interface McpServerOptions extends McpToolContextOptions {
  name?: string;
  version?: string;
}

/**
 * Create and configure an `McpServer` instance with all 10 `honcho_*` tools and
 * file-based logging (never touching `stdout`).
 */
export function createHonchoMcpServer(opts: McpServerOptions = {}): McpServer {
  const logger = createLogger({ env: opts.env });
  const sdkLogger: SdkLogger = {
    debug: (...args: unknown[]) => {
      logger.info(args.map((arg) => String(arg)).join(" "));
    },
    warn: (...args: unknown[]) => {
      logger.error(args.map((arg) => String(arg)).join(" "));
    },
  };

  const server = new McpServer(
    {
      name: opts.name ?? "honcho",
      version: opts.version ?? "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
      logger: sdkLogger,
    },
  );

  registerHonchoTools(server, opts);
  return server;
}

/**
 * Start the Honcho MCP server over stdio and wire `SIGINT`/`SIGTERM` handlers
 * for clean shutdown.
 */
export async function startMcpServer(
  opts: McpServerOptions = {},
): Promise<StdioServerHandle> {
  const logger = createLogger({ env: opts.env });

  const handle = serveStdio(() => createHonchoMcpServer(opts), {
    onerror: (err) => {
      logger.error("MCP stdio transport error", err);
    },
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`MCP server stopping on ${signal}`);
    try {
      await handle.close();
    } catch (err) {
      logger.error("MCP server shutdown failed", err);
    } finally {
      process.exit(0);
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  return handle;
}
