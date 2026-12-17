// Shared policy for the oh-my-bb backend and the frontend.
//
// Everything here is pure: no SDK imports, no I/O. `server.ts` uses it to build
// the instruction block and to classify timeline rows, `app.tsx` uses it to
// label the composer surfaces, and `shared.test.ts` exercises it directly.
//
// Keeping the policy in one module matters because the two halves must agree:
// the instructions tell the agent exactly which acts the watchdog treats as
// "doing the work itself", so a change here has to change both at once.

/** How hard the plugin pushes back when an orchestrator does the work itself. */
export type EnforcementLevel = "instruct" | "guard" | "block";

/**
 * The tool an orchestrator delegates with. Defined here, next to the text that
 * names it, so the contract and the registration cannot drift apart.
 */
export const DELEGATE_TOOL = "orchestrator_delegate";

/**
 * The tool an orchestrator records a verdict with. Defined here, next to the
 * contract that requires it, so the two cannot drift apart.
 */
export const REVIEW_TOOL = "orchestrator_review";

/** What the orchestrator decided about a worker's output. */
export const REVIEW_VERDICTS = ["accepted", "rejected"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const ENFORCEMENT_LEVELS: readonly EnforcementLevel[] = [
  "instruct",
  "guard",
  "block",
];

export const DEFAULT_ENFORCEMENT: EnforcementLevel = "guard";

/** One-line description of each level, for the composer, CLI and settings UI. */
export const ENFORCEMENT_DESCRIPTIONS: Record<EnforcementLevel, string> = {
  instruct: "Instruct writes the rules into every turn and checks nothing.",
  guard:
    "Guard writes the rules and warns the orchestrator when it does the work itself or leaves a worker unjudged.",
  block:
    "Block writes the rules too, and stops the turn as soon as the orchestrator does the work itself. A fast write can still land first.",
};

/** One runtime check for every `as const` union this module declares. */
export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isEnforcementLevel(value: unknown): value is EnforcementLevel {
  return isOneOf(ENFORCEMENT_LEVELS, value);
}

// ---------------------------------------------------------------------------
// Worker execution control
// ---------------------------------------------------------------------------

/**
 * The reasoning levels a spawn accepts, mirroring the SDK's `ReasoningLevel`.
 * Narrower in practice: a provider only honours the rungs its model ladder has.
 */
export const REASONING_LEVELS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "ultracode",
] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** The permission modes a spawn accepts, mirroring the SDK's `PermissionMode`. */
export const PERMISSION_MODES = ["auto", "accept-edits", "full"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** The service tiers a spawn accepts, mirroring the SDK's `ServiceTier`. */
export const SERVICE_TIERS = ["default", "fast"] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

/**
 * Execution overrides for a spawned worker. An absent field is not "no value",
 * it is "inherit": the thread is spawned without it and BB resolves the
 * project's remembered default, then the provider catalog default.
 *
 * The block is forwarded to `threads.spawn` together with an
 * `executionInputSources` provenance stamp, because the server drops a
 * requested `providerId`/`model` that carries no source and silently re-derives
 * it from the project defaults.
 */
export interface WorkerExecution {
  providerId?: string;
  model?: string;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
  permissionMode?: PermissionMode;
}

/**
 * The five spawnable fields of {@link WorkerExecution}, excluding nested
 * `fallback`, `fallbacks`, `modelRotation`, and `presets`.
 */
export const WORKER_EXECUTION_FIELDS = [
  "providerId",
  "model",
  "reasoningLevel",
  "serviceTier",
  "permissionMode",
] as const satisfies readonly (keyof WorkerExecution)[];

function copyExecutionField<K extends (typeof WORKER_EXECUTION_FIELDS)[number]>(
  target: WorkerExecution,
  source: WorkerExecution,
  field: K,
): void {
  const value = source[field];
  if (value !== undefined) target[field] = value;
}

/**
 * Extract only the five {@link WorkerExecution} fields, dropping `undefined`
 * entries and any nested `fallback`, `fallbacks`, `modelRotation`, or `presets`
 * keys.
 */
export function executionFields(exec: WorkerExecution): WorkerExecution {
  const result: WorkerExecution = {};
  for (const field of WORKER_EXECUTION_FIELDS) {
    copyExecutionField(result, exec, field);
  }
  return result;
}

/**
 * Extract only the fields stored for a preset fallback: `providerId`, `model`,
 * and optional `permissionMode`. Dropping `reasoningLevel` and `serviceTier`
 * across all write paths lets retries keep the lane's reasoning.
 */
export function presetFallbackFields(exec: WorkerExecution): WorkerExecution {
  return {
    ...(exec.providerId === undefined ? {} : { providerId: exec.providerId }),
    ...(exec.model === undefined ? {} : { model: exec.model }),
    ...(exec.permissionMode === undefined ? {} : { permissionMode: exec.permissionMode }),
  };
}

/**
 * The unit classes an execution preset can name: the delegate-mode recipes, as
 * one word the orchestrator can pass instead of five ids.
 */
export const WORKER_PRESETS = ["build", "review", "research"] as const;
export type WorkerPresetName = (typeof WORKER_PRESETS)[number];

/**
 * Whether a delegation may choose its own model. `pinned` is the default: every
 * worker runs on the execution the scope stores, or on a stored kind it names as
 * a `preset`, so the orchestrator can neither upgrade nor downgrade a unit.
 * `flexible` restores the earlier behaviour, where a delegation may name any
 * model in the catalog and the contract invites a stronger one for a hard unit.
 */
export const WORKER_MODEL_POLICIES = ["pinned", "flexible"] as const;
export type WorkerModelPolicy = (typeof WORKER_MODEL_POLICIES)[number];

/**
 * The delegation arguments a pinned scope refuses, in the order the contract
 * prose and the runtime refusal name them. Shared so the two halves cannot
 * drift: a field the runtime blocks while the prose omits it is a dead end the
 * orchestrator cannot see.
 */
export const PINNED_DELEGATION_FIELDS = ["model", "provider", "reasoning", "permissionMode"] as const;

// ---------------------------------------------------------------------------
// Subagents
// ---------------------------------------------------------------------------

/**
 * Whether an orchestrator may start a provider's own subagents. `read-only` is
 * the default: only launch-bound proof of a reading definition could permit
 * one. BB currently exposes no such proof, so unverified launches remain work.
 * `all` stops judging them at all; `none` refuses every one of them.
 */
export const ORCHESTRATOR_SUBAGENT_POLICIES = ["read-only", "all", "none"] as const;
export type OrchestratorSubagentPolicy = (typeof ORCHESTRATOR_SUBAGENT_POLICIES)[number];

/**
 * One line per policy, for the settings row. Read-only is the default because a
 * subagent that can write is a way around the delegation contract.
 */
export const ORCHESTRATOR_SUBAGENT_POLICY_DESCRIPTIONS: Record<
  OrchestratorSubagentPolicy,
  string
> = {
  "read-only":
    "Read-only requires launch-specific proof of a reading definition and its capabilities. BB does not expose that proof yet, so native launches remain unverified work; delegate through the plugin instead.",
  all: "All allows identified subagents, including editing agents, within existing user and parent authority. Unidentified tools receive no exemption, and no additional permissions are granted.",
  none: "None keeps the orchestrator from starting any subagent at all: every unit goes to a worker through `orchestrator_delegate`.",
};

/**
 * Whether a worker may start subagents of its own. `blocked` is the default: a
 * worker owns one unit and finishes it, and a unit that fans out again is how a
 * brief turns into work nobody is watching.
 */
export const WORKER_SUBAGENT_POLICIES = ["blocked", "allowed"] as const;
export type WorkerSubagentPolicy = (typeof WORKER_SUBAGENT_POLICIES)[number];

/** One line per worker policy, for the settings row. */
export const WORKER_SUBAGENT_POLICY_DESCRIPTIONS: Record<WorkerSubagentPolicy, string> = {
  blocked:
    "Blocked tells every worker it owns its unit and starts nothing else: it does the work itself and reports, and says so when the unit is too big rather than splitting it.",
  allowed:
    "Allowed leaves workers with whatever subagents their provider gives them, so a worker can split a large unit itself, and injects no rule.",
};

/**
 * The instruction a blocked scope injects into its workers. BB plugins cannot
 * remove a provider's own subagent tool, so the rule is told, not enforced: the
 * worker is the one who has to keep the brief whole.
 */
export const WORKER_SUBAGENT_RULE = `# THIS IS A WORKER UNIT

Do this unit yourself and finish it. Start no subagents of your own — OMP's
\`task\`, Claude Code's \`Agent\`/\`Task\`, Codex's \`spawnAgent\`, or any
equivalent — and delegate none of it onwards. If the unit is too big to finish
yourself, say so in your result instead of splitting it.`;

/**
 * The subagents a timeline row started, or null when the row is not a subagent
 * at all. Two shapes reach this: a provider's native delegation row, which names
 * its agent type (and counts as `general-purpose` when it does not), and a
 * generic tool row whose arguments carry the OMP subagent tool's `tasks` array.
 * An element of that array with no `agent` of its own is OMP's plain `task`.
 */
export function subagentsOf(row: WorkRowLike, providerId?: string): string[] | null {
  if (row.kind !== "work") return null;
  if (row.workKind === "delegation") {
    // BB 0.46.1 normalises Codex's toolName to `delegation`; the provider's
    // fixed presentation labels retain the action. Titles/prompts are not used.
    if (providerId === "codex" || providerId === "codex-work") {
      const label = row.presentation?.label;
      if (label != null && [
        ["Waiting for agents", "Waited for agents"],
        ["Messaging agent", "Messaged agent"],
        ["Closing agent", "Closed agent"],
        ["Resuming agent", "Resumed agent"],
      ].some(([pending, completed]) => label.pending === pending && label.completed === completed)) return null;
      if (["wait", "sendInput", "closeAgent", "resumeAgent"].includes(row.toolName ?? "")) return null;
    }
    const type = row.subagentType;
    const named = typeof type === "string" ? type.trim() : "";
    if (named !== "") return [named];
    // Native Claude launches carry the type only in presentation.detail on
    // BB 0.46.1. This recovers identity, not permission: the classifier still
    // cannot treat this name as resolved-definition or capability evidence.
    if (providerId === "claude-code" && typeof row.presentation?.detail === "string") {
      const match = /^([^\r\n·]+?) agent(?: · model [^\r\n]+)?$/.exec(row.presentation.detail);
      if (match !== null) return [match[1]!.trim()];
    }
    return ["general-purpose"];
  }
  // OMP's task payload is meaningful only on its own task tool. An unrelated
  // tool (e.g. agent_teams_create) keeps its ordinary mutating-tool judgement.
  if (row.workKind !== "tool" || providerId !== "acp-omp" || row.toolName !== "task") return null;
  const args = row.toolArgs;
  if (args === null || typeof args !== "object") return null;
  const tasks = (args as Record<string, unknown>)["tasks"];
  // Tool identity is checked above; malformed arguments do not prove a safe
  // launch, so the caller keeps its ordinary tool judgement.
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  if (!tasks.every((task) => task !== null && typeof task === "object" && !Array.isArray(task))) {
    return null;
  }
  return tasks.map((task) => {
    const agent = (task as Record<string, unknown>)["agent"];
    const named = typeof agent === "string" ? agent.trim() : "";
    return named === "" ? "task" : named;
  });
}

/** Maximum number of fallback entries allowed per worker or preset. */
export const MAX_FALLBACKS = 5;

/**
 * How delegations pick and retry across a primary model and its fallback chain.
 * `sequential` is the default: always start on the primary model and walk
 * fallbacks in order when a worker fails.
 */
export const MODEL_ROTATION_MODES = [
  "sequential",
  "round-robin",
  "round-robin-global",
  "round-robin-fallbacks",
] as const;
export type ModelRotationMode = (typeof MODEL_ROTATION_MODES)[number];

/** Short UI labels for each {@link ModelRotationMode}. */
export const MODEL_ROTATION_LABELS: Record<ModelRotationMode, string> = {
  sequential: "Sequential",
  "round-robin": "Round-robin all",
  "round-robin-global": "Round-robin all (global)",
  "round-robin-fallbacks": "Round-robin fallbacks",
};

/** One-line descriptions for each {@link ModelRotationMode}, for settings and CLI help. */
export const MODEL_ROTATION_DESCRIPTIONS: Record<ModelRotationMode, string> = {
  sequential: "Always starts on the primary model and tries fallbacks in order on failure.",
  "round-robin":
    "Rotates each delegation per project across the primary and fallback models, falling back along the ring on failure.",
  "round-robin-global":
    "Rotates each delegation across the primary and fallback models using one shared counter across all projects, falling back along the ring on failure.",
  "round-robin-fallbacks":
    "Always starts on the primary model; on failure, rotates which fallback runs first and continues along the remaining fallbacks.",
};

/** True when `mode` rotates consecutive delegations across primary and fallback models. */
export function isPrimaryRoundRobin(mode: ModelRotationMode): boolean {
  return mode === "round-robin" || mode === "round-robin-global";
}

/**
 * What the plugin stores for one saved worker kind: its execution overrides,
 * plus an optional fallback chain and rotation mode of its own.
 *
 * Separate from {@link WorkerExecution} for the same reason {@link WorkerConfig}
 * is: `fallback`, `fallbacks`, and `modelRotation` must never reach
 * `threads.spawn`, so the server strips them when composing a spawn request.
 */
export interface WorkerPresetExecution extends WorkerExecution {
  /**
   * The primary fallback a delegation naming this preset retries on; kept for
   * backwards compatibility and mirrored to `fallbacks[0]` when a multi-entry
   * chain is stored. Absent means the worker-level fallback chain applies.
   */
  fallback?: WorkerExecution;
  /** Ordered fallback chain for this preset (max {@link MAX_FALLBACKS} entries). */
  fallbacks?: WorkerExecution[];
  /** Rotation strategy for this preset; absent inherits the worker-level mode. */
  modelRotation?: ModelRotationMode;
}

/**
 * What the plugin stores for workers: the execution every delegation starts on,
 * plus the fallback chain and rotation mode used to pick and retry candidates.
 *
 * Deliberately a separate type from {@link WorkerExecution}: that one is spread
 * straight into `threads.spawn`, and a `fallback`, `fallbacks`, or
 * `modelRotation` key inside it would be an invalid spawn field.
 */
export interface WorkerConfig extends WorkerExecution {
  /**
   * Re-delegate the same brief on this when the first worker fails; kept for
   * backwards compatibility and mirrored to `fallbacks[0]` when multiple
   * fallbacks are stored.
   */
  fallback?: WorkerExecution;
  /** Ordered fallback chain for workers (max {@link MAX_FALLBACKS} entries). */
  fallbacks?: WorkerExecution[];
  /** Rotation strategy across primary and fallback models. Defaults to `sequential`. */
  modelRotation?: ModelRotationMode;
  /**
   * Per-unit-class overrides, applied under a delegation's own arguments and
   * over the worker execution: a preset may set only the fields that differ, so
   * `research` can mean a cheaper model and a read-only access on whatever the
   * workers already run on.
   */
  presets?: Partial<Record<WorkerPresetName, WorkerPresetExecution>>;
}

/**
 * True when `execution` names at least one defined {@link WorkerExecution} field
 * (ignoring nested `fallback`, `fallbacks`, `modelRotation`, or `presets` keys
 * if a superset object is passed).
 */
export function isNonEmptyExecution(
  execution: WorkerExecution | null | undefined,
): execution is WorkerExecution {
  if (execution === null || execution === undefined) return false;
  return WORKER_EXECUTION_FIELDS.some((field) => execution[field] !== undefined);
}

/**
 * Normalize legacy single `fallback` and multi-entry `fallbacks` into a clean,
 * ordered list of non-empty fallback executions capped at {@link MAX_FALLBACKS}.
 *
 * Precedence: when `input.fallbacks` is explicitly provided (even if `[]`), it
 * takes precedence over `input.fallback`; otherwise `input.fallback` is used if
 * non-empty. When `presetOnly` is true, each item is filtered through
 * {@link presetFallbackFields}.
 */
export function normalizeFallbacks(
  input: { fallback?: WorkerExecution; fallbacks?: WorkerExecution[] } | undefined,
  presetOnly = false,
): WorkerExecution[] {
  if (input === undefined) return [];
  const raw =
    input.fallbacks !== undefined
      ? Array.isArray(input.fallbacks)
        ? input.fallbacks
        : []
      : isNonEmptyExecution(input.fallback)
        ? [input.fallback]
        : [];
  const result: WorkerExecution[] = [];
  for (const item of raw) {
    if (!isNonEmptyExecution(item)) continue;
    const cleaned = presetOnly ? presetFallbackFields(item) : executionFields(item);
    if (!isNonEmptyExecution(cleaned)) continue;
    result.push(cleaned);
    if (result.length >= MAX_FALLBACKS) break;
  }
  return result;
}

/**
 * Produce the canonical sparse storage fields (`fallback` and optional
 * `fallbacks`) for a normalized fallback list:
 * - 0 entries: `{}`
 * - 1 entry: `{ fallback: list[0] }` (omits `fallbacks` for backwards compatibility)
 * - 2+ entries: `{ fallback: list[0], fallbacks: list.slice(0, MAX_FALLBACKS) }`
 */
export function canonicalFallbackFields(
  list: readonly WorkerExecution[],
): { fallback?: WorkerExecution; fallbacks?: WorkerExecution[] } {
  const capped = list.filter((item) => isNonEmptyExecution(item)).slice(0, MAX_FALLBACKS);
  if (capped.length === 0) return {};
  if (capped.length === 1) return { fallback: capped[0] };
  return { fallback: capped[0], fallbacks: capped };
}

/**
 * Strip `undefined` fields, empty fallback entries, invalid rotation modes, and
 * unknown preset names from a presets map, dropping entries that end up empty.
 * Returns `undefined` when no non-empty preset remains.
 */
export function cleanPresets(
  presets: Partial<Record<WorkerPresetName, WorkerPresetExecution>> | undefined,
): Partial<Record<WorkerPresetName, WorkerPresetExecution>> | undefined {
  if (presets === undefined) return undefined;
  const cleaned: Partial<Record<WorkerPresetName, WorkerPresetExecution>> = {};
  for (const [name, preset] of Object.entries(presets)) {
    if (!isOneOf(WORKER_PRESETS, name) || preset === undefined) continue;
    const cleanedExecution = executionFields(preset);
    const cleanedFallbacks = canonicalFallbackFields(normalizeFallbacks(preset, true));
    const cleanedRotation = isOneOf(MODEL_ROTATION_MODES, preset.modelRotation)
      ? { modelRotation: preset.modelRotation }
      : {};
    const cleanedPreset: WorkerPresetExecution = {
      ...cleanedExecution,
      ...cleanedFallbacks,
      ...cleanedRotation,
    };
    if (Object.keys(cleanedPreset).length > 0) {
      cleaned[name] = cleanedPreset;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

/**
 * Effective ordered fallback chain for a delegation naming `preset`: the
 * preset's own normalized fallbacks when non-empty, otherwise the worker-level
 * fallbacks.
 */
export function fallbacksFor(
  config: WorkerConfig | undefined,
  preset: WorkerPresetName | undefined,
): WorkerExecution[] {
  if (config === undefined) return [];
  if (preset !== undefined) {
    const presetFallbacks = normalizeFallbacks(config.presets?.[preset], true);
    if (presetFallbacks.length > 0) return presetFallbacks;
  }
  return normalizeFallbacks(config, false);
}

/**
 * Effective primary retry target for a delegation naming `preset`: the first
 * entry of {@link fallbacksFor}, or `undefined` when no fallback is configured.
 */
export function fallbackFor(
  config: WorkerConfig | undefined,
  preset: WorkerPresetName | undefined,
): WorkerExecution | undefined {
  return fallbacksFor(config, preset)[0];
}

/**
 * Effective {@link ModelRotationMode} for a delegation naming `preset`: the
 * preset's own mode when valid, otherwise the worker-level mode, defaulting to
 * `"sequential"`.
 */
export function modelRotationFor(
  config: WorkerConfig | undefined,
  preset: WorkerPresetName | undefined,
): ModelRotationMode {
  if (config === undefined) return "sequential";
  if (preset !== undefined) {
    const presetRotation = config.presets?.[preset]?.modelRotation;
    if (isOneOf(MODEL_ROTATION_MODES, presetRotation)) return presetRotation;
  }
  if (isOneOf(MODEL_ROTATION_MODES, config.modelRotation)) return config.modelRotation;
  return "sequential";
}

/**
 * Stable string identity over the five {@link WorkerExecution} fields, used to
 * deduplicate candidates in a round-robin pool without delimiter collisions.
 */
export function executionIdentityKey(exec: WorkerExecution): string {
  return JSON.stringify(WORKER_EXECUTION_FIELDS.map((field) => exec[field] ?? null));
}

/**
 * Return a rotated copy of `items` starting at `startIndex` (modulo length,
 * supporting negative indices). Returns `[]` when `items` is empty.
 */
export function rotateList<T>(items: readonly T[], startIndex: number): T[] {
  const len = items.length;
  if (len === 0) return [];
  const mod = ((startIndex % len) + len) % len;
  return [...items.slice(mod), ...items.slice(0, mod)];
}

/**
 * Build `[primary, ...fallbacks]` while deduplicating any fallback whose
 * {@link executionIdentityKey} matches an earlier entry, keeping `primary` at
 * index 0 so it is never double-weighted in a round-robin pool.
 */
export function buildRoundRobinPool(
  primary: WorkerExecution,
  fallbacks: readonly WorkerExecution[],
): WorkerExecution[] {
  const pool: WorkerExecution[] = [primary];
  const seen = new Set<string>([executionIdentityKey(primary)]);
  for (const fallback of fallbacks) {
    const key = executionIdentityKey(fallback);
    if (seen.has(key)) continue;
    seen.add(key);
    pool.push(fallback);
  }
  return pool;
}

/** Input to {@link resolveCandidatePlan}. */
export interface CandidatePlanInput {
  primary: WorkerExecution;
  fallbacks: readonly WorkerExecution[];
  rotation: ModelRotationMode;
  allowPrimaryRotation: boolean;
  nextIndex: (poolSize: number) => number;
}

/** Ordered spawn candidates and whether fallback rotation should happen lazily on primary failure. */
export interface CandidatePlan {
  candidates: WorkerExecution[];
  lazyFallbackRotation: boolean;
}

/**
 * Order the candidate executions for a delegation according to the active
 * {@link ModelRotationMode}.
 *
 * - `round-robin` / `round-robin-global` (when `allowPrimaryRotation` is true):
 *   builds a deduplicated pool `[primary, ...fallbacks]` and rotates it from
 *   `nextIndex(pool.length)`.
 * - `round-robin-fallbacks`: keeps `primary` first without calling `nextIndex`,
 *   setting `lazyFallbackRotation: true` when more than one fallback exists so
 *   the server only advances the cursor if the primary actually fails.
 * - `sequential` (or primary round-robin when `allowPrimaryRotation` is false):
 *   runs `[primary, ...fallbacks]` in declared order.
 */
export function resolveCandidatePlan(input: CandidatePlanInput): CandidatePlan {
  const { primary, fallbacks, rotation, allowPrimaryRotation, nextIndex } = input;
  if (fallbacks.length === 0) {
    return { candidates: [primary], lazyFallbackRotation: false };
  }
  if (isPrimaryRoundRobin(rotation) && allowPrimaryRotation) {
    const pool = buildRoundRobinPool(primary, fallbacks);
    if (pool.length <= 1) {
      return { candidates: [primary], lazyFallbackRotation: false };
    }
    const start = nextIndex(pool.length);
    return { candidates: rotateList(pool, start), lazyFallbackRotation: false };
  }
  if (rotation === "round-robin-fallbacks") {
    return {
      candidates: [primary, ...fallbacks],
      lazyFallbackRotation: fallbacks.length > 1,
    };
  }
  return {
    candidates: [primary, ...fallbacks],
    lazyFallbackRotation: false,
  };
}

/** One model the SDK's own picker offers, with the provider that serves it. */
export interface WorkerModelOption {
  id: string;
  providerId: string;
}

/**
 * The provider/model catalog this plugin offers for workers, read from the same
 * `bb.sdk.providers` source the new-thread composer's pickers use. An empty
 * catalog means the read failed: nothing is offered and nothing is validated.
 */
export interface WorkerCatalog {
  providers: readonly string[];
  models: readonly WorkerModelOption[];
}

/**
 * The thread-metadata mirror of the plugin's authoritative state.
 *
 * `bb.agents.configure` is synchronous and its only per-thread input is
 * `context.pluginMetadata`, so the enabled flag has to be readable there. The
 * copy in this plugin's own KV store stays the source of truth and is rewritten
 * onto the thread at every dispatch admission, which runs before the turn does.
 */
// A type alias, not an interface: BB's `JsonObject` needs an implicit index
// signature, which only object-literal type aliases get.
type OrchestratorMirror = {
  /** True while this thread must orchestrate instead of working. */
  enabled: boolean;
  /** Per-thread override, or null to follow the plugin setting. */
  enforcement: EnforcementLevel | null;
  /** Marks the mirror as ours, so a stale value from another writer is ignored. */
  source: "orchestrator-mode";
};

const MIRROR_SOURCE = "orchestrator-mode" as const;

/** Parse an untrusted metadata namespace into a mirror, or null when absent. */
export function readMirror(
  metadata: Readonly<Record<string, unknown>>,
): OrchestratorMirror | null {
  const raw = metadata["orchestrator"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record["source"] !== MIRROR_SOURCE) return null;
  if (typeof record["enabled"] !== "boolean") return null;
  const enforcement = isEnforcementLevel(record["enforcement"])
    ? record["enforcement"]
    : null;
  return { enabled: record["enabled"], enforcement, source: MIRROR_SOURCE };
}

/** The value written into a thread's plugin-metadata namespace. */
export function writeMirror(mirror: {
  enabled: boolean;
  enforcement: EnforcementLevel | null;
}): { orchestrator: OrchestratorMirror } {
  return {
    orchestrator: {
      enabled: mirror.enabled,
      enforcement: mirror.enforcement,
      source: MIRROR_SOURCE,
    },
  };
}

/**
 * Whether the plugin's "new threads start as orchestrators" default may apply
 * to a thread. Only a root thread a person started qualifies: a worker this
 * plugin spawned has a parent, and a side chat is a fork of the builtin
 * side-chat plugin. Both facts come from core, not from metadata, so the
 * thread's own agent cannot forge its way in or out.
 */
export function defaultAppliesTo(thread: {
  parentThreadId: string | null;
  originPluginId?: string | null;
}): boolean {
  if (thread.parentThreadId !== null) return false;
  if (thread.originPluginId === "side-chat") return false;
  return true;
}

// ---------------------------------------------------------------------------
// Direct-work classification
// ---------------------------------------------------------------------------

/**
 * The slice of a timeline row the classifier needs. Structural on purpose: the
 * SDK's `TimelineRow` union is huge and versioned, and this keeps the policy
 * testable without importing it.
 */
export interface WorkRowLike {
  kind: string;
  workKind?: string | undefined;
  toolName?: string | null | undefined;
  command?: string | null | undefined;
  change?: { path?: string | null } | null | undefined;
  /** A tool row's arguments; the OMP subagent tool carries its `tasks` here. */
  toolArgs?: Record<string, unknown> | null | undefined;
  /** The agent a provider's native delegation row started, when it names one. */
  subagentType?: string | null | undefined;
  presentation?: {
    label?: { pending: string; completed: string };
    detail?: string;
  } | undefined;
}

export interface Violation {
  /** Timeline row id, used to dedupe across scans. */
  id: string;
  turnId: string | null;
  workKind: string;
  /** Human-readable act, shown in the banner and the CLI. */
  detail: string;
  detectedAt: number;
}

interface ClassifierOptions {
  /** Read-only shell commands are research, not work. Default true. */
  allowReadCommands: boolean;
  /** Retained worker IDs recorded by this orchestrator's delegation handler. */
  workerThreadIds: readonly string[];
  /**
   * Which subagents this scope lets the orchestrator start. Read-only is the
   * default, so a scope that never opens the setting still refuses an editing
   * agent.
   */
  subagents: OrchestratorSubagentPolicy;
  /** Provider identity comes from the thread, never from a tool's arguments. */
  providerId?: string;
}

const DEFAULT_CLASSIFIER_OPTIONS: ClassifierOptions = {
  allowReadCommands: true,
  workerThreadIds: [],
  subagents: "read-only",
};

/**
 * Tool names that change something. A generic `tool` row that matches is doing
 * the work itself; one that does not is treated as research and allowed.
 */
const MUTATING_TOOL_PATTERN =
  /(write|edit|create|delete|remove|rename|move|copy|apply|patch|replace|append|insert|mkdir|touch|chmod|chown|commit|push|merge|rebase|reset|revert|checkout|install|build|compile|exec|execute|shell|bash|command|run|kill|upload|deploy|migrate|format|lint|test)/i;

/** Work kinds that are always the orchestrator doing the work itself. */
const ALWAYS_WORK: ReadonlySet<string> = new Set(["file-change", "command", "image-generation"]);

/** Work kinds that are always allowed: thinking, asking, and coordinating. */
const ALWAYS_ALLOWED: ReadonlySet<string> = new Set([
  // `delegation` is deliberately absent: a provider's own subagent row lands
  // there, and whether it is allowed depends on the scope's subagent policy.
  "workflow",
  "question",
  "form",
  "approval",
  "plan-steps",
  "file-read",
  "search",
  "web-search",
  "web-fetch",
  "image-view",
]);

/**
 * Whether the character at `index` ends one shell command and starts the next.
 * `;`, `|` and the line breaks always do; `&` is the awkward one, because it
 * also forms the redirect and fd-duplication operators. A `&` that belongs to
 * `>&`, `&>` or `2>&1` is part of a redirect rather than a separator, and so is
 * a leading `&` (as in `&> file`). `&&` still separates, both ampersands of it.
 * Nothing here is quote-aware: the scanner only asks about characters outside
 * quotes.
 */
function isCommandSeparator(text: string, index: number): boolean {
  const char = text[index]!;
  if (char === ";" || char === "|" || char === "\n" || char === "\r") return true;
  if (char !== "&") return false;
  if (text[index - 1] === "&" || text[index + 1] === "&") return true;
  if (text[index - 1] === ">" || text[index + 1] === ">") return false;
  return index !== 0;
}

/** Quote state of a shell word: none, `'...'`, `"..."`, or ANSI-C `$'...'`. */
type QuoteState = "" | "'" | '"' | "ansi";

/**
 * Walk a shell line once, tracking quotes and backslash escapes, and hand every
 * character to `visit` with the facts both callers need: the quote state that
 * governs it, whether it was written with a backslash, and whether it was
 * syntax rather than content (a quote delimiter, a `$` that opens one, or the
 * backslash itself). A backslash escapes the next character outside quotes and
 * inside `"..."` and `$'...'`; inside `'...'` it is an ordinary character,
 * exactly as the shell reads it. Without this, `echo \" ; rm x` desynchronises
 * the quote state and a separator after an escaped quote looks like quoted
 * text.
 */
function walkShell(
  text: string,
  visit: (char: string, quote: QuoteState, escaped: boolean, delimiter: boolean, index: number) => void,
): void {
  let quote: QuoteState = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== "") {
      if (char === "\\" && quote !== "'") {
        visit(char, quote, false, true, index);
        const next = text[index + 1];
        if (next !== undefined) {
          visit(next, quote, true, false, index + 1);
          index += 1;
        }
        continue;
      }
      const closes = char === quote || (quote === "ansi" && char === "'");
      visit(char, quote, false, closes, index);
      if (closes) quote = "";
      continue;
    }
    if (char === "\\") {
      visit(char, "", false, true, index);
      const next = text[index + 1];
      if (next !== undefined) {
        visit(next, "", true, false, index + 1);
        index += 1;
      }
      continue;
    }
    // `$'...'` is ANSI-C quoting and `$"..."` behaves like `"..."`: both hold
    // their content as one word, and both let a backslash escape a closing quote.
    if (char === "$" && (text[index + 1] === "'" || text[index + 1] === '"')) {
      visit(char, "", false, true, index);
      visit(text[index + 1]!, "", false, true, index + 1);
      quote = text[index + 1] === "'" ? "ansi" : '"';
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      visit(char, "", false, true, index);
      quote = char;
      continue;
    }
    visit(char, "", false, false, index);
  }
}

/**
 * The words of one command, with quotes removed and escapes resolved the way
 * the shell resolves them, so `find . '-delete'` and `tree "-o out.txt" .` hand
 * their flags to the write-flag table as the single arguments they are.
 */
function shellWords(segment: string): string[] {
  const words: string[] = [];
  let chunks: string[] = [];
  let runStart = -1;
  let started = false;
  walkShell(segment, (char, quote, escaped, delimiter, index) => {
    if (delimiter) {
      if (runStart !== -1) {
        chunks.push(segment.slice(runStart, index));
        runStart = -1;
      }
      // A quoted empty word is still a word: `''`.
      started = true;
      return;
    }
    if (quote === "" && !escaped && (char === " " || char === "\t")) {
      if (runStart !== -1) {
        chunks.push(segment.slice(runStart, index));
        runStart = -1;
      }
      if (started) {
        words.push(chunks.length === 0 ? "" : chunks.length === 1 ? chunks[0]! : chunks.join(""));
        chunks = [];
      }
      started = false;
      return;
    }
    if (runStart === -1) runStart = index;
    started = true;
  });
  if (runStart !== -1) chunks.push(segment.slice(runStart));
  if (started) words.push(chunks.length === 0 ? "" : chunks.length === 1 ? chunks[0]! : chunks.join(""));
  return words;
}

/**
 * Walk a shell line once. `unquoted` is the text outside quotes, for the
 * word-level metacharacter tests, `live` is the text the shell would run an
 * expansion in — everything except single-quoted and `$'...'` content, because
 * a command substitution runs inside `"..."` too — and `segments` are the
 * pieces between unquoted separators, so `rg "a|b"` stays one command, a quoted
 * `>` is not a redirect, and the `&` in `ls 2>&1` does not cut the line in two.
 * Escaped characters count as unquoted on purpose: `\$(rm x)` still runs a
 * subshell, so the conservative reading is the correct one.
 */
function scanCommandLine(text: string): { unquoted: string; live: string; segments: string[] } {
  const segments: string[] = [];
  const segChunks: string[] = [];
  const unquotedChunks: string[] = [];
  const liveChunks: string[] = [];
  let segStart = 0;
  let unqStart = 0;
  let liveStart = 0;
  let inUnq = true;
  let inLive = true;
  walkShell(text, (_char, quote, escaped, _delimiter, index) => {
    const wantLive = quote === "" || quote === '"';
    if (wantLive !== inLive) {
      if (inLive) liveChunks.push(text.slice(liveStart, index));
      else liveStart = index;
      inLive = wantLive;
    }
    // An escaped `\;` is a literal character, not a command separator.
    if (quote === "" && !escaped && isCommandSeparator(text, index)) {
      if (!inUnq) {
        unqStart = index;
        inUnq = true;
      }
      segChunks.push(text.slice(segStart, index));
      segments.push(segChunks.length === 1 ? segChunks[0]! : segChunks.join(""));
      segChunks.length = 0;
      segStart = index + 1;
      return;
    }
    const wantUnq = quote === "";
    if (wantUnq !== inUnq) {
      if (inUnq) unquotedChunks.push(text.slice(unqStart, index));
      else unqStart = index;
      inUnq = wantUnq;
    }
  });
  segChunks.push(text.slice(segStart));
  segments.push(segChunks.length === 1 ? segChunks[0]! : segChunks.join(""));
  if (inUnq) unquotedChunks.push(text.slice(unqStart));
  if (inLive) liveChunks.push(text.slice(liveStart));
  return {
    unquoted: unquotedChunks.length === 1 ? unquotedChunks[0]! : unquotedChunks.join(""),
    live: liveChunks.length === 1 ? liveChunks[0]! : liveChunks.join(""),
    segments,
  };
}

/** Leading `FOO=bar` environment assignments before the actual program. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Programs that only look at things. `git` and `bb` are checked against their
 * subcommands separately, because both can also mutate.
 */
const READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set([
  "ls",
  "ll",
  "la",
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "find",
  "fd",
  "tree",
  "wc",
  "stat",
  "file",
  "du",
  "df",
  "free",
  "pwd",
  "which",
  "whereis",
  "type",
  "echo",
  "printf",
  "date",
  "env",
  "printenv",
  "uname",
  "hostname",
  "whoami",
  "id",
  "jq",
  "yq",
  "true",
  "test",
  "[",
  "diff",
  "cmp",
  "md5",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "realpath",
  "dirname",
  "basename",
  "cd",
  "pushd",
  "popd",
  "cut",
  "tr",
  "nl",
  "column",
  "readlink",
  "tac",
  "rev",
  "fold",
  "comm",
  "paste",
  "strings",
  "od",
  "hexdump",
  // `sort` writes with `-o`/`--output`, and `uniq` with a second file operand:
  // both are judged in MUTATING_PROGRAM_FLAGS / isUniqReadOnly.
  "sort",
  "uniq",
]);

/**
 * Programs that plausibly appear as the first word of a real command. Not a
 * safety list: an unknown program is still work, because a command's first
 * token is not an English sentence — see {@link looksLikeShellCommand}. Its job
 * is to tell a command from the *title* some providers give a plugin tool call,
 * which arrives as a `command` row whose text is a sentence like "Recording
 * verdict for X".
 */
const PLAUSIBLE_PROGRAMS: ReadonlySet<string> = new Set([
  ...READ_ONLY_PROGRAMS,
  // Mutating programs an agent runs, by hand or through a script.
  "bb",
  "git",
  "gh",
  "glab",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "node",
  "deno",
  "python",
  "python3",
  "pip",
  "pip3",
  "uv",
  "poetry",
  "cargo",
  "rustc",
  "go",
  "zig",
  "make",
  "cmake",
  "gradle",
  "mvn",
  "docker",
  "podman",
  "kubectl",
  "helm",
  "terraform",
  "aws",
  "gcloud",
  "az",
  "brew",
  "apt",
  "apt-get",
  "pytest",
  "vitest",
  "jest",
  "tsc",
  "eslint",
  "prettier",
  "ruff",
  "black",
  "mypy",
  "sh",
  "bash",
  "zsh",
  "fish",
  "sed",
  "awk",
  "perl",
  "ruby",
  "java",
  "javac",
  "swift",
  "xcodebuild",
  "openssl",
  "ssh",
  "scp",
  "rsync",
  "curl",
  "wget",
  "tar",
  "zip",
  "unzip",
  "gzip",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "rmdir",
  "touch",
  "chmod",
  "chown",
  "ln",
  "tee",
  "truncate",
  "dd",
  "kill",
  "pkill",
  "killall",
  "ps",
  "launchctl",
  "systemctl",
  "crontab",
  "sqlite3",
  "psql",
  "mysql",
  "redis-cli",
  "patch",
  // Privilege wrappers and shell builtins that are unmistakable commands even
  // when capitalised (`Sudo rm x`, `Xargs rm`, `Eval rm x`).
  "sudo",
  "doas",
  "su",
  "xargs",
  "nohup",
  "timeout",
  "chroot",
  "exec",
  "eval",
  "unset",
  "unalias",
  "umask",
  "ulimit",
  "shopt",
  "builtin",
  "export",
  "alias",
  "trap",
  "declare",
  "readonly",
]);

/**
 * A short option, or a cluster of them, that contains `letter` — `-o`, `-oFILE`
 * and `-aofile` all count, while a long option does not. Characters after a
 * flag in `valueFlags` belong to that flag's attached value (e.g. `TODO` in
 * `less -pTODO`), so they are not scanned as further flags.
 */
function hasShortFlag(arg: string, letter: string, valueFlags = ""): boolean {
  if (!/^-[^-]/.test(arg)) return false;
  for (let index = 1; index < arg.length; index += 1) {
    const char = arg[index]!;
    if (char === letter) return true;
    if (valueFlags.includes(char)) return false;
  }
  return false;
}

/** Value-taking short flags whose attached argument text must not be scanned as further short flags. */
const FD_VALUE_SHORT_FLAGS = "deEctjSo";
const YQ_VALUE_SHORT_FLAGS = "poI";
const SORT_VALUE_SHORT_FLAGS = "tkTS";
const TREE_VALUE_SHORT_FLAGS = "LPIHT";
const FILE_VALUE_SHORT_FLAGS = "mefFP";
const LESS_VALUE_SHORT_FLAGS = "bDhjkpPtTxyz";

/**
 * Flags that turn an otherwise read-only program into a writer or a runner, so
 * `find . -delete`, `fd -x rm`, `rg --pre <cmd>`, `tree -o <file>`, `less -o`,
 * `file -C` and `bat --pager <cmd>` are not read as searches. Only programs on
 * the read-only list can appear here, and every predicate runs on the token
 * with its quotes removed, because `find . '-delete'` deletes and
 * `git diff '--output=out.patch'` writes: quoting a flag is not changing it.
 *
 * Each predicate accepts the detached, `=<value>`, value-attached and clustered
 * spellings, since `rg --pre=cat`, `fd -X=rm`, `date -s2020` and `tree -oFILE`
 * are the same request as their space-separated forms.
 */
const MUTATING_PROGRAM_FLAGS: Record<string, (arg: string) => boolean> = {
  // BSD `find` accepts its actions with one or two leading dashes (`--exec`),
  // and `-fprintFILE`/`-fprintf FILE` take the file the action writes.
  find: (arg) => /^--?(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?:=|$)/.test(arg),
  // `fd -x rm`, `-xrm` and clustered `-Hx rm` all execute a command.
  fd: (arg) =>
    /^(?:--exec|--exec-batch)(?:=|$)/.test(arg) ||
    hasShortFlag(arg, "x", FD_VALUE_SHORT_FLAGS) ||
    hasShortFlag(arg, "X", FD_VALUE_SHORT_FLAGS),
  rg: (arg) => /^--(?:pre|hostname-bin)(?:=|$)/.test(arg),
  yq: (arg) =>
    /^--(?:in-?place|split-exp(?:-file)?)(?:=|$)/.test(arg) ||
    hasShortFlag(arg, "i", YQ_VALUE_SHORT_FLAGS) ||
    hasShortFlag(arg, "s", YQ_VALUE_SHORT_FLAGS),
  // `date -s`/`date -s2020` sets the clock; on BSD a bare date operand does too.
  date: (arg) => /^-s/.test(arg) || /^--set(?:=|$)/.test(arg) || /^\d{6,}$/.test(arg),
  // `hostname` prints on its own and sets the name when it is given one.
  hostname: (arg) => !arg.startsWith("-"),
  // `sort -o FILE` writes it; `--compress-program` runs a program. Long options
  // may be abbreviated (`--out`, `--com`), so the prefix is matched loosely.
  sort: (arg) =>
    /^--(?:o|ou|out|outp|outpu|output)(?:=|$)/.test(arg) ||
    /^--com/.test(arg) ||
    hasShortFlag(arg, "o", SORT_VALUE_SHORT_FLAGS),
  // `tree -oFILE`, `file -C` (compile a magic file), `less -o` (log file) and
  // `less +!cmd` (run a shell command), `bat`/`ag --pager <cmd>`.
  tree: (arg) => arg === "--output" || arg.startsWith("--output=") || hasShortFlag(arg, "o", TREE_VALUE_SHORT_FLAGS),
  file: (arg) => arg === "--compile" || arg.startsWith("--compile=") || hasShortFlag(arg, "C", FILE_VALUE_SHORT_FLAGS),
  less: (arg) =>
    /^--(?:log-file|LOG-FILE|save-marks)(?:=|$)/.test(arg) ||
    /^\+[!|]/.test(arg) ||
    hasShortFlag(arg, "o", LESS_VALUE_SHORT_FLAGS) ||
    hasShortFlag(arg, "O", LESS_VALUE_SHORT_FLAGS),
  bat: (arg) => arg === "--pager" || arg.startsWith("--pager="),
  ag: (arg) => arg === "--pager" || arg.startsWith("--pager="),
};

/**
 * Environment variables that name a program something else will run, or move
 * where a program looks for one. `FOO=bar ls` only sets an argument, but
 * `PATH=/tmp ls` runs a different `ls`, `GIT_EXTERNAL_DIFF=x git diff` runs
 * `x`, `BAT_PAGER=x bat` runs `x`, and `GIT_DIR=x git status` retargets a write.
 *
 * Limitation: this only catches inline assignments visible in the command text;
 * ambient environment variables (such as `LESSOPEN` or `RIPGREP_CONFIG_PATH`
 * already exported in the parent shell) cannot be observed statically.
 */
const ENV_COMMAND_VARIABLES: Record<string, true> = {
  PATH: true,
  PAGER: true,
  GIT_PAGER: true,
  BAT_PAGER: true,
  MANPAGER: true,
  LESS: true,
  GIT_EXTERNAL_DIFF: true,
  GIT_EDITOR: true,
  GIT_SEQUENCE_EDITOR: true,
  GIT_ASKPASS: true,
  SSH_ASKPASS: true,
  EDITOR: true,
  VISUAL: true,
  LD_PRELOAD: true,
  LD_LIBRARY_PATH: true,
  DYLD_INSERT_LIBRARIES: true,
  DYLD_LIBRARY_PATH: true,
  BASH_ENV: true,
  ENV: true,
  PERL5OPT: true,
  NODE_OPTIONS: true,
  PYTHONSTARTUP: true,
  GIT_SSH: true,
  GIT_SSH_COMMAND: true,
  GIT_DIR: true,
  GIT_WORK_TREE: true,
  GIT_INDEX_FILE: true,
  GIT_OBJECT_DIRECTORY: true,
  GIT_CONFIG_GLOBAL: true,
  GIT_CONFIG_SYSTEM: true,
  GIT_CONFIG_PARAMETERS: true,
  LESSOPEN: true,
  LESSCLOSE: true,
  RIPGREP_CONFIG_PATH: true,
};

/** Variables refused by prefix: `GIT_CONFIG_COUNT`/`_KEY_n`/`_VALUE_n` inject config such as `core.pager`. */
function isCommandEnvVariable(name: string): boolean {
  return ENV_COMMAND_VARIABLES[name] === true || name.startsWith("GIT_CONFIG_");
}

/**
 * A file-descriptor redirect token — `2>&1`, `>&2`, `2>&-`, `<`, `0<&3`. It is
 * not an argument to the program, so `hostname -f 2>&1` is `hostname -f`.
 * File-writing redirects (`>`, `>>`, `&>`) never reach here: the line-level
 * check refuses them first.
 */
const FD_REDIRECT = /^(?:\d*[<>]&(?:-|\d+)|[<>]|\d+[<>])$/;

/** A later token that reads as a lowercase English word rather than a shout. */
const SENTENCE_WORD = /^[a-z][a-z'-]*$/;

/**
 * Whether a `command` row's text is shaped like something that was actually
 * run, rather than the sentence a provider used as a tool call's title.
 *
 * One rule separates the two, and it is the first token. A program is named the
 * way the binary or file is: lowercase (`gradlew build`), a path
 * (`./deploy.sh`), or an env assignment (`FOO=bar make`). A provider title
 * instead begins with a capitalised English word and reads on as a sentence
 * (`Recording verdict for src/app.ts`, `Running the build (2 files)`), so a
 * capitalised first token plus one later lowercase word means a title. A known
 * program settles it either way; otherwise a lone capitalised token — a
 * capitalised program with no lowercase word after it — reads as a program.
 *
 * It is asked about one command segment at a time, never the whole row: a
 * provider's title never contains an unquoted separator, so `Review the
 * changes; rm -rf build` is a command line whose second segment is not a title.
 *
 * The known residual, per segment: a detached capitalised program followed by a
 * lowercase argument (`Gradlew build`, `Just test`) is read as a title and
 * missed, because nothing outside the program list distinguishes it from prose.
 * The lowercase form (`gradlew build`) and the path form (`./Gradlew build`) are
 * both caught.
 */
/**
 * Standard system binary directories whose direct children may be identified
 * by their basename for read-only, help/version and delegation classification.
 * Any other path containing `/` — relative paths (`./node_modules/.bin/tsc`,
 * `bin/cat`), traversal paths (`/usr/bin/../../tmp/git`), nested subpaths
 * (`/usr/bin/sub/ls`) and non-system directories (`/tmp/git`) — is treated as
 * an unknown program (work).
 */
const TRUSTED_SYSTEM_BIN_DIRS: ReadonlySet<string> = new Set([
  "/bin",
  "/usr/bin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
  "/usr/sbin",
]);

/**
 * Resolve a program token to its trusted bare name, or `null` when it carries
 * a path outside {@link TRUSTED_SYSTEM_BIN_DIRS}.
 */
function trustedProgramName(program: string): string | null {
  const slash = program.lastIndexOf("/");
  if (slash === -1) return program;
  const dir = program.slice(0, slash);
  const base = program.slice(slash + 1);
  if (base === "" || base === "." || base === "..") return null;
  return TRUSTED_SYSTEM_BIN_DIRS.has(dir) ? base : null;
}

function looksLikeShellCommand(command: string): boolean {
  const text = command.trim();
  if (text === "") return false;
  let end = 0;
  while (end < text.length && !/\s/.test(text[end]!)) end += 1;
  const first = text.slice(0, end);
  if (PLAUSIBLE_PROGRAMS.has(first)) return true;
  // A capitalised program name (or a path whose basename is a known program) is
  // still a shell command, even when the read-only classifier refuses its path.
  const base = first.includes("/") ? first.slice(first.lastIndexOf("/") + 1) : first;
  if (!/^[A-Z]/.test(first) || PLAUSIBLE_PROGRAMS.has(first.toLowerCase()) || PLAUSIBLE_PROGRAMS.has(base.toLowerCase())) {
    return true;
  }
  // `FOO=bar` is an assignment, not a sentence.
  if (ENV_ASSIGNMENT.test(first)) return true;
  // A sentence needs a lowercase word after its first token; without one the
  // text is a bare capitalised token, which reads as a program, not prose.
  const rest = text.slice(end).trim();
  if (rest === "") return true;
  return !rest.split(/\s+/).some((token) => SENTENCE_WORD.test(token));
}

/**
 * Whether a whole `command` row reads as a provider title: every segment has to.
 * One segment that looks like a command makes the row a command line, because a
 * title never carries an unquoted separator.
 */
function looksLikeTitleRow(command: string): boolean {
  // Fast path: if the first non-whitespace character cannot begin a capitalised
  // prose sentence (and is not a command separator that opens an empty leading
  // segment), the first segment is guaranteed to look like a shell command.
  let start = 0;
  while (start < command.length && (command[start] === " " || command[start] === "\t" || command[start] === "\n" || command[start] === "\r")) {
    start += 1;
  }
  if (start >= command.length) return false;
  const firstChar = command[start]!;
  if ((firstChar < "A" || firstChar > "Z") && firstChar !== ";" && firstChar !== "|" && firstChar !== "&") {
    return false;
  }
  const segments = scanCommandLine(command).segments.filter((segment) => segment.trim() !== "");
  if (segments.length === 0) return false;
  return segments.every((segment) => !looksLikeShellCommand(segment));
}

const READ_ONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "ls-files",
  "ls-tree",
  "describe",
  "rev-parse",
  "rev-list",
  "shortlog",
  "cat-file",
  "whatchanged",
  "count-objects",
  "name-rev",
  "merge-base",
  "for-each-ref",
]);

const GIT_BRANCH_LIST_OPTIONS: ReadonlySet<string> = new Set([
  "--list", "--all", "--remotes", "--verbose", "--show-current", "--color", "--no-color",
]);
const GIT_BRANCH_COMMIT_OPTIONS: ReadonlySet<string> = new Set([
  "--merged", "--no-merged", "--contains", "--points-at",
]);
const GIT_TAG_LIST_OPTIONS: ReadonlySet<string> = new Set(["--list", "-l", "-n"]);

/** Read-only `git fsck` long flags (prefix-matched; excludes `--lost-found` and any abbreviation of it). */
const GIT_FSCK_READ_ONLY_FLAGS: readonly string[] = [
  "--full",
  "--no-full",
  "--strict",
  "--no-strict",
  "--unreachable",
  "--no-unreachable",
  "--dangling",
  "--no-dangling",
  "--connectivity-only",
  "--no-connectivity-only",
  "--name-objects",
  "--no-name-objects",
  "--reflogs",
  "--no-reflogs",
  "--root",
  "--tags",
  "--cache",
  "--progress",
  "--no-progress",
  "--verbose",
  "--no-verbose",
  "--references",
  "--no-references",
];

/**
 * True when a `git fsck` flag is on the read-only allowlist (exact or
 * unambiguous prefix). Any prefix of `--lost-found` / `--no-lost-found` and any
 * unknown option fail closed as work.
 */
function isReadOnlyGitFsckFlag(arg: string): boolean {
  if (/^-v+$/.test(arg)) return true;
  if (!arg.startsWith("--") || arg.length < 3 || arg.includes("=")) return false;
  if ("--lost-found".startsWith(arg) || "--no-lost-found".startsWith(arg)) return false;
  return GIT_FSCK_READ_ONLY_FLAGS.some((flag) => flag.startsWith(arg));
}

/** `git config` actions that write, whichever read form the same call asks for. */
const GIT_CONFIG_WRITERS: Record<string, true> = {
  "--add": true,
  "--unset": true,
  "--unset-all": true,
  "--replace-all": true,
  "--rename-section": true,
  "--remove-section": true,
  "--set": true,
  "--edit": true,
  "-e": true,
};

/** Git global options that take a separate value, so the token after them is not the subcommand. */
const GIT_GLOBAL_VALUE_FLAGS: Record<string, true> = {
  "-C": true,
  "-c": true,
  "--git-dir": true,
  "--work-tree": true,
  "--namespace": true,
  "--exec-path": true,
  "--config-env": true,
};

/**
 * Global `git` options that hand git a program to run: `-c core.pager=…`,
 * `-c core.fsmonitor=…`, `--config-env=core.editor=…`, `--exec-path=…`. They sit
 * before the subcommand, so skipping them as ordinary global options is what let
 * `git -c core.fsmonitor=/tmp/evil.sh status` read as read-only. None of them
 * can make a read a read; treating every one as work is the trade this module
 * makes everywhere else.
 */
function gitRunsAProgram(rest: readonly string[]): boolean {
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (!token.startsWith("-")) return false;
    if (token === "-c" || (token.startsWith("-c") && token.length > 2)) return true;
    if (token === "--config-env" || token.startsWith("--config-env=")) return true;
    if (token === "--exec-path" || token.startsWith("--exec-path=")) return true;
    // A global option operand is neither a subcommand nor another option.
    // Skip it so a later program-running option is still checked.
    if (GIT_GLOBAL_VALUE_FLAGS[token] === true) index += 1;
  }
  return false;
}

/** The subcommand after any leading global options: `git -C repo status` reads `status`, not `-C`. */
function gitSubcommandAndArgs(rest: readonly string[]): { subcommand: string | undefined; args: string[] } {
  let index = 0;
  while (index < rest.length) {
    const token = rest[index]!;
    if (GIT_GLOBAL_VALUE_FLAGS[token] === true) { index += 2; continue; }
    if (token.startsWith("-")) { index += 1; continue; }
    break;
  }
  return { subcommand: rest[index], args: rest.slice(index + 1) };
}

/** Mixed Git subcommands need an explicit query form, not just a known name. */
function isReadOnlyGitSegment(rest: readonly string[]): boolean {
  const { subcommand, args } = gitSubcommandAndArgs(rest);
  if (subcommand === undefined) return true;
  // A diff-family `--output=<file>`/`--output <file>` writes a file, whatever
  // the subcommand reads. Only those two forms: `--output-indicator-*` is a
  // read-only display flag that shares the prefix.
  if (args.some((arg) => arg === "--output" || arg.startsWith("--output="))) return false;
  if (subcommand === "fsck") {
    // `--lost-found` (and unambiguous prefixes like `--lost`, `--lost-f`) writes
    // dangling objects into `.git/lost-found`, so allow only known read-only flags.
    let afterDashes = false;
    for (const arg of args) {
      if (afterDashes) continue;
      if (arg === "--") { afterDashes = true; continue; }
      if (!arg.startsWith("-")) continue;
      if (!isReadOnlyGitFsckFlag(arg)) return false;
    }
    return true;
  }
  if (subcommand === "branch") {
    const listing = args.some((arg) => arg === "--list" || /^-[arvl]*l[arvl]*$/.test(arg));
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (GIT_BRANCH_LIST_OPTIONS.has(arg) || /^-[arvl]+$/.test(arg) || arg.startsWith("--color=")) {
        continue;
      }
      if (/^--(?:sort|format)=/.test(arg)) continue;
      if (arg === "--format") {
        const next = args[index + 1];
        if (next === undefined || next.startsWith("-")) return false;
        index += 1;
        continue;
      }
      if (arg === "--sort") {
        const next = args[index + 1];
        if (next === undefined) return false;
        if (next.startsWith("-") && !/^-[a-z][a-z0-9:_-]{2,}$/.test(next)) return false;
        index += 1;
        continue;
      }
      if (GIT_BRANCH_COMMIT_OPTIONS.has(arg) || /^--(?:merged|no-merged|contains|points-at)=/.test(arg)) {
        if (GIT_BRANCH_COMMIT_OPTIONS.has(arg)) {
          const next = args[index + 1];
          if (next !== undefined && !next.startsWith("-")) index += 1;
        }
        continue;
      }
      if (listing && !arg.startsWith("-")) continue;
      return false;
    }
    return true;
  }
  if (subcommand === "tag") {
    const listing = args.includes("--list") || args.includes("-l");
    return args.every((arg) =>
      GIT_TAG_LIST_OPTIONS.has(arg) ||
      /^-n\d+$/.test(arg) ||
      (listing && !arg.startsWith("-")),
    );
  }
  if (subcommand === "remote") {
    const query = args[0] === "-v" || args[0] === "--verbose" ? args.slice(1) : args;
    return query.length === 0 || query[0] === "show" || query[0] === "get-url";
  }
  if (subcommand === "stash") return args[0] === "list" || args[0] === "show";
  if (subcommand === "worktree") return args[0] === "list";
  // `git grep -O<cmd>` / `--open-files-in-pager` (or unambiguous prefix like `--open`) runs a program on the matches.
  if (subcommand === "grep") {
    return !args.some((arg) => {
      if (hasShortFlag(arg, "O")) return true;
      if (!arg.startsWith("--op")) return false;
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      return "--open-files-in-pager".startsWith(flag);
    });
  }
  if (subcommand === "reflog") {
    return args.length === 0 || args[0] === "show" || args[0] === "list" || args[0] === "exists";
  }
  if (subcommand === "config") {
    // A read form only reads when the same call carries no writing action.
    // The whole `--get*` query family reads: `--get-all`, `--get-regexp`,
    // `--get-color`, `--get-colorbool` and `--get-urlmatch` are the same
    // explicit query as `--get`, and none of them writes.
    const reads = args.some(
      (arg) => arg === "--get" || arg.startsWith("--get-") || arg === "--list" || arg === "-l",
    );
    return reads && !args.some((arg) => GIT_CONFIG_WRITERS[arg] === true);
  }
  return READ_ONLY_GIT_SUBCOMMANDS.has(subcommand);
}

/**
 * `bb` subcommands that only report, with no second token to check.
 * Deliberately short: `bb thread`, `bb plugin` and `bb workflows` can all start
 * work, and an orchestrator has `orchestrator_delegate` for that anyway.
 */
const READ_ONLY_BB_SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "guide"]);

/**
 * `bb <area> <verb>` pairs that only read. Kept as a table because the areas
 * themselves are mixed: `bb plugin list` reports, `bb plugin install` changes
 * the machine. `bb orchestrator-mode status` is read-only but `on`/`off` would
 * let a thread switch off its own leash, so only `status` is listed.
 */
const READ_ONLY_BB_VERBS: Record<string, ReadonlySet<string>> = {
  // `rpc` is deliberately absent: `bb plugin rpc call <plugin> <operation>` runs a
  // plugin's own operation, which this module cannot model and which is how a
  // mutating call reads as a read.
  // `plugin config <id>` reads, `... set|unset` writes: see isReadOnlyBbSegment.
  plugin: new Set(["list", "logs", "source", "search", "outdated", "config"]),
  memory: new Set(["search", "get", "list"]),
  git: new Set(["status", "diff", "branches", "files"]),
  // The orchestrator needs these to pick worker models the catalog can serve.
  provider: new Set(["list", "models"]),
  thread: new Set([
    "list",
    "show",
    "get",
    "log",
    "messages",
    "output",
    "history",
    "context",
    "count",
    "search",
    "wait",
    // `background-tasks list` only; see isReadOnlyBbSegment.
    "background-tasks",
  ]),
  // The flag-bearing verbs are checked in isReadOnlyBbSegment: each writes when
  // given a write flag, so they read only in their plain forms.
  "orchestrator-mode": new Set(["status", "scope", "violations", "contract", "default", "worker"]),
};

/**
 * Whether `args` use only the listed flags (plus up to `maxPositionals`
 * positional operands): `boolean` flags stand alone, `valued` flags take
 * `--flag=value` or a separate non-option next word. Any other flag or extra
 * positional fails closed, so a write flag added later is refused rather than
 * guessed at.
 */
function onlyFlags(
  args: readonly string[],
  boolean: readonly string[],
  valued: readonly string[],
  maxPositionals = 0,
): boolean {
  let positionals = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (boolean.includes(arg)) continue;
    if (valued.includes(arg)) {
      const next = args[index + 1];
      if (next === undefined || next.startsWith("-")) return false;
      index += 1;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0 && valued.includes(arg.slice(0, eq))) continue;
    if (!arg.startsWith("-")) {
      positionals += 1;
      if (positionals > maxPositionals) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** `bb skill`/`bb skills` verbs that only read; anything else (even a new verb) is work. */
const READ_SKILL_VERBS: ReadonlySet<string> = new Set([
  "list",
  "show",
  "files",
  "search",
  "registry",
  "cli-skills-status",
]);

function isHelpToken(word: string): boolean {
  return word === "--help" || word === "-h";
}

function isHelpOrVersionToken(word: string): boolean {
  return isHelpToken(word) || word === "--version";
}

/**
 * Programs whose standalone `-v` or `-V` (as the sole argument) strictly
 * prints a version without running repo-controlled config/code, starting a
 * REPL, or mutating state. Kept per-flag because many CLIs use `-v` for
 * verbose mode or execution (e.g. `python3 -v` starts a REPL, `pytest -v`
 * runs tests), and programs whose version lookup can execute project-local
 * config or plugins (`pnpm`, `yarn`, `cargo`, `rustc`, `poetry`, `pytest`,
 * `prettier`, `jest`) are excluded altogether (see {@link NO_HELP_EXEMPT_PROGRAMS}).
 */
const SHORT_VERSION_FLAGS: ReadonlyMap<string, "-v" | "-V"> = new Map([
  ["node", "-v"],
  ["npm", "-v"],
  ["npx", "-v"],
  ["bun", "-v"],
  ["tsc", "-v"],
  ["eslint", "-v"],
  ["docker", "-v"],
  ["podman", "-v"],
  ["brew", "-v"],
  ["terraform", "-v"],
  ["python", "-V"],
  ["python3", "-V"],
  ["pip", "-V"],
  ["pip3", "-V"],
  ["uv", "-V"],
  ["deno", "-V"],
  ["ruff", "-V"],
  ["mypy", "-V"],
  ["curl", "-V"],
  ["wget", "-V"],
  ["ssh", "-V"],
]);

/**
 * Asking for help or a version never changes anything when no option token
 * precedes the help/version flag after the command path (positional subcommand
 * words are fine, e.g. `bb plugin new --help`, `bb thread stop --help`). Any
 * preceding option token (including `--` or any value-taking flag like
 * `--tag-prefix`, `--parent-thread`, `--send-at`, `-m`) stops the scan so a
 * commander-style flag cannot consume `--help` as its value.
 */
function hasStandaloneHelpOrVersion(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (isHelpOrVersionToken(word)) return index === args.length - 1;
    if (word.startsWith("-")) return false;
  }
  return false;
}

const PIP_HELP_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "cache", "check", "completion", "config", "debug", "download", "freeze",
  "hash", "help", "index", "inspect", "install", "list", "search", "show",
  "uninstall", "wheel",
]);

/**
 * Per-program allowlist of well-known built-in subcommands for which
 * `<program> <subcommand> --help|-h` strictly prints help without invoking a
 * package script, external plugin binary, or project-local config/code.
 *
 * Unknown subcommands fail closed as work because `kubectl`/`gh`/`docker`/`brew`
 * dispatch unknown subcommands to external plugin binaries, and `run <script> --help`
 * is rejected by the two-argument check (`args.length === 2`). `pnpm` (Corepack
 * shim reads `.corepack.env` and `package.json` `packageManager`), `yarn`,
 * `cargo` and `poetry` are omitted altogether because project-local config can
 * run code before printing help; `go` is kept because `GOTOOLCHAIN=auto` only
 * fetches checksum-verified official toolchains rather than executing repo code.
 */
const SUBCOMMAND_HELP_PROGRAMS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["npm", new Set([
    "audit", "bin", "cache", "ci", "config", "dedupe", "diff", "dist-tag",
    "doctor", "exec", "explain", "fund", "help", "i", "info", "init",
    "install", "link", "list", "login", "logout", "ls", "outdated", "pack",
    "pkg", "prefix", "prune", "publish", "root", "run", "search", "start",
    "test", "token", "uninstall", "update", "version", "view", "whoami",
  ])],
  ["go", new Set([
    "bug", "build", "clean", "doc", "env", "fix", "fmt", "generate", "get",
    "help", "install", "list", "mod", "run", "telemetry", "test", "tool",
    "version", "vet", "work",
  ])],
  ["gh", new Set([
    "alias", "api", "attestation", "auth", "browse", "cache", "codespace",
    "completion", "config", "extension", "gist", "gpg-key", "issue", "label",
    "org", "pr", "project", "release", "repo", "ruleset", "run", "search",
    "secret", "ssh-key", "status", "variable", "workflow",
  ])],
  ["glab", new Set([
    "alias", "api", "ask", "auth", "changelog", "check-update", "ci",
    "cluster", "completion", "config", "duo", "incident", "issue", "job",
    "label", "mr", "release", "repo", "schedule", "snippet", "ssh-key",
    "stack", "token", "user", "variable", "version",
  ])],
  ["docker", new Set([
    "attach", "build", "commit", "config", "container", "context", "cp",
    "create", "diff", "events", "exec", "export", "history", "image",
    "images", "import", "info", "inspect", "kill", "load", "login", "logout",
    "logs", "manifest", "network", "node", "pause", "plugin", "port", "ps",
    "pull", "push", "rename", "restart", "rm", "rmi", "run", "save", "search",
    "secret", "service", "stack", "start", "stats", "stop", "swarm", "system",
    "tag", "top", "trust", "unpause", "update", "version", "volume", "wait",
  ])],
  ["podman", new Set([
    "artifact", "attach", "build", "commit", "container", "cp", "create",
    "diff", "events", "exec", "export", "farm", "generate", "history",
    "image", "images", "import", "info", "inspect", "kill", "kube", "load",
    "login", "logout", "logs", "machine", "manifest", "network", "pause",
    "play", "pod", "port", "ps", "pull", "push", "rename", "restart", "rm",
    "rmi", "run", "save", "search", "secret", "start", "stats", "stop",
    "system", "tag", "top", "unpause", "update", "version", "volume", "wait",
  ])],
  ["kubectl", new Set([
    "annotate", "api-resources", "api-versions", "apply", "attach", "auth",
    "autoscale", "certificate", "cluster-info", "completion", "config",
    "cordon", "cp", "create", "debug", "delete", "describe", "diff", "drain",
    "edit", "events", "exec", "explain", "expose", "get", "kustomize",
    "label", "logs", "patch", "plugin", "port-forward", "proxy", "replace",
    "rollout", "run", "scale", "set", "taint", "top", "uncordon", "version",
    "wait",
  ])],
  ["helm", new Set([
    "completion", "create", "dependency", "env", "get", "history", "install",
    "lint", "list", "package", "plugin", "pull", "push", "registry", "repo",
    "rollback", "search", "show", "status", "template", "test", "uninstall",
    "upgrade", "verify", "version",
  ])],
  ["terraform", new Set([
    "apply", "console", "destroy", "fmt", "force-unlock", "get", "graph",
    "import", "init", "login", "logout", "metadata", "output", "plan",
    "providers", "refresh", "show", "state", "taint", "test", "untaint",
    "validate", "version", "workspace",
  ])],
  ["aws", new Set([
    "apigateway", "apigatewayv2", "bedrock", "cloudformation", "cloudfront",
    "cloudwatch", "codebuild", "codepipeline", "configure", "dynamodb", "ec2",
    "ecr", "ecs", "eks", "events", "iam", "kms", "lambda", "logs",
    "organizations", "rds", "route53", "s3", "s3api", "sagemaker",
    "secretsmanager", "sns", "sqs", "ssm", "sso", "stepfunctions", "sts",
  ])],
  ["gcloud", new Set([
    "artifacts", "auth", "billing", "builds", "components", "compute",
    "config", "container", "dns", "functions", "iam", "info", "init", "kms",
    "logging", "monitoring", "organizations", "projects", "pubsub", "run",
    "secrets", "services", "sql", "storage", "topic", "version",
  ])],
  ["az", new Set([
    "account", "acr", "ad", "aks", "appconfig", "appservice", "bicep",
    "cloud", "config", "configure", "container", "cosmosdb", "deployment",
    "disk", "extension", "feature", "functionapp", "group", "identity",
    "keyvault", "login", "logout", "monitor", "network", "policy", "postgres",
    "provider", "redis", "resource", "role", "servicebus", "sql", "storage",
    "tag", "upgrade", "version", "vm", "webapp",
  ])],
  ["brew", new Set([
    "autoremove", "cleanup", "commands", "completions", "config", "create",
    "deps", "desc", "doctor", "edit", "fetch", "gist-logs", "help", "home",
    "info", "install", "leaves", "link", "list", "log", "migrate", "missing",
    "outdated", "pin", "postinstall", "readall", "reinstall", "search",
    "shellenv", "tap", "tap-info", "uninstall", "unlink", "unpin", "untap",
    "update", "upgrade", "uses",
  ])],
  ["apt", new Set([
    "autopurge", "autoremove", "depends", "edit-sources", "full-upgrade",
    "install", "list", "policy", "purge", "rdepends", "reinstall", "remove",
    "satisfy", "search", "show", "update", "upgrade",
  ])],
  ["apt-get", new Set([
    "autoclean", "autopurge", "autoremove", "build-dep", "changelog", "check",
    "clean", "dist-upgrade", "download", "dselect-upgrade", "indextargets",
    "install", "purge", "reinstall", "remove", "source", "update", "upgrade",
  ])],
  ["pip", PIP_HELP_SUBCOMMANDS],
  ["pip3", PIP_HELP_SUBCOMMANDS],
  ["uv", new Set([
    "add", "auth", "build", "cache", "export", "help", "init", "lock", "pip",
    "publish", "python", "remove", "run", "self", "sync", "tool", "tree",
    "venv", "version",
  ])],
]);

/**
 * Programs that are never exempted on bare `--help`/`-h`/`--version`, short
 * version flags, or subcommand help:
 * - privilege/execution wrappers and shell builtins;
 * - shells (`sh`, `bash`, `zsh`, `fish`), where `-h` is a shell option
 *   (`hashall`/`HIST_IGNORE_DUPS`) that starts a shell and executes stdin;
 * - tools whose help or version loads repo-controlled config, plugins, or
 *   binaries (`pytest` loads `conftest.py`; `mvn` reads `.mvn/jvm.config`;
 *   `gradle` reads `gradle.properties`/init scripts; `pnpm` Corepack shim reads
 *   `.corepack.env` and `package.json` `packageManager` and downloads/runs that
 *   pnpm; `yarn` runs `.yarnrc.yml` `yarnPath`; `cargo`/`rustc` dispatch
 *   `rust-toolchain.toml` `path` toolchains; `poetry` 2 `requires-plugins` can
 *   install plugins; BSD `make` parses `Makefile` on `--help`/`--version`;
 *   `prettier` v2 autoloads `node_modules/prettier-plugin-*` on `--help`;
 *   global `jest` CLI hands off to repo `node_modules/jest-cli` via
 *   `import-local`).
 */
const NO_HELP_EXEMPT_PROGRAMS: ReadonlySet<string> = new Set([
  "sudo", "doas", "su", "xargs", "nohup", "timeout", "chroot",
  "exec", "eval", "unset", "unalias", "umask", "ulimit",
  "shopt", "builtin", "export", "alias", "trap", "declare", "readonly",
  "sh", "bash", "zsh", "fish",
  "pytest", "mvn", "gradle", "pnpm", "yarn", "cargo", "rustc", "poetry", "make", "prettier", "jest",
]);

/** Characters that end an unquoted shell word, so a heredoc delimiter stops there. */
const SHELL_WORD_BREAK = /[\s;&|()<>]/;

/** Characters that trigger shell expansion inside an unquoted heredoc body. */
const UNQUOTED_HEREDOC_EXPANSION = /\$\(|`|\$\{/;

/**
 * Decode one ANSI-C (`$'...'`) backslash escape starting at `index` (the `\`).
 * Returns null if the escape is incomplete, unrecognised, or yields `\n`, `\r`,
 * or NUL (which cannot safely match a single heredoc terminator line).
 */
function decodeAnsiCEscape(text: string, index: number): { value: string; nextIndex: number } | null {
  const esc = text[index + 1];
  if (esc === undefined) return null;
  switch (esc) {
    case "a": return { value: "\x07", nextIndex: index + 2 };
    case "b": return { value: "\b", nextIndex: index + 2 };
    case "e":
    case "E": return { value: "\x1b", nextIndex: index + 2 };
    case "f": return { value: "\f", nextIndex: index + 2 };
    case "t": return { value: "\t", nextIndex: index + 2 };
    case "v": return { value: "\v", nextIndex: index + 2 };
    case "\\": return { value: "\\", nextIndex: index + 2 };
    case "'": return { value: "'", nextIndex: index + 2 };
    case '"': return { value: '"', nextIndex: index + 2 };
    case "?": return { value: "?", nextIndex: index + 2 };
    case "n":
    case "r":
      return null;
    case "x": {
      const hex = /^[0-9a-fA-F]{1,2}/.exec(text.slice(index + 2))?.[0];
      if (!hex) return null;
      const code = Number.parseInt(hex, 16);
      if (code === 0 || code === 10 || code === 13) return null;
      return { value: String.fromCharCode(code), nextIndex: index + 2 + hex.length };
    }
    case "u":
    case "U": {
      const maxLen = esc === "u" ? 4 : 8;
      const hex = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(text.slice(index + 2))?.[0];
      if (!hex) return null;
      const code = Number.parseInt(hex, 16);
      if (code === 0 || code === 10 || code === 13 || code > 0x10ffff) return null;
      return { value: String.fromCodePoint(code), nextIndex: index + 2 + hex.length };
    }
    default: {
      if (esc >= "0" && esc <= "7") {
        const oct = /^[0-7]{1,3}/.exec(text.slice(index + 1))?.[0]!;
        const code = Number.parseInt(oct, 8) & 0xff;
        if (code === 0 || code === 10 || code === 13) return null;
        return { value: String.fromCharCode(code), nextIndex: index + 1 + oct.length };
      }
      return null;
    }
  }
}

/**
 * Read the heredoc delimiter word at `start`, skipping the whitespace between
 * `<<` and the word. The word is read the way the shell reads it — `'...'`,
 * `"..."`, ANSI-C `$'...'`, locale `$"..."`, and backslash escapes are unquoted
 * because the terminator line is compared against the unquoted text. `quoted`
 * is true when any quoting or backslash appeared in the delimiter (so the shell
 * treats the heredoc body as literal text without expansions). Returns null
 * when the delimiter is empty, unterminated, or contains an escape form we
 * cannot bound confidently (fail closed).
 */
function readHeredocDelimiter(
  text: string,
  start: number,
): { delimiter: string; end: number; quoted: boolean } | null {
  let index = start;
  while (index < text.length && (text[index] === " " || text[index] === "\t")) index += 1;
  let delimiter = "";
  let quote: QuoteState = "";
  let sawChar = false;
  let quoted = false;
  while (index < text.length) {
    const char = text[index]!;
    if (quote === "ansi") {
      if (char === "\\") {
        const decoded = decodeAnsiCEscape(text, index);
        if (decoded === null) return null;
        delimiter += decoded.value;
        sawChar = true;
        index = decoded.nextIndex;
        continue;
      }
      if (char === "'") {
        quote = "";
        index += 1;
        continue;
      }
      if (char === "\n" || char === "\r") return null;
      delimiter += char;
      sawChar = true;
      index += 1;
      continue;
    }
    if (quote !== "") {
      if (char === "\\" && quote === '"') {
        const next = text[index + 1];
        if (next === undefined || next === "\n" || next === "\r") return null;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          delimiter += next;
        } else {
          delimiter += `\\${next}`;
        }
        sawChar = true;
        quoted = true;
        index += 2;
        continue;
      }
      if (char === quote) {
        quote = "";
        index += 1;
        continue;
      }
      if (char === "\n" || char === "\r") return null;
      delimiter += char;
      sawChar = true;
      index += 1;
      continue;
    }
    if (char === "\\") {
      const next = text[index + 1];
      if (next === undefined || next === "\n" || next === "\r") return null;
      delimiter += next;
      sawChar = true;
      quoted = true;
      index += 2;
      continue;
    }
    if (char === "$" && (text[index + 1] === "'" || text[index + 1] === '"')) {
      quote = text[index + 1] === "'" ? "ansi" : '"';
      quoted = true;
      index += 2;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
      index += 1;
      continue;
    }
    if (SHELL_WORD_BREAK.test(char)) break;
    delimiter += char;
    sawChar = true;
    index += 1;
  }
  if (quote !== "" || !sawChar) return null;
  return { delimiter, end: index, quoted };
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
}

/**
 * Remove heredoc bodies in a single linear pass before the line is split into
 * commands. Quoted-delimiter heredocs (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) are
 * literal data and stripped unconditionally. Unquoted-delimiter heredocs
 * (`<<EOF`, `<<-EOF`) undergo shell expansion, so their body is scanned for
 * `$(`, backticks and `${` forms; any match fails closed (returns null).
 *
 * Only the operator and the body lines are removed: the rest of the command
 * line stays, so `cat <<EOF; rm x` still shows the `rm x` after it. A heredoc
 * with a malformed delimiter or missing terminator returns null (fail closed).
 */
function stripHeredocBodies(text: string): string | null {
  if (!text.includes("<<")) return text;
  const chunks: string[] = [];
  const pending: PendingHeredoc[] = [];
  let copyStart = 0;
  let quote: QuoteState = "";

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;

    if (quote === "" && char === "\n" && pending.length > 0) {
      chunks.push(text.slice(copyStart, index));
      let pos = index + 1;
      for (let h = 0; h < pending.length; h += 1) {
        const hd = pending[h]!;
        let lineStart = pos;
        let found = false;
        while (lineStart <= text.length) {
          const nextBreak = text.indexOf("\n", lineStart);
          const end = nextBreak === -1 ? text.length : nextBreak;
          let line = text.slice(lineStart, end);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          const candidate = hd.stripTabs ? line.replace(/^\t+/, "") : line;
          if (candidate === hd.delimiter) {
            found = true;
            if (h + 1 < pending.length) {
              if (nextBreak === -1) return null;
              pos = nextBreak + 1;
            } else {
              pos = end;
            }
            break;
          }
          if (!hd.quoted && UNQUOTED_HEREDOC_EXPANSION.test(line)) {
            return null;
          }
          if (nextBreak === -1) break;
          lineStart = nextBreak + 1;
        }
        if (!found) return null;
      }
      pending.length = 0;
      copyStart = pos;
      index = pos - 1;
      continue;
    }

    if (quote !== "") {
      if (char === "\\" && quote !== "'") {
        index += 1;
        continue;
      }
      if (char === quote || (quote === "ansi" && char === "'")) {
        quote = "";
      }
      continue;
    }

    if (char === "\\") {
      index += 1;
      continue;
    }

    if (char === "$" && (text[index + 1] === "'" || text[index + 1] === '"')) {
      quote = text[index + 1] === "'" ? "ansi" : '"';
      index += 1;
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }

    // Outside quotes, `#` starts a comment to end of line; skip its body so
    // `<<` in a comment does not open a heredoc, while leaving `\n` to close
    // any heredocs already opened earlier on the same line.
    if (char === "#") {
      const previous = text[index - 1];
      if (previous === undefined || /[\s;&|(]/.test(previous)) {
        const nl = text.indexOf("\n", index);
        if (nl === -1) break;
        index = nl - 1;
        continue;
      }
    }

    if (char === "<" && text[index + 1] === "<") {
      // `<<<` is a here-string on the same line, not a heredoc.
      if (text[index + 2] === "<") {
        index += 2;
        continue;
      }
      const stripTabs = text[index + 2] === "-";
      const word = readHeredocDelimiter(text, index + (stripTabs ? 3 : 2));
      if (word === null) return null;
      chunks.push(text.slice(copyStart, index));
      copyStart = word.end;
      pending.push({ delimiter: word.delimiter, stripTabs, quoted: word.quoted });
      index = word.end - 1;
    }
  }

  if (pending.length > 0) return null;
  chunks.push(text.slice(copyStart));
  return chunks.length === 1 ? chunks[0]! : chunks.join("");
}

/**
 * Remove an unquoted `#` comment: a `#` that begins a word, outside quotes. The
 * line break that ends it stays, so the next line is still judged.
 */
function stripShellComments(text: string): string {
  if (!text.includes("#")) return text;
  const chunks: string[] = [];
  let copyStart = 0;
  let quote: QuoteState = "";

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote !== "") {
      if (char === "\\" && quote !== "'") {
        index += 1;
        continue;
      }
      if (char === quote || (quote === "ansi" && char === "'")) {
        quote = "";
      }
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === "$" && (text[index + 1] === "'" || text[index + 1] === '"')) {
      quote = text[index + 1] === "'" ? "ansi" : '"';
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "#") {
      const previous = text[index - 1];
      if (previous === undefined || /[\s;&|(]/.test(previous)) {
        chunks.push(text.slice(copyStart, index));
        const nl = text.indexOf("\n", index);
        if (nl === -1) return chunks.join("");
        copyStart = nl;
        index = nl - 1;
      }
    }
  }
  chunks.push(text.slice(copyStart));
  return chunks.length === 1 ? chunks[0]! : chunks.join("");
}

/** A literal discard to `/dev/null`: `>`, `>>`, `1>`, `2>`, `N>`, `N>>`, `&>`, `&>>`. */
const NULL_DISCARD = /(?:\d*|&)>>?[ \t]*\/dev\/null(?=$|[\s;|&>])/y;
/** A literal discard without a leading fd digit, allowed directly after a word (`ls>/dev/null`, `ls&>/dev/null`). */
const NULL_DISCARD_ATTACHED = /&?>>?[ \t]*\/dev\/null(?=$|[\s;|&>])/y;
/** An fd duplication such as `2>&1` or `>&2`. */
const FD_DUP = /\d*>&\d+(?=$|[\s;|&])/y;

/**
 * Remove only unquoted, literal `/dev/null` discards (stdout, stderr or both),
 * never quoted data or a redirect to a real path. With `dups`, fd duplications
 * such as `2>&1` go too.
 */
function stripStderrDiscard(command: string, dups = false): string {
  if (!dups && !command.includes("/dev/null")) return command;
  let result = "";
  let start = 0;
  let boundary = true;
  walkShell(command, (char, quote, escaped, delimiter, index) => {
    if (index >= start && quote === "" && !escaped && !delimiter) {
      let match: RegExpExecArray | null = null;
      if (boundary && (char === ">" || char === "&" || (char >= "0" && char <= "9"))) {
        NULL_DISCARD.lastIndex = index;
        match = NULL_DISCARD.exec(command);
        if (match === null && dups) {
          FD_DUP.lastIndex = index;
          match = FD_DUP.exec(command);
        }
      } else if (!boundary && (char === ">" || char === "&")) {
        const prev = command[index - 1];
        if (prev !== undefined && !/[\s0-9'"<>\\]/.test(prev)) {
          NULL_DISCARD_ATTACHED.lastIndex = index;
          match = NULL_DISCARD_ATTACHED.exec(command);
        }
      }
      if (match !== null) {
        result += command.slice(start, index);
        start = index + match[0].length;
      }
    }
    boundary = quote === "" && !escaped && !delimiter &&
      (char === " " || char === "\t" || char === "\r" || char === "\n" || isCommandSeparator(command, index));
  });
  return start === 0 ? command : result + command.slice(start);
}

/** Maximum nested `env` / `env -S` unwrapping depth before failing closed as work. */
const MAX_ENV_DEPTH = 32;

/**
 * True when every command in a shell line only reads. Output redirects count
 * as work except a literal discard to `/dev/null` (`>`, `>>`, `1>`, `2>`, `&>`,
 * `&>>`) and fd duplication or closing such as `2>&1`, `1>&2`, `>&2`, `2>&-`.
 * Never throws: excessive nesting or internal errors fail closed (work).
 */
export function isReadOnlyCommand(command: string): boolean {
  if (typeof command !== "string") return false;
  try {
    return isReadOnlyCommandInternal(command, 0);
  } catch {
    return false;
  }
}

function isReadOnlyCommandInternal(command: string, depth: number): boolean {
  if (depth > MAX_ENV_DEPTH) return false;
  const trimmed = command.trim();
  if (trimmed === "") return true;
  const withoutHeredocs = stripHeredocBodies(trimmed);
  if (withoutHeredocs === null) return false;
  const { unquoted, live, segments } = scanCommandLine(stripStderrDiscard(stripShellComments(withoutHeredocs)));
  // A redirect writes, whatever the program is. Only unquoted text counts:
  // `echo 'a > b'` writes nothing. `>&` / `N>&` is only safe as an fd dup or
  // close (`2>&1`, `1>&2`, `>&2`, `2>&-`); `>&word` writes a file.
  if (/>(?!&(?:\d+|-)(?=$|[\s;|&]))/.test(unquoted)) return false;
  if (/\btee\b/.test(unquoted)) return false;
  // `$(...)` and backticks run inside double quotes as well, so they are looked
  // for in every character the shell expands; `<( )`/`>( )` and `( )` are
  // word-level syntax, so `echo "<(x)"` stays a plain argument.
  if (/\$\(|`/.test(live)) return false;
  if (/[<(]\(/.test(unquoted)) return false;

  return segments.every((segment) => isReadOnlySegment(segment.trim(), depth));
}

/** Options whose next word is a literal pattern/format, not a find action. */
const FIND_PATTERN_OPTIONS: ReadonlySet<string> = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename",
  "-lname", "-ilname", "-regex", "-iregex", "-printf",
]);

/**
 * True when one command in a line only reads.
 *
 * The rule, in order. The program must be one this file models — an allowlisted
 * read-only program, or `git`, `bb` or `env` — because an unmodelled program is
 * work whatever its arguments: `--help` does not launder `rm -rf x --help`, an
 * unknown tool, or a wrapper. Then the program must carry no flag the table
 * records as a write or a runner, and only then may a read flag such as
 * `--help`/`--version` speak for the call. Arguments are read with their quotes
 * removed, because the shell removes them too: `find . '-delete'` deletes.
 *
 * Anything this does not fully model is work, not a read: the fallthrough for
 * an unknown program, the `MUTATING_PROGRAM_FLAGS` table for a known one, and
 * the whole-line checks for redirects, `tee` and substitution. The cost is a
 * nudge on a read the table has no entry for; the alternative is a write that
 * the watchdog exists to catch.
 */
interface TokenChunk {
  tokens: readonly string[];
  index: number;
}

/**
 * Stack-backed token stream so unwrapping nested `env` and `env -S` calls
 * never copies the remaining token array or re-joins it into a string.
 */
class TokenStream {
  private readonly chunks: TokenChunk[];

  constructor(tokens: readonly string[]) {
    this.chunks = tokens.length > 0 ? [{ tokens, index: 0 }] : [];
  }

  private advanceEmpty(): void {
    while (this.chunks.length > 0) {
      const top = this.chunks[this.chunks.length - 1]!;
      while (top.index < top.tokens.length && FD_REDIRECT.test(top.tokens[top.index]!)) {
        top.index += 1;
      }
      if (top.index < top.tokens.length) return;
      this.chunks.pop();
    }
  }

  peek(): string | undefined {
    this.advanceEmpty();
    if (this.chunks.length === 0) return undefined;
    const top = this.chunks[this.chunks.length - 1]!;
    return top.tokens[top.index];
  }

  next(): string | undefined {
    this.advanceEmpty();
    if (this.chunks.length === 0) return undefined;
    const top = this.chunks[this.chunks.length - 1]!;
    const token = top.tokens[top.index];
    top.index += 1;
    return token;
  }

  pushFront(tokens: readonly string[]): void {
    if (tokens.length > 0) this.chunks.push({ tokens, index: 0 });
  }

  drainRemaining(): string[] {
    const out: string[] = [];
    for (;;) {
      const token = this.next();
      if (token === undefined) break;
      out.push(token);
    }
    return out;
  }
}

interface EnvUnwrapState {
  depth: number;
  splitChars: number;
  maxSplitChars: number;
}

/**
 * Tokenize one `env -S` / `--split-string` argument in a single linear pass.
 * Returns null (fail closed) on unclosed quotes, trailing backslash, live
 * command substitution (`$(` or backtick), or unquoted shell control/redirect
 * characters (`>`, `<`, `;`, `|`, `&`, `(`, `)`, `#`, newline).
 */
function splitEnvString(arg: string): string[] | null {
  const words: string[] = [];
  let chunks: string[] = [];
  let runStart = -1;
  let started = false;
  let quote: QuoteState = "";

  const flushRun = (end: number) => {
    if (runStart !== -1) {
      chunks.push(arg.slice(runStart, end));
      runStart = -1;
    }
  };
  const flushWord = () => {
    if (started) {
      words.push(chunks.length === 0 ? "" : chunks.length === 1 ? chunks[0]! : chunks.join(""));
      chunks = [];
      started = false;
    }
  };

  for (let index = 0; index < arg.length; index += 1) {
    const char = arg[index]!;
    if (quote !== "") {
      if (char === "\\" && quote !== "'") {
        flushRun(index);
        if (index + 1 >= arg.length) return null;
        runStart = index + 1;
        started = true;
        index += 1;
        continue;
      }
      if (quote === '"' && (char === "`" || (char === "$" && arg[index + 1] === "("))) {
        return null;
      }
      if (char === quote || (quote === "ansi" && char === "'")) {
        flushRun(index);
        started = true;
        quote = "";
        continue;
      }
      if (runStart === -1) runStart = index;
      started = true;
      continue;
    }
    if (char === "\\") {
      flushRun(index);
      if (index + 1 >= arg.length) return null;
      runStart = index + 1;
      started = true;
      index += 1;
      continue;
    }
    if (char === "$" && (arg[index + 1] === "'" || arg[index + 1] === '"')) {
      flushRun(index);
      quote = arg[index + 1] === "'" ? "ansi" : '"';
      started = true;
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      flushRun(index);
      quote = char;
      started = true;
      continue;
    }
    if (char === " " || char === "\t") {
      flushRun(index);
      flushWord();
      continue;
    }
    if (
      char === "`" ||
      (char === "$" && arg[index + 1] === "(") ||
      char === ">" ||
      char === "<" ||
      char === ";" ||
      char === "|" ||
      char === "&" ||
      char === "(" ||
      char === ")" ||
      char === "#" ||
      char === "\n" ||
      char === "\r"
    ) {
      return null;
    }
    if (runStart === -1) runStart = index;
    started = true;
  }
  if (quote !== "") return null;
  flushRun(arg.length);
  flushWord();
  return words;
}

function isReadOnlySegment(segment: string, depth = 0): boolean {
  if (depth > MAX_ENV_DEPTH) return false;
  if (segment === "") return true;
  const stream = new TokenStream(shellWords(segment));
  const envState: EnvUnwrapState = {
    depth,
    splitChars: 0,
    maxSplitChars: Math.max(65_536, segment.length * 2),
  };

  for (;;) {
    if (envState.depth > MAX_ENV_DEPTH) return false;
    let token = stream.peek();
    while (token !== undefined && ENV_ASSIGNMENT.test(token)) {
      // An assignment that names a program another command will run is a wrapper
      // in disguise: `PATH=/tmp ls` runs a different `ls`.
      if (isCommandEnvVariable(token.slice(0, token.indexOf("=")))) return false;
      stream.next();
      token = stream.peek();
    }
    const program = stream.next();
    if (program === undefined) return true;
    const name = trustedProgramName(program);
    if (name === null) return false;
    if (name === "env") {
      envState.depth += 1;
      if (envState.depth > MAX_ENV_DEPTH) return false;
      const unwrapped = unwrapEnvArgs(stream, envState);
      if (unwrapped.kind === "done") return unwrapped.readOnly;
      continue;
    }
    const args = stream.drainRemaining();
    if (name === "git") {
      // A global option that names a program to run is work, whatever the
      // subcommand reads: `git -c core.pager='touch /tmp/pwned' log` runs it.
      if (gitRunsAProgram(args)) return false;
      if (isReadOnlyGitSegment(args)) return true;
      // For non-read-only subcommands, only a standalone help/version flag
      // directly following the subcommand is safe (`git commit --help`, not
      // `git commit -m --help` or `git config --global user.email x --help`).
      const { args: subArgs } = gitSubcommandAndArgs(args);
      return subArgs.length === 1 && isHelpOrVersionToken(subArgs[0]!);
    }
    // `bb plugin new --help` reports, `bb plugin install ./x --tag-prefix --help` does not.
    if (name === "bb") return isReadOnlyBbSegment(args) || hasStandaloneHelpOrVersion(args);
    if (!READ_ONLY_PROGRAMS.has(name)) {
      if (!PLAUSIBLE_PROGRAMS.has(name) || NO_HELP_EXEMPT_PROGRAMS.has(name)) return false;
      if (args.length === 1 && (isHelpOrVersionToken(args[0]!) || SHORT_VERSION_FLAGS.get(name) === args[0])) {
        return true;
      }
      const allowedSubcommands = SUBCOMMAND_HELP_PROGRAMS.get(name);
      if (
        allowedSubcommands !== undefined &&
        args.length === 2 &&
        allowedSubcommands.has(args[0]!) &&
        isHelpToken(args[1]!)
      ) {
        return true;
      }
      return false;
    }
    if (name === "uniq" && !isUniqReadOnly(args)) return false;
    const mutating = MUTATING_PROGRAM_FLAGS[name];
    if (name === "find" && mutating !== undefined) {
      for (let findIndex = 0; findIndex < args.length; findIndex += 1) {
        const arg = args[findIndex]!;
        if (mutating(arg)) return false;
        if (FIND_PATTERN_OPTIONS.has(arg.replace(/^--/, "-"))) findIndex += 1;
      }
      return true;
    }
    return mutating === undefined || !args.some((arg) => mutating(arg));
  }
}

/**
 * `uniq [OPTION]... [INPUT [OUTPUT]]` writes its second file operand, so it
 * reads only with at most one. `-f`/`-s`/`-w` (and their long forms) take a
 * value, which is not an operand.
 */
function isUniqReadOnly(args: readonly string[]): boolean {
  let operands = 0;
  let afterDashes = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!afterDashes && arg === "--") { afterDashes = true; continue; }
    if (!afterDashes && arg.startsWith("-") && arg !== "-") {
      if (/^(?:-[fsw]|--skip-fields|--skip-chars|--check-chars)$/.test(arg)) index += 1;
      continue;
    }
    operands += 1;
  }
  return operands <= 1;
}

/**
 * Parse `env`'s flags and variable assignments in-place on `stream` so nested
 * `env` and `env -S` calls run in linear time without copying or re-joining the
 * remaining arguments.
 *
 * `-u`/`--unset` and `-C`/`--chdir` take a value (attached or separate), so
 * their operand is not mistaken for the program. `-S`/`--split-string` (whether
 * separate, `=`, attached like `-S'rm x'`, or clustered like `-iS'rm x'`)
 * splits only its own argument and pushes the resulting tokens onto the front
 * of `stream` under the shared depth and character caps. `-P` (altpath) and any
 * unmodelled option fail closed as work.
 */
function unwrapEnvArgs(
  stream: TokenStream,
  state: EnvUnwrapState,
): { kind: "done"; readOnly: boolean } | { kind: "continue" } {
  const pushSplitArg = (splitArg: string): boolean => {
    state.depth += 1;
    if (state.depth > MAX_ENV_DEPTH) return false;
    state.splitChars += splitArg.length;
    if (state.splitChars > state.maxSplitChars) return false;
    const splitTokens = splitEnvString(splitArg);
    if (splitTokens === null) return false;
    stream.pushFront(splitTokens);
    return true;
  };

  for (;;) {
    const peeked = stream.peek();
    if (peeked === undefined) return { kind: "done", readOnly: true };
    if (peeked === "--") {
      stream.next();
      const next = stream.peek();
      if (next === undefined) return { kind: "done", readOnly: true };
      if (ENV_ASSIGNMENT.test(next)) return { kind: "done", readOnly: false };
      return { kind: "continue" };
    }
    if (ENV_ASSIGNMENT.test(peeked)) {
      // Same rule as a bare prefix assignment: `env PATH=/tmp ls` runs another `ls`.
      if (isCommandEnvVariable(peeked.slice(0, peeked.indexOf("=")))) {
        return { kind: "done", readOnly: false };
      }
      stream.next();
      continue;
    }
    if (!peeked.startsWith("-")) return { kind: "continue" };
    const token = stream.next()!;
    if (token === "-") continue;
    if (token.startsWith("--")) {
      if (
        token === "--ignore-environment" ||
        token === "--null" ||
        token === "--debug" ||
        token === "--help" ||
        token === "--version"
      ) {
        continue;
      }
      if (token === "--unset" || token === "--chdir") {
        if (stream.next() === undefined) return { kind: "done", readOnly: false };
        continue;
      }
      if (token.startsWith("--unset=") || token.startsWith("--chdir=")) {
        continue;
      }
      if (token === "--split-string" || token.startsWith("--split-string=")) {
        const splitArg = token.startsWith("--split-string=")
          ? token.slice("--split-string=".length)
          : stream.next();
        if (splitArg === undefined || !pushSplitArg(splitArg)) {
          return { kind: "done", readOnly: false };
        }
        continue;
      }
      return { kind: "done", readOnly: false };
    }
    // Short option or short-flag cluster.
    for (let j = 1; j < token.length; j += 1) {
      const flag = token[j]!;
      if (flag === "i" || flag === "0" || flag === "v") {
        continue;
      }
      if (flag === "u" || flag === "C") {
        if (j + 1 >= token.length && stream.next() === undefined) {
          return { kind: "done", readOnly: false };
        }
        break;
      }
      if (flag === "S") {
        const splitArg = j + 1 < token.length ? token.slice(j + 1) : stream.next();
        if (splitArg === undefined || !pushSplitArg(splitArg)) {
          return { kind: "done", readOnly: false };
        }
        break;
      }
      // `-P` (altpath) and any other short flag fail closed as work.
      return { kind: "done", readOnly: false };
    }
  }
}

function isReadOnlyBbSegment(rest: readonly string[]): boolean {
  const area = rest[0];
  if (area === undefined) return true;
  if (area.startsWith("-")) return false;
  if (READ_ONLY_BB_SUBCOMMANDS.has(area)) return true;
  if (area === "skill" || area === "skills") {
    const verb = rest[1];
    return verb === undefined || READ_SKILL_VERBS.has(verb);
  }
  const verbs = READ_ONLY_BB_VERBS[area];
  if (verbs === undefined) return false;
  const verb = rest[1];
  if (verb === undefined || !verbs.has(verb)) return false;
  const tail = rest.slice(2);
  if (area === "orchestrator-mode") {
    switch (verb) {
      case "scope": return onlyFlags(tail, ["--global", "--json"], ["--project"]);
      case "worker":
      case "default": return onlyFlags(tail, ["--json"], []);
      case "status":
      case "violations":
      case "contract": return onlyFlags(tail, ["--json"], ["--thread", "-t"]);
      default: return false;
    }
  }
  if (area === "git") {
    switch (verb) {
      case "status": return onlyFlags(tail, ["--json"], ["--merge-base-branch"], 1);
      case "diff": return onlyFlags(tail, ["--json"], ["--target", "--merge-base-branch", "--sha"], 1);
      case "branches": return onlyFlags(tail, ["--json"], ["--query", "--limit"], 1);
      case "files": return onlyFlags(tail, ["--ignore-whitespace", "--json"], ["--target", "--merge-base-branch", "--sha"], 1);
      default: return false;
    }
  }
  if (area === "plugin" && verb === "config") {
    return !tail.some((arg) => arg === "set" || arg === "unset") && tail.every((arg) => !arg.startsWith("-") || arg === "--json");
  }
  if (area === "thread" && verb === "background-tasks") return tail[0] === "list";
  return true;
}

/** Return the trailing arguments if `segment` starts with bare or trusted-system `bb`. */
function trustedBbTail(segment: string): string | null {
  let end = 0;
  while (end < segment.length && !/\s/.test(segment[end]!)) end += 1;
  if (trustedProgramName(segment.slice(0, end)) !== "bb") return null;
  return segment.slice(end);
}

/** Only an explicit, recorded worker target makes a follow-up delegation. */
function isWorkerFollowup(segment: string, workerThreadIds: readonly string[]): boolean {
  const rest = trustedBbTail(segment);
  if (rest === null) return false;
  const match = /^\s+thread\s+(?:tell|message)\s+(?:'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)"|([A-Za-z0-9_-]+))(?=\s|$)/.exec(rest);
  const target = match?.[1] ?? match?.[2] ?? match?.[3];
  return target !== undefined && workerThreadIds.includes(target);
}

/** End of a quoted, non-expanding heredoc; null for unsupported/unfinished input. */
function literalHeredocEnd(command: string, offset: number): number | null {
  const header = /^<<(-?)(?:'([A-Za-z0-9_-]+)'|"([A-Za-z0-9_-]+)")[ \t]*\r?\n/.exec(command.slice(offset));
  if (header === null) return null;
  const delimiter = header[2] ?? header[3]!;
  const stripTabs = header[1] === "-";
  let start = offset + header[0].length;
  while (start <= command.length) {
    const newline = command.indexOf("\n", start);
    const end = newline === -1 ? command.length : newline;
    let line = command.slice(start, end).replace(/\r$/, "");
    if (stripTabs) line = line.replace(/^\t+/, "");
    if (line === delimiter) return end;
    if (newline === -1) break;
    start = newline + 1;
  }
  return null;
}

/** CLI delegation is permitted even in sessions without the native tool. */
function isDelegationCommand(
  command: string,
  allowReadCommands: boolean,
  workerThreadIds: readonly string[],
): boolean {
  // Fast reject: every permitted delegation command invokes `bb`.
  if (!command.includes("bb")) return false;
  // `/dev/null` discards and fd dups (`2>&1`) are output plumbing, not a redirect to a file.
  command = stripStderrDiscard(command, true);
  // Ordinary shell quoting only; quoted heredoc bodies are literal message data.
  const delegates = (part: string) => {
    const rest = trustedBbTail(part);
    return (
      (rest !== null && /^\s+orchestrator-mode\s+delegate(?:\s|$)/.test(rest)) ||
      isWorkerFollowup(part, workerThreadIds)
    );
  };
  const segments: string[] = [];
  // The separator that precedes each segment, so `| tail -N` can be tied to a delegation.
  const separators: string[] = [""];
  let segment = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (escaped) {
      segment += char;
      escaped = false;
    } else if (quote === "'") {
      segment += char;
      if (char === "'") quote = null;
    } else if (char === "\\") {
      segment += char;
      escaped = true;
    } else if (char === "`" || (char === "$" && (
      command[index + 1] === "(" ||
      (quote === null && (command[index + 1] === "'" || command[index + 1] === '"'))
    ))) {
      return false;
    } else if (quote === '"') {
      segment += char;
      if (char === '"') quote = null;
    } else if (char === "'" || char === '"') {
      segment += char;
      quote = char;
    } else if (char === "<" && command[index + 1] === "<") {
      if (!isWorkerFollowup(segment.trim(), workerThreadIds)) return false;
      const end = literalHeredocEnd(command, index);
      if (end === null) return false;
      segments.push(segment.trim());
      separators.push("");
      segment = "";
      index = end;
    } else if (/[<>()]/.test(char)) {
      return false;
    } else if (char === "&" && command[index + 1] !== "&") {
      return false;
    } else if (/[;|&\n\r]/.test(char)) {
      segments.push(segment.trim());
      segment = "";
      const doubled = (char === "&" || char === "|") && command[index + 1] === char;
      separators.push(char === "|" && !doubled ? "|" : char);
      if (doubled) index += 1;
    } else {
      segment += char;
    }
  }
  if (quote !== null || escaped) return false;
  segments.push(segment.trim());
  return segments.some(delegates) && segments.every((part, position) =>
    part === "" ||
    delegates(part) ||
    // `bb … delegate … 2>&1 | tail -20`: trimming a delegation's output is not work.
    (separators[position] === "|" &&
      delegates(segments[position - 1] ?? "") &&
      /^(?:head|tail)\s+-(?:n\s*)?\d+$/.test(part)) ||
    (allowReadCommands && isReadOnlyCommand(part)),
  );
}

/**
 * Classify one timeline row. Returns a violation when the row is the
 * orchestrator doing the work itself, or null when it is allowed.
 */
export function classifyRow(
  row: WorkRowLike & { id: string; turnId?: string | null },
  options: Partial<ClassifierOptions> = {},
): Violation | null {
  const { allowReadCommands, workerThreadIds = [], subagents = "read-only", providerId } = {
    ...DEFAULT_CLASSIFIER_OPTIONS,
    ...options,
  };
  if (row.kind !== "work") return null;
  const workKind = row.workKind ?? "";
  const turnId = row.turnId ?? null;
  const base = {
    id: row.id,
    turnId,
    workKind,
    detectedAt: Date.now(),
  };

  // Older OMP/ACP versions erase the tool identity altogether. Such a row
  // cannot establish either a subagent exemption or its capabilities. Keep
  // task-shaped opaque calls conservative, including under `all`, without
  // claiming they launched anything or exempting unrelated named tools.
  if (providerId === "acp-omp" && workKind === "tool" && row.toolName === "other" &&
      Array.isArray(row.toolArgs?.tasks) && row.toolArgs.tasks.length > 0) {
    return { ...base, detail: "used an unidentified OMP tool with task arguments; cannot verify its effects" };
  }

  // Subagent rows are decided first: a provider's native delegation row wears
  // the `delegation` work kind, and a generic tool row's name says nothing about
  // what the orchestrator started with it.
  const started = subagentsOf(row, providerId);
  if (started !== null) {
    // BB exposes neither the resolved definition/capabilities at launch nor a
    // definition revision. Names can be overridden; context snapshots are
    // cached telemetry. Until launch-bound proof exists, read-only cannot
    // safely exempt even a familiar reading role. `all` is an explicit opt-in.
    const offending = subagents === "all" ? [] : started;
    if (offending.length === 0) return null;
    return {
      ...base,
      detail: `started subagent \`${offending.join("`, `")}\` itself`,
    };
  }

  if (ALWAYS_ALLOWED.has(workKind)) return null;

  if (workKind === "file-change") {
    const path = row.change?.path ?? "a file";
    return { ...base, detail: `changed ${path} itself` };
  }

  if (workKind === "image-generation") {
    return { ...base, detail: "generated an image itself" };
  }

  if (workKind === "command") {
    // A malformed row must not throw out of the scan loop: a non-string command reads as no command at all.
    const command = typeof row.command === "string" ? row.command.trim() : "";
    if (isDelegationCommand(command, allowReadCommands, workerThreadIds)) return null;
    if (allowReadCommands && command !== "" && isReadOnlyCommand(command)) {
      return null;
    }
    // Some providers render a plugin tool call as a command row whose text is
    // the call's title. That is not the orchestrator running anything, and
    // flagging it tells the orchestrator off for using the tools this plugin
    // gave it, which is the fastest way for a watchdog to lose its authority.
    if (command !== "" && looksLikeTitleRow(command)) {
      return null;
    }
    const shown = command.length > 80 ? `${command.slice(0, 77)}...` : command;
    return {
      ...base,
      detail: shown === "" ? "ran a shell command itself" : `ran \`${shown}\``,
    };
  }

  if (!ALWAYS_WORK.has(workKind)) {
    // A generic tool row: the provider's own vocabulary. Judge it by name.
    const toolName = row.toolName ?? null;
    if (toolName === null) return null;
    if (!MUTATING_TOOL_PATTERN.test(toolName)) return null;
    return { ...base, detail: `called \`${toolName}\` itself` };
  }

  return { ...base, detail: `did the work itself (${workKind})` };
}

// ---------------------------------------------------------------------------
// The contract the agent is handed
// ---------------------------------------------------------------------------

/**
 * The three contract shapes. Each changes what a session does with its own hands:
 * `standard` delegates and checks a unit only when a report cannot settle it,
 * `review-heavy` puts an independent check unit in front of every unit, and
 * `delegate-only` hands the reading over too and runs no shell commands at all.
 */
export const CONTRACT_PRESETS = ["standard", "review-heavy", "delegate-only"] as const;
export type ContractPresetId = (typeof CONTRACT_PRESETS)[number];

/**
 * One line per level, so the settings row explains every level rather than only the
 * one in force. Each opens with the preset's own name, which is the convention the
 * row relies on to emphasise it.
 */
export const CONTRACT_PRESET_DESCRIPTIONS: Record<ContractPresetId, string> = {
  standard:
    "Standard delegates the work, reviews what comes back, and checks a unit only when a report cannot settle it.",
  "review-heavy":
    "Review-heavy puts an independent check unit in front of every unit. Each one runs what the unit claims, so it roughly doubles the work in flight.",
  "delegate-only":
    "Delegate-only hands the reading over too. The orchestrator runs no shell commands, and finding things out is a unit of work.",
};

/**
 * How much appended instruction text the plugin accepts. `configure` truncates
 * the whole block at 4096 characters, and the tail is the part that explains
 * what to do when delegation is impossible, so the append is capped below the
 * worst case the contract itself reaches: the budget test measures that case
 * with an append at exactly this length, which is what keeps this number
 * honest when the contract grows.
 */
export const EXTRA_INSTRUCTION_LIMIT = 370;

/** `bb.agents.configure` truncates the dynamic instructions at this many characters. */
export const INSTRUCTION_LIMIT = 4096;

/** One reminder line, so a long file path cannot crowd out the contract it corrects. */
const REMINDER_LINE_LIMIT = 120;

interface InstructionInput {
  enforcement: EnforcementLevel;
  allowReadCommands: boolean;
  /** Extra lines a caller wants appended, e.g. recent violations. */
  reminders?: readonly string[];
  /** The worker configuration this plugin stores; absent means inherit. */
  workerConfig?: WorkerConfig;
  /** Project rules the user appended, emitted verbatim and last. */
  extra?: string;
  /** Which level of contract to emit. Defaults to `standard`. */
  preset?: ContractPresetId;
  /**
   * Whether the contract invites per-delegation model choice. `pinned` — the
   * default — says the opposite: every worker runs on the stored execution, and
   * `delegate` refuses the arguments that would move one off it.
   */
  modelPolicy?: WorkerModelPolicy;
  /**
   * Where the scope's units run. `worktree` and `mixed` add a section on what a
   * worktree leaves behind and how it lands; `shared` says nothing.
   */
  workspace?: "shared" | "worktree" | "mixed";
  /**
   * Which subagents the contract lets the orchestrator start. `read-only` — the
   * default — requires capability proof; `none` says to start none at all,
   * and `all` explicitly permits subagents within existing authority.
   */
  subagents?: OrchestratorSubagentPolicy;
}

/**
 * Display caps for fallback model summaries in {@link workerBudget}. Keeping
 * single-fallback labels and multi-fallback lists within these bounds ensures
 * `workerRetry + presetRetry` fits inside the {@link INSTRUCTION_LIMIT}
 * headroom across every contract-shape combination without clamping `extra`.
 */
const MAX_SINGLE_FALLBACK_LABEL = 40;
const MAX_FALLBACK_LIST_CHARS = 40;

function truncateModelLabel(raw: string, maxLen: number): string {
  return raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw;
}

function formatFallbackList(fallbacks: readonly WorkerExecution[]): string {
  const rawNames = fallbacks.map((fb) => fb.model ?? "the project default");
  const full = rawNames.map((name) => `\`${name}\``).join(", ");
  if (full.length <= MAX_FALLBACK_LIST_CHARS) return full;

  for (let count = rawNames.length - 1; count >= 1; count -= 1) {
    const suffix = `, +${rawNames.length - count} more`;
    const prefix = rawNames
      .slice(0, count)
      .map((name) => `\`${name}\``)
      .join(", ");
    if (prefix.length + suffix.length <= MAX_FALLBACK_LIST_CHARS) {
      return `${prefix}${suffix}`;
    }
  }

  const suffix = `, +${rawNames.length - 1} more`;
  const maxNameLen = Math.max(4, MAX_FALLBACK_LIST_CHARS - suffix.length - 2);
  return `\`${truncateModelLabel(rawNames[0]!, maxNameLen)}\`${suffix}`;
}

/**
 * One sentence naming the execution the workers get, or the fact that this
 * plugin overrides nothing. Kept next to the contract it is spliced into, and
 * deliberately short: `configure` truncates the whole block at 4096 characters.
 */
function workerBudget(config: WorkerConfig | undefined): string {
  const exec = config ?? {};
  const parts = [
    exec.model === undefined ? null : `model \`${exec.model}\``,
    exec.providerId === undefined ? null : `provider \`${exec.providerId}\``,
    exec.reasoningLevel === undefined
      ? null
      : `reasoning \`${exec.reasoningLevel}\``,
    exec.serviceTier === undefined ? null : `tier \`${exec.serviceTier}\``,
    exec.permissionMode === undefined
      ? null
      : `permission mode \`${exec.permissionMode}\``,
  ].filter((part): part is string => part !== null);
  const execution =
    parts.length === 0
      ? "Workers run on this project's own execution defaults."
      : `Workers default to ${parts.join(", ")}, set by this plugin.`;
  const fallbacks = normalizeFallbacks(exec, false);
  const rotation = modelRotationFor(exec, undefined);
  const presetFallbackCounts = WORKER_PRESETS.map(
    (name) => normalizeFallbacks(exec.presets?.[name], true).length,
  );
  const hasPresetFallback = presetFallbackCounts.some((count) => count > 0);
  const hasMultiPresetFallback = presetFallbackCounts.some((count) => count > 1);
  const hasPresetRotation = WORKER_PRESETS.some((name) => {
    const presetRotation = exec.presets?.[name]?.modelRotation;
    return (
      isOneOf(MODEL_ROTATION_MODES, presetRotation) &&
      (presetRotation !== "sequential" || presetRotation !== rotation)
    );
  });
  // The orchestrator must not re-do a failed worker's unit by hand: the
  // delegation call already retried it.
  let workerRetry = "";
  if (fallbacks.length > 0) {
    if (isPrimaryRoundRobin(rotation)) {
      workerRetry = ` Delegations rotate round-robin across ${1 + fallbacks.length} models, falling back along the ring on failure.`;
    } else if (rotation === "round-robin-fallbacks") {
      const noun = fallbacks.length === 1 ? "fallback" : "fallbacks";
      workerRetry = ` Delegations start on the primary model and rotate across ${fallbacks.length} ${noun} on failure.`;
    } else if (fallbacks.length === 1) {
      const label = truncateModelLabel(
        fallbacks[0]!.model ?? "the project default",
        MAX_SINGLE_FALLBACK_LABEL,
      );
      workerRetry = ` A failed worker is retried once on \`${label}\` first.`;
    } else {
      const models = formatFallbackList(fallbacks);
      workerRetry = ` A failed worker retries across ${fallbacks.length} fallbacks (${models}).`;
    }
  }
  let presetRetry = "";
  if (hasPresetFallback && !hasMultiPresetFallback && !hasPresetRotation) {
    presetRetry =
      fallbacks.length === 0
        ? " Saved kinds with their own fallback retry once on it."
        : " Saved kinds with their own fallback retry on it instead.";
  } else if (hasPresetFallback && hasPresetRotation) {
    presetRetry = " Saved kinds with their own fallback chain or rotation apply that policy instead.";
  } else if (hasMultiPresetFallback) {
    presetRetry = " Saved kinds with their own fallbacks retry across their chain instead.";
  } else if (hasPresetRotation) {
    presetRetry = " Saved kinds with their own model rotation apply that policy instead.";
  }
  return `${execution}${workerRetry}${presetRetry}`;
}

/**
 * The orchestrator contract injected through `bb.agents.configure`.
 *
 * Hard cap: `configure` truncates dynamic instructions at 4096 characters, so
 * this must stay comfortably under it. `shared.test.ts` asserts the budget.
 */
export function buildInstructions(input: InstructionInput): string {
  const watching =
    input.enforcement === "instruct"
      ? "This is a standing contract; nothing is watching your tool calls."
      : input.enforcement === "guard"
        ? "A watchdog reads your timeline. Every direct-work act is recorded and reported back, and you will be told to re-delegate it."
        : "A watchdog reads your timeline and STOPS the turn the moment you do direct work. Work you did yourself is thrown away.";

  const savedKinds = WORKER_PRESETS.filter(
    (name) => input.workerConfig?.presets?.[name] !== undefined,
  );
  const savedPresets =
    savedKinds.length === 0
      ? ""
      : ` Saved worker kinds: ${savedKinds.join(", ")}; name one as \`preset\` for that kind.`;

  const preset = input.preset ?? "standard";
  // `delegate-only` takes the reading out of the orchestrator's hands entirely: the
  // question goes to a worker, and the shell goes away with it.
  const research =
    preset === "delegate-only"
      ? "\n   Even finding things out is a unit of work. Hand a worker the question instead of searching yourself."
      : "";
  const reviewStep =
    preset === "review-heavy"
      ? `4. Every unit gets checked before you trust it: delegate it with \`verify: true\` so an
   independent worker runs what it claims (the tests, the command, the paths) and
   reports raw output; record a verdict with \`${REVIEW_TOOL}\`. Re-delegate a failed
   check; never patch it yourself.`
      : `4. Record a verdict on every worker with \`${REVIEW_TOOL}\`. Pass
   \`verify: true\` for a unit whose result you cannot judge from its report: that
   adds a check unit. Send a wrong or incomplete result back to a worker; never
   patch it yourself.`;

  /**
   * What a worktree leaves behind, and how it lands. Only emitted when the scope
   * can produce one: the orchestrator cannot merge by hand without the watchdog
   * calling it work, so the section says to delegate the merge instead.
   */
  const workspaceRule =
    input.workspace === "worktree"
      ? `\n\n   Units run in their own worktrees, so nothing a worker writes reaches your\n   checkout until it is merged. To land one, delegate the merge as its own unit\n   with \`workspace: "shared"\`, naming the branch.`
      : input.workspace === "mixed"
        ? `\n\n   Name where each unit runs: \`workspace: "shared"\` edits your checkout at once,\n   \`workspace: "worktree"\` keeps it on a branch. Give one to a unit that would\n   touch files another unit touches, or that should not disturb your tree. Land it\n   by delegating the merge as its own unit with \`workspace: "shared"\`.`
        : "";

  const commands = input.allowReadCommands && preset !== "delegate-only"
    ? "Read-only shell (ls, cat, rg, find, wc, cd, git log/diff, bb status; not sed/awk) is allowed. `>/dev/null` and `2>&1` are fine; other redirects are work."
    : "Only CLI delegation commands may run; read-only shell exploration is disabled.";

  /**
   * What the contract says about the provider's own subagents. The watchdog
   * judges the same rows, so this sentence and the classifier read one policy;
   * Every value is explicit, including under instruction-only enforcement.
   */
  const subagentRule =
    input.subagents === "none"
      ? `\n\n   Start no subagents of your own: every unit goes through \`${DELEGATE_TOOL}\`.`
      : input.subagents === "all"
        ? `\n\n   Subagents: all, including editing agents, are allowed within existing user\n   and parent authorisation. This grants no additional tools or permissions.`
        : `\n\n   Subagents: read-only, with verified definition and capabilities. BB lacks\n   launch-specific proof, so native launches remain unverified work; use\n   \`${DELEGATE_TOOL}\` instead.`;

  /**
   * What the contract says about whose model a worker runs on. A pinned scope —
   * the default — gets the rule that replaces the invitation: the stored
   * execution is the only one, plus any stored kind, because naming a raw model
   * is what moves a worker off that execution.
   */
  const pinnedPolicy = input.modelPolicy !== "flexible";
  // The names come from the shared list so this sentence cannot drift from the
  // runtime refusal that enforces it.
  const modelBudget = pinnedPolicy
    ? `${workerBudget(input.workerConfig)} Every worker runs on that execution${savedKinds.length === 0 ? "" : ", or on a stored kind it names as \`preset\`"}: do not pass ${pinnedFieldList()} on a delegation.${savedPresets}`
    : `${workerBudget(input.workerConfig)} Override per delegation with \`model\`,
\`provider\` (alias \`providerId\`), \`reasoning\` and \`permissionMode\`. Hard unit: stronger
model; mechanical: cheaper.${savedPresets}`;
  const pinLine = pinnedPolicy
    ? ""
    : "   Pin with `--provider <id> --model <id>`; pinning does not require turning this mode off.\n";

  const reminderLines = (input.reminders ?? [])
    .slice(-5)
    .map((line) => (line.length > REMINDER_LINE_LIMIT ? `${line.slice(0, REMINDER_LINE_LIMIT - 3)}...` : line));
  const reminderBlock = (lines: readonly string[]): string =>
    lines.length === 0
      ? ""
      : `\n\nYou have already broken this contract in this thread:\n${lines.map((line) => `- ${line}`).join("\n")}`;

  const render = (lines: readonly string[], extra = input.extra): string => `# ORCHESTRATOR MODE IS ON FOR THIS THREAD

You are an orchestrator: you do not do the work. Every unit goes to a worker
thread, and your output is the plan, the delegation and the synthesis.

${watching}

## Do not do the work yourself

- Creating, editing, moving or deleting any file.
- Generating images yourself.
- Running a command that changes anything: builds, installs, tests, commits,
  migrations, formatters.
- Writing code yourself, even a one-line fix, even when a worker would be slower.
- Fixing a worker's output by hand instead of sending it back.

${commands}

## How you work instead
${workspaceRule}
1. Understand the request. Read and search freely; ask when the goal is
   ambiguous.${research}
2. Give each unit a self-contained brief: goal, context, constraints and
   definition of done. A worker cannot see this conversation.
3. Delegate with \`${DELEGATE_TOOL}\`; if unavailable, use
   \`bb orchestrator-mode delegate --task 'complete brief'\`.
   Quote briefs safely; \`--no-wait\` fans out independent units. A resumed session
   may retain its original tool list.
${pinLine}${reviewStep}
   Send corrections with \`bb thread tell <worker-id> ...\` (alias \`message\`) to
   recorded workers; safely quoted messages or quoted stdin heredocs are delegation.
5. Synthesise results and what remains. Link worker ids so the user can open them.

## When you may act directly

Only reading, searching, planning, asking, delegating and reporting. Before a
tool that changes something, stop and delegate.${subagentRule}

## Choosing the worker's model

${modelBudget} Ids come from
\`bb provider list\` and \`bb provider models <provider>\`, both read-only.

${extraBudget(extra)}## If you cannot delegate

Say so plainly and stop: "I cannot do this without doing the work myself" is a
correct answer, and doing the work is not. Do not argue with the mode; ask the
user to turn it off in the composer.${reminderBlock(lines)}`;

  const whole = render(reminderLines);
  if (whole.length <= INSTRUCTION_LIMIT) return whole;
  // BB cuts the dynamic block at the ceiling and the tail is what disappears, so the reminders are trimmed here
  // instead: the contract has to arrive whole, and the newest reminders are the ones worth keeping.
  for (let keep = reminderLines.length - 1; keep >= 0; keep -= 1) {
    const candidate = render(reminderLines.slice(reminderLines.length - keep));
    if (candidate.length <= INSTRUCTION_LIMIT) return candidate;
  }
  // Nothing left to give up but the project-rules append, so it is clamped by what the
  // fixed sections left behind. Returning the unclamped block would hand BB more than it
  // keeps, and it cuts the tail — which is the part that says what to do when delegation
  // is impossible. A slicing fallback survives only if the fixed sections alone exceed the
  // ceiling, which the budget test measures with the longest model id the catalog holds.
  const base = render([]);
  if (base.length <= INSTRUCTION_LIMIT) return base;
  const excess = base.length - INSTRUCTION_LIMIT;
  const extra = (input.extra ?? "").slice(0, Math.max(0, (input.extra ?? "").length - excess));
  const clamped = render([], extra);
  return clamped.length <= INSTRUCTION_LIMIT ? clamped : clamped.slice(0, INSTRUCTION_LIMIT);
}

/**
 * Truncate long text while preserving both head and tail around a marker, and
 * keeping the final `VERDICT:` line when requested so check-unit verdicts are
 * never sliced away.
 */
export function truncateHeadTail(text: string, limit: number, preserveLastVerdict = false): string {
  if (text.length <= limit) return text;
  const marker = "\n\n[truncated]\n\n";
  if (limit <= marker.length) return text.slice(0, limit);
  const verdictLine = preserveLastVerdict
    ? text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^VERDICT\s*:/i.test(line))
        .pop()
    : undefined;
  const available = limit - marker.length;
  const headLen = Math.floor(available * 0.55);
  const tailLen = available - headLen;
  const head = text.slice(0, headLen);
  const tail = text.slice(text.length - tailLen);
  if (verdictLine === undefined || head.includes(verdictLine) || tail.includes(verdictLine)) {
    return `${head}${marker}${tail}`;
  }
  const suffix = `\n\n${verdictLine}`;
  const room = available - suffix.length;
  if (room <= 0) {
    return verdictLine.length <= limit ? verdictLine : verdictLine.slice(0, limit);
  }
  const adjustedHead = Math.floor(room * 0.55);
  const adjustedTail = room - adjustedHead;
  return `${text.slice(0, adjustedHead)}${marker}${text.slice(text.length - adjustedTail)}${suffix}`;
}

/**
 * The brief a verification unit gets. The verifier cannot see the parent
 * conversation, so it carries the original brief, what the first worker said it
 * did, and what to report. It is told to inspect and report, never to fix: a
 * verifier that repairs the work destroys the evidence of whether it was right.
 */
export function buildVerifierBrief(input: {
  task: string;
  workerTitle: string;
  workerOutput: string | null;
}): string {
  const claimed =
    input.workerOutput === null || input.workerOutput.trim() === ""
      ? "(the worker reported no final text)"
      : truncateHeadTail(input.workerOutput.trim(), 8_000, true);
  return `# Check another worker's work

A worker was asked to do this, and reported back:

## The brief it was given

${truncateHeadTail(input.task, 8_000)}

## What it reported ("${input.workerTitle}")

${claimed}

## What to do

Verify the work against the brief by going after it, not by reading the report:
run the tests, the command or the steps the brief names, look at the files it
claims to have touched, and try to find the case it gets wrong. Do not trust the
report alone, and do not fix anything: an unverified claim and a missing change
are both findings.

Report, in this order:

1. What you actually ran and inspected (exact commands and paths, with their raw
   output — paste it, do not summarise it).
2. What is correct.
3. What is wrong, missing or unverified, each with the evidence, and what you
   tried that did not falsify the claim.
4. A final line: \`VERDICT: pass\` or \`VERDICT: fail\`, then one sentence of
   reasoning.

Do not modify any file. If the work is wrong, say so plainly.`;
}

/**
 * The user's appended rules, under a heading that names where they come from.
 * Kept after the plugin's own sections so a project rule adds to the contract
 * rather than silently replacing the parts the watchdog enforces.
 */
function extraBudget(extra: string | undefined): string {
  const text = extra?.trim() ?? "";
  return text === "" ? "" : `## Rules for this project\n\n${text}\n\n`;
}

/**
 * The corrective message sent when a turn ended with workers nobody judged.
 * Deliberately separate from {@link buildNudge}: that one is about doing the
 * work yourself, and telling an orchestrator off for the wrong thing is how a
 * watchdog loses its authority.
 */
export function buildReviewNudge(
  unreviewed: readonly string[],
  enforcement: EnforcementLevel,
): string {
  const acts = unreviewed
    .slice(0, 5)
    .map((title) => `- ${title}`)
    .join("\n");
  const stopped =
    enforcement === "block"
      ? " This turn had already finished, so nothing was stopped: the review gate cannot stop a turn that is over."
      : "";
  return `Orchestrator review is missing:${stopped}

${acts}

You finished the turn without recording a verdict for these workers. Call
\`${REVIEW_TOOL}\` once per worker, with \`accepted\` or \`rejected\` and a line of
notes, then fold the verdicts into your report. A rejected result is
re-delegated to a worker, never fixed by you.`;
}

/** The corrective message sent after a detected violation. */
export function buildNudge(violations: readonly Violation[], enforcement: EnforcementLevel): string {
  const acts = violations
    .slice(0, 5)
    .map((violation) => `- ${violation.detail}`)
    .join("\n");
  const stopped =
    enforcement === "block"
      ? " The turn was stopped, so any change you made mid-flight may be incomplete."
      : "";
  const missingTool =
    `\n\nIf \`${DELEGATE_TOOL}\` is unavailable, use \`bb orchestrator-mode delegate --task 'complete brief'\` instead. It runs the same delegation action. Resuming a session may retain its original tools; no context reset is needed for this CLI route.`;
  return `Orchestrator mode caught you doing the work yourself:${stopped}

${acts}

Do not continue that work and do not clean it up yourself. Re-delegate it: give
a worker thread a self-contained brief with \`${DELEGATE_TOOL}\`, then synthesize
what comes back. If the work genuinely cannot be delegated, say so and stop.
If orchestrator mode is wrong for this thread, ask the user to turn it off in
the composer rather than working around it.${missingTool}`;
}

/**
 * What to do with a worker whose result the orchestrator has read. Archiving is
 * recoverable and only ever hides a worker from the sidebar, so it stays opt-in:
 * a default that tidied the sidebar would also hide the evidence.
 */
export const WORKER_RETENTION = ["keep", "archive-checks", "archive-all"] as const;
export type WorkerRetention = (typeof WORKER_RETENTION)[number];

/**
 * Where a delegation's workers run. `shared` reuses the checkout the orchestrator
 * itself is in, which is what an edit-then-review flow wants; `worktree` gives a
 * unit its own checkout so parallel workers cannot overwrite each other.
 */
export const WORKER_WORKSPACES = ["shared", "worktree", "mixed"] as const;
export type WorkerWorkspace = (typeof WORKER_WORKSPACES)[number];

/**
 * One line per choice, for the settings row. Each opens with the choice's own
 * name, the convention the row relies on to emphasise it.
 */
export const WORKER_WORKSPACE_DESCRIPTIONS: Record<WorkerWorkspace, string> = {
  shared:
    "Shared runs every worker in the orchestrator's own checkout, so two units that touch the same files can overwrite each other.",
  worktree:
    "Worktree gives each unit its own git worktree and branch. Nothing it writes lands in your checkout until you merge it, each worktree needs its dependencies installed by a committed .bb-env-setup.sh, and a check unit can only run tests once that has happened.",
  mixed:
    "Mixed makes it the orchestrator's call: every delegation names `workspace: \"shared\"` or `workspace: \"worktree\"`, and the contract tells it to give a worktree to a unit that would touch files another unit is touching. A shared unit's edits are visible to you at once; a worktree unit's stay on its branch until a merge unit brings them in.",
};

/**
 * One line per retention policy, so the settings row can explain every choice
 * rather than only the one in force. Archiving hides a thread from the sidebar;
 * it stays recoverable.
 */
export const WORKER_RETENTION_DESCRIPTIONS: Record<WorkerRetention, string> = {
  keep: "Keep leaves every worker in the sidebar.",
  "archive-checks": "Archive-checks archives check units once their verdict has been read.",
  "archive-all": "Archive-all archives every worker once the orchestrator has read its result.",
};

/** "`a`, `b` or `c`" built from the shared pinned-field list so prose cannot drift. */
export function pinnedFieldList(): string {
  const fields = PINNED_DELEGATION_FIELDS.map((field) => `\`${field}\``);
  return fields.length > 1 ? `${fields.slice(0, -1).join(", ")} or ${fields[fields.length - 1]}` : fields[0]!;
}

/**
 * One line per model policy, for the settings row. Pinned is the default: an
 * orchestrator that reaches for a stronger model than the scope wants is the
 * reason this setting exists.
 */
export const WORKER_MODEL_POLICY_DESCRIPTIONS: Record<WorkerModelPolicy, string> = {
  pinned:
    `Pinned holds every worker on the execution below, or on a stored kind it names as a preset: a delegation that passes ${pinnedFieldList()} is refused. Use it so no unit is upgraded or downgraded behind your back.`,
  flexible:
    `Flexible lets a delegation set its own ${pinnedFieldList()}, so the orchestrator can give a hard unit a stronger model. The contract tells it to.`,
};

/**
 * Extract each provider's declared supported permission modes from SDK provider
 * info, validated against `PERMISSION_MODES`. Providers with missing, empty, or
 * unknown capabilities are omitted.
 */
export function extractProviderPermissionModes(
  providers: readonly unknown[],
): Record<string, readonly PermissionMode[]> {
  const result: Record<string, readonly PermissionMode[]> = {};
  for (const entry of providers) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as { id?: unknown; capabilities?: { permissionModes?: unknown } };
    if (typeof rec.id !== "string" || rec.id.trim() === "") continue;
    const rawModes = rec.capabilities?.permissionModes;
    if (!Array.isArray(rawModes)) continue;
    const valid = rawModes.filter((mode): mode is PermissionMode => isOneOf(PERMISSION_MODES, mode));
    if (valid.length > 0) result[rec.id] = valid;
  }
  return result;
}
