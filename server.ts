// Backend for the oh-my-bb plugin.
//
// One per-thread switch, three enforcement layers:
//
//   1. `bb.agents.configure` injects the orchestrator contract and selects the
//      `orchestrator_delegate` tool for threads that are orchestrating. This is
//      the layer that actually changes what the agent does.
//   2. The `message.dispatch` hook keeps the thread-metadata mirror in step
//      with this plugin's own authoritative state before every turn starts, and
//      applies the "new threads start as orchestrators" default. The mirror is
//      what layer 1 can read synchronously; the KV store is what the agent
//      cannot forge.
//   3. A watchdog reads the timeline of orchestrator threads, classifies each
//      new work row; in `guard`/`block` it records violations, stops the
//      turn and sends a corrective nudge.
//
// BB gives plugins no pre-tool-call veto, so layer 3 is detect-and-intervene
// rather than prevent-at-source. That limitation is documented in README.md.
import {
  PluginCliError,
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { childMessageQueue, CHILD_BATCH_WAIT_REASON } from "./child-message-queue";
import {
  CONTRACT_PRESETS,
  DEFAULT_ENFORCEMENT,
  DELEGATE_TOOL,
  ENFORCEMENT_LEVELS,
  MAX_FALLBACKS,
  MODEL_ROTATION_MODES,
  ORCHESTRATOR_SUBAGENT_POLICIES,
  PINNED_DELEGATION_FIELDS,
  PERMISSION_MODES,
  REASONING_LEVELS,
  REVIEW_TOOL,
  REVIEW_VERDICTS,
  WORKER_MODEL_POLICIES,
  WORKER_PRESETS,
  WORKER_RETENTION,
  WORKER_WORKSPACES,
  WORKER_SUBAGENT_POLICIES,
  WORKER_SUBAGENT_RULE,
  SERVICE_TIERS,
  EXTRA_INSTRUCTION_LIMIT,
  INSTRUCTION_LIMIT,
  buildInstructions,
  buildNudge,
  buildReviewNudge,
  buildVerifierBrief,
  canonicalFallbackFields,
  classifyRow,
  cleanPresets,
  defaultAppliesTo,
  executionFields,
  extractProviderPermissionModes,
  fallbacksFor,
  isEnforcementLevel,
  isNonEmptyExecution,
  isOneOf,
  isPrimaryRoundRobin,
  modelRotationFor,
  normalizeFallbacks,
  pinnedFieldList,
  presetFallbackFields,
  readMirror,
  resolveCandidatePlan,
  rotateList,
  truncateHeadTail,
  writeMirror,
  type EnforcementLevel,
  type ModelRotationMode,
  type PermissionMode,
  type ReasoningLevel,
  type ReviewVerdict,
  type WorkerRetention,
  type WorkerWorkspace,
  type ServiceTier,
  type Violation,
  type WorkerCatalog,
  type WorkerConfig,
  type WorkerPresetExecution,
  type WorkerPresetName,
  type ContractPresetId,
  type WorkRowLike,
  type WorkerExecution,
  type WorkerModelOption,
  type WorkerModelPolicy,
  type OrchestratorSubagentPolicy,
  type WorkerSubagentPolicy,
} from "./shared";

export { DELEGATE_TOOL };

/** Realtime channel the composer surfaces listen on. */
const STATE_CHANGED = "orchestrator-state";

const STATE_KEY = "state";
/**
 * The global settings record: every thread-behaviour setting, plus the composer
 * default. Stored here rather than as BB settings descriptors because a
 * descriptor has one value per install, and these resolve per project; the
 * editor is the plugin's own settings section, which picks the scope.
 */
const GLOBAL_SETTINGS_KEY = "settings";
/** When the "new threads" default was last switched on; null while it is off. */
const DEFAULT_KEY = "default";
/** The stored worker execution every delegation defaults to. */
const WORKER_KEY = "worker";
/** Per-project overrides, keyed by project id: settings, worker execution, appended rules. */
const PROJECT_SETTINGS_KEY = "project_settings";
const PROJECT_WORKER_KEY = "project_worker";
const PROJECT_RULES_KEY = "project_rules";
/** The stored project rules appended to the contract. */
const CONTRACT_KEY = "contract";
/**
 * Verdict-owed records kept outside the newest window. They are exempt from the
 * window itself so a late verdict is never refused, which is exactly why they need
 * a cap: an orchestrator that never records verdicts would otherwise grow the
 * array, and the whole state is re-serialized into KV on every mutation.
 */
const MAX_UNJUDGED_RETAINED = 60;

/** Threads kept in the KV map before the least recently touched is dropped. */
const MAX_THREADS = 300;
/**
 * The KV map's byte ceiling, under BB's 262,144-byte value limit. A write past
 * that limit fails with an opaque store error and the toggle silently stays
 * off, so the map is trimmed to fit here and leave 64 KiB of headroom — several
 * rows at the measured ~15 KB each — for the row the write is adding.
 */
export const MAX_STATE_BYTES = 196_608;
const MAX_VIOLATIONS = 100;
const MAX_SEEN_ROWS = 50;
const MAX_DELEGATIONS = 30;
/** Maximum characters stored for delegation task, notes, and failure text. */
const MAX_STORED_TEXT = 300;
/** A worker younger than this may still be starting: its status is not trusted yet. */
const RECONCILE_GRACE_MS = 15_000;
/**
 * One page each of a thread's children and of its forks, read so the
 * `bb thread tell` exemption covers threads this plugin did not itself
 * delegate. Hidden threads count: a worker kept out of the sidebar is still
 * owned. The cap bounds each read; a parent with more than this under-exempts
 * rather than paging the host from a scan.
 */
const MAX_CHILD_THREADS = 200;

/** UTF-8 bytes of a JSON value, the unit the store's size budget is measured in. */
const utf8Encoder = new TextEncoder();
function byteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value) ?? "null").length;
}

/** Cap persisted delegation text fields so KV stays well inside the store limit. */
function capStoredText(value: string, limit = MAX_STORED_TEXT): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/** True only when an SDK error clearly reports a missing/deleted thread. */
function isNotFoundError(cause: unknown): boolean {
  if (cause !== null && typeof cause === "object") {
    const rec = cause as { code?: unknown; status?: unknown; statusCode?: unknown };
    if (rec.status === 404 || rec.statusCode === 404) return true;
    if (typeof rec.code === "string" && /not[_-]?found/i.test(rec.code)) return true;
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  return /\b(404|not[\s_-]?found|does not exist|no such thread)\b/i.test(message);
}

export interface Delegation {
  threadId: string;
  title: string;
  task: string;
  createdAt: number;
  status: string | null;
  /** Set when the delegation asked for an independent check unit. */
  verifiedBy?: string | null;
  /**
   * The delegation this worker is the check unit for. A check unit is evidence,
   * not a unit of work: the orchestrator judges the unit, not its checker.
   */
  verifierFor?: string;
  /** The orchestrator's verdict, absent until `orchestrator_review` records one. */
  verdict?: ReviewVerdict | null;
  notes?: string | null;
  reviewedAt?: number | null;
  /** The error text when this worker failed, so the orchestrator sees why. */
  failure?: string | null;
  /**
   * The environment this worker ran in. It is what a check unit and a fallback
   * retry reuse, so both stay in the same checkout, and it names the worktree a
   * `worktree` delegation left behind.
   */
  environmentId?: string | null;
  /** Set when a failed worker was retried on the fallback, so it no longer owes a verdict. */
  supersededBy?: string | null;
}

export interface ThreadState {
  enabled: boolean;
  /** Per-thread override; null follows the plugin setting. */
  enforcement: EnforcementLevel | null;
  enabledAt: string | null;
  touchedAt: number;
  violations: Violation[];
  seenRowIds: string[];
  /** Timeline sequence already classified, so a scan never re-judges a row. */
  lastSeq: number;
  /**
   * Turns that ran in a provider session which never received the contract or
   * the tool: the one in flight when the mode was switched on (if any) and the
   * first one after it, because BB resumes a live session rather than
   * hot-mutating it. Recorded but never judged.
   */
  graceTurnIds: string[];
  /** How many grace turns this enablement gets: two mid-turn, one when idle. */
  graceSlots: number;
  /** Separate reminder counters spent by the watchdog and the review gate. */
  violationNudges: number;
  reviewNudges: number;
  lastNudgeTurnId: string | null;
  lastStopTurnId: string | null;
  delegations: Delegation[];
  /**
   * When the orchestrator's current turn started, as the dispatch hook saw it.
   * The per-turn fan-out cap counts delegations created since this moment.
   */
  turnStartedAt: number;
  /**
   * The set of workers the review gate last reminded about, so a turn that ends
   * with the same unjudged workers is not nagged twice.
   */
  lastReviewNudge: string | null;
}

const delegationSchema = z.object({
  threadId: z.string(),
  title: z.string(),
  task: z.string(),
  createdAt: z.number(),
  status: z.string().nullable(),
  verifiedBy: z.string().nullable().optional(),
  verifierFor: z.string().optional(),
  verdict: z.enum(REVIEW_VERDICTS).nullable().optional(),
  notes: z.string().nullable().optional(),
  reviewedAt: z.number().nullable().optional(),
  failure: z.string().nullable().optional(),
  environmentId: z.string().nullable().optional(),
  supersededBy: z.string().nullable().optional(),
});

const violationSchema = z.object({
  id: z.string(),
  turnId: z.string().nullable(),
  workKind: z.string(),
  detail: z.string(),
  detectedAt: z.number(),
});

/**
 * The stored arrays are read by consumers that assume their declared element
 * shape (`violation.detail`, `delegation.status`), so a foreign value in the
 * store is dropped on the way out instead of crashing an RPC read or a scan.
 */
function sanitizeElements<T>(value: unknown, schema: z.ZodType<T>): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = schema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The execution a delegation defaults to; an absent field inherits. */
const workerExecutionSchema = z.object({
  providerId: z.string().min(1).max(120).optional(),
  model: z.string().min(1).max(200).optional(),
  reasoningLevel: z.enum(REASONING_LEVELS).optional(),
  serviceTier: z.enum(SERVICE_TIERS).optional(),
  permissionMode: z.enum(PERMISSION_MODES).optional(),
});

/** Rotation strategy across primary and fallback models. */
const modelRotationSchema = z.enum(MODEL_ROTATION_MODES);

/** One preset's execution, optionally carrying its own retry chain and rotation mode. */
const workerPresetExecutionSchema = workerExecutionSchema.extend({
  fallback: workerExecutionSchema.optional(),
  fallbacks: z.array(workerExecutionSchema).max(MAX_FALLBACKS).optional(),
  modelRotation: modelRotationSchema.optional(),
});

/** The stored configuration: the execution, retry chain, rotation mode, and presets. */
const workerConfigSchema = workerExecutionSchema.extend({
  fallback: workerExecutionSchema.optional(),
  fallbacks: z.array(workerExecutionSchema).max(MAX_FALLBACKS).optional(),
  modelRotation: modelRotationSchema.optional(),
  presets: z
    .partialRecord(z.enum(WORKER_PRESETS), workerPresetExecutionSchema)
    .optional(),
});

/** Write response for global worker config, carrying any non-blocking validation warnings. */
const workerConfigWriteSchema = workerConfigSchema.extend({
  warnings: z.array(z.string()).optional(),
});

/** The enforcement union as a zod enum, shared by the state shape and the writes. */
const enforcementSchema = z.enum(
  ENFORCEMENT_LEVELS as readonly ["instruct", ...EnforcementLevel[]],
);

/** The `{ threadId }` input every per-thread RPC call takes. */
const threadIdSchema = z.object({ threadId: z.string().min(1).max(120) });

const stateSchema = z.object({
  enabled: z.boolean(),
  enforcement: enforcementSchema.nullable(),
  effectiveEnforcement: enforcementSchema,
  enabledAt: z.string().nullable(),
  violations: z.array(violationSchema),
  delegations: z.array(delegationSchema),
  nudgeCount: z.number(),
  violationNudges: z.number(),
  reviewNudges: z.number(),
  /** The plugin-wide default, so the new-thread composer can render it. */
  defaultForNewThreads: z.boolean(),
  allowReadCommands: z.boolean(),
  maxNudges: z.number(),
  /** The execution every delegation defaults to; absent fields inherit. */
  workerExecution: workerExecutionSchema,
  /** The fan-out caps in force, so a report can name them. */
  maxParallelWorkers: z.number(),
  maxDelegationsPerTurn: z.number(),
  /** Settled workers whose result nobody has judged yet. */
  unreviewed: z.number(),
  /** Delegations whose result the orchestrator accepted, as a ratio's numerator. */
  reviewed: z.number(),
});

/** A project id, as the scope RPCs take it. */
const projectIdSchema = z.object({ projectId: z.string().min(1).max(120) });

/** The settings keys a project may override; `defaultForNewThreads` is deliberately absent. */
const SETTINGS_KEYS = [
  "enforcement",
  "allowReadCommands",
  "maxNudges",
  "maxParallelWorkers",
  "maxDelegationsPerTurn",
  "contractPreset",
  "workerModelPolicy",
  "workerRetention",
  "workerWorkspace",
  "childMessageDelivery",
  "orchestratorSubagents",
  "workerSubagents",
] as const;
const settingsKeySchema = z.enum(SETTINGS_KEYS);

/** The effective settings one project's threads run under. */
const settingsViewSchema = z.object({
  enforcement: enforcementSchema,
  allowReadCommands: z.boolean(),
  maxNudges: z.number(),
  maxParallelWorkers: z.number(),
  maxDelegationsPerTurn: z.number(),
  contractPreset: z.enum(CONTRACT_PRESETS),
  workerModelPolicy: z.enum(WORKER_MODEL_POLICIES),
  workerRetention: z.enum(WORKER_RETENTION),
  workerWorkspace: z.enum(WORKER_WORKSPACES),
  childMessageDelivery: z.enum(["queued", "immediate"]),
  orchestratorSubagents: z.enum(ORCHESTRATOR_SUBAGENT_POLICIES),
  workerSubagents: z.enum(WORKER_SUBAGENT_POLICIES),
});

export type SettingsViewDto = z.infer<typeof settingsViewSchema>;

/**
 * One scope's settings: the values in force there, the globals they resolve
 * over, and the fields a project overrides rather than inherits.
 */
const scopeSettingsSchema = z.object({
  values: settingsViewSchema,
  global: settingsViewSchema,
  overridden: z.array(z.string()),
});
export type ScopeSettingsDto = z.infer<typeof scopeSettingsSchema>;

/**
 * One project's worker configuration: the project's own stored overrides and
 * the effective view merged over the global worker configuration.
 */
const projectWorkerSchema = z.object({
  own: workerConfigSchema,
  effective: workerConfigSchema,
});
export type ProjectWorkerDto = z.infer<typeof projectWorkerSchema>;

/** Write response for project worker config, carrying any non-blocking validation warnings. */
const projectWorkerWriteSchema = projectWorkerSchema.extend({
  warnings: z.array(z.string()).optional(),
});

/** The contract text, the project rules appended to it, and the room left. */
const contractSchema = z.object({ text: z.string(), extra: z.string(), limit: z.number() });
export type ContractDto = z.infer<typeof contractSchema>;

/** The shape every RPC call returns; the schema above owns it. */
export type OrchestratorStateDto = z.infer<typeof stateSchema>;

export const rpcContract = defineRpcContract({
  get_state: {
    input: threadIdSchema.strict(),
    output: stateSchema,
  },
  set_enabled: {
    input: z
      .object({
        threadId: z.string().min(1).max(120),
        enabled: z.boolean(),
        enforcement: enforcementSchema.nullable().optional(),
      })
      .strict(),
    output: stateSchema,
  },
  get_default: { input: z.null(), output: z.object({ enabled: z.boolean() }) },
  set_default: {
    input: z.object({ enabled: z.boolean() }).strict(),
    output: z.object({ enabled: z.boolean() }),
  },
  get_contract: {
    input: z.object({ threadId: z.string().min(1).max(120).nullable() }).strict(),
    output: contractSchema,
  },
  set_contract: {
    input: z
      .object({ extra: z.string().max(EXTRA_INSTRUCTION_LIMIT) })
      .strict(),
    output: contractSchema,
  },
  get_worker_execution: { input: z.null(), output: workerConfigSchema },
  set_worker_execution: {
    input: workerConfigSchema.nullable(),
    output: workerConfigWriteSchema,
  },
  get_project_worker: {
    input: projectIdSchema.strict(),
    output: projectWorkerSchema,
  },
  set_project_worker: {
    input: z.object({ projectId: z.string().min(1).max(120), config: workerConfigSchema.nullable() }).strict(),
    output: projectWorkerWriteSchema,
  },
  get_project_rules: {
    input: projectIdSchema.strict(),
    output: contractSchema,
  },
  set_project_rules: {
    input: z.object({ projectId: z.string().min(1).max(120), extra: z.string().max(EXTRA_INSTRUCTION_LIMIT) }).strict(),
    output: contractSchema,
  },
  get_scope_settings: {
    input: z.object({ projectId: z.string().min(1).max(120).nullable() }).strict(),
    output: scopeSettingsSchema,
  },
  set_scope_setting: {
    input: z
      .object({
        projectId: z.string().min(1).max(120).nullable(),
        key: settingsKeySchema,
        value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      })
      .strict(),
    output: scopeSettingsSchema,
  },
  clear_violations: {
    input: threadIdSchema.strict(),
    output: stateSchema,
  },
});

/**
 * Thrown when a delegation would exceed a fan-out cap. A distinct type because
 * the delegation tool retries a *provider* failure on the fallback, and a cap
 * is not a provider failure: retrying it would fail twice for no reason.
 */
class WorkerBudgetError extends Error {
  override readonly name = "WorkerBudgetError";
}

/**
 * Thrown when recording a newly spawned worker into KV fails even after retry.
 * Distinct so `delegateTask` does not retry a live worker on the fallback.
 */
class StateWriteError extends Error {
  override readonly name = "StateWriteError";
}

/** A timeline row, narrowed to the fields the classifier reads. */
interface ScanRow extends WorkRowLike {
  id: string;
  turnId?: string | null;
  sourceSeqEnd?: number;
  startedAt?: number;
  children?: unknown;
}

function asScanRows(rows: unknown): ScanRow[] {
  if (!Array.isArray(rows)) return [];
  const out: ScanRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === null || typeof row !== "object") continue;
    const candidate = row as Omit<ScanRow, "id"> & { id?: unknown };
    // A delivered work row is judged even when the provider omitted its id:
    // dropping it would make the act invisible to a watchdog that exists to see
    // it. The sequence keys it stably, so a re-delivery in the next delta is
    // still deduped; only the id-less, sequence-less row falls back to position.
    const id =
      typeof candidate.id === "string"
        ? candidate.id
        : typeof candidate.sourceSeqEnd === "number"
          ? `seq:${candidate.sourceSeqEnd}`
          : `row:${index}`;
    out.push({ ...candidate, id });
    if (Array.isArray(candidate.children)) out.push(...asScanRows(candidate.children));
  }
  return out;
}

// --- settings --------------------------------------------------------------

/**
 * Every model the SDK's own picker would offer, with the provider that serves
 * it. Read from `bb.sdk.providers.models()`, the same source the new-thread
 * composer's provider and model pickers use, so a worker runs on something the
 * user can actually select there.
 *
 * Discovery runs after registration because unfiltered requests wait for the
 * provider-registration pass, which itself waits for all factories to return.
 * Failed reads preserve saved choices and retry without blocking activation.
 */
interface LoadedWorkerCatalog {
  catalog: WorkerCatalog;
  /** All models offered by each available provider (preserves models shared across providers). */
  providerModels: Record<string, ReadonlySet<string>>;
  /** Providers reported by the SDK with `available: false`. */
  unavailableProviders: ReadonlySet<string>;
  permissionModes: Record<string, readonly PermissionMode[]>;
}

/** Deterministic fingerprint of the discovered catalog state for change detection. */
function catalogFingerprint(state: {
  providers: readonly string[];
  providerModels: Record<string, ReadonlySet<string>>;
  unavailableProviders: ReadonlySet<string>;
  permissionModes: Record<string, readonly PermissionMode[]>;
}): string {
  return JSON.stringify({
    providers: state.providers,
    providerModels: Object.keys(state.providerModels)
      .sort()
      .map((id) => [id, [...(state.providerModels[id] ?? [])]]),
    unavailableProviders: [...state.unavailableProviders].sort(),
    permissionModes: Object.keys(state.permissionModes)
      .sort()
      .map((id) => [id, state.permissionModes[id] ?? []]),
  });
}

async function loadWorkerCatalog(bb: BbPluginApi, signal: AbortSignal): Promise<LoadedWorkerCatalog> {
  // The unfiltered response enumerates available providers; their models each
  // need a separate request. SDK failures may be returned as modelLoadError
  // rather than thrown, and must not turn into an authoritative empty catalog.
  signal.throwIfAborted();
  const system = await whileActive(bb.sdk.providers.models(), signal);
  if (system.modelLoadError) throw new Error(`Provider catalog: ${system.modelLoadError.code}`);
  const permissionModes = extractProviderPermissionModes(system.providers);
  const providers: string[] = [];
  const models: WorkerModelOption[] = [];
  const providerModels: Record<string, ReadonlySet<string>> = {};
  const unavailableProviders = new Set<string>();
  for (const provider of system.providers) {
    if (!provider.available) {
      unavailableProviders.add(provider.id);
      continue;
    }
    providers.push(provider.id);
    signal.throwIfAborted();
    const response = await whileActive(bb.sdk.providers.models({ providerId: provider.id }), signal);
    if (response.modelLoadError) throw new Error(`Provider ${provider.id}: ${response.modelLoadError.code}`);
    const offered = new Set<string>();
    for (const model of response.models) {
      offered.add(model.id);
      if (models.some((existing) => existing.id === model.id)) continue;
      models.push({ id: model.id, providerId: provider.id });
    }
    providerModels[provider.id] = offered;
  }
  return { catalog: { providers, models }, providerModels, unavailableProviders, permissionModes };
}

/** Stop consumers on service abort; observe late SDK results without using a
 * disposed plugin context. */
function whileActive<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const aborted = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener("abort", aborted);
    request.then(
      (value) => { cleanup(); if (signal.aborted) reject(signal.reason); else resolve(value); },
      (cause) => { cleanup(); reject(cause); },
    );
    if (signal.aborted) aborted();
    else signal.addEventListener("abort", aborted, { once: true });
  });
}

/**
 * The provenance map `threads.spawn` reads for each execution field it gets:
 * `explicit` means the caller named the value, so the server must keep it.
 */
type WorkerExecutionSources = Partial<Record<keyof WorkerExecution, "explicit">>;

/**
 * Stamp every field present in `exec` as caller-chosen. Without this the server
 * drops a requested `providerId`/`model` and re-derives it from the project's
 * remembered defaults, so the worker would silently ignore what was asked for.
 */
function executionSources(exec: WorkerExecution): WorkerExecutionSources {
  return {
    ...(exec.providerId === undefined ? {} : { providerId: "explicit" as const }),
    ...(exec.model === undefined ? {} : { model: "explicit" as const }),
    ...(exec.reasoningLevel === undefined ? {} : { reasoningLevel: "explicit" as const }),
    ...(exec.serviceTier === undefined ? {} : { serviceTier: "explicit" as const }),
    ...(exec.permissionMode === undefined ? {} : { permissionMode: "explicit" as const }),
  };
}

export default async function plugin(bb: BbPluginApi) {
  /** Stop in-flight consumers before the plugin context becomes stale. */
  let disposed = false;
  const pluginAbort = new AbortController();
  let catalog: WorkerCatalog = { providers: [], models: [] };
  let providerModels: Record<string, ReadonlySet<string>> = {};
  let unavailableProviders: ReadonlySet<string> = new Set();
  let providerPermissionModes: Record<string, readonly PermissionMode[]> = {};
  let catalogReady = false;
  let catalogRefreshInFlight: Promise<boolean> | null = null;

  /** The settings that shape thread behaviour, after a scope's values are validated. */
  interface SettingsView {
    enforcement: EnforcementLevel;
    allowReadCommands: boolean;
    maxNudges: number;
    maxParallelWorkers: number;
    maxDelegationsPerTurn: number;
    contractPreset: ContractPresetId;
    workerModelPolicy: WorkerModelPolicy;
    workerRetention: WorkerRetention;
    workerWorkspace: WorkerWorkspace;
    childMessageDelivery: "queued" | "immediate";
    /** Whether this scope's orchestrator may start provider subagents at all. */
    orchestratorSubagents: OrchestratorSubagentPolicy;
    /** Whether this scope's workers may start subagents of their own. */
    workerSubagents: WorkerSubagentPolicy;
  }

  /** The global record: what every project inherits, plus the composer default. */
  interface OrchestratorSettings extends SettingsView {
    defaultForNewThreads: boolean;
  }

  /**
   * What a fresh install starts from, and the value every stored field falls back
   * to: a record missing a field, or carrying an unusable one, keeps the default
   * instead of blanking it.
   *
   * The parallel cap is eight, not six: a check unit counts against it, so a
   * `review-heavy` session needs two slots per unit and the default fits a batch
   * of four.
   */
  const DEFAULT_SETTINGS: OrchestratorSettings = {
    defaultForNewThreads: false,
    enforcement: DEFAULT_ENFORCEMENT,
    allowReadCommands: true,
    maxNudges: 3,
    maxParallelWorkers: 8,
    maxDelegationsPerTurn: 20,
    contractPreset: "standard",
    workerModelPolicy: "pinned",
    workerRetention: "keep",
    workerWorkspace: "shared",
    childMessageDelivery: "queued",
    orchestratorSubagents: "read-only",
    workerSubagents: "blocked",
  };

  /**
   * The stored global record. Not a BB settings descriptor: a descriptor has one
   * value per install and BB renders one form for it, while these resolve per
   * project, so the plugin owns the record and the settings section renders the
   * editor for whichever scope is selected.
   */
  let globalSettings: OrchestratorSettings = { ...DEFAULT_SETTINGS };

  /** In-memory mirror of the effective settings, for the sync configure path. */
  const live = {
    ...DEFAULT_SETTINGS,
    /**
     * When the default was last switched on. The dispatch hook only applies the
     * default to threads created at or after this moment, which is what keeps
     * "new threads" from meaning "every thread that happens to lack a mirror".
     */
    defaultEnabledAtMs: 0,
    /** Worker execution defaults; an absent field means "inherit". */
    worker: {} as WorkerConfig,
  };

  /**
   * The global record a stored value stands for. Every field is validated, so a
   * hand-edited record keeps the default of any field it gets wrong, and a key this
   * version no longer has is ignored.
   */
  function readGlobals(stored: unknown, base: SettingsView = DEFAULT_SETTINGS): OrchestratorSettings {
    const record = stored !== null && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
    return {
      ...sanitizedSettings(record, base),
      defaultForNewThreads: record.defaultForNewThreads === true,
    };
  }

  /** The global values in force, as the settings section reads them. */
  function globalsView(): SettingsView {
    // No field list to keep in step: everything `live` carries that is a setting
    // is one this view returns, and only the bookkeeping keys are dropped.
    const { defaultEnabledAtMs: _enabledAt, worker: _worker, ...settings } = live;
    return settings;
  }

  /**
   * Write the global record. Fields the caller names are validated against the
   * values in force, so one bad value keeps its current one; the rest keep the
   * stored value. This is the only global writer, so it is also where the
   * composer surfaces and the settings section are told the values moved.
   */
  async function writeSettings(patch: Partial<OrchestratorSettings>): Promise<void> {
    const next = readGlobals({ ...globalSettings, ...patch }, globalsView());
    globalSettings = next;
    await bb.storage.kv.set(GLOBAL_SETTINGS_KEY, next);
    applySettings(next);
    bb.log.info(`enforcement=${live.enforcement} default=${live.defaultForNewThreads}`);
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
  }

  /**
   * The worker execution this plugin configures, in the shape `threads.spawn`
   * takes and `buildInstructions` describes. Absent fields are omitted rather
   * than sent empty, so a thread spawned without them resolves the project's
   * remembered defaults exactly as it did before this fork.
   */
  function workerDefaults(): WorkerExecution {
    return executionOf(live.worker);
  }

  /**
   * A configuration's execution, without its fallback chain, rotation mode, or
   * presets. `reconcile` and `threads.spawn` must never see plugin bookkeeping
   * keys: they are not valid spawn fields.
   */
  function executionOf(config: WorkerConfig): WorkerExecution {
    return executionFields(config);
  }

  /** Reconcile every fallback entry in a chain, stripping `reasoningLevel`/`serviceTier` for presets. */
  function reconcileFallbacks(
    list: readonly WorkerExecution[],
    presetOnly = false,
  ): WorkerExecution[] {
    const result: WorkerExecution[] = [];
    for (const entry of list) {
      if (!isNonEmptyExecution(entry)) continue;
      const cleaned = presetOnly ? presetFallbackFields(entry) : executionFields(entry);
      if (!isNonEmptyExecution(cleaned)) continue;
      result.push(reconcile(cleaned, true));
      if (result.length >= MAX_FALLBACKS) break;
    }
    return result;
  }

  /** Reconcile a preset's execution, optional fallback chain, and rotation mode, stripping `reasoningLevel` and `serviceTier` from preset fallbacks on write. */
  function reconcilePreset(preset: WorkerPresetExecution): WorkerPresetExecution {
    const exec = reconcile(executionOf(preset), true);
    const fallbackFields = canonicalFallbackFields(
      reconcileFallbacks(normalizeFallbacks(preset, true), true),
    );
    const rotation = isOneOf(MODEL_ROTATION_MODES, preset.modelRotation)
      ? { modelRotation: preset.modelRotation }
      : {};
    return {
      ...exec,
      ...fallbackFields,
      ...rotation,
    };
  }

  /** Reconcile every preset entry and drop any that end up empty, or return `undefined` when none remain. */
  function reconcilePresets(presets: WorkerConfig["presets"]): WorkerConfig["presets"] {
    if (presets === undefined) return undefined;
    const entries: Partial<Record<WorkerPresetName, WorkerPresetExecution>> = {};
    for (const [name, preset] of Object.entries(presets)) {
      if (!isOneOf(WORKER_PRESETS, name) || preset === undefined) continue;
      const reconciled = reconcilePreset(preset);
      if (Object.keys(reconciled).length > 0) entries[name] = reconciled;
    }
    return Object.keys(entries).length === 0 ? undefined : entries;
  }

  /**
   * Resolve one stored id. A blank one means "not set"; a value the live
   * catalog no longer lists is dropped with a warning rather than spawned,
   * because both writers (the settings section and the CLI) choose from the
   * catalog: this means the provider's models changed under a saved choice, and
   * a worker on the project's own default beats one whose start fails.
   */
  function workerChoice(
    value: string | undefined,
    options: readonly string[],
    setting: string,
  ): string | undefined {
    if (value === undefined || value === "") return undefined;
    if (catalogReady && !options.includes(value)) {
      bb.log.warn(`${setting} "${value}" is not in the current catalog; ignoring it`);
      return undefined;
    }
    return value;
  }

  /** True when `providerId` is currently listed as available in the discovered catalog. */
  function isProviderAvailable(providerId: string): boolean {
    return catalog.providers.includes(providerId);
  }

  /** Human-readable reason why `providerId` is absent from `catalog.providers`. */
  function providerUnavailableDetail(providerId: string): string {
    return unavailableProviders.has(providerId)
      ? "is currently unavailable"
      : "is not in the current catalog";
  }

  /** True when both executions carry the exact same explicit `(providerId, model)` pair. */
  function sameProviderModelPair(
    a: WorkerExecution | undefined,
    b: WorkerExecution | undefined,
  ): boolean {
    return (
      a !== undefined &&
      b !== undefined &&
      a.providerId !== undefined &&
      a.model !== undefined &&
      a.providerId === b.providerId &&
      a.model === b.model
    );
  }

  /** True when `exec` names both `providerId` and `model`, and that provider is not currently available/listed. */
  function isUnavailableExplicitPair(
    exec: WorkerExecution | undefined,
  ): exec is WorkerExecution & { providerId: string; model: string } {
    return (
      catalogReady &&
      exec !== undefined &&
      exec.providerId !== undefined &&
      exec.model !== undefined &&
      !isProviderAvailable(exec.providerId)
    );
  }

  /** True when `next` preserves the exact unavailable `(providerId, model)` pair already stored in `prev`. */
  function isUnchangedUnavailablePair(
    next: WorkerExecution | undefined,
    prev: WorkerExecution | undefined,
  ): next is WorkerExecution & { providerId: string; model: string } {
    return isUnavailableExplicitPair(next) && sameProviderModelPair(next, prev);
  }

  /** True when the discovered catalog lists `model` under `providerId`. */
  function providerOffersModel(providerId: string, model: string): boolean {
    return providerModels[providerId]?.has(model) === true;
  }

  /** All providers in the discovered catalog that offer `model`, in catalog order. */
  function providersForModel(model: string): string[] {
    const owners: string[] = [];
    for (const providerId of catalog.providers) {
      if (providerOffersModel(providerId, model)) owners.push(providerId);
    }
    return owners;
  }

  /**
   * Merge execution layers in precedence order (lowest to highest) while
   * tracking whether the final `providerId` and `model` originated from the
   * exact same layer. Only a same-source explicit pair may keep an unavailable
   * provider across `reconcile`.
   */
  function mergeExecutionLayers(
    ...layers: (WorkerExecution | undefined)[]
  ): { exec: WorkerExecution; sameSourcePair: boolean } {
    const exec: WorkerExecution = {};
    let providerSource: number | null = null;
    let modelSource: number | null = null;
    layers.forEach((layer, index) => {
      if (layer === undefined) return;
      const fields = executionFields(layer);
      if (fields.providerId !== undefined) providerSource = index;
      if (fields.model !== undefined) modelSource = index;
      Object.assign(exec, fields);
    });
    return {
      exec,
      sameSourcePair:
        providerSource !== null && modelSource !== null && providerSource === modelSource,
    };
  }

  /**
   * Keep provider and model coherent. When `providerId` offers `model` — even
   * across a cross-source merge or when multiple providers share the model id —
   * or when `preserveUnavailablePair` is true (both ids came from the same
   * stored record) and the named provider is not currently available/listed in
   * the catalog, keep `providerId` untouched. Move to the model's first catalog
   * owner only for a model-only execution or when the named provider does not
   * serve the model (a legacy mismatch on an available provider, or a
   * cross-source merge against an unavailable or incompatible provider).
   */
  function reconcile(
    exec: WorkerExecution,
    preserveUnavailablePair = false,
    logMismatch = true,
  ): WorkerExecution {
    if (exec.model === undefined) return exec;
    if (exec.providerId !== undefined) {
      if (providerOffersModel(exec.providerId, exec.model)) {
        return exec;
      }
      if (preserveUnavailablePair && catalogReady && !isProviderAvailable(exec.providerId)) {
        return exec;
      }
    }
    const owner = catalog.models.find((option) => option.id === exec.model)?.providerId;
    if (owner === undefined || owner === exec.providerId) return exec;
    if (exec.providerId !== undefined && logMismatch) {
      bb.log.warn(
        `worker provider ${exec.providerId} does not serve ${exec.model}; using ${owner}`,
      );
    }
    return { ...exec, providerId: owner };
  }

  /**
   * Resolve the effective primary execution for a worker/preset/call stack by
   * merging layers in precedence order (`globalWorker` -> `projectWorker` ->
   * `presetExec` -> `callExec`) and reconciling provider/model coherence.
   * Shared by `validateWorkerConfig`, `workerFor`, and `orchestrator_delegate`
   * so save-time validation and runtime execution cannot drift.
   */
  function effectivePrimaryExecution(
    layers: {
      globalWorker?: WorkerExecution;
      projectWorker?: WorkerExecution;
      presetExec?: WorkerExecution;
      callExec?: WorkerExecution;
    },
    logMismatch = true,
  ): WorkerExecution {
    const merged = mergeExecutionLayers(
      layers.globalWorker,
      layers.projectWorker,
      layers.presetExec,
      layers.callExec,
    );
    return reconcile(merged.exec, merged.sameSourcePair, logMismatch);
  }

  /** Put a validated global record into the mirror the synchronous paths read. */
  function applySettings(values: OrchestratorSettings): void {
    Object.assign(live, sanitizedSettings(values, DEFAULT_SETTINGS));
    live.defaultForNewThreads = values.defaultForNewThreads === true;
  }

  /**
   * One validator for the global settings and every project override: a field the
   * caller names and this module accepts replaces the base value, and anything
   * unusable leaves the base in place. `defaultForNewThreads` is absent on purpose —
   * it is a composer default, not thread behaviour, so it stays global.
   */
  function sanitizedSettings(
    values: Partial<OrchestratorSettings>,
    base: SettingsView,
  ): SettingsView {
    return {
      enforcement: isEnforcementLevel(values.enforcement) ? values.enforcement : base.enforcement,
      allowReadCommands:
        values.allowReadCommands === undefined ? base.allowReadCommands : values.allowReadCommands === true,
      maxNudges:
        values.maxNudges === undefined ? base.maxNudges : capOf(values.maxNudges, base.maxNudges),
      maxParallelWorkers:
        values.maxParallelWorkers === undefined
          ? base.maxParallelWorkers
          : capOf(values.maxParallelWorkers, base.maxParallelWorkers),
      maxDelegationsPerTurn:
        values.maxDelegationsPerTurn === undefined
          ? base.maxDelegationsPerTurn
          : capOf(values.maxDelegationsPerTurn, base.maxDelegationsPerTurn),
      contractPreset: isOneOf(CONTRACT_PRESETS, values.contractPreset)
        ? values.contractPreset
        : base.contractPreset,
      workerModelPolicy: isOneOf(WORKER_MODEL_POLICIES, values.workerModelPolicy)
        ? values.workerModelPolicy
        : base.workerModelPolicy,
      workerRetention: isOneOf(WORKER_RETENTION, values.workerRetention)
        ? values.workerRetention
        : base.workerRetention,
      workerWorkspace: isOneOf(WORKER_WORKSPACES, values.workerWorkspace)
        ? values.workerWorkspace
        : base.workerWorkspace,
      childMessageDelivery:
        values.childMessageDelivery === "queued" || values.childMessageDelivery === "immediate"
          ? values.childMessageDelivery
          : base.childMessageDelivery,
      orchestratorSubagents: isOneOf(ORCHESTRATOR_SUBAGENT_POLICIES, values.orchestratorSubagents)
        ? values.orchestratorSubagents
        : base.orchestratorSubagents,
      workerSubagents: isOneOf(WORKER_SUBAGENT_POLICIES, values.workerSubagents)
        ? values.workerSubagents
        : base.workerSubagents,
    };
  }

  /** A fan-out cap: a non-negative whole number, or the fallback when unusable. */
  function capOf(value: unknown, fallback: number): number {
    const cap = Number(value);
    return Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : fallback;
  }

  /** Sanitize a worker-level or preset-level fallback target against the live catalog. */
  function sanitizeFallback(
    raw: unknown,
    stripReasoningAndTier = false,
    allowPartial = false,
  ): WorkerExecution | undefined {
    if (raw === undefined || raw === null || typeof raw !== "object") return undefined;
    const sanitizedRaw = sanitizeExecution(raw as Record<string, unknown>);
    const sanitized = stripReasoningAndTier ? presetFallbackFields(sanitizedRaw) : sanitizedRaw;
    if (Object.keys(sanitized).length === 0) {
      return undefined;
    }
    // A model-only saved fallback may acquire its provider at discovery.
    // Only discard incomplete targets once the catalog is authoritative,
    // unless partial single-fallback overrides are explicitly allowed (project scope).
    if (
      !allowPartial &&
      catalogReady &&
      (sanitized.providerId === undefined || sanitized.model === undefined)
    ) {
      return undefined;
    }
    return sanitized;
  }

  /** Sanitize a stored fallback list (`fallbacks` taking precedence over legacy `fallback`). */
  function sanitizeFallbackList(
    record: Record<string, unknown>,
    stripReasoningAndTier = false,
    allowPartialSingleFallback = false,
  ): WorkerExecution[] {
    const allowPartial =
      allowPartialSingleFallback &&
      record.fallbacks === undefined &&
      record.fallback !== undefined;
    const rawList =
      record.fallbacks !== undefined
        ? Array.isArray(record.fallbacks)
          ? record.fallbacks
          : []
        : record.fallback !== undefined
          ? [record.fallback]
          : [];
    const result: WorkerExecution[] = [];
    for (const item of rawList) {
      const sanitized = sanitizeFallback(item, stripReasoningAndTier, allowPartial);
      if (sanitized !== undefined) {
        result.push(sanitized);
        if (result.length >= MAX_FALLBACKS) break;
      }
    }
    return result;
  }

  /**
   * The stored worker configuration, with any id the live catalog no longer
   * lists dropped. The store is written by this plugin's own surfaces, so an
   * unknown id means a provider's models changed under a saved choice.
   */
  function storedWorkerConfig(
    stored: unknown,
    options: { allowPartialSingleFallback?: boolean } = {},
  ): WorkerConfig {
    if (stored === null || typeof stored !== "object") return {};
    const record = stored as Record<string, unknown>;
    const execution = sanitizeExecution(record);
    const fallbackFields = canonicalFallbackFields(
      sanitizeFallbackList(record, false, options.allowPartialSingleFallback === true),
    );
    const rotation = isOneOf(MODEL_ROTATION_MODES, record.modelRotation)
      ? { modelRotation: record.modelRotation }
      : {};
    const presets: Partial<Record<WorkerPresetName, WorkerPresetExecution>> = {};
    if (record.presets !== null && typeof record.presets === "object") {
      for (const [name, value] of Object.entries(record.presets as Record<string, unknown>)) {
        // A preset is a partial override, so it only loses the ids the catalog
        // no longer lists, and is dropped when nothing usable is left.
        if (!isOneOf(WORKER_PRESETS, name) || value === null || typeof value !== "object") continue;
        const presetRecord = value as Record<string, unknown>;
        const presetExec = sanitizeExecution(presetRecord);
        const presetFallbackFieldsObj = canonicalFallbackFields(
          sanitizeFallbackList(presetRecord, true),
        );
        const presetRotation = isOneOf(MODEL_ROTATION_MODES, presetRecord.modelRotation)
          ? { modelRotation: presetRecord.modelRotation }
          : {};
        const sanitized: WorkerPresetExecution = {
          ...presetExec,
          ...presetFallbackFieldsObj,
          ...presetRotation,
        };
        if (Object.keys(sanitized).length > 0) presets[name] = sanitized;
      }
    }
    return {
      ...execution,
      ...fallbackFields,
      ...rotation,
      ...(Object.keys(presets).length === 0 ? {} : { presets }),
    };
  }

  /** One level of the stored configuration, validated against the catalog. */
  function sanitizeExecution(record: Record<string, unknown>): WorkerExecution {
    const rawProviderId =
      typeof record.providerId === "string" && record.providerId !== ""
        ? record.providerId
        : undefined;
    const rawModel =
      typeof record.model === "string" && record.model !== "" ? record.model : undefined;
    if (
      catalogReady &&
      rawProviderId !== undefined &&
      rawModel !== undefined &&
      !isProviderAvailable(rawProviderId)
    ) {
      bb.log.warn(
        `worker provider "${rawProviderId}" ${providerUnavailableDetail(rawProviderId)}; keeping stored pair "${rawProviderId}/${rawModel}" without switching providers`,
      );
      return {
        providerId: rawProviderId,
        model: rawModel,
        ...(isOneOf(REASONING_LEVELS, record.reasoningLevel)
          ? { reasoningLevel: record.reasoningLevel }
          : {}),
        ...(isOneOf(SERVICE_TIERS, record.serviceTier) ? { serviceTier: record.serviceTier } : {}),
        ...(isOneOf(PERMISSION_MODES, record.permissionMode)
          ? { permissionMode: record.permissionMode }
          : {}),
      };
    }
    const providerId = workerChoice(rawProviderId, catalog.providers, "worker provider");
    const model = workerChoice(
      rawModel,
      catalog.models.map((option) => option.id),
      "worker model",
    );
    return reconcile({
      ...(providerId === undefined ? {} : { providerId }),
      ...(model === undefined ? {} : { model }),
      ...(isOneOf(REASONING_LEVELS, record.reasoningLevel)
        ? { reasoningLevel: record.reasoningLevel }
        : {}),
      ...(isOneOf(SERVICE_TIERS, record.serviceTier) ? { serviceTier: record.serviceTier } : {}),
      ...(isOneOf(PERMISSION_MODES, record.permissionMode)
        ? { permissionMode: record.permissionMode }
        : {}),
    });
  }

  /**
   * Apply a discovered catalog snapshot to in-memory state, re-sanitize live
   * worker mirrors, and optionally notify subscribers that the catalog changed.
   */
  function applyLoadedCatalog(discovered: LoadedWorkerCatalog, publishChange: boolean): void {
    catalog = discovered.catalog;
    providerModels = discovered.providerModels;
    unavailableProviders = discovered.unavailableProviders;
    providerPermissionModes = discovered.permissionModes;
    catalogReady = true;
    // Use the current mirrors, including edits made while discovery was
    // pending. Do not rewrite saved choices merely because discovery ran.
    live.worker = storedWorkerConfig(live.worker);
    for (const [projectId, config] of Object.entries(projectWorker)) {
      projectWorker[projectId] = storedWorkerConfig(config, {
        allowPartialSingleFallback: true,
      });
    }
    if (publishChange) {
      bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
    }
  }

  /**
   * Re-read the provider/model catalog on demand (single-flight). Only publishes
   * `STATE_CHANGED` and logs an info line when the discovered catalog actually
   * changed; failures warn and preserve the existing cached catalog untouched.
   */
  function refreshWorkerCatalog(): Promise<boolean> {
    if (disposed || pluginAbort.signal.aborted) return Promise.resolve(false);
    if (catalogRefreshInFlight !== null) return catalogRefreshInFlight;
    let task: Promise<boolean> | null = null;
    task = (async (): Promise<boolean> => {
      try {
        const before = catalogFingerprint({
          providers: catalog.providers,
          providerModels,
          unavailableProviders,
          permissionModes: providerPermissionModes,
        });
        const discovered = await loadWorkerCatalog(bb, pluginAbort.signal);
        if (disposed || pluginAbort.signal.aborted) return false;
        const after = catalogFingerprint({
          providers: discovered.catalog.providers,
          providerModels: discovered.providerModels,
          unavailableProviders: discovered.unavailableProviders,
          permissionModes: discovered.permissionModes,
        });
        const changed = !catalogReady || before !== after;
        applyLoadedCatalog(discovered, changed);
        if (changed) {
          bb.log.info(
            `worker-catalog refreshed (${catalog.providers.length} provider(s), ${catalog.models.length} model(s))`,
          );
        }
        return true;
      } catch (cause) {
        if (!disposed && !pluginAbort.signal.aborted) {
          bb.log.warn(
            `worker provider catalog refresh failed; preserving cached catalog: ${String(cause)}`,
          );
        }
        return false;
      } finally {
        if (catalogRefreshInFlight === task) {
          catalogRefreshInFlight = null;
        }
      }
    })();
    catalogRefreshInFlight = task;
    return task;
  }

  /**
   * True when the cached catalog is ready and does not satisfy `exec` (unknown
   * provider, unknown model, or provider does not currently offer the model).
   * Returns false while initial startup discovery is pending or failed.
   */
  function isCatalogMiss(exec: WorkerExecution | undefined): boolean {
    if (!catalogReady || exec === undefined) return false;
    if (exec.providerId !== undefined && !catalog.providers.includes(exec.providerId)) {
      return true;
    }
    if (exec.model !== undefined && !catalog.models.some((option) => option.id === exec.model)) {
      return true;
    }
    if (
      exec.providerId !== undefined &&
      exec.model !== undefined &&
      !providerOffersModel(exec.providerId, exec.model)
    ) {
      return true;
    }
    return false;
  }

  /**
   * Refuse a worker the provider catalog cannot serve, naming the alternatives
   * so the agent can correct itself instead of handing back a broken worker.
   * Until discovery succeeds, preserve the existing fail-open behaviour. A
   * successful empty catalog is authoritative too, and refuses explicit ids.
   */
  function assertInCatalog(exec: WorkerExecution): void {
    // The provider first: it is the outer choice, and naming a model that exists
    // under a provider that does not is a confusing way to report a typo.
    if (
      exec.providerId !== undefined &&
      catalogReady &&
      !catalog.providers.includes(exec.providerId)
    ) {
      if (unavailableProviders.has(exec.providerId)) {
        throw new Error(
          `Worker provider "${exec.providerId}" is currently unavailable. Available providers on this machine: ${catalog.providers.join(", ")}. Omit provider to inherit the project default.`,
        );
      }
      throw new Error(
        `Unknown worker provider "${exec.providerId}". Providers this machine offers: ${catalog.providers.join(", ")}. Omit provider to inherit the project default.`,
      );
    }
    if (
      exec.model !== undefined &&
      catalogReady &&
      !catalog.models.some((option) => option.id === exec.model)
    ) {
      const sample = catalog.models
        .slice(0, 12)
        .map((option) => option.id)
        .join(", ");
      throw new Error(
        `Unknown worker model "${exec.model}". Models this machine offers include: ${sample}. Run \`bb provider models <provider>\` for the full list, or omit model to inherit the project default.`,
      );
    }
  }

  async function persistDefaultEnabledAt(): Promise<void> {
    await bb.storage.kv.set(DEFAULT_KEY, {
      enabledAtMs: live.defaultForNewThreads ? live.defaultEnabledAtMs : null,
    });
  }

  /**
   * The one place the "new threads" default is switched. Recording the moment
   * it turned on is what lets the dispatch hook distinguish a thread created
   * under the default from one that merely predates it.
   */
  async function setDefault(enabled: boolean): Promise<boolean> {
    live.defaultEnabledAtMs = enabled ? Date.now() : 0;
    await writeSettings({ defaultForNewThreads: enabled });
    await persistDefaultEnabledAt();
    return enabled;
  }

  /** Append a deduplicated warning for callers that surface non-blocking validation notes. */
  function pushWarning(warnings: string[] | undefined, message: string): void {
    if (warnings !== undefined && !warnings.includes(message)) {
      warnings.push(message);
    }
  }

  /** Log and surface a non-blocking warning when an unchanged stored pair is kept while its provider is unavailable. */
  function warnKeptUnavailablePair(
    exec: { providerId: string; model: string },
    context: string,
    warnings?: string[],
  ): void {
    const warning = `Provider "${exec.providerId}" ${providerUnavailableDetail(exec.providerId)}; keeping stored ${context} "${exec.providerId}/${exec.model}" without catalog verification.`;
    bb.log.warn(warning);
    pushWarning(warnings, warning);
  }

  /**
   * Refuse a merged fallback whose model does not belong to its provider once
   * the catalog is known. If the catalog could not be loaded, allow with a
   * warning so transient discovery failures do not block writes (skipping the
   * warning when the fallback pair is unchanged from the stored record).
   */
  function assertFallbackProviderModelMatch(
    exec: WorkerExecution,
    context: string,
    warnings?: string[],
    unchanged = false,
  ): void {
    if (exec.providerId === undefined || exec.model === undefined) return;
    if (!catalogReady) {
      if (unchanged) return;
      const warning = `Could not read provider catalog to verify ${context} "${exec.providerId}/${exec.model}"; allowing save without verifying model ownership.`;
      bb.log.warn(warning);
      pushWarning(warnings, warning);
      return;
    }
    if (providerOffersModel(exec.providerId, exec.model)) {
      return;
    }
    const owners = providersForModel(exec.model);
    const ownerNote =
      owners.length === 0
        ? ""
        : ` (it belongs to ${owners.map((id) => `"${id}"`).join(", ")})`;
    throw new Error(
      `Model "${exec.model}" does not belong to provider "${exec.providerId}" (${context})${ownerNote}.`,
    );
  }

  /**
   * Read the permission modes a provider supports from the discovered catalog,
   * falling back to an on-demand SDK read when missing. If capabilities cannot
   * be read, returns null and logs so writes/delegations are not blocked on a
   * transient host failure.
   */
  async function resolveSupportedPermissionModes(
    providerId: string,
    warnings?: string[],
  ): Promise<readonly PermissionMode[] | null> {
    const cached = providerPermissionModes[providerId];
    if (cached !== undefined) return cached;
    try {
      const system = await bb.sdk.providers.models();
      if (system.modelLoadError) {
        const warning = `Could not read supported permission modes for provider "${providerId}" (${system.modelLoadError.code}); allowing permissionMode without capability verification.`;
        bb.log.warn(warning);
        pushWarning(warnings, warning);
        return null;
      }
      const discovered = extractProviderPermissionModes(system.providers);
      Object.assign(providerPermissionModes, discovered);
      if (providerPermissionModes[providerId] !== undefined) {
        return providerPermissionModes[providerId]!;
      }
      const warning = `Provider "${providerId}" did not report supported permission modes; allowing permissionMode without capability verification.`;
      bb.log.warn(warning);
      pushWarning(warnings, warning);
      return null;
    } catch (cause) {
      bb.log.warn(
        `could not read supported permission modes for provider "${providerId}"; allowing permissionMode: ${String(cause)}`,
      );
      pushWarning(
        warnings,
        `Could not read supported permission modes for provider "${providerId}"; allowing permissionMode without capability verification.`,
      );
      return null;
    }
  }

  /**
   * Refuse a `permissionMode` that `providerId` does not support, naming the
   * context (e.g. preset) and listing the provider's supported modes.
   */
  async function assertSupportedPermissionMode(
    providerId: string | undefined,
    permissionMode: PermissionMode | undefined,
    context?: string,
    warnings?: string[],
  ): Promise<void> {
    if (providerId === undefined || permissionMode === undefined) return;
    const supported = await resolveSupportedPermissionModes(providerId, warnings);
    if (supported === null) return;
    if (!supported.includes(permissionMode)) {
      const label = context === undefined ? "" : ` (${context})`;
      throw new Error(
        `Provider "${providerId}" does not support permission mode "${permissionMode}"${label}. Supported permission modes for "${providerId}": ${supported.join(", ")}.`,
      );
    }
  }

  /**
   * Resolve the effective worker-level fallback chain for a base (global) config
   * and an optional project override, preserving `sameSourcePair` metadata per
   * entry so `validateWorkerConfig` and `workerFor` stay in lockstep.
   *
   * Precedence:
   * - If the override has non-empty `fallbacks`, use that chain as-is.
   * - If the override only specifies single `fallback` (no `fallbacks`):
   *   - Complete `(providerId, model)` pair replaces the global fallback chain.
   *   - Partial patch merges layer-wise over `baseList[0]` for backwards compatibility.
   * - Otherwise inherit `base`'s normalized fallback chain.
   */
  function resolveEffectiveWorkerFallbacks(
    base: WorkerConfig | undefined,
    override: WorkerConfig | undefined,
  ): Array<{ exec: WorkerExecution; sameSourcePair: boolean }> {
    const baseList = normalizeFallbacks(base, false);
    if (override === undefined) {
      return baseList.map((exec) => ({ exec, sameSourcePair: true }));
    }
    const overrideList = normalizeFallbacks(override, false);
    if (override.fallbacks !== undefined) {
      if (overrideList.length > 0) {
        return overrideList.map((exec) => ({ exec, sameSourcePair: true }));
      }
      return baseList.map((exec) => ({ exec, sameSourcePair: true }));
    }
    if (isNonEmptyExecution(override.fallback)) {
      const cleaned = executionFields(override.fallback);
      if (cleaned.providerId !== undefined && cleaned.model !== undefined) {
        return [{ exec: cleaned, sameSourcePair: true }];
      }
      const merged = mergeExecutionLayers(baseList[0], cleaned);
      return isNonEmptyExecution(merged.exec)
        ? [{ exec: merged.exec, sameSourcePair: merged.sameSourcePair }]
        : [];
    }
    return baseList.map((exec) => ({ exec, sameSourcePair: true }));
  }

  /** True when `exec` matches an unchanged unavailable pair anywhere in `prevList`. */
  function isUnchangedUnavailableIn(
    exec: WorkerExecution | undefined,
    prevList: readonly WorkerExecution[],
  ): exec is WorkerExecution & { providerId: string; model: string } {
    return isUnavailableExplicitPair(exec) && prevList.some((prev) => sameProviderModelPair(exec, prev));
  }

  /**
   * Global executions need a complete pair; project overrides and presets may
   * inherit fields. Validate every configured id, fallback provider/model pair,
   * and effective permission mode across the merged configuration (including
   * inherited presets and their fallback chains).
   */
  async function validateWorkerConfig(
    next: WorkerConfig | null,
    requirePair: boolean,
    inheritedBase?: WorkerConfig,
    warnings?: string[],
    previousOwn?: WorkerConfig,
  ): Promise<void> {
    if (next === null) return;
    const execution = executionOf(next);
    const prevExecution = previousOwn === undefined ? undefined : executionOf(previousOwn);

    // Structural completeness checks run before any catalog refresh so malformed
    // payloads fail fast without hitting the SDK.
    if (
      Object.keys(execution).length > 0 &&
      requirePair &&
      (execution.providerId === undefined || execution.model === undefined)
    ) {
      throw new Error("A worker execution needs both a provider and a model.");
    }
    if (next.fallbacks !== undefined) {
      if (next.fallbacks.length > MAX_FALLBACKS) {
        throw new Error(
          `At most ${MAX_FALLBACKS} fallbacks may be configured (got ${next.fallbacks.length}).`,
        );
      }
      for (const entry of next.fallbacks) {
        if (
          isNonEmptyExecution(entry) &&
          (entry.providerId === undefined || entry.model === undefined)
        ) {
          throw new Error("A worker fallback needs both a provider and a model.");
        }
      }
    } else if (
      isNonEmptyExecution(next.fallback) &&
      requirePair &&
      (next.fallback.providerId === undefined || next.fallback.model === undefined)
    ) {
      throw new Error("A worker execution needs both a provider and a model.");
    }
    if (next.presets !== undefined) {
      for (const [presetName, preset] of Object.entries(next.presets)) {
        if (preset === undefined) continue;
        if (preset.fallbacks !== undefined && preset.fallbacks.length > MAX_FALLBACKS) {
          throw new Error(
            `Preset "${presetName}" may configure at most ${MAX_FALLBACKS} fallbacks (got ${preset.fallbacks.length}).`,
          );
        }
        const rawPresetFallbacks =
          preset.fallbacks !== undefined
            ? preset.fallbacks
            : isNonEmptyExecution(preset.fallback)
              ? [preset.fallback]
              : [];
        for (const entry of rawPresetFallbacks) {
          if (
            isNonEmptyExecution(entry) &&
            (entry.providerId === undefined || entry.model === undefined)
          ) {
            throw new Error(
              `Preset "${presetName}" fallback needs both a provider and a model.`,
            );
          }
        }
      }
    }

    const ownWorkerFallbacks = normalizeFallbacks(next, false);
    const prevOwnWorkerFallbacks = normalizeFallbacks(previousOwn, false);

    const computeLayers = (base: WorkerConfig | undefined) => {
      const globalWorkerLayer = base === undefined ? execution : executionOf(base);
      const projectWorkerLayer = base === undefined ? undefined : execution;
      const prevGlobalWorkerLayer = base === undefined ? prevExecution : executionOf(base);
      const prevProjectWorkerLayer = base === undefined ? undefined : prevExecution;

      const effectiveWorkerFallbacks =
        base === undefined
          ? ownWorkerFallbacks.map((exec) => ({ exec, sameSourcePair: true }))
          : resolveEffectiveWorkerFallbacks(base, next);
      const prevEffectiveWorkerFallbacks =
        base === undefined
          ? prevOwnWorkerFallbacks.map((exec) => ({ exec, sameSourcePair: true }))
          : resolveEffectiveWorkerFallbacks(base, previousOwn);

      const effectivePresets = { ...(base?.presets ?? {}), ...(next.presets ?? {}) };
      const prevEffectivePresets = { ...(base?.presets ?? {}), ...(previousOwn?.presets ?? {}) };
      return {
        base,
        globalWorkerLayer,
        projectWorkerLayer,
        prevGlobalWorkerLayer,
        prevProjectWorkerLayer,
        effectiveWorkerFallbacks,
        prevEffectiveWorkerFallbacks,
        effectivePresets,
        prevEffectivePresets,
      };
    };

    let layers = computeLayers(inheritedBase);

    function hasCatalogMiss(config: WorkerConfig): boolean {
      if (!catalogReady) return false;
      const mergedPrimary = mergeExecutionLayers(
        layers.globalWorkerLayer,
        layers.projectWorkerLayer,
      );
      const prevMergedPrimary = mergeExecutionLayers(
        layers.prevGlobalWorkerLayer,
        layers.prevProjectWorkerLayer,
      );
      if (Object.keys(execution).length > 0) {
        if (!isUnchangedUnavailablePair(execution, prevExecution) && isCatalogMiss(execution)) {
          return true;
        }
        const unchangedMergedPrimary =
          mergedPrimary.sameSourcePair &&
          isUnchangedUnavailablePair(mergedPrimary.exec, prevMergedPrimary.exec);
        if (!unchangedMergedPrimary && isCatalogMiss(mergedPrimary.exec)) {
          return true;
        }
      }
      const prevEffectiveFallbackExecs = layers.prevEffectiveWorkerFallbacks.map((e) => e.exec);
      if (ownWorkerFallbacks.length > 0) {
        for (const ownFb of ownWorkerFallbacks) {
          if (!isUnchangedUnavailableIn(ownFb, prevOwnWorkerFallbacks) && isCatalogMiss(ownFb)) {
            return true;
          }
        }
        for (const mergedFb of layers.effectiveWorkerFallbacks) {
          const unchangedMergedFallback =
            mergedFb.sameSourcePair &&
            isUnchangedUnavailableIn(mergedFb.exec, prevEffectiveFallbackExecs);
          if (!unchangedMergedFallback && isCatalogMiss(mergedFb.exec)) {
            return true;
          }
        }
      }
      for (const [presetName, preset] of Object.entries(layers.effectivePresets)) {
        if (preset === undefined) continue;
        const isOwnPreset = config.presets !== undefined && presetName in config.presets;
        const prevOwnPreset = isOwnPreset
          ? previousOwn?.presets?.[presetName as WorkerPresetName]
          : undefined;
        const prevOwnPresetExec = prevOwnPreset === undefined ? undefined : executionOf(prevOwnPreset);
        const prevEffectivePreset = layers.prevEffectivePresets[presetName as WorkerPresetName];
        const presetExec = executionOf(preset);
        if (
          isOwnPreset &&
          !isUnchangedUnavailablePair(presetExec, prevOwnPresetExec) &&
          isCatalogMiss(presetExec)
        ) {
          return true;
        }
        const mergedPresetPrimary = mergeExecutionLayers(
          layers.globalWorkerLayer,
          layers.projectWorkerLayer,
          presetExec,
        );
        const prevMergedPresetPrimary =
          prevEffectivePreset === undefined
            ? undefined
            : mergeExecutionLayers(
                layers.prevGlobalWorkerLayer,
                layers.prevProjectWorkerLayer,
                executionOf(prevEffectivePreset),
              );
        const unchangedPresetPrimary =
          mergedPresetPrimary.sameSourcePair &&
          (isUnchangedUnavailablePair(mergedPresetPrimary.exec, prevOwnPresetExec) ||
            isUnchangedUnavailablePair(mergedPresetPrimary.exec, prevMergedPrimary.exec) ||
            isUnchangedUnavailablePair(mergedPresetPrimary.exec, prevMergedPresetPrimary?.exec));
        if (!unchangedPresetPrimary && isCatalogMiss(mergedPresetPrimary.exec)) {
          return true;
        }
        if (isOwnPreset) {
          const prevOwnPresetFallbacks = normalizeFallbacks(prevOwnPreset, true);
          for (const presetFb of normalizeFallbacks(preset, true)) {
            if (
              !isUnchangedUnavailableIn(presetFb, prevOwnPresetFallbacks) &&
              isCatalogMiss(presetFb)
            ) {
              return true;
            }
          }
        }
      }
      return false;
    }

    if (hasCatalogMiss(next)) {
      await refreshWorkerCatalog();
      if (disposed || pluginAbort.signal.aborted) {
        throw new Error("Plugin disposed while refreshing worker catalog.");
      }
      if (inheritedBase !== undefined) {
        layers = computeLayers(live.worker);
      }
    }

    const {
      base: resolvedBase,
      globalWorkerLayer,
      projectWorkerLayer,
      prevGlobalWorkerLayer,
      prevProjectWorkerLayer,
      effectiveWorkerFallbacks,
      prevEffectiveWorkerFallbacks,
      effectivePresets,
      prevEffectivePresets,
    } = layers;

    if (Object.keys(execution).length > 0) {
      if (isUnchangedUnavailablePair(execution, prevExecution)) {
        warnKeptUnavailablePair(execution, "worker execution", warnings);
      } else {
        assertInCatalog(execution);
      }
    }

    /**
     * Validate a permission mode on save. For an unchanged kept pair on an
     * unavailable/unlisted provider whose effective permission mode is also
     * unchanged, skip the capability check and push a warning so unrelated
     * saves or unchanged re-saves are not blocked; newly entered or changed
     * values keep the fail-closed rule.
     */
    async function assertSavePermissionMode(
      effective: WorkerExecution,
      previousEffective: WorkerExecution | undefined,
      permissionMode: PermissionMode | undefined,
      previousPermissionMode: PermissionMode | undefined,
      context: string,
    ): Promise<void> {
      if (effective.providerId === undefined || permissionMode === undefined) return;
      if (
        isUnavailableExplicitPair(effective) &&
        sameProviderModelPair(effective, previousEffective) &&
        permissionMode === previousPermissionMode
      ) {
        const warning = `Provider "${effective.providerId}" ${providerUnavailableDetail(effective.providerId)}; skipping permissionMode capability check for unchanged ${context} "${effective.providerId}/${effective.model}".`;
        bb.log.warn(warning);
        pushWarning(warnings, warning);
        return;
      }
      await assertSupportedPermissionMode(effective.providerId, permissionMode, context, warnings);
    }

    const effectiveWorkerExec = effectivePrimaryExecution(
      { globalWorker: globalWorkerLayer, projectWorker: projectWorkerLayer },
      false,
    );
    const prevEffectiveWorkerExec = effectivePrimaryExecution(
      { globalWorker: prevGlobalWorkerLayer, projectWorker: prevProjectWorkerLayer },
      false,
    );
    const workerPermission = effectiveWorkerExec.permissionMode;
    const prevWorkerPermission = prevEffectiveWorkerExec.permissionMode;
    const effectiveExecPermission =
      execution.permissionMode ??
      (execution.providerId !== undefined || execution.model !== undefined
        ? resolvedBase?.permissionMode
        : undefined);
    await assertSavePermissionMode(
      effectiveWorkerExec,
      prevEffectiveWorkerExec,
      effectiveExecPermission,
      prevWorkerPermission,
      "worker execution",
    );

    const prevEffectiveWorkerFallbackExecs = prevEffectiveWorkerFallbacks.map((e) => e.exec);
    const prevReconciledWorkerFallbacks = prevEffectiveWorkerFallbacks.map(
      ({ exec, sameSourcePair }) => reconcile(exec, sameSourcePair, false),
    );
    if (ownWorkerFallbacks.length > 0) {
      const warnedOwnPairs: WorkerExecution[] = [];
      for (const ownFb of ownWorkerFallbacks) {
        if (isUnchangedUnavailableIn(ownFb, prevOwnWorkerFallbacks)) {
          warnKeptUnavailablePair(ownFb, "worker fallback", warnings);
          warnedOwnPairs.push(ownFb);
        } else {
          assertInCatalog(ownFb);
        }
      }
      for (const mergedFb of effectiveWorkerFallbacks) {
        if (
          mergedFb.sameSourcePair &&
          isUnchangedUnavailableIn(mergedFb.exec, prevEffectiveWorkerFallbackExecs)
        ) {
          if (!warnedOwnPairs.some((warned) => sameProviderModelPair(warned, mergedFb.exec))) {
            warnKeptUnavailablePair(mergedFb.exec, "worker fallback", warnings);
          }
        } else {
          assertFallbackProviderModelMatch(
            mergedFb.exec,
            "worker fallback",
            warnings,
            prevEffectiveWorkerFallbackExecs.some((prev) =>
              sameProviderModelPair(mergedFb.exec, prev),
            ),
          );
        }
      }
    }
    const reconciledWorkerFallbacks = effectiveWorkerFallbacks.map(({ exec, sameSourcePair }) =>
      reconcile(exec, sameSourcePair, false),
    );
    if (
      reconciledWorkerFallbacks.length > 0 &&
      (ownWorkerFallbacks.length > 0 || execution.permissionMode !== undefined)
    ) {
      for (const reconciledFb of reconciledWorkerFallbacks) {
        const prevMatch = prevReconciledWorkerFallbacks.find((prev) =>
          sameProviderModelPair(reconciledFb, prev),
        );
        const fallbackPermission = reconciledFb.permissionMode ?? workerPermission;
        const prevFallbackPermission =
          prevMatch === undefined ? undefined : (prevMatch.permissionMode ?? prevWorkerPermission);
        await assertSavePermissionMode(
          reconciledFb,
          prevMatch,
          fallbackPermission,
          prevFallbackPermission,
          "worker fallback",
        );
      }
    }

    // Validate every effective preset after the merge (both own and inherited),
    // using the exact same layer merge as delegation so save-time checks and
    // runtime execution cannot drift.
    for (const [presetName, preset] of Object.entries(effectivePresets)) {
      const isOwnPreset = next.presets !== undefined && presetName in next.presets;
      const prevOwnPreset = isOwnPreset
        ? previousOwn?.presets?.[presetName as WorkerPresetName]
        : undefined;
      const prevOwnPresetExec = prevOwnPreset === undefined ? undefined : executionOf(prevOwnPreset);
      const prevEffectivePreset = prevEffectivePresets[presetName as WorkerPresetName];
      const prevEffectivePresetExec =
        prevEffectivePreset === undefined
          ? undefined
          : effectivePrimaryExecution(
              {
                globalWorker: prevGlobalWorkerLayer,
                projectWorker: prevProjectWorkerLayer,
                presetExec: executionOf(prevEffectivePreset),
              },
              false,
            );
      const presetExec = executionOf(preset);
      if (isOwnPreset) {
        if (isUnchangedUnavailablePair(presetExec, prevOwnPresetExec)) {
          warnKeptUnavailablePair(presetExec, `preset "${presetName}"`, warnings);
        } else {
          assertInCatalog(presetExec);
        }
      }
      const effectivePresetExec = effectivePrimaryExecution(
        {
          globalWorker: globalWorkerLayer,
          projectWorker: projectWorkerLayer,
          presetExec,
        },
        false,
      );
      await assertSavePermissionMode(
        effectivePresetExec,
        prevEffectivePresetExec,
        effectivePresetExec.permissionMode,
        prevEffectivePresetExec?.permissionMode,
        `preset "${presetName}"`,
      );

      const presetFallbacks = normalizeFallbacks(preset, true);
      const prevOwnPresetFallbacks = normalizeFallbacks(prevOwnPreset, true);
      const prevEffectivePresetFallbacks = normalizeFallbacks(prevEffectivePreset, true);
      if (presetFallbacks.length > 0) {
        for (const presetFb of presetFallbacks) {
          if (isOwnPreset) {
            if (presetFb.providerId === undefined || presetFb.model === undefined) {
              throw new Error(
                `Preset "${presetName}" fallback needs both a provider and a model.`,
              );
            }
            if (isUnchangedUnavailableIn(presetFb, prevOwnPresetFallbacks)) {
              warnKeptUnavailablePair(
                presetFb,
                `preset "${presetName}" fallback`,
                warnings,
              );
            } else {
              assertInCatalog(presetFb);
              assertFallbackProviderModelMatch(
                presetFb,
                `preset "${presetName}" fallback`,
                warnings,
                prevOwnPresetFallbacks.some((prev) => sameProviderModelPair(presetFb, prev)),
              );
            }
          }
          const mergedPresetFallback = mergeExecutionLayers(effectivePresetExec, presetFb);
          const reconciledPresetFallback = reconcile(
            mergedPresetFallback.exec,
            mergedPresetFallback.sameSourcePair,
            false,
          );
          const prevMatchedPresetFb = prevEffectivePresetFallbacks.find((prev) =>
            sameProviderModelPair(presetFb, prev),
          );
          const prevMergedPresetFallback =
            prevEffectivePreset !== undefined && prevMatchedPresetFb !== undefined
              ? mergeExecutionLayers(prevEffectivePresetExec, prevMatchedPresetFb)
              : undefined;
          const prevReconciledPresetFallback =
            prevMergedPresetFallback === undefined
              ? undefined
              : reconcile(
                  prevMergedPresetFallback.exec,
                  prevMergedPresetFallback.sameSourcePair,
                  false,
                );
          await assertSavePermissionMode(
            reconciledPresetFallback,
            prevReconciledPresetFallback,
            reconciledPresetFallback.permissionMode,
            prevReconciledPresetFallback?.permissionMode,
            `preset "${presetName}" fallback`,
          );
        }
      } else if (reconciledWorkerFallbacks.length > 0) {
        // A preset without its own fallback chain retries on the worker-level
        // fallback chain, inheriting this preset's permission unless a fallback sets one.
        for (const reconciledWorkerFallback of reconciledWorkerFallbacks) {
          const mergedWorkerRetry = mergeExecutionLayers(
            effectivePresetExec,
            reconciledWorkerFallback,
          );
          const reconciledWorkerRetry = reconcile(
            mergedWorkerRetry.exec,
            mergedWorkerRetry.sameSourcePair,
            false,
          );
          const prevMatchedWorkerFb = prevReconciledWorkerFallbacks.find((prev) =>
            sameProviderModelPair(reconciledWorkerFallback, prev),
          );
          const prevMergedWorkerRetry =
            prevEffectivePresetExec !== undefined && prevMatchedWorkerFb !== undefined
              ? mergeExecutionLayers(prevEffectivePresetExec, prevMatchedWorkerFb)
              : undefined;
          const prevReconciledWorkerRetry =
            prevMergedWorkerRetry === undefined
              ? undefined
              : reconcile(
                  prevMergedWorkerRetry.exec,
                  prevMergedWorkerRetry.sameSourcePair,
                  false,
                );
          await assertSavePermissionMode(
            reconciledWorkerRetry,
            prevReconciledWorkerRetry,
            reconciledWorkerRetry.permissionMode,
            prevReconciledWorkerRetry?.permissionMode,
            "worker fallback",
          );
        }
      }
    }
  }

  async function setWorkerConfig(
    next: WorkerConfig | null,
    warnings?: string[],
  ): Promise<WorkerConfig> {
    await validateWorkerConfig(next, true, undefined, warnings, live.worker);
    const reconciledPresets = next === null ? undefined : reconcilePresets(next.presets);
    const fallbackFields =
      next === null
        ? {}
        : canonicalFallbackFields(reconcileFallbacks(normalizeFallbacks(next, false), false));
    const rotation =
      next !== null && isOneOf(MODEL_ROTATION_MODES, next.modelRotation)
        ? { modelRotation: next.modelRotation }
        : {};
    const stored: WorkerConfig =
      next === null
        ? {}
        : {
            ...reconcile(executionOf(next), true),
            ...fallbackFields,
            ...rotation,
            ...(reconciledPresets === undefined ? {} : { presets: reconciledPresets }),
          };
    await bb.storage.kv.set(WORKER_KEY, stored);
    // Discovery may have finished while this provisional write was in flight.
    live.worker = storedWorkerConfig(stored);
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
    return live.worker;
  }

  /**
   * The project rules the user appended. Held in memory as well as storage
   * because `bb.agents.configure` is synchronous and cannot await a read.
   */
  let extraInstructions = readExtra(await bb.storage.kv.get<unknown>(CONTRACT_KEY));

  /** The appended rules out of a stored record, or "" when there are none. */
  function readExtra(stored: unknown): string {
    if (stored === null || typeof stored !== "object") return "";
    const value = (stored as Record<string, unknown>).extra;
    return typeof value === "string" ? value : "";
  }

  /** Replace the appended rules. An empty string clears them. */
  async function setExtraInstructions(next: string): Promise<string> {
    const text = next.trim();
    if (text.length > EXTRA_INSTRUCTION_LIMIT) {
      throw new Error(
        `Project rules are capped at ${EXTRA_INSTRUCTION_LIMIT} characters so the contract stays inside the ${INSTRUCTION_LIMIT}-character limit; that text is ${text.length}.`,
      );
    }
    await bb.storage.kv.set(CONTRACT_KEY, { extra: text });
    extraInstructions = text;
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
    return text;
  }

  /**
   * Per-project overrides, held in memory beside the globals for the same reason:
   * `bb.agents.configure` is synchronous and cannot await a read. A project with no
   * record inherits every field, so an install that never scopes anything behaves
   * exactly as before.
   */
  const projectSettings: Record<string, Partial<OrchestratorSettings>> = {};
  const projectWorker: Record<string, WorkerConfig> = {};
  const projectRules: Record<string, string> = {};

  /** The settings one project's threads run under: its overrides over the globals. */
  function settingsFor(projectId: string | null | undefined): SettingsView {
    const override = projectId === null || projectId === undefined ? undefined : projectSettings[projectId];
    return override === undefined ? globalsView() : sanitizedSettings(override, globalsView());
  }

  /**
   * One scope's settings as the settings section reads them: the effective values,
   * the globals they resolve over, and the fields this scope overrides rather than
   * inherits. Global scope overrides nothing.
   */
  function scopeSettings(projectId: string | null): ScopeSettingsDto {
    return {
      values: settingsFor(projectId),
      global: globalsView(),
      overridden: projectId === null ? [] : Object.keys(projectSettings[projectId] ?? {}),
    };
  }

  /**
   * The worker configuration a project's delegations use. Merged per field for
   * top-level execution, per chain/partial-single-fallback rules for worker
   * fallbacks, overridden for `modelRotation`, and replaced whole per kind for
   * presets (fallbacks and `modelRotation` included).
   */
  function workerFor(projectId: string | null | undefined): WorkerConfig {
    const override = projectId === null || projectId === undefined ? undefined : projectWorker[projectId];
    if (override === undefined) return live.worker;
    const effectiveExec = effectivePrimaryExecution(
      { globalWorker: executionOf(live.worker), projectWorker: executionOf(override) },
      false,
    );
    const effectiveFallbacks = resolveEffectiveWorkerFallbacks(live.worker, override).map(
      ({ exec, sameSourcePair }) => reconcile(exec, sameSourcePair, false),
    );
    const fallbackFields = canonicalFallbackFields(effectiveFallbacks);
    const effectiveRotation = override.modelRotation ?? live.worker.modelRotation;
    const mergedPresets = { ...(live.worker.presets ?? {}), ...(override.presets ?? {}) };
    return {
      ...effectiveExec,
      ...fallbackFields,
      ...(effectiveRotation === undefined ? {} : { modelRotation: effectiveRotation }),
      ...(Object.keys(mergedPresets).length === 0 ? {} : { presets: mergedPresets }),
    };
  }

  /** The appended project rules for one project, or the global ones when it has none. */
  function rulesFor(projectId: string | null | undefined): string {
    const stored = projectId === null || projectId === undefined ? undefined : projectRules[projectId];
    return stored ?? extraInstructions;
  }

  /** Store the settings overrides for one project. A field removed here inherits again. */
  async function writeProjectSettings(projectId: string, next: Partial<OrchestratorSettings>): Promise<SettingsView> {
    if (Object.keys(next).length === 0) delete projectSettings[projectId];
    else projectSettings[projectId] = next;
    await bb.storage.kv.set(PROJECT_SETTINGS_KEY, projectSettings);
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
    return settingsFor(projectId);
  }

  /** Store one project's worker configuration. Null hands it back to the global value. */
  async function writeProjectWorker(
    projectId: string,
    next: WorkerConfig | null,
    warnings?: string[],
  ): Promise<WorkerConfig> {
    await validateWorkerConfig(next, false, live.worker, warnings, projectWorker[projectId]);
    if (next === null || Object.keys(next).length === 0) delete projectWorker[projectId];
    else {
      const reconciledPresets = reconcilePresets(next.presets);
      const fallbackFields = canonicalFallbackFields(
        reconcileFallbacks(normalizeFallbacks(next, false), false),
      );
      const rotation = isOneOf(MODEL_ROTATION_MODES, next.modelRotation)
        ? { modelRotation: next.modelRotation }
        : {};
      const stored: WorkerConfig = {
        ...reconcile(executionOf(next), true),
        ...fallbackFields,
        ...rotation,
        ...(reconciledPresets === undefined ? {} : { presets: reconciledPresets }),
      };
      if (Object.keys(stored).length === 0) delete projectWorker[projectId];
      else projectWorker[projectId] = stored;
    }
    await bb.storage.kv.set(PROJECT_WORKER_KEY, projectWorker);
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
    return workerFor(projectId);
  }

  /** Store one project's appended rules. An empty string hands it back to the global value. */
  async function writeProjectRules(projectId: string, next: string): Promise<string> {
    const text = next.trim();
    if (text.length > EXTRA_INSTRUCTION_LIMIT) {
      throw new Error(
        `Project rules are capped at ${EXTRA_INSTRUCTION_LIMIT} characters so the contract stays inside the ${INSTRUCTION_LIMIT}-character limit; that text is ${text.length}.`,
      );
    }
    if (text === "") delete projectRules[projectId];
    else projectRules[projectId] = text;
    await bb.storage.kv.set(PROJECT_RULES_KEY, projectRules);
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
    return text;
  }

  /** Load every project override once, before any thread can be governed by it. */
  async function loadProjectOverrides(): Promise<void> {
    const storedSettings = await bb.storage.kv.get<unknown>(PROJECT_SETTINGS_KEY);
    if (storedSettings !== null && typeof storedSettings === "object") {
      for (const [projectId, value] of Object.entries(storedSettings as Record<string, unknown>)) {
        if (value === null || typeof value !== "object") continue;
        projectSettings[projectId] = value as Partial<OrchestratorSettings>;
      }
    }
    const storedWorker = await bb.storage.kv.get<unknown>(PROJECT_WORKER_KEY);
    if (storedWorker !== null && typeof storedWorker === "object") {
      for (const [projectId, value] of Object.entries(storedWorker as Record<string, unknown>)) {
        if (value === null || typeof value !== "object") continue;
        projectWorker[projectId] = storedWorkerConfig(value, {
          allowPartialSingleFallback: true,
        });
      }
    }
    const storedRules = await bb.storage.kv.get<unknown>(PROJECT_RULES_KEY);
    if (storedRules !== null && typeof storedRules === "object") {
      for (const [projectId, value] of Object.entries(storedRules as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim() !== "") projectRules[projectId] = value;
      }
    }
  }

  /** The project a thread belongs to, or null when the thread cannot be read. */
  async function projectOfThread(threadId: string): Promise<string | null> {
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      return typeof thread.projectId === "string" ? thread.projectId : null;
    } catch {
      return null;
    }
  }

  /**
   * The exact text `bb.agents.configure` injects for one thread. Pass a null
   * thread for the text a thread that has not run yet would receive. Exposed so
   * the contract can be read instead of guessed at.
   */
  async function contractText(threadId: string | null, projectId?: string | null): Promise<string> {
    const state = threadId === null ? undefined : await getState(threadId);
    const project = projectId === undefined && threadId !== null ? await projectOfThread(threadId) : projectId ?? null;
    const settings = settingsFor(project);
    const enforcement = effectiveEnforcement(state) ?? settings.enforcement;
    const reminders =
      state === undefined || state.violations.length === 0
        ? undefined
        : state.violations.slice(-5).map((violation) => violation.detail);
    return buildInstructions({
      enforcement: enforcement ?? settings.enforcement,
      allowReadCommands: settings.allowReadCommands,
      reminders,
      workerConfig: workerFor(project),
      extra: rulesFor(project),
      preset: settings.contractPreset,
      modelPolicy: settings.workerModelPolicy,
      workspace: settings.workerWorkspace,
      subagents: settings.orchestratorSubagents,
    });
  }

  globalSettings = readGlobals(await bb.storage.kv.get<unknown>(GLOBAL_SETTINGS_KEY));
  applySettings(globalSettings);
  live.worker = storedWorkerConfig(await bb.storage.kv.get<unknown>(WORKER_KEY));
  await loadProjectOverrides();
  {
    const stored = await bb.storage.kv.get<{ enabledAtMs?: unknown }>(DEFAULT_KEY);
    const storedAt =
      stored !== undefined && typeof stored.enabledAtMs === "number" ? stored.enabledAtMs : null;
    if (live.defaultForNewThreads) {
      // A default switched on by an older build, or during a crash between the
      // settings write and this one, has no recorded moment: claim now, so only
      // threads created from here on are caught by it.
      live.defaultEnabledAtMs = storedAt ?? Date.now();
      if (storedAt === null) await persistDefaultEnabledAt();
    } else {
      live.defaultEnabledAtMs = 0;
    }
  }

  // --- state store ---------------------------------------------------------
  //
  // Authoritative per-thread state lives in this plugin's KV, which the thread's
  // own agent cannot write. Thread metadata carries a mirror of it only because
  // `bb.agents.configure` is synchronous and metadata is its only per-thread
  // input. The dispatch hook rewrites the mirror before every turn.

  let cache: Record<string, ThreadState> | null = null;
  let mutationQueue: Promise<unknown> = Promise.resolve();

  /**
   * Claims this process has made but not yet recorded. A cap check that counted
   * only the recorded delegations would let two simultaneous claims both pass,
   * so in-flight claims are counted too. `turn` tracks the ones that count
   * toward the per-turn cap, which excludes check units and retries.
   */
  const pendingClaims = new Map<string, { parallel: number; turn: number }>();

  function reserveClaim(threadId: string, countPerTurn: boolean): void {
    const counts = pendingClaims.get(threadId) ?? { parallel: 0, turn: 0 };
    pendingClaims.set(threadId, {
      parallel: counts.parallel + 1,
      turn: counts.turn + (countPerTurn ? 1 : 0),
    });
  }

  function releaseClaim(threadId: string, countPerTurn: boolean): void {
    const counts = pendingClaims.get(threadId) ?? { parallel: 0, turn: 0 };
    const next = {
      parallel: Math.max(0, counts.parallel - 1),
      turn: Math.max(0, counts.turn - (countPerTurn ? 1 : 0)),
    };
    if (next.parallel === 0 && next.turn === 0) pendingClaims.delete(threadId);
    else pendingClaims.set(threadId, next);
  }

  /**
   * Run `work` in the same queue as the state writes, so a check that reads the
   * state cannot interleave with another claim on the same thread. A failed
   * unit rejects its caller without wedging the queue.
   */
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const queued = mutationQueue.then(work, work);
    mutationQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async function readAll(): Promise<Record<string, ThreadState>> {
    if (cache !== null) return cache;
    // A corrupt or unreadable store must not throw out of a read: every caller
    // (the toggle, the dispatch hook, the watchdog, the contract builder) treats
    // "no row" as an ordinary state, so degrade to an empty map and log.
    let rows: Record<string, unknown> = {};
    try {
      const stored = await bb.storage.kv.get<unknown>(STATE_KEY);
      if (stored === undefined || stored === null) {
        rows = {};
      } else if (typeof stored === "object" && !Array.isArray(stored)) {
        rows = stored as Record<string, unknown>;
      } else {
        bb.log.warn(
          `stored state is not an object (${Array.isArray(stored) ? "array" : typeof stored}); starting empty`,
        );
      }
    } catch (cause) {
      bb.log.warn(`state read failed; starting empty: ${String(cause)}`);
    }
    // Normalize here, not only in getState and mutateState: every reader shares this
    // cache, including the agent-configuration path, and a row written by an older
    // build must not reach a caller with a missing array.
    const loaded = Object.fromEntries(
      Object.entries(rows).map(([threadId, state]) => [
        threadId,
        // The store is untyped input: `normalize` is what turns a foreign shape
        // into the row this build expects.
        normalize(state as ThreadState | null | undefined),
      ]),
    );
    // A read already in flight can resolve after a write landed, with a snapshot
    // older than the cache. Adopting it would resurrect the pre-write map in
    // memory, and the next mutation would persist that stale map over the write.
    if (cache === null) cache = loaded;
    return cache;
  }

  /**
   * Fill in fields added after a state row was written, and tolerate a row that is
   * not the shape this build writes at all: a thread enabled by an older build, or
   * a foreign value in the store, must not crash a scan or an RPC read. That
   * covers the array *elements* too: a stored `violations: [null]` reaches
   * `violation.detail` in the contract and the RPC output, so a bad element is
   * dropped rather than passed on.
   */
  function normalize(state: ThreadState | null | undefined): ThreadState {
    if (state === null || state === undefined) return emptyState(Date.now());
    const { nudgeCount: legacyNudgeCount, ...rest } = state as ThreadState & {
      nudgeCount?: unknown;
    };
    const hasSplitCounters =
      typeof state.violationNudges === "number" || typeof state.reviewNudges === "number";
    const migratedViolations =
      !hasSplitCounters && typeof legacyNudgeCount === "number" && Number.isFinite(legacyNudgeCount)
        ? Math.max(0, legacyNudgeCount)
        : 0;
    const delegations = sanitizeElements(state.delegations, delegationSchema).map((delegation) => ({
      ...delegation,
      task: capStoredText(delegation.task),
      ...(delegation.notes == null ? {} : { notes: capStoredText(delegation.notes) }),
      ...(delegation.failure == null ? {} : { failure: capStoredText(delegation.failure) }),
    }));
    return {
      ...rest,
      enabled: state.enabled === true,
      enforcement:
        state.enforcement === "instruct" || state.enforcement === "guard" || state.enforcement === "block"
          ? state.enforcement
          : null,
      enabledAt: typeof state.enabledAt === "string" ? state.enabledAt : null,
      violations: sanitizeElements(state.violations, violationSchema),
      seenRowIds: sanitizeElements(state.seenRowIds, z.string()),
      delegations,
      graceTurnIds: sanitizeElements(state.graceTurnIds, z.string()),
      lastReviewNudge: typeof state.lastReviewNudge === "string" ? state.lastReviewNudge : null,
      touchedAt: typeof state.touchedAt === "number" && Number.isFinite(state.touchedAt) ? state.touchedAt : 0,
      turnStartedAt: typeof state.turnStartedAt === "number" ? state.turnStartedAt : 0,
      graceSlots: typeof state.graceSlots === "number" ? state.graceSlots : 1,
      lastSeq: typeof state.lastSeq === "number" ? state.lastSeq : 0,
      violationNudges:
        typeof state.violationNudges === "number" ? state.violationNudges : migratedViolations,
      reviewNudges: typeof state.reviewNudges === "number" ? state.reviewNudges : 0,
    };
  }

  async function persist(next: Record<string, ThreadState>): Promise<void> {
    await bb.storage.kv.set(STATE_KEY, next);
    cache = next;
    bb.realtime.publish(STATE_CHANGED, { at: Date.now() });
  }

  function emptyState(now: number): ThreadState {
    return {
      enabled: false,
      enforcement: null,
      enabledAt: null,
      touchedAt: now,
      violations: [],
      seenRowIds: [],
      lastSeq: 0,
      graceTurnIds: [],
      graceSlots: 1,
      violationNudges: 0,
      reviewNudges: 0,
      lastNudgeTurnId: null,
      lastStopTurnId: null,
      delegations: [],
      turnStartedAt: 0,
      lastReviewNudge: null,
    };
  }

  async function getState(threadId: string): Promise<ThreadState | undefined> {
    const all = await readAll();
    const stored = all[threadId];
    return stored === undefined ? undefined : normalize(stored);
  }

  function mutateState(
    threadId: string,
    update: (current: ThreadState, existed: boolean) => ThreadState | null,
  ): Promise<ThreadState | undefined> {
    // Serialize the read as well as the write: parallel delegations and thread
    // toggles must derive their updates from the preceding committed state.
    return enqueue(async () => {
      const all = { ...(await readAll()) };
      const existed = Object.prototype.hasOwnProperty.call(all, threadId);
      const current = normalize(existed ? all[threadId]! : emptyState(Date.now()));
      const next = update(current, existed);
      if (next === null) {
        if (!existed) return undefined;
        delete all[threadId];
        await persist(prune(all, inFlightThreads(threadId)));
        return undefined;
      }
      next.touchedAt = Date.now();
      setRow(all, threadId, next);
      missingMirror.delete(threadId);
      const pruned = prune(all, inFlightThreads(threadId));
      await persist(pruned);
      return pruned[threadId] ?? next;
    });
  }

  function clearViolations(threadId: string): Promise<ThreadState | undefined> {
    return mutateState(threadId, (current) => ({
      ...current,
      violations: [],
      violationNudges: 0,
      reviewNudges: 0,
      lastNudgeTurnId: null,
      lastStopTurnId: null,
      // The review reminder is a correction counter too. Leaving its marker here
      // would mute the gate for the same workers while the cap said there were
      // reminders left to spend.
      lastReviewNudge: null,
    }));
  }

  /**
   * The threads a prune must not evict: the one this write is about, and any
   * thread whose scan is queued or running. Dropping a scanning thread would
   * lose its cursor and re-report work the next scan already classified.
   */
  function inFlightThreads(threadId: string): string[] {
    return [threadId, ...scanning, ...pendingRescan, ...scanTimers.keys()];
  }

  /**
   * Store a row as an own data property. A plain `map[threadId] = row` treats
   * the key `__proto__` as the object's prototype setter instead, so that row
   * would disappear from `Object.keys`/`JSON.stringify` and the map would start
   * inheriting the row's fields. A hostile or stale store can carry such a key.
   */
  function setRow(map: Record<string, ThreadState>, threadId: string, state: ThreadState): void {
    Object.defineProperty(map, threadId, {
      value: state,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  /** Settled delegations retained per thread during the initial soft-trim pass. */
  const RETAINED_SETTLED_IN_SOFT_TRIM = 5;

  function hasActiveDelegations(state: ThreadState): boolean {
    return state.delegations.some(needsAttention);
  }

  /**
   * Drop the oldest items from `items` until at least `targetBytes` of JSON
   * payload are freed, skipping any item `keep` returns true for.
   */
  function dropOldestToFree<T>(
    items: readonly T[],
    targetBytes: number,
    keep: (item: T, index: number) => boolean = () => false,
  ): { items: T[]; dropped: number } {
    let freed = 0;
    const removed = new Set<number>();
    for (let index = 0; index < items.length && freed < targetBytes; index += 1) {
      const item = items[index]!;
      if (keep(item, index)) continue;
      removed.add(index);
      freed += byteLength(item) + 1;
    }
    if (removed.size === 0) return { items: items as T[], dropped: 0 };
    return {
      items: items.filter((_, index) => !removed.has(index)),
      dropped: removed.size,
    };
  }

  /**
   * Evict threads matching `eligible` (disabled before enabled, then oldest
   * `touchedAt` first) until `out` is within both `maxCount` and `maxBytes`.
   */
  function evictThreads(
    out: Record<string, ThreadState>,
    eligible: (id: string, state: ThreadState) => boolean,
    maxCount: number,
    maxBytes: number,
  ): string[] {
    const order = Object.keys(out).sort(
      (a, b) =>
        Number(out[a]!.enabled) - Number(out[b]!.enabled) ||
        (out[a]!.touchedAt ?? 0) - (out[b]!.touchedAt ?? 0),
    );
    const dropped: string[] = [];
    let count = Object.keys(out).length;
    let bytes = byteLength(out);
    for (const id of order) {
      if (count <= maxCount && bytes <= maxBytes) break;
      const state = out[id]!;
      if (!eligible(id, state)) continue;
      delete out[id];
      missingMirror.delete(id);
      dropped.push(id);
      count -= 1;
      bytes = byteLength(out);
    }
    return dropped;
  }

  /**
   * Trim non-essential history across all threads (oldest `touchedAt` first) to
   * bring `out` within `MAX_STATE_BYTES` without dropping any thread or any
   * in-flight/verdict-owed delegation:
   *   - step 2: trim older settled delegations (keeping a recent window), then
   *     `seenRowIds`, then `violations`;
   *   - step 3: trim all remaining settled delegations, then oversized
   *     `lastReviewNudge` (> 200 chars) and `graceTurnIds`.
   */
  function trimToBudget(out: Record<string, ThreadState>): string[] {
    let currentBytes = byteLength(out);
    if (currentBytes <= MAX_STATE_BYTES) return [];
    const actions: string[] = [];
    const order = Object.keys(out).sort(
      (a, b) =>
        Number(out[a]!.enabled) - Number(out[b]!.enabled) ||
        (out[a]!.touchedAt ?? 0) - (out[b]!.touchedAt ?? 0),
    );

    // Step 2a: trim older settled delegations, keeping a small recent tail per thread.
    for (const id of order) {
      if (currentBytes <= MAX_STATE_BYTES) break;
      const row = out[id]!;
      const settledIndices = row.delegations
        .map((delegation, index) => (needsAttention(delegation) ? -1 : index))
        .filter((index) => index >= 0);
      if (settledIndices.length <= RETAINED_SETTLED_IN_SOFT_TRIM) continue;
      const keepRecent = new Set(settledIndices.slice(-RETAINED_SETTLED_IN_SOFT_TRIM));
      const { items, dropped } = dropOldestToFree(
        row.delegations,
        currentBytes - MAX_STATE_BYTES,
        (delegation, index) => needsAttention(delegation) || keepRecent.has(index),
      );
      if (dropped > 0) {
        setRow(out, id, { ...row, delegations: items });
        actions.push(`trimmed ${dropped} settled delegation(s) from ${id}`);
        currentBytes = byteLength(out);
      }
    }

    // Step 2b: trim oldest seenRowIds across all threads.
    for (const id of order) {
      if (currentBytes <= MAX_STATE_BYTES) break;
      const row = out[id]!;
      if (row.seenRowIds.length === 0) continue;
      const { items, dropped } = dropOldestToFree(row.seenRowIds, currentBytes - MAX_STATE_BYTES);
      if (dropped > 0) {
        setRow(out, id, { ...row, seenRowIds: items });
        actions.push(`trimmed ${dropped} seenRowId(s) from ${id}`);
        currentBytes = byteLength(out);
      }
    }

    // Step 2c: trim oldest violations across all threads.
    for (const id of order) {
      if (currentBytes <= MAX_STATE_BYTES) break;
      const row = out[id]!;
      if (row.violations.length === 0) continue;
      const { items, dropped } = dropOldestToFree(row.violations, currentBytes - MAX_STATE_BYTES);
      if (dropped > 0) {
        setRow(out, id, { ...row, violations: items });
        actions.push(`trimmed ${dropped} violation(s) from ${id}`);
        currentBytes = byteLength(out);
      }
    }

    // Step 3: trim any remaining settled delegations, then oversized markers.
    for (const id of order) {
      if (currentBytes <= MAX_STATE_BYTES) break;
      const row = out[id]!;
      const { items, dropped } = dropOldestToFree(
        row.delegations,
        currentBytes - MAX_STATE_BYTES,
        (delegation) => needsAttention(delegation),
      );
      if (dropped > 0) {
        setRow(out, id, { ...row, delegations: items });
        actions.push(`trimmed ${dropped} remaining settled delegation(s) from ${id}`);
        currentBytes = byteLength(out);
      }
    }
    for (const id of order) {
      if (currentBytes <= MAX_STATE_BYTES) break;
      let row = out[id]!;
      if (row.lastReviewNudge !== null && row.lastReviewNudge.length > 200) {
        row = { ...row, lastReviewNudge: null };
        setRow(out, id, row);
        actions.push(`cleared oversized lastReviewNudge on ${id}`);
        currentBytes = byteLength(out);
      }
      if (currentBytes > MAX_STATE_BYTES && row.graceTurnIds.length > 0) {
        row = { ...row, graceTurnIds: [] };
        setRow(out, id, row);
        actions.push(`cleared graceTurnIds on ${id}`);
        currentBytes = byteLength(out);
      }
    }

    return actions;
  }

  /**
   * Keep the persisted state map within `MAX_THREADS` and `MAX_STATE_BYTES`.
   * Pruning runs in five ordered stages, preserving protected threads
   * (`protectedIds` and the newest touched thread) and every in-flight
   * (`status === null`) or verdict-owed delegation through stages 1–4:
   *   1. Drop unprotected disabled records with nothing in flight or owed.
   *   2. Trim older settled delegation history, `seenRowIds`, and `violations`
   *      across all threads (oldest first).
   *   3. Trim all remaining settled delegations and oversized markers.
   *   4. Drop the least-recently-active unprotected enabled threads with
   *      nothing in flight or owed.
   *   5. Last resort: trim remaining fields/delegations or drop any remaining
   *      threads (unprotected first) until within both caps, logging an error.
   */
  function prune(
    all: Record<string, ThreadState>,
    protectedIds: readonly string[],
  ): Record<string, ThreadState> {
    const ids = Object.keys(all);
    if (ids.length <= MAX_THREADS && byteLength(all) <= MAX_STATE_BYTES) return all;

    const out: Record<string, ThreadState> = {};
    for (const id of ids) setRow(out, id, all[id]!);

    const keep = new Set(protectedIds);
    const newest = ids.reduce<string | undefined>(
      (best, id) =>
        best === undefined || (all[id]!.touchedAt ?? 0) > (all[best]!.touchedAt ?? 0) ? id : best,
      undefined,
    );
    if (newest !== undefined) keep.add(newest);

    // 1. Drop unprotected disabled records that have nothing in flight or owed.
    const droppedDisabled = evictThreads(
      out,
      (id, state) => !state.enabled && !keep.has(id) && !hasActiveDelegations(state),
      MAX_THREADS,
      MAX_STATE_BYTES,
    );

    // 2 & 3. Trim settled delegation history, seenRowIds, violations, then
    // remaining settled delegations and oversized markers across all threads.
    const trimActions = trimToBudget(out);

    // 4. Only now drop the least-recently-active unprotected enabled threads
    // with nothing in flight or owed.
    const droppedEnabled = evictThreads(
      out,
      (id, state) => state.enabled && !keep.has(id) && !hasActiveDelegations(state),
      MAX_THREADS,
      MAX_STATE_BYTES,
    );

    const droppedThreads = [...droppedDisabled, ...droppedEnabled];
    if (droppedThreads.length > 0) {
      bb.log.warn(
        `state map over budget: dropped ${droppedThreads.length} least recently touched thread(s) (${droppedThreads.slice(0, 5).join(", ")}${droppedThreads.length > 5 ? ", …" : ""})`,
      );
    }
    if (trimActions.length > 0) {
      bb.log.warn(
        `state map exceeded ${MAX_STATE_BYTES} bytes: ${trimActions.slice(0, 6).join("; ")}${trimActions.length > 6 ? "; …" : ""} (now ${byteLength(out)} bytes)`,
      );
    }

    // 5. Last resort: anything required to guarantee MAX_THREADS and MAX_STATE_BYTES,
    // logged as an error because protected records or active delegations are touched.
    let currentBytes = byteLength(out);
    if (Object.keys(out).length > MAX_THREADS || currentBytes > MAX_STATE_BYTES) {
      const lastResortActions: string[] = [];
      const lastResortOrder = () =>
        Object.keys(out).sort(
          (a, b) =>
            Number(keep.has(a)) - Number(keep.has(b)) ||
            Number(out[a]!.enabled) - Number(out[b]!.enabled) ||
            (out[a]!.touchedAt ?? 0) - (out[b]!.touchedAt ?? 0),
        );

      for (const id of lastResortOrder()) {
        if (currentBytes <= MAX_STATE_BYTES) break;
        let row = out[id]!;
        if (row.lastReviewNudge !== null) {
          row = { ...row, lastReviewNudge: null };
          setRow(out, id, row);
          lastResortActions.push(`cleared lastReviewNudge on ${id}`);
          currentBytes = byteLength(out);
        }
        if (currentBytes > MAX_STATE_BYTES && row.delegations.length > 0) {
          const { items, dropped } = dropOldestToFree(row.delegations, currentBytes - MAX_STATE_BYTES);
          if (dropped > 0) {
            setRow(out, id, { ...row, delegations: items });
            lastResortActions.push(`dropped ${dropped} active delegation(s) from ${id}`);
            currentBytes = byteLength(out);
          }
        }
      }

      for (const id of lastResortOrder()) {
        if (Object.keys(out).length <= MAX_THREADS && currentBytes <= MAX_STATE_BYTES) break;
        delete out[id];
        missingMirror.delete(id);
        lastResortActions.push(`dropped ${id}`);
        currentBytes = byteLength(out);
      }

      if (lastResortActions.length > 0) {
        bb.log.error(
          `state map last-resort prune triggered: ${lastResortActions.slice(0, 6).join("; ")}${lastResortActions.length > 6 ? "; …" : ""} (now ${currentBytes} bytes, ${Object.keys(out).length} thread(s))`,
        );
      }
    }

    return out;
  }

  function effectiveEnforcement(
    state: ThreadState | undefined,
    settings: SettingsView = settingsFor(null),
  ): EnforcementLevel {
    return state?.enforcement ?? settings.enforcement;
  }

  function toDto(
    threadId: string,
    state: ThreadState | undefined,
    settings: SettingsView = settingsFor(null),
  ): OrchestratorStateDto {
    const base = state ?? emptyState(Date.now());
    return {
      enabled: state?.enabled ?? false,
      enforcement: base.enforcement,
      effectiveEnforcement: effectiveEnforcement(state, settings),
      enabledAt: base.enabledAt,
      violations: base.violations.slice(-MAX_VIOLATIONS),
      delegations: trimDelegations(base.delegations),
      nudgeCount: base.violationNudges + base.reviewNudges,
      violationNudges: base.violationNudges,
      reviewNudges: base.reviewNudges,
      defaultForNewThreads: live.defaultForNewThreads,
      allowReadCommands: settings.allowReadCommands,
      maxNudges: settings.maxNudges,
      workerExecution: workerDefaults(),
      maxParallelWorkers: settings.maxParallelWorkers,
      maxDelegationsPerTurn: settings.maxDelegationsPerTurn,
      unreviewed: unreviewedOf(base.delegations).length,
      reviewed: base.delegations.filter((delegation) => delegation.verdict != null).length,
    };
  }

  /** Settled, unjudged, not a check unit, and not superseded: a delegation still owed a verdict. */
  function needsVerdict(delegation: Delegation): boolean {
    return (
      delegation.status !== null &&
      delegation.verdict == null &&
      // A check unit is evidence for the unit it checks: judging the checker
      // as well would double the ceremony without adding a decision.
      delegation.verifierFor === undefined &&
      // A failed primary worker retried on the fallback is superseded by its retry.
      delegation.supersededBy == null
    );
  }

  /** Unsettled or still owed a verdict: kept ahead of settled history when trimming. */
  function needsAttention(delegation: Delegation): boolean {
    return delegation.status === null || needsVerdict(delegation);
  }

  /**
   * Keep unsettled and verdict-owed records first, then fill the remaining
   * slots up to MAX_DELEGATIONS with the newest settled history. Both sides
   * are capped so one busy thread cannot grow KV past the host limit.
   */
  function trimDelegations(delegations: readonly Delegation[]): Delegation[] {
    const attention = delegations.filter(needsAttention);
    const settled = delegations.filter((delegation) => !needsAttention(delegation));
    let keptAttention = attention;
    if (attention.length > MAX_UNJUDGED_RETAINED) {
      keptAttention = attention.slice(-MAX_UNJUDGED_RETAINED);
      bb.log.warn(
        `delegation records over cap: dropped ${attention.length - keptAttention.length} oldest unsettled/verdict-owed record(s)`,
      );
    }
    const settledSlots = Math.max(0, MAX_DELEGATIONS - keptAttention.length);
    const keptSettled = settledSlots === 0 ? [] : settled.slice(-settledSlots);
    const kept = new Set<Delegation>([...keptAttention, ...keptSettled]);
    return delegations.filter((delegation) => kept.has(delegation));
  }

  function unreviewedOf(delegations: readonly Delegation[]): Delegation[] {
    return delegations.filter(needsVerdict);
  }

  /**
   * One row's dedupe key. A later turn may reuse a row id, and a row id may
   * itself contain `:`, so neither the bare id nor `id:seq` is unique per
   * `(id, seq)`: `id:"a:1"` at seq 0 would collide with `id:"a"` at seq 1 and
   * hide the later row. The id's length in front makes the key unambiguous
   * whatever characters the id holds.
   */
  function seenKey(row: ScanRow): string {
    const seq = typeof row.sourceSeqEnd === "number" ? row.sourceSeqEnd : 0;
    return `${row.id.length}:${row.id}:${seq}`;
  }

  /** Read the thread's current timeline head so a scan starts after it. */
  async function timelineHead(
    threadId: string,
  ): Promise<{ seq: number; turnId: string | null }> {
    try {
      const timeline = await bb.sdk.threads.timeline({ threadId });
      const response = timeline as { maxSeq?: unknown; rows?: unknown };
      const seq =
        typeof response.maxSeq === "number" && Number.isFinite(response.maxSeq)
          ? response.maxSeq
          : 0;
      const rows = asScanRows(response.rows);
      return { seq, turnId: rows.length === 0 ? null : (rows[rows.length - 1]!.turnId ?? null) };
    } catch (cause) {
      bb.log.warn(`timeline head read failed for ${threadId}: ${String(cause)}`);
      return { seq: 0, turnId: null };
    }
  }

  async function setEnabled(
    threadId: string,
    enabled: boolean,
    enforcement: EnforcementLevel | null,
  ): Promise<ThreadState> {
    // Seeding the sequence head when turning on means historical work in an
    // existing thread is never retroactively flagged.
    const head = enabled ? await timelineHead(threadId) : { seq: 0, turnId: null };
    // A thread with a turn in flight loses that turn AND the next one to the
    // session lag; an idle thread loses only the next one.
    let graceTurnIds: string[] = [];
    let graceSlots = 1;
    let active = false;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      active = thread.status === "active";
      if (enabled && active && head.turnId !== null) {
        graceTurnIds = [head.turnId];
        graceSlots = 2;
      }
    } catch (cause) {
      bb.log.warn(`thread status read failed for ${threadId}: ${String(cause)}`);
    }
    const state = await mutateState(threadId, (current) => ({
      ...current,
      enabled,
      enforcement,
      enabledAt: enabled ? (current.enabledAt ?? new Date().toISOString()) : null,
      lastSeq: enabled ? head.seq : current.lastSeq,
      graceTurnIds: enabled ? graceTurnIds : current.graceTurnIds,
      graceSlots: enabled ? graceSlots : current.graceSlots,
      violationNudges: enabled ? current.violationNudges : 0,
      reviewNudges: enabled ? current.reviewNudges : 0,
      lastNudgeTurnId: enabled ? current.lastNudgeTurnId : null,
      lastStopTurnId: enabled ? current.lastStopTurnId : null,
      lastReviewNudge: enabled ? current.lastReviewNudge : null,
    }));
    await syncMirror(threadId, state?.enabled ?? enabled, state?.enforcement ?? enforcement, {
      explicit: true,
    });
    if (active) {
      try {
        const text = enabled
          ? await contractText(threadId)
          : "Orchestrator mode is now off. The earlier orchestrator contract no longer applies; continue following the user's request.";
        await bb.sdk.threads.send({
          threadId,
          mode: "steer",
          input: [{ type: "text", mentions: [], text }],
        });
      } catch (cause) {
        bb.log.warn(`mode notification failed for ${threadId}: ${String(cause)}`);
      }
    }
    return state ?? emptyState(Date.now());
  }

  /** Serialize per-thread mirror writes so an older dispatch/toggle cannot overwrite a newer toggle. */
  const mirrorQueues = new Map<string, Promise<void>>();

  function enqueueMirror(threadId: string, work: () => Promise<void>): Promise<void> {
    const prev = mirrorQueues.get(threadId) ?? Promise.resolve();
    const next = prev.then(work, work);
    const tail = next.then(
      () => {
        if (mirrorQueues.get(threadId) === tail) mirrorQueues.delete(threadId);
      },
      () => {
        if (mirrorQueues.get(threadId) === tail) mirrorQueues.delete(threadId);
      },
    );
    mirrorQueues.set(threadId, tail);
    return next;
  }

  async function syncMirror(
    threadId: string,
    enabled: boolean,
    enforcement: EnforcementLevel | null,
    options?: { explicit?: boolean },
  ): Promise<void> {
    await enqueueMirror(threadId, async () => {
      try {
        const latest =
          cache !== null && Object.prototype.hasOwnProperty.call(cache, threadId)
            ? cache[threadId]!
            : undefined;
        const targetEnabled = latest !== undefined ? latest.enabled : enabled;
        const targetEnforcement = latest !== undefined ? latest.enforcement : enforcement;
        const current = await bb.sdk.threads.getPluginMetadata({ threadId });
        const mirror = readMirror(current as Record<string, unknown>);
        if (
          mirror !== null &&
          mirror.enabled === targetEnabled &&
          mirror.enforcement === targetEnforcement
        ) {
          return;
        }
        // Passive calls (such as dispatch) leave mirror-less, disabled threads alone
        // rather than writing an "off" entry onto every thread in the app. Explicit
        // user toggles still persist `{ enabled: false }` so an eviction or
        // archive/unarchive cannot cause the new-thread default to re-enable it.
        if (mirror === null && !targetEnabled && options?.explicit !== true) return;
        await bb.sdk.threads.updatePluginMetadata({
          threadId,
          set: writeMirror({ enabled: targetEnabled, enforcement: targetEnforcement }),
        });
      } catch (cause) {
        // A missing thread (deleted between the write and the mirror) is normal.
        bb.log.warn(`mirror sync failed for ${threadId}: ${String(cause)}`);
      }
    });
  }

  /**
   * The state record of a thread whose metadata mirror says it is enabled but
   * whose record the store no longer holds (evicted by a prune, or lost to a
   * reload). Distinguishes an explicit "disabled" mirror from an absent mirror
   * (never governed) and from a transient metadata read error so errors are
   * never cached and explicitly disabled threads are never re-enabled by the
   * new-thread default after KV eviction.
   */
  async function recoverEnabledState(
    threadId: string,
  ): Promise<
    | { kind: "enabled"; state: ThreadState | undefined }
    | { kind: "disabled" }
    | { kind: "absent" }
    | { kind: "error" }
  > {
    let mirror: ReturnType<typeof readMirror> = null;
    try {
      mirror = readMirror((await bb.sdk.threads.getPluginMetadata({ threadId })) as Record<string, unknown>);
    } catch (cause) {
      bb.log.warn(`mirror read failed for ${threadId}: ${String(cause)}`);
      return { kind: "error" };
    }
    if (mirror === null) return { kind: "absent" };
    if (!mirror.enabled) return { kind: "disabled" };
    const head = await timelineHead(threadId);
    let rebuiltRow = false;
    const rebuilt = await mutateState(threadId, (current, existed) => {
      if (existed) return current;
      rebuiltRow = true;
      return {
        ...current,
        enabled: true,
        enforcement: mirror!.enforcement,
        enabledAt: current.enabledAt ?? new Date().toISOString(),
        lastSeq: head.seq,
        graceTurnIds: head.turnId === null ? [] : [head.turnId],
        graceSlots: 1,
      };
    });
    if (rebuiltRow) {
      bb.log.warn(`state record missing for enabled thread ${threadId}; rebuilt`);
    }
    return { kind: "enabled", state: rebuilt };
  }

  /**
   * Threads whose KV record was missing and whose metadata mirror definitely
   * did not say enabled ("absent" = no mirror of ours; "disabled" = explicit
   * `{ enabled: false }` mirror), so the dispatch path reads metadata once, not
   * per message. Metadata read errors are never cached here.
   */
  const missingMirror = new Map<string, "absent" | "disabled">();

  /**
   * Resolve a thread's state, rebuilding an evicted record for a mirror-enabled
   * thread while preserving the distinction between an explicitly disabled
   * mirror, an absent mirror, and a transient metadata read error.
   */
  async function resolveThreadState(
    threadId: string,
  ): Promise<
    | { kind: "state"; state: ThreadState }
    | { kind: "disabled" }
    | { kind: "absent" }
    | { kind: "error" }
  > {
    const state = await getState(threadId);
    if (state !== undefined) {
      missingMirror.delete(threadId);
      return { kind: "state", state };
    }
    const cached = missingMirror.get(threadId);
    if (cached !== undefined) return { kind: cached };
    const recovered = await recoverEnabledState(threadId);
    if (recovered.kind === "absent" || recovered.kind === "disabled") {
      missingMirror.set(threadId, recovered.kind);
      return { kind: recovered.kind };
    }
    if (recovered.kind === "error") return { kind: "error" };
    return recovered.state !== undefined
      ? { kind: "state", state: recovered.state }
      : { kind: "absent" };
  }

  /** The thread's state, rebuilding an evicted record for a mirror-enabled thread. */
  async function getOrRecoverState(threadId: string): Promise<ThreadState | undefined> {
    const resolved = await resolveThreadState(threadId);
    return resolved.kind === "state" ? resolved.state : undefined;
  }

  /**
   * Read-only state lookup for UI and status commands: falls back to an enabled
   * metadata mirror when the KV row was evicted (or archived then unarchived)
   * without mutating KV or touching timelines.
   */
  async function getDisplayState(threadId: string): Promise<ThreadState | undefined> {
    const state = await getState(threadId);
    if (state !== undefined) {
      missingMirror.delete(threadId);
      return state;
    }
    if (missingMirror.has(threadId)) return undefined;
    try {
      const mirror = readMirror(
        (await bb.sdk.threads.getPluginMetadata({ threadId })) as Record<string, unknown>,
      );
      if (mirror === null) {
        missingMirror.set(threadId, "absent");
        return undefined;
      }
      if (!mirror.enabled) {
        missingMirror.set(threadId, "disabled");
        return undefined;
      }
      return {
        ...emptyState(Date.now()),
        enabled: true,
        enforcement: mirror.enforcement,
      };
    } catch (cause) {
      bb.log.warn(`mirror read failed for ${threadId}: ${String(cause)}`);
      return undefined;
    }
  }

  /**
   * True if `threadId` is recorded as a worker in state or stamped with `workerFor`.
   * Fails closed on metadata read errors so a worker cannot bypass checks during a
   * transient host failure.
   */
  async function isRecordedWorker(threadId: string): Promise<boolean> {
    await readAll();
    if (ownerOf(threadId) !== undefined) return true;
    try {
      const metadata = (await bb.sdk.threads.getPluginMetadata({ threadId })) as Record<string, unknown>;
      return typeof metadata["workerFor"] === "string" && metadata["workerFor"].trim() !== "";
    } catch (cause) {
      bb.log.warn(`worker check failed for ${threadId}: ${String(cause)}`);
      throw new PluginCliError(
        `Could not verify caller ${threadId}; refusing to proceed because worker status could not be confirmed.`,
        {
          code: "caller_verification_failed",
          hint: "Retry once thread metadata is readable.",
        },
      );
    }
  }

  /** Refuse a state-changing CLI command when the calling thread is a recorded worker. */
  async function refuseWorkerWrite(ctx: { threadId?: string }, action: string): Promise<void> {
    const caller = ctx.threadId?.trim();
    if (caller === undefined || caller === "") return;
    if (await isRecordedWorker(caller)) {
      throw new PluginCliError(`${caller} is a worker and cannot ${action}`, {
        code: "worker_cannot_modify",
        hint: "Workers handle their own unit and cannot change orchestrator settings or state.",
      });
    }
  }

  // --- layer 1: the contract ----------------------------------------------

  const delegateParameters = z.object({
    task: z
      .string()
      .min(1)
      .max(20_000)
      .describe("Complete, self-contained brief for the worker."),
    title: z.string().max(200).optional().describe("Worker thread title."),
    providerId: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe("Alias for provider: pin this registered provider before the worker starts. If both are supplied, they must match."),
    waitForResult: z
      .boolean()
      .optional()
      .describe("Wait for the worker to finish and return its result. Default true."),
    timeoutSeconds: z
      .number()
      .int()
      .min(10)
      .max(3600)
      .optional()
      .describe("How long to wait. Default 900."),
    hidden: z
      .boolean()
      .optional()
      .describe("Keep the worker out of the sidebar. Default false."),
    workspace: z
      .enum(WORKER_WORKSPACES)
      .optional()
      .describe(
        "Where this unit runs: `shared` (the orchestrator's own checkout) or `worktree` (its own git worktree and branch, which stays out until a merge unit brings it in). Default: the plugin setting, except under `mixed`, where every delegation has to name one.",
      ),
    preset: z
      .enum(WORKER_PRESETS)
      .optional()
      .describe(
        `A named execution preset stored in the plugin settings. Under the default \`pinned\` it is the only way to give this unit a different execution, because raw ${pinnedFieldList()} are refused; under \`flexible\` this call's own arguments apply on top of it. Ask for one that is stored; the error names the ones that are.`,
      ),
    verify: z
      .boolean()
      .optional()
      .describe(
        "Also spawn an independent check unit on the same brief, told to run what the unit claims and report its raw output before a pass or fail verdict. Use it for a unit whose result you cannot judge from its report alone. Default false.",
      ),
    model: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Model id for this worker, taken from the provider catalog (`bb provider models <provider>`). Defaults to the plugin's worker model, then the project's remembered model.",
      ),
    provider: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe(
        "Provider id for this worker, taken from the provider catalog (`bb provider list`). Defaults to the plugin's worker provider, then the project's remembered provider.",
      ),
    reasoning: z
      .enum(REASONING_LEVELS)
      .optional()
      .describe(
        "Reasoning level for this worker. Defaults to the plugin's worker reasoning level, then the project's remembered level.",
      ),
    permissionMode: z
      .enum(PERMISSION_MODES)
      .optional()
      .describe(
        "Permission mode for this worker. Defaults to the plugin's worker permission mode, then the project's remembered mode.",
      ),
  });

  /**
   * Concurrency-safe in-memory round-robin cursors keyed by
   * `project:${projectId ?? "global"}:${preset ?? "default"}` (plus `:fallbacks`
   * for `round-robin-fallbacks`), or `global-shared:${preset ?? "default"}` for
   * cross-project `round-robin-global`. Synchronous read-and-increment ensures
   * parallel fan-out delegations receive distinct consecutive indices.
   */
  const rotationCursors = new Map<string, number>();

  function rotationCursorKey(
    projectId: string | null | undefined,
    preset: WorkerPresetName | undefined,
    options: { fallbacksOnly?: boolean; globalShared?: boolean } = {},
  ): string {
    const scope = options.globalShared ? "global-shared" : `project:${projectId ?? "global"}`;
    return `${scope}:${preset ?? "default"}${options.fallbacksOnly ? ":fallbacks" : ""}`;
  }

  function nextCursorIndex(key: string, poolSize: number): number {
    if (poolSize <= 1) return 0;
    const current = rotationCursors.get(key) ?? 0;
    rotationCursors.set(key, current >= Number.MAX_SAFE_INTEGER - 1 ? 0 : current + 1);
    return current % poolSize;
  }

  function execRefreshKey(exec: WorkerExecution): string {
    return `${exec.providerId ?? ""}\0${exec.model ?? ""}`;
  }

  interface ParentEnvironmentContext {
    unitWorkspace: WorkerWorkspace;
    parentEnvironmentId: string | null;
    parentHostId: string | undefined;
    parentBranchName: string | undefined;
  }

  /**
   * Build the SDK environment request for a unit. Reuses an explicit
   * `reuseId` when given (check units and fallback retries stay on the same
   * checkout/worktree), otherwise uses the orchestrator's checkout or creates
   * a managed worktree off its host/branch.
   */
  function buildEnvironmentRequest(
    reuseId: string | null | undefined,
    parentEnv: ParentEnvironmentContext,
  ) {
    if (reuseId !== null && reuseId !== undefined) {
      return { type: "reuse" as const, environmentId: reuseId };
    }
    if (parentEnv.unitWorkspace !== "worktree") {
      return parentEnv.parentEnvironmentId === null
        ? { type: "project-default" as const }
        : { type: "reuse" as const, environmentId: parentEnv.parentEnvironmentId };
    }
    return {
      type: "host" as const,
      ...(parentEnv.parentHostId === undefined ? {} : { hostId: parentEnv.parentHostId }),
      workspace: {
        type: "managed-worktree" as const,
        baseBranch:
          parentEnv.parentBranchName !== undefined
            ? { kind: "named" as const, name: parentEnv.parentBranchName }
            : { kind: "default" as const },
      },
    };
  }

  /** Worker title for a retry attempt: primary retries use `(retry)`, fallback models use `(fallback)` / `(fallback N)`. */
  function retryWorkerLabel(baseTitle: string, hopNumber: number, isPrimary: boolean): string {
    if (isPrimary) return `${baseTitle} (retry)`;
    return hopNumber === 1 ? `${baseTitle} (fallback)` : `${baseTitle} (fallback ${hopNumber})`;
  }

  /** Throw if the plugin was disposed or the caller's delegation signal aborted. */
  function assertDelegationActive(signal: AbortSignal | undefined, phase: string): void {
    if (disposed || pluginAbort.signal.aborted || signal?.aborted) {
      throw new Error(
        signal?.aborted ? `Delegation aborted ${phase}.` : `Plugin disposed ${phase}.`,
      );
    }
  }

  /**
   * Refresh the worker catalog once per execution key when `exec` misses the
   * current cache. Returns `false` if `shouldCancel` becomes true while awaiting.
   */
  async function refreshCatalogOnMiss(params: {
    exec: WorkerExecution;
    refreshedExecKeys: Set<string>;
    signal?: AbortSignal;
    shouldCancel?: () => boolean;
  }): Promise<boolean> {
    const key = execRefreshKey(params.exec);
    if (isCatalogMiss(params.exec) && !params.refreshedExecKeys.has(key)) {
      params.refreshedExecKeys.add(key);
      await refreshWorkerCatalog();
      if (params.shouldCancel?.()) return false;
      assertDelegationActive(params.signal, "while refreshing worker catalog");
    }
    return true;
  }

  /**
   * Prepare one candidate execution before spawning: refresh the catalog on a
   * cache miss, reconcile provider/model fields, verify provider availability
   * on retries, and validate `permissionMode` against the resolved provider.
   * Returns `null` if `shouldCancel` becomes true while awaiting.
   */
  async function prepareCandidateExecution(params: {
    exec: WorkerExecution;
    sameSourcePair: boolean;
    isPrimary: boolean;
    isRetry: boolean;
    preset: WorkerPresetName | undefined;
    fallbackLabel: string;
    parentProviderId: string | undefined;
    refreshedExecKeys: Set<string>;
    signal?: AbortSignal;
    shouldCancel?: () => boolean;
  }): Promise<WorkerExecution | null> {
    const key = execRefreshKey(params.exec);
    if (
      !(await refreshCatalogOnMiss({
        exec: params.exec,
        refreshedExecKeys: params.refreshedExecKeys,
        signal: params.signal,
        shouldCancel: params.shouldCancel,
      }))
    ) {
      return null;
    }
    const resolved = reconcile(params.exec, params.sameSourcePair);
    if (params.refreshedExecKeys.has(key)) {
      params.refreshedExecKeys.add(execRefreshKey(resolved));
    }
    const primaryRetryLabel =
      params.preset === undefined ? "worker primary" : `preset "${params.preset}"`;
    const retryTargetLabel = params.isPrimary ? primaryRetryLabel : params.fallbackLabel;
    if (params.isRetry) {
      if (
        resolved.providerId !== undefined &&
        catalogReady &&
        !isProviderAvailable(resolved.providerId)
      ) {
        throw new Error(
          `Cannot retry on ${retryTargetLabel}: provider "${resolved.providerId}" ${providerUnavailableDetail(resolved.providerId)}. Available providers on this machine: ${catalog.providers.join(", ")}.`,
        );
      }
      await assertSupportedPermissionMode(
        resolved.providerId ?? params.parentProviderId,
        resolved.permissionMode,
        retryTargetLabel,
      );
    } else if (
      resolved.providerId === undefined ||
      !catalogReady ||
      isProviderAvailable(resolved.providerId)
    ) {
      await assertSupportedPermissionMode(
        resolved.providerId ?? params.parentProviderId,
        resolved.permissionMode,
        params.isPrimary
          ? params.preset === undefined
            ? undefined
            : `preset "${params.preset}"`
          : params.fallbackLabel,
      );
    }
    if (params.shouldCancel?.()) return null;
    return resolved;
  }

  /**
   * Spawn one worker on `exec`, in `environment`, and record it against
   * `orchestratorId`. Shared by `delegateTask` and automatic async fallbacks.
   */
  async function spawnWorkerThread(params: {
    orchestratorId: string;
    projectId: string;
    exec: WorkerExecution;
    workerLabel: string;
    brief: string;
    hidden?: boolean;
    environment: ReturnType<typeof buildEnvironmentRequest>;
    refreshedExecKeys: Set<string>;
    verifierFor?: string;
    pluginInitiated?: boolean;
    signal?: AbortSignal;
    onSpawned?: (spawned: { id: string; environmentId: string | null }) => void;
    onRecordFailed?: (spawned: { id: string; environmentId: string | null }) => void;
  }): Promise<{ id: string; environmentId: string | null }> {
    const countPerTurn = params.pluginInitiated !== true;
    await assertWithinBudget(params.orchestratorId, countPerTurn, params.projectId);
    try {
      assertDelegationActive(params.signal, "before spawning worker");
      await refreshCatalogOnMiss({
        exec: params.exec,
        refreshedExecKeys: params.refreshedExecKeys,
        signal: params.signal,
      });
      assertInCatalog(params.exec);
      assertDelegationActive(params.signal, "before spawning worker");
      const spawned = await bb.sdk.threads.spawn({
        projectId: params.projectId,
        environment: params.environment,
        prompt: params.brief,
        title: params.workerLabel,
        parentThreadId: params.orchestratorId,
        ...(params.hidden === true ? { visibility: "hidden" as const } : {}),
        ...params.exec,
        // The server drops a requested provider/model that carries no
        // provenance source and re-derives it from the project's remembered
        // defaults, which would silently undo everything above.
        ...(Object.keys(params.exec).length === 0
          ? {}
          : { executionInputSources: executionSources(params.exec) }),
        pluginMetadata: { workerFor: params.orchestratorId },
      });
      const spawnedRef = { id: spawned.id, environmentId: spawned.environmentId ?? null };
      params.onSpawned?.(spawnedRef);
      const delegationRecord: Delegation = {
        threadId: spawned.id,
        title: params.workerLabel,
        task: capStoredText(params.brief),
        createdAt: Date.now(),
        status: null,
        ...(params.verifierFor === undefined
          ? {}
          : { verifierFor: params.verifierFor, verifiedBy: null, verdict: null }),
        environmentId: spawned.environmentId ?? null,
      };
      const recordSpawned = () =>
        mutateState(params.orchestratorId, (current) => ({
          ...current,
          delegations: trimDelegations([...current.delegations, delegationRecord]),
        }));
      try {
        await recordSpawned();
      } catch (firstError) {
        bb.log.warn(
          `state write failed after spawning worker ${spawned.id}; retrying once: ${String(firstError)}`,
        );
        try {
          await recordSpawned();
        } catch (retryError) {
          params.onRecordFailed?.(spawnedRef);
          bb.log.warn(
            `state write retry failed after spawning live worker ${spawned.id}; worker is running unrecorded: ${String(retryError)}`,
          );
          throw new StateWriteError(
            `Failed to record live worker ${spawned.id}: ${String(retryError)}`,
          );
        }
      }
      return spawnedRef;
    } finally {
      // However the spawn ended, its claim stops counting against the caps.
      releaseClaim(params.orchestratorId, countPerTurn);
    }
  }

  interface AsyncFallbackCandidate {
    exec: WorkerExecution;
    sameSourcePair: boolean;
    isPrimary: boolean;
  }

  interface AsyncFallbackEntry {
    orchestratorId: string;
    projectId: string;
    baseTitle: string;
    task: string;
    hidden: boolean;
    preset: WorkerPresetName | undefined;
    parentProviderId: string | undefined;
    parentEnv: ParentEnvironmentContext;
    workerEnvironmentId: string | null;
    hasPresetFallback: boolean;
    remainingCandidates: AsyncFallbackCandidate[];
    lazyFallbackRotation: boolean;
    fallbackCursorKey: string;
    attemptNumber: number;
    refreshedExecKeys: Set<string>;
  }

  /** Remaining fallback plans for in-flight async (`waitForResult: false`) workers. */
  const asyncFallbacks = new Map<string, AsyncFallbackEntry>();
  /** Workers currently transitioning through `handleAsyncFallback` (guards duplicate `thread.failed`). */
  const asyncFallbackInFlight = new Set<string>();
  /** Workers deleted or archived while their `handleAsyncFallback` transition was in flight. */
  const asyncFallbackCancelled = new Set<string>();

  async function handleAsyncFallback(
    workerThreadId: string,
    status: string,
    failure: string | null | undefined,
    plan: AsyncFallbackEntry,
  ): Promise<void> {
    try {
      await readAll();
      const owner = ownerOf(workerThreadId) ?? plan.orchestratorId;
      const initialState = await getState(owner);
      if (initialState === undefined) return;

      const settledStatus = status === "idle" ? "idle" : "error";
      const cappedFailure =
        failure === undefined || failure === null ? undefined : capStoredText(failure);
      // Mark the failed worker settled first (without calling checkReviews yet)
      // so it stops holding a parallel-worker slot if the cap is tight.
      await mutateState(owner, (current) => ({
        ...current,
        delegations: current.delegations.map((delegation) =>
          delegation.threadId === workerThreadId
            ? {
                ...delegation,
                status: settledStatus,
                ...(cappedFailure === undefined ? {} : { failure: cappedFailure }),
              }
            : delegation,
        ),
      }));

      // Best-effort stop the failed worker before spawning a fallback so
      // `provider-retry` cannot revive it on the same checkout/worktree.
      try {
        await bb.sdk.threads.stop({ threadId: workerThreadId });
      } catch {
        // Ignore stop failures on already-stopped or missing threads.
      }

      if (disposed || pluginAbort.signal.aborted || asyncFallbackCancelled.has(workerThreadId)) {
        return;
      }
      await mutationQueue.catch(() => undefined);
      if (disposed || pluginAbort.signal.aborted || asyncFallbackCancelled.has(workerThreadId)) {
        return;
      }
      const currentState = await getState(owner);
      if (currentState === undefined || !currentState.enabled) return;
      const workerRecord = currentState.delegations.find(
        (delegation) => delegation.threadId === workerThreadId,
      );
      if (
        workerRecord === undefined ||
        workerRecord.supersededBy !== undefined ||
        workerRecord.status === "archived"
      ) {
        return;
      }

      let remaining = [...plan.remainingCandidates];
      if (plan.lazyFallbackRotation && remaining.length > 1) {
        const start = nextCursorIndex(plan.fallbackCursorKey, remaining.length);
        remaining = rotateList(remaining, start);
      }

      const fallbackLabel = plan.hasPresetFallback
        ? `preset "${plan.preset}" fallback`
        : "worker fallback";
      const exhaustedReasons: string[] = [];

      for (let idx = 0; idx < remaining.length; idx++) {
        if (disposed || pluginAbort.signal.aborted || asyncFallbackCancelled.has(workerThreadId)) {
          return;
        }
        const candidate = remaining[idx]!;
        const hopNumber = plan.attemptNumber + idx;
        const retryLabel = retryWorkerLabel(plan.baseTitle, hopNumber, candidate.isPrimary);
        let launchedRetryId: string | undefined;
        try {
          const retryExec = await prepareCandidateExecution({
            exec: candidate.exec,
            sameSourcePair: candidate.sameSourcePair,
            isPrimary: candidate.isPrimary,
            isRetry: true,
            preset: plan.preset,
            fallbackLabel,
            parentProviderId: plan.parentProviderId,
            refreshedExecKeys: plan.refreshedExecKeys,
            shouldCancel: () =>
              disposed || pluginAbort.signal.aborted || asyncFallbackCancelled.has(workerThreadId),
          });
          if (retryExec === null) {
            return;
          }
          const target = retryExec.model ?? "the project default";
          bb.log.warn(
            `Async worker ${workerThreadId} failed${failure ? ` (${failure})` : ""}. Retrying on ${target}.`,
          );
          const hasMoreAfterThis = idx + 1 < remaining.length;
          const spawned = await spawnWorkerThread({
            orchestratorId: owner,
            projectId: plan.projectId,
            exec: retryExec,
            workerLabel: retryLabel,
            brief: plan.task,
            hidden: plan.hidden,
            environment: buildEnvironmentRequest(plan.workerEnvironmentId, plan.parentEnv),
            refreshedExecKeys: plan.refreshedExecKeys,
            pluginInitiated: true,
            onSpawned: hasMoreAfterThis
              ? (spawnedRef) => {
                  asyncFallbacks.set(spawnedRef.id, {
                    ...plan,
                    workerEnvironmentId: spawnedRef.environmentId ?? plan.workerEnvironmentId,
                    remainingCandidates: remaining.slice(idx + 1),
                    lazyFallbackRotation: false,
                    attemptNumber: hopNumber + 1,
                  });
                }
              : undefined,
            onRecordFailed: hasMoreAfterThis
              ? (spawnedRef) => {
                  asyncFallbacks.delete(spawnedRef.id);
                }
              : undefined,
          });
          launchedRetryId = spawned.id;
          await mutateState(owner, (current) => ({
            ...current,
            delegations: current.delegations.map((delegation) =>
              delegation.threadId === workerThreadId
                ? {
                    ...delegation,
                    ...(delegation.status === null ? { status: settledStatus } : {}),
                    ...(delegation.failure === undefined && cappedFailure !== undefined
                      ? { failure: cappedFailure }
                      : {}),
                    supersededBy: spawned.id,
                  }
                : delegation,
            ),
          }));
          try {
            await maybeArchive(owner, workerThreadId);
          } catch {
            // Best-effort archive; retry worker is already running and supersededBy is stored.
          }
          return;
        } catch (cause) {
          if (disposed || pluginAbort.signal.aborted) return;
          const detail = cause instanceof Error ? cause.message : String(cause);
          if (launchedRetryId !== undefined) {
            bb.log.warn(
              `Async fallback retry worker ${launchedRetryId} is already running, but failed to mark ${workerThreadId} as superseded: ${detail}`,
            );
            return;
          }
          exhaustedReasons.push(detail);
          bb.log.warn(`Async fallback attempt ${hopNumber} for ${workerThreadId} failed: ${detail}`);
          if (cause instanceof WorkerBudgetError || cause instanceof StateWriteError) {
            break;
          }
        }
      }

      // Every remaining fallback failed: keep supersededBy unset and surface
      // the combined failure text so the orchestrator can judge/re-delegate it.
      const exhaustionPrefix = "Automatic fallback exhausted";
      const reasonSummary = exhaustedReasons.join("; ");
      const rawCombined = failure
        ? `${exhaustionPrefix} (initial error: ${capStoredText(failure, 120)}): ${reasonSummary}`
        : `${exhaustionPrefix}: ${reasonSummary}`;
      const combinedFailure = capStoredText(rawCombined);
      await mutateState(owner, (current) => ({
        ...current,
        delegations: current.delegations.map((delegation) =>
          delegation.threadId === workerThreadId
            ? { ...delegation, status: settledStatus, failure: combinedFailure }
            : delegation,
        ),
      }));
      await checkReviews(owner);
    } catch (cause) {
      bb.log.warn(`async fallback handler error for ${workerThreadId}: ${String(cause)}`);
    } finally {
      asyncFallbackInFlight.delete(workerThreadId);
      asyncFallbackCancelled.delete(workerThreadId);
    }
  }

  async function delegateTask(
    {
      task,
      title,
      waitForResult,
      timeoutSeconds,
      hidden,
      workspace,
      preset,
      verify,
      model,
      provider,
      providerId,
      reasoning,
      permissionMode,
    }: z.infer<typeof delegateParameters>,
    { threadId, projectId: contextProjectId, signal }: PluginCliContext,
  ): Promise<string> {
    if (threadId === undefined) {
      throw new Error("orchestrator_delegate needs a thread context.");
    }
    await readAll();
    if (ownerOf(threadId) !== undefined) {
      throw new Error(
        `${threadId} is a worker and cannot delegate. Do the unit yourself, or say it is too big in your result.`,
      );
    }
    // A check unit inspects finished work, so it can only start once the
    // worker has settled. Refusing beats spawning a worker nobody checks.
    if (verify === true && waitForResult === false) {
      throw new Error(
        "verify: true needs waitForResult: true, because a check unit has to inspect finished work. Wait for this worker, or record a verdict yourself and delegate the check as its own unit.",
      );
    }
    /**
     * Where this unit runs. The call always wins; `mixed` has no default of its
     * own, so under it every delegation has to say, which is the whole point of
     * the mode: the orchestrator decides per unit.
     */
    const parent = await bb.sdk.threads.get({ threadId });
    const projectId = contextProjectId ?? parent.projectId;
    const scopeWorkspace = settingsFor(projectId).workerWorkspace;
    if (workspace === undefined && scopeWorkspace === "mixed") {
      throw new Error(
        "This scope runs workers in both checkouts, so each delegation names where it runs: `workspace: \"shared\"` uses the orchestrator's own checkout, so its edits are visible at once, and `workspace: \"worktree\"` gives the unit its own branch, which stays out until a merge unit brings it in.",
      );
    }
    const unitWorkspace = workspace ?? scopeWorkspace;
    /**
     * The machine and branch a new worktree belongs on: the orchestrator's own,
     * so the unit sees the same host and branches from the orchestrator's current
     * branch instead of defaulting back to main. An unreadable environment or
     * unknown branch falls back to the host default.
     */
    let parentHostId: string | undefined;
    let parentBranchName: string | undefined;
    if (unitWorkspace === "worktree" && parent.environmentId !== null) {
      try {
        const parentEnv = await bb.sdk.environments.get({ environmentId: parent.environmentId });
        parentHostId = parentEnv.hostId;
        if (typeof parentEnv.branchName === "string" && parentEnv.branchName.trim() !== "") {
          parentBranchName = parentEnv.branchName.trim();
        }
      } catch {
        parentHostId = undefined;
        parentBranchName = undefined;
      }
    }
    /**
     * The checkout one unit runs in. Without a worktree it is the orchestrator's
     * own; with one, BB creates a managed worktree off the orchestrator's branch
     * (falling back to the default branch when unknown) on the machine the
     * orchestrator runs on. A check unit or a retry passes the environment its
     * unit was spawned into, so it inspects and continues the same working tree
     * instead of opening a second one.
     */
    const parentEnv: ParentEnvironmentContext = {
      unitWorkspace,
      parentEnvironmentId: parent.environmentId,
      parentHostId,
      parentBranchName,
    };
    function environmentFor(reuseId: string | null | undefined) {
      return buildEnvironmentRequest(reuseId, parentEnv);
    }
    /**
     * The worker's title, carrying the preset it runs under: the sidebar is the
     * only place a delegation is visible, and `BUILD: …` says what the thread is
     * doing before the brief does. A title that already names the preset is left
     * alone, so the prefix is never doubled.
     */
    const baseTitle = title?.trim() || task.trim().split("\n")[0]!.slice(0, 120);
    const presetPrefix = preset === undefined ? null : `${preset.toUpperCase()}:`;
    const workerTitle =
      presetPrefix === null || baseTitle.toUpperCase().startsWith(presetPrefix)
        ? baseTitle
        : `${presetPrefix} ${baseTitle}`;
    const orchestratorId = threadId;
    const targetProjectId = projectId;

    // The mode has to be on: a stale session can keep this tool after the
    // thread was switched off, and the review gate does not monitor a thread
    // that is off, so those workers would never be nudged for a verdict.
    const orchestratorState = await getOrRecoverState(orchestratorId);
    if (orchestratorState?.enabled !== true) {
      throw new Error(
        "This thread is not in orchestrator mode, so delegations are refused. Turn the mode on in the composer first.",
      );
    }
    if (await isRecordedWorker(threadId)) {
      throw new Error(
        `${threadId} is a worker and cannot delegate. Do the unit yourself, or say it is too big in your result.`,
      );
    }

    // A named preset must be stored: silently ignoring one would leave the
    // orchestrator believing it had asked for a different model. The project's
    // worker configuration is the one that applies, global values under it.
    let workerConfig = workerFor(projectId);
    const pinnedProvider = provider ?? providerId;
    // A pinned scope runs every worker on the stored execution, or on a stored
    // kind it names: refusing here beats spawning a worker on a model the scope
    // ruled out, and both the tool and the CLI delegate command route through
    // this handler.
    if (settingsFor(projectId).workerModelPolicy === "pinned") {
      // Field names come from the shared list, so the refusal cannot drift from
      // the contract prose that promises it. The provider alias reports the
      // spelling the caller actually passed: naming `provider` on a
      // `providerId`-only call sends the orchestrator to the wrong argument.
      const passedArgs = { model, provider: provider ?? providerId, reasoning, permissionMode };
      const asked = PINNED_DELEGATION_FIELDS
        .filter((field) => passedArgs[field] !== undefined)
        .map((field) => `\`${field === "provider" && provider === undefined ? "providerId" : field}\``);
      if (asked.length > 0) {
        throw new Error(
          `This scope's worker model policy is \`pinned\`, so ${asked.join(", ")} cannot be set on a delegation. Workers run on the stored execution, or on a stored kind named as \`preset\`. Ask the user to switch the model policy to \`flexible\` to let a unit choose its own.`,
        );
      }
    }
    function resolvePresetExec(config: WorkerConfig): WorkerExecution {
      if (preset === undefined) return {};
      const stored = config.presets?.[preset];
      if (stored === undefined) {
        const available = Object.keys(config.presets ?? {});
        throw new Error(
          `No \`${preset}\` worker preset is stored.${available.length === 0 ? " This plugin has no presets configured." : ` Stored presets: ${available.join(", ")}.`}`,
        );
      }
      return executionOf(stored);
    }
    let presetExec: WorkerExecution = resolvePresetExec(workerConfig);

    // Per-delegation arguments win over a preset, which wins over the worker
    // settings; a field none of them names is left out so the worker resolves
    // the project default.
    if (provider !== undefined && providerId !== undefined && provider !== providerId) {
      throw new Error("provider and providerId must match when both are supplied.");
    }
    const rawCallPair: WorkerExecution = {
      ...(pinnedProvider === undefined ? {} : { providerId: pinnedProvider }),
      ...(model === undefined ? {} : { model }),
    };
    const callExec: WorkerExecution = {
      ...rawCallPair,
      ...(reasoning === undefined ? {} : { reasoningLevel: reasoning }),
      ...(permissionMode === undefined ? {} : { permissionMode }),
    };
    let projectOverride =
      projectId === null || projectId === undefined ? undefined : projectWorker[projectId];
    const mergedPrimary = mergeExecutionLayers(
      executionOf(live.worker),
      projectOverride === undefined ? undefined : executionOf(projectOverride),
      presetExec,
      rawCallPair,
    );
    const refreshedExecKeys = new Set<string>();
    let refreshedInCall = false;
    if (isCatalogMiss(rawCallPair) || isCatalogMiss(mergedPrimary.exec)) {
      await refreshWorkerCatalog();
      if (disposed || pluginAbort.signal.aborted) {
        throw new Error("Plugin disposed while refreshing worker catalog.");
      }
      refreshedInCall = true;
      refreshedExecKeys.add(execRefreshKey(rawCallPair));
      refreshedExecKeys.add(execRefreshKey(mergedPrimary.exec));
      workerConfig = workerFor(projectId);
      projectOverride =
        projectId === null || projectId === undefined ? undefined : projectWorker[projectId];
      if (preset !== undefined) {
        presetExec = resolvePresetExec(workerConfig);
      }
    }
    assertInCatalog(rawCallPair);
    const callOverridesProviderOrModel = pinnedProvider !== undefined || model !== undefined;
    const workerExec = effectivePrimaryExecution({
      globalWorker: executionOf(live.worker),
      projectWorker: projectOverride === undefined ? undefined : executionOf(projectOverride),
      presetExec,
      callExec,
    });
    if (refreshedInCall) {
      refreshedExecKeys.add(execRefreshKey(workerExec));
    }
    if (pinnedProvider !== undefined && workerExec.providerId !== pinnedProvider) {
      throw new Error("The worker model does not belong to the pinned provider; supply a compatible model.");
    }
    if (callOverridesProviderOrModel) {
      assertInCatalog(workerExec);
      if (
        catalogReady &&
        workerExec.providerId !== undefined &&
        workerExec.model !== undefined &&
        !providerOffersModel(workerExec.providerId, workerExec.model)
      ) {
        throw new Error(
          pinnedProvider !== undefined
            ? "The worker model does not belong to the pinned provider; supply a compatible model."
            : `Model "${workerExec.model}" does not belong to provider "${workerExec.providerId}".`,
        );
      }
    }

    const rawFallbacks = fallbacksFor(workerConfig, preset);
    const rotation = modelRotationFor(workerConfig, preset);
    const allowPrimaryRotation = pinnedProvider === undefined && model === undefined;
    const hasPresetFallback =
      preset !== undefined && normalizeFallbacks(workerConfig.presets?.[preset], true).length > 0;
    const fallbackLabel = hasPresetFallback ? `preset "${preset}" fallback` : "worker fallback";

    const candidateMeta = new Map<
      WorkerExecution,
      { sameSourcePair: boolean; isPrimary: boolean }
    >();
    candidateMeta.set(workerExec, { sameSourcePair: true, isPrimary: true });
    const mergedFallbackCandidates: WorkerExecution[] = rawFallbacks.map((fb) => {
      const merged = mergeExecutionLayers(workerExec, fb);
      candidateMeta.set(merged.exec, {
        sameSourcePair: merged.sameSourcePair,
        isPrimary: false,
      });
      return merged.exec;
    });

    assertDelegationActive(signal, "before spawning worker");
    const primaryCursorKey = rotationCursorKey(projectId, preset, {
      globalShared: rotation === "round-robin-global",
    });
    const fallbackCursorKey = rotationCursorKey(projectId, preset, { fallbacksOnly: true });
    const plan = resolveCandidatePlan({
      primary: workerExec,
      fallbacks: mergedFallbackCandidates,
      rotation,
      allowPrimaryRotation,
      nextIndex: (poolSize) => nextCursorIndex(primaryCursorKey, poolSize),
    });

    // When the configured primary starts first (no rotation away from primary),
    // keep the upfront permissionMode check on primary so invalid primary
    // permissions fail fast before touching fallback candidates.
    const primaryStartsFirst =
      plan.candidates.length === 1 ||
      !isPrimaryRoundRobin(rotation) ||
      !allowPrimaryRotation;
    if (
      primaryStartsFirst &&
      (workerExec.providerId === undefined ||
        !catalogReady ||
        isProviderAvailable(workerExec.providerId))
    ) {
      await assertSupportedPermissionMode(
        workerExec.providerId ?? parent.providerId,
        workerExec.permissionMode,
        preset === undefined ? undefined : `preset "${preset}"`,
      );
    }

    /**
     * Spawn one worker on `exec`, in `environment`, and record it against this
     * orchestrator. The spawned thread comes back so a check unit or a retry can
     * reuse the checkout this unit was given.
     */
    async function spawnWorker(
      exec: WorkerExecution,
      workerLabel: string,
      environment: ReturnType<typeof environmentFor>,
      options: {
        brief?: string;
        verifierFor?: string;
        pluginInitiated?: boolean;
        onSpawned?: (spawned: { id: string; environmentId: string | null }) => void;
        onRecordFailed?: (spawned: { id: string; environmentId: string | null }) => void;
      } = {},
    ): Promise<{ id: string; environmentId: string | null }> {
      return spawnWorkerThread({
        orchestratorId,
        projectId: targetProjectId,
        exec,
        workerLabel,
        brief: options.brief ?? task,
        hidden: hidden === true,
        environment,
        refreshedExecKeys,
        verifierFor: options.verifierFor,
        pluginInitiated: options.pluginInitiated,
        signal,
        onSpawned: options.onSpawned,
        onRecordFailed: options.onRecordFailed,
      });
    }

    interface Settled {
      status: string | null;
      output: string | null;
      /** Still working: the deadline passed, or the wait was cut short. */
      running: boolean;
      /** The caller's signal fired; nothing was read or changed. */
      aborted?: boolean;
    }

    /** Wait for one worker, record how it settled, and read what it said. */
    async function settle(workerId: string, waitTimeoutMs: number): Promise<Settled> {
      try {
        await bb.sdk.threads.wait({
          threadId: workerId,
          status: "idle",
          timeoutMs: waitTimeoutMs,
          signal,
        });
      } catch {
        // A cancelled call (Stop, abort) says nothing about the worker: do not
        // read stale output, archive it, or launch a check or fallback.
        if (signal?.aborted) return { status: null, output: null, running: true, aborted: true };
        // `wait` matches one status and polls, so an errored thread never
        // reaches `idle`: the server rejects the wait immediately with
        // "will not reach idle by waiting alone" rather than holding until the
        // timeout. That rejection is what notices a failure promptly, and the
        // status read below then decides whether to retry. A timeout lands
        // here too, which is why the status is read either way.
      }
      let status: string | null = null;
      try {
        status = (await bb.sdk.threads.get({ threadId: workerId })).status;
      } catch {
        status = null;
      }
      if (signal?.aborted) return { status: null, output: null, running: true, aborted: true };
      // Only a settled status is recorded: a non-null status is what takes a
      // delegation out of the in-flight count and makes it owe a verdict.
      if (status === "idle" || status === "error") {
        await mutateState(orchestratorId, (current) => ({
          ...current,
          delegations: current.delegations.map((delegation) =>
            delegation.threadId === workerId ? { ...delegation, status } : delegation,
          ),
        }));
      }
      // Any other status is still running, whatever the deadline says: a wait
      // that failed early must not read half-finished output.
      if (status !== "idle" && status !== "error") {
        return { status, output: null, running: true };
      }
      let output: string | null = null;
      try {
        const result = await bb.sdk.threads.output({ threadId: workerId });
        output = (result as { output?: string | null }).output ?? null;
      } catch (cause) {
        bb.log.warn(`worker output read failed for ${workerId}: ${String(cause)}`);
      }
      await maybeArchive(orchestratorId, workerId);
      return { status, output, running: false };
    }

    /** The text the orchestrator gets back about one finished worker. */
    function report(workerId: string, settled: Settled): string {
      if (settled.running) {
        return `Worker ${workerId} is still running after ${Math.round(timeoutMs / 1000)}s (status: ${settled.status ?? "unknown"}). Delegate the next unit, or wait and check it again. Do not start doing its work yourself.`;
      }
      const trimmed = (settled.output ?? "").trim();
      const body =
        trimmed === ""
          ? "(the worker produced no final text. Open the thread to see what it did.)"
          : trimmed.length > 12_000
            ? `${trimmed.slice(0, 12_000)}\n\n[truncated]`
            : trimmed;
      return `Worker ${workerId} finished with status "${settled.status ?? "unknown"}".\n\n${body}\n\nReview it. If it is wrong or incomplete, send a follow-up to a worker. Do not fix it yourself.`;
    }

    /**
     * Spawn a second worker to check the first one's work, on the execution
     * and environment that actually ran, and hand its report back with the
     * worker's. The check unit is recorded as evidence for `workerId` and is
     * not itself a unit the orchestrator has to judge.
     */
    async function runVerifier(
      workerId: string,
      workerLabel: string,
      workerOutput: string | null,
      verifierBaseExec: WorkerExecution,
      verifierEnvId: string | null,
    ): Promise<string> {
      const brief = buildVerifierBrief({
        task,
        workerTitle: workerLabel,
        workerOutput,
      });
      const verifierExec = reconcile({ ...verifierBaseExec }, true);
      let verifierId: string;
      try {
        verifierId = (
          await spawnWorker(verifierExec, `${workerLabel} (check)`, environmentFor(verifierEnvId), {
            brief,
            verifierFor: workerId,
            pluginInitiated: true,
          })
        ).id;
      } catch (cause) {
        bb.log.warn(`check unit for ${workerId} could not start: ${String(cause)}`);
        return `\n\nNo check unit ran: ${String(cause)}`;
      }
      await mutateState(orchestratorId, (current) => ({
        ...current,
        delegations: current.delegations.map((delegation) =>
          delegation.threadId === workerId ? { ...delegation, verifiedBy: verifierId } : delegation,
        ),
      }));
      const checked = await settle(verifierId, timeoutMs);
      const verdict = (checked.output ?? "").trim();
      return `\n\nCheck unit ${verifierId} ran the same brief.${
        checked.running
          ? " It is still running, so check it before you accept the work."
          : verdict === ""
            ? " It produced no final text, so open it before you accept the work."
            : `\n\n${truncateHeadTail(verdict, 8_000, true)}`
      }`;
    }

    /**
     * What a worktree unit leaves behind, named so it can be reviewed or merged.
     * An environment that cannot be read still names the id, because that is the
     * handle every `bb environment` command takes.
     */
    async function worktreeNote(environmentId: string | null): Promise<string> {
      if (unitWorkspace !== "worktree" || environmentId === null) return "";
      try {
        const environment = await bb.sdk.environments.get({ environmentId });
        const branch = environment.branchName;
        const where = branch === null ? `environment ${environmentId}` : `branch \`${branch}\``;
        // The merge brief is written out, because the orchestrator cannot merge by
        // hand: the watchdog counts that as doing the work.
        const land = `delegate a merge unit with \`workspace: "shared"\`: "Merge ${where} into this checkout and report what conflicts instead of resolving them."`;
        return `\n\nThis unit ran in its own worktree on ${where}. Nothing is merged from it: \`bb environment diff ${environmentId}\` shows what it changed. To land it, ${land}`;
      } catch {
        return `\n\nThis unit ran in its own worktree (environment ${environmentId}). Nothing is merged from it. To land it, delegate a merge unit with \`workspace: "shared"\` naming that environment.`;
      }
    }

    /** The worker's report, plus an independent check when one was asked for. */
    async function finish(
      workerId: string,
      workerLabel: string,
      settled: Settled,
      execUsed: WorkerExecution,
      envIdUsed: string | null,
    ): Promise<string> {
      const reported = `${report(workerId, settled)}${await worktreeNote(envIdUsed)}`;
      // Checking a worker that never ran is pointless: there is nothing to
      // inspect, and the orchestrator has to re-delegate that unit anyway.
      if (verify !== true || settled.running || settled.aborted || settled.status === "error") return reported;
      return `${reported}${await runVerifier(workerId, workerLabel, settled.output, execUsed, envIdUsed)}`;
    }

    const timeoutMs = Math.min(Math.max(timeoutSeconds ?? 900, 10), 3600) * 1000;
    const deadline = Date.now() + timeoutMs;

    let candidates = [...plan.candidates];
    let lazyFallbackRotation = plan.lazyFallbackRotation;
    /** The checkout the unit's workers run in, reused by its check unit and retries. */
    let workerEnvironmentId: string | null = null;
    let lastFailedWorkerId: string | undefined;
    let primaryStartFailureReason: string | undefined;
    let lastRunFailureReason: string | undefined;
    const attemptNotes: string[] = [];
    const fallbackErrors: Error[] = [];

    function wrapRetryRefusal(
      cause: unknown,
      supersededWorkerId?: string,
      launchedRetryId?: string,
    ): Error {
      const detail = cause instanceof Error ? cause.message : String(cause);
      const contextNote =
        launchedRetryId !== undefined && supersededWorkerId !== undefined
          ? ` Retry worker ${launchedRetryId} is already running, but failed worker ${supersededWorkerId} could not be marked superseded and still needs a verdict.`
          : supersededWorkerId !== undefined
            ? ` Failed worker ${supersededWorkerId} was not superseded and still needs a verdict.`
            : primaryStartFailureReason !== undefined
              ? ` Primary start failure: ${primaryStartFailureReason}`
              : "";
      const message =
        contextNote === "" || detail.includes(contextNote.trim())
          ? detail
          : `${detail}${contextNote}`;
      if (cause instanceof WorkerBudgetError) return new WorkerBudgetError(message);
      if (cause instanceof StateWriteError) return new StateWriteError(message);
      return new Error(message);
    }

    for (let attemptIndex = 0; attemptIndex < candidates.length; attemptIndex++) {
      try {
        assertDelegationActive(signal, "before spawning worker");
      } catch (abortErr) {
        if (attemptIndex > 0) {
          throw wrapRetryRefusal(abortErr, lastFailedWorkerId);
        }
        throw abortErr;
      }

      if (attemptIndex > 0 && waitForResult !== false) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          if (lastFailedWorkerId !== undefined) {
            return `${attemptNotes.join(" ")} Shared timeout (${Math.round(timeoutMs / 1000)}s) reached before trying remaining fallback(s). Failed worker ${lastFailedWorkerId} was not superseded and still needs a verdict.`;
          }
          throw new Error(
            `Shared timeout (${Math.round(timeoutMs / 1000)}s) reached before trying remaining fallback(s).${primaryStartFailureReason === undefined ? "" : ` Primary start failure: ${primaryStartFailureReason}`}`,
          );
        }
      }

      if (attemptIndex === 1 && lazyFallbackRotation && candidates.length > 2) {
        const rest = candidates.slice(1);
        const start = nextCursorIndex(fallbackCursorKey, rest.length);
        candidates = [candidates[0]!, ...rotateList(rest, start)];
        lazyFallbackRotation = false;
      }

      const candidate = candidates[attemptIndex]!;
      const meta = candidateMeta.get(candidate) ?? { sameSourcePair: true, isPrimary: false };
      const isFirstAttempt = attemptIndex === 0;
      const workerLabel = isFirstAttempt
        ? workerTitle
        : retryWorkerLabel(workerTitle, attemptIndex, meta.isPrimary);

      let resolvedExec: WorkerExecution;
      let launchedId: string;
      let launchedRetryId: string | undefined;
      const remainingCount = candidates.length - (attemptIndex + 1);
      const registerAsyncFallback =
        waitForResult === false && remainingCount > 0
          ? (spawnedRef: { id: string; environmentId: string | null }) => {
              const remainingCandidates: AsyncFallbackCandidate[] = candidates
                .slice(attemptIndex + 1)
                .map((entry) => {
                  const entryMeta = candidateMeta.get(entry);
                  return {
                    exec: entry,
                    sameSourcePair: entryMeta?.sameSourcePair ?? true,
                    isPrimary: entryMeta?.isPrimary ?? false,
                  };
                });
              asyncFallbacks.set(spawnedRef.id, {
                orchestratorId,
                projectId: targetProjectId,
                baseTitle: workerTitle,
                task,
                hidden: hidden === true,
                preset,
                parentProviderId: parent.providerId,
                parentEnv,
                workerEnvironmentId: spawnedRef.environmentId ?? workerEnvironmentId,
                hasPresetFallback,
                remainingCandidates,
                lazyFallbackRotation,
                fallbackCursorKey,
                attemptNumber: attemptIndex + 1,
                refreshedExecKeys,
              });
            }
          : undefined;
      try {
        if (isFirstAttempt && primaryStartsFirst && meta.isPrimary) {
          resolvedExec = candidate;
        } else {
          const prepared = await prepareCandidateExecution({
            exec: candidate,
            sameSourcePair: meta.sameSourcePair,
            isPrimary: meta.isPrimary,
            isRetry: !isFirstAttempt,
            preset,
            fallbackLabel,
            parentProviderId: parent.providerId,
            refreshedExecKeys,
            signal,
          });
          if (prepared === null) {
            throw new Error("Delegation aborted before spawning worker.");
          }
          resolvedExec = prepared;
        }
        const target = resolvedExec.model ?? "the project default";
        if (!isFirstAttempt) {
          bb.log.warn(
            `${lastRunFailureReason ?? primaryStartFailureReason ?? "Previous attempt failed."} Retrying on ${target}.`,
          );
        }
        const spawned = await spawnWorker(
          resolvedExec,
          workerLabel,
          environmentFor(workerEnvironmentId),
          {
            pluginInitiated: !isFirstAttempt,
            onSpawned: registerAsyncFallback,
            onRecordFailed:
              registerAsyncFallback === undefined
                ? undefined
                : (spawnedRef) => {
                    asyncFallbacks.delete(spawnedRef.id);
                  },
          },
        );
        launchedId = spawned.id;
        if (!isFirstAttempt) launchedRetryId = spawned.id;
        workerEnvironmentId = spawned.environmentId ?? workerEnvironmentId;
        if (lastFailedWorkerId !== undefined) {
          const prevFailed = lastFailedWorkerId;
          await mutateState(orchestratorId, (current) => ({
            ...current,
            delegations: current.delegations.map((delegation) =>
              delegation.threadId === prevFailed
                ? { ...delegation, supersededBy: launchedId }
                : delegation,
            ),
          }));
          lastFailedWorkerId = undefined;
        }
      } catch (cause) {
        // A cap refusal, disposal, abort, or post-spawn state write error is not
        // a provider failure: surface it immediately without trying more fallbacks.
        if (
          disposed ||
          pluginAbort.signal.aborted ||
          signal?.aborted ||
          cause instanceof WorkerBudgetError ||
          cause instanceof StateWriteError ||
          launchedRetryId !== undefined
        ) {
          if (!isFirstAttempt) {
            throw wrapRetryRefusal(cause, lastFailedWorkerId, launchedRetryId);
          }
          throw cause;
        }
        if (candidates.length === 1) throw cause;
        const err = cause instanceof Error ? cause : new Error(String(cause));
        const target = candidate.model ?? "the project default";
        if (isFirstAttempt) {
          primaryStartFailureReason = `Worker could not start on \`${target}\`: ${String(cause)}`;
          attemptNotes.push(primaryStartFailureReason);
        } else {
          fallbackErrors.push(err);
          attemptNotes.push(
            `${meta.isPrimary ? "Primary" : "Fallback"} \`${target}\` could not start: ${err.message}`,
          );
        }
        continue;
      }

      if (waitForResult === false) {
        const retryNote =
          remainingCount > 0
            ? ` Automatic fallback is active (${remainingCount} fallback${remainingCount === 1 ? "" : "s"} remaining on failure).`
            : "";
        const prefix =
          attemptIndex > 0
            ? `${attemptNotes.join(" ")} Started on ${meta.isPrimary ? "primary" : "fallback"} \`${resolvedExec.model ?? "the project default"}\` as worker ${launchedId}.\n\n`
            : "";
        return `${prefix}Delegated without waiting.\nWorker thread ${launchedId}, titled "${workerLabel}"\nCheck on it later and fold its result into your report.${retryNote}${await worktreeNote(workerEnvironmentId)}`;
      }

      const waitBudgetMs = Math.max(1, deadline - Date.now());
      const settled = await settle(launchedId, waitBudgetMs);
      const hasMoreCandidates = attemptIndex + 1 < candidates.length;
      if (
        settled.running ||
        settled.aborted ||
        settled.status !== "error" ||
        !hasMoreCandidates
      ) {
        const finishedReport = await finish(
          launchedId,
          workerLabel,
          settled,
          resolvedExec,
          workerEnvironmentId,
        );
        if (attemptIndex === 0) return finishedReport;
        const target = resolvedExec.model ?? "the project default";
        return `${attemptNotes.join(" ")} Re-delegated the same brief on \`${target}\` as worker ${launchedId}.\n\n${finishedReport}`;
      }

      // Settled with error and more fallback candidates remain: best-effort stop
      // the failed worker before spawning the next fallback to avoid provider-retry double-runs.
      lastFailedWorkerId = launchedId;
      lastRunFailureReason = `Worker ${launchedId} failed.`;
      attemptNotes.push(lastRunFailureReason);
      if (deadline - Date.now() > 0) {
        try {
          await bb.sdk.threads.stop({ threadId: launchedId });
        } catch {
          // Ignore stop failures on already-stopped or missing threads.
        }
      }
    }

    // All remaining fallback candidates failed before spawning.
    if (fallbackErrors.length === 1) {
      throw wrapRetryRefusal(fallbackErrors[0]!, lastFailedWorkerId);
    }
    const combined =
      fallbackErrors.length > 0
        ? `All fallback candidates failed: ${fallbackErrors.map((e) => e.message).join("; ")}`
        : "All worker candidates failed to start.";
    throw wrapRetryRefusal(new Error(combined), lastFailedWorkerId);
  }

  bb.agents.registerTool({
    name: DELEGATE_TOOL,
    description:
      "Hand one unit of work to a worker thread and get its result back. Optionally pin its providerId and model before it starts. The only way an orchestrator-mode thread gets work done. The worker cannot see this conversation, so `task` must be a complete, self-contained brief: goal, context, constraints, and what done means.",
    instructions:
      "In orchestrator mode, delegate every unit of real work with orchestrator_delegate instead of doing it yourself. Fan out independent units in parallel; sequence only genuine dependencies.",
    presentation: {
      label: {
        pending: "Delegating to a worker thread",
        completed: "Delegated to a worker thread",
      },
    },
    parameters: delegateParameters,
    execute: delegateTask,
  });

  bb.agents.registerTool({
    name: REVIEW_TOOL,
    description:
      "Record your verdict on one worker's output. Call it once per worker whose result you used, before you report, because the watchdog checks for it. `rejected` means the unit is re-delegated to a worker, never patched by you.",
    instructions:
      "Judge every worker whose result you used and record the verdict with orchestrator_review before you finish the turn.",
    presentation: {
      label: {
        pending: "Recording a worker review",
        completed: "Recorded a worker review",
      },
    },
    parameters: z.object({
      workerThreadId: z
        .string()
        .min(1)
        .max(120)
        .describe("The worker thread whose output you judged."),
      verdict: z
        .enum(REVIEW_VERDICTS)
        .describe("accepted, or rejected when the result is wrong or incomplete."),
      notes: z
        .string()
        .max(2_000)
        .optional()
        .describe("What you checked and what you concluded."),
      verifiedBy: z
        .string()
        .min(1)
        .max(120)
        .optional()
        .describe("The check unit's thread id, when one ran."),
    }),
    async execute({ workerThreadId, verdict, notes, verifiedBy }, { threadId }) {
      if (threadId === undefined) {
        throw new Error(`${REVIEW_TOOL} needs a thread context.`);
      }
      const state = await getState(threadId);
      const known = state?.delegations ?? [];
      const target = known.find((delegation) => delegation.threadId === workerThreadId);
      if (target === undefined) {
        const ids = known.map((delegation) => delegation.threadId).join(", ");
        throw new Error(
          `This thread has no worker ${workerThreadId}.${ids === "" ? " It has delegated nothing yet." : ` Workers it delegated: ${ids}.`}`,
        );
      }
      // Refuse a verdict while the worker is still running: judging unfinished
      // output (and archiving a live worker under retention) would cut off work
      // in progress. If the worker settled on the host before its event arrived,
      // sync that settled status here.
      let settledStatus: string | undefined;
      if (target.status === null) {
        let liveStatus: string | null = null;
        try {
          liveStatus = (await bb.sdk.threads.get({ threadId: workerThreadId })).status;
        } catch {
          liveStatus = null;
        }
        if (liveStatus !== "idle" && liveStatus !== "error") {
          throw new Error(
            `Worker ${workerThreadId} is still running (status: ${liveStatus ?? "unknown"}). Wait for it to finish before recording a verdict.`,
          );
        }
        settledStatus = liveStatus;
      }
      const cappedNotes = notes === undefined ? undefined : capStoredText(notes);
      const updated = await mutateState(threadId, (current) => ({
        ...current,
        delegations: current.delegations.map((delegation) =>
          delegation.threadId === workerThreadId
            ? {
                ...delegation,
                ...(settledStatus === undefined ? {} : { status: settledStatus }),
                verdict,
                notes: cappedNotes ?? delegation.notes ?? null,
                reviewedAt: Date.now(),
                ...(verifiedBy === undefined ? {} : { verifiedBy }),
              }
            : delegation,
        ),
      }));
      // Recording a verdict is the moment the orchestrator demonstrably read the
      // result, which is what retention waits for.
      await maybeArchive(threadId, workerThreadId);
      const reviewed = updated?.delegations.find(
        (delegation) => delegation.threadId === workerThreadId,
      );
      if (reviewed?.verifiedBy != null) {
        await maybeArchive(threadId, reviewed.verifiedBy);
      }
      const remaining = unreviewedOf(updated?.delegations ?? []).length;
      const tail =
        remaining === 0
          ? " Every worker has a verdict."
          : ` ${remaining} worker${remaining === 1 ? "" : "s"} still unjudged.`;
      return verdict === "rejected"
        ? `Recorded rejected for ${workerThreadId}. Re-delegate that unit to a worker. Do not fix it yourself.${tail}`
        : `Recorded accepted for ${workerThreadId}.${tail}`;
    },
  });

  bb.agents.configure((context) => {
    // The mirror is the only source of truth here. `configure` is synchronous
    // and receives no createdAt, so it cannot tell a thread created under the
    // new-thread default from one that merely predates it, and guessing here is
    // what once governed every mirror-less thread in the app. The dispatch
    // hook, which does have createdAt, is the single place the default lands.
    const metadata = context.pluginMetadata as Record<string, unknown>;
    const mirror = readMirror(metadata);
    const enabled = mirror !== null && mirror.enabled;
    if (!enabled) {
      // A worker this plugin spawned owns one unit, and it is the last thread
      // that should fan out again. The provider's own subagent tool cannot be
      // removed from here — `configure` only adds — so the rule is told, not
      // enforced, and the worker is the one that has to keep the brief whole.
      const spawnedBy = metadata["workerFor"];
      if (
        typeof spawnedBy === "string" &&
        spawnedBy.trim() !== "" &&
        settingsFor(context.project.id).workerSubagents === "blocked"
      ) {
        return { tools: [], skills: [], instructions: WORKER_SUBAGENT_RULE };
      }
      return { tools: [], skills: [] };
    }
    // The context carries the project, so a session's contract is the one resolved
    // for the project it belongs to rather than the plugin-wide default.
    const settings = settingsFor(context.project.id);
    const enforcement = mirror?.enforcement ?? settings.enforcement;
    const state = cache?.[context.thread.id];
    const reminders =
      state === undefined || state.violations.length === 0
        ? undefined
        : state.violations.slice(-5).map((violation) => violation.detail);
    return {
      tools: [DELEGATE_TOOL, REVIEW_TOOL],
      skills: [],
      instructions: buildInstructions({
        enforcement,
        allowReadCommands: settings.allowReadCommands,
        reminders,
        workerConfig: workerFor(context.project.id),
        extra: rulesFor(context.project.id),
        preset: settings.contractPreset,
        modelPolicy: settings.workerModelPolicy,
        workspace: settings.workerWorkspace,
        subagents: settings.orchestratorSubagents,
      }),
    };
  });

  // --- layer 2: the dispatch checkpoint ------------------------------------

  const childQueue = childMessageQueue(bb, async (threadId) => {
    if (disposed || (await getOrRecoverState(threadId))?.enabled !== true || disposed) return false;
    const thread = await bb.sdk.threads.get({ threadId });
    return !disposed && (await getOrRecoverState(threadId))?.enabled === true && !disposed &&
      settingsFor(thread.projectId).childMessageDelivery === "queued";
  });

  bb.events.on("message.queued", ({ entry }) => {
    if (childQueue.owned(entry)) return childQueue.prepare(entry.threadId);
  });
  // Once a leading batch leaves, the next child becomes the queue's prefix.
  bb.events.on("message.dispatched", ({ entry }) => childQueue.prepare(entry.threadId));
  bb.events.on("message.cancelled", ({ entry }) => childQueue.prepare(entry.threadId));

  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const threadId = ctx.thread.id;
    try {
      const resolved = await resolveThreadState(threadId);
      let state = resolved.kind === "state" ? resolved.state : undefined;
      if (resolved.kind === "absent") {
        const qualifies =
          live.defaultForNewThreads &&
          live.defaultEnabledAtMs > 0 &&
          ctx.thread.createdAt >= live.defaultEnabledAtMs &&
          // A preference for threads *you* start. Plugin-spawned background
          // workers (recap runners, watchers) are root threads too, and a
          // background worker that may only delegate is a background worker
          // that does nothing.
          ctx.initiator === "user" &&
          defaultAppliesTo({
            parentThreadId: ctx.thread.parentThreadId,
            originPluginId: ctx.thread.originPluginId,
          });
        if (qualifies) {
          const head = await timelineHead(threadId);
          let appliedDefault = false;
          state = await mutateState(threadId, (current, existed) => {
            if (existed) return current;
            appliedDefault = true;
            return {
              ...current,
              enabled: true,
              enforcement: null,
              enabledAt: new Date().toISOString(),
              lastSeq: head.seq,
              graceTurnIds: head.turnId === null ? [] : [head.turnId],
              graceSlots: 1,
            };
          });
          if (appliedDefault) {
            bb.log.info(`orchestrator mode applied by default to ${threadId}`);
          }
        }
      }
      if (state === undefined) {
        // We have never enforced this thread (or the user explicitly disabled it
        // and the record was evicted) and the default does not apply, so there is
        // no mirror of ours to correct: leave the dispatch path beyond one
        // metadata read per thread (a mirror-enabled thread whose record was
        // evicted is rebuilt above), so a forged mirror is still caught and
        // rewritten below.
        return { action: "proceed" as const };
      }
      await syncMirror(threadId, state.enabled, state.enforcement);
      const effective =
        cache !== null && Object.prototype.hasOwnProperty.call(cache, threadId)
          ? cache[threadId]!
          : state;
      if (effective.enabled) {
        const settings = settingsFor(ctx.project.id);
        if (
          settings.childMessageDelivery === "queued" &&
          (ctx.queuedMessages.length > 0 || ctx.attempt === "join-turn" || ctx.thread.status === "active")
        ) {
          const messages = ctx.queuedMessages.length > 0 ? ctx.queuedMessages : [ctx];
          // A mixed group may contain a user message or an unrelated sender.
          // Decide for the whole group without delaying either of those.
          const senders = new Set<string>();
          for (const message of messages) {
            if (
              message.initiator !== "agent" ||
              message.senderThreadId === null ||
              message.senderThreadId === "mixed"
            ) {
              senders.clear();
              break;
            }
            senders.add(message.senderThreadId);
          }
          if (senders.size > 0) {
            const children = await Promise.all(
              [...senders].map(async (senderThreadId) =>
                (await bb.sdk.threads.get({ threadId: senderThreadId })).parentThreadId === threadId,
              ),
            );
            if (children.every(Boolean)) {
              if (ctx.attempt === "join-turn" || ctx.thread.status === "active") {
                return {
                  action: "wait" as const,
                  reason: "Child messages are queued until the orchestrator finishes its current turn.",
                };
              }
              if (await childQueue.defer(threadId, ctx.queuedMessages)) {
                return { action: "wait" as const, reason: CHILD_BATCH_WAIT_REASON };
              }
            }
          }
        }
        // A dispatch is where a new turn begins, so this is where the per-turn
        // delegation budget starts counting.
        if (ctx.attempt === "start-turn") {
          await mutateState(threadId, (current) => ({ ...current, turnStartedAt: Date.now() }));
        }
        scheduleScan(threadId, 0);
      }
    } catch (cause) {
      // Never block a dispatch because the mirror could not be refreshed; the
      // next turn tries again and the watchdog still reads authoritative state.
      bb.log.warn(`dispatch sync failed for ${threadId}: ${String(cause)}`);
    }
    return { action: "proceed" as const };
  });

  // --- layer 3: the watchdog ----------------------------------------------

  const scanTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const scanning = new Set<string>();
  const pendingRescan = new Set<string>();

  function scheduleScan(threadId: string, delayMs = 750): void {
    if (disposed) return;
    const existing = scanTimers.get(threadId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      scanTimers.delete(threadId);
      void runScan(threadId);
    }, delayMs);
    // Do not hold the process open for a pending scan.
    if (typeof timer === "object" && "unref" in timer) timer.unref();
    scanTimers.set(threadId, timer);
  }

  async function runScan(threadId: string): Promise<void> {
    if (disposed) return;
    if (scanning.has(threadId)) {
      pendingRescan.add(threadId);
      return;
    }
    scanning.add(threadId);
    try {
      await scan(threadId);
    } catch (cause) {
      bb.log.warn(`scan failed for ${threadId}: ${String(cause)}`);
    } finally {
      scanning.delete(threadId);
      if (pendingRescan.delete(threadId) && !disposed) {
        void runScan(threadId);
      }
    }
  }

  async function scan(threadId: string): Promise<void> {
    // Resolved once per scan: the project a thread belongs to cannot change
    // mid-scan, and the classifier reads two values from it per row.
    const scanThread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    const scanSettings = settingsFor(scanThread?.projectId);
    const providerId = scanThread?.providerId;
    const state = await getOrRecoverState(threadId);
    if (state === undefined || !state.enabled) return;
    const enforcement = effectiveEnforcement(state);
    if (enforcement === "instruct") return;

    const timeline = await bb.sdk.threads.timeline({
      threadId,
      includeNestedRows: "true",
      ...(state.lastSeq > 0 ? { afterSequence: String(state.lastSeq) } : {}),
    });
    // Incremental responses carry row patches instead of full rows. Nested
    // rows keep work visible after a completed turn collapses to a summary.
    const rows = asScanRows(timeline.delta?.upsertRows ?? timeline.rows);
    // A worker may have been recorded while the timeline request was in flight,
    // and a thread this orchestrator owns can exist without a delegation row.
    // A child keeps `parentThreadId`; a fork keeps `sourceThreadId` and a null
    // parent. Hidden threads are included, because a worker kept out of the
    // sidebar is still owned. The classifier exempts `bb thread tell` for any
    // of them: a correction sent to a thread this orchestrator owns is
    // coordination, not work. Each read is one page, and a failed read
    // contributes nothing, so the scan keeps the delegation record and the
    // page that did succeed instead of throwing out of the scan.
    async function listedIds(
      filter: { parentThreadId: string } | { sourceThreadId: string },
    ): Promise<string[]> {
      try {
        const children = await bb.sdk.threads.list({
          ...filter,
          includeHidden: true,
          limit: MAX_CHILD_THREADS,
        });
        return children.flatMap((child) => (typeof child.id === "string" ? [child.id] : []));
      } catch {
        return [];
      }
    }
    const [childIds, forkIds] = await Promise.all([
      listedIds({ parentThreadId: threadId }),
      listedIds({ sourceThreadId: threadId }),
    ]);
    const workerThreadIds = [...new Set([
      ...((await getState(threadId))?.delegations.map((worker) => worker.threadId) ?? []),
      ...childIds,
      ...forkIds,
    ])];
    const enabledAtMs = state.enabledAt === null ? 0 : Date.parse(state.enabledAt);
    // A missing or malformed maxSeq must not poison the cursor: Math.max(2, undefined) is NaN, which persists as null.
    const reportedMaxSeq = typeof timeline.maxSeq === "number" && Number.isFinite(timeline.maxSeq) ? timeline.maxSeq : 0;
    let maxSeq = Math.max(state.lastSeq, reportedMaxSeq);
    const graceTurnIds = [...state.graceTurnIds];
    const fresh: Violation[] = [];
    // The turn the batch is about: the newest row that produced a violation.
    // Block mode stops and nudges this turn, not the first one in the batch.
    let liveTurnKey: string | null = null;
    let liveSeq = -1;
    for (const row of rows) {
      const seq = typeof row.sourceSeqEnd === "number" ? row.sourceSeqEnd : 0;
      if (seq > maxSeq) maxSeq = seq;
      if (seq !== 0 && seq <= state.lastSeq) continue;
      try {
        // A later turn can reuse a row id, so the sequence disambiguates a genuine second delivery from a new act.
        if (state.seenRowIds.includes(seenKey(row))) continue;
        const turnId = row.turnId ?? null;
        // Which turns predate the enable is decided by `startedAt` where the row
        // carries one: an earlier timestamp is history, and history must not
        // spend a grace slot. A row without one is a partial or delta row (the
        // timeline puts startedAt on the completed summary, not on every
        // patch), so "unknown" counts as present and the first post-enable turn
        // is still excused.
        const startedAt = typeof row.startedAt === "number" ? row.startedAt : enabledAtMs;
        if (
          turnId !== null &&
          !graceTurnIds.includes(turnId) &&
          graceTurnIds.length < state.graceSlots &&
          startedAt >= enabledAtMs
        ) {
          graceTurnIds.push(turnId);
        }
        // Turns that ran before the session could gain the contract are never
        // judged, only recorded.
        if (turnId !== null && graceTurnIds.includes(turnId)) continue;
        const violation = classifyRow(row, {
          allowReadCommands:
            scanSettings.allowReadCommands && scanSettings.contractPreset !== "delegate-only",
          workerThreadIds,
          subagents: scanSettings.orchestratorSubagents,
          providerId,
        });
        if (violation !== null) {
          fresh.push(violation);
          if (seq >= liveSeq) {
            liveSeq = seq;
            // A turn with no id cannot share the sentinel with the next such
            // turn: "unknown" would suppress every later stop. The row id is
            // unique per delivery, so the key still names one live turn.
            liveTurnKey = turnId ?? `unknown:${violation.id}`;
          }
        }
      } catch (cause) {
        // Fail closed when classifying a row throws: skipping it would let
        // direct work slip past the watchdog. Record it as a violation while
        // still advancing the cursor so the next scan keeps enforcing.
        bb.log.warn(`scan classifier threw for row ${row.id} in ${threadId}; recording as violation: ${String(cause)}`);
        const violation: Violation = {
          id: row.id,
          turnId: row.turnId ?? null,
          workKind:
            typeof row.workKind === "string" && row.workKind !== "" ? row.workKind : "unknown",
          detail: `classifier error on ${row.id}: ${String(cause).slice(0, 200)}`,
          detectedAt: Date.now(),
        };
        fresh.push(violation);
        if (seq >= liveSeq) {
          liveSeq = seq;
          liveTurnKey = (row.turnId ?? null) ?? `unknown:${violation.id}`;
        }
      }

    }

    if (fresh.length === 0 && maxSeq === state.lastSeq) return;

    const batchSeen = rows.map(seenKey);
    const updated = await mutateState(threadId, (current) => {
      const seenSet = new Set(current.seenRowIds);
      const nextSeen = [...current.seenRowIds];
      for (const key of batchSeen) {
        if (!seenSet.has(key)) {
          seenSet.add(key);
          nextSeen.push(key);
        }
      }
      return {
        ...current,
        lastSeq: Math.max(current.lastSeq, maxSeq),
        graceTurnIds,
        seenRowIds: nextSeen.slice(-MAX_SEEN_ROWS),
        violations: [...current.violations, ...fresh].slice(-MAX_VIOLATIONS),
      };
    });
    if (fresh.length === 0) return;

    bb.log.warn(
      `${threadId} did direct work ${fresh.length} time(s): ${fresh
        .map((violation) => violation.detail)
        .join("; ")}`,
    );
    bb.realtime.publish(STATE_CHANGED, { at: Date.now(), threadId, violations: fresh.length });
    await intervene(threadId, updated, fresh, enforcement, liveTurnKey ?? fresh[fresh.length - 1]!.id);
  }

  async function intervene(
    threadId: string,
    state: ThreadState | undefined,
    violations: readonly Violation[],
    enforcement: EnforcementLevel,
    /** Names the live turn for `lastStopTurnId`/`lastNudgeTurnId`. */
    liveTurnKey: string,
  ): Promise<void> {
    if (state === undefined) return;

    if (enforcement === "block" && state.lastStopTurnId !== liveTurnKey) {
      try {
        await bb.sdk.threads.stop({ threadId });
        await mutateState(threadId, (current) => ({ ...current, lastStopTurnId: liveTurnKey }));
        bb.log.warn(`stopped ${threadId} for doing direct work`);
      } catch (cause) {
        bb.log.warn(`stop failed for ${threadId}: ${String(cause)}`);
      }
    }

    if (state.lastNudgeTurnId === liveTurnKey) return;
    if (state.violationNudges >= settingsFor(await projectOfThread(threadId)).maxNudges) return;
    const text = buildNudge(violations, enforcement);
    try {
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }],
      });
      await mutateState(threadId, (current) => ({
        ...current,
        violationNudges: current.violationNudges + 1,
        lastNudgeTurnId: liveTurnKey,
      }));
    } catch (cause) {
      bb.log.warn(`nudge failed for ${threadId}: ${String(cause)}`);
    }
  }

  bb.events.on("experimental_thread.events", ({ thread }) => {
    void (async () => {
      const state = await getState(thread.id);
      if (state?.enabled === true) scheduleScan(thread.id);
    })();
  });

  bb.events.on("thread.idle", ({ thread }) => {
    asyncFallbacks.delete(thread.id);
    const fallbackInFlight = asyncFallbackInFlight.has(thread.id);
    void (async () => {
      if (!fallbackInFlight) {
        await syncDelegationFor(thread.id, thread.status);
      }
      const state = await getOrRecoverState(thread.id);
      if (state?.enabled === true) {
        scheduleScan(thread.id, 250);
        await checkReviews(thread.id);
      }
    })();
  });

  bb.events.on("thread.failed", ({ thread, error }) => {
    if (asyncFallbackInFlight.has(thread.id)) return;
    const asyncPlan = asyncFallbacks.get(thread.id);
    if (asyncPlan !== undefined) {
      asyncFallbacks.delete(thread.id);
      asyncFallbackInFlight.add(thread.id);
    }
    void (async () => {
      if (asyncPlan !== undefined) {
        await handleAsyncFallback(thread.id, thread.status, error, asyncPlan);
      } else {
        await syncDelegationFor(thread.id, thread.status, error);
      }
    })();
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    asyncFallbacks.delete(thread.id);
    if (asyncFallbackInFlight.has(thread.id)) {
      asyncFallbackCancelled.add(thread.id);
    }
    void (async () => {
      missingMirror.delete(thread.id);
      await dropWorkerRecord(thread.id);
      await mutateState(thread.id, () => null);
    })();
  });

  bb.events.on("thread.archived", ({ thread }) => {
    asyncFallbacks.delete(thread.id);
    if (asyncFallbackInFlight.has(thread.id)) {
      asyncFallbackCancelled.add(thread.id);
    }
    void (async () => {
      // Unarchiving may find the mirror still enabled even when no KV record existed.
      missingMirror.delete(thread.id);
      // A worker archived while its record is still in flight will not report
      // again, so close the record rather than count it forever. Preserve
      // settled idle/error statuses, and record mid-run archiving as "archived".
      const owner = await resolveOwner(thread.id);
      if (owner !== undefined) {
        const settled =
          thread.status === "idle"
            ? "idle"
            : thread.status === "error"
              ? "error"
              : "archived";
        await settleIfInFlight(owner, thread.id, settled);
      }
      // An archived orchestrator's record is dead weight unless it still owes
      // something; keep it then, and let a prune drop it otherwise.
      const state = cache?.[thread.id];
      if (
        state !== undefined &&
        state.delegations.every((delegation) => delegation.status !== null && !needsVerdict(delegation))
      ) {
        await mutateState(thread.id, () => null);
      }
    })();
  });

  /** A deleted worker has nothing left to judge or to wait for: forget its record. */
  async function dropWorkerRecord(workerThreadId: string): Promise<void> {
    const owner = await resolveOwner(workerThreadId);
    if (owner === undefined) return;
    await mutateState(owner, (current) => ({
      ...current,
      delegations: current.delegations.filter((delegation) => delegation.threadId !== workerThreadId),
    }));
  }

  /** Mark a delegation settled only if it is still recorded as in flight. */
  async function settleIfInFlight(owner: string, workerThreadId: string, status: string): Promise<void> {
    asyncFallbacks.delete(workerThreadId);
    await mutateState(owner, (current) => ({
      ...current,
      delegations: current.delegations.map((delegation) =>
        delegation.threadId === workerThreadId && delegation.status === null
          ? { ...delegation, status }
          : delegation,
      ),
    }));
  }

  /**
   * Re-check delegations still recorded as running against the host. A missed
   * `thread.idle`/`thread.failed` (plugin reload, a stopped or removed worker)
   * would otherwise leave them counted against the parallel cap forever.
   */
  async function reconcileWorkers(owner: string): Promise<void> {
    const state = await getState(owner);
    if (state === undefined) return;
    for (const delegation of state.delegations.filter((entry) => entry.status === null)) {
      if (disposed) return;
      try {
        const thread = await bb.sdk.threads.get({ threadId: delegation.threadId });
        if (thread.status !== "idle" && thread.status !== "error") continue;
        if (Date.now() - delegation.createdAt < RECONCILE_GRACE_MS) continue;
        await settleIfInFlight(owner, delegation.threadId, thread.status);
      } catch (cause) {
        if (isNotFoundError(cause)) {
          // The worker no longer exists, so it is not running.
          await settleIfInFlight(owner, delegation.threadId, "error");
        } else {
          bb.log.warn(
            `reconcile read failed for worker ${delegation.threadId}; leaving status unchanged: ${String(cause)}`,
          );
        }
      }
    }
  }

  /**
   * The orchestrator whose delegation this worker is, if any. A worker that
   * settles while its orchestrator is not watching it is only visible through
   * this lookup. A delegation made with `waitForResult: false` settles that way.
   */
  function ownerOf(workerThreadId: string): string | undefined {
    for (const [threadId, state] of Object.entries(cache ?? {})) {
      if (state.delegations.some((delegation) => delegation.threadId === workerThreadId)) {
        return threadId;
      }
    }
    return undefined;
  }

  /**
   * Look up the orchestrator owning `workerThreadId`, waiting for any queued
   * state write to land if the first cache read misses.
   */
  async function resolveOwner(workerThreadId: string): Promise<string | undefined> {
    await readAll();
    const owner = ownerOf(workerThreadId);
    if (owner !== undefined) return owner;
    await mutationQueue.catch(() => undefined);
    return ownerOf(workerThreadId);
  }

  /**
   * Keep a delegation's record in step when its worker settles on its own, and
   * carry the failure text across so the orchestrator is told why, not just
   * that it errored.
   */
  async function syncDelegationFor(
    workerThreadId: string,
    status: string,
    failure?: string | null,
  ): Promise<void> {
    const owner = await resolveOwner(workerThreadId);
    if (owner === undefined) return;
    const cappedFailure = failure === undefined || failure === null ? undefined : capStoredText(failure);
    let skipped = false;
    await mutateState(owner, (current) => {
      const existing = current.delegations.find((delegation) => delegation.threadId === workerThreadId);
      if (existing === undefined) {
        skipped = true;
        return current;
      }
      if (
        existing.status === "error" &&
        (existing.supersededBy !== undefined ||
          (status === "error" &&
            existing.failure?.includes("Automatic fallback exhausted") === true))
      ) {
        skipped = true;
        return current;
      }
      skipped = false;
      return {
        ...current,
        delegations: current.delegations.map((delegation) =>
          delegation.threadId === workerThreadId
            ? {
                ...delegation,
                status,
                ...(cappedFailure === undefined ? {} : { failure: cappedFailure }),
              }
            : delegation,
        ),
      };
    });
    if (!skipped) {
      await checkReviews(owner);
    }
  }

  /**
   * Archive a worker the retention policy covers. Called where the plugin learns
   * the orchestrator has read a result: when it settles a worker it was waiting
   * on, and when a verdict is recorded. The second place matters because a
   * delegation made with `waitForResult: false` is never settled here, and
   * retention that only worked for waited delegations would be a trap.
   */
  async function maybeArchive(ownerThreadId: string, workerId: string): Promise<void> {
    const retention = settingsFor(await projectOfThread(ownerThreadId)).workerRetention;
    if (retention === "keep") return;
    const state = await getState(ownerThreadId);
    const delegation = state?.delegations.find((entry) => entry.threadId === workerId);
    if (delegation === undefined || delegation.status === null) return;
    if (retention === "archive-checks" && delegation.verifierFor === undefined) {
      return;
    }
    try {
      await bb.sdk.threads.archive({ threadId: workerId });
      bb.log.info(`archived worker ${workerId} (retention: ${retention})`);
    } catch (cause) {
      bb.log.warn(`could not archive worker ${workerId}: ${String(cause)}`);
    }
  }

  /**
   * Refuse a delegation that would exceed either fan-out cap. Both counts come
   * from this plugin's own records, so the orchestrator is told which cap it hit
   * and what to do about it.
   */
  async function assertWithinBudget(
    threadId: string,
    countPerTurn: boolean,
    projectId: string,
  ): Promise<void> {
    const settings = settingsFor(projectId);
    // Phantom in-flight workers (a missed settle event) would hold the cap
    // forever, so when the cap looks reached, re-check them against the host
    // first. Outside the queue: reconciling writes through it.
    if (settings.maxParallelWorkers > 0) {
      const before = await getState(threadId);
      const nulls = before?.delegations.filter((delegation) => delegation.status === null).length ?? 0;
      if (nulls + (pendingClaims.get(threadId)?.parallel ?? 0) >= settings.maxParallelWorkers && nulls > 0) {
        await reconcileWorkers(threadId);
      }
    }
    // Inside the write queue, and counting the claims already in flight: a check
    // that reads the state beside another claim lets two simultaneous
    // delegations both pass their cap.
    await enqueue(async () => {
      const state = await getState(threadId);
      if (state === undefined) return;
      const pending = pendingClaims.get(threadId) ?? { parallel: 0, turn: 0 };
      if (settings.maxParallelWorkers > 0) {
        const inFlight =
          state.delegations.filter((delegation) => delegation.status === null).length + pending.parallel;
        if (inFlight >= settings.maxParallelWorkers) {
          throw new WorkerBudgetError(
            `${inFlight} workers are still running and this plugin caps parallel workers at ${settings.maxParallelWorkers}. Wait for one to finish, or raise maxParallelWorkers (0 removes the cap).`,
          );
        }
      }
      // The per-turn cap governs what the orchestrator chose to fan out. A check
      // unit or a fallback retry is this plugin's own decision, and counting it
      // would let a tight cap silently defeat `verify: true`.
      if (countPerTurn && settings.maxDelegationsPerTurn > 0) {
        // Until the first dispatch of a session there is no turn yet, so the
        // window starts when the mode was enabled rather than being ignored.
        const enabledAtMs = state.enabledAt === null ? 0 : Date.parse(state.enabledAt);
        const since = Math.max(state.turnStartedAt, Number.isNaN(enabledAtMs) ? 0 : enabledAtMs);
        const thisTurn =
          state.delegations.filter((delegation) => delegation.createdAt >= since).length + pending.turn;
        if (thisTurn >= settings.maxDelegationsPerTurn) {
          throw new WorkerBudgetError(
            `This turn has delegated ${thisTurn} workers and this plugin caps a turn at ${settings.maxDelegationsPerTurn}. Fold what came back into a report, or raise maxDelegationsPerTurn (0 removes the cap).`,
          );
        }
      }
      reserveClaim(threadId, countPerTurn);
    });
  }

  /**
   * The marker for the unjudged set when a reminder is due, or undefined when the
   * gate is closed: not enabled, instruct level, nothing unjudged, already
   * reminded for this set, or out of reminders.
   */
  function reviewNudgeMarker(state: ThreadState, maxNudges: number): string | undefined {
    if (!state.enabled) return undefined;
    if (effectiveEnforcement(state) === "instruct") return undefined;
    const unreviewed = unreviewedOf(state.delegations);
    if (unreviewed.length === 0) return undefined;
    const marker = unreviewed
      .map((delegation) => delegation.threadId)
      .sort()
      .join(",");
    if (state.lastReviewNudge === marker) return undefined;
    if (state.reviewNudges >= maxNudges) return undefined;
    return marker;
  }

  /**
   * The review gate: a turn that ended with workers nobody judged gets one
   * reminder, and only while its orchestrator is idle, since a nudge sent mid-turn
   * would queue behind the very work it is asking about.
   *
   * A finished turn cannot be stopped after the fact, so `block` behaves as
   * `guard` here. That limit is documented rather than papered over.
   *
   * It spends its own per-thread reminder counter, with the same cap as the
   * watchdog's, so direct-work corrections cannot use up the unjudged-worker ones.
   */
  async function checkReviews(threadId: string): Promise<void> {
    const maxNudges = settingsFor(await projectOfThread(threadId)).maxNudges;
    // Cheap guard first: an unrelated idle event should not cost a thread read.
    const before = await getState(threadId);
    if (reviewNudgeMarker(before ?? emptyState(Date.now()), maxNudges) === undefined) return;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.status !== "idle" && thread.status !== "error") return;
    } catch (cause) {
      bb.log.warn(`review gate could not read ${threadId}: ${String(cause)}`);
      return;
    }
    // Claim inside the serialized mutation: two events for the same unjudged set
    // must not both send a reminder and spend two of the budget.
    let claimed: { titles: string[]; count: number; marker: string; enforcement: EnforcementLevel } | undefined;
    await mutateState(threadId, (current) => {
      const marker = reviewNudgeMarker(current, maxNudges);
      if (marker === undefined) return current;
      const unreviewed = unreviewedOf(current.delegations);
      claimed = {
        titles: unreviewed.map((delegation) => delegation.title),
        count: unreviewed.length,
        marker,
        enforcement: effectiveEnforcement(current),
      };
      return {
        ...current,
        reviewNudges: current.reviewNudges + 1,
        lastReviewNudge: marker,
      };
    });
    if (claimed === undefined) return;
    const { titles, count, marker, enforcement } = claimed;
    try {
      await bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [
          {
            type: "text",
            text: buildReviewNudge(titles, enforcement),
            mentions: [],
          },
        ],
      });
      bb.log.warn(`${threadId} ended a turn with ${count} unjudged worker(s)`);
    } catch (cause) {
      bb.log.warn(`review nudge failed for ${threadId}: ${String(cause)}`);
      // Give the reminder back: the marker would otherwise mute the gate for this set.
      await mutateState(threadId, (current) =>
        current.lastReviewNudge === marker
          ? {
              ...current,
              reviewNudges: Math.max(0, current.reviewNudges - 1),
              lastReviewNudge: null,
            }
          : current,
      ).catch(() => undefined);
    }
  }

  // --- RPC -----------------------------------------------------------------

  /** Project-scope worker view: own stored overrides alongside the effective merged config. */
  function projectWorkerView(projectId: string): ProjectWorkerDto {
    return {
      own: projectWorker[projectId] ?? {},
      effective: workerFor(projectId),
    };
  }

  /** Strip empty nested containers so clearing the last preset, fallback, or rotation drops the override cleanly. */
  function normalizeProjectWorkerConfig(config: WorkerConfig | null): WorkerConfig | null {
    if (config === null) return null;
    const cleanedExecution = executionFields(config);
    const preserveRawFallbacks =
      Array.isArray(config.fallbacks) &&
      (config.fallbacks.length > MAX_FALLBACKS ||
        config.fallbacks.some(
          (entry) =>
            isNonEmptyExecution(entry) &&
            (entry.providerId === undefined || entry.model === undefined),
        ));
    const nextFallbackFields = preserveRawFallbacks
      ? { fallbacks: config.fallbacks }
      : canonicalFallbackFields(normalizeFallbacks(config, false));
    const nextRotation = isOneOf(MODEL_ROTATION_MODES, config.modelRotation)
      ? { modelRotation: config.modelRotation }
      : {};
    const nextPresets = cleanPresets(config.presets);
    const normalized: WorkerConfig = {
      ...cleanedExecution,
      ...nextFallbackFields,
      ...nextRotation,
      ...(nextPresets === undefined ? {} : { presets: nextPresets }),
    };
    return Object.keys(normalized).length === 0 ? null : normalized;
  }

  bb.rpc.register(rpcContract, {
    get_state: async ({ threadId }) =>
      toDto(threadId, await getDisplayState(threadId), settingsFor(await projectOfThread(threadId))),
    set_enabled: async ({ threadId, enabled, enforcement }) => {
      const state = await setEnabled(threadId, enabled, enforcement ?? null);
      return toDto(threadId, state, settingsFor(await projectOfThread(threadId)));
    },
    get_default: async () => ({ enabled: live.defaultForNewThreads }),
    set_default: async ({ enabled }) => ({ enabled: await setDefault(enabled) }),
    get_contract: async ({ threadId }) => ({
      text: await contractText(threadId),
      extra: extraInstructions,
      limit: EXTRA_INSTRUCTION_LIMIT,
    }),
    set_contract: async ({ extra }) => {
      // Store first: the returned text has to be the text this write produced,
      // not the one it replaced.
      const stored = await setExtraInstructions(extra);
      return { text: await contractText(null), extra: stored, limit: EXTRA_INSTRUCTION_LIMIT };
    },
    get_worker_execution: async () => live.worker,
    get_project_worker: async ({ projectId }) => projectWorkerView(projectId),
    set_project_worker: async ({ projectId, config }) => {
      const warnings: string[] = [];
      await writeProjectWorker(projectId, normalizeProjectWorkerConfig(config), warnings);
      return {
        ...projectWorkerView(projectId),
        ...(warnings.length === 0 ? {} : { warnings }),
      };
    },
    get_project_rules: async ({ projectId }) => ({
      text: await contractText(null, projectId),
      extra: rulesFor(projectId),
      limit: EXTRA_INSTRUCTION_LIMIT,
    }),
    set_project_rules: async ({ projectId, extra }) => {
      await writeProjectRules(projectId, extra);
      return {
        text: await contractText(null, projectId),
        extra: rulesFor(projectId),
        limit: EXTRA_INSTRUCTION_LIMIT,
      };
    },
    get_scope_settings: async ({ projectId }) => scopeSettings(projectId),
    set_scope_setting: async ({ projectId, key, value }) => {
      if (projectId === null) {
        // The global record always carries a value, so there is nothing to clear:
        // an inherit click at that scope would have nowhere to fall back to.
        if (value === null) {
          throw new Error("The global scope has no inherited value to fall back to; send the value to store.");
        }
        // A computed key widens the literal to an index signature, which only the
        // cast narrows back; the schema above already checked the key.
        await writeSettings({ [key]: value } as Partial<OrchestratorSettings>);
      } else {
        const current = { ...(projectSettings[projectId] ?? {}) };
        if (value === null) delete current[key];
        else Object.assign(current, { [key]: value });
        await writeProjectSettings(projectId, current);
      }
      return scopeSettings(projectId);
    },
    // The stored presets are not part of an execution edit: a payload that omits
    // them (or clears the execution with null) keeps them. An explicit `presets`
    // key, `{}` included, is the only way to change them over this RPC.
    set_worker_execution: async (next) => {
      const warnings: string[] = [];
      const presets = next === null ? live.worker.presets : (next.presets ?? live.worker.presets);
      const stored = await setWorkerConfig(
        next === null
          ? presets === undefined ? null : { presets }
          : presets === undefined ? next : { ...next, presets },
        warnings,
      );
      return {
        ...stored,
        ...(warnings.length === 0 ? {} : { warnings }),
      };
    },
    clear_violations: async ({ threadId }) => {
      const state = await clearViolations(threadId);
      return toDto(threadId, state, settingsFor(await projectOfThread(threadId)));
    },
  });

  // --- CLI -----------------------------------------------------------------

  const threadOption = {
    thread: {
      type: "string",
      description: "Thread id. Defaults to the thread running this command.",
      aliases: ["t"],
    },
    json: { type: "boolean", description: "Emit machine-readable JSON" },
  } as const;

  /**
   * The settings flags a `scope` call names, in the stored shape. One mapping for
   * both scopes, so a flag cannot mean one field at the global scope and another
   * at a project's.
   */
  interface ScopeSettingsFlags {
    enforcement?: EnforcementLevel;
    "read-commands"?: "on" | "off";
    "max-nudges"?: number;
    "max-parallel"?: number;
    "max-per-turn"?: number;
    "contract-preset"?: ContractPresetId;
    "model-policy"?: WorkerModelPolicy;
    retention?: WorkerRetention;
    "worker-workspace"?: WorkerWorkspace;
    "child-messages"?: "queued" | "immediate";
    "orchestrator-subagents"?: OrchestratorSubagentPolicy;
    "worker-subagents"?: WorkerSubagentPolicy;
  }

  function settingsPatch(options: ScopeSettingsFlags): Partial<OrchestratorSettings> {
    return {
      ...(options.enforcement === undefined ? {} : { enforcement: options.enforcement }),
      ...(options["read-commands"] === undefined
        ? {}
        : { allowReadCommands: options["read-commands"] === "on" }),
      ...(options["max-nudges"] === undefined ? {} : { maxNudges: options["max-nudges"] }),
      ...(options["max-parallel"] === undefined ? {} : { maxParallelWorkers: options["max-parallel"] }),
      ...(options["max-per-turn"] === undefined ? {} : { maxDelegationsPerTurn: options["max-per-turn"] }),
      ...(options["contract-preset"] === undefined
        ? {}
        : { contractPreset: options["contract-preset"] }),
      ...(options["model-policy"] === undefined
        ? {}
        : { workerModelPolicy: options["model-policy"] }),
      ...(options.retention === undefined ? {} : { workerRetention: options.retention }),
      ...(options["worker-workspace"] === undefined
        ? {}
        : { workerWorkspace: options["worker-workspace"] }),
      ...(options["child-messages"] === undefined
        ? {}
        : { childMessageDelivery: options["child-messages"] }),
      ...(options["orchestrator-subagents"] === undefined
        ? {}
        : { orchestratorSubagents: options["orchestrator-subagents"] }),
      ...(options["worker-subagents"] === undefined
        ? {}
        : { workerSubagents: options["worker-subagents"] }),
    };
  }

  function resolveThreadId(explicit: string | undefined, ctx: { threadId?: string }): string {
    const threadId = explicit?.trim() || ctx.threadId;
    if (threadId === undefined || threadId === "") {
      throw new PluginCliError("no thread to act on", {
        code: "thread_required",
        hint: "Pass --thread <thread-id>, or run this inside a bb thread.",
      });
    }
    return threadId;
  }

  function render(
    json: boolean | undefined,
    value: unknown,
    text: string,
    stderr?: string,
  ): { exitCode: number; stdout: string; stderr?: string } {
    return {
      exitCode: 0,
      stdout: json === true ? JSON.stringify(value, null, 2) : text,
      ...(stderr === undefined || stderr === "" ? {} : { stderr }),
    };
  }

  function formatWarningStderr(warnings: readonly string[]): string | undefined {
    return warnings.length === 0
      ? undefined
      : warnings.map((warning) => `Warning: ${warning}`).join("\n");
  }

  /** The stored presets, one line each. */
  function describePresets(
    presets: WorkerConfig["presets"],
    indent = "  ",
    workerRotation: ModelRotationMode = "sequential",
  ): string {
    const entries = Object.entries(presets ?? {});
    return entries.length === 0
      ? ""
      : entries
          .map(([name, preset]) => {
            const exec = executionOf(preset);
            const fallbacks = normalizeFallbacks(preset, true);
            const parts: string[] = [];
            if (isNonEmptyExecution(exec)) {
              parts.push(describeWorkerExecution(exec));
            }
            if (fallbacks.length === 1) {
              parts.push(`fallback ${describeWorkerExecution(fallbacks[0]!)}`);
            } else if (fallbacks.length > 1) {
              parts.push(
                `fallbacks [${fallbacks.map((fb, idx) => `${idx + 1}. ${describeWorkerExecution(fb)}`).join("; ")}]`,
              );
            }
            if (
              preset.modelRotation !== undefined &&
              (preset.modelRotation !== "sequential" ||
                workerRotation !== "sequential" ||
                parts.length === 0)
            ) {
              parts.push(`rotation ${preset.modelRotation}`);
            }
            const summary =
              parts.length === 0 ? describeWorkerExecution(exec) : parts.join(", ");
            return `\n${indent}preset ${name}: ${summary}`;
          })
          .join("");
  }

  /**
   * Apply `--clear-fallback`, `--add-fallback`, `--remove-fallback`, or
   * `--fallback-*` CLI flags to a stored fallback chain.
   * Refuses incomplete patches, out-of-range indices, or overflow past
   * `MAX_FALLBACKS` with `invalid_fallback`.
   */
  function patchCliFallbacks(
    existingList: readonly WorkerExecution[],
    patch: WorkerExecution,
    hasPatch: boolean,
    options: {
      clear: boolean;
      add: boolean;
      removeRaw: string | undefined;
      presetName?: WorkerPresetName;
    },
  ): WorkerExecution[] {
    const target =
      options.presetName === undefined
        ? "Worker fallback"
        : `Preset "${options.presetName}" fallback`;
    if (options.clear) return [];
    if (options.add) {
      if (patch.providerId === undefined || patch.model === undefined) {
        throw new PluginCliError(
          `${target} requires both --fallback-provider and --fallback-model.`,
          { code: "invalid_fallback" },
        );
      }
      if (existingList.length >= MAX_FALLBACKS) {
        throw new PluginCliError(
          `${target} chain already has the maximum of ${MAX_FALLBACKS} fallbacks.`,
          { code: "invalid_fallback" },
        );
      }
      return [...existingList, patch];
    }
    if (options.removeRaw !== undefined) {
      const trimmed = options.removeRaw.trim();
      if (!/^[1-9]\d*$/.test(trimmed)) {
        throw new PluginCliError(
          `--remove-fallback requires a 1-based positive integer index (got "${options.removeRaw}").`,
          { code: "invalid_fallback" },
        );
      }
      const index = Number(trimmed);
      if (existingList.length === 0 || index > existingList.length) {
        throw new PluginCliError(
          `--remove-fallback index ${index} is out of range (${target} has ${existingList.length} fallback${existingList.length === 1 ? "" : "s"}).`,
          { code: "invalid_fallback" },
        );
      }
      return existingList.filter((_, idx) => idx !== index - 1);
    }
    if (!hasPatch) return [...existingList];
    const merged: WorkerExecution = { ...existingList[0], ...patch };
    if (merged.providerId === undefined || merged.model === undefined) {
      throw new PluginCliError(
        `${target} requires both --fallback-provider and --fallback-model.`,
        { code: "invalid_fallback" },
      );
    }
    return existingList.length <= 1 ? [merged] : [merged, ...existingList.slice(1)];
  }

  /** The retry chain, named after the execution it belongs to. */
  function describeFallbacks(
    config: Pick<WorkerConfig, "fallback" | "fallbacks">,
    indent = "",
  ): string {
    const list = normalizeFallbacks(config, false);
    if (list.length === 0) return "";
    if (list.length === 1) {
      return `\n${indent}A failed worker is retried on: ${describeWorkerExecution(list[0]!)}`;
    }
    return `\n${indent}Fallback chain (${list.length}):${list
      .map((fb, idx) => `\n${indent}  ${idx + 1}. ${describeWorkerExecution(fb)}`)
      .join("")}`;
  }

  /** Non-default model rotation line, omitted for default sequential mode. */
  function describeRotation(rotation: ModelRotationMode | undefined, indent = ""): string {
    if (rotation === undefined || rotation === "sequential") return "";
    return `\n${indent}Model rotation: ${rotation}`;
  }

  /** Inline CLI marker for a kept stored provider that is currently unavailable or unlisted. */
  function unavailableProviderMarker(providerId: string | undefined): string {
    if (providerId === undefined || !catalogReady || isProviderAvailable(providerId)) return "";
    return unavailableProviders.has(providerId)
      ? " (provider unavailable)"
      : " (provider not in catalog)";
  }

  /**
   * Collect read-time warnings for any kept unavailable/unlisted explicit pairs
   * in `config`, optionally merged after `existingWarnings` while avoiding
   * duplicates for slots already reported as kept on the current write.
   */
  function unavailablePairWarnings(
    config: WorkerConfig,
    existingWarnings: readonly string[] = [],
  ): string[] {
    if (!catalogReady) return [...existingWarnings];
    const notes = [...existingWarnings];
    const check = (exec: WorkerExecution | undefined, context: string) => {
      if (!isUnavailableExplicitPair(exec)) return;
      const keptPhrase = `keeping stored ${context} "${exec.providerId}/${exec.model}"`;
      if (notes.some((existing) => existing.includes(keptPhrase))) return;
      pushWarning(
        notes,
        `Provider "${exec.providerId}" ${providerUnavailableDetail(exec.providerId)} (${context}: "${exec.providerId}/${exec.model}").`,
      );
    };
    check(executionOf(config), "worker execution");
    for (const fb of normalizeFallbacks(config, false)) {
      check(fb, "worker fallback");
    }
    for (const [name, preset] of Object.entries(config.presets ?? {})) {
      if (preset === undefined) continue;
      check(executionOf(preset), `preset "${name}"`);
      for (const presetFb of normalizeFallbacks(preset, true)) {
        check(presetFb, `preset "${name}" fallback`);
      }
    }
    return notes;
  }

  /** One line naming what a delegation's worker will run on. */
  function describeWorkerExecution(exec: OrchestratorStateDto["workerExecution"]): string {
    const parts = [
      exec.providerId === undefined
        ? null
        : `provider ${exec.providerId}${unavailableProviderMarker(exec.providerId)}`,
      exec.model === undefined ? null : `model ${exec.model}`,
      exec.reasoningLevel === undefined ? null : `reasoning ${exec.reasoningLevel}`,
      exec.serviceTier === undefined ? null : `tier ${exec.serviceTier}`,
      exec.permissionMode === undefined ? null : `permission ${exec.permissionMode}`,
    ].filter((part): part is string => part !== null);
    return parts.length === 0 ? "project default (no worker override)" : parts.join(", ");
  }

  function describeState(
    threadId: string,
    state: OrchestratorStateDto,
    scope: { projectId: string; overridden: readonly string[] } | null = null,
    workerConfig: WorkerConfig = {},
  ): string {
    const effectiveExec = executionOf(workerConfig);
    const workerExecForDisplay =
      Object.keys(effectiveExec).length > 0 ? effectiveExec : state.workerExecution;
    const lines = [
      `thread ${threadId}`,
      `  scope:             ${scope === null ? "global" : `project ${scope.projectId}${scope.overridden.length === 0 ? " (inherits everything)" : ` (overrides: ${scope.overridden.join(", ")})`}`}`,
      `  orchestrator mode: ${state.enabled ? "ON" : "off"}`,
      `  enforcement:       ${state.effectiveEnforcement}${
        state.enforcement === null ? " (plugin default)" : " (thread override)"
      }`,
      `  violations:        ${state.violations.length}`,
      `  nudges sent:       ${state.violationNudges} of ${state.maxNudges} for direct work, ${state.reviewNudges} of ${state.maxNudges} for unjudged workers`,
      `  delegations:       ${state.delegations.length}`,
      `  workers run as:    ${describeWorkerExecution(workerExecForDisplay)}${describeFallbacks(workerConfig, "    ")}${describeRotation(workerConfig.modelRotation, "    ")}${describePresets(workerConfig.presets, "    ", workerConfig.modelRotation)}`,
      `  reviews:           ${state.reviewed} judged, ${state.unreviewed} waiting`,
      `  fan-out cap:       ${
        state.maxParallelWorkers === 0 ? "none" : `${state.maxParallelWorkers} in flight`
      }, ${state.maxDelegationsPerTurn === 0 ? "none" : `${state.maxDelegationsPerTurn} per turn`}`,
    ];
    if (state.violations.length > 0) {
      lines.push("  recent direct work:");
      for (const violation of state.violations.slice(-5)) {
        lines.push(`    - ${violation.detail}`);
      }
    }
    return lines.join("\n");
  }

  bb.cli.register(
    defineCli({
      name: "orchestrator-mode",
      summary: "Force a thread to delegate every unit of work instead of doing it",
      description:
        "Turn orchestrator mode on for a thread and it may only read, plan, ask, delegate and report. `bb orchestrator-mode --help` for every command.",
      commands: {
        status: cliCommand({
          summary: "Show a thread's orchestrator mode, violations and delegations",
          options: threadOption,
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const projectId = await projectOfThread(threadId);
            const effectiveWorker = workerFor(projectId);
            const state = toDto(threadId, await getDisplayState(threadId), settingsFor(projectId));
            const scope =
              projectId === null ? null : { projectId, overridden: Object.keys(projectSettings[projectId] ?? {}) };
            const readWarnings = unavailablePairWarnings(effectiveWorker);
            return render(
              input.options.json,
              state,
              describeState(threadId, state, scope, effectiveWorker),
              formatWarningStderr(readWarnings),
            );
          },
        }),
        delegate: cliCommand({
          summary: "Delegate to a worker when the native tool is unavailable",
          options: {
            ...threadOption,
            task: { type: "string", required: true, description: "Complete, self-contained worker brief (1–20,000 characters)" },
            title: { type: "string", description: "Worker title (at most 200 characters)" },
            provider: { type: "string", aliases: ["provider-id", "providerId"], description: "Pin the worker's registered provider before it starts (1–120 characters)" },
            model: { type: "string", description: "Pin the worker's model before it starts (1–200 characters)" },
            "no-wait": { type: "boolean", description: "Return immediately so other units can be delegated" },
            timeout: { type: "integer", min: 10, max: 3600, description: "Wait timeout in seconds (default 900)" },
            hidden: { type: "boolean", description: "Keep the worker out of the sidebar" },
            workspace: {
              type: "enum",
              values: ["shared", "worktree"],
              description: "Where this unit runs: shared (the orchestrator's checkout) or worktree. Required when the scope's worker workspace is mixed",
            },
          },
          async run(input, ctx) {
            // `--thread` names the orchestrator the worker is credited to, so
            // delegating requires an identified calling thread that matches
            // `--thread` (when passed) and is not itself a recorded worker.
            const caller = ctx.threadId?.trim();
            if (caller === undefined || caller === "") {
              if (input.options.thread !== undefined && input.options.thread.trim() !== "") {
                throw new PluginCliError("--thread cannot be used without a calling thread", {
                  code: "caller_required",
                  hint: "Run `bb orchestrator-mode delegate` inside the orchestrator thread without --thread.",
                });
              }
              throw new PluginCliError("no thread to act on", {
                code: "thread_required",
                hint: "Run this inside an orchestrator thread.",
              });
            }
            const threadId = resolveThreadId(input.options.thread, ctx);
            if (caller !== threadId) {
              throw new PluginCliError(`--thread ${threadId} is not the calling thread (${caller})`, {
                code: "thread_mismatch",
                hint: "A thread can only delegate as itself. Omit --thread.",
              });
            }
            if (await isRecordedWorker(caller)) {
              throw new PluginCliError(`${caller} is a worker and cannot delegate`, {
                code: "worker_cannot_delegate",
                hint: "Do the unit yourself, or say it is too big in your result.",
              });
            }
            const parsed = delegateParameters.safeParse({
              task: input.options.task,
              title: input.options.title,
              provider: input.options.provider,
              model: input.options.model,
              waitForResult: input.options["no-wait"] !== true,
              timeoutSeconds: input.options.timeout,
              hidden: input.options.hidden,
              workspace: input.options.workspace,
            });
            if (!parsed.success) {
              throw new PluginCliError("invalid delegation arguments", {
                code: "invalid_arguments",
                hint: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
              });
            }
            const output = await delegateTask(parsed.data, {
              ...ctx, threadId,
              projectId: input.options.thread === undefined ? ctx.projectId : undefined,
            });
            return render(input.options.json, { output }, output);
          },
        }),
        on: cliCommand({
          summary: "Turn orchestrator mode on for a thread",
          options: {
            ...threadOption,
            enforcement: {
              type: "enum",
              values: [...ENFORCEMENT_LEVELS],
              description: "Override the plugin's enforcement level for this thread",
            },
          },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const caller = ctx.threadId?.trim();
            if (caller !== undefined && caller !== "" && caller !== threadId) {
              throw new PluginCliError(`--thread ${threadId} is not the calling thread (${caller})`, {
                code: "thread_mismatch",
                hint: "A thread can only toggle orchestrator mode on itself. Omit --thread.",
              });
            }
            if (await isRecordedWorker(threadId)) {
              throw new PluginCliError(`${threadId} is a worker and cannot enable orchestrator mode`, {
                code: "worker_cannot_enable",
                hint: "Workers handle their own unit and cannot become orchestrators.",
              });
            }
            const enforcement =
              input.options.enforcement === undefined
                ? null
                : (input.options.enforcement as EnforcementLevel);
            const state = await setEnabled(threadId, true, enforcement);
            const dto = toDto(threadId, state, settingsFor(await projectOfThread(threadId)));
            return render(
              input.options.json,
              dto,
              `Orchestrator mode ON for ${threadId} (${dto.effectiveEnforcement}).\n` +
                "Running turns are notified now. If the native tool is unavailable, use bb orchestrator-mode delegate.",
            );
          },
        }),
        off: cliCommand({
          summary: "Turn orchestrator mode off for a thread",
          options: threadOption,
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            const caller = ctx.threadId?.trim();
            if (caller !== undefined && caller !== "" && caller !== threadId) {
              throw new PluginCliError(`--thread ${threadId} is not the calling thread (${caller})`, {
                code: "thread_mismatch",
                hint: "A thread can only toggle orchestrator mode on itself. Omit --thread.",
              });
            }
            const state = await setEnabled(threadId, false, null);
            const dto = toDto(threadId, state, settingsFor(await projectOfThread(threadId)));
            return render(input.options.json, dto, `Orchestrator mode off for ${threadId}.`);
          },
        }),
        scope: cliCommand({
          summary: "Show or change what one scope uses: the globals, or one project",
          options: {
            global: {
              type: "boolean",
              description:
                "Read or write the global values every project inherits; the settings section's Global scope",
            },
            project: { type: "string", description: "Project id to read or write its overrides" },
            inherit: {
              type: "enum",
              values: [...SETTINGS_KEYS],
              description: "Clear one settings override, so the project inherits it again",
            },
            "inherit-all": {
              type: "boolean",
              description: "Clear every override for this project: settings, worker execution and rules",
            },
            enforcement: {
              type: "enum",
              values: [...ENFORCEMENT_LEVELS],
              description: "Write that scope's enforcement level",
            },
            "read-commands": {
              type: "enum",
              values: ["on", "off"],
              description: "Write that scope's read-only command allowance",
            },
            "child-messages": {
              type: "enum",
              values: ["queued", "immediate"],
              description: "Queue child messages until the orchestrator's turn ends, or deliver immediately",
            },
            "max-nudges": {
              type: "integer",
              min: 0,
              max: 1000,
              description: "Write that scope's reminder cap",
            },
            "max-parallel": {
              type: "integer",
              min: 0,
              max: 1000,
              description: "Write that scope's parallel worker cap",
            },
            "max-per-turn": {
              type: "integer",
              min: 0,
              max: 1000,
              description: "Write that scope's per-turn delegation cap",
            },
            "contract-preset": {
              type: "enum",
              values: [...CONTRACT_PRESETS],
              description: "Write that scope's contract level: standard, review-heavy, or delegate-only",
            },
            "model-policy": {
              type: "enum",
              values: [...WORKER_MODEL_POLICIES],
              description:
                "Write that scope's worker model policy: pinned (the default) holds every worker on the stored execution or a stored preset, flexible lets a delegation choose its own",
            },
            retention: {
              type: "enum",
              values: [...WORKER_RETENTION],
              description: "Write that scope's worker retention policy",
            },
            "worker-workspace": {
              type: "enum",
              values: [...WORKER_WORKSPACES],
              description: "Write that scope's worker workspace: shared or worktree",
            },
            "orchestrator-subagents": {
              type: "enum",
              values: [...ORCHESTRATOR_SUBAGENT_POLICIES],
              description:
                "Write that scope's orchestrator subagent policy: read-only (the default) allows the providers' reading agents only, all allows any, none starts none",
            },
            "worker-subagents": {
              type: "enum",
              values: [...WORKER_SUBAGENT_POLICIES],
              description:
                "Write that scope's worker subagent policy: blocked (the default) tells every worker it owns its unit, allowed leaves its provider's subagents alone",
            },
            "worker-provider": { type: "string", description: "Write this project's worker provider" },
            "worker-model": { type: "string", description: "Write this project's worker model" },
            "clear-worker": {
              type: "boolean",
              description:
                "Clear this project's worker execution and fallback, so it inherits the global one; presets are kept",
            },
            rules: { type: "string", description: "Write this project's appended rules" },
            "clear-rules": { type: "boolean", description: "Clear this project's appended rules" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const projectOption = input.options.project;
            const projectId =
              typeof projectOption === "string" && projectOption.trim() !== "" ? projectOption.trim() : undefined;
            const global = input.options.global === true;
            if (global && projectId !== undefined) {
              throw new PluginCliError(
                "--global reads and writes the values every project inherits, so it cannot be combined with --project.",
                { code: "conflicting_scope" },
              );
            }
            const patch = settingsPatch(input.options);
            const isScopeWrite =
              Object.keys(patch).length > 0 ||
              input.options["inherit-all"] === true ||
              input.options.inherit !== undefined ||
              input.options["worker-provider"] !== undefined ||
              input.options["worker-model"] !== undefined ||
              input.options["clear-worker"] === true ||
              input.options.rules !== undefined ||
              input.options["clear-rules"] === true;
            if (isScopeWrite) {
              await refuseWorkerWrite(ctx, "change orchestrator scope settings");
            }
            const list = async () => {
              const ids = new Set([
                ...Object.keys(projectSettings),
                ...Object.keys(projectWorker),
                ...Object.keys(projectRules),
              ]);
              const rows = [...ids].sort().map((id) => ({
                projectId: id,
                overridden: Object.keys(projectSettings[id] ?? {}),
                worker: projectWorker[id] === undefined ? null : describeWorkerExecution(workerFor(id)),
                rules: projectRules[id] === undefined ? null : projectRules[id],
              }));
              return render(input.options.json, rows, rows.length === 0
                ? "no project overrides; every project inherits the global configuration"
                : rows
                    .map(
                      (row) =>
                        `${row.projectId}\n  settings: ${row.overridden.length === 0 ? "inherits" : row.overridden.join(", ")}\n  workers:  ${row.worker ?? "inherits"}\n  rules:    ${row.rules === null ? "inherits" : `${row.rules.length} chars`}`,
                    )
                    .join("\n"));
            };
            if (projectId === undefined || projectId === "") {
              if (!global) return list();
              // The global worker execution and the global rules have their own
              // commands; a flag for either here would write a second copy of the
              // same value, and `--inherit` has nothing above the globals to fall
              // back to.
              const misplaced: string[] = [
                ...(["inherit", "worker-provider", "worker-model", "rules"] as const).filter(
                  (flag) => input.options[flag] !== undefined,
                ),
                ...(["inherit-all", "clear-worker", "clear-rules"] as const).filter(
                  (flag) => input.options[flag] === true,
                ),
              ];
              if (misplaced.length > 0) {
                throw new PluginCliError(
                  `--global writes the values every project inherits; ${misplaced.map((flag) => `--${flag}`).join(", ")} ${misplaced.length === 1 ? "belongs" : "belong"} to one project.`,
                  {
                    code: "project_only_flag",
                    hint: "The global worker execution is `bb orchestrator-mode worker`; the global rules are `bb orchestrator-mode contract --rules <text>`.",
                  },
                );
              }
              if (Object.keys(patch).length > 0) await writeSettings(patch);
              const values = globalsView();
              // One binding for the JSON field and the line that prints it, so the
              // two cannot describe different executions.
              const worker = describeWorkerExecution(workerDefaults());
              const readWarnings = unavailablePairWarnings(live.worker);
              return render(
                input.options.json,
                {
                  scope: "global",
                  values,
                  worker,
                  rules: extraInstructions,
                  newThreads: live.defaultForNewThreads,
                  contract: await contractText(null, null),
                },
                [
                  "global: what every project inherits",
                  `  enforcement:          ${values.enforcement}`,
                  `  read commands:        ${values.allowReadCommands ? "allowed" : "all commands are work"}`,
                  `  reminders per thread: ${values.maxNudges}`,
                  `  fan-out cap:          ${values.maxParallelWorkers === 0 ? "none" : `${values.maxParallelWorkers} in flight`}, ${values.maxDelegationsPerTurn === 0 ? "none" : `${values.maxDelegationsPerTurn} per turn`}`,
                  `  contract shape:       ${values.contractPreset}`,
                  `  worker model policy:  ${values.workerModelPolicy}`,
                  `  worker retention:     ${values.workerRetention}`,
                  `  worker workspace:     ${values.workerWorkspace}`,
                  `  child messages:       ${values.childMessageDelivery}`,
                  `  orchestrator subagents: ${values.orchestratorSubagents}`,
                  `  worker subagents:        ${values.workerSubagents}`,
                  `  workers run as:       ${worker}${describeFallbacks(live.worker, "    ")}${describeRotation(live.worker.modelRotation, "    ")}${describePresets(live.worker.presets, "    ", live.worker.modelRotation)}`,
                  `  rules:                ${extraInstructions === "" ? "none" : `${extraInstructions.length} characters`}`,
                  `  new threads default:  ${live.defaultForNewThreads ? "on" : "off"}`,
                ].join("\n"),
                formatWarningStderr(readWarnings),
              );
            }

            if (input.options["inherit-all"] === true) {
              await writeProjectRules(projectId, "");
              await writeProjectWorker(projectId, null);
              await writeProjectSettings(projectId, {});
            }
            if (input.options.inherit !== undefined) {
              const current = { ...(projectSettings[projectId] ?? {}) };
              delete current[input.options.inherit];
              await writeProjectSettings(projectId, current);
            }
            if (Object.keys(patch).length > 0) {
              await writeProjectSettings(projectId, { ...(projectSettings[projectId] ?? {}), ...patch });
            }
            const workerPatch = {
              ...(input.options["worker-provider"] === undefined
                ? {}
                : { providerId: input.options["worker-provider"] }),
              ...(input.options["worker-model"] === undefined ? {} : { model: input.options["worker-model"] }),
            };
            const warnings: string[] = [];
            if (Object.keys(workerPatch).length > 0) {
              await writeProjectWorker(
                projectId,
                { ...(projectWorker[projectId] ?? {}), ...workerPatch },
                warnings,
              );
            }
            if (input.options["clear-worker"] === true) {
              const keptPresets = projectWorker[projectId]?.presets;
              await writeProjectWorker(
                projectId,
                keptPresets === undefined || Object.keys(keptPresets).length === 0
                  ? null
                  : { presets: keptPresets },
                warnings,
              );
            }
            if (input.options.rules !== undefined) await writeProjectRules(projectId, input.options.rules);
            if (input.options["clear-rules"] === true) await writeProjectRules(projectId, "");

            const values = settingsFor(projectId);
            const effectiveWorker = workerFor(projectId);
            const effectiveWarnings = unavailablePairWarnings(effectiveWorker, warnings);
            const view = {
              projectId,
              overridden: Object.keys(projectSettings[projectId] ?? {}),
              values,
              worker: describeWorkerExecution(effectiveWorker),
              rules: projectRules[projectId] ?? null,
              contract: await contractText(null, projectId),
            };
            return render(
              input.options.json,
              view,
              [
                `project ${projectId}`,
                `  settings overridden: ${view.overridden.length === 0 ? "none (inherits the globals)" : view.overridden.join(", ")}`,
                `  enforcement:         ${values.enforcement}${view.overridden.includes("enforcement") ? " (project)" : " (global)"}`,
                `  read commands:       ${values.allowReadCommands ? "allowed" : "all commands are work"}${view.overridden.includes("allowReadCommands") ? " (project)" : " (global)"}`,
                `  reminders per thread: ${values.maxNudges}${view.overridden.includes("maxNudges") ? " (project)" : " (global)"}`,
                `  fan-out cap:         ${values.maxParallelWorkers === 0 ? "none" : `${values.maxParallelWorkers} in flight`}, ${values.maxDelegationsPerTurn === 0 ? "none" : `${values.maxDelegationsPerTurn} per turn`}`,
                `  contract shape:      ${values.contractPreset}${view.overridden.includes("contractPreset") ? " (project)" : " (global)"}`,
                `  worker model policy: ${values.workerModelPolicy}${view.overridden.includes("workerModelPolicy") ? " (project)" : " (global)"}`,
                `  worker retention:    ${values.workerRetention}${view.overridden.includes("workerRetention") ? " (project)" : " (global)"}`,
                `  worker workspace:    ${values.workerWorkspace}${view.overridden.includes("workerWorkspace") ? " (project)" : " (global)"}`,
                `  child messages:      ${values.childMessageDelivery}${view.overridden.includes("childMessageDelivery") ? " (project)" : " (global)"}`,
                `  orchestrator subagents: ${values.orchestratorSubagents}${view.overridden.includes("orchestratorSubagents") ? " (project)" : " (global)"}`,
                `  worker subagents:       ${values.workerSubagents}${view.overridden.includes("workerSubagents") ? " (project)" : " (global)"}`,
                `  workers run as:      ${view.worker}${describeFallbacks(effectiveWorker, "    ")}${describeRotation(effectiveWorker.modelRotation, "    ")}${describePresets(effectiveWorker.presets, "    ", effectiveWorker.modelRotation)}`,
                `  project rules:       ${view.rules === null ? "inherits the global rules" : `${view.rules.length} characters`}`,
              ].join("\n"),
              formatWarningStderr(effectiveWarnings),
            );
          },
        }),
        contract: cliCommand({
          summary: "Print the exact instructions this plugin injects into a thread",
          options: {
            thread: {
              type: "string",
              description: "Thread id. Defaults to this thread, or to a new one when absent.",
              aliases: ["t"],
            },
            rules: {
              type: "string",
              description: "Replace the project rules appended to the contract",
            },
            "clear-rules": {
              type: "boolean",
              description: "Remove the project rules",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const explicitThread = input.options.thread?.trim();
            const caller = ctx.threadId?.trim();
            const threadId = explicitThread || caller || null;
            const isWrite = input.options["clear-rules"] === true || input.options.rules !== undefined;
            if (isWrite) {
              if (caller !== undefined && caller !== "" && threadId !== null && caller !== threadId) {
                throw new PluginCliError(`--thread ${threadId} is not the calling thread (${caller})`, {
                  code: "thread_mismatch",
                  hint: "A thread can only modify contract rules from its own context. Omit --thread.",
                });
              }
              await refuseWorkerWrite(ctx, "change contract rules");
            }
            if (input.options["clear-rules"] === true) {
              await setExtraInstructions("");
            } else if (input.options.rules !== undefined) {
              await setExtraInstructions(input.options.rules);
            }
            const text = await contractText(threadId);
            return render(
              input.options.json,
              {
                threadId,
                chars: text.length,
                ceiling: INSTRUCTION_LIMIT,
                extra: extraInstructions,
                extraLimit: EXTRA_INSTRUCTION_LIMIT,
                text,
              },
              text,
            );
          },
        }),
        violations: cliCommand({
          summary: "List the direct work a thread did, or clear the record",
          options: { ...threadOption, clear: { type: "boolean", description: "Clear the record" } },
          async run(input, ctx) {
            const threadId = resolveThreadId(input.options.thread, ctx);
            if (input.options.clear === true) {
              const caller = ctx.threadId?.trim();
              if (caller !== undefined && caller !== "" && caller !== threadId) {
                throw new PluginCliError(`--thread ${threadId} is not the calling thread (${caller})`, {
                  code: "thread_mismatch",
                  hint: "A thread can only clear its own violations. Omit --thread.",
                });
              }
              await refuseWorkerWrite(ctx, "clear violations");
              const state = await clearViolations(threadId);
              return render(
                input.options.json,
                toDto(threadId, state, settingsFor(await projectOfThread(threadId))),
                `Cleared for ${threadId}.`,
              );
            }
            const state = await getState(threadId);
            const violations = state?.violations ?? [];
            if (violations.length === 0) {
              return render(input.options.json, [], `No direct work recorded for ${threadId}.`);
            }
            const text = violations
              .map(
                (violation) =>
                  `${new Date(violation.detectedAt).toISOString()}  [${violation.workKind}] ${violation.detail}`,
              )
              .join("\n");
            return render(input.options.json, violations, text);
          },
        }),
        default: cliCommand({
          summary: "Show or set whether new threads start in orchestrator mode",
          positionals: [
            { name: "state", description: "on or off; omit to show the current default" },
          ],
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run(input, ctx) {
            const requested = input.positionals.state?.toLowerCase();
            if (requested === undefined || requested === "") {
              return render(input.options.json, { enabled: live.defaultForNewThreads }, 
                `New threads start in orchestrator mode: ${live.defaultForNewThreads ? "yes" : "no"}`);
            }
            await refuseWorkerWrite(ctx, "change the default for new threads");
            if (requested !== "on" && requested !== "off") {
              throw new PluginCliError(`expected "on" or "off", got "${requested}"`, {
                code: "invalid_state",
              });
            }
            const enabled = requested === "on";
            await setDefault(enabled);
            return render(input.options.json, { enabled }, 
              `New threads start in orchestrator mode: ${enabled ? "yes" : "no"}`);
          },
        }),
        worker: cliCommand({
          summary: "Show or set the execution every delegated worker defaults to",
          options: {
            clear: {
              type: "boolean",
              description: "Clear the execution, fallback, and modelRotation, so workers inherit again; presets are kept",
            },
            "clear-all": {
              type: "boolean",
              description: "Clear everything, presets included",
            },
            provider: { type: "string", description: "Provider id, from `bb provider list`" },
            model: {
              type: "string",
              description: "Model id, from `bb provider models <provider>`",
            },
            reasoning: {
              type: "enum",
              values: [...REASONING_LEVELS],
              description: "Reasoning level for workers",
            },
            tier: {
              type: "enum",
              values: [...SERVICE_TIERS],
              description: "Service tier for workers",
            },
            permission: {
              type: "enum",
              values: [...PERMISSION_MODES],
              description: "Permission mode for workers",
            },
            "fallback-provider": {
              type: "string",
              description: "Provider to retry a failed worker on (or the named --preset); needs --fallback-model",
            },
            "fallback-model": {
              type: "string",
              description: "Model to retry a failed worker on (or the named --preset); needs --fallback-provider",
            },
            "fallback-permission": {
              type: "enum",
              values: [...PERMISSION_MODES],
              description: "Permission mode for a retried worker (or the named --preset fallback)",
            },
            "clear-fallback": {
              type: "boolean",
              description: "Stop retrying failed workers (or clear the fallback chain on the named --preset)",
            },
            "add-fallback": {
              type: "boolean",
              description: `Append a fallback entry (--fallback-provider + --fallback-model) to the fallback chain (max ${MAX_FALLBACKS})`,
            },
            "remove-fallback": {
              type: "string",
              description: "Remove the fallback at 1-based index from the fallback chain (or the named --preset)",
            },
            rotation: {
              type: "enum",
              values: [...MODEL_ROTATION_MODES],
              description: "Model rotation mode across primary and fallback models (or the named --preset)",
            },
            "clear-rotation": {
              type: "boolean",
              description: "Clear the model rotation override (or on the named --preset)",
            },
            preset: {
              type: "enum",
              values: [...WORKER_PRESETS],
              description:
                "Apply execution, fallback, or rotation flags to a named preset instead of to the worker configuration",
            },
            "clear-preset": {
              type: "enum",
              values: [...WORKER_PRESETS],
              description: "Delete a named preset",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const chosen = {
              ...(input.options.provider === undefined ? {} : { providerId: input.options.provider }),
              ...(input.options.model === undefined ? {} : { model: input.options.model }),
              ...(input.options.reasoning === undefined
                ? {}
                : { reasoningLevel: input.options.reasoning as ReasoningLevel }),
              ...(input.options.tier === undefined
                ? {}
                : { serviceTier: input.options.tier as ServiceTier }),
              ...(input.options.permission === undefined
                ? {}
                : { permissionMode: input.options.permission as PermissionMode }),
            };
            const fallbackProvider = input.options["fallback-provider"];
            const fallbackModel = input.options["fallback-model"];
            const fallbackPermission = input.options["fallback-permission"];
            // A patch, not a replacement: each flag below is merged over the
            // stored fallback, so `--fallback-permission` alone keeps its
            // provider and model (unless `--add-fallback` appends a new entry).
            const fallbackPatch: WorkerExecution = {
              ...(fallbackProvider === undefined ? {} : { providerId: fallbackProvider }),
              ...(fallbackModel === undefined ? {} : { model: fallbackModel }),
              ...(fallbackPermission === undefined
                ? {}
                : { permissionMode: fallbackPermission as PermissionMode }),
            };
            const hasChosen = Object.keys(chosen).length > 0;
            const hasFallbackPatch = Object.keys(fallbackPatch).length > 0;
            const clearingAll = input.options["clear-all"] === true;
            const clearExecOnly = input.options.clear === true;
            const clearing = clearExecOnly || clearingAll;
            const clearFallback = input.options["clear-fallback"] === true;
            const addFallback = input.options["add-fallback"] === true;
            const removeFallbackRaw = input.options["remove-fallback"];
            const hasRemoveFallback = removeFallbackRaw !== undefined;
            const rotationOption = input.options.rotation as ModelRotationMode | undefined;
            const clearRotation = input.options["clear-rotation"] === true;
            const hasFallbackMutation =
              hasFallbackPatch || clearFallback || addFallback || hasRemoveFallback;
            const hasRotationMutation = rotationOption !== undefined || clearRotation;
            const presetName = input.options.preset;
            const clearPreset = input.options["clear-preset"];

            if (
              clearingAll &&
              (clearExecOnly ||
                hasChosen ||
                hasFallbackMutation ||
                hasRotationMutation ||
                presetName !== undefined ||
                clearPreset !== undefined)
            ) {
              throw new PluginCliError(
                "--clear-all resets everything and cannot be combined with other worker flags.",
                { code: "conflicting_flags" },
              );
            }
            if (
              clearExecOnly &&
              (hasChosen ||
                hasFallbackMutation ||
                hasRotationMutation ||
                presetName !== undefined ||
                clearPreset !== undefined)
            ) {
              throw new PluginCliError(
                "--clear cannot be combined with execution, fallback, rotation, or preset flags.",
                { code: "conflicting_flags" },
              );
            }
            if (presetName !== undefined && clearPreset !== undefined) {
              throw new PluginCliError("--preset cannot be combined with --clear-preset.", {
                code: "conflicting_flags",
              });
            }
            if (clearPreset !== undefined && (hasChosen || hasFallbackMutation || hasRotationMutation)) {
              throw new PluginCliError(
                "--clear-preset cannot be combined with execution, fallback, or rotation flags.",
                { code: "conflicting_flags" },
              );
            }
            if (clearFallback && (hasFallbackPatch || addFallback || hasRemoveFallback)) {
              throw new PluginCliError(
                "--clear-fallback cannot be combined with --fallback-*, --add-fallback, or --remove-fallback flags.",
                { code: "conflicting_flags" },
              );
            }
            if (addFallback && hasRemoveFallback) {
              throw new PluginCliError(
                "--add-fallback cannot be combined with --remove-fallback.",
                { code: "conflicting_flags" },
              );
            }
            if (hasRemoveFallback && hasFallbackPatch) {
              throw new PluginCliError(
                "--remove-fallback cannot be combined with --fallback-* flags.",
                { code: "conflicting_flags" },
              );
            }
            if (rotationOption !== undefined && clearRotation) {
              throw new PluginCliError(
                "--rotation cannot be combined with --clear-rotation.",
                { code: "conflicting_flags" },
              );
            }

            if (
              !clearing &&
              !hasFallbackMutation &&
              !hasRotationMutation &&
              clearPreset === undefined &&
              !hasChosen
            ) {
              // Nothing named a value to write, so this is a read: `--preset
              // build` on its own asks for a preset with no contents, and
              // storing `{}` would leave a no-op preset a delegation could name.
              const readWarnings = unavailablePairWarnings(live.worker);
              return render(
                input.options.json,
                live.worker,
                `Workers run as: ${describeWorkerExecution(workerDefaults())}${describeFallbacks(live.worker)}${describeRotation(live.worker.modelRotation)}${describePresets(live.worker.presets, "  ", live.worker.modelRotation)}`,
                formatWarningStderr(readWarnings),
              );
            }
            await refuseWorkerWrite(ctx, "change worker execution settings");
            // Each flag changes one thing and leaves the rest of the stored
            // configuration alone, so `worker --permission auto` on an existing
            // choice does not drop its provider and model.
            let next: WorkerConfig | null = null;
            if (clearing) {
              // `--clear` keeps the stored presets; only `--clear-all` resets them.
              const kept = clearingAll ? undefined : live.worker.presets;
              next = kept === undefined ? null : { presets: kept };
            } else {
              if (presetName !== undefined || clearPreset !== undefined) {
                // A preset edit leaves the worker execution and the worker-level
                // retry chain / rotation untouched.
                next = { ...live.worker };
                const presets = { ...(next.presets ?? {}) };
                if (presetName !== undefined) {
                  const existing: WorkerPresetExecution = presets[presetName] ?? {};
                  const updatedFallbackList = patchCliFallbacks(
                    normalizeFallbacks(existing, true),
                    fallbackPatch,
                    hasFallbackPatch,
                    {
                      clear: clearFallback,
                      add: addFallback,
                      removeRaw: removeFallbackRaw,
                      presetName,
                    },
                  );
                  const updatedFallbackFields = canonicalFallbackFields(updatedFallbackList);
                  const updatedRotation = clearRotation
                    ? undefined
                    : (rotationOption ?? existing.modelRotation);
                  const updatedPreset: WorkerPresetExecution = {
                    ...executionOf(existing),
                    ...chosen,
                    ...updatedFallbackFields,
                    ...(updatedRotation === undefined ? {} : { modelRotation: updatedRotation }),
                  };
                  if (Object.keys(updatedPreset).length === 0) {
                    delete presets[presetName];
                  } else {
                    presets[presetName] = updatedPreset;
                  }
                } else if (clearPreset !== undefined) {
                  delete presets[clearPreset];
                }
                next.presets = Object.keys(presets).length === 0 ? undefined : presets;
              } else {
                const updatedFallbackList = patchCliFallbacks(
                  normalizeFallbacks(live.worker, false),
                  fallbackPatch,
                  hasFallbackPatch,
                  {
                    clear: clearFallback,
                    add: addFallback,
                    removeRaw: removeFallbackRaw,
                  },
                );
                const updatedFallbackFields = canonicalFallbackFields(updatedFallbackList);
                const updatedRotation = clearRotation
                  ? undefined
                  : (rotationOption ?? live.worker.modelRotation);
                next = {
                  ...workerDefaults(),
                  ...chosen,
                  ...updatedFallbackFields,
                  ...(updatedRotation === undefined ? {} : { modelRotation: updatedRotation }),
                  ...(live.worker.presets === undefined ? {} : { presets: live.worker.presets }),
                };
              }
            }
            const warnings: string[] = [];
            const stored = await setWorkerConfig(next, warnings);
            return render(
              input.options.json,
              stored,
              `Workers run as: ${describeWorkerExecution(stored)}${describeFallbacks(stored)}${describeRotation(stored.modelRotation)}${describePresets(stored.presets, "  ", stored.modelRotation)}`,
              formatWarningStderr(warnings),
            );
          },
        }),
      },
    }),
  );

  bb.onDispose(() => {
    disposed = true;
    pluginAbort.abort();
    childQueue.dispose();
    for (const timer of scanTimers.values()) clearTimeout(timer);
    scanTimers.clear();
    scanning.clear();
    pendingRescan.clear();
    missingMirror.clear();
    mirrorQueues.clear();
    rotationCursors.clear();
    asyncFallbacks.clear();
    asyncFallbackInFlight.clear();
    asyncFallbackCancelled.clear();
  });

  bb.background.service("worker-catalog", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          const discovered = await loadWorkerCatalog(bb, signal);
          if (signal.aborted || disposed) return;
          applyLoadedCatalog(discovered, true);
          bb.log.info(
            `worker-catalog complete (${catalog.providers.length} provider(s), ${catalog.models.length} model(s))`,
          );
          return;
        } catch (cause) {
          if (signal.aborted || disposed) return;
          bb.log.warn(`worker provider catalog unavailable; preserving saved choices and retrying: ${String(cause)}`);
        }
        // Own the retry timer through the service's abort signal; discovery
        // failure must neither fail activation nor leak a timer after reload.
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await whileActive(new Promise<void>((resolve) => {
            retryTimer = setTimeout(resolve, 30_000);
          }), signal);
        } catch { return; }
        finally { clearTimeout(retryTimer); }
      }
    },
  });

  bb.background.service("queue-recovery", {
    async start(signal) {
      // Abort precedes onDispose in the host lifecycle. Stop nested recovery
      // consumers now, before any late SDK result can touch a stale context.
      const stop = () => { disposed = true; childQueue.dispose(); };
      signal.addEventListener("abort", stop, { once: true });
      try {
        if (signal.aborted || disposed) return;
        let recoveredQueues = 0;
        let reconciledOwners = 0;
        try {
          const waiting = await whileActive(bb.sdk.threads.queue.list({ waitHolder: `plugin:${bb.pluginId}` }), signal);
          if (signal.aborted || disposed) return;
          const queueThreadIds = [...new Set(waiting.map((entry) => entry.threadId))];
          recoveredQueues = queueThreadIds.length;
          await whileActive(Promise.all(queueThreadIds.map(childQueue.prepare)), signal);
        } catch (cause) {
          if (signal.aborted || disposed) return;
          bb.log.warn(`child queue recovery failed: ${String(cause)}`);
        }
        try {
          // Peek at the raw store first: a thread that owes no running worker needs
          // no reconcile, and loading the cache here would make startup the
          // first (and only unobserved) state read.
          const stored = await bb.storage.kv.get<unknown>(STATE_KEY).catch(() => undefined);
          const owners =
            stored !== null && typeof stored === "object" && !Array.isArray(stored)
              ? Object.entries(stored as Record<string, { delegations?: Array<{ status?: unknown }> } | null>)
                  .filter(([, row]) =>
                    Array.isArray(row?.delegations) &&
                    row.delegations.some((delegation) => delegation?.status === null || delegation?.status === undefined),
                  )
                  .map(([id]) => id)
              : [];
          for (const owner of owners) {
            if (signal.aborted || disposed) return;
            await reconcileWorkers(owner);
            reconciledOwners += 1;
          }
        } catch (cause) {
          if (signal.aborted || disposed) return;
          bb.log.warn(`worker reconcile failed: ${String(cause)}`);
        }
        if (!signal.aborted && !disposed) {
          bb.log.info(
            `queue-recovery complete (${recoveredQueues} queue(s), ${reconciledOwners} owner(s) reconciled)`,
          );
        }
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
  });
  bb.log.info(`loaded (enforcement=${live.enforcement})`);
}
