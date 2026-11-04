/**
 * CLI plumbing: flag parsing (single + double dash, alias table, per-command
 * whitelist), usage text, and exit-code mapping. Kept separate from
 * cli-main.ts so tests can drive handlers without spawning a process.
 */

import { isPolicy } from "./alloc.js";
import { QuotaBroker, NotFoundError, ValidationError } from "./engine.js";
import { StoreError } from "./store.js";
import { runDemo } from "./demo.js";

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_NOT_FOUND = 3;
export const EXIT_VALIDATION = 4;
export const EXIT_STORE = 5;

export const GLOBAL_FLAGS: Record<string, string> = {
  f: "file",
  file: "file",
  h: "help",
  help: "help",
};

export const COMMAND_FLAGS: Record<string, Record<string, string>> = {
  pool: {
    r: "resource",
    resource: "resource",
    b: "budget",
    budget: "budget",
    p: "policy",
    policy: "policy",
    w: "window",
    window: "window",
  },
  enroll: {
    a: "agent",
    agent: "agent",
    w: "weight",
    weight: "weight",
    p: "priority",
    priority: "priority",
    d: "demand",
    demand: "demand",
  },
  grant: {},
  draw: {
    a: "agent",
    agent: "agent",
    n: "units",
    units: "units",
    t: "ttl",
    ttl: "ttl",
  },
  usage: { u: "used", used: "used" },
  release: {},
  settle: {},
  show: {},
  verify: {},
  demo: {},
  serve: { P: "port", port: "port" },
};

export const COMMANDS: readonly string[] = Object.keys(COMMAND_FLAGS);

export const USAGE = `aqb — fair quota broker for agent budgets

Usage:
  aqb [global flags] <command> [operands] [flags]

Global flags:
  -f, --file <path>      Journal file (default: $AQB_FILE or ./aqb.jsonl)

Commands:
  pool    --resource <name> --budget <n> --policy <equal|weighted|priority> --window <seconds>
          Create a quota pool for one allocation window.
  enroll  <poolId> --agent <id> [--weight <n>] [--priority <n>] [--demand <n>]
          Enroll an agent in the pool (weight default 1, priority default 0, demand default 0).
  grant   <poolId>
          Allocate the budget across enrolled agents using the pool's policy.
  draw    <poolId> --agent <id> --units <n> [--ttl <seconds>]
          Reserve units under a time-limited lease (ttl default 300).
  usage   <leaseId> --used <n>
          Commit actual consumption against a lease; unused units are released.
  release <leaseId>
          Return all reserved units on a lease without reporting usage.
  settle  <poolId>
          Release expired idle leases and print the window report.
  show    <poolId>
          Print the pool: agents, grants, leases, availability.
  verify
          Verify the journal hash chain end to end.
  demo
          Run the deterministic demo (byte-stable output).
  serve   [--port <n>]
          Serve the HTTP API (default port 8917; set AQB_TOKEN to enable writes).

Exit codes: 0 ok | 2 usage | 3 not found | 4 validation | 5 journal corrupt`;

export interface ParsedArgs {
  command: string | null;
  operands: string[];
  flags: Record<string, string | boolean>;
  help: boolean;
}

export class UsageError extends Error {}

/** Parses global flags anywhere in argv; the first non-flag token is the command. */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const operands: string[] = [];
  let command: string | null = null;
  let help = false;

  const take = (longName: string): string | boolean => {
    if (longName === "help") {
      help = true;
      return true;
    }
    return true;
  };

  let i = 0;
  while (i < argv.length) {
    const token = argv[i] as string;
    i++;
    if (token === "--") {
      while (i < argv.length) operands.push(argv[i++] as string);
      break;
    }
    if (token.startsWith("-") && token.length > 1) {
      const eq = token.indexOf("=");
      const rawName = eq === -1 ? token : token.slice(0, eq);
      const stripped = rawName.startsWith("--") ? rawName.slice(2) : rawName.slice(1);
      const scope = command === null ? GLOBAL_FLAGS : { ...GLOBAL_FLAGS, ...(COMMAND_FLAGS[command] ?? {}) };
      const longName = scope[stripped];
      if (!longName) {
        throw new UsageError(`unknown flag ${rawName}${command ? ` for command ${command}` : ""}`);
      }
      if (longName === "help") {
        take("help");
        continue;
      }
      let value: string;
      if (eq !== -1) {
        value = token.slice(eq + 1);
      } else {
        const next = argv[i];
        if (next === undefined || (next.startsWith("-") && next !== "-")) {
          throw new UsageError(`flag ${rawName} requires a value`);
        }
        value = next;
        i++;
      }
      if (command === null && longName === "file") {
        flags["file"] = value;
      } else if (command !== null) {
        flags[longName] = value;
      } else {
        flags[longName] = value;
      }
      continue;
    }
    if (command === null) {
      if (!COMMANDS.includes(token)) {
        throw new UsageError(`unknown command ${token}`);
      }
      command = token;
      continue;
    }
    operands.push(token);
  }
  return { command, operands, flags, help };
}

export function fail(message: string, exitCode: number): never {
  console.error(message);
  process.exit(exitCode);
}

export function exitCodeFor(error: unknown): number {
  if (error instanceof UsageError) return EXIT_USAGE;
  if (error instanceof NotFoundError) return EXIT_NOT_FOUND;
  if (error instanceof ValidationError) return EXIT_VALIDATION;
  if (error instanceof StoreError) return EXIT_STORE;
  return 1;
}

export function resolveFile(flags: Record<string, string | boolean>): string {
  const fromFlag = flags["file"];
  if (typeof fromFlag === "string" && fromFlag !== "") return fromFlag;
  const fromEnv = process.env["AQB_FILE"];
  if (fromEnv && fromEnv !== "") return fromEnv;
  return "./aqb.jsonl";
}

function requireString(flags: Record<string, string | boolean>, key: string, what: string): string {
  const value = flags[key];
  if (typeof value !== "string" || value === "") {
    throw new UsageError(`missing required flag --${key} (${what})`);
  }
  return value;
}

function requireInt(flags: Record<string, string | boolean>, key: string, what: string): number {
  const raw = requireString(flags, key, what);
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new UsageError(`--${key} must be an integer, got ${raw}`);
  }
  return value;
}

export interface CliIo {
  out: (line: string) => void;
}

export function runCommand(argv: readonly string[], io: CliIo): number {
  const parsed = parseArgs(argv);
  if (parsed.help || parsed.command === null) {
    io.out(USAGE);
    return parsed.help || parsed.command === null ? EXIT_OK : EXIT_USAGE;
  }
  const file = resolveFile(parsed.flags);
  const broker = new QuotaBroker(file);
  const command = parsed.command;
  const operands = parsed.operands;
  const flags = parsed.flags;

  const operand = (index: number, what: string): string => {
    const value = operands[index];
    if (value === undefined) throw new UsageError(`missing ${what}`);
    return value;
  };

  switch (command) {
    case "pool": {
      const policy = requireString(flags, "policy", "equal|weighted|priority");
      if (!isPolicy(policy)) {
        throw new UsageError(`--policy must be one of equal|weighted|priority, got ${policy}`);
      }
      const pool = broker.createPool({
        resource: requireString(flags, "resource", "what the budget buys, e.g. llm-tokens"),
        budget: requireInt(flags, "budget", "total units in the window"),
        policy,
        windowSeconds: requireInt(flags, "window", "window length in seconds"),
      });
      io.out(`pool ${pool.id}`);
      io.out(`  resource ${pool.resource} | budget ${pool.budget} | policy ${pool.policy} | window ${pool.windowSeconds}s`);
      return EXIT_OK;
    }
    case "enroll": {
      const enrollment = broker.enroll(operand(0, "poolId"), {
        agentId: requireString(flags, "agent", "agent id"),
        weight: flags["weight"] === undefined ? undefined : requireInt(flags, "weight", "share weight"),
        priority: flags["priority"] === undefined ? undefined : requireInt(flags, "priority", "priority tier"),
        demand: flags["demand"] === undefined ? undefined : requireInt(flags, "demand", "maximum units"),
      });
      io.out(
        `enrolled ${enrollment.agentId} in ${enrollment.poolId} (weight ${enrollment.weight}, priority ${enrollment.priority}, demand ${enrollment.demand})`,
      );
      return EXIT_OK;
    }
    case "grant": {
      const poolId = operand(0, "poolId");
      const result = broker.grant(poolId);
      io.out(`grant ${poolId} (policy applied, unallocated ${result.unallocated})`);
      for (const allocation of result.allocations) {
        io.out(`  ${allocation.agentId}: ${allocation.granted}`);
      }
      return EXIT_OK;
    }
    case "draw": {
      const lease = broker.draw(operand(0, "poolId"), {
        agentId: requireString(flags, "agent", "agent id"),
        units: requireInt(flags, "units", "units to reserve"),
        ttlSeconds: flags["ttl"] === undefined ? 300 : requireInt(flags, "ttl", "lease ttl in seconds"),
      });
      io.out(`lease ${lease.id}`);
      io.out(`  agent ${lease.agentId} | reserved ${lease.units} | expires ${new Date(lease.expiresAt).toISOString()}`);
      return EXIT_OK;
    }
    case "usage": {
      const { lease, released } = broker.usage(operand(0, "leaseId"), {
        used: requireInt(flags, "used", "units actually consumed"),
      });
      io.out(`lease ${lease.id} committed: used ${lease.used}, released ${released}`);
      return EXIT_OK;
    }
    case "release": {
      const { released } = broker.release(operand(0, "leaseId"));
      io.out(`lease ${operand(0, "leaseId")} released ${released} units`);
      return EXIT_OK;
    }
    case "settle": {
      const result = broker.settle(operand(0, "poolId"));
      io.out(`settle ${result.poolId} (window closed: ${result.windowClosed})`);
      if (result.expiredReleased.length > 0) {
        io.out(`  expired idle leases released: ${result.expiredReleased.join(", ")}`);
      }
      io.out(
        `  granted ${result.report.granted} | drawn ${result.report.drawn} | consumed ${result.report.consumed} | released ${result.report.released} | utilization ${result.report.utilization}%`,
      );
      return EXIT_OK;
    }
    case "show": {
      const view = broker.pool(operand(0, "poolId"));
      io.out(
        `pool ${view.pool.id} | ${view.pool.resource} | budget ${view.pool.budget} | policy ${view.pool.policy} | window ${view.pool.windowSeconds}s${view.windowClosed ? " (closed)" : ""}`,
      );
      for (const agent of view.agents) {
        io.out(
          `  ${agent.agentId}: granted ${agent.granted} / demand ${agent.demand} (weight ${agent.weight}, priority ${agent.priority})`,
        );
      }
      for (const lease of view.leases) {
        io.out(
          `  lease ${lease.id}: ${lease.agentId} reserved ${lease.units}, used ${lease.used === null ? "-": lease.used}, ${lease.status}`,
        );
      }
      io.out(`  available ${view.available} | active reserved ${view.activeReserved} | consumed ${view.consumed}`);
      return EXIT_OK;
    }
    case "verify": {
      const result = broker.verify();
      if (!result.ok) {
        console.error(`journal corrupt: ${result.error}`);
        return EXIT_STORE;
      }
      io.out(`journal ok: ${result.records} records`);
      return EXIT_OK;
    }
    case "demo": {
      runDemo({ out: (line) => io.out(line) });
      return EXIT_OK;
    }
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}
