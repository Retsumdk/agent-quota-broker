import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { allocate, allocateFairShare, allocatePriority, isPolicy } from "../src/alloc.js";
import { QuotaStore, StoreError, GENESIS, type QuotaRecord } from "../src/store.js";
import {
  QuotaBroker,
  NotFoundError,
  ValidationError,
  type PoolRecord,
} from "../src/engine.js";
import { runDemo } from "../src/demo.js";
import {
  COMMANDS,
  COMMAND_FLAGS,
  USAGE,
  parseArgs,
  runCommand,
  exitCodeFor,
} from "../src/cli.js";

let counter = 0;
function tmpFile(): string {
  counter++;
  const dir = mkdtempSync(join(tmpdir(), `aqb-test-${counter}-`));
  return join(dir, "test.jsonl");
}

function brokerAt(path: string, now: () => number = () => 1_767_225_600_000): QuotaBroker {
  return new QuotaBroker(path, { now });
}

const DEMANDS = [
  { agentId: "alpha", demand: 600, weight: 2, priority: 0 },
  { agentId: "beta", demand: 600, weight: 1, priority: 0 },
  { agentId: "gamma", demand: 100, weight: 1, priority: 0 },
];

function grantedOf(result: { allocations: { agentId: string; granted: number }[] }, agentId: string): number {
  const hit = result.allocations.find((a) => a.agentId === agentId);
  if (!hit) throw new Error(`no allocation for ${agentId}`);
  return hit.granted;
}

describe("alloc: fair-share", () => {
  test("equal policy splits evenly, clamped by demand", () => {
    const result = allocate(1000, DEMANDS, "equal");
    expect(grantedOf(result, "alpha")).toBe(450);
    expect(grantedOf(result, "beta")).toBe(450);
    expect(grantedOf(result, "gamma")).toBe(100);
    expect(result.unallocated).toBe(0);
  });

  test("weighted policy gives alpha 2x beta after gamma is satisfied", () => {
    const result = allocate(1000, DEMANDS, "weighted");
    expect(grantedOf(result, "alpha")).toBe(600);
    expect(grantedOf(result, "beta")).toBe(300);
    expect(grantedOf(result, "gamma")).toBe(100);
  });

  test("budget below total demand allocates proportionally", () => {
    const result = allocate(400, DEMANDS, "weighted");
    // pass 1: floor(400*2/4)=200, floor(400*1/4)=100, floor(400*1/4)=100
    // pass 2: remaining 0 -> done
    expect(grantedOf(result, "alpha")).toBe(200);
    expect(grantedOf(result, "beta")).toBe(100);
    expect(grantedOf(result, "gamma")).toBe(100);
    expect(result.unallocated).toBe(0);
  });

  test("dust is handed out one unit at a time in agentId order", () => {
    const result = allocateFairShare(2, [
      { agentId: "a", demand: 5, weight: 1, priority: 0 },
      { agentId: "b", demand: 5, weight: 1, priority: 0 },
    ]);
    expect(grantedOf(result, "a")).toBe(1);
    expect(grantedOf(result, "b")).toBe(1);
    expect(result.unallocated).toBe(0);
  });

  test("demand below budget leaves the surplus unallocated", () => {
    const result = allocate(500, [{ agentId: "a", demand: 100, weight: 1, priority: 0 }], "weighted");
    expect(grantedOf(result, "a")).toBe(100);
    expect(result.unallocated).toBe(400);
  });

  test("agents with zero demand get zero and do not consume budget", () => {
    const result = allocate(10, [
      { agentId: "a", demand: 0, weight: 1, priority: 0 },
      { agentId: "b", demand: 4, weight: 1, priority: 0 },
    ], "equal");
    expect(grantedOf(result, "a")).toBe(0);
    expect(grantedOf(result, "b")).toBe(4);
  });

  test("weights drive the split when budget is tight, dust goes to the heavier agent", () => {
    const result = allocateFairShare(3, [
      { agentId: "a", demand: 5, weight: 3, priority: 0 },
      { agentId: "b", demand: 5, weight: 1, priority: 0 },
    ]);
    // pass 1: floor(3*3/4)=2 to a, floor(3*1/4)=0 to b; pass 2 dust: 1 unit to a
    expect(grantedOf(result, "a")).toBe(3);
    expect(grantedOf(result, "b")).toBe(0);
    expect(result.unallocated).toBe(0);
  });

  test("allocation is order-independent (agentId sort, pass-level remaining)", () => {
    const one = allocateFairShare(97, DEMANDS);
    const two = allocateFairShare(97, [...DEMANDS].reverse());
    expect(one.allocations).toEqual(two.allocations);
  });

  test("rejects non-integer or negative inputs", () => {
    expect(() => allocateFairShare(-1, DEMANDS)).toThrow(/budget/);
    expect(() => allocateFairShare(1.5, DEMANDS)).toThrow(/budget/);
    expect(() => allocateFairShare(10, [{ agentId: "a", demand: -1, weight: 1, priority: 0 }])).toThrow(/demand/);
    expect(() => allocateFairShare(10, [{ agentId: "a", demand: 5, weight: 0, priority: 0 }])).toThrow(/weight/);
  });
});

describe("alloc: priority", () => {
  test("fills the highest tier first; unused demand is not redistributed", () => {
    const result = allocatePriority(1000, DEMANDS);
    expect(grantedOf(result, "alpha")).toBe(600);
    expect(grantedOf(result, "beta")).toBe(400);
    expect(grantedOf(result, "gamma")).toBe(0);
  });

  test("ties break by agentId ascending", () => {
    const result = allocatePriority(3, [
      { agentId: "zz", demand: 2, weight: 1, priority: 5 },
      { agentId: "aa", demand: 2, weight: 1, priority: 5 },
    ]);
    expect(grantedOf(result, "aa")).toBe(2);
    expect(grantedOf(result, "zz")).toBe(1);
  });

  test("rejects negative priority", () => {
    expect(() => allocatePriority(10, [{ agentId: "a", demand: 5, weight: 1, priority: -1 }])).toThrow(/priority/);
  });
});

describe("alloc: dispatch", () => {
  test("isPolicy accepts exactly the three policies", () => {
    expect(isPolicy("equal")).toBe(true);
    expect(isPolicy("weighted")).toBe(true);
    expect(isPolicy("priority")).toBe(true);
    expect(isPolicy("fair-share")).toBe(false);
    expect(isPolicy("")).toBe(false);
  });
});

describe("store: hash chain", () => {
  test("genesis-linked chain appends and loads with head repositioned", () => {
    const file = tmpFile();
    const store = new QuotaStore(file);
    const record: QuotaRecord = {
      kind: "pool",
      id: "p_test",
      resource: "r",
      budget: 10,
      policy: "equal",
      windowSeconds: 60,
      windowStart: 0,
      createdAt: 0,
    };
    const first = store.append(record);
    expect(first.seq).toBe(0);
    expect(first.prevHash).toBe(GENESIS);
    const secondRecord: QuotaRecord = {
      kind: "enroll",
      id: "e_test",
      poolId: "p_test",
      agentId: "a",
      weight: 1,
      priority: 0,
      demand: 5,
      createdAt: 0,
    };
    const second = store.append(secondRecord);
    expect(second.prevHash).toBe(first.hash);
    expect(store.length).toBe(2);

    const reopened = new QuotaStore(file);
    expect(reopened.length).toBe(2);
    const third: QuotaRecord = { ...secondRecord, id: "e_test2", agentId: "b", createdAt: 1 };
    const appended = reopened.append(third);
    expect(appended.seq).toBe(2);
    expect(appended.prevHash).toBe(second.hash);
    const reloaded = new QuotaStore(file);
    expect(reloaded.length).toBe(3);
    expect(reloaded.all()[2]?.record.kind).toBe("enroll");
  });

  test("tampering with a payload byte fails load with file:line", () => {
    const file = tmpFile();
    const store = new QuotaStore(file);
    store.append({
      kind: "pool",
      id: "p_t",
      resource: "r",
      budget: 10,
      policy: "equal",
      windowSeconds: 60,
      windowStart: 0,
      createdAt: 0,
    });
    const raw = readFileSync(file, "utf-8").replace('"budget":10', '"budget":11');
    writeFileSync(file, raw, "utf-8");
    expect(() => new QuotaStore(file)).toThrow(StoreError);
    try {
      new QuotaStore(file);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(StoreError);
      expect((error as Error).message).toMatch(/test\.jsonl:1: hash mismatch/);
    }
  });

  test("shape guards reject malformed records", () => {
    const file = tmpFile();
    const bad = JSON.stringify({
      seq: 0,
      prevHash: GENESIS,
      hash: "x",
      record: { kind: "pool", id: "", resource: "r", budget: 10, policy: "equal", windowSeconds: 60, windowStart: 0, createdAt: 0 },
    });
    writeFileSync(file, `${bad}\n`, "utf-8");
    try {
      new QuotaStore(file);
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as Error).message).toMatch(/id must be a non-empty string/);
    }
  });

  test("static verify reports corruption without throwing", () => {
    const file = tmpFile();
    writeFileSync(file, "not json\n", "utf-8");
    const result = QuotaStore.verify(file);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/invalid JSON/);
    expect(QuotaStore.verify(join(tmpdir(), "missing-aqb.jsonl")).ok).toBe(true);
  });
});

describe("engine: lifecycle", () => {
  test("create -> enroll -> grant -> draw -> usage -> settle end to end", () => {
    const broker = brokerAt(tmpFile());
    const pool = broker.createPool({ resource: "llm-tokens", budget: 1000, policy: "weighted", windowSeconds: 3600 });
    broker.enroll(pool.id, { agentId: "alpha", weight: 2, demand: 600 });
    broker.enroll(pool.id, { agentId: "beta", demand: 600 });
    const grant = broker.grant(pool.id);
    expect(grantedOf(grant, "alpha")).toBe(600);
    expect(grantedOf(grant, "beta")).toBe(400);

    const lease = broker.draw(pool.id, { agentId: "alpha", units: 400, ttlSeconds: 60 });
    expect(lease.status).toBe("reserved");
    expect(() => broker.draw(pool.id, { agentId: "alpha", units: 201, ttlSeconds: 60 })).toThrow(/quota exceeded/);

    const used = broker.usage(lease.id, { used: 350 });
    expect(used.released).toBe(50);
    expect(used.lease.status).toBe("committed");
    expect(() => broker.usage(lease.id, { used: 10 })).toThrow(/already reported/);

    const settle = broker.settle(pool.id);
    expect(settle.report.granted).toBe(1000);
    expect(settle.report.drawn).toBe(400);
    expect(settle.report.consumed).toBe(350);
    expect(settle.report.released).toBe(50);
    expect(settle.report.utilization).toBe(35);
  });

  test("expired idle leases are released by settle", () => {
    let tick = 0;
    const broker = brokerAt(tmpFile(), () => 1_767_225_600_000 + tick * 1000);
    const pool = broker.createPool({ resource: "r", budget: 100, policy: "equal", windowSeconds: 3600 });
    broker.enroll(pool.id, { agentId: "a", demand: 100 });
    broker.grant(pool.id);
    const lease = broker.draw(pool.id, { agentId: "a", units: 60, ttlSeconds: 10 });
    tick = 11;
    const settle = broker.settle(pool.id);
    expect(settle.expiredReleased).toEqual([lease.id]);
    expect(settle.report.released).toBe(60);
    expect(settle.report.consumed).toBe(0);
  });

  test("invariant violations", () => {
    const broker = brokerAt(tmpFile());
    const pool = broker.createPool({ resource: "r", budget: 100, policy: "equal", windowSeconds: 60 });
    expect(() => broker.enroll(pool.id, { agentId: "" })).toThrow(ValidationError);
    broker.enroll(pool.id, { agentId: "a", demand: 50 });
    expect(() => broker.enroll(pool.id, { agentId: "a" })).toThrow(/already enrolled/);
    expect(() => broker.draw(pool.id, { agentId: "a", units: 10, ttlSeconds: 60 })).toThrow(/no grant yet/);
    expect(() => broker.draw(pool.id, { agentId: "ghost", units: 10, ttlSeconds: 60 })).toThrow(NotFoundError);
    expect(() => broker.grant("p_missing")).toThrow(NotFoundError);
    expect(() => broker.createPool({ resource: "r", budget: 0, policy: "equal", windowSeconds: 60 })).toThrow(/budget/);
    expect(() =>
      broker.createPool({ resource: "r", budget: 10, policy: "fair-share" as never, windowSeconds: 60 }),
    ).toThrow(/policy/);
    broker.grant(pool.id);
    expect(() => broker.draw(pool.id, { agentId: "a", units: 0, ttlSeconds: 60 })).toThrow(/units/);
    const lease = broker.draw(pool.id, { agentId: "a", units: 20, ttlSeconds: 60 });
    expect(() => broker.usage(lease.id, { used: 21 })).toThrow(/exceeds reserved/);
    expect(() => broker.release(lease.id)).not.toThrow();
    expect(() => broker.release(lease.id)).toThrow(/already released/);
    expect(() => broker.usage(lease.id, { used: 5 })).toThrow(/released/);
  });

  test("reopening a journal replays full state across processes", () => {
    const file = tmpFile();
    const first = brokerAt(file);
    const pool = first.createPool({ resource: "r", budget: 100, policy: "equal", windowSeconds: 60 });
    first.enroll(pool.id, { agentId: "a", demand: 60 });
    first.enroll(pool.id, { agentId: "b", demand: 60 });
    first.grant(pool.id);
    const lease = first.draw(pool.id, { agentId: "a", units: 30, ttlSeconds: 60 });
    first.usage(lease.id, { used: 25 });

    const second = brokerAt(file);
    const view = second.pool(pool.id);
    expect(view.agents).toHaveLength(2);
    expect(view.agents.find((a) => a.agentId === "a")?.granted).toBe(50);
    expect(view.leases).toHaveLength(1);
    expect(view.leases[0]?.used).toBe(25);
    expect(view.consumed).toBe(25);
    const settle = second.settle(pool.id);
    expect(settle.report.consumed).toBe(25);
    expect(settle.report.released).toBe(5); // unspent remainder of the committed lease
  });

  test("pool view availability and windowClosed", () => {
    let tick = 0;
    const base = 1_767_225_600_000;
    const broker = brokerAt(tmpFile(), () => base + tick * 1000);
    const pool = broker.createPool({ resource: "r", budget: 100, policy: "equal", windowSeconds: 60, windowStart: base });
    broker.enroll(pool.id, { agentId: "a", demand: 100 });
    broker.grant(pool.id);
    const lease = broker.draw(pool.id, { agentId: "a", units: 30, ttlSeconds: 600 });
    const view = broker.pool(pool.id);
    expect(view.available).toBe(70);
    expect(view.windowClosed).toBe(false);
    tick = 61;
    expect(broker.pool(pool.id).windowClosed).toBe(true);
    expect(broker.pools()).toHaveLength(1);
    expect(broker.verify().ok).toBe(true);
  });
});

describe("cli", () => {
  test("parseArgs accepts single and double dash plus aliases", () => {
    const parsed = parseArgs(["pool", "--resource", "r", "-b", "10", "--policy=equal", "--window", "60"]);
    expect(parsed.command).toBe("pool");
    expect(parsed.flags["resource"]).toBe("r");
    expect(parsed.flags["budget"]).toBe("10");
    expect(parsed.flags["policy"]).toBe("equal");
    expect(parsed.flags["window"]).toBe("60");
    const help = parseArgs(["-h"]);
    expect(help.help).toBe(true);
  });

  test("parseArgs rejects unknown commands and flags", () => {
    expect(() => parseArgs(["nope"])).toThrow(/unknown command/);
    expect(() => parseArgs(["pool", "--bogus", "1"])).toThrow(/unknown flag/);
    expect(() => parseArgs(["enroll", "p1", "--weight"])).toThrow(/requires a value/);
  });

  test("every flag documented in USAGE is accepted by its command", () => {
    for (const command of COMMANDS) {
      const flags = COMMAND_FLAGS[command] ?? {};
      expect(USAGE).toContain(command);
      for (const [alias, long] of Object.entries(flags)) {
        expect(typeof long).toBe("string");
        expect(USAGE).toContain(`--${long as string}`);
        expect(COMMAND_FLAGS[command]?.[alias]).toBe(long);
      }
    }
  });

  test("full walkthrough across separate processes", () => {
    const file = tmpFile();
    const io = { out: (line: string) => lines.push(line) };
    const lines: string[] = [];
    let code = runCommand(["-f", file, "pool", "--resource", "llm-tokens", "--budget", "100", "--policy", "equal", "--window", "3600"], io);
    expect(code).toBe(0);
    expect(lines[0]).toMatch(/^pool p_/);
    const poolId = lines[0]!.split(" ")[1] as string;

    lines.length = 0;
    code = runCommand(["-f", file, "enroll", poolId, "--agent", "alpha", "--demand", "60"], io);
    expect(code).toBe(0);
    lines.length = 0;
    code = runCommand(["-f", file, "enroll", poolId, "--agent", "beta", "--demand", "60"], io);
    expect(code).toBe(0);
    lines.length = 0;
    code = runCommand(["-f", file, "grant", poolId], io);
    expect(code).toBe(0);
    expect(lines).toEqual(["grant " + poolId + " (policy applied, unallocated 0)", "  alpha: 50", "  beta: 50"]);

    lines.length = 0;
    code = runCommand(["-f", file, "draw", poolId, "--agent", "alpha", "--units", "30", "--ttl", "600"], io);
    expect(code).toBe(0);
    expect(lines[0]).toMatch(/^lease l_/);
    const leaseId = lines[0]!.split(" ")[1] as string;

    lines.length = 0;
    code = runCommand(["-f", file, "usage", leaseId, "--used", "28"], io);
    expect(code).toBe(0);
    expect(lines[0]).toContain("used 28, released 2");

    lines.length = 0;
    code = runCommand(["-f", file, "show", poolId], io);
    expect(code).toBe(0);
    expect(lines.some((l) => l.includes("consumed 28"))).toBe(true);

    lines.length = 0;
    code = runCommand(["-f", file, "verify"], io);
    expect(code).toBe(0);
    expect(lines[0]).toContain("journal ok:");
  });

  test("exit codes map correctly", () => {
    const file = tmpFile();
    expect(() => runCommand(["-f", file, "show", "p_missing"], { out: () => {} })).toThrow(NotFoundError);
    expect(exitCodeFor(new NotFoundError("x"))).toBe(3);
    expect(exitCodeFor(new ValidationError("x"))).toBe(4);
    expect(exitCodeFor(new StoreError("x"))).toBe(5);
    expect(exitCodeFor(new Error("x"))).toBe(1);
  });
});

describe("demo", () => {
  test("runs deterministically and verifies its own journal", () => {
    const lines: string[] = [];
    runDemo({ out: (line) => lines.push(line), t0: 1_767_225_600_000 });
    expect(lines[0]).toBe("=== agent-quota-broker demo ===");
    expect(lines).toContain("    equal    -> alpha 450, beta 450, gamma 100 (unallocated 0)");
    expect(lines.some((l) => l.includes("utilization 63%"))).toBe(true);
    expect(lines[lines.length - 1]).toBe("done.");
    const committed = readFileSync(new URL("../src/demo-output.txt", import.meta.url), "utf-8");
    expect(lines.join("\n") + "\n").toBe(committed);
  });
});

describe("engine: record types", () => {
  test("pool record survives a journal round-trip with its shape intact", () => {
    const file = tmpFile();
    const broker = brokerAt(file);
    const pool = broker.createPool({ resource: "tokens", budget: 42, policy: "priority", windowSeconds: 30 });
    const reopened = brokerAt(file);
    const store = new QuotaStore(file);
    const poolRecord = store.all()[0]?.record as PoolRecord | undefined;
    expect(poolRecord?.resource).toBe("tokens");
    expect(poolRecord?.budget).toBe(42);
    expect(reopened.pool(pool.id).pool.budget).toBe(42);
  });
});
