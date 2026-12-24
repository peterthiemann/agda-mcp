#!/usr/bin/env node

import { runCli } from "./cli.js";
import { runStdioServer } from "./mcp/stdioServer.js";

try {
  const worker = process.argv[2] === "--stdio-worker";
  process.exitCode = await runCli(process.argv.slice(worker ? 3 : 2), {
    stdout: process.stdout,
    stderr: process.stderr,
  }, worker ? { startServer: runStdioServer } : {});
} catch (error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`agda-mcp: ${message}\n`);
  process.exitCode = 1;
}
