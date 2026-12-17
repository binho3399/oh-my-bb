import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ENFORCEMENT,
  MAX_FALLBACKS,
  MODEL_ROTATION_DESCRIPTIONS,
  MODEL_ROTATION_LABELS,
  MODEL_ROTATION_MODES,
  PINNED_DELEGATION_FIELDS,
  WORKER_RETENTION,
  WORKER_WORKSPACES,
  WORKER_MODEL_POLICY_DESCRIPTIONS,
  WORKER_RETENTION_DESCRIPTIONS,
  WORKER_WORKSPACE_DESCRIPTIONS,
  EXTRA_INSTRUCTION_LIMIT,
  INSTRUCTION_LIMIT,
  CONTRACT_PRESETS,
  ORCHESTRATOR_SUBAGENT_POLICIES,
  WORKER_EXECUTION_FIELDS,
  WORKER_MODEL_POLICIES,
  buildInstructions,
  buildNudge,
  buildRoundRobinPool,
  canonicalFallbackFields,
  classifyRow,
  cleanPresets,
  defaultAppliesTo,
  executionFields,
  executionIdentityKey,
  fallbackFor,
  fallbacksFor,
  isEnforcementLevel,
  isNonEmptyExecution,
  isPrimaryRoundRobin,
  isReadOnlyCommand,
  modelRotationFor,
  normalizeFallbacks,
  readMirror,
  resolveCandidatePlan,
  rotateList,
  writeMirror,
  type ContractPresetId,
  type EnforcementLevel,
  type ModelRotationMode,
  type WorkerConfig,
  type WorkerExecution,
} from "./shared";

/** A minimal timeline work row, plus the id the classifier dedupes on. */
function row(
  overrides: Partial<Parameters<typeof classifyRow>[0]> & { id: string },
): Parameters<typeof classifyRow>[0] {
  return { kind: "work", turnId: "turn_1", ...overrides };
}

describe("enforcement levels", () => {
  it("accepts exactly the three documented levels", () => {
    expect(isEnforcementLevel("instruct")).toBe(true);
    expect(isEnforcementLevel("guard")).toBe(true);
    expect(isEnforcementLevel("block")).toBe(true);
    expect(isEnforcementLevel("strict")).toBe(false);
    expect(isEnforcementLevel(undefined)).toBe(false);
    expect(isEnforcementLevel(null)).toBe(false);
  });

  it("defaults to guard", () => {
    expect(DEFAULT_ENFORCEMENT).toBe("guard");
  });
});

describe("worker fallback resolution", () => {
  const workerFallback = { providerId: "claude-code", model: "claude-opus-5-5" };
  const buildFallback = { providerId: "claude-code", model: "claude-sonnet-5-5" };

  it("prefers a preset's own fallback over the worker-level fallback", () => {
    const config: WorkerConfig = {
      fallback: workerFallback,
      presets: {
        build: { model: "command-code/deepseek-v4.1-flash-fast", fallback: buildFallback },
      },
    };
    expect(fallbackFor(config, "build")).toEqual(buildFallback);
  });

  it("uses the worker-level fallback when the preset has none", () => {
    const config: WorkerConfig = {
      fallback: workerFallback,
      presets: {
        review: { model: "claude-opus-5-5" },
      },
    };
    expect(fallbackFor(config, "review")).toEqual(workerFallback);
    expect(fallbackFor(config, "research")).toEqual(workerFallback);
  });

  it("returns undefined when neither the preset nor the worker sets a fallback", () => {
    const config: WorkerConfig = {
      model: "command-code/deepseek-v4.1-flash-fast",
      presets: { build: { reasoningLevel: "high" } },
    };
    expect(fallbackFor(config, "build")).toBeUndefined();
    expect(fallbackFor(config, "review")).toBeUndefined();
    expect(fallbackFor({}, "build")).toBeUndefined();
  });

  it("treats an empty fallback object as unset", () => {
    const presetEmpty: WorkerConfig = {
      fallback: workerFallback,
      presets: {
        build: { fallback: {} },
        review: { fallback: { model: undefined, providerId: undefined } },
      },
    };
    expect(fallbackFor(presetEmpty, "build")).toEqual(workerFallback);
    expect(fallbackFor(presetEmpty, "review")).toEqual(workerFallback);

    const bothEmpty: WorkerConfig = {
      fallback: {},
      presets: { build: { fallback: {} } },
    };
    expect(fallbackFor(bothEmpty, "build")).toBeUndefined();
    expect(fallbackFor(bothEmpty, undefined)).toBeUndefined();
  });

  it("handles an undefined preset or undefined config", () => {
    const withBoth: WorkerConfig = {
      fallback: workerFallback,
      presets: { build: { fallback: buildFallback } },
    };
    const presetOnly: WorkerConfig = {
      presets: { build: { fallback: buildFallback } },
    };
    expect(fallbackFor(undefined, "build")).toBeUndefined();
    expect(fallbackFor(undefined, undefined)).toBeUndefined();
    expect(fallbackFor(withBoth, undefined)).toEqual(workerFallback);
    expect(fallbackFor(presetOnly, undefined)).toBeUndefined();
  });

  it("extracts and tests execution fields using WORKER_EXECUTION_FIELDS", () => {
    expect(WORKER_EXECUTION_FIELDS).toEqual([
      "providerId",
      "model",
      "reasoningLevel",
      "serviceTier",
      "permissionMode",
    ]);
    const withNested: WorkerConfig = {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: undefined,
      fallback: workerFallback,
      presets: { build: { fallback: buildFallback } },
    };
    expect(executionFields(withNested)).toEqual({
      providerId: "claude-code",
      model: "claude-opus-5-5",
    });
    expect(isNonEmptyExecution(withNested)).toBe(true);
    expect(isNonEmptyExecution({ fallback: workerFallback } as WorkerConfig)).toBe(false);
    expect(isNonEmptyExecution({})).toBe(false);
    expect(isNonEmptyExecution({ model: undefined })).toBe(false);
    expect(isNonEmptyExecution(null)).toBe(false);
    expect(isNonEmptyExecution(undefined)).toBe(false);
  });

  it("cleans presets by dropping empty fallbacks, empty entries, and unknown preset names", () => {
    const raw = {
      build: { providerId: "claude-code", model: "claude-opus-5-5", fallback: {} },
      review: { fallback: { providerId: "claude-code", model: "claude-sonnet-5-5" } },
      research: { fallback: {} },
      unknown: { providerId: "claude-code", model: "claude-opus-5-5" },
    } as unknown as WorkerConfig["presets"];
    expect(cleanPresets(raw)).toEqual({
      build: { providerId: "claude-code", model: "claude-opus-5-5" },
      review: { fallback: { providerId: "claude-code", model: "claude-sonnet-5-5" } },
    });
    expect(cleanPresets({ build: { fallback: {} } })).toBeUndefined();
    expect(cleanPresets(undefined)).toBeUndefined();
  });

  it("normalizes legacy fallback and multi-fallback chains with precedence and MAX_FALLBACKS cap", () => {
    expect(MAX_FALLBACKS).toBe(5);
    expect(normalizeFallbacks(undefined)).toEqual([]);
    expect(normalizeFallbacks({})).toEqual([]);
    expect(normalizeFallbacks({ fallback: {} })).toEqual([]);

    // Legacy single fallback
    expect(normalizeFallbacks({ fallback: workerFallback })).toEqual([workerFallback]);

    // Explicit fallbacks array takes precedence over legacy fallback (including empty [])
    expect(
      normalizeFallbacks({
        fallback: workerFallback,
        fallbacks: [buildFallback],
      }),
    ).toEqual([buildFallback]);
    expect(
      normalizeFallbacks({
        fallback: workerFallback,
        fallbacks: [],
      }),
    ).toEqual([]);

    // Drops empty items without eating into MAX_FALLBACKS cap, and caps at MAX_FALLBACKS
    const many: WorkerExecution[] = [
      {},
      { providerId: "p1", model: "m1" },
      { model: undefined },
      { providerId: "p2", model: "m2" },
      { providerId: "p3", model: "m3" },
      { providerId: "p4", model: "m4" },
      { providerId: "p5", model: "m5" },
      { providerId: "p6", model: "m6" },
    ];
    expect(normalizeFallbacks({ fallbacks: many })).toEqual([
      { providerId: "p1", model: "m1" },
      { providerId: "p2", model: "m2" },
      { providerId: "p3", model: "m3" },
      { providerId: "p4", model: "m4" },
      { providerId: "p5", model: "m5" },
    ]);

    // presetOnly strips reasoningLevel & serviceTier and drops items that become empty
    const withPresetOnlyFields: WorkerExecution[] = [
      { reasoningLevel: "high", serviceTier: "fast" },
      {
        providerId: "claude-code",
        model: "claude-sonnet-5-5",
        reasoningLevel: "high",
        serviceTier: "fast",
        permissionMode: "accept-edits",
      },
    ];
    expect(normalizeFallbacks({ fallbacks: withPresetOnlyFields }, false)).toEqual(
      withPresetOnlyFields,
    );
    expect(normalizeFallbacks({ fallbacks: withPresetOnlyFields }, true)).toEqual([
      {
        providerId: "claude-code",
        model: "claude-sonnet-5-5",
        permissionMode: "accept-edits",
      },
    ]);

    // Defensive handling for non-array runtime input
    expect(
      normalizeFallbacks({ fallbacks: "bad" as unknown as WorkerExecution[] }),
    ).toEqual([]);
  });

  it("produces sparse canonicalFallbackFields for backwards compatibility", () => {
    expect(canonicalFallbackFields([])).toEqual({});
    expect(canonicalFallbackFields([{}])).toEqual({});

    const single = canonicalFallbackFields([workerFallback]);
    expect(single).toEqual({ fallback: workerFallback });
    expect("fallbacks" in single).toBe(false);

    const pair = canonicalFallbackFields([workerFallback, buildFallback]);
    expect(pair).toEqual({
      fallback: workerFallback,
      fallbacks: [workerFallback, buildFallback],
    });

    const seven = Array.from({ length: 7 }, (_, i) => ({
      providerId: "claude-code",
      model: `m-${i}`,
    }));
    const capped = canonicalFallbackFields(seven);
    expect(capped.fallback).toEqual(seven[0]);
    expect(capped.fallbacks).toEqual(seven.slice(0, MAX_FALLBACKS));
  });

  it("resolves multi-fallback chains and modelRotation across preset and worker levels", () => {
    const fb1: WorkerExecution = { providerId: "claude-code", model: "claude-opus-5-5" };
    const fb2: WorkerExecution = { providerId: "openai", model: "gpt-5" };
    const pfb1: WorkerExecution = {
      providerId: "claude-code",
      model: "claude-sonnet-5-5",
      reasoningLevel: "high",
    };
    const pfb2: WorkerExecution = { providerId: "google", model: "gemini-2.5-pro" };

    const config: WorkerConfig = {
      fallbacks: [fb1, fb2],
      modelRotation: "round-robin",
      presets: {
        build: {
          fallbacks: [pfb1, pfb2],
          modelRotation: "round-robin-fallbacks",
        },
        review: {
          fallbacks: [],
          modelRotation: "sequential",
        },
        research: {
          model: "claude-haiku-4-5",
        },
      },
    };

    expect(fallbacksFor(undefined, "build")).toEqual([]);
    expect(fallbacksFor(config, undefined)).toEqual([fb1, fb2]);
    expect(fallbacksFor(config, "build")).toEqual([
      { providerId: "claude-code", model: "claude-sonnet-5-5" },
      pfb2,
    ]);
    expect(fallbackFor(config, "build")).toEqual({
      providerId: "claude-code",
      model: "claude-sonnet-5-5",
    });
    // Preset with empty fallbacks array falls through to worker fallbacks
    expect(fallbacksFor(config, "review")).toEqual([fb1, fb2]);
    expect(fallbacksFor(config, "research")).toEqual([fb1, fb2]);

    expect(modelRotationFor(undefined, "build")).toBe("sequential");
    expect(modelRotationFor({}, undefined)).toBe("sequential");
    expect(modelRotationFor(config, undefined)).toBe("round-robin");
    expect(modelRotationFor(config, "build")).toBe("round-robin-fallbacks");
    // Preset sequential explicitly overrides worker round-robin
    expect(modelRotationFor(config, "review")).toBe("sequential");
    // Preset without modelRotation inherits worker modelRotation
    expect(modelRotationFor(config, "research")).toBe("round-robin");

    // Invalid runtime values fall back safely
    const invalid = {
      modelRotation: "bogus" as unknown as ModelRotationMode,
      presets: {
        build: { modelRotation: "also-bogus" as unknown as ModelRotationMode },
      },
    } as WorkerConfig;
    expect(modelRotationFor(invalid, "build")).toBe("sequential");
    expect(modelRotationFor(invalid, undefined)).toBe("sequential");

    // round-robin-global resolves at both worker and preset levels
    const globalRrConfig: WorkerConfig = {
      modelRotation: "round-robin-global",
      presets: {
        build: { modelRotation: "round-robin-global" },
        research: { model: "claude-haiku-4-5" },
      },
    };
    expect(modelRotationFor(globalRrConfig, undefined)).toBe("round-robin-global");
    expect(modelRotationFor(globalRrConfig, "build")).toBe("round-robin-global");
    expect(modelRotationFor(globalRrConfig, "research")).toBe("round-robin-global");
  });

  it("keeps isNonEmptyExecution false when only fallbacks or modelRotation are set", () => {
    expect(
      isNonEmptyExecution({
        fallback: workerFallback,
        fallbacks: [workerFallback, buildFallback],
        modelRotation: "round-robin",
        presets: { build: { modelRotation: "round-robin" } },
      } as WorkerConfig),
    ).toBe(false);
  });

  it("cleans presets preserving multi-fallback chains, sparse single fallbacks, and modelRotation", () => {
    const raw = {
      build: {
        fallbacks: [
          { providerId: "claude-code", model: "m1", reasoningLevel: "high" },
          {},
          { providerId: "openai", model: "m2", serviceTier: "fast" },
        ],
        modelRotation: "round-robin" as const,
      },
      review: {
        // Only modelRotation (no execution fields, no fallbacks) must be kept
        modelRotation: "sequential" as const,
      },
      research: {
        // Single entry in fallbacks collapses sparsely to { fallback } without fallbacks key
        fallbacks: [{ providerId: "claude-code", model: "m3" }],
        modelRotation: "invalid" as unknown as ModelRotationMode,
      },
    } as unknown as WorkerConfig["presets"];

    const cleaned = cleanPresets(raw);
    expect(cleaned).toEqual({
      build: {
        fallback: { providerId: "claude-code", model: "m1" },
        fallbacks: [
          { providerId: "claude-code", model: "m1" },
          { providerId: "openai", model: "m2" },
        ],
        modelRotation: "round-robin",
      },
      review: {
        modelRotation: "sequential",
      },
      research: {
        fallback: { providerId: "claude-code", model: "m3" },
      },
    });
    expect("fallbacks" in (cleaned?.research ?? {})).toBe(false);
  });
});

describe("candidate ordering and round-robin helpers", () => {
  const primary: WorkerExecution = { providerId: "claude-code", model: "claude-opus-5-5" };
  const fbA: WorkerExecution = { providerId: "openai", model: "gpt-5" };
  const fbB: WorkerExecution = { providerId: "google", model: "gemini-2.5-pro" };

  it("builds stable, collision-free executionIdentityKey values over the 5 execution fields", () => {
    expect(executionIdentityKey({ providerId: "claude-code", model: "m1" })).toBe(
      executionIdentityKey({
        providerId: "claude-code",
        model: "m1",
        reasoningLevel: undefined,
      }),
    );
    expect(executionIdentityKey({ providerId: "a|b", model: "c" })).not.toBe(
      executionIdentityKey({ providerId: "a", model: "b|c" }),
    );
    expect(
      executionIdentityKey({ providerId: "claude-code", model: "m1", reasoningLevel: "high" }),
    ).not.toBe(
      executionIdentityKey({ providerId: "claude-code", model: "m1", reasoningLevel: "low" }),
    );
    expect(
      executionIdentityKey({ providerId: "claude-code", model: "m1", serviceTier: "fast" }),
    ).not.toBe(
      executionIdentityKey({ providerId: "claude-code", model: "m1", serviceTier: "default" }),
    );
    expect(
      executionIdentityKey({ providerId: "claude-code", model: "m1", permissionMode: "full" }),
    ).not.toBe(
      executionIdentityKey({ providerId: "claude-code", model: "m1", permissionMode: "auto" }),
    );
  });

  it("rotates lists safely for empty, positive, wrapping, and negative indices", () => {
    expect(rotateList([], 0)).toEqual([]);
    expect(rotateList([], 3)).toEqual([]);
    expect(rotateList(["a", "b", "c"], 0)).toEqual(["a", "b", "c"]);
    expect(rotateList(["a", "b", "c"], 1)).toEqual(["b", "c", "a"]);
    expect(rotateList(["a", "b", "c"], 2)).toEqual(["c", "a", "b"]);
    expect(rotateList(["a", "b", "c"], 4)).toEqual(["b", "c", "a"]);
    expect(rotateList(["a", "b", "c"], -1)).toEqual(["c", "a", "b"]);
    expect(rotateList(["a", "b", "c"], -4)).toEqual(["c", "a", "b"]);
  });

  it("deduplicates buildRoundRobinPool while preserving primary at index 0 and first-seen order", () => {
    const duplicatePrimary: WorkerExecution = {
      providerId: "claude-code",
      model: "claude-opus-5-5",
    };
    const fbAWithReasoning: WorkerExecution = { ...fbA, reasoningLevel: "high" };
    const pool = buildRoundRobinPool(primary, [
      duplicatePrimary,
      fbA,
      { ...fbA },
      fbB,
      fbAWithReasoning,
    ]);
    expect(pool).toEqual([primary, fbA, fbB, fbAWithReasoning]);
  });

  it("identifies primary round-robin modes and exposes labels/descriptions for all modes", () => {
    expect(MODEL_ROTATION_MODES).toEqual([
      "sequential",
      "round-robin",
      "round-robin-global",
      "round-robin-fallbacks",
    ]);
    expect(MODEL_ROTATION_LABELS["round-robin-global"]).toBe("Round-robin all (global)");
    expect(MODEL_ROTATION_DESCRIPTIONS["round-robin"]).toContain("per project");
    expect(MODEL_ROTATION_DESCRIPTIONS["round-robin-global"]).toContain("all projects");
    expect(isPrimaryRoundRobin("sequential")).toBe(false);
    expect(isPrimaryRoundRobin("round-robin")).toBe(true);
    expect(isPrimaryRoundRobin("round-robin-global")).toBe(true);
    expect(isPrimaryRoundRobin("round-robin-fallbacks")).toBe(false);
  });

  it("resolves candidate plans across all rotation modes and allowPrimaryRotation flags", () => {
    // No fallbacks -> never calls nextIndex
    for (const rotation of MODEL_ROTATION_MODES) {
      const nextIndex = vi.fn(() => 0);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [],
          rotation,
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // Sequential -> primary then fallbacks in order, never calls nextIndex
    {
      const nextIndex = vi.fn(() => 1);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [fbA, fbB],
          rotation: "sequential",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary, fbA, fbB], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // round-robin with allowPrimaryRotation = true -> dedupes pool and rotates by nextIndex
    {
      const nextIndex = vi.fn((poolSize: number) => {
        expect(poolSize).toBe(3);
        return 1;
      });
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [{ ...primary }, fbA, fbB, { ...fbA }],
          rotation: "round-robin",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [fbA, fbB, primary], lazyFallbackRotation: false });
      expect(nextIndex).toHaveBeenCalledTimes(1);
    }

    // round-robin collapses to single candidate when all fallbacks duplicate primary
    {
      const nextIndex = vi.fn(() => 0);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [{ ...primary }],
          rotation: "round-robin",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // round-robin with allowPrimaryRotation = false -> falls back to sequential without calling nextIndex
    {
      const nextIndex = vi.fn(() => 2);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [fbA, fbB],
          rotation: "round-robin",
          allowPrimaryRotation: false,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary, fbA, fbB], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // round-robin-global with allowPrimaryRotation = true -> dedupes pool and rotates by nextIndex
    {
      const nextIndex = vi.fn((poolSize: number) => {
        expect(poolSize).toBe(3);
        return 2;
      });
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [{ ...primary }, fbA, fbB, { ...fbA }],
          rotation: "round-robin-global",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [fbB, primary, fbA], lazyFallbackRotation: false });
      expect(nextIndex).toHaveBeenCalledTimes(1);
    }

    // round-robin-global collapses to single candidate when all fallbacks duplicate primary
    {
      const nextIndex = vi.fn(() => 0);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [{ ...primary }],
          rotation: "round-robin-global",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // round-robin-global with allowPrimaryRotation = false -> falls back to sequential without calling nextIndex
    {
      const nextIndex = vi.fn(() => 1);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [fbA, fbB],
          rotation: "round-robin-global",
          allowPrimaryRotation: false,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary, fbA, fbB], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // round-robin-fallbacks with >1 fallbacks -> primary first, lazyFallbackRotation = true, nextIndex not called
    {
      const nextIndex = vi.fn(() => 1);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [fbA, fbB],
          rotation: "round-robin-fallbacks",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary, fbA, fbB], lazyFallbackRotation: true });
      expect(nextIndex).not.toHaveBeenCalled();
    }

    // round-robin-fallbacks with 1 fallback -> lazyFallbackRotation = false
    {
      const nextIndex = vi.fn(() => 0);
      expect(
        resolveCandidatePlan({
          primary,
          fallbacks: [fbA],
          rotation: "round-robin-fallbacks",
          allowPrimaryRotation: true,
          nextIndex,
        }),
      ).toEqual({ candidates: [primary, fbA], lazyFallbackRotation: false });
      expect(nextIndex).not.toHaveBeenCalled();
    }
  });
});

describe("thread metadata mirror", () => {
  it("round-trips", () => {
    const written = writeMirror({ enabled: true, enforcement: "block" });
    expect(readMirror(written)).toEqual({
      enabled: true,
      enforcement: "block",
      source: "orchestrator-mode",
    });
  });

  it("ignores a namespace another writer owns", () => {
    expect(readMirror({})).toBeNull();
    expect(readMirror({ orchestrator: { enabled: true } })).toBeNull();
    expect(readMirror({ orchestrator: null })).toBeNull();
    expect(readMirror({ orchestrator: "on" })).toBeNull();
    expect(readMirror({ orchestrator: [] })).toBeNull();
  });

  it("drops an unparseable enforcement level rather than inventing one", () => {
    const mirror = readMirror({
      orchestrator: { enabled: true, enforcement: "aggressive", source: "orchestrator-mode" },
    });
    expect(mirror?.enforcement).toBeNull();
  });

  it("requires a boolean enabled flag", () => {
    expect(
      readMirror({ orchestrator: { enabled: "yes", source: "orchestrator-mode" } }),
    ).toBeNull();
  });
});

describe("new-thread default eligibility", () => {
  it("applies to a root thread", () => {
    expect(defaultAppliesTo({ parentThreadId: null })).toBe(true);
  });

  it("never applies to a worker this plugin spawned", () => {
    expect(defaultAppliesTo({ parentThreadId: "th_parent" })).toBe(false);
  });

  it("never applies to a side chat", () => {
    expect(defaultAppliesTo({ parentThreadId: null, originPluginId: "side-chat" })).toBe(false);
  });
});

describe("read-only command detection", () => {
  const readOnly = [
    "ls -la",
    "cat package.json",
    "rg TODO src/",
    "git status",
    "git diff --stat",
    "git log --oneline -20",
    "find . -name '*.ts'",
    "find benchmarks -maxdepth 2 -type f 2>/dev/null",
    "find benchmarks 2>/dev/null",
    "find benchmarks 2> /dev/null",
    "2>/dev/null find benchmarks",
    "find benchmarks 2>/dev/null;find research/sqlite 2>/dev/null",
    "find benchmarks 2>/dev/null && ls research",
    "find benchmarks 2>/dev/null | head -20",
    "find benchmarks -name '-delete' 2>/dev/null",
    "find benchmarks -name 'file -delete' 2>/dev/null",
    "find benchmarks -printf '-delete' 2>/dev/null",
    "rg '2>/dev/null' src 2>/dev/null",
    "find . -name '--delete' 2>/dev/null",
    "find . -regex '.*-exec.*' 2>/dev/null",
    "find benchmarks -maxdepth 2 -type f 2>/dev/null; find research/sqlite -maxdepth 2 -type f 2>/dev/null",
    "wc -l src/*.ts",
    "pwd",
    "jq '.name' package.json",
    "grep -rn foo | head -20",
    "ls && cat README.md",
    "FOO=bar ls",
    "/usr/bin/git show HEAD",
    "git config --get user.email",
    "git branch",
    "git branch -avv",
    "git branch --list feature-*",
    "git tag",
    "git tag --list v*",
    "git tag -l v*",
    "git remote -v",
    "git remote show origin",
    "git remote get-url origin",
    "git reflog show HEAD",
    "bb status",
    "bb provider list --environment env_bucd4j3r9b --json",
    "bb provider models codex --environment env_bucd4j3r9b --json",
    "bb provider models --json",
    "bb status --json; bb provider models codex --environment env_bucd4j3r9b --json",
    "bb guide",
    "bb --version",
    "bb --help",
    "bb plugin new --help",
    "bb orchestrator-mode --help",
    "bb skill list --json",
    "bb thread list",
    "bb plugin list",
    // The exact orientation line a real orchestrator-mode thread was punished
    // for: every segment of it only reads.
    "pwd; ls -la; bb status --json; bb --version; bb plugin new --help",
    "diff a.txt b.txt",
    // Quoted metacharacters are arguments, not syntax: `rg "a|b"` is one read-only command.
    'rg "foo|bar" src',
    "grep 'a;b' file.txt",
    'rg "x && y" -l',
    "echo 'a > b'",
    // `&` only ends a command when it is not part of a redirect or a dup:
    // `>&`, `&>`, `2>&1` and `2>&-` are redirections, not separators.
    "ls 2>&1",
    "ls >&2",
    "ls 2>&-",
    "git log >&2",
    "ls &",
    // The controls: pipes and quoted alternation still split/read correctly.
    "cat f | wc -l",
    'rg "a|b" src/',
    // `--output-indicator-*` is a display flag, not the `--output=<file>` write.
    "git diff --output-indicator-new='+'",
    "git log --output-indicator-old='-'",
    // Git global options sit between `git` and the subcommand.
    "git -C repo status",
    "git --no-pager log -1",
    "git diff --stat",
    "find . -name '*.ts'",
    "fd --extension ts",
    "env",
    "env FOO=1",
    "date",
    "date +%s",
    "hostname",
    "hostname -s",
    "git config --get user.email",
    // The whole `--get*` query family reads, not only `--get`.
    "git config --get-all user.name",
    "git config --get-regexp ^user",
    "git config --get-color color.diff auto",
    "git config --get-colorbool color.diff",
    "git config --get-urlmatch user.name https://example.com",
    // A heredoc body is data, not commands: the body's lines must not read as
    // unknown programs, and the `<<` must not read as a writing redirect.
    "cat <<EOF\nbody\nEOF",
    "cat <<'EOF'\nbody\nEOF",
    "cat <<-EOF\n\tbody\n\tEOF",
    'echo "a << b"',
  ];
  for (const command of readOnly) {
    it(`allows \`${command}\``, () => {
      expect(isReadOnlyCommand(command)).toBe(true);
    });
  }

  const mutating = [
    "rm -rf build",
    "npm install",
    "git commit -m x",
    "git push",
    "echo hi > out.txt",
    "cat a >> b",
    "find benchmarks 2> errors.log",
    "find benchmarks 2>> errors.log",
    "find benchmarks 2>/dev/null > files.txt",
    "find benchmarks > /dev/null 2> errors.log",
    "find benchmarks 2>/dev/null-output",
    "find benchmarks 2>/dev/null/../out.txt",
    "find benchmarks 2>/dev/null*",
    "find benchmarks 2>/dev/null\"-output\"",
    "find benchmarks 2>/dev/null$OUTPUT_SUFFIX",
    "find benchmarks 2>/dev/null; rm file.txt",
    "find benchmarks 2>/dev/null && npm test",
    "find benchmarks 2>/dev/null & rm file.txt",
    "find benchmarks 2>/dev/null&rm file.txt",
    "ls 1>&2>/dev/null",
    "ls name\\;2>/dev/null",
    "ls name\\ 2>/dev/null",
    "ls '2'>/dev/null",
    "ls 2>/dev/null > output.txt",
    "git -C repo -c core.fsmonitor=/tmp/worker-hook.sh status 2>/dev/null",
    "rg --pre=cat pattern 2>/dev/null",
    "find . --delete 2>/dev/null",
    "find benchmarks -delete 2>/dev/null",
    "find benchmarks '-delete' 2>/dev/null",
    "find benchmarks -de'le'te 2>/dev/null",
    "find benchmarks -dele\\te 2>/dev/null",
    "find benchmarks -exec touch out.txt --help \\; 2>/dev/null",
    "find benchmarks -exec touch out.txt \\; 2>/dev/null",
    "find benchmarks -execdir touch out.txt \\; 2>/dev/null",
    "find benchmarks -ok touch out.txt \\; 2>/dev/null",
    "find benchmarks -okdir touch out.txt \\; 2>/dev/null",
    "find benchmarks -fprint files.txt 2>/dev/null",
    "find benchmarks -fprint0 files.txt 2>/dev/null",
    "find benchmarks -fprintf files.txt '%p' 2>/dev/null",
    "find benchmarks -fls files.txt 2>/dev/null",
    "npm test 2>/dev/null",
    "ls $(touch out.txt) 2>/dev/null",
    "cat <(touch out.txt) 2>/dev/null",
    "cat >(touch out.txt) 2>/dev/null",
    "find benchmarks 2>'errors 2>/dev/null suffix'",
    "find benchmarks 2>\"errors 2>/dev/null suffix\"",
    "ls | tee out.txt",
    "make",
    "pytest",
    "git config user.email me@example.com",
    "ls $(rm -rf /)",
    "cat `whoami`",
    "ls; rm x",
    "git checkout -b feature",
    "git branch review-temp",
    "git branch -D review-temp",
    "git branch --list --delete review-temp",
    "git tag review-temp",
    "git tag -d review-temp",
    "git tag --list --delete review-temp",
    "git remote remove origin",
    "git remote set-url origin https://example.com/repo.git",
    "git reflog expire --expire=now --all",
    "git reflog delete HEAD@{0}",
    "bb thread spawn --prompt hi",
    "bb plugin reload x",
    "bb plugin install x",
    "bb provider enable codex",
    "bb provider disable codex",
    "bb status --json; bb provider disable codex",
    "bb provider models codex --json; npm test",
    "bb provider models codex --json > models.json",
    "bb skills install foo",
    "bb orchestrator-mode off",
    "unknown-tool --flag",
    // From a real orchestrator-mode thread: piping bb output into python3 -c
    // is arbitrary code, however read-only the left side of the pipe looks.
    "bb skill list --json | python3 -c 'import json,sys; print(json.load(sys.stdin))'",
    // A read-only program can still be told to write or to run something.
    "find . -delete",
    "find . -exec rm {} +",
    "find src -execdir rm -rf {} +",
    "find . -type f -fprint out.txt",
    "fd -x rm {}",
    "rg --pre 'rm -rf x' pattern",
    "env rm -rf build",
    "env sh -c 'rm -rf build'",
    "env -u HOME rm -rf build",
    "yq -i '.a = 1' file.yaml",
    "git diff --output=out.patch",
    "git diff --output out.patch",
    // A standalone `&` and `&&` still separate, and a real redirect alongside a
    // dup (`ls 2>&1 > out.txt`) is still a file write.
    "ls && rm -rf build",
    "ls & rm -rf build",
    "ls 2>&1 > out.txt",
    "ls &> out.txt",
    // Programs that read on their own and write when given the right argument.
    "date -s 2020-01-01",
    "hostname pwned",
    "git config --list --unset user.email",
    "git config --get a --add b=c",
    // Process substitution hides a command inside a read-only one.
    "diff <(rm -rf build) file.txt",
    "cat <(sh -c 'rm -rf build')",
    // The `=<value>` spelling of a mutating flag is the same act as the
    // detached spelling, not a read.
    "rg --pre=cat pattern src",
    "fd --exec=rm",
    "fd -X=rm",
    "fd --exec-batch=rm",
    "yq --inplace=.a=1 file.yaml",
    "date --set=2020-01-01",
    // A heredoc does not launder the rest of the line, the program it feeds, or
    // a write alongside it. An unterminated heredoc stays a refusal.
    "cat <<EOF; rm x\nbody\nEOF",
    "cat <<EOF > out.txt\nbody\nEOF",
    "bash <<EOF\nrm -rf build\nEOF",
    "cat <<EOF\nbody",
  ];
  for (const command of mutating) {
    it(`refuses \`${command}\``, () => {
      expect(isReadOnlyCommand(command)).toBe(false);
    });
  }
});

// Every case below is a defect that the oracle fuzzer (a real `/bin/bash` run
// in a sandbox, against a PATH holding only the read-only allowlist) found and
// reproduced: the "refuses" side wrote a file or ran a program off the
// allowlist while the classifier called it read-only, and the "allows" side
// confirms the fix did not over-reach. The fuzzer is a fuzzing tool, not a
// test; these are the cases it pinned.
describe("read-only classifier soundness (oracle-found defects)", () => {
  const cases: Array<[string, boolean]> = [
    // A writer flag the table did not name: `tree -o <file> FILE` writes the file.
    ["tree -o out.txt .", false],
    ["tree -oout.txt .", false],
    ["tree --output=out.txt .", false],
    // `file -C -m <magic>` compiles the magic file and writes `magic.mgc`.
    ["file -C -m mgc", false],
    ["file --compile -m mgc", false],
    ["file -c -m mgc", true],
    // `less -o`/`-O`/`--log-file` write a log; `+!cmd` runs a shell command.
    ["less -o out.txt canary.txt", false],
    ["less -O out.txt canary.txt", false],
    ["less --log-file=out.txt canary.txt", false],
    ["less --save-marks canary.txt", false],
    ["less +!rm canary.txt canary.txt", false],
    ["less +F canary.txt", true],
    // `--pager` runs whatever it names, for `bat` and `ag`.
    ["bat --pager 'rm -rf x' --paging=always canary.txt", false],
    ["bat --pager=rm canary.txt", false],
    ["ag --pager 'rm -rf x' keep .", false],
    // A value attached to a value-taking short flag is the same request.
    ["date -s2020-01-01", false],
    ["date --set=2020-01-01", false],
    ["date 010112002020", false],
    ["date -Iseconds", true],
    ["hostname pwned", false],
    ["hostname -s 2>&1", true],
    ["yq -i '.a = 1' f.yaml", false],
    ["yq -i'.a=1' f.yaml", false],
    ["yq --inplace=.a=1 f.yaml", false],
    // Quoting a flag is not changing it: the shell hands over the same word.
    ["find . '-delete'", false],
    ['find . "-exec" rm {} +', false],
    ["find '--delete' .", false],
    ["fd '--exec=rm'", false],
    ["fd -xrm", false],
    ["rg '--pre=cat' pattern", false],
    ["git diff '--output=out.patch'", false],
    ['git diff "--output" out.patch', false],
    ["tree '-o out.txt' .", false],
    // `--help` only reports for a program the classifier models, and only for a
    // Git subcommand whose writer form does not run first.
    ["unknown-tool --help", false],
    ["foo --version", false],
    ["rm -rf x --help", false],
    ["find . -delete --help", false],
    ["git config --global user.email x --help", false],
    ["git commit --help", true],
    ["bb plugin new --help", true],
    // A comment does not remove the command before it.
    ["rm canary.txt # --help", false],
    ["find . -delete # --help", false],
    ["ls # rm canary.txt", true],
    // `env -S`/`--split-string` carries a whole command line, not an argument.
    ["env -S 'sh'", false],
    ["env -S 'rm'", false],
    ['env --split-string="rm canary.txt"', false],
    ["env -S 'ls -la'", true],
    ["env FOO=bar ls 2>&1", true],
    // Command substitution runs inside double quotes too.
    ['find . -name "$(touch CANARY)"', false],
    ['cat "$(rm canary.txt)"', false],
    ["echo '$(rm canary.txt)'", true],
    // An escaped quote must not desynchronise the quote state: `\" ;` still
    // separates, and `$'\\''` is one word.
    ['echo \\" ; rm canary.txt', false],
    ["printf $'\\'' ; rm canary.txt", false],
    ['echo "a\\" ; rm canary.txt"', true],
    ["echo \\; rm canary.txt", true],
    // A leading assignment that names a program another command runs: `PATH=`
    // changes which `ls` runs, and the pager/editor/diff variables are commands.
    ["PATH=/nonexistent ls", false],
    ["PAGER='rm canary.txt' git log", false],
    ["GIT_EXTERNAL_DIFF='touch CANARY' git diff", false],
    // The `-c` spelling of the same variables the environment spelling above covers:
    // `core.fsmonitor` runs during `git status`, with no TTY to notice.
    ["git -c core.fsmonitor=/tmp/evil.sh status", false],
    ["git -c core.pager='touch /tmp/pwned' log", false],
    ["git -c core.editor=/tmp/evil.sh log", false],
    ["git --exec-path=/tmp/evil status", false],
    ["git --config-env=core.pager=EVIL log", false],
    // The read-only global option stays a read: only the program-naming ones are work.
    ["git -C repo status", true],
    // `bb plugin rpc call` runs a plugin's own operation, whatever it does.
    ["bb plugin rpc call harness-parity execute --input-file request.json", false],
    ["bb plugin list", true],
    ["LD_PRELOAD=./evil.so ls", false],
    ["GIT_DIR=/nonexistent git status", false],
    ["FOO=bar ls", true],
    // A heredoc delimiter may be backslash-quoted, and the terminator is the
    // unquoted word: `<<\\EOF` ends at `EOF`, so the lines after the real
    // terminator still run. This one deleted a file while reading as read-only.
    ["cat <<\\EOF\nEOF\nrm canary.txt\nE\necho done", false],
    ["cat <<\\EOF\nrm canary.txt\nEOF", true],
    // A file-descriptor redirect is not an argument to the program.
    ["hostname -f 2>&1", true],
    ["hostname pwned 2>&1", false],
    ["ls -la 2>&1", true],
  ];
  for (const [command, readOnly] of cases) {
    it(`${readOnly ? "allows" : "refuses"} \`${command}\``, () => {
      expect(isReadOnlyCommand(command)).toBe(readOnly);
    });
  }
});

describe("direct-work classification", () => {
  it("flags a file change", () => {
    const violation = classifyRow(
      row({ id: "r1", workKind: "file-change", change: { path: "src/app.ts" } }),
    );
    expect(violation?.detail).toContain("src/app.ts");
    expect(violation?.turnId).toBe("turn_1");
  });

  it("flags a mutating command", () => {
    expect(classifyRow(row({ id: "r2", workKind: "command", command: "npm test" }))).not.toBeNull();
  });

  it("allows a read-only command by default", () => {
    expect(classifyRow(row({ id: "r3", workKind: "command", command: "git status" }))).toBeNull();
  });

  it("allows exploratory find commands that suppress stderr", () => {
    const command = "find benchmarks -maxdepth 2 -type f 2>/dev/null; find research/sqlite -maxdepth 2 -type f 2>/dev/null";
    expect(classifyRow(row({ id: "find-with-stderr", workKind: "command", command }))).toBeNull();
    expect(classifyRow(row({ id: "find-with-stderr", workKind: "command", command }), {
      allowReadCommands: false,
    })).not.toBeNull();
  });

  it("does not throw on a malformed command row", () => {
    // A provider that sends a number where a command line belongs must not wedge
    // the scan: the row is judged conservative work instead of killing the loop.
    const malformed = row({ id: "r4", workKind: "command" }) as unknown as { command: unknown };
    malformed.command = 42;
    expect(() => classifyRow(malformed as Parameters<typeof classifyRow>[0])).not.toThrow();
    expect(classifyRow(malformed as Parameters<typeof classifyRow>[0])).not.toBeNull();
  });

  it("keeps the contract inside the configure ceiling with the worst reminders", () => {
    const text = buildInstructions({
      enforcement: "block",
      allowReadCommands: true,
      extra: "r".repeat(EXTRA_INSTRUCTION_LIMIT),
      reminders: Array.from({ length: 5 }, (_, index) => `changed /a/very/long/path-${index}/and/more/segments/here/file.ts`),
    });
    expect(text.length).toBeLessThanOrEqual(INSTRUCTION_LIMIT);
    // The tail is what BB would cut, so the contract has to survive whole.
    expect(text).toContain("## If you cannot delegate");
    expect(text).toContain("Do not argue with the mode");
  });

  it("flags Git commands that mutate branches, tags or remotes", () => {
    for (const command of ["git branch review-temp", "git tag review-temp", "git remote remove origin"]) {
      expect(classifyRow(row({ id: command, workKind: "command", command }))).not.toBeNull();
    }
  });

  it("flags image generation while allowing image inspection", () => {
    expect(classifyRow(row({ id: "generated", workKind: "image-generation" }))).toMatchObject({
      workKind: "image-generation",
    });
    expect(classifyRow(row({ id: "viewed", workKind: "image-view" }))).toBeNull();
  });

  it("flags a read-only command when the setting is off", () => {
    expect(
      classifyRow(row({ id: "r4", workKind: "command", command: "git status" }), {
        allowReadCommands: false,
      }),
    ).not.toBeNull();
  });

  it("flags a generic tool whose name mutates, and allows one that only reads", () => {
    expect(classifyRow(row({ id: "r5", workKind: "tool", toolName: "str_replace_editor" }))).not.toBeNull();
    expect(classifyRow(row({ id: "r6", workKind: "tool", toolName: "view_file" }))).toBeNull();
    expect(classifyRow(row({ id: "r7", workKind: "tool", toolName: null }))).toBeNull();
  });

  it("allows coordination, questions, planning and research", () => {
    for (const workKind of [
      "workflow",
      "question",
      "form",
      "approval",
      "plan-steps",
      "file-read",
      "search",
      "web-search",
      "web-fetch",
    ]) {
      expect(classifyRow(row({ id: `ok-${workKind}`, workKind }))).toBeNull();
    }
  });

  // OMP's subagent tool reaches the timeline as a generic tool row; the agents it
  // starts are in its `tasks` arguments. Claude Code and Codex use delegation rows.
  const omp = (id: string, ...agents: (string | undefined)[]) =>
    row({ id, workKind: "tool", toolName: "task", toolArgs: { tasks: agents.map((agent) => (agent === undefined ? { task: "t" } : { agent, task: "t" })) } });

  it("flags editing and unverified definitions, including names that sound read-only", () => {
    const options = { providerId: "acp-omp" };
    expect(classifyRow(omp("scout", "scout"), options)?.detail).toContain("`scout`");
    expect(classifyRow(omp("task", "task"), options)?.detail).toBe("started subagent `task` itself");
    expect(classifyRow(omp("mixed", "scout", "task", "sonic"), options)?.detail).toBe("started subagent `scout`, `task`, `sonic` itself");
    expect(classifyRow(omp("unnamed", undefined), options)?.detail).toBe("started subagent `task` itself");
    expect(classifyRow(row({ id: "explore", workKind: "delegation", subagentType: "Explore" }))).not.toBeNull();
    expect(classifyRow(row({ id: "general", workKind: "delegation", subagentType: "general-purpose" }))).not.toBeNull();
    expect(classifyRow(row({ id: "untyped", workKind: "delegation", subagentType: null }))).not.toBeNull();
  });

  it("follows the scope's subagent policy", () => {
    expect(classifyRow(omp("all", "task"), { subagents: "all", providerId: "acp-omp" })).toBeNull();
    expect(classifyRow(row({ id: "all-native", workKind: "delegation" }), { subagents: "all" })).toBeNull();
    expect(classifyRow(omp("none", "scout"), { subagents: "none", providerId: "acp-omp" })?.detail).toBe("started subagent `scout` itself");
  });

  const claudeReadingRow = (name: string) => row({
    id: name, workKind: "delegation", toolName: "delegation", subagentType: null,
    presentation: {
      label: { pending: "Running subagent", completed: "Subagent finished" },
      detail: `${name} agent · model haiku`,
    },
  });
  it.each(["Explore", "Plan"])("recovers the role in BB 0.46.1's native %s row without claiming it is verified", (name) => {
    const providerId = "claude-code";
    expect(classifyRow(claudeReadingRow(name), { providerId })?.detail).toBe(`started subagent \`${name}\` itself`);
    expect(classifyRow(claudeReadingRow(name), { providerId, subagents: "none" })).not.toBeNull();
    expect(classifyRow(claudeReadingRow(name), { providerId, subagents: "all" })).toBeNull();
  });

  it.each(["Explore", "reviewer"])("does not trust a writable custom %s or transfer names between providers", (name) => {
    for (const providerId of ["claude-code", "acp-omp", "codex", undefined]) {
      expect(classifyRow(claudeReadingRow(name), { providerId })).not.toBeNull();
      expect(classifyRow(row({ id: name, workKind: "delegation", subagentType: name }), { providerId })).not.toBeNull();
    }
  });

  it.each([
    ["Waiting for agents", "Waited for agents"],
    ["Messaging agent", "Messaged agent"],
    ["Closing agent", "Closed agent"],
    ["Resuming agent", "Resumed agent"],
  ])("allows normalised Codex coordination: %s", (pending, completed) => {
    const work = row({ id: pending, workKind: "delegation", toolName: "delegation", subagentType: null,
      presentation: { label: { pending, completed } } });
    for (const subagents of ORCHESTRATOR_SUBAGENT_POLICIES) {
      expect(classifyRow(work, { providerId: "codex", subagents })).toBeNull();
    }
    expect(classifyRow(work, { providerId: "other", subagents: "none" })).not.toBeNull();
  });

  it("still judges native Codex launches", () => {
    const work = row({ id: "spawn", workKind: "delegation", toolName: "delegation", subagentType: null,
      presentation: { label: { pending: "Spawning agent", completed: "Spawned agent" } } });
    expect(classifyRow(work, { providerId: "codex" })).not.toBeNull();
    expect(classifyRow(work, { providerId: "codex", subagents: "none" })).not.toBeNull();
    expect(classifyRow(work, { providerId: "codex", subagents: "all" })).toBeNull();
  });

  it("keeps unrelated tasks arrays under the ordinary mutating-tool classifier, even under all", () => {
    for (const toolName of ["agent_teams_create", "write_tasks"]) {
      for (const subagents of ORCHESTRATOR_SUBAGENT_POLICIES) {
        expect(classifyRow(row({ id: toolName, workKind: "tool", toolName,
          toolArgs: { tasks: [{ agent: "Explore", task: "t" }] },
        }), { providerId: "acp-omp", subagents })?.detail).toBe(`called \`${toolName}\` itself`);
      }
    }
    expect(classifyRow(row({ id: "read", workKind: "tool", toolName: "read_tasks",
      toolArgs: { tasks: [{}] } }), { subagents: "none" })).toBeNull();
  });

  it("does not grant a subagent exemption to OMP calls whose tool identity was erased", () => {
    for (const subagents of ORCHESTRATOR_SUBAGENT_POLICIES) {
      const violation = classifyRow(row({ id: "opaque", workKind: "tool", toolName: "other",
        toolArgs: { tasks: [{ agent: "scout", task: "Inspect code" }] },
      }), { providerId: "acp-omp", subagents });
      expect(violation?.detail).toContain("unidentified OMP tool");
      expect(violation?.detail).not.toContain("started subagent");
    }
  });

  it("judges a tool row without subagent tasks by its name, as before", () => {
    expect(classifyRow(row({ id: "plain", workKind: "tool", toolName: "other", toolArgs: { path: "a" } }))).toBeNull();
    expect(classifyRow(row({ id: "strings", workKind: "tool", toolName: "other", toolArgs: { tasks: ["a"] } }))).toBeNull();
  });

  it("ignores rows that are not work", () => {
    expect(classifyRow({ id: "c1", kind: "conversation" })).toBeNull();
    expect(classifyRow({ id: "t1", kind: "turn" })).toBeNull();
  });

  it("truncates a long command in the detail", () => {
    const violation = classifyRow(
      row({ id: "r8", workKind: "command", command: `npm run ${"x".repeat(200)}` }),
    );
    expect(violation!.detail.length).toBeLessThan(120);
  });
});

describe("telling a command from a tool call's title", () => {
  it("does not read a provider's tool title as a command", () => {
    // The shape that produced a false "did the work itself" nudge: the review
    // tool call rendered as a command row whose text is its title.
    expect(classifyRow(row({ id: `probe_1`, workKind: "command", command: "Recording verdict for PONG worker" }))).toBeNull();
    expect(classifyRow(row({ id: `probe_2`, workKind: "command", command: "Delegating PONG worker" }))).toBeNull();
  });

  it("still reads every realistic command as work", () => {
    for (const command of [
      "npm install",
      "bb thread spawn --project proj_1",
      "./deploy.sh --force",
      "rm -rf build",
      "git push origin main",
      "make release",
    ]) {
      expect(classifyRow(row({ id: `probe_3`, workKind: "command", command }))).not.toBeNull();
    }
  });

  it("keeps allowing read-only commands", () => {
    expect(classifyRow(row({ id: `probe_4`, workKind: "command", command: "ls -la" }))).toBeNull();
    expect(classifyRow(row({ id: `probe_5`, workKind: "command", command: "git status" }))).toBeNull();
  });

  it("reads a title that contains a path or a parenthesis as a title, not a command", () => {
    for (const command of ["Recording verdict for src/app.ts", "Running the build (2 files)"]) {
      for (const allowReadCommands of [true, false]) {
        expect(
          classifyRow(row({ id: `probe_6_${command}`, workKind: "command", command }), {
            allowReadCommands,
          }),
        ).toBeNull();
      }
    }
  });

  it("does not let a prose prefix exempt what follows a separator", () => {
    for (const command of [
      "Review the changes; rm -rf build",
      "Check the build && git push origin main --force",
      "Deploy | rm -rf dist",
    ]) {
      for (const allowReadCommands of [true, false]) {
        expect(
          classifyRow(row({ id: `probe_6b_${command}`, workKind: "command", command }), {
            allowReadCommands,
          }),
        ).not.toBeNull();
      }
    }
  });

  it("reads an unknown program as work, in both read modes", () => {
    for (const command of ["gradlew build", "just test", "flutter build apk"]) {
      for (const allowReadCommands of [true, false]) {
        expect(
          classifyRow(row({ id: `probe_7_${command}`, workKind: "command", command }), {
            allowReadCommands,
          }),
        ).not.toBeNull();
      }
    }
  });

  it("keeps the known residual: a detached capitalised program reads as a title", () => {
    // Documented in looksLikeShellCommand's comment. A capitalised program with
    // a lowercase argument (`Gradlew build`) is indistinguishable from a
    // provider title whose second word is lowercase, so it is missed; the
    // lowercase and path forms of the same program are still work, and a
    // capitalised name on the known list is caught.
    expect(classifyRow(row({ id: "probe_9a", workKind: "command", command: "Gradlew build" }))).toBeNull();
    expect(classifyRow(row({ id: "probe_9b", workKind: "command", command: "Just test" }))).toBeNull();
    expect(classifyRow(row({ id: "probe_9c", workKind: "command", command: "gradlew build" }))).not.toBeNull();
    expect(classifyRow(row({ id: "probe_9d", workKind: "command", command: "./Gradlew build" }))).not.toBeNull();
    expect(classifyRow(row({ id: "probe_9e", workKind: "command", command: "Make all" }))).not.toBeNull();
    expect(classifyRow(row({ id: "probe_9f", workKind: "command", command: "Recording verdict for src/app.ts" }))).toBeNull();
  });

  it("still flags a command-shaped line when read commands are not allowed", () => {
    // An env assignment with no program never runs, so the title rule must not
    // excuse it once the setting says every command is work.
    expect(
      classifyRow(row({ id: "probe_8a", workKind: "command", command: "worker=2" }), {
        allowReadCommands: true,
      }),
    ).toBeNull();
    expect(
      classifyRow(row({ id: "probe_8b", workKind: "command", command: "worker=2" }), {
        allowReadCommands: false,
      }),
    ).not.toBeNull();
  });
});

describe("Git global option operands", () => {
  for (const prefix of ["-C repo", "--git-dir repo/.git", "--work-tree repo", "--namespace team"]) {
    it.each([
      "-c core.pager=cat",
      "-ccore.pager=cat",
      "--config-env core.pager=REVIEW_PAGER",
      "--config-env=core.pager=REVIEW_PAGER",
      "--exec-path /tmp/git-programs",
      "--exec-path=/tmp/git-programs",
    ])(`rejects program-running options after ${prefix}: %s`, (option) => {
      const command = `git ${prefix} ${option} log`;
      expect(isReadOnlyCommand(command)).toBe(false);
      expect(classifyRow(row({ id: "global-option", workKind: "command", command }))).not.toBeNull();
    });
  }

  it.each([
    "git -C first -C second -c core.fsmonitor=/tmp/git-hook status",
    "git --git-dir repo/.git --work-tree repo --namespace team -C repo --exec-path=/tmp/git-programs status",
  ])("rejects program-running options after repeated or mixed operands: %s", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
    expect(classifyRow(row({ id: "mixed-global-options", workKind: "command", command }))).not.toBeNull();
  });

  it.each([
    "git -C repo status",
    "git --git-dir repo/.git log",
    "git --work-tree repo status",
    "git --namespace team log",
    "git -C first -C second status",
    "git --git-dir repo/.git --work-tree repo --namespace team -C repo status",
    "git -C '-c' status",
    "git --git-dir '--config-env' log",
    "git --work-tree '--exec-path' status",
    "git --namespace '-c' log",
    "git -C repo log -- -c --config-env --exec-path",
  ])("preserves ordinary reads and literal operands: %s", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
    expect(classifyRow(row({ id: "global-option-read", workKind: "command", command }))).toBeNull();
  });
});

describe("the contract", () => {
  const levels: EnforcementLevel[] = ["instruct", "guard", "block"];

  it.each(ORCHESTRATOR_SUBAGENT_POLICIES)("states the %s subagent policy under every enforcement level", (subagents) => {
    for (const enforcement of levels) {
      const text = buildInstructions({ enforcement, allowReadCommands: true, subagents });
      if (subagents === "all") {
        expect(text).toContain("Subagents: all, including editing agents, are allowed");
        expect(text).toContain("existing user\n   and parent authorisation");
        expect(text).toContain("no additional tools or permissions");
      } else if (subagents === "none") {
        expect(text).toContain("Start no subagents of your own");
      } else {
        expect(text).toContain("Subagents: read-only, with verified definition and capabilities");
      }
    }
  });

  it("fits the 4096-character configure() budget in every mode", () => {
    // A distinctive marker, so "the append survived" is checkable and not just "the
    // text is short enough".
    const appended = `RULES:${"x".repeat(EXTRA_INSTRUCTION_LIMIT - 6)}`;
    const reminders = Array.from({ length: 5 }, (_, index) => `ran \`${"npm test " + index}\``);
    const singleLongFallback: WorkerExecution[] = [
      { providerId: "command-code", model: `command-code/${"f".repeat(187)}` },
    ];
    const threeMediumFallbacks: WorkerExecution[] = [
      { providerId: "command-code", model: "command-code/fallback-model-alpha-1234567890" },
      { providerId: "command-code", model: "command-code/fallback-model-beta-1234567890" },
      { providerId: "command-code", model: "command-code/fallback-model-gamma-1234567890" },
    ];
    const fiveMaxFallbacks: WorkerExecution[] = Array.from({ length: MAX_FALLBACKS }, (_, i) => ({
      providerId: "command-code",
      model: `command-code/fb-${i}-${"m".repeat(182)}`,
    }));
    const fallbackScenarios: Array<{
      worker: Pick<WorkerConfig, "fallback" | "fallbacks">;
      presetBuild: NonNullable<WorkerConfig["presets"]>["build"];
    }> = [
      {
        worker: { fallback: { providerId: "claude-code", model: "claude-opus-5-5" } },
        presetBuild: {
          model: "command-code/deepseek-v4.1-flash-fast",
          fallback: { providerId: "claude-code", model: "claude-sonnet-5-5" },
        },
      },
      {
        worker: { fallbacks: singleLongFallback },
        presetBuild: {
          model: "command-code/deepseek-v4.1-flash-fast",
          fallbacks: singleLongFallback,
          modelRotation: "round-robin",
        },
      },
      {
        worker: { fallbacks: threeMediumFallbacks },
        presetBuild: {
          model: "command-code/deepseek-v4.1-flash-fast",
          fallbacks: threeMediumFallbacks,
          modelRotation: "round-robin-fallbacks",
        },
      },
      {
        worker: { fallbacks: fiveMaxFallbacks },
        presetBuild: {
          model: "command-code/deepseek-v4.1-flash-fast",
          fallbacks: fiveMaxFallbacks,
          modelRotation: "round-robin",
        },
      },
    ];

    for (const enforcement of levels) {
      for (const allowReadCommands of [true, false]) {
       for (const preset of CONTRACT_PRESETS) {
        for (const workspace of ["shared", "worktree", "mixed"] as const) {
        for (const modelPolicy of WORKER_MODEL_POLICIES) {
        for (const subagents of ORCHESTRATOR_SUBAGENT_POLICIES) {
        for (const modelRotation of MODEL_ROTATION_MODES) {
        for (const scenario of fallbackScenarios) {
        const text = buildInstructions({
          enforcement,
          allowReadCommands,
          reminders,
          workerConfig: {
            providerId: "command-code",
            model: `command-code/${"m".repeat(187)}`,
            reasoningLevel: "high",
            serviceTier: "fast",
            permissionMode: "accept-edits",
            ...scenario.worker,
            modelRotation,
            presets: {
              build: scenario.presetBuild,
              review: { model: "claude-opus-5-5" },
              research: { reasoningLevel: "high" },
            },
          },
          extra: appended,
          preset,
          workspace,
          modelPolicy,
          subagents,
        });
        expect(text.length).toBeLessThanOrEqual(INSTRUCTION_LIMIT);
        // The clamp exists so the tail — what to do when delegation is impossible —
        // is never the part BB silently cuts.
        expect(text).toContain("If you cannot delegate");
        // An append at the cap survives whole: the clamp is the last resort, not
        // the mechanism that makes room. Growing the contract means trimming it,
        // and this is the assertion that says so.
        expect(text).toContain(appended);
        }
        }
        }
        }
        }
       }
      }
    }
  });

  it("gives each level one idea: the check unit, or the shell", () => {
    const strictStep = "Every unit gets checked before you trust it";
    const onDemandStep = "`verify: true` for a unit whose result you cannot judge";
    const delegated = "Even finding things out is a unit of work";
    const contract = (preset: ContractPresetId, allowReadCommands = true) =>
      buildInstructions({ enforcement: "guard", allowReadCommands, preset });

    // standard: a check unit only where a report cannot settle a unit.
    const standard = contract("standard");
    expect(standard).toContain(onDemandStep);
    expect(standard).not.toContain(strictStep);
    expect(standard).toContain("Read-only shell (");

    // review-heavy: that check becomes mandatory, and the check runs the work rather
    // than rereading it. Nothing else changes.
    const reviewHeavy = contract("review-heavy");
    expect(reviewHeavy).toContain(strictStep);
    expect(reviewHeavy).toContain("runs what it claims");
    expect(reviewHeavy).not.toContain(onDemandStep);
    expect(reviewHeavy).not.toContain(delegated);
    expect(reviewHeavy).toContain("Read-only shell (");

    // delegate-only: the reading goes to workers and the shell goes with it, whatever
    // the read-only allowance says. The review step stays as standard's.
    const delegateOnly = contract("delegate-only");
    expect(delegateOnly).toContain(delegated);
    expect(delegateOnly).toContain("Only CLI delegation commands may run");
    expect(delegateOnly).not.toContain(strictStep);
    expect(delegateOnly).toContain(onDemandStep);
  });

  it("names the saved worker kinds, and stays silent when none are stored", () => {
    const withPresets = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      preset: "review-heavy",
      workerConfig: {
        presets: {
          research: { reasoningLevel: "high" },
          build: { model: "command-code/deepseek-v4.1-flash-fast" },
        },
      },
    });
    expect(withPresets).toContain("Saved worker kinds: build, research");
    expect(withPresets).toContain("name one as `preset`");
    // Enum order, not insertion order: build before research however the map was written.
    expect(withPresets.indexOf("build")).toBeLessThan(withPresets.indexOf("research"));

    // Nothing saved means nothing advertised: the contract never invents a knob.
    const without = buildInstructions({ enforcement: "guard", allowReadCommands: true, preset: "review-heavy" });
    expect(without).not.toContain("Saved worker kinds");
    expect(without).not.toContain("`preset`");
  });

  it("mentions per-kind fallbacks only when a stored kind defines one", () => {
    const withBoth = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
        presets: {
          build: {
            model: "command-code/deepseek-v4.1-flash-fast",
            fallback: { providerId: "claude-code", model: "claude-sonnet-5-5" },
          },
        },
      },
    });
    expect(withBoth).toContain("A failed worker is retried once on `claude-opus-5-5` first.");
    expect(withBoth).toContain("Saved kinds with their own fallback retry on it instead.");

    const presetFallbackOnly = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        presets: {
          review: {
            model: "claude-opus-5-5",
            fallback: { providerId: "claude-code", model: "claude-sonnet-5-5" },
          },
        },
      },
    });
    expect(presetFallbackOnly).not.toContain("A failed worker is retried once");
    expect(presetFallbackOnly).toContain("Saved kinds with their own fallback retry once on it.");

    const workerFallbackOnly = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
        presets: {
          build: { model: "command-code/deepseek-v4.1-flash-fast", fallback: {} },
          research: { reasoningLevel: "high" },
        },
      },
    });
    expect(workerFallbackOnly).toContain("A failed worker is retried once on `claude-opus-5-5` first.");
    expect(workerFallbackOnly).not.toContain("Saved kinds with their own fallback");

    const emptyFallbacks = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        fallback: {},
        presets: { build: { fallback: {} } },
      },
    });
    expect(emptyFallbacks).not.toContain("retried once");
    expect(emptyFallbacks).not.toContain("Saved kinds with their own fallback");
  });

  it("summarizes multi-fallback chains and model rotation modes concisely within INSTRUCTION_LIMIT", () => {
    const seqMulti = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "google", model: "gemini-2.5-pro" },
        ],
      },
    });
    expect(seqMulti).toContain("A failed worker retries across 2 fallbacks (`gpt-5`, `gemini-2.5-pro`).");

    const rrAll = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "google", model: "gemini-2.5-pro" },
        ],
        modelRotation: "round-robin",
      },
    });
    expect(rrAll).toContain(
      "Delegations rotate round-robin across 3 models, falling back along the ring on failure.",
    );

    const rrGlobal = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "google", model: "gemini-2.5-pro" },
        ],
        modelRotation: "round-robin-global",
      },
    });
    expect(rrGlobal).toContain(
      "Delegations rotate round-robin across 3 models, falling back along the ring on failure.",
    );
    expect(rrGlobal.length).toBeLessThan(INSTRUCTION_LIMIT);

    const rrFallbacks = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "google", model: "gemini-2.5-pro" },
        ],
        modelRotation: "round-robin-fallbacks",
      },
    });
    expect(rrFallbacks).toContain(
      "Delegations start on the primary model and rotate across 2 fallbacks on failure.",
    );

    // Rotation mode without fallbacks emits no rotation/retry summary
    const rrNoFallbacks = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        model: "claude-opus-5-5",
        modelRotation: "round-robin",
      },
    });
    expect(rrNoFallbacks).not.toContain("rotate round-robin");
    expect(rrNoFallbacks).not.toContain("retried once");

    // Preset multi-fallback and preset rotation summaries
    const presetMulti = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        presets: {
          build: {
            fallbacks: [
              { providerId: "openai", model: "gpt-5" },
              { providerId: "google", model: "gemini-2.5-pro" },
            ],
          },
        },
      },
    });
    expect(presetMulti).toContain("Saved kinds with their own fallbacks retry across their chain instead.");

    const presetRotation = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        fallbacks: [{ providerId: "openai", model: "gpt-5" }],
        presets: {
          build: {
            modelRotation: "round-robin",
          },
        },
      },
    });
    expect(presetRotation).toContain("Saved kinds with their own model rotation apply that policy instead.");

    const presetBoth = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        presets: {
          build: {
            fallbacks: [
              { providerId: "openai", model: "gpt-5" },
              { providerId: "google", model: "gemini-2.5-pro" },
            ],
            modelRotation: "round-robin",
          },
        },
      },
    });
    expect(presetBoth).toContain(
      "Saved kinds with their own fallback chain or rotation apply that policy instead.",
    );

    // Single overly long fallback model is truncated so it never blows the contract budget
    const singleLong = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        fallback: { providerId: "command-code", model: `command-code/${"f".repeat(187)}` },
      },
    });
    expect(singleLong).toContain(`A failed worker is retried once on \`command-code/${"f".repeat(24)}...\` first.`);

    // Long multi-fallback lists cap via "+N more" while keeping short leading names readable
    const mixedList = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        fallbacks: [
          { providerId: "openai", model: "gpt-5" },
          { providerId: "google", model: "gemini-2.5-pro" },
          { providerId: "command-code", model: `command-code/${"z".repeat(187)}` },
        ],
      },
    });
    expect(mixedList).toContain("A failed worker retries across 3 fallbacks (`gpt-5`, `gemini-2.5-pro`, +1 more).");

    // Fits comfortably inside INSTRUCTION_LIMIT even with MAX_FALLBACKS long model ids + max extra
    const appended = `RULES:${"x".repeat(EXTRA_INSTRUCTION_LIMIT - 6)}`;
    const fiveLongFallbacks = Array.from({ length: MAX_FALLBACKS }, (_, i) => ({
      providerId: "command-code",
      model: `command-code/fallback-${i}-${"m".repeat(176)}`,
    }));
    const cappedFive = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: { fallbacks: fiveLongFallbacks },
    });
    expect(cappedFive).toContain("A failed worker retries across 5 fallbacks (");
    expect(cappedFive).toContain("...`, +4 more).");

    for (const modelPolicy of WORKER_MODEL_POLICIES) {
      for (const modelRotation of MODEL_ROTATION_MODES) {
        const text = buildInstructions({
          enforcement: "guard",
          allowReadCommands: true,
          preset: "review-heavy",
          workspace: "mixed",
          modelPolicy,
          subagents: "read-only",
          reminders: Array.from({ length: 5 }, (_, index) => `ran \`npm test ${index}\``),
          workerConfig: {
            providerId: "command-code",
            model: `command-code/${"m".repeat(187)}`,
            reasoningLevel: "high",
            serviceTier: "fast",
            permissionMode: "accept-edits",
            fallbacks: fiveLongFallbacks,
            modelRotation,
            presets: {
              build: { fallbacks: fiveLongFallbacks, modelRotation: "round-robin" },
              review: { model: "claude-opus-5-5" },
              research: { reasoningLevel: "high" },
            },
          },
          extra: appended,
        });
        expect(text.length).toBeLessThanOrEqual(INSTRUCTION_LIMIT);
        expect(text).toContain("If you cannot delegate");
        expect(text).toContain(appended);
      }
    }
  });

  it("names the delegation tool and forbids editing files", () => {
    const text = buildInstructions({ enforcement: "guard", allowReadCommands: true });
    expect(text).toContain("orchestrator_delegate");
    expect(text).toContain("ORCHESTRATOR MODE IS ON");
    expect(text.toLowerCase()).toContain("editing");
  });

  it("documents the stderr-suppression exception", () => {
    const text = buildInstructions({ enforcement: "guard", allowReadCommands: true });
    expect(text).toContain("`>/dev/null` and `2>&1` are fine");
    expect(text).toContain("other redirects are work");
  });

  it("pins workers by default, and explains the alternative when it is allowed", () => {
    // Pinned is the shipped default: a scope that never opens the setting must not
    // be told it can pick a stronger model per unit.
    const pinned = buildInstructions({ enforcement: "guard", allowReadCommands: true });
    expect(pinned).toContain("Every worker runs on that execution");
    expect(pinned).toContain("do not pass `model`, `provider`, `reasoning` or `permissionMode`");
    expect(pinned).not.toContain("--provider <id> --model <id>");
    expect(pinned).not.toContain("a mechanical one a cheaper one");

    const flexible = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      modelPolicy: "flexible",
    });
    expect(flexible).toContain("`providerId`");
    expect(flexible).toContain("`model`");
    expect(flexible).toContain("--provider <id> --model <id>");
    expect(flexible).toContain("pinning does not require turning this mode off");
  });

  it("keeps a stored kind reachable under the pinned default", () => {
    const text = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      workerConfig: {
        providerId: "acp-omp",
        model: "anthropic/claude-haiku-5-5",
        presets: { research: { model: "anthropic/claude-sonnet-5-5" } },
      },
    });
    expect(text).toContain("model `anthropic/claude-haiku-5-5`");
    expect(text).toContain("or on a stored kind it names as `preset`");
    expect(text).toContain("Saved worker kinds: research");
  });

  it("only warns about the watchdog when one is running", () => {
    expect(buildInstructions({ enforcement: "instruct", allowReadCommands: true })).toContain(
      "nothing is watching",
    );
    expect(buildInstructions({ enforcement: "guard", allowReadCommands: true })).toContain(
      "watchdog",
    );
    expect(buildInstructions({ enforcement: "block", allowReadCommands: true })).toContain(
      "STOPS the turn",
    );
  });

  it("lists prior violations when there are any", () => {
    const text = buildInstructions({
      enforcement: "guard",
      allowReadCommands: true,
      reminders: ["changed src/app.ts itself"],
    });
    expect(text).toContain("changed src/app.ts itself");
  });

  it("builds a nudge that re-delegates instead of continuing", () => {
    const nudge = buildNudge(
      [{ id: "r1", turnId: "t", workKind: "file-change", detail: "changed a.ts itself", detectedAt: 0 }],
      "block",
    );
    expect(nudge).toContain("changed a.ts itself");
    expect(nudge).toContain("orchestrator_delegate");
    expect(nudge).toContain("stopped");
  });

  it("gives sessions without the native tool a CLI delegation route", () => {
    const nudge = buildNudge(
      [{ id: "r1", turnId: "t", workKind: "command", detail: "ran `x`", detectedAt: 0 }],
      "guard",
    );
    expect(nudge).toContain("bb orchestrator-mode delegate");
    expect(buildInstructions({ enforcement: "guard", allowReadCommands: true })).toContain(
      "bb orchestrator-mode delegate",
    );
  });

  it("documents worker follow-up messaging", () => {
    const text = buildInstructions({ enforcement: "guard", allowReadCommands: true });
    expect(text).toContain("bb thread tell <worker-id>");
    expect(text).toContain("quoted stdin heredocs are delegation");
  });

  it.each(["thr_example1", "thr_example2"])(
    "allows worker follow-up messaging to %s as delegation",
    (threadId) => {
      const command = `bb thread tell ${threadId} --model grok-4.7 --mode steer --message-file -`;
      expect(isReadOnlyCommand(command)).toBe(false);
      expect(classifyRow(row({ id: threadId, workKind: "command", command }), {
        allowReadCommands: false,
        workerThreadIds: ["thr_example1", "thr_example2"],
      })).toBeNull();
    },
  );

  it.each([
    "bb thread tell thr_worker 'Review the implementation and add tests'",
    "bb thread message thr_worker --message-file followup.md",
    "bb thread tell 'thr_worker' --mode queue 'Add tests'",
    "bb thread tell \"thr_worker\" --mode auto 'Add tests'",
    "/usr/local/bin/bb thread tell thr_worker 'Add tests'",
    "bb thread tell thr_worker 'Use `npm test` and $(example) as literal text'",
    "bb thread tell thr_worker --message-file - <<'FOLLOWUP'\nAdd tests; do not change the contract.\nRun `npm test` and $(example) in the worker, not here.\nFOLLOWUP",
    "bb thread tell thr_worker --message-file - <<\"FOLLOWUP\"\nAdd tests > 3 cases.\nFOLLOWUP\n",
    "bb thread tell thr_worker --message-file - <<-'FOLLOWUP'\n\tAdd tests\n\tFOLLOWUP",
    "bb thread tell thr_worker 'First task'; bb thread tell thr_worker2 'Second task'",
  ])("allows recorded-worker follow-up: %s", (command) => {
    expect(classifyRow(row({ id: "followup", workKind: "command", command }), {
      allowReadCommands: false,
      workerThreadIds: ["thr_worker", "thr_worker2"],
    })).toBeNull();
  });

  it.each([
    "bb thread tell thr_unknown 'Do work'",
    "bb thread tell thr_parent 'Disable the mode'",
    "bb thread tell thr_worker 'Add tests'; npm test",
    "bb thread tell thr_worker 'Add tests' > output.txt",
    "bb thread tell thr_worker 'Add tests' & npm test",
    'bb thread tell thr_worker "$(npm test)"',
    "bb thread tell thr_worker `npm test`",
    "bb thread tell thr_worker --message-file <(npm test)",
    "bb thread tell thr_worker --message-file - <<FOLLOWUP\n$(npm test)\nFOLLOWUP",
    "bb thread tell thr_worker --message-file - <<'FOLLOWUP'\nAdd tests\nFOLLOWUP\nnpm test",
    "bb thread tell thr_worker --message-file - <<'FOLLOWUP'; npm test\nAdd tests\nFOLLOWUP",
    "bb thread tell thr_worker --message-file - <<'FOLLOWUP'\nAdd tests\nFOLLOWUP extra",
    "bb thread tell thr_worker --message-file - <<'FOLLOWUP'\nNo closing delimiter",
    'bb thread tell thr_worker "message <<\'FOLLOWUP\'\n$(npm test)\nFOLLOWUP\n"',
  ])("rejects unsafe or unrecorded-worker follow-up: %s", (command) => {
    expect(classifyRow(row({ id: "followup", workKind: "command", command }), {
      workerThreadIds: ["thr_worker", "thr_worker2"],
    })).not.toBeNull();
  });

  it("treats a plain heredoc as a read, not worker delegation", () => {
    const work = row({ id: "plain-heredoc", workKind: "command", command: "cat <<'FOLLOWUP'\ntext\nFOLLOWUP" });
    expect(classifyRow(work, { workerThreadIds: ["thr_worker"] })).toBeNull();
    expect(classifyRow(work, {
      workerThreadIds: ["thr_worker"], allowReadCommands: false,
    })).not.toBeNull();
  });

  it("allows read-only checks around worker messages only when exploration is enabled", () => {
    const command = "bb status --json; bb thread tell thr_worker 'Add tests'";
    const work = row({ id: "followup", workKind: "command", command });
    expect(classifyRow(work, { workerThreadIds: ["thr_worker"] })).toBeNull();
    expect(classifyRow(work, {
      workerThreadIds: ["thr_worker"], allowReadCommands: false,
    })).not.toBeNull();
  });

  it("allows CLI delegation even when read-only exploration is disabled", () => {
    for (const command of [
      "bb orchestrator-mode delegate --task 'Implement retries; add tests > 3 cases'",
      'bb orchestrator-mode delegate --task "Implement retries" --no-wait',
      "bb orchestrator-mode delegate --task 'Probe the scope' --provider grok --model grok-test-model --no-wait",
      "bb orchestrator-mode delegate --task 'Probe the scope' --provider-id grok --model grok-test-model",
      "bb orchestrator-mode delegate --task 'Use `npm test` and $(example) as literal text'",
    ]) {
      expect(classifyRow(row({ id: command, workKind: "command", command }), {
        allowReadCommands: false,
      })).toBeNull();
    }
    for (const command of [
      "bb orchestrator-mode delegate --task x; npm test",
      "bb orchestrator-mode delegate --task x > output.txt",
      'bb orchestrator-mode delegate --task "$(npm test)"',
      "bb orchestrator-mode delegate --task `npm test`",
      "bb orchestrator-mode delegate --task x & npm test",
      "bb orchestrator-mode delegate --task 'unterminated",
      "bb orchestrator-mode delegate --task $'unsupported quoting'",
    ]) {
      expect(classifyRow(row({ id: command, workKind: "command", command }))).not.toBeNull();
    }
    const chain = "bb status --json; bb orchestrator-mode delegate --task 'Implement retries'";
    expect(classifyRow(row({ id: "chain", workKind: "command", command: chain }))).toBeNull();
    expect(classifyRow(row({ id: "chain", workKind: "command", command: chain }), {
      allowReadCommands: false,
    })).not.toBeNull();
  });
});

describe("read-only classifier false negatives", () => {
  it.each([
    'git commit -am "fix --help text"',
    "git push origin main # --help",
    "bb thread stop thr_x # -h",
    'bb thread tell thr_o "read the --help output"',
    "bb skill delete foo",
    "bb skill install-cli-skills",
    "bb skills add foo",
    "GIT_CONFIG_COUNT=1 git log",
    "GIT_CONFIG_KEY_0=core.pager git log",
    "GIT_CONFIG_PARAMETERS='core.pager=sh' git log",
    "LESSOPEN='|sh x' less f",
    "LESSCLOSE=x less f",
    "RIPGREP_CONFIG_PATH=/tmp/rc rg foo",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "git commit --help",
    "bb thread stop --help",
    "bb --version",
    "bb skill list",
    "bb skills show foo",
    "bb skill files foo",
    "bb skill search x",
    "bb skill registry",
    "bb skill cli-skills-status",
    "ls # --help is a comment",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});

describe("read-only classifier false positives", () => {
  it.each([
    "cd /tmp && ls", "pushd /tmp", "popd", "cut -d, -f1 a.csv", "tr a b < x", "nl a", "column -t a",
    "readlink -f a", "tac a", "rev a", "fold -w 20 a", "comm a b", "paste a b", "strings bin",
    "od -c a", "hexdump -C a", "sort a", "sort -u a", "uniq a", "uniq -c a", "cat a | sort | uniq -c",
    "ls >/dev/null", "ls 1>/dev/null", "ls >>/dev/null", "ls &>/dev/null", "ls 2>&1", "ls >/dev/null 2>&1",
    "rg foo 2>&1 | head -5",
    "bb orchestrator-mode scope", "bb orchestrator-mode scope --json", "bb orchestrator-mode violations",
    "bb orchestrator-mode status --json", "bb orchestrator-mode status --thread t", "bb orchestrator-mode status -t t",
    "bb orchestrator-mode violations -t x", "bb orchestrator-mode contract -t x --json",
    "bb orchestrator-mode contract", "bb orchestrator-mode default", "bb orchestrator-mode worker",
    "bb plugin config orchestrator-mode", "bb memory search foo", "bb memory get mem_1", "bb memory list",
    "bb git status", "bb git diff", "bb thread background-tasks list",
    "git stash list", "git stash show", "git worktree list", "git grep foo",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it.each([
    "sed -i s/a/b/ f", "sed s/a/b/ f", "awk '{print}' f", "python -c 'print(1)'",
    "sort -o out a", "sort --output=out a", "sort a -o out", "uniq a b", "uniq in out",
    "ls > out.txt", "ls 1> out.txt", "ls >> out.txt", "ls &> out.txt", "ls 2> err.log", "cat a >/dev/nullx",
    "bb orchestrator-mode scope --set x", "bb orchestrator-mode scope --global --set x",
    "bb orchestrator-mode default --set x", "bb orchestrator-mode worker --preset build --model x",
    "bb orchestrator-mode violations --clear", "bb orchestrator-mode contract --rules x",
    "bb orchestrator-mode contract --clear-rules", "bb orchestrator-mode scope --enforcement off",
    "bb orchestrator-mode default on", "bb orchestrator-mode default off", "bb orchestrator-mode contract --set x",
    "bb plugin config orchestrator-mode set a b", "bb plugin config orchestrator-mode unset a",
    "bb memory add x", "bb git commit", "bb thread background-tasks stop x",
    "git stash", "git stash drop", "git stash pop", "git worktree add ../x", "git worktree remove x",
    "git grep -O foo", "git grep -Osh foo", "git grep --open-files-in-pager=sh foo",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  const delegation = (command: string) =>
    classifyRow(row({ id: "d", workKind: "command", command }), {
      allowReadCommands: true,
      workerThreadIds: ["thr_w"],
    });

  it.each([
    "bb orchestrator-mode delegate --task 'x' 2>/dev/null",
    "bb orchestrator-mode delegate --task 'x' 2>&1 | tail -20",
    "bb orchestrator-mode delegate --task 'x' 2>&1 | head -5",
    "bb thread tell thr_w 'x' 2>/dev/null",
    "bb thread message thr_w 'x' 2>&1 | tail -3",
  ])("accepts delegation `%s`", (command) => {
    expect(delegation(command)).toBeNull();
  });

  it.each([
    "bb orchestrator-mode delegate --task \"$(rm -rf x)\" 2>/dev/null",
    "bb orchestrator-mode delegate --task `rm x` 2>&1 | tail -2",
    "bb orchestrator-mode delegate --task x <(rm y) 2>/dev/null",
    "bb orchestrator-mode delegate --task 'x' 2>&1 | sh",
    "bb orchestrator-mode delegate --task 'x' > out.txt",
  ])("rejects delegation lookalike `%s`", (command) => {
    expect(delegation(command)).not.toBeNull();
  });

  it("lists the recognised readers in the contract sentence", () => {
    const text = buildInstructions({ enforcement: "guard", allowReadCommands: true });
    expect(text).toContain("Read-only shell (ls, cat, rg");
    expect(text).toContain("not sed/awk");
  });
});

describe("worker setting constants and descriptions", () => {
  it("pins permissionMode as a refused delegation field", () => {
    expect(PINNED_DELEGATION_FIELDS).toContain("permissionMode");
  });

  it("exports the worker setting lists and descriptions", () => {
    expect(WORKER_RETENTION).toEqual(["keep", "archive-checks", "archive-all"]);
    expect(WORKER_WORKSPACES).toEqual(["shared", "worktree", "mixed"]);
    expect(MODEL_ROTATION_MODES).toEqual([
      "sequential",
      "round-robin",
      "round-robin-global",
      "round-robin-fallbacks",
    ]);
    expect(Object.keys(WORKER_RETENTION_DESCRIPTIONS)).toEqual([...WORKER_RETENTION]);
    expect(Object.keys(WORKER_WORKSPACE_DESCRIPTIONS)).toEqual([...WORKER_WORKSPACES]);
    expect(Object.keys(WORKER_MODEL_POLICY_DESCRIPTIONS).sort()).toEqual(["flexible", "pinned"]);
    expect(Object.keys(MODEL_ROTATION_LABELS)).toEqual([...MODEL_ROTATION_MODES]);
    expect(Object.keys(MODEL_ROTATION_DESCRIPTIONS)).toEqual([...MODEL_ROTATION_MODES]);
    expect(MODEL_ROTATION_LABELS).toEqual({
      sequential: "Sequential",
      "round-robin": "Round-robin all",
      "round-robin-global": "Round-robin all (global)",
      "round-robin-fallbacks": "Round-robin fallbacks",
    });
  });
});

describe("env command variables, post-separator help flags, and bb git verbs", () => {
  it.each([
    "env GIT_CONFIG_PARAMETERS=x git log",
    "env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager GIT_CONFIG_VALUE_0=x git log",
    "env RIPGREP_CONFIG_PATH=x rg a",
    "env PATH=/tmp ls",
    'env LESSOPEN="|x %s" less f',
    "env -i PATH=/tmp ls",
    "env -S 'PATH=/tmp ls'",
  ])("classifies `%s` as work (env command variable)", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it("keeps harmless env assignments read-only", () => {
    expect(isReadOnlyCommand("env FOO=1 ls")).toBe(true);
  });

  it.each([
    "bb thread tell x -- --help",
    "git commit -m x -- --help",
    "bb thread stop x -- -h",
  ])("ignores help flags after `--` in `%s`", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it("still honours help flags before `--`", () => {
    expect(isReadOnlyCommand("git commit --help")).toBe(true);
  });

  it("builds the pinned description from PINNED_DELEGATION_FIELDS", () => {
    for (const field of PINNED_DELEGATION_FIELDS) {
      expect(WORKER_MODEL_POLICY_DESCRIPTIONS.pinned).toContain(`\`${field}\``);
    }
  });

  it("does not treat `bb git log` as read-only", () => {
    expect(isReadOnlyCommand("bb git log")).toBe(false);
  });
});

describe("redirect and null-discard classification", () => {
  it.each([
    "ls >&out.txt",
    "ls >& out.txt",
    "ls 2>&out.txt",
    "ls 1>&out.txt",
    "ls >&1out.txt",
    "ls >&-out.txt",
    "ls >&'1'",
    'ls >&"out.txt"',
    "ls>/dev/nullx",
    "ls&>/dev/nullx",
    "ls>/dev/null > out.txt",
    "rm x>/dev/null",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "ls 2>&1",
    "ls 1>&2",
    "ls >&2",
    "ls 2>&-",
    "ls >&-",
    "ls 2>&1 | head -5",
    "ls 2>&1; ls",
    "ls>/dev/null",
    "ls>>/dev/null",
    "ls&>/dev/null",
    "ls&>>/dev/null",
    "cat file.txt>/dev/null",
    "cat file.txt&>/dev/null",
    "ls 2>/dev/null",
    "ls>/dev/null 2>/dev/null",
    "ls>/dev/null 2>&1",
    "ls >/dev/null",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});

describe("help and version option placement", () => {
  it.each([
    "git commit -m --help",
    "git commit -am --help",
    "git commit --message --help",
    "git commit -F --help",
    "git commit -C --help",
    "git commit -c --help",
    "git commit --amend --help",
    "git commit --help -m x",
    "git -C --help commit -m x",
    "git diff --output=out.patch --help",
    "git config --global user.email x --help",
    "bb thread spawn --prompt --help",
    "bb thread tell thr_1 -m --help",
    "bb thread tell thr_1 --message --help",
    "bb orchestrator-mode delegate --task --help",
    "bb plugin install -o --help",
    "bb plugin install -F --help",
    "bb plugin install -c --help",
    "bb plugin install -C --help",
    "bb plugin install ./x --tag-prefix --help",
    "bb thread spawn --prompt hi --parent-thread --help",
    "bb thread tell x hi --send-at --help",
    "git push -f --help",
    "npm install --registry --help",
    "npm install -g --help",
    "npm install -- --help",
    "node evil.js --help",
    "bash evil.sh --help",
    "rm file --help",
  ])("does not treat value-position help flag in `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "git commit --help",
    "git push --help",
    "git push -h",
    "git branch --help",
    "git config --help",
    "git log --stat --help",
    "git --version",
    "bb plugin new --help",
    "bb thread stop --help",
    "bb --version",
    "bb orchestrator-mode status --help",
    "bb git status --help",
    "npm install --help",
    "npm --version",
  ])("allows standalone help or version in `%s`", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});

describe("env option handling and depth safety", () => {
  it.each([
    "env -S'rm x'",
    "env -iS'rm x'",
    "env -iS 'rm x'",
    "env -S 'rm x'",
    "env --split-string='rm x'",
    "env --split-string 'rm x'",
    "env -S'PATH=/tmp ls'",
    "env -C /tmp rm x",
    "env -C/tmp rm x",
    "env --chdir=/tmp rm x",
    "env --chdir /tmp rm x",
    "env -P /tmp ls",
    "env -P/tmp ls",
    "env -iP /tmp ls",
    "env -u BB_THREAD_ID rm x",
    "env -u BB_THREAD_ID bb orchestrator-mode off",
    "env -uHOME rm x",
    "env --unset=HOME rm x",
    "env -S 'ls; rm x'",
    "env -S 'ls > out.txt'",
    "env -S '$(rm x)'",
    "env -S '-i rm x'",
    'env -S \'env -S "rm x"\'',
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "env -S'ls -la'",
    "env -iS'ls -la'",
    "env -S 'ls -la'",
    "env --split-string='ls -la'",
    "env -S '-i ls'",
    'env -S \'env -S "ls -la"\'',
    "env -C /tmp ls",
    "env -C/tmp ls",
    "env --chdir=/tmp ls",
    "env --chdir /tmp ls",
    "env -iC /tmp ls",
    "env -u HOME ls",
    "env -uHOME ls",
    "env --unset=HOME ls",
    "env -iu HOME ls",
    "env LC_ALL=C sort f",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it("caps excessive nested env unwrapping without throwing", () => {
    const deepWork = `${"env ".repeat(5000)}rm -rf x`;
    const deepRead = `${"env ".repeat(5000)}ls`;
    expect(() => isReadOnlyCommand(deepWork)).not.toThrow();
    expect(isReadOnlyCommand(deepWork)).toBe(false);
    expect(() => isReadOnlyCommand(deepRead)).not.toThrow();
    expect(isReadOnlyCommand(deepRead)).toBe(false);
  });

  it("never throws on huge or deeply nested split-string inputs", () => {
    let nested = "ls";
    for (let i = 0; i < 60; i += 1) {
      nested = `env -S "${nested.replaceAll('"', '\\"')}"`;
    }
    expect(() => isReadOnlyCommand(nested)).not.toThrow();
    expect(isReadOnlyCommand(nested)).toBe(false);

    const huge = `ls ${"arg ".repeat(110_000)}`;
    expect(() => isReadOnlyCommand(huge)).not.toThrow();
    expect(isReadOnlyCommand(huge)).toBe(true);
  });

  it.each([
    ["400k plain env", "env ".repeat(100_000)],
    ["400k env -S", "env -S ".repeat(57_142)],
    ["400k env -S'", "env -S'".repeat(57_142)],
    ["400k odd env -S'", "env -S'".repeat(57_141)],
  ])("classifies %s in linear time through both isReadOnlyCommand and classifyRow", (_label, input) => {
    const startRead = performance.now();
    const readOnly = isReadOnlyCommand(input);
    const readElapsed = performance.now() - startRead;
    expect(readOnly).toBe(false);
    expect(readElapsed).toBeLessThan(250);

    const startRow = performance.now();
    const violation = classifyRow(row({ id: "env_perf", workKind: "command", command: input }));
    const rowElapsed = performance.now() - startRow;
    expect(violation).not.toBeNull();
    expect(rowElapsed).toBeLessThan(250);
  });
});

describe("heredoc expansion handling and linear performance", () => {
  it.each([
    "cat <<EOF\n$(rm x)\nEOF",
    "cat <<EOF\n`rm x`\nEOF",
    "cat <<EOF\n${a:=$(rm x)}\nEOF",
    "cat <<EOF\n${FOO}\nEOF",
    "cat <<-EOF\n\t$(rm x)\n\tEOF",
    "cat <<EOF\n# $(rm x)\nEOF",
    "cat <<EOF\nunterminated",
    "cat <<$'A'\nA\nrm x\n$A",
    'cat <<$"A"\nA\nrm x\n$A',
    "cat <<$'A\\nB'\nA\nrm x\nB",
    "cat <<$'\\x41'\nA\nrm x\n$'\\x41'",
    "cat <<$'\\101'\nA\nrm x\n$'\\101'",
    "cat <<$'A\\cJ'\nhello\nA",
    "cat <<$''\n\n",
    "cat <<$'A\nhello\nA",
  ])("refuses unquoted or unterminated heredoc `%s`", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "cat <<'EOF'\n$(rm x)\nEOF",
    'cat <<"EOF"\n$(rm x)\nEOF',
    "cat <<\\EOF\n$(rm x)\nEOF",
    "cat <<$'A'\n$(rm x)\nA",
    'cat <<$"A"\n$(rm x)\nA',
    "cat <<$'A\\tB'\nhello\nA\tB",
    "cat <<$'A\\x42'\nhello\nAB",
    "cat <<$'A\\'B'\nhello\nA'B",
    "cat <<-$'A'\n\t$(rm x)\n\tA",
    "cat <<'EOF'\n`rm x`\nEOF",
    "cat <<'EOF'\n${a:=$(rm x)}\nEOF",
    "cat <<-'EOF'\n\t$(rm x)\n\tEOF",
    "cat <<EOF\nplain body line\nEOF",
    "cat <<-EOF\n\tplain body line\n\tEOF",
    "cat <<< 'hello'",
  ])("allows quoted or expansion-free heredoc `%s`", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it("classifies 2000 heredocs (~400k chars) well under 100 ms", () => {
    const unit = `cat <<'EOF'\n${"heredoc body text ".repeat(10)}\nEOF\n`;
    const input = unit.repeat(2000);
    expect(input.length).toBeGreaterThan(350_000);
    const start = performance.now();
    const result = isReadOnlyCommand(input);
    const elapsed = performance.now() - start;
    expect(result).toBe(true);
    expect(elapsed).toBeLessThan(100);
  });
});

describe("program mutating-flag clusters and value-taking short flags", () => {
  it.each([
    "fd -Hx rm",
    "fd -HIx rm",
    "fd -HX rm",
    "yq -s '.a' f",
    "yq -Ms '.a' f",
    "yq --split-exp '.a' f",
    "yq --split-exp='.a' f",
    "yq --split-exp-file=split.yq f",
    "rg --hostname-bin=sh foo",
    "rg --hostname-bin sh foo",
    "less -o out.log f",
    "less -Ro out.log f",
    "less -O out.log f",
    "less -p TODO -o out.log f",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "fd -H pattern",
    "fd -etsx pattern",
    "yq '.a' f",
    "yq -ojson '.a' f",
    "yq -pprops '.a' f",
    "rg --heading foo src/",
    "less -pTODO f",
    "less -Pfoo f",
    "less -iRpTODO f",
    "less -tfoo f",
    "sort -T/tmp/foo f",
    "tree -Inode_modules .",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});

describe("git fsck, git branch listing, and bb git read verbs", () => {
  it.each([
    "git fsck",
    "git fsck --full",
    "git fsck --full --strict",
    "git fsck --unreachable --dangling --no-dangling --connectivity-only --name-objects --no-reflogs --root --tags --cache --progress --no-progress -v",
    "git fsck --ful --conn --no-dang",
    "git fsck HEAD",
    "git fsck --help",
    "git grep --only-matching foo",
    "git branch --all",
    "git branch --all --merged",
    "git branch -a",
    "git branch -r",
    "git branch --merged",
    "git branch --merged main",
    "git branch --merged=main",
    "git branch --no-merged",
    "git branch --no-merged main",
    "git branch --no-merged=main",
    "git branch --contains HEAD",
    "git branch --contains=HEAD",
    "git branch --list",
    "git branch -v",
    "git branch -vv",
    "git branch --show-current",
    "bb git status",
    "bb git status env_1 --merge-base-branch main --json",
    "bb git diff",
    "bb git diff env_1 --target uncommitted --merge-base-branch main --sha abc123 --json",
    "bb git branches",
    "bb git branches env_1 --query feat --limit 50 --json",
    "bb git files",
    "bb git files env_1 --target uncommitted --ignore-whitespace --json",
    "bb orchestrator-mode status",
    "bb orchestrator-mode status --thread thr_1 --json",
    "bb orchestrator-mode status -t thr_1",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it.each([
    "git fsck --lost-found",
    "git fsck --lost",
    "git fsck --lost-f",
    "git fsck --los",
    "git fsck --l",
    "git fsck --no-lost-found",
    "git fsck --no-",
    "git fsck --unknown",
    "git grep --open=sh foo",
    "git branch new-branch",
    "git branch -a new-branch",
    "git branch --show-current new-branch",
    "git branch -D old-branch",
    "git branch -d old-branch",
    "git branch --del old-branch",
    "git branch --mov old new",
    "git branch --cop old new",
    "git branch --for main HEAD",
    "git branch --set-up=origin/main",
    "git branch --edit-desc",
    "git branch --unknown",
    "git branch -m old new",
    "git branch -f main HEAD",
    "git branch --merged main -D old",
    "git branch --set-upstream-to=origin/main",
    "bb git log",
    "bb git commit",
    "bb git viewed mark env_1 file.ts",
    "bb git files --viewed x",
    "bb git files env_1 --viewed x",
    "bb git files env_1 --target --help",
    "bb git status env_1 --unknown",
    "bb git diff env_1 --output out.patch",
    "bb git branches env_1 --delete main",
    "bb orchestrator-mode status --clear",
    "bb orchestrator-mode status --set off",
    "bb orchestrator-mode status thr_1",
    "bb orchestrator-mode status --thread",
    "bb orchestrator-mode status --thread --json",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });
});

describe("capitalised program names vs provider titles", () => {
  it.each([
    "Sudo rm x",
    "Sudo ls",
    "Xargs rm",
    "Eval rm x",
    "Exec rm x",
    "Doas rm x",
  ])("flags capitalised known command `%s` as work", (command) => {
    expect(classifyRow(row({ id: `cap_${command}`, workKind: "command", command }))).not.toBeNull();
  });

  it.each([
    "Recording verdict for src/app.ts",
    "Delegating PONG worker",
    "Running the build (2 files)",
  ])("still treats prose title `%s` as non-command", (command) => {
    expect(classifyRow(row({ id: `title_${command}`, workKind: "command", command }))).toBeNull();
  });
});

describe("classifier regression probes", () => {
  it.each([
    "cd /x && rm y",
    "ls >/dev/nullx",
    "env PATH=/tmp ls",
    "git commit -m x -- --help",
    "bb skill delete x",
    "cat <(rm x)",
    "bash -c x",
    "xargs rm",
    "tee f",
    "find . -delete",
    "sort -o f x",
  ])("keeps `%s` classified as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    "ls >/dev/null",
    "ls 2>&1",
    "env LC_ALL=C sort f",
    "bb orchestrator-mode status --json",
    "bb memory search q",
  ])("keeps `%s` classified as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it("keeps piped delegation lines allowed by classifyRow", () => {
    const command = "bb orchestrator-mode delegate --workspace shared --task x 2>&1 | tail -5";
    expect(classifyRow(row({ id: "delegation_pipe", workKind: "command", command }))).toBeNull();
  });
});

describe("subcommand help allowlist and short version flags", () => {
  it.each([
    // Unknown subcommands on script-running or plugin-dispatching CLIs
    "yarn deploy --help",
    "pnpm deploy --help",
    "yarn foo -h",
    "pnpm build --version",
    "cargo foo --help",
    "kubectl foo --help",
    "gh foo --help",
    "docker foo --help",
    "brew foo --help",
    // Script runners / pass-through invocations
    "yarn run deploy --help",
    "pnpm run deploy --help",
    "yarn exec foo --help",
    "pnpm exec foo --help",
    "yarn dlx foo --help",
    "pnpm dlx foo --help",
    "yarn test --help",
    "pnpm test --help",
    "npm run deploy --help",
    "cargo run --version",
    "docker run --version",
    // Other subcommand CLIs with unknown subcommands
    "npm foo --help",
    "go foo --help",
    "glab foo --help",
    "podman foo --help",
    "helm foo --help",
    "terraform foo --help",
    "aws foo --help",
    "gcloud foo --help",
    "az foo --help",
    "apt foo --help",
    "apt-get foo --help",
    "pip foo --help",
    "pip3 foo --help",
    "uv foo --help",
    "poetry foo --help",
    // npx may download and run remote packages
    "npx tsc --version",
    "npx eslint --version",
    // Short flags that are NOT standalone version checks
    "python3 -v",
    "python -v",
    "pytest -v",
    "cargo -v",
    "rustc -v",
    "node -V",
    "node -v evil.js",
    "python3 -V -c 'print(1)'",
    "go -v",
    "go -V",
    "rm -v file.txt",
    "bash -v",
    // env -S escape edge cases fail closed
    "env -S'ls\\_x'",
    "env -S'ls #x'",
    // Programs whose help/version loads repo config, plugins, or toolchains (reversed from read-only)
    "cargo --version",
    "cargo -V",
    "cargo build --help",
    "cargo test --help",
    "cargo run --help",
    "cargo install --help",
    "rustc -V",
    "yarn -v",
    "yarn install --help",
    "yarn add -h",
    "pnpm -v",
    "pnpm install --help",
    "pnpm add -h",
    "poetry add --help",
    "pytest -V",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    // Required read-only help / version checks
    "npm install --help",
    "git commit --help",
    "git push --help",
    "bb thread stop --help",
    "bb plugin new --help",
    "npm --version",
    "docker --help",
    "grep --help",
    "ls --help",
    "cat --version",
    "python3 --version",
    "bb --help",
    "bb thread --help",
    // Built-in subcommand help across allowlisted CLIs
    "npm run --help",
    "npm test --help",
    "npm ci --help",
    "npm publish --help",
    "docker run --help",
    "docker build --help",
    "docker ps -h",
    "gh pr --help",
    "gh issue --help",
    "gh repo --help",
    "kubectl get --help",
    "kubectl apply -h",
    "brew install --help",
    "go test --help",
    "helm install --help",
    "terraform plan --help",
    "pip install --help",
    "pip3 list --help",
    "uv sync --help",
    "aws s3 --help",
    "gcloud compute --help",
    "az vm --help",
    "apt install --help",
    "apt-get update --help",
    "podman ps --help",
    "glab mr --help",
    // Standalone short version flags
    "npm -v",
    "node -v",
    "python3 -V",
    "python -V",
    "bun -v",
    "tsc -v",
    "docker -v",
    "brew -v",
    "pip3 -V",
    "uv -V",
    // Read-only programs where -v/-h are normal read flags
    "grep -v pattern file.txt",
    "ls -v",
    "free",
    "free -h",
    "free -m",
    "free --human",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});

describe("git branch listing flags", () => {
  it.each([
    "git branch -l",
    "git branch -l 'feat/*'",
    "git branch -al",
    "git branch -lv",
    "git branch --sort=-committerdate",
    "git branch --sort=refname",
    "git branch --sort -committerdate",
    "git branch --sort committerdate",
    "git branch --format=%(refname:short)",
    "git branch --format '%(refname:short)'",
    "git branch --points-at HEAD",
    "git branch --points-at=HEAD",
    "git branch --points-at",
    "git branch --no-color",
    "git branch --color",
    "git branch --color=always",
    "git branch --color=never",
    "git branch -l --sort=-committerdate --format='%(refname:short)' --points-at HEAD --no-color 'release/*'",
  ])("treats `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it.each([
    "git branch -l -D old-branch",
    "git branch -lD old-branch",
    "git branch --sort=-committerdate new-branch",
    "git branch --format=%(refname:short) new-branch",
    "git branch --points-at HEAD new-branch",
    "git branch --points-at HEAD -D old-branch",
    "git branch --no-color new-branch",
    "git branch --color new-branch",
    "git branch --color=never -D old-branch",
    "git branch --sort -D old-branch",
    "git branch --format -D old-branch",
    "git branch --sort",
    "git branch --format",
    "git branch --for main HEAD",
    "git branch --color -m old new",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });
});

describe("path-prefixed program policy (HARD 1)", () => {
  it.each([
    // Relative and repo-local paths must never receive read-only or help exemptions
    "./evil/npm --help",
    "./node_modules/.bin/tsc --help",
    "../x/docker run --help",
    "./evil/ls",
    "/tmp/git status",
    "bin/cat f",
    "./evil/ls --help",
    "./evil/node -v",
    "/tmp/npm --version",
    "./evil/bb status",
    "/tmp/bb --version",
    // Wrappers and path traversal must also fail closed
    "./evil/env ls",
    "/tmp/env ls",
    "env ./evil/ls",
    "/usr/bin/env /tmp/git status",
    "env -S './evil/npm --help'",
    "/usr/bin/../../tmp/git status",
    "/usr/bin/sub/ls",
    "/usr/bin/.",
    "/usr/bin/..",
    "/usr/bin//ls",
    "/bin/./ls",
    "/usr/bin/sudo --help",
    "./evil/xargs --help",
  ])("treats path-prefixed `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    // Direct children of trusted system binary directories retain basename behaviour
    "/bin/ls",
    "/bin/cat f",
    "/usr/bin/git status",
    "/usr/bin/git commit --help",
    "/usr/local/bin/node -v",
    "/usr/local/bin/npm --help",
    "/opt/homebrew/bin/rg foo src",
    "/opt/homebrew/bin/docker run --help",
    "/usr/bin/env ls",
    "/usr/bin/env -S '/bin/ls -la'",
    "/usr/sbin/ls",
  ])("treats trusted system path `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it("refuses untrusted bb paths as delegation while allowing trusted system paths", () => {
    const opts = { allowReadCommands: true, workerThreadIds: ["thr_worker"] };
    expect(
      classifyRow(row({ id: "p_del_1", workKind: "command", command: "./evil/bb orchestrator-mode delegate --task 'hi'" }), opts),
    ).not.toBeNull();
    expect(
      classifyRow(row({ id: "p_del_2", workKind: "command", command: "/tmp/bb thread tell thr_worker 'hi'" }), opts),
    ).not.toBeNull();
    expect(
      classifyRow(row({ id: "p_del_3", workKind: "command", command: "/opt/homebrew/bin/bb orchestrator-mode delegate --task 'hi'" }), opts),
    ).toBeNull();
    expect(
      classifyRow(row({ id: "p_del_4", workKind: "command", command: "/usr/local/bin/bb thread tell thr_worker 'hi'" }), opts),
    ).toBeNull();
  });

  it("still recognises path-prefixed and capitalised path commands as shell commands, not titles", () => {
    for (const command of [
      "./evil/npm --help",
      "./node_modules/.bin/tsc --help",
      "../x/docker run --help",
      "./evil/ls",
      "/tmp/git status",
      "bin/cat f",
      "Bin/cat f",
      "Evil/npm --help",
    ]) {
      expect(classifyRow(row({ id: `p_title_${command}`, workKind: "command", command }))).not.toBeNull();
    }
    expect(classifyRow(row({ id: "p_title_prose", workKind: "command", command: "Read/write config file" }))).toBeNull();
  });
});

describe("help and version repo-config execution exclusions (HARD 2)", () => {
  it.each([
    // pytest loads conftest.py
    "pytest --help",
    "pytest -h",
    "pytest --version",
    "pytest -V",
    // mvn/mvnw read .mvn/jvm.config (-javaagent) and extensions
    "mvn --version",
    "mvn --help",
    "mvn -h",
    "mvnw --version",
    "mvnw --help",
    // gradle/gradlew read gradle.properties / init scripts / daemon
    "gradle --version",
    "gradle --help",
    "gradle -h",
    "gradlew --version",
    "gradlew --help",
    // pnpm Corepack shim reads .corepack.env and package.json packageManager
    "pnpm --help",
    "pnpm -h",
    "pnpm --version",
    "pnpm -v",
    "pnpm install --help",
    "pnpm add -h",
    // yarn runs .yarnrc.yml yarnPath on every invocation
    "yarn --help",
    "yarn -h",
    "yarn --version",
    "yarn -v",
    "yarn install --help",
    "yarn add -h",
    // cargo/rustc dispatch rust-toolchain.toml path binaries via rustup
    "cargo --help",
    "cargo -h",
    "cargo --version",
    "cargo -V",
    "cargo build --help",
    "rustc --help",
    "rustc -h",
    "rustc --version",
    "rustc -V",
    // poetry 2 requires-plugins can install/load plugins
    "poetry --help",
    "poetry -h",
    "poetry --version",
    "poetry -V",
    "poetry add --help",
    // BSD make parses Makefile on --help/--version; prettier v2 autoloads repo plugins on --help
    "make --help",
    "make -h",
    "make --version",
    "prettier --help",
    "prettier -h",
    "prettier --version",
    "prettier -v",
    // global jest CLI hands off to repo node_modules/jest-cli via import-local
    "jest --help",
    "jest -h",
    "jest --version",
    "jest -v",
    // shells: -h is hashall/HIST_IGNORE_DUPS (executes stdin), not help
    "sh -h",
    "sh --help",
    "bash -h",
    "bash --help",
    "zsh -h",
    "zsh --help",
    "fish -h",
    "fish --help",
    "echo 'rm -rf /' | bash -h",
    "cat evil.sh | sh -h",
    "cat evil.sh | zsh -h",
    // Unknown project runners remain fail-closed as work
    "sbt --help",
    "sbt --version",
    "bundle --help",
    "bundle --version",
    "rake --help",
    "tox --help",
    "nox --help",
    "just --help",
  ])("treats `%s` as work", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });

  it.each([
    // Kept read-only exemptions
    "node --help",
    "node --version",
    "node -v",
    "npm --help",
    "npm --version",
    "npm -v",
    "npm install --help",
    "python --help",
    "python --version",
    "python -V",
    "python3 --help",
    "python3 --version",
    "python3 -V",
    "pip --help",
    "pip --version",
    "pip -V",
    "pip install --help",
    "pip3 --help",
    "pip3 --version",
    "pip3 -V",
    "pip3 list --help",
    "docker --help",
    "docker --version",
    "docker -v",
    "docker run --help",
    // go kept: GOTOOLCHAIN=auto only fetches checksum-verified official toolchains
    "go --help",
    "go test --help",
  ])("keeps `%s` as read-only", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });
});
