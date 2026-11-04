/**
 * agent-quota-broker — fair quota broker for distributing model tokens, API
 * calls, and execution budgets across competing agents.
 */

export {
  allocate,
  allocateFairShare,
  allocatePriority,
  isPolicy,
  type Policy,
  type Demand,
  type Allocation,
  type AllocationResult,
} from "./alloc.js";
export {
  QuotaStore,
  StoreError,
  GENESIS,
  type PoolPolicy,
  type PoolRecord,
  type EnrollRecord,
  type GrantRecord,
  type DrawRecord,
  type UsageRecord,
  type ReleaseRecord,
  type SettleRecord,
  type SettleReport,
  type QuotaRecord,
  type StoredRecord,
} from "./store.js";
export {
  QuotaBroker,
  NotFoundError,
  ValidationError,
  type CreatePoolInput,
  type Pool,
  type Enrollment,
  type Lease,
  type WindowReport,
  type SettleResult,
  type AgentView,
  type LeaseView,
  type PoolView,
} from "./engine.js";
export { deriveId, type IdPrefix } from "./ids.js";
export { startServer, type ServerOptions } from "./server.js";
export {
  EXIT_OK,
  EXIT_USAGE,
  EXIT_NOT_FOUND,
  EXIT_VALIDATION,
  EXIT_STORE,
  USAGE,
  COMMAND_FLAGS,
  COMMANDS,
  parseArgs,
  runCommand,
  exitCodeFor,
  type CliIo,
  type ParsedArgs,
} from "./cli.js";
export { runDemo, type DemoOptions } from "./demo.js";
