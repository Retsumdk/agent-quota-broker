/**
 * Deterministic budget allocation across competing agents.
 *
 * Two families:
 *  fair-share (max-min fairness, optionally weight-proportional)
 *  - priority (fill highest priority tier first)
 *
 * All functions are pure, integer-preserving, and deterministic: given the
 * same inputs they always return the same allocation, with ties broken by
 * agentId (ascending). Budget is never oversubscribed and never fractional.
 */

export interface Demand {
  agentId: string;
  /** Maximum units this agent can use. 0 means "no allocation wanted". */
  demand: number;
  /** Relative share weight (>= 1). Only meaningful under "weighted"/"equal" ordering. */
  weight: number;
  /** Higher fills first under "priority". */
  priority: number;
}

export interface Allocation {
  agentId: string;
  granted: number;
}

export interface AllocationResult {
  allocations: Allocation[];
  /** Budget that stayed in the pool because total demand was below it. */
  unallocated: number;
}

export type Policy = "equal" | "weighted" | "priority";

const POLICIES: readonly Policy[] = ["equal", "weighted", "priority"];

export function isPolicy(value: string): value is Policy {
  return (POLICIES as readonly string[]).includes(value);
}

function sortedByAgent(demands: Demand[]): Demand[] {
  return [...demands].sort((a, b) => (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
}

/**
 * Weighted max-min fairness.
 *
 * Pass 1..n: every still-unsatisfied agent receives floor(remaining * weight /
 * totalActiveWeight), clamped by its remaining demand; satisfied agents leave
 * the active set and their "excess" stays in the pool for the next pass. When
 * the proportional floor rounds to zero for everyone (dust), units are handed
 * out one at a time in agentId order so progress is always made. Terminates:
 * every pass either reduces `remaining` or empties the active set.
 */
export function allocateFairShare(budget: number, demands: Demand[]): AllocationResult {
  if (!Number.isInteger(budget) || budget < 0) {
    throw new Error(`budget must be a non-negative integer, got ${budget}`);
  }
  const ordered = sortedByAgent(demands);
  const alloc = new Map<string, number>();
  for (const d of ordered) {
    if (!Number.isInteger(d.demand) || d.demand < 0) {
      throw new Error(`demand for ${d.agentId} must be a non-negative integer, got ${d.demand}`);
    }
    if (!Number.isInteger(d.weight) || d.weight < 1) {
      throw new Error(`weight for ${d.agentId} must be an integer >= 1, got ${d.weight}`);
    }
    alloc.set(d.agentId, 0);
  }

  let remaining = Math.min(
    budget,
    ordered.reduce((sum, d) => sum + d.demand, 0),
  );
  let active = ordered.filter((d) => d.demand > 0);

  while (remaining > 0 && active.length > 0) {
    const totalWeight = active.reduce((sum, d) => sum + d.weight, 0);
    // Every agent's share in a pass is computed against the SAME remaining
    // budget (the value at the start of the pass). Decrementing as we go would
    // make the allocation depend on agentId iteration order.
    const passRemaining = remaining;
    let progressed = false;
    let givenThisPass = 0;
    const stillActive: Demand[] = [];
    for (const d of active) {
      const current = alloc.get(d.agentId) ?? 0;
      const want = d.demand - current;
      const give = Math.min(want, Math.floor((passRemaining * d.weight) / totalWeight));
      if (give > 0) progressed = true;
      alloc.set(d.agentId, current + give);
      givenThisPass += give;
      if (d.demand - (current + give) > 0) stillActive.push(d);
    }
    remaining -= givenThisPass;
    if (!progressed && remaining > 0) {
      // Dust: proportional shares all floor to zero. Hand out single units in
      // deterministic order until the dust is gone or nobody wants more.
      for (const d of stillActive) {
        if (remaining === 0) break;
        const current = alloc.get(d.agentId) ?? 0;
        const give = Math.min(d.demand - current, 1);
        if (give > 0) {
          alloc.set(d.agentId, current + give);
          remaining -= give;
        }
      }
    }
    active = stillActive.filter((d) => d.demand - (alloc.get(d.agentId) ?? 0) > 0);
  }

  const allocations: Allocation[] = ordered.map((d) => ({
    agentId: d.agentId,
    granted: alloc.get(d.agentId) ?? 0,
  }));
  const grantedTotal = allocations.reduce((sum, a) => sum + a.granted, 0);
  return { allocations, unallocated: budget - grantedTotal };
}

/**
 * Priority fill: sort by priority descending (ties broken by agentId
 * ascending), then satisfy demands in that order until the budget runs out.
 * A high-priority agent's unused demand is NOT redistributed.
 */
export function allocatePriority(budget: number, demands: Demand[]): AllocationResult {
  if (!Number.isInteger(budget) || budget < 0) {
    throw new Error(`budget must be a non-negative integer, got ${budget}`);
  }
  const ordered = [...demands].sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0;
  });
  let remaining = budget;
  const allocations: Allocation[] = [];
  for (const d of ordered) {
    if (!Number.isInteger(d.demand) || d.demand < 0) {
      throw new Error(`demand for ${d.agentId} must be a non-negative integer, got ${d.demand}`);
    }
    if (!Number.isInteger(d.priority) || d.priority < 0) {
      throw new Error(`priority for ${d.agentId} must be a non-negative integer, got ${d.priority}`);
    }
    const give = Math.min(d.demand, remaining);
    allocations.push({ agentId: d.agentId, granted: give });
    remaining -= give;
  }
  return { allocations, unallocated: remaining };
}

/** Dispatch on policy. "equal" is fair-share with every weight forced to 1. */
export function allocate(budget: number, demands: Demand[], policy: Policy): AllocationResult {
  if (policy === "priority") return allocatePriority(budget, demands);
  const effective =
    policy === "equal" ? demands.map((d) => ({ ...d, weight: 1 as const })) : demands;
  return allocateFairShare(budget, effective);
}
