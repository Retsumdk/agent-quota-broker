#!/usr/bin/env node
import { realpathSync } from "fs";
import { pathToFileURL, fileURLToPath } from "url";
import { startServer } from "./server.js";
import { EXIT_USAGE, USAGE, exitCodeFor, parseArgs, runCommand, resolveFile } from "./cli.js";
import { StoreError } from "./store.js";
import { NotFoundError, ValidationError } from "./engine.js";

function invokedDirectly(entryUrl: string): boolean {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(entryUrl));
  } catch {
    return false;
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const parsed = parseArgs(argv);
  if (parsed.command === "serve") {
    const port = typeof parsed.flags["port"] === "string" ? Number(parsed.flags["port"]) : NaN;
    const resolved = Number.isInteger(port) && port > 0 ? port : Number(process.env["AQB_PORT"] ?? 8917);
    const server = startServer({ port: resolved, file: resolveFile(parsed.flags) });
    console.log(`agent-quota-broker listening on http://localhost:${resolved}`);
    const shutdown = () => server.close(() => process.exit(0));
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }
  let code: number;
  try {
    code = runCommand(argv, { out: (line) => console.log(line) });
  } catch (error) {
    if (error instanceof Error && error.name === "UsageError") {
      console.error(`${error.message}\n\n${USAGE}`);
      process.exit(EXIT_USAGE);
    }
    if (error instanceof NotFoundError || error instanceof ValidationError || error instanceof StoreError) {
      console.error(error.message);
      process.exit(exitCodeFor(error));
    }
    throw error;
  }
  process.exit(code);
}

const isDirect = invokedDirectly(import.meta.url);
if (isDirect) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
