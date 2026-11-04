/**
 * QuotaBroker — the engine over the journal.
 *
 * Lifecycle: createPool -> enroll agents -> grant (allocate the window) ->
 * draw (time-limited leases) -> usage (commit consumption, leftover released)
 * / release (explicit return) -> settle (expire stale leases, report window).
 *
 * Every mutation is a journal record, so state is fully replayable and the
 * verify() passthrough can prove the file was not tampered with.
 */

import { allocate, isPolicy, type AllocationResult, type Policy } from "./alloc.js";
import { deriveId } from "./ids.js";
import {
  QuotaStore,
  type DrawRecord,
  type EnrollRecord,
  type GrantRecord,
  type PoolRecord,
  type ReleaseRecord,
  type SettleRecord,
  type StoredRecord,
  type UsageRecord,
} from "./store.js";

export class ValidationError extends Error {
  readonly exitCode = 4;
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export class NotFoundError extends Error {
  readonly exitCode = 3;
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export interface CreatePoolInput {
  resource: string;
  budget: number;
  policy: Policy;
  windowSeconds: number;
  /** Window start; defaults to now. Must be provided by the demo for determinism. */
  windowStart?: number;
}

export interface Pool {
  id: string;
  resource: string;
  budget: number;
  policy: Policy;
  windowSeconds: number;
  windowStart: number;
  createdAt: number;
}

export interface Enrollment {
  poolId: string;
  agentId: string;
  weight: number;
  priority: number;
  demand: number;
}

export interface Lease {
  id: string;
  poolId: string;
  agentId: string;
  units: number;
  createdAt: number;
  expiresAt: number;
  used: number | null;
  releasedUnits: number;
  status: "reserved" | "committed" | "released";
}

export interface WindowReport {
  granted: number;
  drawn: number;
  consumed: number;
  released: number;
  utilization: number;
}

export interface SettleResult {
  poolId: string;
  expiredReleased: string[];
  report: WindowReport;
  windowClosed: boolean;
}

export interface AgentView extends Enrollment {
  granted: number;
}

export interface LeaseView extends Lease {}

export interface PoolView {
  pool: Pool;
  agents: AgentView[];
  latestGrant: { allocations: { agentId: string; granted: number }[]; unallocated: number } | null;
  leases: LeaseView[];
  activeReserved: number;
  consumed: number;
  available: number;
  windowClosed: boolean;
}

export class QuotaBroker {
  private readonly store: QuotaStore;
  private readonly now: () => number;
  private poolMap = new Map<string, Pool>();
  private enrollments = new Map<string, Enrollment>(); // key poolId|agentId
  private grants = new Map<string, GrantRecord>(); // latest per pool
  private leases = new Map<string, Lease>();

  constructor(path: string, opts?: { now?: () => number }) {
    this.store = new QuotaStore(path);
    this.now = opts?.now ?? (() => Date.now());
    for (const { record } of this.store.all()) this.replay(record);
  }

  private replay(record: StoredRecord["record"]): void {
    switch (record.kind) {
      case "pool":
        this.poolMap.set(record.id, {
          id: record.id,
          resource: record.resource,
          budget: record.budget,
          policy: record.policy,
          windowSeconds: record.windowSeconds,
          windowStart: record.windowStart,
          createdAt: record.createdAt,
        });
        break;
      case "enroll": {
        this.enrollments.set(`${record.poolId}|${record.agentId}`, {
          poolId: record.poolId,
          agentId: record.agentId,
          weight: record.weight,
          priority: record.priority,
          demand: record.demand,
        });
        break;
      }
      case "grant":
        this.grants.set(record.poolId, record);
        break;
      case "draw":
        this.leases.set(record.id, {
          id: record.id,
          poolId: record.poolId,
          agentId: record.agentId,
          units: record.units,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          used: null,
          releasedUnits: 0,
          status: "reserved",
        });
        break;
      case "usage": {
        const lease = this.leases.get(record.leaseId);
        if (!lease) throw new Error(`journal references unknown lease ${record.leaseId}`);
        lease.used = record.used;
        lease.status = "committed";
        lease.releasedUnits = lease.units - record.used;
        break;
      }
      case "release": {
        const lease = this.leases.get(record.leaseId);
        if (!lease) throw new Error(`journal references unknown lease ${record.leaseId}`);
        lease.releasedUnits = record.units;
        lease.status = "released";
        break;
      }
      case "settle":
        break;
    }
  }

  private requirePool(poolId: string): Pool {
    const pool = this.poolMap.get(poolId);
    if (!pool) throw new NotFoundError(`pool ${poolId} not found`);
    return pool;
  }

  createPool(input: CreatePoolInput): Pool {
    const resource = input.resource;
    if (typeof resource !== "string" || resource.trim() === "") {
      throw new ValidationError("resource must be a non-empty string");
    }
    if (!Number.isInteger(input.budget) || input.budget <= 0) {
      throw new ValidationError(`budget must be a positive integer, got ${input.budget}`);
    }
    if (!isPolicy(input.policy)) {
      throw new ValidationError(`policy must be one of equal|weighted|priority, got ${input.policy}`);
    }
    if (!Number.isInteger(input.windowSeconds) || input.windowSeconds <= 0) {
      throw new ValidationError(`windowSeconds must be a positive integer, got ${input.windowSeconds}`);
    }
    const ts = this.now();
    const windowStart = input.windowStart ?? ts;
    if (!Number.isInteger(windowStart) || windowStart < 0) {
      throw new ValidationError(`windowStart must be a non-negative integer, got ${windowStart}`);
    }
    const seq = this.store.length;
    const id = deriveId("p", "pool", { resource, budget: input.budget, policy: input.policy, windowStart }, ts, seq);
    const record: PoolRecord = {
      kind: "pool",
      id,
      resource,
      budget: input.budget,
      policy: input.policy,
      windowSeconds: input.windowSeconds,
      windowStart,
      createdAt: ts,
    };
    this.store.append(record);
    this.replay(record);
    return this.poolMap.get(id) as Pool;
  }

  enroll(
    poolId: string,
    input: { agentId: string; weight?: number | undefined; priority?: number | undefined; demand?: number | undefined },
  ): Enrollment {
    this.requirePool(poolId);
    const agentId = input.agentId;
    if (typeof agentId !== "string" || agentId.trim() === "") {
      throw new ValidationError("agentId must be a non-empty string");
    }
    const weight = input.weight ?? 1;
    const priority = input.priority ?? 0;
    const demand = input.demand ?? 0;
    if (!Number.isInteger(weight) || weight < 1) {
      throw new ValidationError(`weight must be an integer >= 1, got ${weight}`);
    }
    if (!Number.isInteger(priority) || priority < 0) {
      throw new ValidationError(`priority must be a non-negative integer, got ${priority}`);
    }
    if (!Number.isInteger(demand) || demand < 0) {
      throw new ValidationError(`demand must be a non-negative integer, got ${demand}`);
    }
    const key = `${poolId}|${agentId}`;
    if (this.enrollments.has(key)) {
      throw new ValidationError(`agent ${agentId} is already enrolled in pool ${poolId}`);
    }
    const ts = this.now();
    const id = deriveId("e", "enroll", { poolId, agentId }, ts, this.store.length);
    const record: EnrollRecord = { kind: "enroll", id, poolId, agentId, weight, priority, demand, createdAt: ts };
    this.store.append(record);
    this.replay(record);
    return this.enrollments.get(key) as Enrollment;
  }

  grant(poolId: string): { allocations: { agentId: string; granted: number }[]; unallocated: number } {
    const pool = this.requirePool(poolId);
    const enrolled = [...this.enrollments.values()].filter((e) => e.poolId === poolId);
    if (enrolled.length === 0) {
      throw new ValidationError(`pool ${poolId} has no enrolled agents to allocate to`);
    }
    const result: AllocationResult = allocate(
      pool.budget,
      enrolled.map((e) => ({ agentId: e.agentId, demand: e.demand, weight: e.weight, priority: e.priority })),
      pool.policy,
    );
    const ts = this.now();
    const id = deriveId("g", "grant", { poolId, allocations: result.allocations }, ts, this.store.length);
    const record: GrantRecord = {
      kind: "grant",
      id,
      poolId,
      allocations: result.allocations,
      unallocated: result.unallocated,
      createdAt: ts,
    };
    this.store.append(record);
    this.replay(record);
    return { allocations: result.allocations, unallocated: result.unallocated };
  }

  draw(poolId: string, input: { agentId: string; units: number; ttlSeconds: number }): Lease {
    const pool = this.requirePool(poolId);
    const { agentId, units, ttlSeconds } = input;
    if (!Number.isInteger(units) || units <= 0) {
      throw new ValidationError(`units must be a positive integer, got ${units}`);
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new ValidationError(`ttlSeconds must be a positive integer, got ${ttlSeconds}`);
    }
    const enrollment = this.enrollments.get(`${poolId}|${agentId}`);
    if (!enrollment) throw new NotFoundError(`agent ${agentId} is not enrolled in pool ${poolId}`);
    const grant = this.grants.get(poolId);
    if (!grant) throw new ValidationError(`pool ${poolId} has no grant yet — call grant before drawing`);
    const grantedForAgent = grant.allocations.find((a) => a.agentId === agentId)?.granted ?? 0;
    const reserved = [...this.leases.values()]
      .filter((l) => l.poolId === poolId && l.agentId === agentId && l.status === "reserved")
      .reduce((sum, l) => sum + l.units, 0);
    if (reserved + units > grantedForAgent) {
      throw new ValidationError(
        `quota exceeded for agent ${agentId}: requested ${units}, granted ${grantedForAgent}, already reserved ${reserved}`,
      );
    }
    const ts = this.now();
    const id = deriveId("l", "draw", { poolId, agentId, units }, ts, this.store.length);
    const record: DrawRecord = {
      kind: "draw",
      id,
      poolId,
      agentId,
      units,
      createdAt: ts,
      expiresAt: ts + ttlSeconds * 1000,
    };
    this.store.append(record);
    this.replay(record);
    return this.leases.get(id) as Lease;
  }

  private requireLease(leaseId: string): Lease {
    const lease = this.leases.get(leaseId);
    if (!lease) throw new NotFoundError(`lease ${leaseId} not found`);
    return lease;
  }

  usage(leaseId: string, input: { used: number }): { lease: Lease; released: number } {
    const lease = this.requireLease(leaseId);
    const { used } = input;
    if (!Number.isInteger(used) || used < 0) {
      throw new ValidationError(`used must be a non-negative integer, got ${used}`);
    }
    if (lease.status === "committed") throw new ValidationError(`lease ${leaseId} already reported usage`);
    if (lease.status === "released") throw new ValidationError(`lease ${leaseId} was released; usage can no longer be reported`);
    if (used > lease.units) {
      throw new ValidationError(`used ${used} exceeds reserved ${lease.units} on lease ${leaseId}`);
    }
    const ts = this.now();
    const id = deriveId("u", "usage", { leaseId, used }, ts, this.store.length);
    const record: UsageRecord = { kind: "usage", id, leaseId, used, createdAt: ts };
    this.store.append(record);
    this.replay(record);
    const updated = this.leases.get(leaseId) as Lease;
    return { lease: updated, released: updated.releasedUnits };
  }

  release(leaseId: string): { released: number } {
    const lease = this.requireLease(leaseId);
    if (lease.status === "released") throw new ValidationError(`lease ${leaseId} was already released`);
    if (lease.status === "committed") {
      throw new ValidationError(`lease ${leaseId} already reported usage; nothing left to release`);
    }
    const ts = this.now();
    const id = deriveId("r", "release", { leaseId, units: lease.units }, ts, this.store.length);
    const record: ReleaseRecord = { kind: "release", id, leaseId, units: lease.units, createdAt: ts };
    this.store.append(record);
    this.replay(record);
    return { released: lease.units };
  }

  settle(poolId: string): SettleResult {
    const pool = this.requirePool(poolId);
    const ts = this.now();
    const expiredReleased: string[] = [];
    for (const lease of [...this.leases.values()]) {
      if (lease.poolId !== poolId) continue;
      if (lease.status === "reserved" && lease.expiresAt <= ts) {
        const id = deriveId("r", "release", { leaseId: lease.id, units: lease.units }, ts, this.store.length);
        const record: ReleaseRecord = { kind: "release", id, leaseId: lease.id, units: lease.units, createdAt: ts };
        this.store.append(record);
        this.replay(record);
        expiredReleased.push(lease.id);
      }
    }
    const grant = this.grants.get(poolId);
    const granted = grant ? grant.allocations.reduce((sum, a) => sum + a.granted, 0) : 0;
    const drawn = [...this.leases.values()]
      .filter((l) => l.poolId === poolId)
      .reduce((sum, l) => sum + l.units, 0);
    const consumed = [...this.leases.values()]
      .filter((l) => l.poolId === poolId && l.used !== null)
      .reduce((sum, l) => sum + (l.used as number), 0);
    // Units returned: explicit releases, settle-expired leases (release
    // records), and the unspent remainder of committed leases.
    const released =
      [...this.store.all()]
        .filter((s) => s.record.kind === "release")
        .map((s) => s.record as ReleaseRecord)
        .filter((r) => this.leases.get(r.leaseId)?.poolId === poolId)
        .reduce((sum, r) => sum + r.units, 0) +
      [...this.leases.values()]
        .filter((l) => l.poolId === poolId && l.status === "committed")
        .reduce((sum, l) => sum + (l.units - (l.used ?? 0)), 0);
    const report: WindowReport = {
      granted,
      drawn,
      consumed,
      released,
      utilization: granted > 0 ? Math.round((consumed / granted) * 100) : 0,
    };
    const windowClosed = pool.windowStart + pool.windowSeconds * 1000 <= ts;
    const id = deriveId("s", "settle", { poolId, expiredReleased }, ts, this.store.length);
    const record: SettleRecord = { kind: "settle", id, poolId, expiredReleased, report, createdAt: ts };
    this.store.append(record);
    return { poolId, expiredReleased, report, windowClosed };
  }

  pool(poolId: string): PoolView {
    const pool = this.requirePool(poolId);
    const grant = this.grants.get(poolId) ?? null;
    const agents: AgentView[] = [...this.enrollments.values()]
      .filter((e) => e.poolId === poolId)
      .sort((a, b) => (a.agentId < b.agentId ? -1 : 1))
      .map((e) => ({
        ...e,
        granted: grant?.allocations.find((a) => a.agentId === e.agentId)?.granted ?? 0,
      }));
    const leases = [...this.leases.values()]
      .filter((l) => l.poolId === poolId)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((l) => ({ ...l }));
    const activeReserved = leases.filter((l) => l.status === "reserved").reduce((sum, l) => sum + l.units, 0);
    const consumed = leases.filter((l) => l.used !== null).reduce((sum, l) => sum + (l.used as number), 0);
    const grantedTotal = grant ? grant.allocations.reduce((sum, a) => sum + a.granted, 0) : 0;
    return {
      pool,
      agents,
      latestGrant: grant ? { allocations: grant.allocations, unallocated: grant.unallocated } : null,
      leases,
      activeReserved,
      consumed,
      available: Math.max(0, grantedTotal - activeReserved - consumed),
      windowClosed: pool.windowStart + pool.windowSeconds * 1000 <= this.now(),
    };
  }

  pools(): Pool[] {
    return [...this.poolMap.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  verify(): { ok: true; records: number } | { ok: false; error: string } {
    return QuotaStore.verify(this.store.path);
  }
}


