/**
 * Deterministic demo. The clock is fixed and injected, ids derive from
 * content, and every number in the output is stable — `bun run verify:demo`
 * diffs this output byte-for-byte against src/demo-output.txt.
 */

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { QuotaBroker } from "./engine.js";
import { allocate, type Demand } from "./alloc.js";

export interface DemoOptions {
  out: (line: string) => void;
  /** Fixed epoch (ms) so ids and timestamps are byte-stable. */
  t0?: number;
  file?: string;
}

const DEFAULT_T0 = Date.parse("2026-01-01T00:00:00Z");

export function runDemo(opts: DemoOptions): void {
  const out = opts.out;
  const t0 = opts.t0 ?? DEFAULT_T0;
  let tick = 0;
  const now = () => t0 + tick * 1000;
  const advance = () => {
    tick++;
    return now();
  };

  const dir = mkdtempSync(join(tmpdir(), "aqb-demo-"));
  try {
          const broker = new QuotaBroker(join(dir, "demo.jsonl"), { now });

    out("=== agent-quota-broker demo ===");
    out("");

    const pool = broker.createPool({
      resource: "llm-tokens",
      budget: 1000,
      policy: "weighted",
      windowSeconds: 3600,
      windowStart: t0,
    });
    out(`[1] created pool ${pool.id}`);
    out(`    resource llm-tokens | budget 1000 | policy weighted | window 3600s`);

    const alpha = broker.enroll(pool.id, { agentId: "alpha", weight: 2, demand: 600 });
    advance();
    const beta = broker.enroll(pool.id, { agentId: "beta", weight: 1, demand: 600 });
    advance();
    const gamma = broker.enroll(pool.id, { agentId: "gamma", weight: 1, demand: 100 });
    advance();
    out("[2] enrolled alpha (weight 2, demand 600), beta (weight 1, demand 600), gamma (weight 1, demand 100)");

    const grant = broker.grant(pool.id);
    advance();
    out("[3] grant (weighted fair-share):");
    for (const a of grant.allocations) out(`    ${a.agentId}: ${a.granted}`);
    out(`    unallocated ${grant.unallocated}`);

    const leaseAlpha = broker.draw(pool.id, { agentId: alpha.agentId, units: 400, ttlSeconds: 600 });
    advance();
    const leaseBeta = broker.draw(pool.id, { agentId: beta.agentId, units: 300, ttlSeconds: 600 });
    advance();
    const leaseGamma = broker.draw(pool.id, { agentId: gamma.agentId, units: 50, ttlSeconds: 60 });
    advance();
    out("[4] drew leases:");
    out(`    ${leaseAlpha.id}: alpha reserved 400, expires ${new Date(leaseAlpha.expiresAt).toISOString()}`);
    out(`    ${leaseBeta.id}: beta reserved 300, expires ${new Date(leaseBeta.expiresAt).toISOString()}`);
    out(`    ${leaseGamma.id}: gamma reserved 50, expires ${new Date(leaseGamma.expiresAt).toISOString()} (short ttl)`);

    const usedAlpha = broker.usage(leaseAlpha.id, { used: 380 });
    advance();
    const usedBeta = broker.usage(leaseBeta.id, { used: 250 });
    advance();
    out("[5] committed usage:");
    out(`    ${leaseAlpha.id}: used 380, released ${usedAlpha.released}`);
    out(`    ${leaseBeta.id}: used 250, released ${usedBeta.released}`);

    // gamma never reports usage; jump past both its ttl and the window end.
    tick = 3600;
    const settle = broker.settle(pool.id);
    advance();
    out("[6] settle after window end:");
    out(`    expired idle leases released: ${settle.expiredReleased.join(", ")} (${leaseGamma.id})`);
    out(
      `    granted ${settle.report.granted} | drawn ${settle.report.drawn} | consumed ${settle.report.consumed} | released ${settle.report.released} | utilization ${settle.report.utilization}%`,
    );

    const demands: Demand[] = [
      { agentId: "alpha", demand: 600, weight: 2, priority: 0 },
      { agentId: "beta", demand: 600, weight: 1, priority: 0 },
      { agentId: "gamma", demand: 100, weight: 1, priority: 0 },
    ];
    out("[7] same agents, different policies (in-memory comparison):");
    for (const policy of ["equal", "weighted", "priority"] as const) {
      const result = allocate(1000, demands, policy);
      const parts = result.allocations.map((a) => `${a.agentId} ${a.granted}`);
      out(`    ${policy.padEnd(8)} -> ${parts.join(", ")} (unallocated ${result.unallocated})`);
    }

    const verified = broker.verify();
    if (!verified.ok) throw new Error(`demo journal failed verification: ${verified.error}`);
    out(`[8] journal verified: ${verified.records} records, hash chain intact`);
    out("");
    out("done.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
