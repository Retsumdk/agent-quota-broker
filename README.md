# agent-quota-broker

Fair-share quota brokering for agent fleets: split a shared budget across competing agents with provable allocation math, time-limited leases, and a tamper-evident journal.

[![CI](https://github.com/Retsumdk/agent-quota-broker/actions/workflows/ci.yml/badge.svg)](https://github.com/Retsumdk/agent-quota-broker/actions/workflows/ci.yml)

## The problem

When several autonomous agents share one budget — LLM tokens, API calls, execution credits — the naive approaches all fail in production:

- **First-come-first-served** lets the loudest agent starve the rest. One agent in a retry loop drains the pool for everyone.
- **Static per-agent caps** waste budget: an agent that is idle today still holds its allocation while a busy agent throttles.
- **Ad-hoc counters in process memory** lose everything on restart, cannot be audited, and cannot answer the question that matters after an incident: *who consumed what, and was it authorized?*

What is needed is a broker: agents reserve budget under leases, actually-consumed amounts are reconciled against reservations, unused reservations flow back to the pool, and every state change lands in a journal you can verify byte-for-byte later.

## What this does

`agent-quota-broker` is a zero-dependency TypeScript package + CLI + HTTP service that implements exactly that:

1. **Policies with real semantics.** `equal`, `weighted` (weight-proportional max-min fairness), and `priority` (tiered fill). The fair-share allocator is pure, integer-preserving, and order-independent: allocation is computed against the *pass-start* remaining budget so results never depend on iteration order, dust (units too small for any proportional share) is handed out one at a time in deterministic agentId order, and unmet demand from small agents flows back to the pool instead of being stranded.
2. **Leases, not debits.** An agent draws N units under a time-limited lease. While the lease is live the units are reserved; when the agent reports usage, only the consumed units burn and the remainder returns to the pool. Leases that expire without reported usage are swept by `settle` — no agent can squat on reserved budget by forgetting to report.
3. **A hash-chained journal.** Every mutation — pool creation, enrollment, grants, draws, usage, releases, settles — is an append-only JSONL record with a SHA-256 chain (each record's hash covers the previous hash). Reopen a journal in a new process and the append head is repositioned at the last record, so cross-process writes extend the chain instead of forking it. `aqb verify` proves the file was never tampered with.
4. **Three entry points over one engine.** A CLI for humans and scripts, a library for embedding, and a zero-dependency HTTP API for remote agents — all reading the same journal.

## How it works

```
create pool ──> enroll agents ──> grant ──> draw (lease) ──> usage ──> settle
     │               │              │            │              │          │
  budget,         weight,       policy math   reserve N      commit      expire idle
  policy,         priority,     recorded as   units with     used units, leases,
  window          demand        a grant       an expiry      release     report the
                                              (ttl)          the rest    window
```

- **Allocation** (`src/alloc.ts`) — pure functions. Weighted max-min fairness: each pass gives every unsatisfied agent `floor(remaining × weight / Σ activeWeights)` clamped by remaining demand; satisfied agents leave the active set and their excess recirculates. `priority` fills highest tier first and does *not* redistribute unused demand (that is the point of a priority policy).
- **Engine** (`src/engine.ts`) — enforces the invariants: agents must be enrolled before grant, granted before draw, and cannot reserve beyond their grant; usage cannot exceed the reservation; leases commit or release exactly once. All state replays from the journal, so the engine is restart-safe by construction.
- **Journal** (`src/store.ts`) — strict per-kind shape guards, `file:line` error locations, duplicate-id rejection, and a `verify()` that re-hashes the whole chain.
- **Server** (`src/server.ts`) — reads are open; every write requires a bearer token (`AQB_TOKEN`). With no token set, the server serves reads in a degraded mode and rejects writes with 503 rather than running open.

## Getting started

**Install from GitHub** (prepare script builds `dist/` on install):

```bash
npm install github:Retsumdk/agent-quota-broker
# bun: git deps don't run lifecycle scripts by default, so:
bun add github:Retsumdk/agent-quota-broker && bun pm trust agent-quota-broker
```

Or clone and run:

```bash
git clone https://github.com/Retsumdk/agent-quota-broker.git
cd agent-quota-broker && bun install
bun test            # 29 tests
bun src/cli-main.ts demo
```

Requires Node >= 18 or Bun >= 1.0. No runtime dependencies.

## CLI

```
$ aqb --help
aqb — fair quota broker for agent budgets

Usage:
  aqb [global flags] <command> [operands] [flags]

Global flags:
  -f, --file <path>      Journal file (default: $AQB_FILE or ./aqb.jsonl)

Commands:
  pool    --resource <name> --budget <n> --policy <equal|weighted|priority> --window <seconds>
  enroll  <poolId> --agent <id> [--weight <n>] [--priority <n>] [--demand <n>]
  grant   <poolId>
  draw    <poolId> --agent <id> --units <n> [--ttl <seconds>]
  usage   <leaseId> --used <n>
  release <leaseId>
  settle  <poolId>
  show    <poolId>
  verify
  demo
  serve   [--port <n>]

Exit codes: 0 ok | 2 usage | 3 not found | 4 validation | 5 journal corrupt
```

A real session, each command a separate process against the same journal (`atlas` weight 3, `bolt` weight 1, `clip` priority 5 with a small demand):

```
$ aqb pool --resource llm-tokens --budget 500 --policy weighted --window 3600
pool p_db1ff0e9e459a6
  resource llm-tokens | budget 500 | policy weighted | window 3600s

$ aqb enroll p_db1ff0e9e459a6 --agent atlas --weight 3 --demand 400
enrolled atlas in p_db1ff0e9e459a6 (weight 3, priority 0, demand 400)

$ aqb enroll p_db1ff0e9e459a6 --agent bolt --demand 400
enrolled bolt in p_db1ff0e9e459a6 (weight 1, priority 0, demand 400)

$ aqb enroll p_db1ff0e9e459a6 --agent clip --priority 5 --demand 50
enrolled clip in p_db1ff0e9e459a6 (weight 1, priority 5, demand 50)

$ aqb grant p_db1ff0e9e459a6
grant p_db1ff0e9e459a6 (policy applied, unallocated 0)
  atlas: 338
  bolt: 112
  clip: 50

$ aqb draw p_db1ff0e9e459a6 --agent atlas --units 300 --ttl 600
lease l_a5154b233902d3
  agent atlas | reserved 300 | expires 2026-01-01T00:05:05.000Z

$ aqb usage l_a5154b233902d3 --used 280
lease l_a5154b233902d3 committed: used 280, released 20

$ aqb show p_db1ff0e9e459a6
pool p_db1ff0e9e459a6 | llm-tokens | budget 500 | policy weighted | window 3600s
  atlas: granted 338 / demand 400 (weight 3, priority 0)
  bolt: granted 112 / demand 400 (weight 1, priority 0)
  clip: granted 50 / demand 50 (weight 1, priority 5)
  lease l_a5154b233902d3: atlas reserved 300, used 280, committed
  lease l_2655f19c49b1c9: bolt reserved 100, used -, reserved
  lease l_ab21b58a371422: clip reserved 50, used -, released
  available 120 | active reserved 100 | consumed 280
```

Note the allocation math: atlas (weight 3) and bolt (weight 1) would split 375/125 proportionally, but clip's satisfied demand of 50 recirculates 50 units back to them — final 338/112/50, not 375/125/0. That is max-min fairness doing its job.

Guardrails behave exactly as documented, with exit code 4:

```
$ aqb draw p_db1ff0e9e459a6 --agent bolt --units 999 --ttl 60
quota exceeded for agent bolt: requested 999, granted 112, already reserved 100   # exit 4
```

## Library

```ts
import { QuotaBroker, allocate } from "agent-quota-broker";

const broker = new QuotaBroker("./ledger.jsonl");
const pool = broker.createPool({ resource: "llm-tokens", budget: 800, policy: "weighted", windowSeconds: 3600 });
broker.enroll(pool.id, { agentId: "scout", weight: 1, demand: 300 });
broker.enroll(pool.id, { agentId: "writer", weight: 2, demand: 500 });
const grant = broker.grant(pool.id);
// grant.allocations -> scout=300, writer=500 (weight 2 absorbs the slack)

const lease = broker.draw(pool.id, { agentId: "scout", units: 200, ttlSeconds: 300 });
const { released } = broker.usage(lease.id, { used: 170 }); // 30 units flow back

// Allocation is also available as a pure function:
allocate(100, [{ agentId: "a", demand: 80, weight: 1, priority: 0 },
               { agentId: "b", demand: 30, weight: 1, priority: 0 }], "equal");
// -> a=70, b=30 (b's shortfall recirculates to a)
```

Works under Bun and Node (ESM). The package is verified installable from this repo via `npm install github:Retsumdk/agent-quota-broker` in CI.

## HTTP API

```
aqb serve --port 8917        # set AQB_TOKEN to enable writes
```

| Method | Path            | Auth | Purpose                                   |
|--------|-----------------|------|-------------------------------------------|
| GET    | `/health`       | open | liveness + degraded flag                   |
| GET    | `/pools`        | open | all pools                                  |
| GET    | `/pools/:id`    | open | full pool view (agents, grants, leases)    |
| GET    | `/verify`       | open | journal chain verification                 |
| POST   | `/pools`        | token| create pool (`resource`,`budget`,`policy`,`windowSeconds`) |
| POST   | `/pools/:id/enroll`   | token | enroll agent (`agentId`,`weight?`,`priority?`,`demand?`) |
| POST   | `/pools/:id/grant`    | token | run the policy for the window   |
| POST   | `/pools/:id/draw`     | token | open a lease (`agentId`,`units`,`ttlSeconds?`) |
| POST   | `/leases/:id/usage`   | token | commit consumption (`used`)     |
| POST   | `/leases/:id/release` | token | return the reservation          |
| POST   | `/pools/:id/settle`   | token | sweep expired leases + report   |

```bash
export AQB_TOKEN=opensesame
curl -s localhost:8917/health
# {"status": "ok", "service": "agent-quota-broker", "pools": 1}

curl -s -X POST localhost:8917/pools/$POOL/grant \
  -H "authorization: Bearer $AQB_TOKEN" -d '{}'
# {"grant": {"allocations": [{"agentId": "atlas", "granted": 338}, ...], "unallocated": 0}}
```

Writes without a token are rejected with 401 (or 503 while `AQB_TOKEN` is unset, so a misconfigured deployment fails loudly instead of running open).

## Demo

`aqb demo` runs the full lifecycle against a fixed clock and prints byte-stable output — the test suite diffs it against `src/demo-output.txt`:

```
=== agent-quota-broker demo ===

[1] created pool p_88ec14433c6d13
    resource llm-tokens | budget 1000 | policy weighted | window 3600s
[2] enrolled alpha (weight 2, demand 600), beta (weight 1, demand 600), gamma (weight 1, demand 100)
[3] grant (weighted fair-share):
    alpha: 600
    beta: 300
    gamma: 100
    unallocated 0
[4] drew leases:
    l_6631e184654bf0: alpha reserved 400, expires 2026-01-01T00:10:04.000Z
    l_07c40675ae641d: beta reserved 300, expires 2026-01-01T00:10:05.000Z
    l_a6f9675c035d1b: gamma reserved 50, expires 2026-01-01T00:01:06.000Z (short ttl)
[5] committed usage:
    l_6631e184654bf0: used 380, released 20
    l_07c40675ae641d: used 250, released 50
[6] settle after window end:
    expired idle leases released: l_a6f9675c035d1b (l_a6f9675c035d1b)
    granted 1000 | drawn 750 | consumed 630 | released 120 | utilization 63%
[7] same agents, different policies (in-memory comparison):
    equal    -> alpha 450, beta 450, gamma 100 (unallocated 0)
    weighted -> alpha 600, beta 300, gamma 100 (unallocated 0)
    priority -> alpha 600, beta 400, gamma 0 (unallocated 0)
[8] journal verified: 12 records, hash chain intact

done.
```

Gamma's lease expired unused, so settle released its 50 units — utilization is computed against *committed* consumption (630/1000), not reservations.

## Journal integrity

The journal is the source of truth, so the store defends it: strict per-record shape guards, duplicate-id rejection, and a SHA-256 chain where every record covers the previous hash. Flip one byte and every subsequent read refuses:

```
$ aqb verify
journal corrupt: ./aqb.jsonl:3: hash mismatch (record tampered or reordered)   # exit 5
```

Reopening the journal in a new process repositions the append head at the last record, so a fleet of independent CLI invocations (or server restarts) all extend one chain — verified by a cross-process test.

## Scope

Honest about what this is not:

- **Single-writer.** The journal assumes one writer per file (the CLI process model). It is not a multi-node replicated broker.
- **No persistence beyond the journal.** No TLS, no rate limiting, no pagination on the HTTP server — put it behind your own edge if it faces the internet.
- **Policy-level fairness, not runtime enforcement.** The broker gates *reservations*; if an agent's underlying provider enforces its own limits, that is outside the journal.
- **Whole-window grants.** A grant covers the current window; re-granting replaces the allocation snapshot. Rolling multi-window accounting is future work.

## License

MIT — see [LICENSE](LICENSE).
