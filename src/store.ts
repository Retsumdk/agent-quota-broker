/**
 * Append-only JSONL journal with a SHA-256 hash chain.
 *
 * Every line is `{ seq, prevHash, hash, record }`. The hash covers
 * `seq|prevHash|canonicalJSON(record)`. The first record links to GENESIS;
 * reopening a journal repositions the append head at the last record's hash so
 * writes from a new process extend the chain instead of forking it.
 *
 * All validation failures carry `file:line` so a corrupted journal can be
 * triaged without opening the file.
 */

import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "fs";

export const GENESIS = "0".repeat(64);

export type PoolPolicy = "equal" | "weighted" | "priority";

export interface PoolRecord {
  kind: "pool";
  id: string;
  resource: string;
  budget: number;
  policy: PoolPolicy;
  windowSeconds: number;
  windowStart: number;
  createdAt: number;
}

export interface EnrollRecord {
  kind: "enroll";
  id: string;
  poolId: string;
  agentId: string;
  weight: number;
  priority: number;
  demand: number;
  createdAt: number;
}

export interface AllocationRecord {
  agentId: string;
  granted: number;
}

export interface GrantRecord {
  kind: "grant";
  id: string;
  poolId: string;
  allocations: AllocationRecord[];
  unallocated: number;
  createdAt: number;
}

export interface DrawRecord {
  kind: "draw";
  id: string;
  poolId: string;
  agentId: string;
  units: number;
  createdAt: number;
  expiresAt: number;
}

export interface UsageRecord {
  kind: "usage";
  id: string;
  leaseId: string;
  used: number;
  createdAt: number;
}

export interface ReleaseRecord {
  kind: "release";
  id: string;
  leaseId: string;
  units: number;
  createdAt: number;
}

export interface SettleReport {
  granted: number;
  drawn: number;
  consumed: number;
  released: number;
  utilization: number;
}

export interface SettleRecord {
  kind: "settle";
  id: string;
  poolId: string;
  expiredReleased: string[];
  report: SettleReport;
  createdAt: number;
}

export type QuotaRecord =
  | PoolRecord
  | EnrollRecord
  | GrantRecord
  | DrawRecord
  | UsageRecord
  | ReleaseRecord
  | SettleRecord;

export interface StoredRecord {
  seq: number;
  prevHash: string;
  hash: string;
  record: QuotaRecord;
}

export class StoreError extends Error {
  readonly exitCode = 5;
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

const RECORD_KEYS: Record<QuotaRecord["kind"], string[]> = {
  pool: ["id", "resource", "budget", "policy", "windowSeconds", "windowStart", "createdAt"],
  enroll: ["id", "poolId", "agentId", "weight", "priority", "demand", "createdAt"],
  grant: ["id", "poolId", "allocations", "unallocated", "createdAt"],
  draw: ["id", "poolId", "agentId", "units", "createdAt", "expiresAt"],
  usage: ["id", "leaseId", "used", "createdAt"],
  release: ["id", "leaseId", "units", "createdAt"],
  settle: ["id", "poolId", "expiredReleased", "report", "createdAt"],
};

const POLICIES: readonly string[] = ["equal", "weighted", "priority"];

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

function assertRecordShape(record: unknown, file: string, line: number): QuotaRecord {
  if (!isRecordObject(record)) throw new StoreError(`${file}:${line}: record is not an object`);
  const kind = record["kind"];
  if (typeof kind !== "string" || !(kind in RECORD_KEYS)) {
    throw new StoreError(`${file}:${line}: unknown record kind ${JSON.stringify(kind)}`);
  }
  const expected = RECORD_KEYS[kind as QuotaRecord["kind"]];
  const keys = Object.keys(record).filter((k) => k !== "kind");
  if (keys.length !== expected.length || !expected.every((k) => keys.includes(k))) {
    throw new StoreError(`${file}:${line}: ${kind} record shape mismatch`);
  }
  const fail = (why: string): never => {
    throw new StoreError(`${file}:${line}: ${kind} record ${why}`);
  };
  for (const key of keys) {
    const value = record[key];
    if (key === "id" || key === "resource" || key === "poolId" || key === "agentId" || key === "leaseId") {
      if (!isNonEmptyString(value)) fail(`${key} must be a non-empty string`);
    } else if (key === "allocations") {
      if (!Array.isArray(value)) fail("allocations must be an array");
      for (const entry of value as unknown[]) {
        if (
          !isRecordObject(entry) ||
          Object.keys(entry).length !== 2 ||
          !isNonEmptyString(entry["agentId"]) ||
          !isInt(entry["granted"]) ||
          (entry["granted"] as number) < 0
        ) {
          fail("allocation entries must be {agentId, granted >= 0}");
        }
      }
    } else if (key === "expiredReleased") {
      if (!Array.isArray(value) || !value.every((v) => isNonEmptyString(v))) {
        fail("expiredReleased must be an array of lease ids");
      }
    } else if (key === "report") {
      if (!isRecordObject(value)) fail("report must be an object");
      const report = value as Record<string, unknown>;
      const reportKeys = ["granted", "drawn", "consumed", "released", "utilization"];
      if (
        Object.keys(report).length !== reportKeys.length ||
        !reportKeys.every((k) => isInt(report[k]))
      ) {
        fail("report must be {granted, drawn, consumed, released, utilization} integers");
      }
    } else if (key === "policy") {
      if (typeof value !== "string" || !POLICIES.includes(value)) {
        fail(`policy must be one of ${POLICIES.join("|")}`);
      }
    } else if (key === "units" || key === "used") {
      if (!isInt(value) || (value as number) <= 0) fail(`${key} must be a positive integer`);
    } else if (key === "weight" || key === "priority" || key === "demand" || key === "unallocated") {
      if (!isInt(value) || (value as number) < 0) fail(`${key} must be a non-negative integer`);
    } else if (key === "budget" || key === "windowSeconds") {
      if (!isInt(value) || (value as number) <= 0) fail(`${key} must be a positive integer`);
    } else {
      if (!isInt(value) || (value as number) < 0) fail(`${key} must be a non-negative integer`);
    }
  }
  return record as unknown as QuotaRecord;
}

/** Canonical key order per kind so append-time and load-time hashes agree. */
function canonicalize(record: QuotaRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: record.kind };
  for (const key of RECORD_KEYS[record.kind]) out[key] = (record as unknown as Record<string, unknown>)[key];
  return out;
}

function digest(seq: number, prevHash: string, record: QuotaRecord): string {
  return createHash("sha256")
    .update(`${seq}|${prevHash}|${JSON.stringify(canonicalize(record))}`)
    .digest("hex");
}

export class QuotaStore {
  private readonly filePath: string;
  private records: StoredRecord[] = [];
  private seenIds = new Set<string>();
  private head: string = GENESIS;

  constructor(path: string) {
    this.filePath = path;
    this.load();
  }

  get path(): string {
    return this.filePath;
  }

  get length(): number {
    return this.records.length;
  }

  /** Loads an existing journal (if any) and repositions the append head. */
  private load(): void {
    this.records = [];
    this.seenIds = new Set();
    this.head = GENESIS;
    if (!existsSync(this.filePath)) return;
    const lines = readFileSync(this.filePath, "utf-8").split("\n");
    let seq = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]?.trim() ?? "";
      if (line === "") continue;
      const lineNo = i + 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new StoreError(`${this.filePath}:${lineNo}: invalid JSON`);
      }
      if (!isRecordObject(parsed)) throw new StoreError(`${this.filePath}:${lineNo}: line is not an object`);
      const { seq: rawSeq, prevHash, hash, record } = parsed as Record<string, unknown>;
      if (rawSeq !== seq) throw new StoreError(`${this.filePath}:${lineNo}: expected seq ${seq}, got ${JSON.stringify(rawSeq)}`);
      if (prevHash !== this.head) throw new StoreError(`${this.filePath}:${lineNo}: hash chain broken (prevHash does not link)`);
      const checked = assertRecordShape(record, this.filePath, lineNo);
      const expectedHash = digest(seq, this.head, checked);
      if (hash !== expectedHash) {
        throw new StoreError(`${this.filePath}:${lineNo}: hash mismatch (record tampered or reordered)`);
      }
      if (this.seenIds.has(checked.id)) {
        throw new StoreError(`${this.filePath}:${lineNo}: duplicate record id ${checked.id}`);
      }
      this.seenIds.add(checked.id);
      this.head = expectedHash;
      this.records.push({ seq, prevHash, hash: expectedHash, record: checked });
      seq++;
    }
  }

  append(record: QuotaRecord): StoredRecord {
    if (this.seenIds.has(record.id)) {
      throw new StoreError(`duplicate record id ${record.id}`);
    }
    const seq = this.records.length;
    const prevHash = this.head;
    const hash = digest(seq, prevHash, record);
    const stored: StoredRecord = { seq, prevHash, hash, record };
    const line = JSON.stringify(stored);
    if (!existsSync(this.filePath)) {
      writeFileSync(this.filePath, `${line}\n`, "utf-8");
    } else {
      appendFileSync(this.filePath, `${line}\n`, "utf-8");
    }
    this.seenIds.add(record.id);
    this.head = hash;
    this.records.push(stored);
    return stored;
  }

  all(): readonly StoredRecord[] {
    return this.records;
  }

  static verify(path: string): { ok: true; records: number } | { ok: false; error: string } {
    try {
      const probe = new QuotaStore(path);
      return { ok: true, records: probe.length };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
