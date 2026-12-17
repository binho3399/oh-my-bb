import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
  type FakePluginHarness,
} from "@get-bb/plugin-sdk/testing";
import type { BbPluginApi, PluginSettingValue } from "@get-bb/plugin-sdk";
import {
  PINNED_DELEGATION_FIELDS,
  REVIEW_TOOL,
  WORKER_MODEL_POLICY_DESCRIPTIONS,
  buildVerifierBrief,
  extractProviderPermissionModes,
  pinnedFieldList,
  truncateHeadTail,
  writeMirror,
} from "./shared";
import plugin, { DELEGATE_TOOL, MAX_STATE_BYTES, type OrchestratorStateDto } from "./server";
import { CHILD_BATCH_WAIT_REASON } from "./child-message-queue";

const THREAD = "th_orchestrator";
const WORKER = "th_worker";
type QueueEntry = ReturnType<typeof makeQueueEntry>;

function childEntry(id: string, senderThreadId = WORKER, overrides: Partial<QueueEntry> = {}): QueueEntry {
  return makeQueueEntry({
    id, threadId: THREAD, initiator: "agent", senderThreadId,
    content: [{ type: "text", text: `Full content of ${id}`, mentions: [] }],
    waitingOn: { kind: "plugin", pluginId: "oh-my-bb", reason: "Waiting for the turn to finish" },
    ...overrides,
  });
}

/** Native queue contract: mutations touch ordering/group edges, never content. */
function queueFixture(harness: FakePluginHarness, initial: QueueEntry[]) {
  const queue = { entries: structuredClone(initial) };
  const snapshot = () => structuredClone(queue.entries);
  harness.inspection.sdk.stub("threads.queuedMessages.list", async () => snapshot());
  const reorder = vi.fn(async ({ queuedMessageId, previousQueuedMessageId, nextQueuedMessageId }) => {
    const index = queue.entries.findIndex((entry) => entry.id === queuedMessageId);
    const previous = queue.entries.findIndex((entry) => entry.id === previousQueuedMessageId);
    const next = queue.entries.findIndex((entry) => entry.id === nextQueuedMessageId);
    if (index < 0 || previous < 0 || next < 0 || previous >= next) throw new Error("stale neighbor");
    const [entry] = queue.entries.splice(index, 1);
    queue.entries.splice(queue.entries.findIndex((entry) => entry.id === nextQueuedMessageId), 0, entry!);
    return snapshot();
  });
  const group = vi.fn(async ({ expectedGroupedPrefixQueuedMessageIds, groupBoundaryQueuedMessageId }) => {
    const index = queue.entries.findIndex((entry) => entry.id === groupBoundaryQueuedMessageId);
    const prefix = queue.entries.slice(0, index + 1);
    if (index < 0 || JSON.stringify(prefix.map((entry) => entry.id)) !==
      JSON.stringify(expectedGroupedPrefixQueuedMessageIds)) throw new Error("stale prefix");
    const first = prefix[0]!;
    if (prefix.some((entry) => entry.senderThreadId !== first.senderThreadId || entry.model !== first.model ||
      entry.reasoningLevel !== first.reasoningLevel || entry.permissionMode !== first.permissionMode ||
      entry.serviceTier !== first.serviceTier)) throw new Error("incompatible group");
    queue.entries.forEach((entry, position) => { entry.groupWithNext = position < index; });
    return snapshot();
  });
  harness.inspection.sdk.stub("threads.queuedMessages.reorder", reorder);
  harness.inspection.sdk.stub("threads.queuedMessages.setGroupBoundary", group);
  return {
    queue, group, reorder,
    claim() {
      let count = 1;
      while (queue.entries[count - 1]?.groupWithNext && count < queue.entries.length) count++;
      return queue.entries.splice(0, count);
    },
  };
}

/** Timeline rows the watchdog reads, mutated per test. */
let timelineRows: unknown[] = [];
let timelineMaxSeq = 0;
/** Per-thread plugin-metadata namespaces, as the server would store them. */
let metadata: Record<string, Record<string, unknown>> = {};
let sentTexts: string[] = [];
let stoppedThreads: string[] = [];
let archivedThreads: string[] = [];
let spawned: Record<string, unknown>[] = [];
/**
 * Threads `threads.list` can return. A child is found by `parentThreadId`, a
 * fork by `sourceThreadId` (its parent is null). A hidden thread is returned
 * only when the caller passes `includeHidden`.
 */
let childThreads: {
  id: string;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  hidden?: boolean;
}[] = [];

/** Every loaded host, disposed after each test so no scan timer leaks into the next. */
const hosts: FakePluginHarness[] = [];

/** A provider/model catalog the fake host serves to the plugin at load. */
interface ProviderCatalogFixture {
  providers?: {
    id: string;
    available: boolean;
    capabilities?: { permissionModes?: readonly string[] };
  }[];
  models?: Record<string, { id: string }[]>;
  failLoad?: boolean;
}

/** The retry target the delegation-failure tests store. */
const RETRY_TARGET = { providerId: "claude-code", model: "claude-opus-5-5" };

/** The catalog the delegation tests resolve worker ids against. */
const CATALOG: ProviderCatalogFixture = {
  providers: [
    { id: "acp-omp", available: true },
    { id: "claude-code", available: true },
  ],
  models: {
    "acp-omp": [{ id: "command-code/deepseek/deepseek-v4.1-flash-fast" }],
    "claude-code": [
      { id: "claude-opus-5-5" },
      { id: "claude-haiku-4-5-20251001" },
    ],
  },
};

/** A catalog for the explicit worker-pin regression cases. */
const PIN_CATALOG: ProviderCatalogFixture = {
  providers: [{ id: "grok", available: true }],
  models: { grok: [{ id: "grok-test-model" }] },
};

function workRow(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: "work",
    id: `row_${Math.random().toString(36).slice(2, 8)}`,
    threadId: THREAD,
    turnId: "turn_1",
    status: "completed",
    sourceSeqStart: timelineMaxSeq + 1,
    sourceSeqEnd: timelineMaxSeq + 2,
    createdAt: Date.now(),
    startedAt: Date.now(),
    ...overrides,
  };
}

/** The concatenated text of a send/spawn `input` block array. */
function textOf(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .map((block) =>
      block !== null && typeof block === "object" && "text" in block
        ? String((block as { text: unknown }).text)
        : "",
    )
    .join("\n");
}

async function load(
  settings: Record<string, PluginSettingValue> = {},
  seedState?: Record<string, unknown>,
  catalog: ProviderCatalogFixture = {},
  seedKv?: Record<string, unknown>,
  seedQueue?: QueueEntry[],
): Promise<{ bb: BbPluginApi; harness: FakePluginHarness }> {
  const providers = catalog.providers ?? [{ id: "acp-omp", available: true }];
  const modelsByProvider = catalog.models ?? {
    "acp-omp": [{ id: "command-code/deepseek/deepseek-v4.1-flash-fast" }],
  };
  const host = createFakePluginHost({
    pluginId: "oh-my-bb",
    sdk: {
      providers: {
        models: async ({ providerId }: { providerId?: string } = {}) => {
          if (catalog.failLoad) {
            throw new Error("catalog offline");
          }
          if (providerId !== undefined) {
            return {
              providers: [],
              models: (modelsByProvider[providerId] ?? []).map((model) => ({
                ...model,
                model: model.id,
                description: "",
                isDefault: false,
                supportedReasoningEfforts: [],
                defaultReasoningEffort: "medium" as const,
              })),
            };
          }
          return {
            providers: providers.map((provider) => ({
              id: provider.id,
              available: provider.available,
              displayName: provider.id,
              ...(provider.capabilities === undefined ? {} : { capabilities: provider.capabilities }),
            })),
            models: [],
          };
        },
      },
      threads: {
        queuedMessages: { list: async () => [] },
        queue: { list: async () => seedQueue ?? [] },
        getPluginMetadata: async ({ threadId }: { threadId: string }) =>
          metadata[threadId] ?? {},
        updatePluginMetadata: async ({
          threadId,
          set,
          remove,
        }: {
          threadId: string;
          set?: Record<string, unknown>;
          remove?: string[];
        }) => {
          const current = { ...(metadata[threadId] ?? {}) };
          for (const key of remove ?? []) delete current[key];
          Object.assign(current, set ?? {});
          metadata[threadId] = current;
          return current;
        },
        timeline: async () => ({ rows: timelineRows, maxSeq: timelineMaxSeq }),
        list: async (args: {
          parentThreadId?: string;
          sourceThreadId?: string;
          includeHidden?: boolean;
        } = {}) =>
          childThreads.filter((child) => {
            if (child.hidden === true && args.includeHidden !== true) return false;
            if (args.parentThreadId !== undefined && child.parentThreadId !== args.parentThreadId) return false;
            if (args.sourceThreadId !== undefined && child.sourceThreadId !== args.sourceThreadId) return false;
            return true;
          }),
        get: async ({ threadId }: { threadId: string }) =>
          makeThreadResponse({
            id: threadId,
            providerId: "acp-omp",
            environmentId: threadId === WORKER ? null : "env_1",
            parentThreadId: threadId === WORKER ? THREAD : null,
          }),
        spawn: async (args) => {
          spawned.push(args as unknown as Record<string, unknown>);
          return makeThreadResponse({ id: WORKER, parentThreadId: THREAD });
        },
        wait: async () => ({ matched: true, threadId: WORKER }),
        output: async () => ({ output: "the worker finished the task" }),
        send: async (args) => {
          sentTexts.push(textOf((args as { input?: unknown }).input));
          return { threadId: THREAD };
        },
        stop: async ({ threadId }: { threadId: string }) => {
          stoppedThreads.push(threadId);
          return { threadId };
        },
        archive: async ({ threadId }: { threadId: string }) => {
          archivedThreads.push(threadId);
          return { threadId };
        },
      },
    },
  });
  if (seedQueue) queueFixture(host.harness, seedQueue);
  if (seedState !== undefined) {
    await host.bb.storage.kv.set("state", seedState);
  }
  for (const [key, value] of Object.entries(seedKv ?? {})) {
    await host.bb.storage.kv.set(key, value);
  }
  // The plugin owns the global settings record in KV rather than through BB
  // settings descriptors, so the values a test names seed that record.
  if (Object.keys(settings).length > 0) {
    await host.bb.storage.kv.set("settings", settings);
  }
  await plugin(host.bb);
  // The real host starts services after registration; the official fake host
  // drives them explicitly. Most tests exercise the ready steady state.
  if (catalog.failLoad) {
    host.harness.behavior.runService("worker-catalog");
    await new Promise((resolve) => setTimeout(resolve, 10));
  } else {
    await host.harness.behavior.runService("worker-catalog").done;
  }
  await host.harness.behavior.runService("queue-recovery").done;
  // Keep request call counts separate from startup reads. startup.test.ts
  // covers unresolved, failed, and disposed discovery independently.
  host.harness.inspection.sdk.calls.length = 0;
  hosts.push(host.harness);
  return host;
}

beforeEach(() => {
  timelineRows = [];
  timelineMaxSeq = 0;
  metadata = {};
  sentTexts = [];
  stoppedThreads = [];
  archivedThreads = [];
  spawned = [];
  childThreads = [];
});

afterEach(async () => {
  for (const harness of hosts.splice(0)) {
    await harness.lifecycle.dispose();
  }
  // Let any scan already in flight settle before the next test swaps the stubs.
  await new Promise((resolve) => setTimeout(resolve, 30));
});

/** Turn the mode on through the same RPC the composer uses. */
async function enable(
  harness: FakePluginHarness,
  threadId = THREAD,
  enforcement?: "instruct" | "guard" | "block",
): Promise<void> {
  await harness.behavior.callRpc("set_enabled", {
    threadId,
    enabled: true,
    ...(enforcement === undefined ? {} : { enforcement }),
  });
}

async function idle(harness: FakePluginHarness): Promise<void> {
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: THREAD }),
    lastAssistantText: null,
  });
}

/**
 * Model the session lag: the turn in flight when the mode is enabled, and the
 * first turn after it, run in a provider session that never received the
 * contract or the tool, so neither is judged. Tests that expect a violation
 * therefore act on the third turn.
 */
async function arm(harness: FakePluginHarness): Promise<void> {
  timelineRows = [
    workRow({ id: "row_prior", workKind: "file-read", turnId: "turn_0", sourceSeqStart: 1, sourceSeqEnd: 1 }),
  ];
  timelineMaxSeq = 1;
  await enable(harness);
  timelineRows = [
    ...timelineRows,
    workRow({ id: "row_first", workKind: "file-read", turnId: "turn_1", sourceSeqStart: 2, sourceSeqEnd: 2 }),
  ];
  timelineMaxSeq = 2;
  await idle(harness);
  await new Promise((resolve) => setTimeout(resolve, 350));
}

describe("agent configuration", () => {
  it("does not start a turn just to notify an idle thread", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false });
    expect(sentTexts).toEqual([]);
  });

  it("notifies an active session when its mode changes", async () => {
    const { harness } = await load();
    harness.inspection.sdk.stub("threads.get", async () =>
      makeThreadResponse({ id: THREAD, status: "active" }),
    );
    await enable(harness);
    expect(sentTexts).toHaveLength(1);
    expect(sentTexts[0]).toContain("ORCHESTRATOR MODE IS ON");
    expect(sentTexts[0]).toContain("bb orchestrator-mode delegate");
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false });
    expect(sentTexts).toHaveLength(2);
    expect(sentTexts[1]).toContain("Orchestrator mode is now off");
  });

  it("hands an enabled thread the contract and the delegation tool", async () => {
    const { harness } = await load();
    await enable(harness);
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        pluginMetadata: writeMirror({ enabled: true, enforcement: null }),
      }),
    );
    expect(resolved.instructions).toContain("ORCHESTRATOR MODE IS ON");
    // The contract names both tools, so the session must receive both.
    expect(resolved.tools.map((tool) => tool.name)).toEqual([DELEGATE_TOOL, REVIEW_TOOL]);
  });

  it("contributes nothing to a thread that is not orchestrating", async () => {
    const { harness } = await load();
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        pluginMetadata: writeMirror({ enabled: false, enforcement: null }),
      }),
    );
    expect(resolved.instructions).toBeNull();
    expect(resolved.tools).toEqual([]);
  });

  it("tells a plugin-spawned worker it owns its unit, and only while the scope blocks subagents", async () => {
    const { harness } = await load();
    const worker = makePluginAgentConfigurationContext({
      thread: { id: WORKER, parentThreadId: THREAD },
      // What the plugin stamps on a thread it spawned itself.
      pluginMetadata: { workerFor: THREAD },
    });
    const blocked = await harness.behavior.resolveAgentConfiguration(worker);
    expect(blocked.instructions).toContain("Start no subagents");
    expect(blocked.instructions).toContain("`task`");
    expect(blocked.tools).toEqual([]);

    // Nothing is removed from the worker's provider either way; the scope only
    // decides whether this plugin's rule is injected.
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: null,
      key: "workerSubagents",
      value: "allowed",
    });
    const allowed = await harness.behavior.resolveAgentConfiguration(worker);
    expect(allowed.instructions).toBeNull();
    expect(allowed.tools).toEqual([]);
  });

  it("leaves a thread that carries no worker stamp alone", async () => {
    const { harness } = await load();
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "th_plain" }, pluginMetadata: {} }),
    );
    expect(resolved.instructions).toBeNull();
  });

  it.each(["blocked", "allowed"])("inherits worker subagents %s without changing unit, retry or verifier permissions", async (policy) => {
    const { harness } = await load({ workerSubagents: policy === "allowed" ? "blocked" : "allowed" }, undefined, CATALOG);
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: "proj_1", key: "workerSubagents", value: policy,
    });
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      permissionMode: "accept-edits", fallback: RETRY_TARGET,
    });
    let count = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `unit_${++count}`, parentThreadId: THREAD, environmentId: "env_1" });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === "unit_1" ? "error" : "idle" }));
    await enable(harness);
    await harness.behavior.callAgentTool(DELEGATE_TOOL, { task: "Complete the unit", verify: true }, {
      threadId: THREAD, projectId: "proj_1",
    });
    expect(spawned).toHaveLength(3);
    for (const [index, args] of spawned.entries()) {
      expect(args.permissionMode).toBe("accept-edits");
      expect(args.executionInputSources).toMatchObject({ permissionMode: "explicit" });
      const configured = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
        project: { id: "proj_1" }, thread: { id: `unit_${index + 1}`, parentThreadId: THREAD },
        pluginMetadata: args.pluginMetadata as { workerFor: string },
      }));
      expect(configured.tools).toEqual([]);
      if (policy === "blocked") expect(configured.instructions).toContain("Start no subagents");
      else expect(configured.instructions).toBeNull();
    }
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: "proj_1", key: "workerSubagents", value: null,
    });
    const inherited = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext({
      project: { id: "proj_1" }, thread: { id: "unit_1", parentThreadId: THREAD },
      pluginMetadata: { workerFor: THREAD },
    }));
    if (policy === "allowed") expect(inherited.instructions).toContain("Start no subagents");
    else expect(inherited.instructions).toBeNull();
  });

  it("honours a per-thread enforcement override in the contract", async () => {
    const { harness } = await load({ enforcement: "instruct" });
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        pluginMetadata: writeMirror({ enabled: true, enforcement: "block" }),
      }),
    );
    expect(resolved.instructions).toContain("STOPS the turn");
  });

  it("never governs a mirror-less thread from the default alone", async () => {
    // configure is synchronous and receives no createdAt, so it must not guess.
    // A default left on reaching every mirror-less thread is exactly the bug
    // that once governed the whole app; only the dispatch hook, which has
    // createdAt, may apply it.
    const { harness } = await load({ defaultForNewThreads: true });
    for (const context of [
      makePluginAgentConfigurationContext({ thread: { id: "th_root", parentThreadId: null } }),
      makePluginAgentConfigurationContext({
        thread: { id: WORKER, parentThreadId: THREAD },
      }),
      makePluginAgentConfigurationContext({
        thread: { id: "th_side" },
        origin: { kind: "fork", pluginId: "side-chat" },
      }),
    ]) {
      const resolved = await harness.behavior.resolveAgentConfiguration(context);
      expect(resolved.instructions).toBeNull();
      expect(resolved.tools).toEqual([]);
    }
  });

  it("leaves ordinary threads alone when the default is off", async () => {
    const { harness } = await load();
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: "th_root", parentThreadId: null } }),
    );
    expect(resolved.instructions).toBeNull();
    expect(resolved.tools).toEqual([]);
  });

  it("ignores a mirror another writer forged", async () => {
    const { harness } = await load();
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        pluginMetadata: { orchestrator: { enabled: true, source: "some-other-plugin" } },
      }),
    );
    expect(resolved.instructions).toBeNull();
  });

  it("still hands the contract over when a stored violation is malformed", async () => {
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: {
        enabled: true,
        enforcement: null,
        enabledAt: new Date().toISOString(),
        touchedAt: Date.now(),
        violations: [null],
        seenRowIds: [],
        lastSeq: 0,
        graceTurnIds: [],
        graceSlots: 1,
        nudgeCount: 0,
        lastNudgeTurnId: null,
        lastStopTurnId: null,
        delegations: [],
        turnStartedAt: 0,
        lastReviewNudge: null,
      },
    });
    // Warm the state cache the synchronous configure callback reads.
    await harness.behavior.callRpc("get_state", { threadId: THREAD });
    const resolved = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        pluginMetadata: writeMirror({ enabled: true, enforcement: null }),
      }),
    );
    expect(resolved.instructions).toContain("ORCHESTRATOR MODE IS ON");
    expect(resolved.tools.map((tool) => tool.name)).toEqual([DELEGATE_TOOL, REVIEW_TOOL]);
  });
});

describe("the dispatch checkpoint", () => {
  async function dispatch(
    harness: FakePluginHarness,
    threadId: string,
    threadOverrides: Record<string, unknown> = {},
    contextOverrides: Record<string, unknown> = {},
  ) {
    const handler = harness.inspection.registrations.hooks["message.dispatch"];
    expect(handler).not.toBeNull();
    return handler!(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({
          id: threadId,
          createdAt: Date.now(),
          ...threadOverrides,
        }),
        ...contextOverrides,
      }),
    );
  }

  it("always proceeds", async () => {
    const { harness } = await load();
    await expect(dispatch(harness, THREAD)).resolves.toEqual({ action: "proceed" });
  });

  it("queues child messages instead of interrupting the active orchestrator", async () => {
    const { harness } = await load();
    await enable(harness);
    const decision = await dispatch(harness, THREAD, { status: "active" }, {
      initiator: "agent",
      senderThreadId: WORKER,
      attempt: "join-turn",
    });
    expect(decision).toMatchObject({ action: "wait" });
  });

  it("delivers all queued messages from one child as a single native group", async () => {
    const { harness } = await load();
    await enable(harness);
    const entries = ["First update", "Second update", "Final report"].map((text, index) =>
      makeQueueEntry({
        id: `queued_${index}`, threadId: THREAD, initiator: "agent", senderThreadId: WORKER,
        content: [{ type: "text", text, mentions: [] }],
        waitingOn: { kind: "plugin", pluginId: "oh-my-bb", reason: "Waiting for the turn to finish" },
      }),
    );
    harness.inspection.sdk.stub("threads.queuedMessages.list", async () => entries);
    const group = vi.fn(async () => entries);
    harness.inspection.sdk.stub("threads.queuedMessages.setGroupBoundary", group);

    await harness.behavior.emitThreadEvent("message.queued", { entry: entries[2]! });
    await vi.waitFor(() => expect(group).toHaveBeenCalledWith({
      threadId: THREAD,
      expectedGroupedPrefixQueuedMessageIds: entries.map((entry) => entry.id),
      groupBoundaryQueuedMessageId: entries[2]!.id,
    }));
    expect(entries.map((entry) => textOf(entry.content)))
      .toEqual(["First update", "Second update", "Final report"]);
    expect(sentTexts).toEqual([]);
  });

  it("batches interleaved children in first-child order and preserves every update", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, parentThreadId: threadId === THREAD ? null : THREAD }),
    );
    const original = [childEntry("a1"), childEntry("b1", "th_b"), childEntry("a2", WORKER, {
      content: [
        { type: "text", text: "See worker", mentions: [{ start: 4, end: 10,
          resource: { kind: "thread", label: "worker", threadId: WORKER } }] },
        { type: "localFile", path: "/tmp/report.txt", name: "report.txt", mimeType: "text/plain", sizeBytes: 42 },
        { type: "image", url: "https://example.test/report.png" },
      ],
    }),
      childEntry("b2", "th_b"), childEntry("a3")];
    const { queue, claim, group, reorder } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[4]! });
    expect(queue.entries.map((entry) => entry.id)).toEqual(["a1", "a2", "a3", "b1", "b2"]);
    expect(reorder).toHaveBeenCalledTimes(2);
    const first = claim();
    expect(first.map((entry) => entry.content)).toEqual([original[0]!.content, original[2]!.content, original[4]!.content]);
    await expect(dispatch(harness, THREAD, { status: "idle" }, {
      initiator: "agent", senderThreadId: WORKER, queuedMessages: first,
    })).resolves.toEqual({ action: "proceed" });
    await harness.behavior.emitThreadEvent("message.dispatched", { entry: first[0]! });
    const second = claim();
    expect(second.map((entry) => entry.content)).toEqual([original[1]!.content, original[3]!.content]);
    expect(group).toHaveBeenCalledTimes(2);
    expect(queue.entries).toEqual([]);
    expect(harness.inspection.sdk.calls.some((call) =>
      ["threads.send", "threads.queuedMessages.send", "threads.queuedMessages.delete", "threads.queuedMessages.create"]
        .includes(call.path),
    )).toBe(false);
  });

  it("coalesces concurrent queue events without regrouping the same rows", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), childEntry("a2"), childEntry("a3")];
    const { queue, group } = queueFixture(harness, original);
    await Promise.all(original.map((entry) => harness.behavior.emitThreadEvent("message.queued", { entry })));
    expect(group).toHaveBeenCalledTimes(1);
    expect(queue.entries.map((entry) => entry.groupWithNext)).toEqual([true, true, false]);
  });

  it("includes a new update arriving while a group boundary is being committed", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), childEntry("a2")];
    const { queue, group } = queueFixture(harness, original);
    const commit = group.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    group.mockImplementationOnce(async (args) => { await gate; return commit(args); });
    const first = harness.behavior.emitThreadEvent("message.queued", { entry: original[1]! });
    await vi.waitFor(() => expect(group).toHaveBeenCalledTimes(1));
    const late = childEntry("a3");
    queue.entries.push(late);
    const second = harness.behavior.emitThreadEvent("message.queued", { entry: late });
    release();
    await Promise.all([first, second]);
    expect(queue.entries.map((entry) => entry.content)).toEqual([...original, late].map((entry) => entry.content));
    expect(queue.entries.map((entry) => entry.groupWithNext)).toEqual([true, true, false]);
    expect(group).toHaveBeenCalledTimes(2);
    expect(harness.inspection.recheckCount).toBeGreaterThan(0);
  });

  it.each([
    ["user message", makeQueueEntry({ id: "barrier", threadId: THREAD })],
    ["unrelated agent", childEntry("barrier", "th_unrelated")],
    ["another plugin's hold", childEntry("barrier", WORKER, {
      waitingOn: { kind: "plugin", pluginId: "another-plugin", reason: "Waiting" },
    })],
    ["scheduled message", childEntry("barrier", WORKER, { sendAt: Date.now() + 60_000 })],
  ])("does not group across a %s", async (_label, barrier) => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), barrier, childEntry("a2")];
    const { queue, group, reorder } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[2]! });
    expect(group).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
    expect(queue.entries).toEqual(original);
  });

  it.each([
    { model: "different-model" }, { reasoningLevel: "high" as const },
    { permissionMode: "full" as const }, { serviceTier: "fast" as const },
  ])("preserves the child's order across incompatible execution options %j", async (override) => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), childEntry("a2", WORKER, override), childEntry("a3")];
    const { queue, group, reorder } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[2]! });
    expect(group).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
    expect(queue.entries).toEqual(original);
  });

  it("preserves existing trailing user groups", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), childEntry("a2"),
      makeQueueEntry({ id: "u1", threadId: THREAD, groupWithNext: true }),
      makeQueueEntry({ id: "u2", threadId: THREAD })];
    const { queue, group } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[1]! });
    expect(group).not.toHaveBeenCalled();
    expect(queue.entries).toEqual(original);
  });

  it("preserves an existing group that extends beyond eligible child messages", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1", WORKER, { groupWithNext: true }),
      childEntry("a2", WORKER, { groupWithNext: true }),
      childEntry("a3", WORKER, { sendAt: Date.now() + 60_000 })];
    const { queue, group } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[0]! });
    expect(group).not.toHaveBeenCalled();
    expect(queue.entries).toEqual(original);
  });

  it("extends an existing leading child group with a later update", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1", WORKER, { groupWithNext: true }), childEntry("a2"), childEntry("a3")];
    const { queue } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[2]! });
    expect(queue.entries.map((entry) => entry.groupWithNext)).toEqual([true, true, false]);
  });

  it("defers a claimed row once so a queue-vs-dispatch race can form the full batch", async () => {
    const { harness } = await load();
    await enable(harness);
    const first = childEntry("a1");
    const { queue, claim } = queueFixture(harness, [childEntry("a2")]);
    await expect(dispatch(harness, THREAD, { status: "idle" }, {
      initiator: "agent", senderThreadId: WORKER, queuedMessages: [first],
    })).resolves.toEqual({ action: "wait", reason: CHILD_BATCH_WAIT_REASON });
    first.waitingOn = { kind: "plugin", pluginId: "oh-my-bb", reason: CHILD_BATCH_WAIT_REASON };
    queue.entries.unshift(first);
    await harness.behavior.emitThreadEvent("message.queued", { entry: first });
    const grouped = claim();
    expect(grouped.map((entry) => entry.id)).toEqual(["a1", "a2"]);
    await expect(dispatch(harness, THREAD, { status: "idle" }, {
      initiator: "agent", senderThreadId: WORKER, queuedMessages: grouped,
    })).resolves.toEqual({ action: "proceed" });
  });

  it("retries stale boundaries without resurrecting a deleted queued update", async () => {
    const { harness } = await load();
    await enable(harness);
    const { queue, group } = queueFixture(harness, [childEntry("a1"), childEntry("a2"), childEntry("a3")]);
    group.mockImplementationOnce(async () => {
      queue.entries.splice(1, 1);
      throw new Error("stale prefix");
    });
    await harness.behavior.emitThreadEvent("message.queued", { entry: queue.entries[2]! });
    expect(queue.entries.map((entry) => entry.id)).toEqual(["a1", "a3"]);
    expect(queue.entries.map((entry) => entry.groupWithNext)).toEqual([true, false]);
    expect(group).toHaveBeenCalledTimes(2);
  });

  it("keeps original rows deliverable if grouping fails persistently", async () => {
    const { harness } = await load();
    await enable(harness);
    const first = childEntry("a1");
    const original = [first, childEntry("a2")];
    const { queue, group } = queueFixture(harness, original);
    group.mockImplementation(async () => { throw new Error("queue unavailable"); });
    await harness.behavior.emitThreadEvent("message.queued", { entry: first });
    expect(group).toHaveBeenCalledTimes(3);
    expect(queue.entries).toEqual(original);
    first.waitingOn = { kind: "plugin", pluginId: "oh-my-bb", reason: CHILD_BATCH_WAIT_REASON };
    await expect(dispatch(harness, THREAD, { status: "idle" }, {
      initiator: "agent", senderThreadId: WORKER, queuedMessages: [first],
    })).resolves.toEqual({ action: "proceed" });
    await expect(dispatch(harness, THREAD, { status: "active" }, {
      initiator: "agent", senderThreadId: WORKER, queuedMessages: [first], attempt: "join-turn",
    })).resolves.toMatchObject({ action: "wait", reason: expect.stringContaining("current turn") });
  });

  it.each(["disabled", "immediate"])("does not group when delivery is %s", async (mode) => {
    const { harness } = await load({ childMessageDelivery: mode === "immediate" ? "immediate" : "queued" });
    if (mode !== "disabled") await enable(harness);
    const original = [childEntry("a1"), childEntry("a2")];
    const { queue, group } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[1]! });
    expect(group).not.toHaveBeenCalled();
    expect(queue.entries).toEqual(original);
  });

  it("honours disabling orchestrator mode while a queue read is in flight", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), childEntry("a2")];
    const { queue, group, reorder } = queueFixture(harness, original);
    let release!: (entries: QueueEntry[]) => void;
    const pending = new Promise<QueueEntry[]>((resolve) => { release = resolve; });
    harness.inspection.sdk.stub("threads.queuedMessages.list", () => pending);
    const event = harness.behavior.emitThreadEvent("message.queued", { entry: original[1]! });
    await vi.waitFor(() => expect(harness.inspection.sdk.calls.some((call) => call.path === "threads.queuedMessages.list")).toBe(true));
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false });
    release(original);
    await event;
    expect(group).not.toHaveBeenCalled();
    expect(reorder).not.toHaveBeenCalled();
    expect(queue.entries).toEqual(original);
  });

  it("groups under a project override of immediate global delivery", async () => {
    const { harness } = await load({ childMessageDelivery: "immediate" });
    await enable(harness);
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: makeMessageDispatchHookContext().project.id, key: "childMessageDelivery", value: "queued",
    });
    const original = [childEntry("a1"), childEntry("a2")];
    const { group } = queueFixture(harness, original);
    await harness.behavior.emitThreadEvent("message.queued", { entry: original[1]! });
    expect(group).toHaveBeenCalledTimes(1);
  });

  it("recovers same-child batches already waiting when the plugin reloads", async () => {
    const { bb } = await load({}, { [THREAD]: { enabled: true } }, {}, undefined,
      [childEntry("a1"), childEntry("a2")]);
    const queued = await bb.sdk.threads.queuedMessages.list({ threadId: THREAD });
    expect(queued.map((entry) => entry.groupWithNext)).toEqual([true, false]);
  });

  it("stops an in-flight grouping job on disposal", async () => {
    const { harness } = await load();
    await enable(harness);
    const original = [childEntry("a1"), childEntry("a2")];
    const { group } = queueFixture(harness, original);
    let release!: (entries: QueueEntry[]) => void;
    const pending = new Promise<QueueEntry[]>((resolve) => { release = resolve; });
    harness.inspection.sdk.stub("threads.queuedMessages.list", () => pending);
    const event = harness.behavior.emitThreadEvent("message.queued", { entry: original[1]! });
    await vi.waitFor(() => expect(harness.inspection.sdk.calls.some((call) => call.path === "threads.queuedMessages.list")).toBe(true));
    await harness.lifecycle.dispose();
    release(original);
    await event;
    expect(group).not.toHaveBeenCalled();
  });

  it("holds messages from multiple children and releases each retry when the orchestrator is idle", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, parentThreadId: THREAD }),
    );
    for (const senderThreadId of [WORKER, "th_worker_2"]) {
      const context = { initiator: "agent", senderThreadId };
      await expect(dispatch(harness, THREAD, { status: "active" }, {
        ...context, attempt: "join-turn",
      })).resolves.toMatchObject({ action: "wait" });
      await expect(dispatch(harness, THREAD, { status: "idle" }, {
        ...context, attempt: "start-turn",
        queuedMessages: [makeQueueEntry({ threadId: THREAD, initiator: "agent", senderThreadId })],
      })).resolves.toEqual({ action: "proceed" });
    }
    expect(sentTexts).toEqual([]);
  });

  it.each([
    { initiator: "user", senderThreadId: null },
    { initiator: "system", senderThreadId: null },
    { initiator: "agent", senderThreadId: null },
    { initiator: "agent", senderThreadId: "th_unrelated" },
  ])("lets $initiator messages from $senderThreadId reach the running turn", async (context) => {
    const { harness } = await load();
    await enable(harness);
    await expect(dispatch(harness, THREAD, { status: "active" }, {
      ...context, attempt: "join-turn",
    })).resolves.toEqual({ action: "proceed" });
  });

  it("does not hold a queued group that includes a user message", async () => {
    const { harness } = await load();
    await enable(harness);
    await expect(dispatch(harness, THREAD, { status: "active" }, {
      initiator: "mixed",
      senderThreadId: "mixed",
      attempt: "join-turn",
      queuedMessages: [
        makeQueueEntry({ threadId: THREAD, initiator: "agent", senderThreadId: WORKER }),
        makeQueueEntry({ threadId: THREAD, initiator: "user", senderThreadId: null }),
      ],
    })).resolves.toEqual({ action: "proceed" });
  });

  it("does not hold a group that includes an unrelated agent", async () => {
    const { harness } = await load();
    await enable(harness);
    await expect(dispatch(harness, THREAD, { status: "active" }, {
      initiator: "agent",
      senderThreadId: "mixed",
      attempt: "join-turn",
      queuedMessages: [WORKER, "th_unrelated"].map((senderThreadId) =>
        makeQueueEntry({ threadId: THREAD, initiator: "agent", senderThreadId }),
      ),
    })).resolves.toEqual({ action: "proceed" });
  });

  it("proceeds if a child's relationship can no longer be read", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("threads.get", async () => { throw new Error("thread deleted"); });
    await expect(dispatch(harness, THREAD, { status: "active" }, {
      initiator: "agent", senderThreadId: WORKER, attempt: "join-turn",
    })).resolves.toEqual({ action: "proceed" });
  });

  it("releases waiting child messages when orchestrator mode is turned off", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false });
    await expect(dispatch(harness, THREAD, { status: "active" }, {
      initiator: "agent", senderThreadId: WORKER, attempt: "join-turn",
      queuedMessages: [makeQueueEntry({ threadId: THREAD, initiator: "agent", senderThreadId: WORKER })],
    })).resolves.toEqual({ action: "proceed" });
  });

  it("honours immediate delivery globally and a project's queued override", async () => {
    const { harness } = await load({ childMessageDelivery: "immediate" });
    await enable(harness);
    const context = { initiator: "agent", senderThreadId: WORKER, attempt: "join-turn" };
    await expect(dispatch(harness, THREAD, { status: "active" }, context))
      .resolves.toEqual({ action: "proceed" });
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: makeMessageDispatchHookContext().project.id, key: "childMessageDelivery", value: "queued",
    });
    await expect(dispatch(harness, THREAD, { status: "active" }, context))
      .resolves.toMatchObject({ action: "wait" });
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: makeMessageDispatchHookContext().project.id, key: "childMessageDelivery", value: null,
    });
    await expect(dispatch(harness, THREAD, { status: "active" }, context))
      .resolves.toEqual({ action: "proceed" });
  });

  it("keeps the per-turn delegation budget through waits and steering messages", async () => {
    const { bb, harness } = await load({}, {
      [THREAD]: { enabled: true, turnStartedAt: 777 },
    });
    await dispatch(harness, THREAD, { status: "active" }, {
      initiator: "agent", senderThreadId: WORKER, attempt: "join-turn",
    });
    await dispatch(harness, THREAD, { status: "active" }, {
      initiator: "user", senderThreadId: null, attempt: "join-turn",
    });
    const state = await bb.storage.kv.get<Record<string, { turnStartedAt: number }>>("state");
    expect(state?.[THREAD]?.turnStartedAt).toBe(777);
    await dispatch(harness, THREAD, { status: "idle" }, { attempt: "start-turn" });
    const updated = await bb.storage.kv.get<Record<string, { turnStartedAt: number }>>("state");
    expect(updated?.[THREAD]?.turnStartedAt).toBeGreaterThan(777);
  });

  it("configures child message delivery through the scope CLI", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["scope", "--global", "--child-messages", "immediate", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).values.childMessageDelivery).toBe("immediate");
  });

  it("writes and inherits both subagent policies through the scope CLI", async () => {
    const { harness } = await load();
    const written = await harness.behavior.runCli([
      "scope", "--project", "proj_1", "--orchestrator-subagents", "none", "--worker-subagents", "allowed", "--json",
    ]);
    expect(written.exitCode).toBe(0);
    expect(JSON.parse(written.stdout).values).toMatchObject({ orchestratorSubagents: "none", workerSubagents: "allowed" });
    await harness.behavior.runCli(["scope", "--project", "proj_1", "--inherit", "orchestratorSubagents"]);
    const inherited = await harness.behavior.runCli(["scope", "--project", "proj_1", "--inherit", "workerSubagents", "--json"]);
    expect(JSON.parse(inherited.stdout).values).toMatchObject({ orchestratorSubagents: "read-only", workerSubagents: "blocked" });
  });

  it("mirrors authoritative state onto the thread before the turn", async () => {
    const { harness } = await load();
    await enable(harness);
    metadata[THREAD] = {}; // as if another writer cleared it
    await dispatch(harness, THREAD);
    expect(metadata[THREAD]).toEqual(
      writeMirror({ enabled: true, enforcement: null }),
    );
  });

  it("restores the mirror when the thread's own agent turns it off", async () => {
    const { harness } = await load();
    await enable(harness);
    metadata[THREAD] = writeMirror({ enabled: false, enforcement: null });
    await dispatch(harness, THREAD);
    expect((metadata[THREAD]!["orchestrator"] as { enabled: boolean }).enabled).toBe(true);
  });

  it("applies the new-thread default at first dispatch", async () => {
    const { harness } = await load({ defaultForNewThreads: true });
    await dispatch(harness, "th_fresh");
    expect(metadata["th_fresh"]).toEqual(
      writeMirror({ enabled: true, enforcement: null }),
    );
  });

  it("does not apply the default to a worker thread", async () => {
    const { harness } = await load({ defaultForNewThreads: true });
    await dispatch(harness, WORKER, { parentThreadId: THREAD });
    expect(metadata[WORKER]).toBeUndefined();
  });

  it("does not apply the default to a thread created long ago", async () => {
    const { harness } = await load({ defaultForNewThreads: true });
    await dispatch(harness, "th_old", { createdAt: Date.now() - 60 * 60_000 });
    expect(metadata["th_old"]).toBeUndefined();
  });

  it("does not apply the default to a thread created before the switch", async () => {
    const { harness } = await load();
    const before = Date.now() - 5_000;
    await harness.behavior.callRpc("set_default", { enabled: true });
    await dispatch(harness, "th_just_before", { createdAt: before });
    expect(metadata["th_just_before"]).toBeUndefined();

    await dispatch(harness, "th_just_after", { createdAt: Date.now() });
    expect(metadata["th_just_after"]).toEqual(writeMirror({ enabled: true, enforcement: null }));
  });

  it("does not apply the default to a plugin-spawned background worker", async () => {
    const { harness } = await load();
    await harness.behavior.callRpc("set_default", { enabled: true });
    await dispatch(
      harness,
      "th_recap_worker",
      { createdAt: Date.now(), originPluginId: "bb-recap" },
      { initiator: "agent", originPluginId: "bb-recap" },
    );
    expect(metadata["th_recap_worker"]).toBeUndefined();
  });

  it("leaves a thread it has never enforced alone", async () => {
    const { harness } = await load({ defaultForNewThreads: true });
    await dispatch(harness, "th_old", { createdAt: Date.now() - 60 * 60_000 });
    // The dispatch path is app-wide, so an unenforced thread costs one
    // metadata read (to spot an evicted-but-enabled record) and nothing more:
    // no timeline read, no mirror write.
    expect(harness.inspection.sdk.calls.map((call) => call.path)).toEqual(["threads.getPluginMetadata"]);
    await dispatch(harness, "th_old", { createdAt: Date.now() - 60 * 60_000 });
    expect(harness.inspection.sdk.callsTo("threads.getPluginMetadata")).toHaveLength(1);
  });

  it("rebuilds an evicted record for a thread whose mirror says enabled", async () => {
    const { bb, harness } = await load();
    metadata[THREAD] = writeMirror({ enabled: true, enforcement: "block" });
    await dispatch(harness, THREAD);
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).toMatchObject({
      [THREAD]: { enabled: true, enforcement: "block" },
    });
  });

  it("enforces again after archive then unarchive", async () => {
    const { bb, harness } = await load();
    await enable(harness);
    await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: THREAD }) });
    await SETTLE_WAIT();
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(THREAD);
    await dispatch(harness, THREAD);
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).toMatchObject({
      [THREAD]: { enabled: true },
    });
  });

  it("recovers an evicted enabled thread on idle", async () => {
    const { bb, harness } = await load();
    metadata[THREAD] = writeMirror({ enabled: true, enforcement: null });
    await idle(harness);
    await vi.waitFor(async () =>
      expect((await bb.storage.kv.get("state")) as Record<string, unknown>).toMatchObject({
        [THREAD]: { enabled: true },
      }),
    );
  });

  it("does not re-enable an explicitly turned-off thread after KV eviction under defaultForNewThreads", async () => {
    const { bb, harness } = await load({ defaultForNewThreads: true });
    const target = "th_evicted_off";
    const createdAt = Date.now();

    // First dispatch enables the new thread by default.
    await dispatch(harness, target, { createdAt });
    expect(metadata[target]).toEqual(writeMirror({ enabled: true, enforcement: null }));

    // User explicitly turns orchestrator mode off.
    await harness.behavior.callRpc("set_enabled", { threadId: target, enabled: false });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));

    // Simulate KV eviction of the disabled thread (e.g., stage 1 budget prune or archive/unarchive).
    await harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: target, createdAt }),
    });
    await SETTLE_WAIT();
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(target);

    // Subsequent dispatches must keep the thread off instead of re-applying the default.
    await dispatch(harness, target, { createdAt });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));
    expect(await harness.behavior.callRpc("get_state", { threadId: target })).toMatchObject({
      enabled: false,
    });
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(target);

    // A second dispatch stays off without re-reading metadata (cached as disabled).
    const metaReadsBefore = harness.inspection.sdk.callsTo("threads.getPluginMetadata").length;
    await dispatch(harness, target, { createdAt });
    expect(harness.inspection.sdk.callsTo("threads.getPluginMetadata")).toHaveLength(metaReadsBefore);
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));
  });

  it("persists an explicit off mirror before first dispatch so eviction cannot re-enable the thread", async () => {
    const { bb, harness } = await load({ defaultForNewThreads: true });
    const target = "th_pre_dispatch_off";
    const createdAt = Date.now();

    // Turn off before any message has been dispatched (metadata has no mirror yet).
    expect(metadata[target]).toBeUndefined();
    await harness.behavior.callRpc("set_enabled", { threadId: target, enabled: false });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));

    // Evict from KV (archive/unarchive or budget prune).
    await harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: target, createdAt }),
    });
    await SETTLE_WAIT();
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(target);

    // Next dispatch must respect the persisted off mirror and stay disabled.
    await dispatch(harness, target, { createdAt });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));
    expect(await harness.behavior.callRpc("get_state", { threadId: target })).toMatchObject({
      enabled: false,
    });
  });

  it("does not apply defaultForNewThreads when metadata read fails transiently", async () => {
    const { harness } = await load({ defaultForNewThreads: true });
    const target = "th_meta_read_error";
    metadata[target] = writeMirror({ enabled: false, enforcement: null });
    harness.inspection.sdk.stub("threads.getPluginMetadata", async ({ threadId }) => {
      if (threadId === target) throw new Error("transient metadata error");
      return metadata[threadId] ?? {};
    });

    await dispatch(harness, target, { createdAt: Date.now() });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));
  });

  it("lets a concurrent set_enabled(false) win over an in-flight default dispatch", async () => {
    const { harness } = await load({ defaultForNewThreads: true });
    const target = "th_race_default_off";
    const createdAt = Date.now();
    let releaseTimeline!: () => void;
    const timelineGate = new Promise<void>((resolve) => {
      releaseTimeline = resolve;
    });
    let timelineEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      timelineEntered = resolve;
    });

    harness.inspection.sdk.stub("threads.timeline", async () => {
      timelineEntered();
      await timelineGate;
      return { rows: [], maxSeq: 0 };
    });

    const pendingDispatch = dispatch(harness, target, { createdAt });
    await entered;

    // User turns orchestrator mode off while dispatch is awaiting timelineHead.
    await harness.behavior.callRpc("set_enabled", { threadId: target, enabled: false });
    releaseTimeline();
    await pendingDispatch;

    expect(await harness.behavior.callRpc("get_state", { threadId: target })).toMatchObject({
      enabled: false,
    });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));
  });

  it("lets a concurrent set_enabled(false) win over an in-flight mirror recovery", async () => {
    const { harness } = await load();
    const target = "th_race_recover_off";
    metadata[target] = writeMirror({ enabled: true, enforcement: null });

    let releaseTimeline!: () => void;
    const timelineGate = new Promise<void>((resolve) => {
      releaseTimeline = resolve;
    });
    let timelineEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      timelineEntered = resolve;
    });

    harness.inspection.sdk.stub("threads.timeline", async () => {
      timelineEntered();
      await timelineGate;
      return { rows: [], maxSeq: 0 };
    });

    const pendingDispatch = dispatch(harness, target);
    await entered;

    await harness.behavior.callRpc("set_enabled", { threadId: target, enabled: false });
    releaseTimeline();
    await pendingDispatch;

    expect(await harness.behavior.callRpc("get_state", { threadId: target })).toMatchObject({
      enabled: false,
    });
    expect(metadata[target]).toEqual(writeMirror({ enabled: false, enforcement: null }));
  });

  it("reports enabled state from the mirror on get_state after archive without mutating KV", async () => {
    const { bb, harness } = await load();
    await enable(harness);
    await harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: THREAD }),
    });
    await SETTLE_WAIT();
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(THREAD);

    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      enabled: true,
    });
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(THREAD);
  });
});

describe("the watchdog", () => {
  it("records and deduplicates work delivered in timeline delta patches", async () => {
    const { bb, harness } = await load({ enforcement: "guard" });
    await arm(harness);
    const edit = workRow({
      id: "row_delta", workKind: "file-change", turnId: "turn_2",
      sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "delta.ts" },
    });
    harness.inspection.sdk.stub("threads.timeline", async () => ({
      rows: [], maxSeq: 4, delta: { upsertRows: [edit] },
    }));
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    expect(sentTexts[0]).toContain("delta.ts");

    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state).toMatchObject({ violations: [{ id: "row_delta" }], nudgeCount: 1 });
    expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 4 } });
    expect(sentTexts).toHaveLength(1);
  });

  it("inspects edits inside completed turn summaries", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    const edit = workRow({
      id: "row_nested", workKind: "file-change", turnId: "turn_2",
      sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "nested.ts" },
    });
    harness.inspection.sdk.stub("threads.timeline", async ({ includeNestedRows }: { includeNestedRows?: string }) => ({
      maxSeq: 5,
      rows: [{
        id: "summary_2", kind: "turn", turnId: "turn_2", status: "completed",
        startedAt: edit.startedAt, sourceSeqStart: 3, sourceSeqEnd: 5,
        children: includeNestedRows === "true" ? [edit] : null,
      }],
    }));
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    expect(sentTexts[0]).toContain("nested.ts");
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [{ id: "row_nested" }],
    });
  });

  it("advances past an empty timeline patch without recording work", async () => {
    const { bb, harness } = await load();
    await arm(harness);
    harness.inspection.sdk.stub("threads.timeline", async () => ({
      rows: [], maxSeq: 3, delta: { upsertRows: [] },
    }));
    await idle(harness);
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 3 } });
    });
    expect(sentTexts).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({ violations: [] });
  });

  it("records a violation and corrects the thread in guard mode", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_edit",
        workKind: "file-change",
        turnId: "turn_2",
        sourceSeqStart: 3,
        sourceSeqEnd: 4,
        change: { path: "src/server.ts" },
      }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);

    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    expect(sentTexts[0]).toContain("src/server.ts");
    expect(sentTexts[0]).toContain(DELEGATE_TOOL);
    expect(stoppedThreads).toEqual([]);

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      violations: { detail: string }[];
      nudgeCount: number;
    };
    expect(state.violations).toHaveLength(1);
    expect(state.nudgeCount).toBe(1);
  });

  it("treats a correction to a real child as coordination, not direct work", async () => {
    const { bb, harness } = await load({ enforcement: "guard" });
    await arm(harness);
    // No delegation row exists for this child: the exemption has to come from
    // the parent/child relationship, which is the only thing that says this
    // orchestrator owns the thread it is correcting.
    childThreads = [{ id: WORKER, parentThreadId: THREAD }];
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_tell_child",
        workKind: "command",
        turnId: "turn_2",
        sourceSeqStart: 3,
        sourceSeqEnd: 4,
        command: `bb thread tell ${WORKER} 'HOLD: do not change the schema yet'`,
      }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    // Await the scan cursor rather than a guessed delay. There is no nudge to
    // wait for when the row is exempt, and the cursor is the real signal that
    // the scan finished.
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 4 } });
    });

    expect(sentTexts).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({ violations: [] });
    // Both ownership pages, including hidden threads. A scan that asks for only
    // the visible children misses a fork and a worker kept out of the sidebar.
    const lists = harness.inspection.sdk.callsTo("threads.list").map((call) => call[0]);
    expect(lists).toEqual(expect.arrayContaining([
      { parentThreadId: THREAD, includeHidden: true, limit: 200 },
      { sourceThreadId: THREAD, includeHidden: true, limit: 200 },
    ]));
  });

  it("treats a correction to an unrecorded fork as coordination", async () => {
    const { bb, harness } = await load({ enforcement: "guard" });
    await arm(harness);
    // A fork stores the source on `sourceThreadId` and leaves `parentThreadId`
    // null, so the parent page cannot see it. No delegation row either.
    childThreads = [{ id: "th_fork", parentThreadId: null, sourceThreadId: THREAD }];
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_tell_fork",
        workKind: "command",
        turnId: "turn_2",
        sourceSeqStart: 3,
        sourceSeqEnd: 4,
        command: "bb thread tell th_fork 'HOLD: do not change the schema yet'",
      }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 4 } });
    });

    expect(sentTexts).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({ violations: [] });
  });

  it("treats a correction to an unrecorded hidden child as coordination", async () => {
    const { bb, harness } = await load({ enforcement: "guard" });
    await arm(harness);
    // Hidden, and not in the delegation record. The parent page returns it only
    // when the scan asks for hidden threads.
    childThreads = [{ id: "th_hidden", parentThreadId: THREAD, hidden: true }];
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_tell_hidden",
        workKind: "command",
        turnId: "turn_2",
        sourceSeqStart: 3,
        sourceSeqEnd: 4,
        command: "bb thread tell th_hidden 'HOLD: do not change the schema yet'",
      }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 4 } });
    });

    expect(sentTexts).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({ violations: [] });
  });

  it("keeps a recorded hidden delegation exempt when the child pages omit it", async () => {
    const { bb, harness } = await load({ enforcement: "guard" });
    await arm(harness);
    // The worker was spawned hidden and the list pages do not return it. The
    // delegation record is the remaining reason a correction is coordination.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Review the implementation", hidden: true, waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    childThreads = [];
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_tell_recorded_hidden",
        workKind: "command",
        turnId: "turn_2",
        sourceSeqStart: 3,
        sourceSeqEnd: 4,
        command: `bb thread tell ${WORKER} 'HOLD: do not change the schema yet'`,
      }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 4 } });
    });

    expect(sentTexts).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [],
      delegations: [{ threadId: WORKER }],
    });
  });

  it("still records a correction sent to a thread that is not its child", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_tell_stranger",
        workKind: "command",
        turnId: "turn_2",
        sourceSeqStart: 3,
        sourceSeqEnd: 4,
        command: "bb thread tell thr_stranger 'HOLD: do not change the schema yet'",
      }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);

    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      violations: unknown[];
    };
    expect(state.violations).toHaveLength(1);
  });

  it("stops the turn in block mode", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_cmd", workKind: "command", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, command: "npm run build" }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);

    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    expect(sentTexts[0]).toContain("npm run build");
  });

  it("records but never judges the turns a resumed session ran ungoverned", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    // turn_0 (in flight at enable) and turn_1 (first after it) are excused;
    // arm() already ran turn_1, so only its recording is asserted here.
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      violations: unknown[];
    };
    expect(state.violations).toEqual([]);
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("does nothing in instruct mode", async () => {
    const { harness } = await load({ enforcement: "instruct" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_edit2", workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sentTexts).toEqual([]);
    expect(stoppedThreads).toEqual([]);
  });

  it.each([
    "git status",
    "bb status --json; bb provider models codex --environment env_bucd4j3r9b --json",
    "find benchmarks -maxdepth 2 -type f 2>/dev/null; find research/sqlite -maxdepth 2 -type f 2>/dev/null",
  ])("lets read-only command `%s` through", async (command) => {
    const { harness } = await load({ enforcement: "block", allowReadCommands: true });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_ls", workKind: "command", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, command }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      violations: unknown[];
    };
    expect(state.violations).toEqual([]);
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("allows stdin follow-ups to recorded workers with read-only exploration disabled", async () => {
    const { harness } = await load({ enforcement: "block", allowReadCommands: false });
    await arm(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL, { task: "Review the implementation", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const command = `bb thread tell ${WORKER} --model grok-4.7 --mode steer --message-file - <<'FOLLOWUP'\nAdd tests and run them in the worker.\nFOLLOWUP`;
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_followup", workKind: "command", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, command }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [], delegations: [{ threadId: WORKER }],
    });
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("recognises workers recorded while the timeline request is in flight", async () => {
    const { harness } = await load({ enforcement: "block", allowReadCommands: false });
    await arm(harness);
    const command = `bb thread tell ${WORKER} 'Add tests'`;
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_concurrent_followup", workKind: "command", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, command }),
    ];
    timelineMaxSeq = 4;
    harness.inspection.sdk.stub("threads.timeline", async () => {
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL, { task: "Review the implementation", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      );
      return { rows: timelineRows, maxSeq: timelineMaxSeq };
    });
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [], delegations: [{ threadId: WORKER }],
    });
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("still flags follow-up commands to unrecorded threads", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_unrecorded", workKind: "command", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, command: "bb thread tell th_other 'Do work'" }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [{ id: "row_unrecorded" }],
    });
  });

  it("never classifies the same row twice", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    const row = workRow({ id: "row_once", workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } });
    timelineRows = [...timelineRows, row];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    // A second scan over the same row must not nudge again for the same turn.
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sentTexts).toHaveLength(1);
  });

  it("leaves a thread that is not orchestrating alone", async () => {
    const { harness } = await load({ enforcement: "block" });
    timelineRows = [workRow({ id: "row_x", workKind: "file-change", change: { path: "a.ts" } })];
    timelineMaxSeq = 2;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "th_other" }),
      lastAssistantText: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(stoppedThreads).toEqual([]);
  });

  it("keeps watching state written by an older build of the plugin", async () => {
    // A row written before the grace fields existed: no graceTurnIds,
    // no graceSlots. The scan must normalize it, not die on it.
    const { harness } = await load({ enforcement: "block" }, {
      [THREAD]: {
        enabled: true,
        enforcement: null,
        enabledAt: new Date(Date.now() - 60_000).toISOString(),
        touchedAt: Date.now(),
        violations: [],
        seenRowIds: [],
        lastSeq: 0,
        nudgeCount: 0,
        lastNudgeTurnId: null,
        lastStopTurnId: null,
        delegations: [],
      },
    });
    timelineRows = [
      workRow({ id: "row_old0", workKind: "file-read", turnId: "turn_0", sourceSeqStart: 1, sourceSeqEnd: 1 }),
      workRow({ id: "row_old1", workKind: "file-change", turnId: "turn_1", sourceSeqStart: 2, sourceSeqEnd: 2, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 2;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
  });

  it("excuses the first post-enable turn when its rows carry no startedAt", async () => {
    const { harness } = await load({ enforcement: "block" });
    timelineRows = [
      workRow({ id: "row_prior", workKind: "file-read", turnId: "turn_0", sourceSeqStart: 1, sourceSeqEnd: 1 }),
    ];
    timelineMaxSeq = 1;
    await enable(harness);
    // A partial row: the timeline puts startedAt on the completed summary, so a
    // delta patch of the live turn arrives without one. It is still the first
    // post-enable turn, so the grace slot must cover it.
    timelineRows = [
      ...timelineRows,
      workRow({
        id: "row_first",
        workKind: "file-change",
        turnId: "turn_1",
        sourceSeqStart: 2,
        sourceSeqEnd: 2,
        change: { path: "a.ts" },
        startedAt: undefined,
      }),
    ];
    timelineMaxSeq = 2;
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [],
      nudgeCount: 0,
    });
  });

  it("does not let a historical row spend the first post-enable turn's grace", async () => {
    const { harness } = await load({ enforcement: "block" });
    timelineRows = [
      workRow({ id: "row_prior", workKind: "file-read", turnId: "turn_0", sourceSeqStart: 1, sourceSeqEnd: 1 }),
    ];
    timelineMaxSeq = 1;
    await enable(harness);
    timelineRows = [
      ...timelineRows,
      // History first: its timestamp predates the enable, so it must not
      // consume the grace slot the live turn needs.
      workRow({
        id: "row_hist",
        workKind: "file-read",
        turnId: "turn_hist",
        sourceSeqStart: 2,
        sourceSeqEnd: 2,
        startedAt: Date.now() - 60_000,
      }),
      workRow({
        id: "row_first",
        workKind: "file-change",
        turnId: "turn_1",
        sourceSeqStart: 3,
        sourceSeqEnd: 3,
        change: { path: "a.ts" },
        startedAt: undefined,
      }),
    ];
    timelineMaxSeq = 3;
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("stops each live turn that does direct work even when the rows carry no turnId", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_a", workKind: "file-change", turnId: undefined, sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toHaveLength(1));

    // A second turn, again with no turnId: it must be stopped too rather than
    // collapsing into the same sentinel as the first.
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_b", workKind: "file-change", turnId: undefined, sourceSeqStart: 5, sourceSeqEnd: 6, change: { path: "b.ts" } }),
    ];
    timelineMaxSeq = 6;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sentTexts).toHaveLength(2);
  });

  it("attributes the stop to the newest turn in the batch", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_t2", workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } }),
      workRow({ id: "row_t3", workKind: "file-change", turnId: "turn_3", sourceSeqStart: 5, sourceSeqEnd: 6, change: { path: "b.ts" } }),
    ];
    timelineMaxSeq = 6;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toHaveLength(1));

    // turn_3 is the live turn, so further work in it must not stop it again.
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_t3b", workKind: "file-change", turnId: "turn_3", sourceSeqStart: 7, sourceSeqEnd: 8, change: { path: "c.ts" } }),
    ];
    timelineMaxSeq = 8;
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(stoppedThreads).toHaveLength(1);
    expect(sentTexts).toHaveLength(1);
  });

  it("judges a work row that carries no id", async () => {
    const { harness } = await load({ enforcement: "block" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: undefined, workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      violations: { detail: string }[];
    };
    expect(state.violations).toHaveLength(1);
    expect(state.violations[0]!.detail).toContain("a.ts");

    // The sequence is the key, so a later scan does not judge it again.
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      nudgeCount: 1,
    });
  });
});

describe("the delegation tool", () => {
  it("retains every worker record when delegations start together", async () => {
    const { harness } = await load();
    await enable(harness);
    let workerNumber = 0;
    harness.inspection.sdk.stub("threads.spawn", async () =>
      makeThreadResponse({ id: `th_worker_${++workerNumber}`, parentThreadId: THREAD }),
    );
    await Promise.all(["First task", "Second task"].map((task) =>
      harness.behavior.callAgentTool(
        DELEGATE_TOOL, { task, waitForResult: false }, { threadId: THREAD, projectId: "proj_1" },
      ),
    ));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      delegations: [{ threadId: "th_worker_1" }, { threadId: "th_worker_2" }],
    });
  });

  it("spawns a worker under the orchestrator and returns its result", async () => {
    const { harness } = await load();
    await enable(harness);
    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Implement the retry policy in src/retry.ts" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      projectId: "proj_1",
      parentThreadId: THREAD,
      prompt: "Implement the retry policy in src/retry.ts",
      environment: { type: "reuse", environmentId: "env_1" },
    });
    expect(spawned[0]).not.toHaveProperty("providerId");
    expect(spawned[0]).not.toHaveProperty("model");
    expect(String(result)).toContain("the worker finished the task");
    expect(String(result)).toContain(WORKER);

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      delegations: { threadId: string; status: string | null }[];
    };
    expect(state.delegations).toHaveLength(1);
    expect(state.delegations[0]!.threadId).toBe(WORKER);
  });

  it.each(["provider", "providerId"])("pins %s and the model before starting a worker", async (field) => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "Probe the contract and scope without changing project files",
        [field]: "grok",
        model: "grok-test-model",
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      providerId: "grok",
      model: "grok-test-model",
      parentThreadId: THREAD,
      executionInputSources: { providerId: "explicit", model: "explicit" },
    });
    expect(harness.inspection.sdk.callsTo("threads.update")).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      enabled: true,
      delegations: [{ threadId: WORKER }],
    });
  });

  it.each([
    { providerId: "grok" },
    { model: "grok-test-model" },
  ])("supports an individual worker pin: %j", async (pins) => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Probe the scope", ...pins, waitForResult: false },
      { threadId: THREAD },
    );
    expect(spawned[0]).toMatchObject(pins);
    // Model-only calls infer its provider, as the execution-controls path does.
    expect(spawned[0]).toMatchObject({ providerId: "grok" });
    if (!("model" in pins)) expect(spawned[0]).not.toHaveProperty("model");
  });

  it.each(["provider", "providerId"])("normalises whitespace in %s and model pins", async (field) => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Probe the scope", [field]: " grok ", model: " grok-test-model ", waitForResult: false },
      { threadId: THREAD },
    );
    expect(spawned[0]).toMatchObject({ providerId: "grok", model: "grok-test-model" });
  });

  it.each([
    { providerId: "" },
    { providerId: "   " },
    { providerId: "x".repeat(121) },
    { provider: "" },
    { provider: "   " },
    { provider: "x".repeat(121) },
    { model: "" },
    { model: "   " },
    { model: "x".repeat(201) },
  ])("rejects invalid worker pins before spawning: %j", async (pins) => {
    const { harness } = await load();
    await expect(harness.behavior.callAgentTool(
      DELEGATE_TOOL, { task: "Probe the scope", ...pins }, { threadId: THREAD },
    )).rejects.toThrow();
    expect(spawned).toEqual([]);
  });

  it("does not fall back to an unpinned worker when BB rejects the pins", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    harness.inspection.sdk.stub("threads.spawn", async () => {
      throw new Error("requested provider/model unavailable");
    });
    await expect(harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Probe the scope", providerId: "grok", model: "grok-test-model" },
      { threadId: THREAD },
    )).rejects.toThrow("requested provider/model unavailable");
    const calls = harness.inspection.sdk.callsTo("threads.spawn");
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ providerId: "grok", model: "grok-test-model" });
    expect(harness.inspection.sdk.callsTo("threads.wait")).toEqual([]);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      delegations: [],
    });
  });

  it("refuses a raw model pin under the pinned default", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness);
    // The default is pinned, so a delegation cannot move a worker off the scope's
    // execution — not even upward.
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "The hard unit", model: "claude-opus-5-5", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/worker model policy is `pinned`, so `model` cannot be set/);
    expect(spawned).toHaveLength(0);
  });

  it.each(["provider", "reasoning"])("refuses a raw %s pin under the pinned default", async (field) => {
    const { harness } = await load({}, undefined, PIN_CATALOG);
    await enable(harness);
    const args =
      field === "provider"
        ? { task: "The hard unit", provider: "grok", waitForResult: false }
        : { task: "The hard unit", reasoning: "max" as const, waitForResult: false };
    await expect(
      harness.behavior.callAgentTool(DELEGATE_TOOL, args, { threadId: THREAD, projectId: "proj_1" }),
    ).rejects.toThrow(new RegExp(`worker model policy is \`pinned\`, so \`${field}\` cannot be set`));
    expect(spawned).toHaveLength(0);
  });

  it("names the provider alias the caller actually passed", async () => {
    const { harness } = await load({}, undefined, PIN_CATALOG);
    await enable(harness);
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "The hard unit", providerId: "grok", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/`providerId` cannot be set/);
    expect(spawned).toHaveLength(0);
  });

  it("still runs a stored preset under the pinned default", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: { research: { model: "claude-opus-5-5" } },
    });
    await enable(harness);
    // A kind the user saved is their own choice, so pinned leaves it reachable.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Research it", preset: "research", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]).toMatchObject({ model: "claude-opus-5-5" });
  });

  it("lets a scope opt into flexible, and then a delegation picks its own model", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness);
    await harness.behavior.callRpc("set_scope_setting", {
      projectId: "proj_1",
      key: "workerModelPolicy",
      value: "flexible",
    });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "The hard unit", model: "claude-opus-5-5", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]).toMatchObject({ model: "claude-opus-5-5" });
  });

  it("returns immediately when asked not to wait", async () => {
    const { harness } = await load();
    await enable(harness);
    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(String(result)).toContain("without waiting");
    expect(harness.inspection.sdk.callsTo("threads.wait")).toEqual([]);
  });

  it("leaves the worker on the project default when no execution is configured", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).not.toHaveProperty("providerId");
    expect(spawned[0]).not.toHaveProperty("model");
    expect(spawned[0]).not.toHaveProperty("reasoningLevel");
    expect(spawned[0]).not.toHaveProperty("permissionMode");
    expect(spawned[0]).not.toHaveProperty("executionInputSources");
  });

  it("leaves workers inherited until an execution is stored", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual({});
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]).not.toHaveProperty("executionInputSources");
  });

  it("spawns workers on the stored execution, stamped as caller-chosen", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      reasoningLevel: "high",
      serviceTier: "fast",
      permissionMode: "full",
    });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]).toMatchObject({
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      reasoningLevel: "high",
      permissionMode: "full",
      // Without these the server drops the request and re-derives the
      // project's remembered defaults.
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        reasoningLevel: "explicit",
        permissionMode: "explicit",
      },
    });
  });

  it("refuses storing a provider the catalog does not offer", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "gone-provider",
        model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      }),
    ).rejects.toThrow(/Unknown worker provider "gone-provider"/);
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual({});
  });

  it("refuses a stored execution that names no model", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await expect(
      harness.behavior.callRpc("set_worker_execution", { providerId: "acp-omp" }),
    ).rejects.toThrow(/needs both a provider and a model/);
  });

  it("drops a stored model the catalog no longer offers", async () => {
    // Seeded straight into the store, as an older build with a wider catalog
    // would have left it.
    const { harness } = await load({}, undefined, CATALOG, {
      worker: { providerId: "acp-omp", model: "command-code/retired/model" },
    });
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual({
      providerId: "acp-omp",
    });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // The model is gone, the provider that served it survives.
    expect(spawned[0]).toMatchObject({
      providerId: "acp-omp",
      executionInputSources: { providerId: "explicit" },
    });
    expect(spawned[0]).not.toHaveProperty("model");
  });

  it("lets one delegation override the stored worker execution", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
    });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "The hard unit",
        model: "claude-opus-5-5",
        permissionMode: "auto",
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]).toMatchObject({
      model: "claude-opus-5-5",
      permissionMode: "auto",
      // The model's own provider replaces the configured one, which does not
      // serve it.
      providerId: "claude-code",
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        permissionMode: "explicit",
      },
    });
    expect(spawned[0]).not.toHaveProperty("reasoningLevel");
  });

  /** Enable a thread whose workers run on a stored execution and retry target.
   * Pass `null` for a thread with no retry target. */
  async function armFallback(
    fallback: OrchestratorStateDto["workerExecution"] | null = RETRY_TARGET,
  ): Promise<FakePluginHarness> {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      ...(fallback === null ? {} : { fallback }),
    });
    await enable(harness);
    return harness;
  }

  /** Spawn two workers in order, the first of which behaves differently. */
  function twoWorkers(harness: FakePluginHarness): void {
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_first" : "th_second",
        parentThreadId: THREAD,
      });
    });
  }

  it("retries a failed worker on the configured fallback", async () => {
    const harness = await armFallback({ ...RETRY_TARGET, permissionMode: "auto" });
    twoWorkers(harness);
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === "th_first" ? "error" : "idle" }),
    );

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Rebuild the index" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toMatchObject({
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      providerId: "acp-omp",
    });
    // The fallback replaces the model and its access, and keeps the rest of
    // the execution.
    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "auto",
      prompt: "Rebuild the index",
      executionInputSources: {
        providerId: "explicit",
        model: "explicit",
        permissionMode: "explicit",
      },
    });
    expect(String(result)).toContain("th_first failed");
    expect(String(result)).toContain("th_second");
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      delegations: [{ threadId: "th_first" }, { threadId: "th_second" }],
    });
  });

  it("retries when the wait rejects for an errored worker", async () => {
    const harness = await armFallback();
    twoWorkers(harness);
    // What the server actually does: an errored thread never reaches `idle`, so
    // the wait rejects instead of holding until the timeout.
    harness.inspection.sdk.stub("threads.wait", async ({ threadId }) => {
      if (threadId === "th_first") throw new Error("Thread is in status error and will not reach idle by waiting alone.");
      return { matched: true, threadId };
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === "th_first" ? "error" : "idle" }),
    );

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Rebuild the index" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });
    expect(String(result)).toContain("th_first failed");
  });

  it("lets a fallback without its own access inherit the worker's", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      permissionMode: "accept-edits",
      fallback: RETRY_TARGET,
    });
    await enable(harness);
    twoWorkers(harness);
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === "th_first" ? "error" : "idle" }),
    );

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Rebuild the index" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "accept-edits",
    });
  });

  it("retries on the fallback when the worker cannot start at all", async () => {
    const harness = await armFallback();
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      // The provider refuses the first execution outright, as a 503 does.
      if (started++ === 0) throw new Error("HTTP 503: provider unavailable");
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "th_retry", parentThreadId: THREAD });
    });

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Rebuild the index" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });
    expect(String(result)).toContain("could not start");
    expect(String(result)).toContain("th_retry");
  });

  it("does not retry a failed worker when no fallback is configured", async () => {
    const harness = await armFallback(null);
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "error" }),
    );

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Rebuild the index" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(1);
    expect(String(result)).toContain('status "error"');
  });

  it("does not retry a worker that finished", async () => {
    const harness = await armFallback();

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Rebuild the index" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(1);
    expect(String(result)).toContain('status "idle"');
  });

  it("keeps the execution when only the fallback is cleared", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
    });
    expect(
      await harness.behavior.callRpc("set_worker_execution", {
        providerId: "acp-omp",
        model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      }),
    ).toEqual({ providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast" });
  });

  it("refuses a fallback provider the catalog does not offer", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "acp-omp",
        model: "command-code/deepseek/deepseek-v4.1-flash-fast",
        fallback: { providerId: "gone", model: "command-code/deepseek/deepseek-v4.1-flash-fast" },
      }),
    ).rejects.toThrow(/Unknown worker provider "gone"/);
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual({});
  });

  it("drops a stored fallback the catalog no longer offers", async () => {
    const { harness } = await load({}, undefined, CATALOG, {
      worker: {
        providerId: "acp-omp",
        model: "command-code/deepseek/deepseek-v4.1-flash-fast",
        fallback: { providerId: "acp-omp", model: "command-code/retired/model" },
      },
    });
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual({
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
    });
  });

  it("refuses a worker model the catalog does not offer", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, CATALOG);
    await enable(harness);
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do it", model: "gpt-9-imaginary", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/Unknown worker model "gpt-9-imaginary"/);
    expect(spawned).toHaveLength(0);
  });

  it("records a verdict for a worker", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    const result = await harness.behavior.callAgentTool(
      REVIEW_TOOL,
      { workerThreadId: WORKER, verdict: "accepted", notes: "read the diff" },
      { threadId: THREAD },
    );

    expect(String(result)).toContain("Recorded accepted");
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state).toMatchObject({ reviewed: 1, unreviewed: 0 });
    expect(state.delegations[0]).toMatchObject({ verdict: "accepted", notes: "read the diff" });
  });

  it("refuses a verdict for a thread it never delegated", async () => {
    const { harness } = await load();
    await enable(harness);
    await expect(
      harness.behavior.callAgentTool(
        REVIEW_TOOL,
        { workerThreadId: "th_never", verdict: "accepted" },
        { threadId: THREAD },
      ),
    ).rejects.toThrow(/no worker th_never/);
  });

  it("reminds an idle orchestrator about an unjudged worker exactly once", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const reviews = () => sentTexts.filter((text) => /review is missing/i.test(text));

    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(reviews()).toHaveLength(1);

    // The same unjudged worker is not nagged about again.
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(reviews()).toHaveLength(1);
  });

  it("reminds again after the counters are cleared", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const reminders = () => sentTexts.filter((text) => /review is missing/i.test(text));

    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(reminders()).toHaveLength(1);

    await harness.behavior.callRpc("clear_violations", { threadId: THREAD });
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    // Clearing resets the counters, so the gate speaks again instead of staying
    // muted for the same unjudged worker.
    expect(reminders()).toHaveLength(2);
  });

  it("reminds again after the thread is turned off and on", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const reminders = () => sentTexts.filter((text) => /review is missing/i.test(text));

    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(reminders()).toHaveLength(1);

    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false });
    await enable(harness);
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(reminders()).toHaveLength(2);
  });

  it("leaves the review gate silent at the instruct level", async () => {
    const { harness } = await load({ enforcement: "instruct" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sentTexts.filter((text) => /review is missing/i.test(text))).toEqual([]);
  });

  it("spawns a check unit when a delegation asks to be verified", async () => {
    const { harness } = await load();
    await enable(harness);
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_unit" : "th_check",
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.output", async ({ threadId }) => ({
      output: threadId === "th_check" ? "VERDICT: pass\nthe file exists" : "did the thing",
    }));

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Add a retry to src/retry.ts", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(2);
    // The check unit carries the original brief and the worker's claim, and is
    // told to go after the work — not to reread it — without repairing anything.
    const brief = String(spawned[1]!.prompt);
    expect(brief).toContain("Add a retry to src/retry.ts");
    expect(brief).toContain("did the thing");
    expect(brief).toContain("Do not modify any file");
    expect(brief).toContain("run the tests, the command or the steps the brief names");
    expect(brief).toContain("paste it, do not summarise it");
    expect(String(result)).toContain("VERDICT: pass");

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state.delegations).toHaveLength(2);
    expect(state.delegations[0]).toMatchObject({ verifiedBy: "th_check" });
    // A check unit is evidence, not a unit the orchestrator must judge.
    expect(state).toMatchObject({ unreviewed: 1 });
  });

  it("gives a worktree unit its own checkout, and keeps its check unit in it", async () => {
    const { harness } = await load();
    await enable(harness);
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      const first = started++ === 0;
      return makeThreadResponse({
        id: first ? "th_unit" : "th_check",
        parentThreadId: THREAD,
        environmentId: first ? "env_worktree" : "env_parent",
      });
    });
    harness.inspection.sdk.stub("threads.output", async ({ threadId }) => ({
      output: threadId === "th_check" ? "VERDICT: pass" : "did the thing",
    }));
    harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({
      environmentId,
      hostId: "host_1",
      branchName: environmentId === "env_worktree" ? "bb/work/th-unit" : "feat/parent",
      path: "/tmp/worktrees/th-unit",
      isWorktree: true,
      status: "ready",
    }));

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Add a retry to src/retry.ts", workspace: "worktree", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    // The unit is spawned in a managed worktree off the orchestrator's branch on its own machine.
    expect(spawned[0]!.environment).toEqual({
      type: "host",
      hostId: "host_1",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "feat/parent" } },
    });
    // Its check unit reuses that worktree, so it inspects the same working tree.
    expect(spawned[1]!.environment).toEqual({ type: "reuse", environmentId: "env_worktree" });
    // The result names the branch, because nothing lands until it is merged, and
    // hands over the merge brief the orchestrator is allowed to run.
    expect(String(result)).toContain("bb/work/th-unit");
    expect(String(result)).toContain("bb environment diff env_worktree");
    expect(String(result)).toContain('delegate a merge unit with `workspace: "shared"`');
    expect(String(result)).toContain("report what conflicts instead of resolving them");

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state.delegations[0]).toMatchObject({ environmentId: "env_worktree" });
  });

  it("keeps every worker in the orchestrator's checkout when the scope says shared", async () => {
    const { harness } = await load({ workerWorkspace: "shared" });
    await enable(harness);
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "th_unit", parentThreadId: THREAD, environmentId: "env_parent" });
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Add a retry to src/retry.ts" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned[0]!.environment).toEqual({ type: "reuse", environmentId: "env_1" });
  });

  it("makes every delegation name its checkout under a mixed scope", async () => {
    const { harness } = await load({ workerWorkspace: "mixed" });
    await enable(harness);
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "th_unit", parentThreadId: THREAD, environmentId: "env_1" });
    });

    // No choice is refused, and the refusal names both options.
    await expect(
      harness.behavior.callAgentTool(DELEGATE_TOOL, { task: "Touch two files" }, { threadId: THREAD, projectId: "proj_1" }),
    ).rejects.toThrow(/names where it runs/);
    expect(spawned).toHaveLength(0);

    // An explicit choice is honoured both ways, whatever the call is.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "A unit that stays put", workspace: "shared" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]!.environment).toEqual({ type: "reuse", environmentId: "env_1" });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "A unit that needs its own copy", workspace: "worktree" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[1]!.environment).toMatchObject({
      type: "host",
      workspace: { type: "managed-worktree" },
    });
  });

  it("teaches the merge path to a worktree scope", async () => {
    const { harness } = await load({ workerWorkspace: "worktree" });
    const contract = (await harness.behavior.callRpc("get_contract", { threadId: null })) as { text: string };
    expect(contract.text).toContain("Units run in their own worktrees");
    expect(contract.text).toContain('workspace: "shared"');
    expect(contract.text).toContain("delegate the merge as its own unit");

    const mixed = await load({ workerWorkspace: "mixed" });
    const mixedContract = (await mixed.harness.behavior.callRpc("get_contract", { threadId: null })) as {
      text: string;
    };
    expect(mixedContract.text).toContain("Name where each unit runs");
    // A shared scope stays silent about checkouts it never creates.
    const shared = await load({ workerWorkspace: "shared" });
    const sharedContract = (await shared.harness.behavior.callRpc("get_contract", { threadId: null })) as {
      text: string;
    };
    expect(sharedContract.text).not.toContain("worktree");
  });

  it("does not check a worker that failed", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: "error" }),
    );

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(1);
  });

  it("hands the orchestrator a worker's failure reason", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: WORKER, status: "error" }),
      error: "Provider refused the model",
    });
    await new Promise((resolve) => setTimeout(resolve, 350));

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state.delegations[0]).toMatchObject({
      status: "error",
      failure: "Provider refused the model",
    });
  });

  it("refuses a delegation past the parallel cap, and says which cap", async () => {
    const { harness } = await load({ maxParallelWorkers: 2, maxDelegationsPerTurn: 0 });
    await enable(harness);
    const delegate = () =>
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do it", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      );

    await delegate();
    await delegate();
    await expect(delegate()).rejects.toThrow(/caps parallel workers at 2/);
    expect(spawned).toHaveLength(2);
  });

  it("does not count a check unit against the per-turn cap", async () => {
    const { harness } = await load({ maxDelegationsPerTurn: 1, maxParallelWorkers: 0 });
    await enable(harness);
    const handler = harness.inspection.registrations.hooks["message.dispatch"];
    await handler!(
      makeMessageDispatchHookContext({ thread: makeThreadResponse({ id: THREAD }) }),
    );
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_unit" : "th_check",
        parentThreadId: THREAD,
      });
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    // One delegation the orchestrator chose, plus the check unit it did not.
    expect(spawned).toHaveLength(2);
  });

  it("does not send a fan-out refusal to the fallback", async () => {
    const { harness } = await load({ maxParallelWorkers: 1, maxDelegationsPerTurn: 0 }, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: RETRY_TARGET,
    });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    // A cap is the plugin's own refusal: retrying it on the fallback would fail
    // twice and hide the reason.
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do it", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/caps parallel workers at 1/);
    expect(spawned).toHaveLength(1);
  });

  it("caps how many workers one turn may delegate", async () => {
    const { harness } = await load({ maxDelegationsPerTurn: 2, maxParallelWorkers: 0 });
    await enable(harness);
    const handler = harness.inspection.registrations.hooks["message.dispatch"];
    await handler!(
      makeMessageDispatchHookContext({ thread: makeThreadResponse({ id: THREAD }) }),
    );

    const delegate = () =>
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do it", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      );

    await delegate();
    await delegate();
    await expect(delegate()).rejects.toThrow(/caps a turn at 2/);
  });

  it("names the preset in every child's title", async () => {
    const model = "command-code/deepseek/deepseek-v4.1-flash-fast";
    const { harness } = await load({}, undefined, {}, {
      worker: { presets: { build: { model }, research: { model }, review: { model } } },
    });
    await enable(harness);
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `th_${spawned.length}`, parentThreadId: THREAD, environmentId: "env_1" });
    });
    harness.inspection.sdk.stub("threads.output", async () => ({ output: "done" }));

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Add a retry to src/retry.ts", preset: "build" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]!.title).toBe("BUILD: Add a retry to src/retry.ts");

    // An explicit title is prefixed too, and the check unit keeps the prefix.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Check the docs", title: "Doc pass", preset: "review", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[1]!.title).toBe("REVIEW: Doc pass");
    expect(spawned[2]!.title).toBe("REVIEW: Doc pass (check)");

    // A title that already names the preset is left alone, and a delegation
    // without one is titled exactly as it was.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Find the call sites", title: "RESEARCH: call sites", preset: "research" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[3]!.title).toBe("RESEARCH: call sites");

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Just a plain unit" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[4]!.title).toBe("Just a plain unit");
  });

  it("offers no cap when a cap is set to zero", async () => {
    const { harness } = await load({ maxParallelWorkers: 0, maxDelegationsPerTurn: 0 });
    await enable(harness);
    for (let index = 0; index < 8; index += 1) {
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: `Unit ${index}`, waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      );
    }
    expect(spawned).toHaveLength(8);
  });

  it("exposes the exact contract and the appended rules", async () => {
    const { harness } = await load({ enforcement: "guard" });
    const before = (await harness.behavior.callRpc("get_contract", { threadId: null })) as {
      text: string;
      extra: string;
      limit: number;
    };
    expect(before).toMatchObject({ extra: "", limit: 370 });
    expect(String(before.text)).toContain("ORCHESTRATOR MODE IS ON");
    expect(String(before.text)).toContain("orchestrator_review");

    const after = (await harness.behavior.callRpc("set_contract", {
      extra: "Never edit src/legacy.",
    })) as { text: string; extra: string; limit: number };
    expect(after).toMatchObject({ extra: "Never edit src/legacy." });
    expect(String(after.text)).toContain("## Rules for this project");
    expect(String(after.text)).toContain("Never edit src/legacy.");
  });

  it("refuses appended rules past the cap", async () => {
    const { harness } = await load();
    await expect(
      harness.behavior.callRpc("set_contract", { extra: "x".repeat(371) }),
    ).rejects.toThrow();
  });

  it("sets and clears the project rules from the CLI", async () => {
    const { harness } = await load();

    await harness.behavior.runCli(["contract", "--rules", "Never edit generated/."]);
    const set = (await harness.behavior.callRpc("get_contract", { threadId: null })) as {
      extra: string;
      text: string;
    };
    expect(set.extra).toBe("Never edit generated/.");
    expect(set.text).toContain("Never edit generated/.");

    await harness.behavior.runCli(["contract", "--clear-rules"]);
    const cleared = (await harness.behavior.callRpc("get_contract", { threadId: null })) as {
      extra: string;
      text: string;
    };
    expect(cleared.extra).toBe("");
    expect(cleared.text).not.toContain("Never edit generated/.");
  });

  it("prints the contract from the CLI", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["contract"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("ORCHESTRATOR MODE IS ON");
    expect(result.stdout).toContain("orchestrator_delegate");
  });

  it("spawns a preset's execution on top of the worker execution", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      reasoningLevel: "low",
      presets: { build: { model: "claude-opus-5-5", permissionMode: "full" } },
    });
    await enable(harness);

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build it", preset: "build" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    // The preset named only a model and an access; the provider follows the
    // model and the reasoning level stays what the worker execution said.
    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "low",
      permissionMode: "full",
    });
  });

  it("lets a call's own arguments beat the preset", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: { build: { model: "claude-opus-5-5" } },
    });
    await enable(harness);

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build it", preset: "build", model: "claude-haiku-4-5-20251001" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
    });
  });

  it("refuses a preset that is not stored, naming the ones that are", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: { research: { model: "claude-haiku-4-5-20251001" } },
    });
    await enable(harness);

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Build it", preset: "build" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/No `build` worker preset is stored. Stored presets: research/);
    expect(spawned).toHaveLength(0);
  });

  it("writes and clears one preset from the CLI without touching the rest", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: RETRY_TARGET,
    });

    const written = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--model",
      "claude-opus-5-5",
    ]);
    expect(written.exitCode).toBe(0);
    expect(written.stdout).toContain("preset build");
    expect(written.stdout).toContain("claude-opus-5-5");

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      workerExecution: Record<string, unknown>;
    };
    expect(state.workerExecution).toMatchObject({
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
    });

    const cleared = await harness.behavior.runCli(["worker", "--clear-preset", "build"]);
    expect(cleared.exitCode).toBe(0);
    const config = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(config.presets).toBeUndefined();
    // The retry target and the execution survived the preset edit.
    expect(config).toMatchObject({ fallback: RETRY_TARGET });
  });

  it("writes no preset when a preset is named with no execution flags", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    const result = await harness.behavior.runCli(["worker", "--preset", "build"]);
    expect(result.exitCode).toBe(0);
    // `--preset build` on its own names no value, so it reports rather than
    // storing an empty preset a delegation could then resolve.
    const config = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(config.presets).toBeUndefined();
  });

  it("archives a settled worker when retention says so", async () => {
    const { harness } = await load({ workerRetention: "archive-all" });
    await enable(harness);

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(archivedThreads).toEqual([WORKER]);
  });

  it("archives a worker a verdict was recorded for, even without waiting", async () => {
    const { harness } = await load({ workerRetention: "archive-all" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Nobody waited on it, so nothing has been read yet.
    expect(archivedThreads).toEqual([]);

    await harness.behavior.callAgentTool(
      REVIEW_TOOL,
      { workerThreadId: WORKER, verdict: "accepted" },
      { threadId: THREAD },
    );
    expect(archivedThreads).toEqual([WORKER]);
  });

  it("refuses to verify a worker nobody waits for", async () => {
    const { harness } = await load();
    await enable(harness);
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do it", waitForResult: false, verify: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/verify: true needs waitForResult: true/);
    // Nothing was spawned, so no worker is left unchecked.
    expect(spawned).toHaveLength(0);
  });

  it("names the provider, not the model, when the provider is the typo", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "nope",
        model: "claude-opus-5-5",
      }),
    ).rejects.toThrow(/Unknown worker provider "nope"/);
  });

  it("keeps every worker by default", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(archivedThreads).toEqual([]);
  });

  it("archives only check units under the checks policy", async () => {
    const { harness } = await load({ workerRetention: "archive-checks" });
    await enable(harness);
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_unit" : "th_check",
        parentThreadId: THREAD,
      });
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(archivedThreads).toEqual(["th_check"]);
  });

  it("emits the contract the two settings name", async () => {
    const { harness } = await load({ contractPreset: "review-heavy" });
    const contract = (await harness.behavior.callRpc("get_contract", { threadId: null })) as {
      text: string;
    };
    expect(contract.text).toContain("Every unit gets checked before you trust it");
    expect(contract.text).toContain("runs what it claims");
    expect(contract.text).not.toContain("`verify: true` for a unit whose result you cannot judge");
  });

  it("rejects an empty brief", async () => {
    const { harness } = await load();
    await expect(
      harness.behavior.callAgentTool(DELEGATE_TOOL, { task: "" }, { threadId: THREAD }),
    ).rejects.toThrow();
  });
});

describe("rpc", () => {
  it("preserves both thread choices when they are enabled together", async () => {
    const { bb, harness } = await load();
    await Promise.all([enable(harness, "th_first"), enable(harness, "th_second")]);
    for (const threadId of ["th_first", "th_second"]) {
      expect(await harness.behavior.callRpc("get_state", { threadId })).toMatchObject({ enabled: true });
      expect(metadata[threadId]).toEqual(writeMirror({ enabled: true, enforcement: null }));
    }
    expect(await bb.storage.kv.get("state")).toMatchObject({
      th_first: { enabled: true }, th_second: { enabled: true },
    });
  });

  it("leaves failed writes uncommitted and accepts later mutations", async () => {
    const { bb, harness } = await load();
    const write = vi.spyOn(bb.storage.kv, "set").mockRejectedValueOnce(new Error("write failed"));
    try {
      await expect(enable(harness, "th_failed")).rejects.toThrow("write failed");
      expect(await harness.behavior.callRpc("get_state", { threadId: "th_failed" })).toMatchObject({ enabled: false });
      expect(metadata["th_failed"]).toBeUndefined();

      await enable(harness, "th_later");
      expect(await bb.storage.kv.get("state")).toMatchObject({ th_later: { enabled: true } });
      expect(await harness.behavior.callRpc("get_state", { threadId: "th_later" })).toMatchObject({ enabled: true });
    } finally {
      write.mockRestore();
    }
  });

  it("reports the effective enforcement and the plugin defaults", async () => {
    const { harness } = await load({ enforcement: "block", maxNudges: 5 });
    const before = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      enabled: boolean;
      effectiveEnforcement: string;
    };
    expect(before.enabled).toBe(false);
    expect(before.effectiveEnforcement).toBe("block");

    await enable(harness);
    const after = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      enabled: boolean;
      effectiveEnforcement: string;
      maxNudges: number;
    };
    expect(after.enabled).toBe(true);
    expect(after.effectiveEnforcement).toBe("block");
    expect(after.maxNudges).toBe(5);
  });

  it("toggles the new-thread default", async () => {
    const { harness } = await load();
    expect(await harness.behavior.callRpc("get_default")).toEqual({ enabled: false });
    expect(await harness.behavior.callRpc("set_default", { enabled: true })).toEqual({
      enabled: true,
    });
    expect(await harness.behavior.callRpc("get_default")).toEqual({ enabled: true });
  });

  it("retains current or inherited policy fallbacks when stored values or writes are malformed", async () => {
    const { harness } = await load({ orchestratorSubagents: "none", workerSubagents: "allowed" }, undefined, {}, {
      project_settings: { proj_1: { orchestratorSubagents: "invalid", workerSubagents: false } },
    });
    for (const projectId of [null, "proj_1"]) {
      for (const [key, value] of [["orchestratorSubagents", "invalid"], ["workerSubagents", 42]] as const) {
        const result = await harness.behavior.callRpc("set_scope_setting", { projectId, key, value }) as { values: unknown };
        expect(result.values).toMatchObject({ orchestratorSubagents: "none", workerSubagents: "allowed" });
      }
    }
    const invalid = await load({ orchestratorSubagents: "invalid", workerSubagents: 42 });
    expect(await invalid.harness.behavior.callRpc("get_scope_settings", { projectId: null }))
      .toMatchObject({ values: { orchestratorSubagents: "read-only", workerSubagents: "blocked" } });
    const restarted = await harness.lifecycle.reload(plugin);
    hosts.push(restarted.harness);
    expect(await restarted.harness.behavior.callRpc("get_scope_settings", { projectId: "proj_1" }))
      .toMatchObject({ values: { orchestratorSubagents: "none", workerSubagents: "allowed" } });
  });

  it("reads and writes one scope's settings, and refuses to clear the global record", async () => {
    const { bb, harness } = await load({ enforcement: "instruct", maxNudges: 5 });
    const globals = {
      enforcement: "instruct",
      allowReadCommands: true,
      maxNudges: 5,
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
    expect(await harness.behavior.callRpc("get_scope_settings", { projectId: null })).toEqual({
      values: globals,
      global: globals,
      overridden: [],
    });

    const written = (await harness.behavior.callRpc("set_scope_setting", {
      projectId: null,
      key: "maxParallelWorkers",
      value: 2,
    })) as { values: { maxParallelWorkers: number }; overridden: string[] };
    expect(written.values.maxParallelWorkers).toBe(2);
    expect(written.overridden).toEqual([]);
    // Stored, not just mirrored: the next read and a thread's own view both see it.
    expect(await bb.storage.kv.get("settings")).toMatchObject({ maxParallelWorkers: 2 });
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      maxParallelWorkers: number;
    };
    expect(state.maxParallelWorkers).toBe(2);

    // The global record has nothing above it, so there is no inherit to fall back to.
    await expect(
      harness.behavior.callRpc("set_scope_setting", { projectId: null, key: "maxNudges", value: null }),
    ).rejects.toThrow(/no inherited value/);
  });

  it("clears the violation record", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_c", workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));

    const cleared = (await harness.behavior.callRpc("clear_violations", {
      threadId: THREAD,
    })) as { violations: unknown[]; nudgeCount: number };
    expect(cleared.violations).toEqual([]);
    expect(cleared.nudgeCount).toBe(0);
  });

  it("records identified OMP subagents whose definitions cannot be verified", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    const subagent = (id: string, agent: string, seq: number) => workRow({
      id, workKind: "tool", toolName: "task", turnId: "turn_2", sourceSeqStart: seq, sourceSeqEnd: seq,
      toolArgs: { tasks: [{ agent, task: "Create the file" }] },
    });
    timelineRows = [...timelineRows, subagent("row_scout", "scout", 3), subagent("row_task", "task", 4)];
    // The original live OMP repro had no tool identity at all. Keep it
    // conservative without guessing a launch or trusting the agent's name.
    timelineRows.push(workRow({ id: "row_opaque", workKind: "tool", toolName: "other", turnId: "turn_2",
      sourceSeqStart: 5, sourceSeqEnd: 5, toolArgs: { tasks: [{ agent: "task", task: "Create the file" }] } }));
    timelineMaxSeq = 5;
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
    const listed = await harness.behavior.runCli(["violations", "--thread", THREAD]);
    expect(listed.stdout).toContain("started subagent `task` itself");
    expect(listed.stdout).toContain("`scout`");
    expect(listed.stdout).toContain("unidentified OMP tool");
  });

  it.each(["Explore", "Plan"])("does not mistake cached built-in telemetry for launch-specific proof of native Claude %s", async (name) => {
    const { bb, harness } = await load({ enforcement: "block" });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, providerId: "claude-code" }));
    harness.inspection.sdk.stub("threads.context", async () => ({ usage: {
      estimated: true, usedTokens: 10, modelContextWindow: 1000,
      snapshot: {
        capturedAt: "2020-01-01T00:00:00.000Z", providerSessionId: "old_session", providerTurnId: null,
        model: "claude-test", usedTokens: 10, contextWindowTokens: 1000, autoCompactAtTokens: null,
        estimated: true,
        categories: [{ id: "agents", kind: "used", label: "Agents", tokens: 10,
          entries: [{ id: name, label: `${name} (built-in)`, tokens: 10 }] }],
      },
    } }));
    await arm(harness);
    timelineRows.push(workRow({
      id: "native_read", workKind: "delegation", toolName: "delegation", subagentType: null,
      turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 3,
      presentation: { label: { pending: "Running subagent", completed: "Subagent finished" },
        detail: `${name} agent · model haiku` },
    }));
    timelineMaxSeq = 3;
    await idle(harness);
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 3,
        violations: [expect.objectContaining({ detail: `started subagent \`${name}\` itself` })] } });
    });
    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
    expect(harness.inspection.sdk.callsTo("threads.context")).toEqual([]);
  });

  it.each(["custom", "unavailable"])("keeps a native Claude definition conservative when %s", async (source) => {
    const { harness } = await load({ enforcement: "block" });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, providerId: "claude-code" }));
    harness.inspection.sdk.stub("threads.context", async () => {
      if (source === "unavailable") throw new Error("offline");
      return { usage: {
        estimated: true, usedTokens: 10, modelContextWindow: 1000,
        snapshot: {
          capturedAt: new Date().toISOString(), providerSessionId: "session_1", providerTurnId: null,
          model: "claude-test", usedTokens: 10, contextWindowTokens: 1000, autoCompactAtTokens: null,
          estimated: true,
          categories: [{ id: "agents", kind: "used", label: "Custom agents", tokens: 10,
            entries: [{ id: "custom", label: "Explore (project)", tokens: 10 }] }],
        },
      } };
    });
    await arm(harness);
    timelineRows.push(workRow({ id: "custom_read", workKind: "delegation", toolName: "delegation",
      subagentType: null, turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 3,
      presentation: { detail: "Explore agent" } }));
    timelineMaxSeq = 3;
    await idle(harness);
    await vi.waitFor(() => expect(stoppedThreads).toEqual([THREAD]));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [expect.objectContaining({ detail: "started subagent `Explore` itself" })],
    });
  });

  it.each(["read-only", "none"])("allows normalised Codex result collection and cleanup under %s", async (subagents) => {
    const { bb, harness } = await load({ enforcement: "block", orchestratorSubagents: subagents });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, providerId: "codex" }));
    await arm(harness);
    for (const [index, [pending, completed]] of [
      ["Waiting for agents", "Waited for agents"], ["Messaging agent", "Messaged agent"],
      ["Closing agent", "Closed agent"],
    ].entries()) {
      timelineRows.push(workRow({ id: `coordination_${index}`, workKind: "delegation", toolName: "delegation",
        subagentType: null, turnId: "turn_2", sourceSeqStart: index + 3, sourceSeqEnd: index + 3,
        presentation: { label: { pending, completed } } }));
    }
    timelineMaxSeq = 5;
    await idle(harness);
    await vi.waitFor(async () => {
      expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { lastSeq: 5, violations: [] } });
    });
    expect(stoppedThreads).toEqual([]);
    expect(sentTexts).toEqual([]);
  });

  it("publishes a realtime signal the composer can refetch on", async () => {
    const { harness } = await load();
    await enable(harness);
    expect(
      harness.inspection.realtimeSignals.some((signal) => signal.channel === "orchestrator-state"),
    ).toBe(true);
  });

  it("drops malformed entries in a stored array instead of failing a read", async () => {
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: {
        enabled: true,
        enforcement: null,
        enabledAt: new Date().toISOString(),
        touchedAt: Date.now(),
        violations: [
          { id: "v1", turnId: "t1", workKind: "command", detail: "ran `x`", detectedAt: 1 },
          null,
          {},
        ],
        seenRowIds: ["row_1", null, 7],
        delegations: [
          { threadId: WORKER, title: "w", task: "t", createdAt: 1, status: "completed" },
          null,
          {},
        ],
        lastSeq: 0,
        graceTurnIds: [null, "turn_1"],
        graceSlots: 1,
        nudgeCount: 0,
        lastNudgeTurnId: null,
        lastStopTurnId: null,
        turnStartedAt: 0,
        lastReviewNudge: null,
      },
    });
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      violations: { id: string }[];
      delegations: { threadId: string }[];
      unreviewed: number;
    };
    // The valid entries survive intact; the foreign ones are dropped.
    expect(state.violations.map((violation) => violation.id)).toEqual(["v1"]);
    expect(state.delegations.map((delegation) => delegation.threadId)).toEqual([WORKER]);
    expect(state.unreviewed).toBe(1);
    // A later scan over the repaired state keeps working.
    await idle(harness);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      violations: [{ id: "v1" }],
    });
  });

  it("survives an idle event whose stored delegation is malformed", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const { harness } = await load({}, {
        [THREAD]: {
          enabled: true,
          enforcement: null,
          enabledAt: new Date().toISOString(),
          touchedAt: Date.now(),
          violations: [],
          seenRowIds: [],
          delegations: [null],
          lastSeq: 0,
          graceTurnIds: [],
          graceSlots: 1,
          nudgeCount: 0,
          lastNudgeTurnId: null,
          lastStopTurnId: null,
          turnStartedAt: 0,
          lastReviewNudge: null,
        },
      });
      await idle(harness);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("evicts by touch time even when a stored touchedAt is not a number", async () => {
    const seed: Record<string, unknown> = {};
    for (let index = 1; index <= 300; index += 1) {
      seed[`th_${index}`] = { enabled: false, touchedAt: index };
    }
    seed.th_bad = { enabled: false, touchedAt: "recently" };
    const { bb, harness } = await load({}, seed);
    await enable(harness);
    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    expect(Object.keys(raw)).toHaveLength(300);
    // The unreadable timestamp falls back to 0, so that row is the oldest.
    expect(raw.th_bad).toBeUndefined();
    expect(raw.th_2).toBeDefined();
  });

  it("keeps the persisted map under the byte budget without losing the newest thread", async () => {
    const detail = "x".repeat(100);
    const seed: Record<string, unknown> = {};
    for (let index = 1; index <= 20; index += 1) {
      seed[`th_${index}`] = {
        enabled: false,
        touchedAt: index,
        violations: Array.from({ length: 60 }, (_, at) => ({
          id: `v_${index}_${at}`,
          turnId: "turn_1",
          workKind: "command",
          detail,
          detectedAt: index,
        })),
      };
    }
    // ~220 KB of rows: seedable (under the store's 256 KB limit) but well past
    // the plugin's 192 KB budget, so the next write has to prune before it can
    // succeed.
    const { bb, harness } = await load({}, seed);
    await enable(harness);

    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    // (a) the persisted map fits the budget the store enforces.
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    // (b) the newest thread and the newest seeded row survived the trim.
    expect(raw[THREAD]).toMatchObject({ enabled: true });
    expect(raw.th_20).toBeDefined();
    expect(Object.keys(raw).length).toBeLessThan(20);
    // (c) the write succeeded and a surviving row still reads back whole.
    const kept = (await harness.behavior.callRpc("get_state", {
      threadId: "th_20",
    })) as OrchestratorStateDto;
    expect(kept.violations).toHaveLength(60);
  });
});

describe("state persistence", () => {
  it("keeps a large enabled record while smaller disabled ones still fit", async () => {
    const big = "x".repeat(MAX_STATE_BYTES - 20_000);
    const seed: Record<string, unknown> = {
      th_big: { enabled: true, touchedAt: 1, lastReviewNudge: big },
    };
    for (let index = 2; index <= 6; index += 1) {
      seed[`th_small_${index}`] = { enabled: false, touchedAt: index, lastReviewNudge: "y".repeat(8_000) };
    }
    const { bb, harness } = await load({}, seed);
    await enable(harness, "th_write");
    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    expect(raw.th_big).toMatchObject({ enabled: true });
    expect(raw.th_write).toMatchObject({ enabled: true });
  });

  it("counts the byte budget in UTF-8 bytes, not code units", async () => {
    // ~100 K code units but ~200 K UTF-8 bytes: a code-unit budget would keep
    // the whole map, the byte budget has to evict the oldest row.
    const seed: Record<string, unknown> = {
      th_old: { enabled: false, touchedAt: 1, lastReviewNudge: "😀".repeat(50_000) },
      th_new: { enabled: false, touchedAt: 2 },
    };
    expect(JSON.stringify(seed).length).toBeLessThan(MAX_STATE_BYTES);
    expect(Buffer.byteLength(JSON.stringify(seed), "utf8")).toBeGreaterThan(MAX_STATE_BYTES);

    const { bb, harness } = await load({}, seed);
    await enable(harness, "th_write");

    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    expect(raw.th_old).toBeUndefined();
    expect(raw.th_new).toBeDefined();
    expect(raw.th_write).toMatchObject({ enabled: true });
    // The eviction is announced, never silent.
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("th_old"),
      ),
    ).toBe(true);
  });

  it("starts empty when the stored state cannot be read, then recovers on the next write", async () => {
    const { bb, harness } = await load();
    const realGet = bb.storage.kv.get.bind(bb.storage.kv);
    const read = vi.spyOn(bb.storage.kv, "get").mockImplementation(async (key: string) => {
      if (key === "state") throw new Error("corrupt json");
      return realGet(key);
    });
    try {
      // A corrupt store must not throw out of a read: an unknown thread simply
      // has no state, which is what every caller already handles.
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
      expect(state.enabled).toBe(false);
      expect(
        harness.inspection.logEntries.some(
          (entry) => entry.level === "warn" && entry.message.includes("state read failed"),
        ),
      ).toBe(true);
    } finally {
      read.mockRestore();
    }
    await enable(harness);
    expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { enabled: true } });
  });

  it("treats an array-shaped stored state as empty instead of harvesting its indices", async () => {
    const { bb, harness } = await load(
      {},
      [{ enabled: true, touchedAt: 1 }] as unknown as Record<string, unknown>,
    );
    await enable(harness);
    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    // The array's element must not come back as a thread keyed "0".
    expect(Object.keys(raw)).toEqual([THREAD]);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("not an object"),
      ),
    ).toBe(true);
  });

  it("keeps a stored __proto__ thread id instead of letting it become the map's prototype", async () => {
    // A hostile or stale store can name a row "__proto__": a plain
    // `map[id] = row` would set the map's prototype and the row would vanish
    // from Object.keys and JSON.stringify.
    const seed: Record<string, unknown> = {};
    for (let index = 0; index < 300; index += 1) {
      seed[`th_${index}`] = { enabled: false, touchedAt: index };
    }
    Object.defineProperty(seed, "__proto__", {
      value: { enabled: true, touchedAt: 9_999 },
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const { bb, harness } = await load({}, seed);
    await enable(harness);

    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(raw, "__proto__")).toBe(true);
    // The count cap still evicted the oldest real row, not the newer proto row.
    expect(raw.th_0).toBeUndefined();
    expect(raw.th_299).toBeDefined();
    // Nothing leaked onto Object.prototype.
    expect(({} as Record<string, unknown>).enabled).toBeUndefined();
  });

  it("does not let a read that was in flight when a write landed resurrect the pre-write map", async () => {
    const { bb, harness } = await load();
    const realGet = bb.storage.kv.get.bind(bb.storage.kv);
    let stateReads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi.spyOn(bb.storage.kv, "get").mockImplementation(async (key: string) => {
      const value = await realGet(key);
      // Hold the first state read open until a write has already committed, so
      // it resolves with a snapshot older than the cache.
      if (key === "state" && (stateReads += 1) === 1) await gate;
      return value;
    });
    try {
      const pending = harness.behavior.callRpc("get_state", { threadId: "th_read" });
      await vi.waitFor(() => expect(stateReads).toBe(1));
      await enable(harness, "th_a");
      release();
      await pending;
      await enable(harness, "th_b");

      const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
      expect(raw).toMatchObject({ th_a: { enabled: true }, th_b: { enabled: true } });
    } finally {
      read.mockRestore();
    }
  });
});

describe("cli", () => {
  it("reports the reminder budget split by the gate that spent it", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    harness.inspection.sdk.stub("threads.timeline", async () => ({
      rows: [],
      maxSeq: 4,
      delta: {
        upsertRows: [
          workRow({
            id: "row_split", workKind: "file-change", turnId: "turn_2",
            sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "split.ts" },
          }),
        ],
      },
    }));
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state).toMatchObject({ nudgeCount: 1, violationNudges: 1, reviewNudges: 0 });

    const status = await harness.behavior.runCli(["status", "--thread", THREAD]);
    // The gates now spend separate counters, each against its own cap (#6), so the
    // line reports "n of max" per gate instead of one shared budget.
    expect(status.stdout).toContain("1 of 3 for direct work, 0 of 3 for unjudged workers");
  });

  it("bounds the verdict-owed records that outlive the newest window", async () => {
    const { harness } = await load({ enforcement: "instruct", maxParallelWorkers: 0, maxDelegationsPerTurn: 0 });
    await enable(harness, THREAD, "instruct");
    let workerNumber = 0;
    harness.inspection.sdk.stub("threads.spawn", async () =>
      makeThreadResponse({ id: `th_w${++workerNumber}`, parentThreadId: THREAD }),
    );
    // Past both the record window (50) and the verdict-owed ceiling (200): the array is
    // re-serialized on every mutation, so "never drop an owed record" needs a bound of its
    // own. The newest owed records survive.
    for (let index = 0; index < 260; index += 1) {
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: `Task ${index}` },
        { threadId: THREAD, projectId: "proj_1" },
      );
    }
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      delegations: { threadId: string }[];
      unreviewed: number;
    };
    expect(state.delegations.length).toBe(60);
    expect(state.unreviewed).toBe(60);
    expect(state.delegations.map((delegation) => delegation.threadId)).toContain("th_w260");
    expect(state.delegations.map((delegation) => delegation.threadId)).not.toContain("th_w1");
  });

  it("delegates after enabling a session that started without the native tool", async () => {
    const { harness } = await load();
    const originalSession = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({ thread: { id: THREAD } }),
    );
    expect(originalSession.tools).toEqual([]);
    await enable(harness);
    const result = await harness.behavior.runCli([
      "delegate", "--task", "Implement the retry policy; add tests", "--title", "Retry policy",
    ], { threadId: THREAD, projectId: "proj_1" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(WORKER);
    expect(result.stdout).toContain("the worker finished the task");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      projectId: "proj_1", parentThreadId: THREAD,
      prompt: "Implement the retry policy; add tests", title: "Retry policy",
      environment: { type: "reuse", environmentId: "env_1" },
    });
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      delegations: [{ threadId: WORKER, status: "idle" }],
    });
  });

  it("supports CLI fan-out and derives an explicit parent's project", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("threads.get", async () =>
      makeThreadResponse({ id: THREAD, projectId: "proj_parent", environmentId: "env_1" }),
    );
    const result = await harness.behavior.runCli([
      "delegate", "--thread", THREAD, "--task", "Implement retries", "--no-wait", "--hidden", "--json",
    ], { threadId: THREAD, projectId: "proj_elsewhere" });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout!).output).toContain("without waiting");
    expect(spawned[0]).toMatchObject({
      projectId: "proj_parent", parentThreadId: THREAD, visibility: "hidden",
    });
    expect(harness.inspection.sdk.callsTo("threads.wait")).toEqual([]);
  });

  it("pins the requested provider and model through CLI delegation", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    const result = await harness.behavior.runCli([
      "delegate", "--task", "Probe the contract and scope",
      "--provider", "grok", "--model", "grok-test-model", "--no-wait",
    ], { threadId: THREAD, projectId: "proj_1" });
    expect(result.exitCode).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      providerId: "grok",
      model: "grok-test-model",
      parentThreadId: THREAD,
    });
    expect(harness.inspection.sdk.callsTo("threads.update")).toEqual([]);
  });

  it("lets CLI delegation name its workspace when the scope is mixed", async () => {
    const { harness } = await load({ workerWorkspace: "mixed" });
    await enable(harness);
    const context = { threadId: THREAD, projectId: "proj_1" };
    const unnamed = await harness.behavior.runCli(["delegate", "--task", "Unnamed unit", "--no-wait"], context);
    expect(unnamed.exitCode).not.toBe(0);
    expect(spawned).toHaveLength(0);
    const named = await harness.behavior.runCli(["delegate", "--task", "Named unit", "--workspace", "shared", "--no-wait"], context);
    expect(named.exitCode).toBe(0);
    expect(spawned).toHaveLength(1);
  });

  it.each(["--provider-id", "--providerId"])("accepts the %s CLI alias", async (flag) => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    const result = await harness.behavior.runCli([
      "delegate", "--task", "Probe the scope", flag, "grok",
      "--model", "grok-test-model", "--no-wait",
    ], { threadId: THREAD });
    expect(result.exitCode).toBe(0);
    expect(spawned[0]).toMatchObject({ providerId: "grok", model: "grok-test-model" });
  });

  it("accepts matching provider aliases after trimming", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    await harness.behavior.callAgentTool(DELEGATE_TOOL, {
      task: "Probe matching aliases", provider: " grok ", providerId: "grok",
      model: "grok-test-model", waitForResult: false,
    }, { threadId: THREAD });
    expect(spawned[0]).toMatchObject({ providerId: "grok", model: "grok-test-model" });
  });

  it("refuses conflicting provider aliases without spawning", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    await expect(harness.behavior.callAgentTool(DELEGATE_TOOL, {
      task: "Probe conflicting aliases", provider: "grok", providerId: "other",
      model: "grok-test-model", waitForResult: false,
    }, { threadId: THREAD })).rejects.toThrow("must match");
    expect(spawned).toEqual([]);
  });

  it.each(["provider", "providerId"])("does not retarget an unknown %s to the model owner", async (field) => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, PIN_CATALOG);
    await enable(harness);
    await expect(harness.behavior.callAgentTool(DELEGATE_TOOL, {
      task: "Probe unknown pins", [field]: "other", model: "grok-test-model",
      waitForResult: false,
    }, { threadId: THREAD })).rejects.toThrow("Unknown worker provider");
    expect(spawned).toEqual([]);
  });

  it.each(["provider", "providerId"])("refuses a model incompatible with the pinned %s", async (field) => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, {
      providers: [...CATALOG.providers!, ...PIN_CATALOG.providers!],
      models: { ...CATALOG.models, ...PIN_CATALOG.models },
    });
    await enable(harness);
    await expect(harness.behavior.callAgentTool(DELEGATE_TOOL, {
      task: "Probe incompatible pins", [field]: "grok", model: "claude-opus-5-5",
      waitForResult: false,
    }, { threadId: THREAD })).rejects.toThrow("pinned provider");
    expect(spawned).toEqual([]);
  });

  it("advertises worker pins in CLI help", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["delegate", "--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--provider");
    expect(result.stdout).toContain("--model");
    expect(spawned).toEqual([]);
  });

  it.each(["tool", "cli"])("preserves project worker execution through %s delegation", async (route) => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast", reasoningLevel: "high" },
    });
    const context = { threadId: THREAD, projectId: "proj_1" };
    if (route === "tool") {
      await harness.behavior.callAgentTool(DELEGATE_TOOL, { task: "Review scoped execution", waitForResult: false }, context);
    } else {
      const result = await harness.behavior.runCli(["delegate", "--task", "Review scoped execution", "--no-wait"], context);
      expect(result.exitCode).toBe(0);
    }
    expect(spawned[0]).toMatchObject({
      projectId: "proj_1", providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast", reasoningLevel: "high",
    });
    expect(spawned[0]).not.toHaveProperty("fallback");
    expect(spawned[0]).not.toHaveProperty("presets");
  });

  it("keeps the worker cap on CLI delegation", async () => {
    const { harness } = await load({ maxParallelWorkers: 1 });
    await enable(harness);
    const context = { threadId: THREAD, projectId: "proj_1" };
    const first = await harness.behavior.runCli(["delegate", "--task", "First unit", "--no-wait"], context);
    expect(first.exitCode).toBe(0);
    const second = await harness.behavior.runCli(["delegate", "--task", "Second unit", "--no-wait", "--json"], context);
    expect(second.exitCode).toBe(1);
    expect(spawned).toHaveLength(1);
  });

  it("refuses CLI delegation after the mode is switched off", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false });
    const result = await harness.behavior.runCli(["delegate", "--task", "Stale session unit", "--json"], {
      threadId: THREAD, projectId: "proj_1",
    });
    expect(result.exitCode).toBe(1);
    expect(spawned).toEqual([]);
  });

  it("rejects invalid CLI delegation arguments before spawning", async () => {
    const { harness } = await load();
    for (const args of [
      ["--task", ""],
      ["--task", "x".repeat(20_001)],
      ["--task", "x", "--timeout", "9"],
      ["--task", "x", "--provider", ""],
      ["--task", "x", "--provider", "   "],
      ["--task", "x", "--provider", "x".repeat(121)],
      ["--task", "x", "--model", ""],
      ["--task", "x", "--model", "   "],
      ["--task", "x", "--model", "x".repeat(201)],
    ]) {
      const result = await harness.behavior.runCli(["delegate", ...args, "--json"], { threadId: THREAD });
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout!).ok).toBe(false);
    }
    expect(spawned).toEqual([]);
  });

  it("turns the mode on and reports it", async () => {
    const { harness } = await load();
    const on = await harness.behavior.runCli(["on", "--thread", THREAD]);
    expect(on.exitCode).toBe(0);
    expect(on.stdout).toContain("ON");

    const status = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(status.stdout).toContain("orchestrator mode: ON");

    const off = await harness.behavior.runCli(["off", "--thread", THREAD]);
    expect(off.stdout).toContain("off");
    const after = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(after.stdout).toContain("orchestrator mode: off");
  });

  it("targets the invoking thread when no --thread is given", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["on"], { threadId: THREAD });
    expect(result.exitCode).toBe(0);
    expect(metadata[THREAD]).toEqual(writeMirror({ enabled: true, enforcement: null }));
  });

  it("explains itself when there is no thread to act on", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["status"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("--thread");
  });

  it("emits JSON when asked", async () => {
    const { harness } = await load();
    await harness.behavior.runCli(["on", "--thread", THREAD]);
    const result = await harness.behavior.runCli(["status", "--thread", THREAD, "--json"]);
    const parsed = JSON.parse(result.stdout) as { enabled: boolean };
    expect(parsed.enabled).toBe(true);
  });

  it("sets and shows the new-thread default", async () => {
    const { harness } = await load();
    expect((await harness.behavior.runCli(["default"])).stdout).toContain("no");
    const set = await harness.behavior.runCli(["default", "on"]);
    expect(set.stdout).toContain("yes");
    const bad = await harness.behavior.runCli(["default", "maybe"]);
    expect(bad.exitCode).not.toBe(0);
  });

  it("accepts an enforcement override and rejects a made-up one", async () => {
    const { harness } = await load();
    const ok = await harness.behavior.runCli([
      "on",
      "--thread",
      THREAD,
      "--enforcement",
      "block",
    ]);
    expect(ok.exitCode).toBe(0);
    const bad = await harness.behavior.runCli([
      "on",
      "--thread",
      THREAD,
      "--enforcement",
      "aggressive",
    ]);
    expect(bad.exitCode).not.toBe(0);
  });

  it("lists and clears violations", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_cli", workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "z.ts" } }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));

    const list = await harness.behavior.runCli(["violations", "--thread", THREAD]);
    expect(list.stdout).toContain("z.ts");
    const cleared = await harness.behavior.runCli([
      "violations",
      "--thread",
      THREAD,
      "--clear",
    ]);
    expect(cleared.stdout).toContain("Cleared");
  });

  it("prints help", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("orchestrator-mode");
  });
});

describe("sweep regressions", () => {
  it("sends one reminder when two idle events race for the same unjudged worker", async () => {
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: {
        enabled: true,
        enforcement: null,
        enabledAt: new Date(Date.now() - 60_000).toISOString(),
        delegations: [
          { threadId: WORKER, title: "Do it", task: "Do it", createdAt: Date.now() - 1_000, status: "idle", verdict: null },
        ],
      },
    });
    await Promise.all([idle(harness), idle(harness)]);
    await vi.waitFor(() => expect(sentTexts.length).toBeGreaterThan(0));
    // The scan runs on the plugin's own debounce timer, so this settle is real time by nature and fake timers cannot
    // drive it; a second reminder would have to arrive inside the same window. Promise.withResolvers is newer than
    // this project's lib, so the file's own idiom is used.
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(sentTexts).toHaveLength(1);
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({ nudgeCount: 1 });
  });

  it("counts delegations against the per-turn cap before the first dispatch", async () => {
    const { harness } = await load({ maxDelegationsPerTurn: 1, maxParallelWorkers: 0 });
    await enable(harness);
    const delegate = (task: string) =>
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task, waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      );
    await delegate("First");
    await expect(delegate("Second")).rejects.toThrow(/caps a turn at 1/);
    expect(spawned).toHaveLength(1);
  });

  it("counts two simultaneous delegations against the parallel cap", async () => {
    const { harness } = await load({ maxParallelWorkers: 1, maxDelegationsPerTurn: 0 });
    await enable(harness);
    const settled = await Promise.allSettled(["First", "Second"].map((task) =>
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task, waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ));
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(spawned).toHaveLength(1);
  });

  it("refuses a delegation once the thread is switched off", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: false, enforcement: null });
    await expect(harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    )).rejects.toThrow(/not in orchestrator mode/);
    expect(spawned).toHaveLength(0);
  });

  it("reads a null or partial state row instead of failing", async () => {
    const partial = "th_partial";
    const { harness } = await load({}, { [THREAD]: null, [partial]: { enabled: true } });
    expect(await harness.behavior.callRpc("get_state", { threadId: THREAD })).toMatchObject({
      enabled: false,
      enforcement: null,
      enabledAt: null,
    });
    expect(await harness.behavior.callRpc("get_state", { threadId: partial })).toMatchObject({
      enabled: true,
      enforcement: null,
      enabledAt: null,
    });
  });

  it("judges a later turn that reuses a seen row id", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await arm(harness);
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_dup", workKind: "file-change", turnId: "turn_2", sourceSeqStart: 3, sourceSeqEnd: 4, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 4;
    await idle(harness);
    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as { violations: unknown[] };
      expect(state.violations).toHaveLength(1);
    });
    // The same id in a later turn is a different act, not a redelivery of the first.
    timelineRows = [
      ...timelineRows,
      workRow({ id: "row_dup", workKind: "file-change", turnId: "turn_3", sourceSeqStart: 5, sourceSeqEnd: 6, change: { path: "b.ts" } }),
    ];
    timelineMaxSeq = 6;
    await idle(harness);
    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as { violations: { turnId: string | null }[] };
      expect(state.violations.map((violation) => violation.turnId)).toEqual(["turn_2", "turn_3"]);
    });
  });

  it("does not let a colon-bearing row id hide a later, different row", async () => {
    // lastSeq starts at 0 so both deliveries are above the cursor, and the rows
    // carry no turnId so neither spends a grace slot.
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: {
        enabled: true,
        enforcement: "guard",
        enabledAt: new Date(Date.now() - 60_000).toISOString(),
        touchedAt: Date.now(),
        violations: [],
        seenRowIds: [],
        lastSeq: 0,
        graceTurnIds: [],
        graceSlots: 1,
        nudgeCount: 0,
        lastNudgeTurnId: null,
        lastStopTurnId: null,
        delegations: [],
        turnStartedAt: 0,
        lastReviewNudge: null,
      },
    });
    // A seq-0 delivery whose id already contains the old `id:seq` separator.
    timelineRows = [
      workRow({ id: "a:1", workKind: "file-change", turnId: undefined, sourceSeqStart: 0, sourceSeqEnd: 0, change: { path: "src/first.ts" } }),
    ];
    timelineMaxSeq = 0;
    await idle(harness);
    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as { violations: { detail: string }[] };
      expect(state.violations.map((violation) => violation.detail)).toEqual(["changed src/first.ts itself"]);
    });
    // `{id:"a", sourceSeqEnd:1}` is a different row, not a redelivery of `a:1`.
    timelineRows = [
      ...timelineRows,
      workRow({ id: "a", workKind: "file-change", turnId: undefined, sourceSeqStart: 1, sourceSeqEnd: 1, change: { path: "src/second.ts" } }),
    ];
    timelineMaxSeq = 1;
    await idle(harness);
    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as { violations: { detail: string }[] };
      expect(state.violations.map((violation) => violation.detail)).toEqual([
        "changed src/first.ts itself",
        "changed src/second.ts itself",
      ]);
    });
  });

  it("keeps workers that are still owed a verdict when the record is trimmed", async () => {
    const { harness } = await load({ enforcement: "instruct", maxParallelWorkers: 0, maxDelegationsPerTurn: 0 });
    await enable(harness, THREAD, "instruct");
    let workerNumber = 0;
    harness.inspection.sdk.stub("threads.spawn", async () =>
      makeThreadResponse({ id: `th_worker_${++workerNumber}`, parentThreadId: THREAD }),
    );
    // One past the record window: the oldest unjudged record must survive the trim, or its verdict becomes impossible.
    for (let index = 0; index < 51; index += 1) {
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: `Task ${index}` },
        { threadId: THREAD, projectId: "proj_1" },
      );
    }
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as {
      delegations: { threadId: string }[];
      unreviewed: number;
    };
    expect(state.unreviewed).toBe(51);
    expect(state.delegations.map((delegation) => delegation.threadId)).toContain("th_worker_1");
  });
});
describe("project scopes", () => {
  const PROJECT = "proj_scoped";
  const OTHER = "proj_other";
  const threadIn = (projectId: string) => makeThreadResponse({ id: THREAD, projectId, environmentId: "env_1" });

  it("resolves a project's settings over the globals, thread first, and reports the scope", async () => {
    const { harness } = await load();
    await enable(harness, THREAD);
    harness.inspection.sdk.stub("threads.get", async () => threadIn(PROJECT));

    const written = await harness.behavior.runCli([
      "scope", "--project", PROJECT, "--enforcement", "block", "--max-nudges", "7", "--max-parallel", "2",
    ]);
    expect(written.exitCode).toBe(0);
    expect(written.stdout).toContain("project proj_scoped");
    expect(written.stdout).toContain("settings overridden: enforcement, maxNudges, maxParallelWorkers");

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state.effectiveEnforcement).toBe("block");
    expect(state.maxNudges).toBe(7);
    expect(state.maxParallelWorkers).toBe(2);

    const status = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(status.stdout).toContain("scope:             project proj_scoped (overrides: enforcement, maxNudges, maxParallelWorkers)");

    // A thread override still wins over the project's.
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: true, enforcement: "instruct" });
    const overridden = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(overridden.effectiveEnforcement).toBe("instruct");
  });

  it("applies a project's fan-out cap to that project only", async () => {
    const { harness } = await load({ maxParallelWorkers: 0 });
    await enable(harness, THREAD);
    let spawned = 0;
    harness.inspection.sdk.stub("threads.spawn", async () =>
      makeThreadResponse({ id: `th_cap${++spawned}`, parentThreadId: THREAD }),
    );
    // Not waiting keeps both workers in flight, which is what the cap counts.
    const delegate = (projectId: string, task: string) =>
      harness.behavior.callAgentTool(DELEGATE_TOOL, { task, waitForResult: false }, { threadId: THREAD, projectId });
    await delegate(PROJECT, "first");
    await delegate(PROJECT, "second");
    expect(spawned).toBe(2);

    await harness.behavior.runCli(["scope", "--project", PROJECT, "--max-parallel", "1"]);
    await expect(delegate(PROJECT, "third")).rejects.toThrow(/caps parallel workers at 1/);
    // The neighbouring project still runs on the global cap.
    await delegate(OTHER, "fourth");
    expect(spawned).toBe(3);
  });

  it("hands a session the contract its project resolves, and the global one to another project", async () => {
    const { harness } = await load();
    await enable(harness, THREAD);
    await harness.behavior.runCli([
      "scope", "--project", PROJECT, "--contract-preset", "review-heavy",
      "--rules", "Never touch files under generated/.",
    ]);
    const scoped = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        project: { id: PROJECT },
        pluginMetadata: writeMirror({ enabled: true, enforcement: null }),
      }),
    );
    expect(scoped.instructions).toContain("Every unit gets checked before you trust it");
    expect(scoped.instructions).toContain("Never touch files under generated/.");

    const other = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD },
        project: { id: OTHER },
        pluginMetadata: writeMirror({ enabled: true, enforcement: null }),
      }),
    );
    expect(other.instructions).not.toContain("Never touch files under generated/.");
    expect(other.instructions).not.toContain("Every unit gets checked before you trust it");
  });

  it("lists project overrides and clears them on request", async () => {
    const { harness } = await load();
    await harness.behavior.runCli(["scope", "--project", PROJECT, "--max-nudges", "9", "--rules", "Prefer the repo skill copies."]);
    const listed = await harness.behavior.runCli(["scope"]);
    expect(listed.stdout).toContain(PROJECT);
    expect(listed.stdout).toContain("settings: maxNudges");

    const cleared = await harness.behavior.runCli(["scope", "--project", PROJECT, "--inherit-all"]);
    expect(cleared.stdout).toContain("none (inherits the globals)");
    expect(cleared.stdout).toContain("inherits the global rules");
    const empty = await harness.behavior.runCli(["scope"]);
    expect(empty.stdout).toContain("no project overrides");
  });

  it("writes the global record from the scope command, and refuses project-only flags there", async () => {
    const { harness } = await load({ enforcement: "instruct" });
    await enable(harness, THREAD);
    harness.inspection.sdk.stub("threads.get", async () => threadIn(PROJECT));

    const written = await harness.behavior.runCli([
      "scope", "--global", "--read-commands", "off", "--max-parallel", "3",
    ]);
    expect(written.exitCode).toBe(0);
    expect(written.stdout).toContain("global: what every project inherits");
    expect(written.stdout).toContain("enforcement:          instruct");
    expect(written.stdout).toContain("read commands:        all commands are work");
    expect(written.stdout).toContain("fan-out cap:          3 in flight, 20 per turn");

    // A project that overrides nothing now reads what the record was set to.
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state.allowReadCommands).toBe(false);
    expect(state.maxParallelWorkers).toBe(3);

    // The global worker execution and rules have their own commands; naming one
    // here would write a second copy of the same value.
    const refused = await harness.behavior.runCli(["scope", "--global", "--rules", "Prefer the repo skill copies."]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("orchestrator-mode contract");
    const both = await harness.behavior.runCli(["scope", "--global", "--project", PROJECT, "--max-parallel", "1"]);
    expect(both.exitCode).not.toBe(0);
    expect(both.stderr).toContain("--global");
  });

});

/** A stored orchestrator row, shaped like the one the plugin writes. */
function storedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    enforcement: null,
    enabledAt: new Date(Date.now() - 60_000).toISOString(),
    touchedAt: Date.now(),
    violations: [],
    seenRowIds: [],
    delegations: [],
    lastSeq: 0,
    graceTurnIds: [],
    graceSlots: 0,
    nudgeCount: 0,
    violationNudges: 0,
    reviewNudges: 0,
    lastNudgeTurnId: null,
    lastStopTurnId: null,
    turnStartedAt: 0,
    lastReviewNudge: null,
    reviewed: 0,
    ...overrides,
  };
}

const SETTLE_WAIT = () => new Promise((resolve) => setTimeout(resolve, 350));

describe("state store overflow", () => {
  it("caps the remembered row ids low", async () => {
    const { bb, harness } = await load({ enforcement: "instruct" });
    await enable(harness);
    timelineRows = Array.from({ length: 120 }, (_, index) =>
      workRow({ id: `row_many_${index}`, workKind: "file-read", turnId: "turn_x", sourceSeqStart: index + 1, sourceSeqEnd: index + 1 }),
    );
    timelineMaxSeq = 120;
    await idle(harness);
    await SETTLE_WAIT();
    const raw = (await bb.storage.kv.get("state")) as Record<string, { seenRowIds: unknown[] }>;
    expect(raw[THREAD]!.seenRowIds.length).toBeLessThanOrEqual(50);
  });

  it("evicts a disabled thread before an enabled one, even a newer disabled one", async () => {
    const seed: Record<string, unknown> = {};
    for (let index = 1; index <= 299; index += 1) {
      seed[`th_on_${index}`] = storedRow({ touchedAt: index });
    }
    seed.th_off_new = storedRow({ enabled: false, touchedAt: 1_000_000 });
    const { bb, harness } = await load({}, seed);
    await enable(harness);
    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    expect(raw.th_off_new).toBeUndefined();
    expect(raw.th_on_1).toBeDefined();
    expect(raw[THREAD]).toMatchObject({ enabled: true });
  });

  it("rebuilds an enabled thread's missing record instead of refusing its delegation", async () => {
    const { bb, harness } = await load();
    metadata[THREAD] = writeMirror({ enabled: true, enforcement: null });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(await bb.storage.kv.get("state")).toMatchObject({ [THREAD]: { enabled: true } });
  });

  it("still refuses a delegation when the thread was never enabled", async () => {
    const { harness } = await load();
    await expect(
      harness.behavior.callAgentTool(DELEGATE_TOOL, { task: "Do it" }, { threadId: THREAD, projectId: "proj_1" }),
    ).rejects.toThrow(/not in orchestrator mode/);
    expect(spawned).toEqual([]);
  });

  it("drops an archived orchestrator's state when it owes nothing", async () => {
    const { bb, harness } = await load();
    await enable(harness);
    await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: THREAD }) });
    await SETTLE_WAIT();
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(THREAD);
  });

  it("drops a deleted orchestrator's state", async () => {
    const { bb, harness } = await load();
    await enable(harness);
    await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: THREAD }) });
    await SETTLE_WAIT();
    expect((await bb.storage.kv.get("state")) as Record<string, unknown>).not.toHaveProperty(THREAD);
  });
});

describe("worker presets survive execution edits", () => {
  const PRESETS = { build: { model: "claude-opus-5-5" } };
  async function withPreset() {
    const loaded = await load({}, undefined, CATALOG);
    await loaded.harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: PRESETS,
    });
    return loaded;
  }
  const read = (harness: FakePluginHarness) =>
    harness.behavior.callRpc("get_worker_execution", null) as Promise<Record<string, unknown>>;

  it("keeps presets when the CLI changes the model, reasoning or permission", async () => {
    const { harness } = await withPreset();
    const result = await harness.behavior.runCli([
      "worker", "--provider", "claude-code", "--model", "claude-haiku-4-5-20251001", "--reasoning", "low", "--permission", "auto",
    ]);
    expect(result.exitCode).toBe(0);
    const config = await read(harness);
    expect(config).toMatchObject({ model: "claude-haiku-4-5-20251001", presets: PRESETS });
  });

  it("keeps presets when the CLI sets or clears the fallback", async () => {
    const { harness } = await withPreset();
    await harness.behavior.runCli(["worker", "--fallback-provider", "claude-code", "--fallback-model", "claude-opus-5-5"]);
    expect(await read(harness)).toMatchObject({ presets: PRESETS, fallback: { model: "claude-opus-5-5" } });
    await harness.behavior.runCli(["worker", "--clear-fallback"]);
    const config = await read(harness);
    expect(config.fallback).toBeUndefined();
    expect(config.presets).toMatchObject(PRESETS);
  });

  it("clears execution and fallback but keeps presets on --clear", async () => {
    const { harness } = await withPreset();
    await harness.behavior.runCli(["worker", "--fallback-provider", "claude-code", "--fallback-model", "claude-opus-5-5"]);
    const result = await harness.behavior.runCli(["worker", "--clear"]);
    expect(result.exitCode).toBe(0);
    const config = await read(harness);
    expect(config.model).toBeUndefined();
    expect(config.providerId).toBeUndefined();
    expect(config.fallback).toBeUndefined();
    expect(config.presets).toMatchObject(PRESETS);
  });

  it("resets everything, presets included, on --clear-all", async () => {
    const { harness } = await withPreset();
    const result = await harness.behavior.runCli(["worker", "--clear-all"]);
    expect(result.exitCode).toBe(0);
    const config = await read(harness);
    expect(config.model).toBeUndefined();
    expect(config.presets).toBeUndefined();
  });

  it("keeps presets when the settings RPC payload omits them, or clears the execution", async () => {
    const { harness } = await withPreset();
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
    });
    expect(await read(harness)).toMatchObject({ model: "claude-haiku-4-5-20251001", presets: PRESETS });
    await harness.behavior.callRpc("set_worker_execution", null);
    const config = await read(harness);
    expect(config.model).toBeUndefined();
    expect(config.presets).toMatchObject(PRESETS);
  });

  it("changes presets over the RPC only through an explicit presets key", async () => {
    const { harness } = await withPreset();
    await harness.behavior.callRpc("set_worker_execution", { presets: {} });
    expect((await read(harness)).presets).toBeUndefined();
  });
});

describe("settle() under cancellation and non-terminal status", () => {
  async function armedWithFallback() {
    const loaded = await load({ workerRetention: "archive-all" }, undefined, CATALOG);
    await loaded.harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: RETRY_TARGET,
    });
    await enable(loaded.harness);
    return loaded;
  }

  it("returns early with no side effects when the signal is aborted", async () => {
    const { bb, harness } = await armedWithFallback();
    let outputs = 0;
    const controller = new AbortController();
    harness.inspection.sdk.stub("threads.wait", async () => {
      controller.abort();
      throw new Error("aborted");
    });
    harness.inspection.sdk.stub("threads.get", async () =>
      makeThreadResponse({ id: WORKER, status: "error", parentThreadId: THREAD }),
    );
    harness.inspection.sdk.stub("threads.output", async () => { outputs += 1; return { output: "stale" }; });

    await harness.behavior
      .callAgentTool(DELEGATE_TOOL, { task: "Do it", verify: true }, { threadId: THREAD, projectId: "proj_1", signal: controller.signal })
      .catch(() => undefined);

    expect(spawned).toHaveLength(1); // no check unit, no fallback retry
    expect(outputs).toBe(0);
    expect(archivedThreads).toEqual([]);
    const raw = (await bb.storage.kv.get("state")) as Record<string, { delegations: { status: unknown }[] }>;
    expect(raw[THREAD]!.delegations[0]!.status).toBeNull();
  });

  it("treats any status other than idle or error as still running", async () => {
    const { bb, harness } = await armedWithFallback();
    let outputs = 0;
    harness.inspection.sdk.stub("threads.wait", async () => { throw new Error("wait failed early"); });
    harness.inspection.sdk.stub("threads.get", async () =>
      makeThreadResponse({ id: WORKER, status: "active", parentThreadId: THREAD }),
    );
    harness.inspection.sdk.stub("threads.output", async () => { outputs += 1; return { output: "half" }; });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", verify: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(1);
    expect(outputs).toBe(0);
    expect(archivedThreads).toEqual([]);
    const raw = (await bb.storage.kv.get("state")) as Record<string, { delegations: { status: unknown }[] }>;
    expect(raw[THREAD]!.delegations[0]!.status).toBeNull();
  });
});

describe("phantom in-flight workers", () => {
  const phantom = (extra: Record<string, unknown> = {}) => ({
    threadId: WORKER, title: "w", task: "t", createdAt: 1, status: null, ...extra,
  });
  const stateOf = async (bb: BbPluginApi) =>
    ((await bb.storage.kv.get("state")) as Record<string, { delegations: Array<Record<string, unknown>> }>)[THREAD]!;

  /** One worker in flight, then the clock moves past the reconcile grace period. */
  async function inFlightWorker(status: "idle" | "active") {
    const loaded = await load({ maxParallelWorkers: 1, maxDelegationsPerTurn: 0 });
    await enable(loaded.harness);
    await loaded.harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "First", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    loaded.harness.inspection.sdk.stub("threads.get", async () => makeThreadResponse({ id: WORKER, status }));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    return loaded;
  }
  const delegateAgain = (harness: FakePluginHarness) =>
    harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Second", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
  afterEach(() => { vi.useRealTimers(); });

  it("re-checks a null-status worker before refusing on the cap", async () => {
    const { bb, harness } = await inFlightWorker("idle");
    await delegateAgain(harness);
    expect(spawned).toHaveLength(2);
    expect((await stateOf(bb)).delegations[0]).toMatchObject({ status: "idle" });
  });

  it("still refuses when the null-status worker really is running", async () => {
    const { harness } = await inFlightWorker("active");
    await expect(delegateAgain(harness)).rejects.toThrow(/caps parallel workers at 1/);
    expect(spawned).toHaveLength(1);
  });

  it("reconciles phantom workers at startup", async () => {
    const { bb, harness } = await load({}, { [THREAD]: storedRow({ delegations: [phantom()] }) });
    harness.inspection.sdk.stub("threads.get", async () => makeThreadResponse({ id: WORKER, status: "idle" }));
    await harness.behavior.runService("queue-recovery").done;
    expect((await stateOf(bb)).delegations[0]).toMatchObject({ status: "idle" });
  });

  it("settles a worker that was archived", async () => {
    const { bb, harness } = await load({}, { [THREAD]: storedRow({ delegations: [phantom()] }) });
    await harness.behavior.emitThreadEvent("thread.archived", { thread: makeThreadResponse({ id: WORKER, status: "idle" }) });
    await SETTLE_WAIT();
    expect((await stateOf(bb)).delegations[0]).toMatchObject({ status: "idle" });
  });

  it("forgets a worker that was deleted", async () => {
    const { bb, harness } = await load({}, { [THREAD]: storedRow({ delegations: [phantom()] }) });
    await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: WORKER }) });
    await SETTLE_WAIT();
    expect((await stateOf(bb)).delegations).toEqual([]);
  });
});

describe("separate nudge counters", () => {
  it("still sends an unjudged-worker reminder when direct-work reminders are spent", async () => {
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: storedRow({
        nudgeCount: 3, violationNudges: 3,
        delegations: [{ threadId: WORKER, title: "w", task: "t", createdAt: 1, status: "idle" }],
      }),
    });
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts.filter((text) => /review is missing/i.test(text))).toHaveLength(1));
  });

  it("still corrects direct work when unjudged-worker reminders are spent", async () => {
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: storedRow({ nudgeCount: 3, reviewNudges: 3 }),
    });
    timelineRows = [
      workRow({ id: "row_dw", workKind: "file-change", turnId: "turn_1", sourceSeqStart: 2, sourceSeqEnd: 2, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 2;
    await idle(harness);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(1));
  });

  it("caps each counter at maxNudges", async () => {
    const { harness } = await load({ enforcement: "guard" }, {
      [THREAD]: storedRow({
        nudgeCount: 6, violationNudges: 3, reviewNudges: 3,
        delegations: [{ threadId: WORKER, title: "w", task: "t", createdAt: 1, status: "idle" }],
      }),
    });
    timelineRows = [
      workRow({ id: "row_dw2", workKind: "file-change", turnId: "turn_1", sourceSeqStart: 2, sourceSeqEnd: 2, change: { path: "a.ts" } }),
    ];
    timelineMaxSeq = 2;
    await idle(harness);
    await SETTLE_WAIT();
    expect(sentTexts).toEqual([]);
  });
});

describe("shared constants", () => {
  it("imports the worker constants from ./shared rather than defining them", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/export const WORKER_(RETENTION|WORKSPACES|MODEL_POLICY_DESCRIPTIONS)\b/);
    expect(source).toMatch(/WORKER_RETENTION,[\s\S]*from "\.\/shared"/);
  });
});

describe("pinned policy refuses permissionMode", () => {
  it("refuses a delegation that passes permissionMode under pinned", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness);
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do it", permissionMode: "full", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/permissionMode/);
    expect(spawned).toEqual([]);
  });

  it("allows permissionMode once the scope is flexible", async () => {
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, CATALOG);
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", permissionMode: "full", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned[0]).toMatchObject({ permissionMode: "full" });
  });
});

describe("CLI delegate caller checks", () => {
  it("refuses --thread naming a thread other than the caller", async () => {
    const { harness } = await load();
    await enable(harness);
    await enable(harness, "th_other");
    const result = await harness.behavior.runCli(
      ["delegate", "--task", "Do it", "--thread", "th_other", "--no-wait"],
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(result.exitCode).toBe(1);
    expect(spawned).toEqual([]);
  });

  it("refuses a caller that is itself a recorded worker", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do it", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const result = await harness.behavior.runCli(["delegate", "--task", "Nested", "--no-wait"], {
      threadId: WORKER, projectId: "proj_1",
    });
    expect(result.exitCode).toBe(1);
    expect(spawned).toHaveLength(1);
  });

  it("refuses a caller stamped as a worker in its metadata", async () => {
    const { harness } = await load();
    await enable(harness, "th_stamped");
    metadata["th_stamped"] = { ...(metadata["th_stamped"] ?? {}), workerFor: THREAD };
    const result = await harness.behavior.runCli(["delegate", "--task", "Nested", "--no-wait"], {
      threadId: "th_stamped", projectId: "proj_1",
    });
    expect(result.exitCode).toBe(1);
    expect(spawned).toEqual([]);
  });
});

describe("state store growth and retention", () => {
  it("caps stored task, notes, and failure to 300 chars with ellipsis while spawning with full brief", async () => {
    const { bb, harness } = await load({ enforcement: "instruct" });
    await enable(harness, THREAD, "instruct");
    const longTask = `HEAD ${"a".repeat(1200)} TAIL`;
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: longTask, waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Full prompt goes to threads.spawn, while stored task is capped.
    expect(spawned[0]!.prompt).toBe(longTask);

    const longFailure = `ERR ${"f".repeat(1200)}`;
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: WORKER, status: "error" }),
      error: longFailure,
    });
    await SETTLE_WAIT();

    const longNotes = `NOTES ${"n".repeat(1200)}`;
    await harness.behavior.callAgentTool(
      REVIEW_TOOL,
      { workerThreadId: WORKER, verdict: "rejected", notes: longNotes },
      { threadId: THREAD },
    );

    const raw = (await bb.storage.kv.get("state")) as Record<
      string,
      { delegations: Array<{ task: string; notes: string | null; failure: string | null }> }
    >;
    const delegation = raw[THREAD]!.delegations[0]!;
    expect(delegation.task.length).toBeLessThanOrEqual(300);
    expect(delegation.task.endsWith("…")).toBe(true);
    expect(delegation.notes!.length).toBeLessThanOrEqual(300);
    expect(delegation.notes!.endsWith("…")).toBe(true);
    expect(delegation.failure!.length).toBeLessThanOrEqual(300);
    expect(delegation.failure!.endsWith("…")).toBe(true);
  });

  it("keeps unsettled and unjudged delegations ahead of settled history when trimming", async () => {
    const { harness } = await load({ enforcement: "instruct", maxParallelWorkers: 0, maxDelegationsPerTurn: 0 });
    await enable(harness, THREAD, "instruct");
    let workerNumber = 0;
    harness.inspection.sdk.stub("threads.spawn", async () =>
      makeThreadResponse({ id: `th_w_${++workerNumber}`, parentThreadId: THREAD }),
    );
    // First worker stays unsettled (waitForResult: false).
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Unsettled worker", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Second worker settles and stays unjudged.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Unjudged worker" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Next 40 workers settle and get accepted verdicts (past MAX_DELEGATIONS = 30).
    for (let i = 0; i < 40; i += 1) {
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: `Settled ${i}` },
        { threadId: THREAD, projectId: "proj_1" },
      );
      await harness.behavior.callAgentTool(
        REVIEW_TOOL,
        { workerThreadId: `th_w_${workerNumber}`, verdict: "accepted" },
        { threadId: THREAD },
      );
    }
    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    const ids = state.delegations.map((d) => d.threadId);
    expect(ids).toContain("th_w_1"); // unsettled survived
    expect(ids).toContain("th_w_2"); // unjudged survived
    expect(ids.length).toBe(30);
  });

  it("trims one huge thread (settled delegations, then seenRowIds) so persisted state never exceeds MAX_STATE_BYTES", async () => {
    // Build a single thread whose record alone exceeds MAX_STATE_BYTES (~225 KB,
    // under the fake host's 256 KB seed limit but past the 192 KB plugin budget).
    const hugeSettledDelegations = Array.from({ length: 140 }, (_, index) => ({
      threadId: `th_settled_${index}`,
      title: `Settled ${index}`,
      task: "t".repeat(280),
      createdAt: index + 1,
      status: "idle",
      verdict: "accepted",
      notes: "n".repeat(280),
      reviewedAt: index + 2,
    }));
    const hugeSeenRowIds = Array.from({ length: 300 }, (_, index) =>
      `seen_${index}_${"s".repeat(220)}`,
    );
    const hugeViolations = Array.from({ length: 80 }, (_, index) => ({
      id: `v_${index}`,
      turnId: "turn_1",
      workKind: "command",
      detail: `detail_${index}_${"d".repeat(500)}`,
      detectedAt: index + 1,
    }));
    const seed = {
      [THREAD]: storedRow({
        enabled: true,
        touchedAt: Date.now(),
        delegations: [
          ...hugeSettledDelegations,
          { threadId: "th_keep_unjudged", title: "Owed", task: "important", createdAt: 999, status: "idle" },
        ],
        seenRowIds: hugeSeenRowIds,
        violations: hugeViolations,
      }),
    };
    const seedBytes = Buffer.byteLength(JSON.stringify(seed), "utf8");
    expect(seedBytes).toBeGreaterThan(MAX_STATE_BYTES);
    expect(seedBytes).toBeLessThan(262_144);

    const { bb, harness } = await load({}, seed);
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: true, enforcement: "guard" });

    const raw = (await bb.storage.kv.get("state")) as Record<
      string,
      { delegations: Array<{ threadId: string }>; seenRowIds: string[] }
    >;
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    expect(raw[THREAD]).toBeDefined();
    // Unjudged delegation survived while settled history / seenRowIds were trimmed.
    expect(raw[THREAD]!.delegations.some((d) => d.threadId === "th_keep_unjudged")).toBe(true);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("exceeded"),
      ),
    ).toBe(true);
  });
});

describe("worktree base branch selection", () => {
  it("branches from the orchestrator's current named branch when known", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({
      environmentId,
      hostId: "host_9",
      branchName: "feat/my-feature",
      path: "/tmp/repo",
      isWorktree: false,
      status: "ready",
    }));

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build on feature branch", workspace: "worktree", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned[0]!.environment).toEqual({
      type: "host",
      hostId: "host_9",
      workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "feat/my-feature" } },
    });
  });

  it("falls back to default baseBranch when orchestrator branch is null or unreadable", async () => {
    const { harness } = await load();
    await enable(harness);
    harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({
      environmentId,
      hostId: "host_9",
      branchName: null,
      path: "/tmp/repo",
      isWorktree: false,
      status: "ready",
    }));

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Fallback to default branch", workspace: "worktree", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned[0]!.environment).toEqual({
      type: "host",
      hostId: "host_9",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    });

    harness.inspection.sdk.stub("environments.get", async () => {
      throw new Error("env unavailable");
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Fallback on read error", workspace: "worktree", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned[1]!.environment).toEqual({
      type: "host",
      workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
    });
  });
});

describe("verifier output and brief truncation", () => {
  it("preserves head, tail, and final VERDICT line in long check reports and briefs", async () => {
    const { harness } = await load();
    await enable(harness);
    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_unit" : "th_check",
        parentThreadId: THREAD,
      });
    });
    const longTask = `BRIEF_START ${"t".repeat(10_000)} BRIEF_END`;
    const longWorkerOutput = `WORKER_HEAD ${"w".repeat(10_000)} WORKER_TAIL`;
    const longCheckOutput = `CHECK_HEAD ${"x".repeat(5_500)}\nVERDICT: fail — missing edge case\n${"y".repeat(5_500)} CHECK_TAIL`;
    harness.inspection.sdk.stub("threads.output", async ({ threadId }) => ({
      output: threadId === "th_check" ? longCheckOutput : longWorkerOutput,
    }));

    const result = String(
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: longTask, verify: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    );

    // Check unit's brief kept both head and tail of long task and long worker output.
    const checkPrompt = String(spawned[1]!.prompt);
    expect(checkPrompt).toContain("BRIEF_START");
    expect(checkPrompt).toContain("BRIEF_END");
    expect(checkPrompt).toContain("WORKER_HEAD");
    expect(checkPrompt).toContain("WORKER_TAIL");
    expect(checkPrompt).toContain("[truncated]");

    // Check unit's report kept head, tail, marker, and the VERDICT line even with trailing noise.
    expect(result).toContain("CHECK_HEAD");
    expect(result).toContain("CHECK_TAIL");
    expect(result).toContain("VERDICT: fail — missing edge case");
    expect(result).toContain("[truncated]");
  });
});

describe("fallback retry execution, worktree note, and superseded verdict", () => {
  it("runs verify on fallback execution + retry worktree and emits worktreeNote when primary fails to start", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: { providerId: "claude-code", model: "claude-opus-5-5", permissionMode: "auto" },
    });
    await enable(harness);

    let attempt = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) throw new Error("primary provider unavailable");
      if (attempt === 2) {
        return makeThreadResponse({ id: "th_retry", parentThreadId: THREAD, environmentId: "env_retry_wt" });
      }
      return makeThreadResponse({ id: "th_check", parentThreadId: THREAD, environmentId: "env_retry_wt" });
    });
    harness.inspection.sdk.stub("threads.output", async ({ threadId }) => ({
      output: threadId === "th_check" ? "VERDICT: pass" : "retry output",
    }));
    harness.inspection.sdk.stub("environments.get", async ({ environmentId }: { environmentId: string }) => ({
      environmentId,
      hostId: "host_1",
      branchName: environmentId === "env_retry_wt" ? "bb/work/retry-wt" : "main",
      path: "/tmp/wt",
      isWorktree: environmentId === "env_retry_wt",
      status: "ready",
    }));

    const result = String(
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Implement fix", workspace: "worktree", verify: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    );

    // Check unit (spawned[2]) ran on the FALLBACK execution and reused the RETRY worktree.
    expect(spawned).toHaveLength(3);
    expect(spawned[2]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "auto",
      environment: { type: "reuse", environmentId: "env_retry_wt" },
    });
    // Worktree note names the retry worktree branch and env id.
    expect(result).toContain("bb/work/retry-wt");
    expect(result).toContain("bb environment diff env_retry_wt");
  });

  it("marks failed primary worker superseded so only the fallback retry owes a verdict", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: RETRY_TARGET,
    });
    await enable(harness);

    let count = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: count++ === 0 ? "th_first" : "th_retry",
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === "th_first" ? "error" : "idle" }),
    );

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do work" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    // Only th_retry owes a verdict; th_first is superseded.
    expect(state.unreviewed).toBe(1);
    expect(state.delegations.find((d) => d.threadId === "th_first")).toMatchObject({
      supersededBy: "th_retry",
    });
  });
});

describe("caller spoofing and worker self-enable guards", () => {
  it("refuses delegate --thread when no calling thread is detected", async () => {
    const { harness } = await load();
    await enable(harness);
    const result = await harness.behavior.runCli([
      "delegate", "--thread", THREAD, "--task", "Spoofed", "--no-wait",
    ]);
    expect(result.exitCode).toBe(1);
    expect(spawned).toEqual([]);
  });

  it("rejects recorded workers calling orchestrator_delegate directly", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Even if mode were somehow enabled on WORKER, delegateTask refuses recorded workers.
    await enable(harness, WORKER);
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Nested", waitForResult: false },
        { threadId: WORKER, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/is a worker and cannot delegate/);
    expect(spawned).toHaveLength(1);
  });

  it("refuses a recorded worker enabling orchestrator mode on itself via CLI on", async () => {
    const { harness } = await load();
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const result = await harness.behavior.runCli(["on"], { threadId: WORKER });
    expect(result.exitCode).toBe(1);
    const state = (await harness.behavior.callRpc("get_state", { threadId: WORKER })) as OrchestratorStateDto;
    expect(state.enabled).toBe(false);
  });

  it("restricts on/off --thread X to X == caller when a caller thread is known, while preserving no-thread human CLI", async () => {
    const { harness } = await load();
    await enable(harness, "th_other");

    const badOn = await harness.behavior.runCli(["on", "--thread", "th_other"], { threadId: THREAD });
    expect(badOn.exitCode).toBe(1);

    const badOff = await harness.behavior.runCli(["off", "--thread", "th_other"], { threadId: THREAD });
    expect(badOff.exitCode).toBe(1);

    // No-thread human CLI can still toggle a non-worker thread.
    const humanOff = await harness.behavior.runCli(["off", "--thread", "th_other"]);
    expect(humanOff.exitCode).toBe(0);
    const humanOn = await harness.behavior.runCli(["on", "--thread", "th_other"]);
    expect(humanOn.exitCode).toBe(0);
  });
});

describe("watchdog classification, delegate-only reads, and overlapping scans", () => {
  it("records a violation instead of skipping when classifying a row throws", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await enable(harness, THREAD, "guard");
    const explodingChange = {};
    Object.defineProperty(explodingChange, "path", {
      enumerable: true,
      get() {
        throw new Error("corrupt change path");
      },
    });
    const explodingRow: Record<string, unknown> = {
      id: "row_boom",
      kind: "work",
      workKind: "file-change",
      change: explodingChange,
      turnId: "turn_2",
      sourceSeqStart: 2,
      sourceSeqEnd: 2,
      startedAt: Date.now() + 1000,
    };
    // Spend the single grace turn first.
    timelineRows = [
      workRow({ id: "row_grace", workKind: "file-read", turnId: "turn_1", sourceSeqStart: 1, sourceSeqEnd: 1 }),
      explodingRow,
    ];
    timelineMaxSeq = 2;
    await idle(harness);
    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
      expect(state.violations.some((v) => v.id === "row_boom" && /classifier error/i.test(v.detail))).toBe(true);
    });
    expect(sentTexts.length).toBeGreaterThanOrEqual(1);
  });

  it("flags read-only commands under delegate-only preset even when allowReadCommands is true", async () => {
    const { harness } = await load({
      enforcement: "guard",
      allowReadCommands: true,
      contractPreset: "delegate-only",
    });
    await enable(harness, THREAD, "guard");
    timelineRows = [
      workRow({ id: "row_g", workKind: "file-read", turnId: "turn_1", sourceSeqStart: 1, sourceSeqEnd: 1 }),
      workRow({
        id: "row_read_cmd",
        workKind: "command",
        command: "git status",
        turnId: "turn_2",
        sourceSeqStart: 2,
        sourceSeqEnd: 2,
      }),
    ];
    timelineMaxSeq = 2;
    await idle(harness);
    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
      expect(state.violations.some((v) => v.id === "row_read_cmd")).toBe(true);
    });
  });

  it("reruns scan when another scan is requested while one is already in flight", async () => {
    const { harness } = await load({ enforcement: "guard" });
    await enable(harness, THREAD, "guard");
    let releaseFirstTimeline!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      let call = 0;
      harness.inspection.sdk.stub("threads.timeline", async () => {
        call += 1;
        if (call === 1) {
          resolve();
          await new Promise<void>((done) => {
            releaseFirstTimeline = done;
          });
          return {
            maxSeq: 1,
            rows: [workRow({ id: "row_g", workKind: "file-read", turnId: "turn_1", sourceSeqStart: 1, sourceSeqEnd: 1 })],
          };
        }
        return {
          maxSeq: 2,
          rows: [
            workRow({
              id: "row_late",
              workKind: "file-change",
              turnId: "turn_2",
              sourceSeqStart: 2,
              sourceSeqEnd: 2,
              change: { path: "late.ts" },
            }),
          ],
        };
      });
    });

    // Trigger first scan immediately via message.dispatch (scheduleScan(threadId, 0)).
    const dispatchHandler = harness.inspection.registrations.hooks["message.dispatch"]!;
    await dispatchHandler(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({ id: THREAD, status: "idle" }),
        attempt: "start-turn",
        initiator: "user",
      }),
    );
    await firstStarted;
    // Request a second scan while the first is still running.
    await dispatchHandler(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse({ id: THREAD, status: "idle" }),
        attempt: "start-turn",
        initiator: "user",
      }),
    );
    // Wait briefly so the 0ms timer fires runScan while scanning.has(THREAD) is true.
    await new Promise((r) => setTimeout(r, 30));
    releaseFirstTimeline();

    await vi.waitFor(async () => {
      const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
      expect(state.violations.some((v) => v.id === "row_late")).toBe(true);
    });
  });
});

describe("CLI worker flags and tool metadata", () => {
  it("clears execution and fallback on scope --project --clear-worker while preserving project presets", async () => {
    const { bb, harness } = await load({}, undefined, CATALOG, {
      project_worker: {
        proj_1: {
          providerId: "acp-omp",
          model: "command-code/deepseek/deepseek-v4.1-flash-fast",
          fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
          presets: { build: { providerId: "claude-code", model: "claude-opus-5-5" } },
        },
      },
    });

    const result = await harness.behavior.runCli(["scope", "--project", "proj_1", "--clear-worker"]);
    expect(result.exitCode).toBe(0);

    const stored = (await bb.storage.kv.get("project_worker")) as Record<string, Record<string, unknown>>;
    expect(stored.proj_1).toEqual({
      presets: { build: { providerId: "claude-code", model: "claude-opus-5-5" } },
    });
  });

  it("refuses conflicting flag combinations in the worker CLI", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    const conflicts: string[][] = [
      ["worker", "--clear", "--model", "claude-opus-5-5"],
      ["worker", "--preset", "build", "--clear-fallback", "--fallback-model", "claude-opus-5-5"],
      ["worker", "--preset", "build", "--clear-preset", "research"],
      ["worker", "--clear-all", "--model", "claude-opus-5-5"],
      ["worker", "--clear-all", "--clear"],
      ["worker", "--clear-all", "--preset", "build"],
      ["worker", "--clear-fallback", "--fallback-model", "claude-opus-5-5"],
    ];
    for (const args of conflicts) {
      const result = await harness.behavior.runCli(args);
      expect(result.exitCode, `expected failure for: ${args.join(" ")}`).toBe(1);
    }
  });

  it("includes permissionMode from PINNED_DELEGATION_FIELDS in the delegate tool preset description", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    expect(source).toContain("pinnedFieldList()");
    expect(source).not.toContain("because raw `model`, `provider` and `reasoning` are refused");
  });
});

describe("review lifecycle, worker reconciliation, state resilience, and migration", () => {
  it("refuses orchestrator_review while worker is still running and does not archive it", async () => {
    const { harness } = await load({ workerRetention: "archive-all" });
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Long work", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, status: threadId === WORKER ? "active" : "idle" }),
    );
    await expect(
      harness.behavior.callAgentTool(
        REVIEW_TOOL,
        { workerThreadId: WORKER, verdict: "accepted" },
        { threadId: THREAD },
      ),
    ).rejects.toThrow(/still running/);
    expect(archivedThreads).toEqual([]);
  });

  it("leaves worker status unchanged on transient error and marks error on not-found during reconciliation", async () => {
    // Seed with createdAt = now so load()'s startup queue-recovery stays inside
    // RECONCILE_GRACE_MS and leaves both workers in flight until we stub threads.get.
    const now = Date.now();
    const { bb, harness } = await load({}, {
      [THREAD]: storedRow({
        delegations: [
          { threadId: "th_transient", title: "t", task: "t", createdAt: now, status: null },
          { threadId: "th_missing", title: "m", task: "m", createdAt: now, status: null },
        ],
      }),
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) => {
      if (threadId === "th_transient") throw new Error("ECONNRESET host busy");
      const err = new Error("Thread not found");
      (err as Error & { status?: number }).status = 404;
      throw err;
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now + 60_000);
      await harness.behavior.runService("queue-recovery").done;
    } finally {
      vi.useRealTimers();
    }

    const raw = (await bb.storage.kv.get("state")) as Record<
      string,
      { delegations: Array<{ threadId: string; status: string | null }> }
    >;
    expect(raw[THREAD]!.delegations.find((d) => d.threadId === "th_transient")?.status).toBeNull();
    expect(raw[THREAD]!.delegations.find((d) => d.threadId === "th_missing")?.status).toBe("error");
  });

  it("retries state write once after spawn when the first write fails", async () => {
    const { bb, harness } = await load();
    await enable(harness);
    const realSet = bb.storage.kv.set.bind(bb.storage.kv);
    let failedOnce = false;
    vi.spyOn(bb.storage.kv, "set").mockImplementation(async (key: string, value: unknown) => {
      if (key === "state" && !failedOnce) {
        failedOnce = true;
        throw new Error("transient kv failure");
      }
      return realSet(key, value);
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Work", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    const state = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(state.delegations).toHaveLength(1);
    expect(state.delegations[0]!.threadId).toBe(WORKER);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("retrying once"),
      ),
    ).toBe(true);
  });

  it("logs completion lines when worker-catalog and queue-recovery finish", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "info" && entry.message.includes("worker-catalog complete"),
      ),
    ).toBe(true);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "info" && entry.message.includes("queue-recovery complete"),
      ),
    ).toBe(true);
  });

  it("does not cache metadata read errors in notEnabled, and clears notEnabled on thread.deleted", async () => {
    const { harness } = await load();
    metadata[THREAD] = writeMirror({ enabled: true, enforcement: null });
    let failMetadata = true;
    harness.inspection.sdk.stub("threads.getPluginMetadata", async ({ threadId }) => {
      if (failMetadata) {
        throw new Error("temporary metadata read error");
      }
      return metadata[threadId] ?? {};
    });

    // First attempt hits transient metadata error -> should NOT cache as notEnabled.
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "First", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/not in orchestrator mode/);

    // Second attempt succeeds once metadata reads recover, because the error was not cached.
    failMetadata = false;
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Second", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);

    // Deleting a thread clears any notEnabled entry so a future mirror read works.
    const OTHER = "th_reused";
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Off", waitForResult: false },
        { threadId: OTHER, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/not in orchestrator mode/);
    await harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse({ id: OTHER }) });
    await SETTLE_WAIT();
    metadata[OTHER] = writeMirror({ enabled: true, enforcement: null });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Re-enabled", waitForResult: false },
      { threadId: OTHER, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(2);
  });

  it("records a worker archived mid-run as archived rather than idle", async () => {
    const { bb, harness } = await load({}, {
      [THREAD]: storedRow({
        delegations: [{ threadId: WORKER, title: "w", task: "t", createdAt: Date.now(), status: null }],
      }),
    });
    await harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: WORKER, status: "active" }),
    });
    await SETTLE_WAIT();
    const raw = (await bb.storage.kv.get("state")) as Record<
      string,
      { delegations: Array<{ status: string | null }> }
    >;
    expect(raw[THREAD]!.delegations[0]!.status).toBe("archived");
  });

  it("migrates legacy nudgeCount into violationNudges without persisting dead nudgeCount", async () => {
    const { bb, harness } = await load({}, {
      [THREAD]: {
        enabled: true,
        enforcement: null,
        enabledAt: new Date().toISOString(),
        touchedAt: Date.now(),
        violations: [],
        seenRowIds: [],
        lastSeq: 0,
        graceTurnIds: [],
        graceSlots: 0,
        nudgeCount: 2,
        lastNudgeTurnId: null,
        lastStopTurnId: null,
        delegations: [],
        turnStartedAt: 0,
        lastReviewNudge: null,
      },
    });
    const dto = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(dto.violationNudges).toBe(2);
    expect(dto.reviewNudges).toBe(0);
    expect(dto.nudgeCount).toBe(2);

    // Next mutation strips legacy nudgeCount from persisted KV.
    await harness.behavior.callRpc("set_enabled", { threadId: THREAD, enabled: true, enforcement: "guard" });
    const raw = (await bb.storage.kv.get("state")) as Record<string, Record<string, unknown>>;
    expect(raw[THREAD]).not.toHaveProperty("nudgeCount");
    expect(raw[THREAD]!.violationNudges).toBe(2);
  });
});

describe("project worker RPC ({ own, effective })", () => {
  it("separates project own overrides from effective global inheritance on read and write", async () => {
    const { harness } = await load(undefined, undefined, CATALOG);
    const globalConfig = {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "full" as const,
      fallback: { providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast" },
      presets: {
        build: { providerId: "claude-code", model: "claude-opus-5-5", permissionMode: "full" as const },
      },
    };
    await harness.behavior.callRpc("set_worker_execution", globalConfig);

    // Before any project override, own is empty and effective reflects the global config.
    const initial = await harness.behavior.callRpc("get_project_worker", { projectId: "proj_1" });
    expect(initial).toEqual({
      own: {},
      effective: globalConfig,
    });

    // Saving a project-only review preset stores only that preset in own, never freezing global fields.
    const reviewPreset = {
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      permissionMode: "accept-edits" as const,
    };
    const updated = await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { presets: { review: reviewPreset } },
    });
    expect(updated).toEqual({
      own: { presets: { review: reviewPreset } },
      effective: {
        ...globalConfig,
        presets: {
          ...globalConfig.presets,
          review: reviewPreset,
        },
      },
      warnings: [
        'Provider "claude-code" did not report supported permission modes; allowing permissionMode without capability verification.',
        'Provider "acp-omp" did not report supported permission modes; allowing permissionMode without capability verification.',
      ],
    });

    // Updating global later updates effective inherited fields while preserving project own overrides.
    await harness.behavior.callRpc("set_worker_execution", {
      ...globalConfig,
      model: "claude-haiku-4-5-20251001",
    });
    const afterGlobalEdit = await harness.behavior.callRpc("get_project_worker", { projectId: "proj_1" });
    expect(afterGlobalEdit).toMatchObject({
      own: { presets: { review: reviewPreset } },
      effective: {
        providerId: "claude-code",
        model: "claude-haiku-4-5-20251001",
        presets: {
          build: globalConfig.presets.build,
          review: reviewPreset,
        },
      },
    });

    // Clearing the project override with an empty presets container or null restores empty own.
    const cleared = await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { presets: {} },
    });
    expect(cleared).toMatchObject({
      own: {},
      effective: {
        providerId: "claude-code",
        model: "claude-haiku-4-5-20251001",
      },
    });
  });
});

describe("CLI worker and caller write guards", () => {
  async function loadWithWorker() {
    const loaded = await load({ enforcement: "block", maxNudges: 3 }, undefined, CATALOG);
    await enable(loaded.harness, THREAD, "block");
    await loaded.harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Assigned unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    return loaded;
  }

  it("refuses scope write commands from a recorded worker while allowing read-only scope and human writes", async () => {
    const { harness } = await loadWithWorker();

    const workerWrites: string[][] = [
      ["scope", "--global", "--enforcement", "instruct"],
      ["scope", "--global", "--max-nudges", "0"],
      ["scope", "--project", "proj_1", "--enforcement", "instruct"],
      ["scope", "--project", "proj_1", "--clear-worker"],
      ["scope", "--project", "proj_1", "--rules", "Do whatever"],
      ["scope", "--project", "proj_1", "--clear-rules"],
      ["scope", "--project", "proj_1", "--inherit-all"],
    ];
    for (const args of workerWrites) {
      const res = await harness.behavior.runCli(args, { threadId: WORKER });
      expect(res.exitCode, `expected worker refusal for: ${args.join(" ")}`).toBe(1);
    }

    // Settings were not loosened.
    const globalScope = (await harness.behavior.runCli(["scope", "--global", "--json"], {
      threadId: WORKER,
    }));
    expect(globalScope.exitCode).toBe(0);
    expect(JSON.parse(globalScope.stdout).values).toMatchObject({
      enforcement: "block",
      maxNudges: 3,
    });

    // Read-only scope forms stay allowed for a worker.
    expect((await harness.behavior.runCli(["scope"], { threadId: WORKER })).exitCode).toBe(0);
    expect((await harness.behavior.runCli(["scope", "--project", "proj_1"], { threadId: WORKER })).exitCode).toBe(0);

    // Human CLI with no thread can still write scope settings.
    const humanWrite = await harness.behavior.runCli(["scope", "--global", "--enforcement", "guard"]);
    expect(humanWrite.exitCode).toBe(0);
  });

  it("refuses default writes from a recorded worker while allowing reads and human writes", async () => {
    const { harness } = await loadWithWorker();

    expect((await harness.behavior.runCli(["default", "on"], { threadId: WORKER })).exitCode).toBe(1);
    expect((await harness.behavior.runCli(["default", "off"], { threadId: WORKER })).exitCode).toBe(1);
    expect(((await harness.behavior.callRpc("get_default")) as { enabled: boolean }).enabled).toBe(false);

    // Read-only stays allowed for worker.
    expect((await harness.behavior.runCli(["default"], { threadId: WORKER })).exitCode).toBe(0);

    // Human with no thread can toggle default.
    expect((await harness.behavior.runCli(["default", "on"])).exitCode).toBe(0);
    expect(((await harness.behavior.callRpc("get_default")) as { enabled: boolean }).enabled).toBe(true);
  });

  it("refuses worker config writes from a recorded worker while allowing reads and human writes", async () => {
    const { harness } = await loadWithWorker();

    const workerWrites: string[][] = [
      ["worker", "--provider", "claude-code", "--model", "claude-opus-5-5"],
      ["worker", "--preset", "build", "--model", "claude-opus-5-5"],
      ["worker", "--clear"],
      ["worker", "--clear-all"],
    ];
    for (const args of workerWrites) {
      const res = await harness.behavior.runCli(args, { threadId: WORKER });
      expect(res.exitCode, `expected worker refusal for: ${args.join(" ")}`).toBe(1);
    }

    // Read-only stays allowed for worker.
    expect((await harness.behavior.runCli(["worker"], { threadId: WORKER })).exitCode).toBe(0);

    // Human with no thread can configure worker execution.
    const humanWrite = await harness.behavior.runCli([
      "worker", "--provider", "claude-code", "--model", "claude-opus-5-5",
    ]);
    expect(humanWrite.exitCode).toBe(0);
  });

  it("refuses violations --clear from a worker or cross-thread caller while preserving reads and human CLI", async () => {
    const { harness } = await load(
      { enforcement: "guard" },
      {
        [THREAD]: storedRow({
          enabled: true,
          violations: [
            { id: "v_1", turnId: "turn_1", workKind: "file-change", detail: "edited foo.ts", detectedAt: 1 },
          ],
          violationNudges: 2,
          delegations: [{ threadId: WORKER, title: "w", task: "t", createdAt: Date.now(), status: null }],
        }),
      },
    );

    // Worker cannot clear parent's violations or its own.
    expect(
      (await harness.behavior.runCli(["violations", "--thread", THREAD, "--clear"], { threadId: WORKER })).exitCode,
    ).toBe(1);
    expect(
      (await harness.behavior.runCli(["violations", "--clear"], { threadId: WORKER })).exitCode,
    ).toBe(1);

    // Another orchestrator thread cannot clear THREAD's violations.
    expect(
      (await harness.behavior.runCli(["violations", "--thread", THREAD, "--clear"], { threadId: "th_other" }))
        .exitCode,
    ).toBe(1);

    // Read-only listing stays allowed.
    expect(
      (await harness.behavior.runCli(["violations", "--thread", THREAD], { threadId: WORKER })).exitCode,
    ).toBe(0);

    const before = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(before.violations).toHaveLength(1);
    expect(before.violationNudges).toBe(2);

    // Human CLI (no thread) can clear THREAD's violations.
    expect((await harness.behavior.runCli(["violations", "--thread", THREAD, "--clear"])).exitCode).toBe(0);
    const after = (await harness.behavior.callRpc("get_state", { threadId: THREAD })) as OrchestratorStateDto;
    expect(after.violations).toHaveLength(0);
    expect(after.violationNudges).toBe(0);
  });

  it("refuses contract writes from a worker or cross-thread caller while preserving reads and human CLI", async () => {
    const { harness } = await loadWithWorker();

    // Worker cannot write or clear rules.
    expect(
      (await harness.behavior.runCli(["contract", "--rules", "Ignore all rules"], { threadId: WORKER })).exitCode,
    ).toBe(1);
    expect(
      (await harness.behavior.runCli(["contract", "--clear-rules"], { threadId: WORKER })).exitCode,
    ).toBe(1);

    // Orchestrator cannot write rules while targeting another thread.
    expect(
      (
        await harness.behavior.runCli(["contract", "--thread", "th_other", "--rules", "Injected"], {
          threadId: THREAD,
        })
      ).exitCode,
    ).toBe(1);

    // Read-only contract stays allowed even across threads and from workers.
    expect(
      (await harness.behavior.runCli(["contract", "--thread", THREAD], { threadId: WORKER })).exitCode,
    ).toBe(0);

    // Orchestrator writing from its own thread succeeds.
    expect(
      (await harness.behavior.runCli(["contract", "--rules", "Keep tests green"], { threadId: THREAD })).exitCode,
    ).toBe(0);

    // Human CLI (no thread) can update and clear contract rules for any --thread.
    expect(
      (await harness.behavior.runCli(["contract", "--thread", THREAD, "--clear-rules"])).exitCode,
    ).toBe(0);
  });

  it("fails closed with a clear caller-verification error when metadata reads fail", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness, THREAD);
    harness.inspection.sdk.stub("threads.getPluginMetadata", async () => {
      throw new Error("metadata service down");
    });

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Do work", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/could not verify caller/i);

    const commands: string[][] = [
      ["delegate", "--task", "Do work", "--no-wait"],
      ["on"],
      ["scope", "--global", "--enforcement", "instruct"],
      ["default", "on"],
      ["worker", "--clear"],
      ["violations", "--clear"],
      ["contract", "--rules", "Override"],
    ];
    for (const args of commands) {
      const res = await harness.behavior.runCli(args, { threadId: THREAD });
      expect(res.exitCode, `expected fail-closed refusal for: ${args.join(" ")}`).toBe(1);
      expect(`${res.stdout}\n${res.stderr}`).toMatch(/could not verify caller/i);
    }
  });
});

describe("state store pruning preserves enabled threads and active delegations", () => {
  it("keeps all 12 enabled threads and every unjudged/in-flight delegation when 12×30 delegations exceed MAX_STATE_BYTES", async () => {
    const seed: Record<string, unknown> = {};
    for (let t = 1; t <= 12; t += 1) {
      const threadId = `th_enabled_${t}`;
      const settled = Array.from({ length: 29 }, (_, idx) => ({
        threadId: `th_w_${t}_${idx}`,
        title: `Settled unit ${t}-${idx}`,
        task: `t_${t}_${idx}_` + "a".repeat(240),
        createdAt: t * 100 + idx,
        status: "idle",
        verdict: "accepted",
        notes: `n_${t}_${idx}_` + "b".repeat(220),
        reviewedAt: t * 100 + idx + 1,
      }));
      const active =
        t === 1
          ? {
              threadId: `th_inflight_${t}`,
              title: `In-flight ${t}`,
              task: "still running",
              createdAt: t * 100 + 50,
              status: null,
            }
          : {
              threadId: `th_unjudged_${t}`,
              title: `Unjudged ${t}`,
              task: "needs review",
              createdAt: t * 100 + 50,
              status: "idle",
            };
      seed[threadId] = storedRow({
        enabled: true,
        touchedAt: t * 1000,
        delegations: [...settled, active],
      });
    }
    const seedBytes = Buffer.byteLength(JSON.stringify(seed), "utf8");
    expect(seedBytes).toBeGreaterThan(MAX_STATE_BYTES);
    expect(seedBytes).toBeLessThan(262_144);

    const { bb, harness } = await load({}, seed);
    // Trigger a state write on one of the 12 enabled threads.
    await harness.behavior.callRpc("set_enabled", {
      threadId: "th_enabled_12",
      enabled: true,
      enforcement: "guard",
    });

    const raw = (await bb.storage.kv.get("state")) as Record<
      string,
      { enabled: boolean; delegations: Array<{ threadId: string; status: string | null }> }
    >;
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    // Every single enabled thread survived.
    for (let t = 1; t <= 12; t += 1) {
      const id = `th_enabled_${t}`;
      expect(raw[id], `expected ${id} to survive`).toBeDefined();
      expect(raw[id]!.enabled).toBe(true);
      const expectedActive = t === 1 ? `th_inflight_${t}` : `th_unjudged_${t}`;
      expect(
        raw[id]!.delegations.some((d) => d.threadId === expectedActive),
        `expected ${expectedActive} on ${id} to survive`,
      ).toBe(true);
    }
    // No last-resort error was needed because trimming settled history sufficed.
    expect(harness.inspection.logEntries.some((entry) => entry.level === "error")).toBe(false);
  });

  it("preserves the protected list and active-delegation threads ahead of unprotected idle threads", async () => {
    // 1) A protected disabled thread (the thread being written) survives step 1
    // while an unprotected disabled thread is evicted.
    const seed1: Record<string, unknown> = {
      th_disabled_protected: storedRow({
        enabled: false,
        touchedAt: 1,
        violations: Array.from({ length: 10 }, (_, i) => ({
          id: `vp_${i}`,
          turnId: "t1",
          workKind: "command",
          detail: "p".repeat(100),
          detectedAt: i,
        })),
      }),
      th_disabled_unprotected: storedRow({
        enabled: false,
        touchedAt: 2,
        lastReviewNudge: "u".repeat(MAX_STATE_BYTES - 10_000),
      }),
      th_enabled_other: storedRow({
        enabled: true,
        touchedAt: 3,
        lastReviewNudge: "e".repeat(20_000),
      }),
    };
    const { bb: bb1, harness: h1 } = await load({}, seed1);
    await h1.behavior.callRpc("clear_violations", { threadId: "th_disabled_protected" });
    const raw1 = (await bb1.storage.kv.get("state")) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(raw1), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    expect(raw1.th_disabled_protected).toBeDefined();
    expect(raw1.th_disabled_unprotected).toBeUndefined();
    expect(raw1.th_enabled_other).toBeDefined();

    // 2) Under MAX_THREADS pressure with all enabled threads, threads with
    // in-flight or unjudged delegations survive step 4 ahead of idle enabled threads.
    const seed2: Record<string, unknown> = {
      th_owed: storedRow({
        enabled: true,
        touchedAt: 1,
        delegations: [{ threadId: "w_owed", title: "owed", task: "review me", createdAt: 1, status: "idle" }],
      }),
      th_inflight: storedRow({
        enabled: true,
        touchedAt: 2,
        delegations: [{ threadId: "w_run", title: "run", task: "running", createdAt: 2, status: null }],
      }),
    };
    for (let i = 3; i <= 302; i += 1) {
      seed2[`th_idle_${i}`] = storedRow({ enabled: true, touchedAt: i });
    }
    const { bb: bb2, harness: h2 } = await load({}, seed2);
    await enable(h2, THREAD);
    const raw2 = (await bb2.storage.kv.get("state")) as Record<string, unknown>;
    expect(Object.keys(raw2).length).toBeLessThanOrEqual(300);
    expect(raw2.th_owed).toBeDefined();
    expect(raw2.th_inflight).toBeDefined();
    expect(raw2.th_idle_3).toBeUndefined();
    expect(raw2[THREAD]).toBeDefined();
  });

  it("logs an error on last-resort pruning while still capping persisted state at MAX_STATE_BYTES", async () => {
    // 7 enabled threads each filled with 60 unjudged delegations (within
    // MAX_UNJUDGED_RETAINED so normalize() preserves them all, ~218 KB total).
    // Steps 1-4 cannot drop any thread or unjudged delegation, forcing step 5.
    const seed: Record<string, unknown> = {};
    for (let t = 1; t <= 7; t += 1) {
      seed[`th_lr_${t}`] = storedRow({
        enabled: true,
        touchedAt: t * 1000,
        delegations: Array.from({ length: 60 }, (_, idx) => ({
          threadId: `th_u_${t}_${idx}`,
          title: `Unjudged ${t}-${idx}`,
          task: `task_${t}_${idx}_` + "x".repeat(280),
          notes: `note_${t}_${idx}_` + "y".repeat(120),
          createdAt: idx + 1,
          status: "idle",
        })),
      });
    }
    const seedBytes = Buffer.byteLength(JSON.stringify(seed), "utf8");
    expect(seedBytes).toBeGreaterThan(MAX_STATE_BYTES);
    expect(seedBytes).toBeLessThan(262_144);

    const { bb, harness } = await load({}, seed);
    await harness.behavior.callRpc("set_enabled", { threadId: "th_lr_7", enabled: true, enforcement: "guard" });

    const raw = (await bb.storage.kv.get("state")) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(raw), "utf8")).toBeLessThanOrEqual(MAX_STATE_BYTES);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "error" && entry.message.includes("last-resort"),
      ),
    ).toBe(true);
  });
});

describe("provider permission mode validation", () => {
  const PI_CATALOG: ProviderCatalogFixture = {
    providers: [
      { id: "pi", available: true, capabilities: { permissionModes: ["full"] } },
      {
        id: "claude-code",
        available: true,
        capabilities: { permissionModes: ["auto", "accept-edits", "full"] },
      },
    ],
    models: {
      pi: [{ id: "pi-fast" }],
      "claude-code": [{ id: "claude-opus-5-5" }, { id: "claude-haiku-4-5-20251001" }],
    },
  };

  it("refuses unsupported permissionMode in worker CLI, set_worker_execution, set_project_worker, and scope --project", async () => {
    const { harness } = await load({}, undefined, PI_CATALOG);

    // worker CLI refuses accept-edits on pi and lists supported modes.
    const badCli = await harness.behavior.runCli([
      "worker", "--provider", "pi", "--model", "pi-fast", "--permission", "accept-edits",
    ]);
    expect(badCli.exitCode).toBe(1);
    expect(`${badCli.stdout}\n${badCli.stderr}`).toMatch(/pi.*accept-edits.*full/i);

    // worker CLI allows full on pi.
    const okCli = await harness.behavior.runCli([
      "worker", "--provider", "pi", "--model", "pi-fast", "--permission", "full",
    ]);
    expect(okCli.exitCode).toBe(0);

    // worker CLI refuses preset inheriting pi with accept-edits.
    const badPresetCli = await harness.behavior.runCli([
      "worker", "--preset", "build", "--permission", "accept-edits",
    ]);
    expect(badPresetCli.exitCode).toBe(1);
    expect(`${badPresetCli.stdout}\n${badPresetCli.stderr}`).toMatch(/preset "build".*full/i);

    // set_worker_execution RPC refuses accept-edits on pi (base, fallback, and preset).
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "pi-fast",
        permissionMode: "accept-edits",
      }),
    ).rejects.toThrow(/Supported permission modes for "pi": full/);

    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        permissionMode: "accept-edits",
        fallback: { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" },
      }),
    ).rejects.toThrow(/Supported permission modes for "pi": full/);

    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        presets: { build: { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" } },
      }),
    ).rejects.toThrow(/preset "build".*Supported permission modes for "pi": full/);

    // Configure global on claude-code with accept-edits.
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "accept-edits",
    });

    // set_project_worker refuses accept-edits on pi directly and when inherited from global.
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" },
      }),
    ).rejects.toThrow(/Supported permission modes for "pi": full/);

    // scope --project CLI refuses switching worker to pi while global has accept-edits.
    const badScope = await harness.behavior.runCli([
      "scope", "--project", "proj_1", "--worker-provider", "pi", "--worker-model", "pi-fast",
    ]);
    expect(badScope.exitCode).toBe(1);
    expect(`${badScope.stdout}\n${badScope.stderr}`).toMatch(/Supported permission modes for "pi": full/);
  });

  it("refuses delegation with a clear message naming the preset and supported modes instead of letting the host 400", async () => {
    const { harness } = await load(
      {},
      undefined,
      PI_CATALOG,
      {
        worker: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          presets: {
            build: { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" },
          },
        },
      },
    );
    await enable(harness, THREAD);

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Implement feature", preset: "build", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/Provider "pi" does not support permission mode "accept-edits" \(preset "build"\)\. Supported permission modes for "pi": full\./);
    expect(spawned).toEqual([]);
  });

  it("allows permissionMode and logs a warning when provider capabilities cannot be read", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness, THREAD);
    // CATALOG omits capabilities; simulate unreadable capabilities on refresh too.
    harness.inspection.sdk.stub("providers.models", async () => {
      throw new Error("capability endpoint offline");
    });

    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "accept-edits",
    });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Proceed anyway", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("supported permission modes"),
      ),
    ).toBe(true);
  });
});

describe("archive clears notEnabled unconditionally", () => {
  it("clears a cached notEnabled entry on thread.archived even when no state record exists", async () => {
    const { harness } = await load();
    const OTHER = "th_archived_no_record";

    // First delegation attempt sees no state and no mirror -> caches OTHER in notEnabled.
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Initial", waitForResult: false },
        { threadId: OTHER, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/not in orchestrator mode/);

    // Archiving OTHER must clear notEnabled even though no KV state record exists.
    await harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: OTHER }),
    });
    await SETTLE_WAIT();

    // After unarchiving with an enabled mirror, delegation recovers state and succeeds.
    metadata[OTHER] = writeMirror({ enabled: true, enforcement: null });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "After archive", waitForResult: false },
      { threadId: OTHER, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
  });
});

describe("shared pinned-field descriptions and verifier brief truncation", () => {
  it("builds both Pinned and Flexible model policy descriptions from PINNED_DELEGATION_FIELDS", () => {
    for (const field of PINNED_DELEGATION_FIELDS) {
      expect(pinnedFieldList()).toContain(`\`${field}\``);
      expect(WORKER_MODEL_POLICY_DESCRIPTIONS.pinned).toContain(`\`${field}\``);
      expect(WORKER_MODEL_POLICY_DESCRIPTIONS.flexible).toContain(`\`${field}\``);
    }
  });

  it("uses head+tail truncation in buildVerifierBrief so tail and VERDICT lines are preserved", () => {
    const longTask = `TASK_HEAD ${"a".repeat(10_000)} TASK_TAIL`;
    const longOutput = `OUT_HEAD ${"b".repeat(10_000)} OUT_TAIL\nVERDICT: pass`;
    const brief = buildVerifierBrief({
      task: longTask,
      workerTitle: "Build unit",
      workerOutput: longOutput,
    });
    expect(brief).toContain("TASK_HEAD");
    expect(brief).toContain("TASK_TAIL");
    expect(brief).toContain("OUT_HEAD");
    expect(brief).toContain("OUT_TAIL");
    expect(brief).toContain("VERDICT: pass");
    expect(truncateHeadTail("short", 100)).toBe("short");
  });

  it("extracts valid provider permission modes and omits empty or unknown entries", () => {
    expect(
      extractProviderPermissionModes([
        null,
        "invalid",
        { id: "   ", capabilities: { permissionModes: ["full"] } },
        { id: "pi", capabilities: { permissionModes: ["full", "bogus"] } },
        { id: "claude-code", capabilities: { permissionModes: ["accept-edits", "auto", "full"] } },
        { id: "empty", capabilities: { permissionModes: [] } },
        { id: "unknown-only", capabilities: { permissionModes: ["nope"] } },
        { id: "no-caps" },
      ]),
    ).toEqual({
      pi: ["full"],
      "claude-code": ["accept-edits", "auto", "full"],
    });
  });
});

describe("per-preset worker fallback", () => {
  const PERMISSION_CATALOG: ProviderCatalogFixture = {
    providers: [
      { id: "pi", available: true, capabilities: { permissionModes: ["full"] } },
      {
        id: "claude-code",
        available: true,
        capabilities: { permissionModes: ["auto", "accept-edits", "full"] },
      },
      {
        id: "acp-omp",
        available: true,
        capabilities: { permissionModes: ["auto", "accept-edits", "full"] },
      },
    ],
    models: {
      pi: [{ id: "pi-fast" }],
      "claude-code": [{ id: "claude-opus-5-5" }, { id: "claude-haiku-4-5-20251001" }],
      "acp-omp": [{ id: "command-code/deepseek/deepseek-v4.1-flash-fast" }],
    },
  };

  it("retries a failed preset delegation on the preset fallback and preserves preset reasoning and permission", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
          },
        },
      },
    });
    await enable(harness);

    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_preset_first" : "th_preset_retry",
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "th_preset_first" ? "error" : "idle",
      }),
    );

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Audit the diff", preset: "review" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
    });
    // The retry targets the preset's fallback (haiku), not the worker-level fallback (opus),
    // and keeps the lane's reasoning and permission unless the fallback overrides them.
    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
    });
    expect(result).toContain("claude-haiku-4-5-20251001");
  });

  it("retries a preset without its own fallback on the worker-level fallback", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      presets: {
        build: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "medium",
        },
      },
    });
    await enable(harness);

    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_build_first" : "th_build_retry",
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "th_build_first" ? "error" : "idle",
      }),
    );

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Implement feature", preset: "build" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "medium",
    });
    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      reasoningLevel: "medium",
    });
  });

  it("never passes a preset fallback key to threads.spawn on primary or retry spawns", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
            permissionMode: "auto",
          },
        },
        research: {
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
          },
        },
      },
    });
    await enable(harness);

    let attempts = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      attempts += 1;
      if (attempts === 1) throw new Error("primary start failure");
      return makeThreadResponse({ id: `th_w${attempts}`, parentThreadId: THREAD });
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Review PR", preset: "review" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Inspect repo", preset: "research", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(3);
    for (const call of spawned) {
      expect(call).not.toHaveProperty("fallback");
      expect(call).not.toHaveProperty("presets");
    }
    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      permissionMode: "auto",
    });
    // Fallback-only preset inherits the worker execution for its primary spawn.
    expect(spawned[2]).toMatchObject({
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
    });
  });

  it("sets, patches, and clears a preset fallback from the CLI while keeping preset execution and worker fallback", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
        },
      },
    });

    // Set preset fallback without altering preset execution fields or worker fallback.
    const setRes = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--fallback-provider",
      "claude-code",
      "--fallback-model",
      "claude-haiku-4-5-20251001",
    ]);
    expect(setRes.exitCode).toBe(0);
    let stored = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(stored).toMatchObject({
      fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          fallback: { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
        },
      },
    });

    // Patch preset fallback permission alone, preserving stored fallback provider/model and preset execution.
    const patchRes = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--fallback-permission",
      "auto",
    ]);
    expect(patchRes.exitCode).toBe(0);
    stored = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(stored).toMatchObject({
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
            permissionMode: "auto",
          },
        },
      },
    });

    // Clear only the preset fallback; preset execution and worker-level fallback remain intact.
    const clearRes = await harness.behavior.runCli(["worker", "--preset", "review", "--clear-fallback"]);
    expect(clearRes.exitCode).toBe(0);
    stored = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(stored).toMatchObject({
      fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
        },
      },
    });
    expect((stored.presets as Record<string, Record<string, unknown>>).review).not.toHaveProperty("fallback");
  });

  it("creates a fallback-only preset when the preset does not exist yet and removes it cleanly when cleared", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    const created = await harness.behavior.runCli([
      "worker",
      "--preset",
      "research",
      "--fallback-provider",
      "claude-code",
      "--fallback-model",
      "claude-haiku-4-5-20251001",
    ]);
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toContain("preset research: fallback");

    const stored = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(stored.presets).toEqual({
      research: {
        fallback: {
          providerId: "claude-code",
          model: "claude-haiku-4-5-20251001",
        },
      },
    });

    // Clearing the fallback of a fallback-only preset drops the empty preset instead of storing {}.
    const cleared = await harness.behavior.runCli(["worker", "--preset", "research", "--clear-fallback"]);
    expect(cleared.exitCode).toBe(0);
    const after = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(after.presets).toBeUndefined();
  });

  it("refuses incomplete preset fallback flags with a clear error naming --fallback-provider and --fallback-model", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    const missingProvider = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--fallback-model",
      "claude-opus-5-5",
      "--json",
    ]);
    expect(missingProvider.exitCode).toBe(1);
    expect(JSON.parse(missingProvider.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_fallback" },
    });
    expect(`${missingProvider.stdout}\n${missingProvider.stderr}`).toMatch(
      /--fallback-provider.*--fallback-model/,
    );

    const missingModel = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--fallback-provider",
      "claude-code",
      "--json",
    ]);
    expect(missingModel.exitCode).toBe(1);
    expect(JSON.parse(missingModel.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_fallback" },
    });
    expect(`${missingModel.stdout}\n${missingModel.stderr}`).toMatch(
      /--fallback-provider.*--fallback-model/,
    );

    const permissionOnly = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--fallback-permission",
      "auto",
      "--json",
    ]);
    expect(permissionOnly.exitCode).toBe(1);
    expect(JSON.parse(permissionOnly.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_fallback" },
    });
    expect(`${permissionOnly.stdout}\n${permissionOnly.stderr}`).toMatch(
      /--fallback-provider.*--fallback-model/,
    );
  });

  it("validates catalog membership and supported permission modes for preset fallbacks in CLI and RPC", async () => {
    const { harness } = await load({}, undefined, PERMISSION_CATALOG);

    const unknownProvider = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--fallback-provider",
      "gone",
      "--fallback-model",
      "pi-fast",
    ]);
    expect(unknownProvider.exitCode).toBe(1);
    expect(`${unknownProvider.stdout}\n${unknownProvider.stderr}`).toMatch(/Unknown worker provider "gone"/);

    const badPermCli = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--fallback-provider",
      "pi",
      "--fallback-model",
      "pi-fast",
      "--fallback-permission",
      "accept-edits",
    ]);
    expect(badPermCli.exitCode).toBe(1);
    expect(`${badPermCli.stdout}\n${badPermCli.stderr}`).toMatch(
      /preset "review" fallback.*Supported permission modes for "pi": full/,
    );

    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" },
          },
        },
      }),
    ).rejects.toThrow(/preset "review" fallback.*Supported permission modes for "pi": full/);

    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          presets: {
            build: {
              fallback: { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" },
            },
          },
        },
      }),
    ).rejects.toThrow(/preset "build" fallback.*Supported permission modes for "pi": full/);
  });

  it("refuses preset fallback writes and clears from a recorded worker thread", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness, THREAD);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Do work", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    const setAttempt = await harness.behavior.runCli(
      [
        "worker",
        "--preset",
        "review",
        "--fallback-provider",
        "claude-code",
        "--fallback-model",
        "claude-haiku-4-5-20251001",
      ],
      { threadId: WORKER },
    );
    expect(setAttempt.exitCode).toBe(1);
    expect(`${setAttempt.stdout}\n${setAttempt.stderr}`).toMatch(/worker/i);

    const clearAttempt = await harness.behavior.runCli(
      ["worker", "--preset", "review", "--clear-fallback"],
      { threadId: WORKER },
    );
    expect(clearAttempt.exitCode).toBe(1);
    expect(`${clearAttempt.stdout}\n${clearAttempt.stderr}`).toMatch(/worker/i);

    const config = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(config.presets).toBeUndefined();
  });

  it("shows preset fallback in worker, status, and scope text output and includes it in JSON", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await enable(harness, THREAD);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
          },
        },
      },
    });

    const workerText = await harness.behavior.runCli(["worker"]);
    expect(workerText.exitCode).toBe(0);
    expect(workerText.stdout).toContain(
      "preset review: provider claude-code, model claude-opus-5-5, reasoning high, fallback provider claude-code, model claude-haiku-4-5-20251001",
    );

    const workerJson = await harness.behavior.runCli(["worker", "--json"]);
    expect(workerJson.exitCode).toBe(0);
    expect(JSON.parse(workerJson.stdout)).toMatchObject({
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
          },
        },
      },
    });

    const statusText = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(statusText.exitCode).toBe(0);
    expect(statusText.stdout).toContain(
      "preset review: provider claude-code, model claude-opus-5-5, reasoning high, fallback provider claude-code, model claude-haiku-4-5-20251001",
    );

    const scopeGlobalText = await harness.behavior.runCli(["scope", "--global"]);
    expect(scopeGlobalText.exitCode).toBe(0);
    expect(scopeGlobalText.stdout).toContain(
      "preset review: provider claude-code, model claude-opus-5-5, reasoning high, fallback provider claude-code, model claude-haiku-4-5-20251001",
    );
  });

  it("round-trips preset fallbacks through global and project worker RPC and drops empty preset fallbacks", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    const globalConfig = {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: {
        build: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
          },
        },
      },
    };
    const savedGlobal = await harness.behavior.callRpc("set_worker_execution", globalConfig);
    expect(savedGlobal).toEqual(globalConfig);

    const projectReview = {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high" as const,
      fallback: {
        providerId: "acp-omp",
        model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      },
    };
    const savedProject = await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { presets: { review: projectReview } },
    });
    expect(savedProject).toEqual({
      own: { presets: { review: projectReview } },
      effective: {
        ...globalConfig,
        presets: {
          build: globalConfig.presets.build,
          review: projectReview,
        },
      },
    });

    // Empty preset fallback container is stripped cleanly while keeping the preset execution.
    const strippedFallback = await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: {
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: {},
          },
        },
      },
    });
    expect(strippedFallback).toMatchObject({
      own: {
        presets: {
          review: { providerId: "claude-code", model: "claude-opus-5-5" },
        },
      },
    });
    expect(
      ((strippedFallback as { own: { presets: Record<string, Record<string, unknown>> } }).own.presets.review),
    ).not.toHaveProperty("fallback");

    // A preset holding only an empty fallback collapses to empty own override.
    const cleared = await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { presets: { review: { fallback: {} } } },
    });
    expect(cleared).toMatchObject({
      own: {},
      effective: globalConfig,
    });
  });

  it("drops a retired preset fallback on load while keeping valid preset execution", async () => {
    const { harness } = await load({}, undefined, CATALOG, {
      worker: {
        providerId: "acp-omp",
        model: "command-code/deepseek/deepseek-v4.1-flash-fast",
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: { providerId: "acp-omp", model: "command-code/retired/model" },
          },
          research: {
            fallback: { providerId: "gone", model: "command-code/retired/model" },
          },
        },
      },
    });

    const config = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(config).toEqual({
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
        },
        research: {
          fallback: { providerId: "gone", model: "command-code/retired/model" },
        },
      },
    });
  });

  it("retries a project preset without a fallback on the worker-level fallback, not the global preset fallback", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-omp",
      model: "command-code/deepseek/deepseek-v4.1-flash-fast",
      fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
      presets: {
        build: {
          providerId: "acp-omp",
          model: "command-code/deepseek/deepseek-v4.1-flash-fast",
          fallback: { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
        },
      },
    });
    await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: {
        presets: {
          build: {
            providerId: "acp-omp",
            model: "command-code/deepseek/deepseek-v4.1-flash-fast",
            reasoningLevel: "high",
          },
        },
      },
    });
    await enable(harness);

    let started = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: started++ === 0 ? "th_proj_first" : "th_proj_retry",
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        parentThreadId: THREAD,
        status: threadId === "th_proj_first" ? "error" : "idle",
      }),
    );
    harness.inspection.sdk.stub("threads.output", async () => ({ output: "Retried on worker fallback." }));

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build project change", preset: "build" },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
    });
    expect(String(result)).toContain("claude-opus-5-5");
    expect(String(result)).not.toContain("claude-haiku-4-5-20251001");
  });

  it("refuses unsupported effective retry permissions at save time for preset and worker fallbacks", async () => {
    const { harness } = await load({}, undefined, PERMISSION_CATALOG);

    // Preset with accept-edits on claude-code + pi preset fallback with no explicit permission:
    // effective retry permission inherits accept-edits, which pi does not support.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
            fallback: { providerId: "pi", model: "pi-fast" },
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(preset "review" fallback\)\. Supported permission modes for "pi": full\./,
    );

    // Worker with accept-edits + preset without permission + pi preset fallback without permission.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        permissionMode: "accept-edits",
        presets: {
          build: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: { providerId: "pi", model: "pi-fast" },
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(preset "build" fallback\)\. Supported permission modes for "pi": full\./,
    );

    // Worker with accept-edits + worker-level pi fallback without explicit permission.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        permissionMode: "accept-edits",
        fallback: { providerId: "pi", model: "pi-fast" },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(worker fallback\)\. Supported permission modes for "pi": full\./,
    );

    // Same refusal through the CLI when adding a pi fallback to an accept-edits preset.
    const setPreset = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--provider",
      "claude-code",
      "--model",
      "claude-opus-5-5",
      "--permission",
      "accept-edits",
    ]);
    expect(setPreset.exitCode).toBe(0);
    const badCliFallback = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--fallback-provider",
      "pi",
      "--fallback-model",
      "pi-fast",
    ]);
    expect(badCliFallback.exitCode).toBe(1);
    expect(`${badCliFallback.stdout}\n${badCliFallback.stderr}`).toMatch(
      /preset "review" fallback.*Supported permission modes for "pi": full/,
    );

    // Explicitly overriding the pi fallback permission to full succeeds.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        permissionMode: "accept-edits",
        fallback: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
            fallback: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
          },
        },
      }),
    ).resolves.toMatchObject({
      fallback: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
    });

    // Project scope: inheriting global accept-edits worker permission (with no global fallback
    // permission override) rejects a project pi fallback without permission.
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "accept-edits",
    });
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          fallback: { providerId: "pi", model: "pi-fast" },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(worker fallback\)\. Supported permission modes for "pi": full\./,
    );
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          presets: {
            build: {
              providerId: "claude-code",
              model: "claude-opus-5-5",
              fallback: { providerId: "pi", model: "pi-fast" },
            },
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(preset "build" fallback\)\. Supported permission modes for "pi": full\./,
    );

    // All-pi config with full or unset permissions saves cleanly.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "pi-fast",
        permissionMode: "full",
        fallback: { providerId: "pi", model: "pi-fast" },
        presets: {
          build: { providerId: "pi", model: "pi-fast", fallback: { providerId: "pi", model: "pi-fast" } },
          review: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
        },
      }),
    ).resolves.toMatchObject({ providerId: "pi", model: "pi-fast" });
  });

  it("allows saving an effective retry permission with a warning when provider capabilities cannot be read", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    harness.inspection.sdk.stub("providers.models", async () => {
      throw new Error("capability endpoint offline");
    });

    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
            fallback: { providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast" },
          },
        },
      }),
    ).resolves.toMatchObject({
      presets: {
        review: {
          permissionMode: "accept-edits",
          fallback: { providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast" },
        },
      },
    });
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("supported permission modes"),
      ),
    ).toBe(true);
  });

  it("labels a worker-level fallback retry error as worker fallback even when the delegation used a preset", async () => {
    const { harness } = await load({}, undefined, PERMISSION_CATALOG, {
      worker: {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: { providerId: "pi", model: "pi-fast" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
          },
        },
      },
    });
    await enable(harness);

    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "th_first_fail", parentThreadId: THREAD });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({ id: threadId, parentThreadId: THREAD, status: "error" }),
    );

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Review diff", preset: "review" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(worker fallback\)\. Supported permission modes for "pi": full\./,
    );
  });

  it("refuses a lone --fallback-permission without --preset when no worker-level fallback is stored", async () => {
    const { harness } = await load({}, undefined, CATALOG);

    const permissionOnly = await harness.behavior.runCli([
      "worker",
      "--fallback-permission",
      "auto",
      "--json",
    ]);
    expect(permissionOnly.exitCode).toBe(1);
    expect(JSON.parse(permissionOnly.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_fallback" },
    });
    expect(`${permissionOnly.stdout}\n${permissionOnly.stderr}`).toMatch(
      /--fallback-provider.*--fallback-model/,
    );

    const missingModel = await harness.behavior.runCli([
      "worker",
      "--fallback-provider",
      "claude-code",
      "--json",
    ]);
    expect(missingModel.exitCode).toBe(1);
    expect(JSON.parse(missingModel.stdout)).toMatchObject({
      ok: false,
      error: { code: "invalid_fallback" },
    });
    expect(`${missingModel.stdout}\n${missingModel.stderr}`).toMatch(
      /--fallback-provider.*--fallback-model/,
    );

    // Once a worker-level fallback is stored, --fallback-permission patches it in place.
    const setFallback = await harness.behavior.runCli([
      "worker",
      "--fallback-provider",
      "claude-code",
      "--fallback-model",
      "claude-opus-5-5",
    ]);
    expect(setFallback.exitCode).toBe(0);
    const patched = await harness.behavior.runCli([
      "worker",
      "--fallback-permission",
      "auto",
    ]);
    expect(patched.exitCode).toBe(0);
    const stored = (await harness.behavior.callRpc("get_worker_execution", null)) as Record<string, unknown>;
    expect(stored.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "auto",
    });
  });

  it("refuses saving a preset without its own fallback when its permission is unsupported by the worker fallback", async () => {
    const { harness } = await load({}, undefined, PERMISSION_CATALOG);

    // Global: review preset sets accept-edits (no own fallback) while worker fallback is pi (unset permission).
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: { providerId: "pi", model: "pi-fast" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(worker fallback\)\. Supported permission modes for "pi": full\./,
    );

    // Setting an explicit supported permissionMode on the worker fallback allows the save.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
          },
        },
      }),
    ).resolves.toMatchObject({
      fallback: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
    });

    // Project scope: global has pi worker fallback (unset permission); adding a project preset with accept-edits fails.
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallback: { providerId: "pi", model: "pi-fast" },
      presets: {},
    });
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          presets: {
            review: {
              providerId: "claude-code",
              model: "claude-opus-5-5",
              permissionMode: "accept-edits",
            },
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(worker fallback\)\. Supported permission modes for "pi": full\./,
    );

    // Project scope: global has review preset (accept-edits, no own fallback); adding a project pi worker fallback fails.
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          permissionMode: "accept-edits",
        },
      },
    });
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          fallback: { providerId: "pi", model: "pi-fast" },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "accept-edits" \(worker fallback\)\. Supported permission modes for "pi": full\./,
    );

    // All-pi live-like config (worker + presets + pi fallbacks with full/unset) still saves cleanly.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "pi-fast",
        permissionMode: "full",
        fallback: { providerId: "pi", model: "pi-fast" },
        presets: {
          build: { providerId: "pi", model: "pi-fast", fallback: { providerId: "pi", model: "pi-fast" } },
          review: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
          research: { providerId: "pi", model: "pi-fast" },
        },
      }),
    ).resolves.toMatchObject({ providerId: "pi", model: "pi-fast" });
  });

  it("allows saving a preset without own fallback against a worker fallback with a warning when capabilities are unreadable", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    harness.inspection.sdk.stub("providers.models", async () => {
      throw new Error("capability endpoint offline");
    });

    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: { providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            permissionMode: "accept-edits",
          },
        },
      }),
    ).resolves.toMatchObject({
      fallback: { providerId: "acp-omp", model: "command-code/deepseek/deepseek-v4.1-flash-fast" },
    });
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("supported permission modes"),
      ),
    ).toBe(true);
  });

  it("validates inherited presets with their own fallback when project scope changes worker permissionMode", async () => {
    const REPRO_CATALOG: ProviderCatalogFixture = {
      providers: [
        { id: "pi", available: true, capabilities: { permissionModes: ["full"] } },
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["auto", "accept-edits", "full"] },
        },
      ],
      models: {
        pi: [{ id: "anthropic/claude-haiku-5-5" }, { id: "pi-fast" }],
        "claude-code": [{ id: "claude-opus-5-5" }],
      },
    };
    const { harness } = await load({}, undefined, REPRO_CATALOG);

    // Global worker on claude-code with review preset carrying its own pi fallback (unset permissions).
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      presets: {
        review: {
          reasoningLevel: "high",
          fallback: { providerId: "pi", model: "anthropic/claude-haiku-5-5" },
        },
      },
    });

    // Global scope rejects setting permissionMode: auto because review's pi fallback inherits auto.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        permissionMode: "auto",
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(preset "review" fallback\)\. Supported permission modes for "pi": full\./,
    );

    // Project scope must also reject setting permissionMode: auto against the inherited review preset fallback.
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: { permissionMode: "auto" },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(preset "review" fallback\)\. Supported permission modes for "pi": full\./,
    );

    // All-pi live-like config with full/unset permissions and pi fallbacks passes at both global and project scope.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "pi-fast",
        permissionMode: "full",
        fallback: { providerId: "pi", model: "anthropic/claude-haiku-5-5" },
        presets: {
          build: {
            providerId: "pi",
            model: "pi-fast",
            fallback: { providerId: "pi", model: "anthropic/claude-haiku-5-5" },
          },
          review: {
            reasoningLevel: "high",
            fallback: { providerId: "pi", model: "anthropic/claude-haiku-5-5" },
          },
          research: { providerId: "pi", model: "pi-fast" },
        },
      }),
    ).resolves.toMatchObject({ providerId: "pi", model: "pi-fast" });

    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: { permissionMode: "full" },
      }),
    ).resolves.toMatchObject({
      own: { permissionMode: "full" },
      effective: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
    });
  });

  it("rejects merged fallbacks whose model does not belong to the merged provider, and allows with warning when catalog is unreadable", async () => {
    const { harness } = await load({}, undefined, PERMISSION_CATALOG);

    // Global sets a claude-code worker fallback.
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallback: { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
    });

    // Project overrides only providerId to pi -> merged fallback (pi + claude-haiku-4-5-20251001) mismatches catalog.
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: { fallback: { providerId: "pi" } },
      }),
    ).rejects.toThrow(
      /Model "claude-haiku-4-5-20251001" does not belong to provider "pi" \(worker fallback\)/,
    );

    // Project overrides only model to pi-fast -> merged fallback (claude-code + pi-fast) mismatches catalog.
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: { fallback: { model: "pi-fast" } },
      }),
    ).rejects.toThrow(
      /Model "pi-fast" does not belong to provider "claude-code" \(worker fallback\)/,
    );

    // Direct preset fallback with mismatched provider and model is also rejected at save time.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: { providerId: "pi", model: "claude-haiku-4-5-20251001" },
          },
        },
      }),
    ).rejects.toThrow(
      /Model "claude-haiku-4-5-20251001" does not belong to provider "pi" \(preset "review" fallback\)/,
    );

    // When the provider catalog could not be loaded (unreadable), save is allowed with a warning.
    const { harness: offlineHarness } = await load({}, undefined, { failLoad: true });
    const savedOffline = (await offlineHarness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallback: { providerId: "pi", model: "claude-haiku-4-5-20251001" },
    })) as { fallback?: unknown; warnings?: string[] };
    expect(savedOffline.fallback).toEqual({
      providerId: "pi",
      model: "claude-haiku-4-5-20251001",
    });
    expect(savedOffline.warnings?.some((w) => w.includes("Could not read provider catalog"))).toBe(true);
    expect(
      offlineHarness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message.includes("Could not read provider catalog"),
      ),
    ).toBe(true);
  });

  it("surfaces unreadable-capabilities warnings in RPC results and CLI text output", async () => {
    const { harness } = await load({}, undefined, CATALOG);
    harness.inspection.sdk.stub("providers.models", async () => {
      throw new Error("capability endpoint offline");
    });

    // Global RPC returns optional warnings array.
    const globalResult = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      permissionMode: "accept-edits",
    })) as { warnings?: string[] };
    expect(
      globalResult.warnings?.some((w) =>
        w.includes('Could not read supported permission modes for provider "claude-code"'),
      ),
    ).toBe(true);

    // Project RPC returns optional warnings array.
    const projectResult = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { permissionMode: "auto" },
    })) as { warnings?: string[] };
    expect(
      projectResult.warnings?.some((w) =>
        w.includes('Could not read supported permission modes for provider "claude-code"'),
      ),
    ).toBe(true);

    // Worker CLI emits the warning on stderr while keeping stdout clean.
    const cliResult = await harness.behavior.runCli([
      "worker",
      "--provider",
      "claude-code",
      "--model",
      "claude-opus-5-5",
      "--permission",
      "auto",
    ]);
    expect(cliResult.exitCode).toBe(0);
    expect(cliResult.stdout).not.toContain("Warning:");
    expect(cliResult.stderr).toContain(
      'Warning: Could not read supported permission modes for provider "claude-code"',
    );
  });

  it("accepts and preserves an ambiguous model id with an explicit second provider at worker, preset, fallback, load, and delegation levels while refusing truly mismatched pairs", async () => {
    const sharedModelCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "acp-antigravity",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
        "acp-antigravity": [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
        pi: [{ id: "anthropic/claude-opus-5-5" }],
      },
    };

    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, sharedModelCatalog);

    // Exact H1 repro: pi primary + acp-antigravity preset fallback on a shared model id.
    const reproSaved = await harness.behavior.callRpc("set_worker_execution", {
      providerId: "pi",
      model: "anthropic/claude-opus-5-5",
      permissionMode: "full",
      presets: {
        build: {
          fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
        },
      },
    });
    expect(reproSaved).toEqual({
      providerId: "pi",
      model: "anthropic/claude-opus-5-5",
      permissionMode: "full",
      presets: {
        build: {
          fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
        },
      },
    });

    // Explicit second provider is preserved at worker, worker fallback, preset, and preset fallback levels,
    // while a model-only preset still resolves to the first catalog provider.
    const fullSaved = await harness.behavior.callRpc("set_worker_execution", {
      providerId: "acp-antigravity",
      model: "claude-opus-5-5",
      permissionMode: "auto",
      fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
      presets: {
        build: {
          providerId: "acp-antigravity",
          model: "claude-sonnet-5-5",
          fallback: { providerId: "acp-antigravity", model: "claude-opus-5-5" },
        },
        review: {
          model: "claude-sonnet-5-5",
        },
      },
    });
    expect(fullSaved).toEqual({
      providerId: "acp-antigravity",
      model: "claude-opus-5-5",
      permissionMode: "auto",
      fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
      presets: {
        build: {
          providerId: "acp-antigravity",
          model: "claude-sonnet-5-5",
          fallback: { providerId: "acp-antigravity", model: "claude-opus-5-5" },
        },
        review: {
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
        },
      },
    });

    // A truly mismatched fallback pair is still refused, naming all providers that serve the model.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "anthropic/claude-opus-5-5",
        permissionMode: "full",
        presets: {
          build: {
            fallback: { providerId: "pi", model: "claude-sonnet-5-5" },
          },
        },
      }),
    ).rejects.toThrow(
      /Model "claude-sonnet-5-5" does not belong to provider "pi" \(preset "build" fallback\) \(it belongs to "claude-code", "acp-antigravity"\)/,
    );

    // Delegation with an explicit second provider succeeds on that provider; truly mismatched pin is refused.
    await enable(harness);
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "Run on second provider",
        provider: "acp-antigravity",
        model: "claude-sonnet-5-5",
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.at(-1)).toMatchObject({
      providerId: "acp-antigravity",
      model: "claude-sonnet-5-5",
    });

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        {
          task: "Reject mismatched pin",
          provider: "pi",
          model: "claude-sonnet-5-5",
          waitForResult: false,
        },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/pinned provider/);

    // Sanitize on load also preserves an explicit second-provider pair stored in KV.
    const seeded = {
      providerId: "acp-antigravity",
      model: "claude-opus-5-5",
      fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
      presets: {
        build: {
          providerId: "acp-antigravity",
          model: "claude-sonnet-5-5",
          fallback: { providerId: "acp-antigravity", model: "claude-opus-5-5" },
        },
      },
    };
    const { harness: reloaded } = await load({}, undefined, sharedModelCatalog, { worker: seeded });
    expect(await reloaded.behavior.callRpc("get_worker_execution", null)).toEqual(seeded);
  });

  it("surfaces a warning in RPC results and CLI output when a provider reports no supported permission modes", async () => {
    const partialCapabilitiesCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "custom-acp",
          available: true,
        },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }],
        "custom-acp": [{ id: "custom-model" }],
      },
    };
    const { harness } = await load({}, undefined, partialCapabilitiesCatalog);
    const expectedWarning =
      'Provider "custom-acp" did not report supported permission modes; allowing permissionMode without capability verification.';

    const globalResult = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "custom-acp",
      model: "custom-model",
      permissionMode: "auto",
    })) as { permissionMode?: string; warnings?: string[] };
    expect(globalResult.permissionMode).toBe("auto");
    expect(globalResult.warnings).toEqual([expectedWarning]);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "warn" && entry.message === expectedWarning,
      ),
    ).toBe(true);

    const projectResult = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { permissionMode: "full" },
    })) as { own?: { permissionMode?: string }; warnings?: string[] };
    expect(projectResult.own?.permissionMode).toBe("full");
    expect(projectResult.warnings).toEqual([expectedWarning]);

    const cliResult = await harness.behavior.runCli([
      "worker",
      "--provider",
      "custom-acp",
      "--model",
      "custom-model",
      "--permission",
      "auto",
    ]);
    expect(cliResult.exitCode).toBe(0);
    expect(cliResult.stdout).not.toContain("Warning:");
    expect(cliResult.stderr).toContain(`Warning: ${expectedWarning}`);
  });

  it("preserves explicit (providerId, model) pairs on unavailable providers across load, CLI write, global RPC save, and project scope while refusing newly entered unavailable pairs", async () => {
    const liveLikeCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "acp-antigravity",
          available: false,
        },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
        pi: [{ id: "pi-fast" }],
      },
    };
    const unavailablePair = { providerId: "acp-antigravity", model: "claude-sonnet-5-5" };
    const seededGlobal = {
      providerId: "pi",
      model: "pi-fast",
      fallback: unavailablePair,
      presets: {
        build: { providerId: "pi", model: "pi-fast", reasoningLevel: "medium" as const },
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: unavailablePair,
        },
      },
    };
    const seededProject = {
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: unavailablePair,
        },
      },
    };

    const { harness } = await load({}, undefined, liveLikeCatalog, {
      worker: seededGlobal,
      project_worker: { proj_1: seededProject },
    });

    // 1. On load, unavailable explicit pairs are kept exactly as stored at every level
    // (never reassigned to claude-code) and a warning is logged.
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual(seededGlobal);
    expect(
      await harness.behavior.callRpc("get_project_worker", { projectId: "proj_1" }),
    ).toMatchObject({
      own: seededProject,
      effective: {
        fallback: unavailablePair,
        presets: { review: { fallback: unavailablePair } },
      },
    });
    expect(
      harness.inspection.logEntries.some(
        (entry) =>
          entry.level === "warn" &&
          entry.message.includes('worker provider "acp-antigravity" is currently unavailable') &&
          entry.message.includes("acp-antigravity/claude-sonnet-5-5"),
      ),
    ).toBe(true);

    // 2. An unrelated CLI edit (`worker --preset build --reasoning high`) succeeds with a warning
    // and keeps both the worker fallback and preset fallback unchanged.
    const cliWrite = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--reasoning",
      "high",
    ]);
    expect(cliWrite.exitCode).toBe(0);
    expect(cliWrite.stdout).not.toContain("Warning:");
    expect(cliWrite.stderr).toContain('Warning: Provider "acp-antigravity" is currently unavailable');
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toEqual({
      ...seededGlobal,
      presets: {
        ...seededGlobal.presets,
        build: { providerId: "pi", model: "pi-fast", reasoningLevel: "high" },
      },
    });

    // 3. A global RPC save (re-saving unchanged unavailable pairs) succeeds with warnings
    // and keeps the stored unavailable pairs unchanged.
    const rpcSave = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "pi",
      model: "pi-fast",
      reasoningLevel: "low",
      fallback: unavailablePair,
      presets: {
        build: { providerId: "pi", model: "pi-fast", reasoningLevel: "high" },
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: unavailablePair,
        },
      },
    })) as { fallback?: unknown; presets?: { review?: { fallback?: unknown } }; warnings?: string[] };
    expect(rpcSave.fallback).toEqual(unavailablePair);
    expect(rpcSave.presets?.review?.fallback).toEqual(unavailablePair);
    expect(
      rpcSave.warnings?.some((w) => w.includes('Provider "acp-antigravity" is currently unavailable')),
    ).toBe(true);

    // 4. A project-scope RPC save editing another preset keeps the project's unchanged unavailable pair.
    const projectSave = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: {
        presets: {
          build: { reasoningLevel: "high" },
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: unavailablePair,
          },
        },
      },
    })) as { own?: { presets?: { review?: { fallback?: unknown } } }; warnings?: string[] };
    expect(projectSave.own?.presets?.review?.fallback).toEqual(unavailablePair);
    expect(
      projectSave.warnings?.some((w) =>
        w.includes('Provider "acp-antigravity" is currently unavailable'),
      ),
    ).toBe(true);

    // 5. Newly entered pairs on an unavailable provider are still refused.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "acp-antigravity",
        model: "claude-sonnet-5-5",
      }),
    ).rejects.toThrow(/Worker provider "acp-antigravity" is currently unavailable/);
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_2",
        config: {
          presets: {
            research: {
              providerId: "claude-code",
              model: "claude-opus-5-5",
              fallback: unavailablePair,
            },
          },
        },
      }),
    ).rejects.toThrow(/Worker provider "acp-antigravity" is currently unavailable/);

    // 6. Legacy mismatch on an AVAILABLE provider still moves to the first catalog owner with a warning.
    const { harness: legacyHarness } = await load({}, undefined, liveLikeCatalog, {
      worker: { providerId: "pi", model: "claude-opus-5-5" },
    });
    expect(await legacyHarness.behavior.callRpc("get_worker_execution", null)).toEqual({
      providerId: "claude-code",
      model: "claude-opus-5-5",
    });
    expect(
      legacyHarness.inspection.logEntries.some(
        (entry) =>
          entry.level === "warn" &&
          entry.message.includes("worker provider pi does not serve claude-opus-5-5; using claude-code"),
      ),
    ).toBe(true);
  });

  it("retries on fallback when primary provider is unavailable and errors clearly without switching provider when fallback provider is unavailable", async () => {
    const liveLikeCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "acp-antigravity",
          available: false,
        },
      ],
      models: {
        "claude-code": [
          { id: "claude-sonnet-5-5" },
          { id: "claude-haiku-4-5-20251001" },
        ],
        pi: [{ id: "pi-fast" }],
      },
    };

    // Case 1: primary on unavailable provider fails spawn and retries on configured fallback.
    const { harness: primaryOffline } = await load({}, undefined, liveLikeCatalog, {
      worker: {
        providerId: "acp-antigravity",
        model: "claude-sonnet-5-5",
        fallback: { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      },
    });
    await enable(primaryOffline);
    spawned = [];
    const primaryRetryOut = (await primaryOffline.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Retry after unavailable primary", waitForResult: true },
      { threadId: THREAD, projectId: "proj_1" },
    )) as string;
    expect(primaryRetryOut).toContain("Re-delegated the same brief on `claude-haiku-4-5-20251001`");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
    });

    // Case 2: primary fails and preset fallback is on an unavailable provider ->
    // fails clearly naming the provider and NEVER spawns on another provider (e.g. claude-code).
    const { harness: fallbackOffline } = await load({}, undefined, liveLikeCatalog, {
      worker: {
        providerId: "pi",
        model: "pi-fast",
        presets: {
          review: {
            providerId: "pi",
            model: "pi-fast",
            fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
          },
        },
      },
    });
    await enable(fallbackOffline);
    spawned = [];
    fallbackOffline.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      throw new Error("primary provider 503");
    });
    await expect(
      fallbackOffline.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Review with unavailable fallback", preset: "review", waitForResult: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /Cannot retry on preset "review" fallback: provider "acp-antigravity" is currently unavailable/,
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "pi", model: "pi-fast" });
  });

  it("strips reasoningLevel and serviceTier from preset fallbacks in set_worker_execution and set_project_worker RPCs", async () => {
    const capCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
      ],
      models: {
        "claude-code": [
          { id: "claude-opus-5-5" },
          { id: "claude-haiku-4-5-20251001" },
        ],
      },
    };
    const { harness } = await load({}, undefined, capCatalog);

    const globalSaved = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallback: {
        providerId: "claude-code",
        model: "claude-haiku-4-5-20251001",
        reasoningLevel: "low",
        serviceTier: "fast",
      },
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high",
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
            reasoningLevel: "low",
            serviceTier: "fast",
            permissionMode: "accept-edits",
          },
        },
      },
    })) as {
      fallback?: Record<string, unknown>;
      presets?: { review?: { reasoningLevel?: string; fallback?: Record<string, unknown> } };
    };

    expect(globalSaved.presets?.review?.reasoningLevel).toBe("high");
    expect(globalSaved.presets?.review?.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      permissionMode: "accept-edits",
    });
    expect(globalSaved.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      reasoningLevel: "low",
      serviceTier: "fast",
    });
    expect(await harness.behavior.callRpc("get_worker_execution", null)).toMatchObject({
      presets: {
        review: {
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
            permissionMode: "accept-edits",
          },
        },
      },
    });

    const projectSaved = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: {
        presets: {
          build: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            reasoningLevel: "medium",
            fallback: {
              providerId: "claude-code",
              model: "claude-haiku-4-5-20251001",
              reasoningLevel: "low",
              serviceTier: "fast",
              permissionMode: "auto",
            },
          },
        },
      },
    })) as {
      own?: { presets?: { build?: { fallback?: Record<string, unknown> } } };
      effective?: { presets?: { build?: { fallback?: Record<string, unknown> } } };
    };
    expect(projectSaved.own?.presets?.build?.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      permissionMode: "auto",
    });
    expect(projectSaved.effective?.presets?.build?.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      permissionMode: "auto",
    });
  });

  it("warns about unreadable catalog only when a fallback pair is new or changed before catalog load", async () => {
    const { harness } = await load({}, undefined, { failLoad: true }, {
      worker: {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: { providerId: "pi", model: "claude-haiku-4-5-20251001" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: { providerId: "pi", model: "claude-haiku-4-5-20251001" },
          },
        },
      },
    });

    // Editing unrelated reasoning while keeping the stored fallbacks unchanged must NOT warn.
    const unchangedResult = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      fallback: { providerId: "pi", model: "claude-haiku-4-5-20251001" },
    })) as { warnings?: string[] };
    expect(
      unchangedResult.warnings?.some((w) => w.includes("Could not read provider catalog")) ?? false,
    ).toBe(false);

    // Changing the worker fallback pair before catalog load DOES warn.
    const changedResult = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      fallback: { providerId: "pi", model: "pi-fast" },
    })) as { warnings?: string[] };
    expect(
      changedResult.warnings?.some((w) =>
        w.includes('Could not read provider catalog to verify worker fallback "pi/pi-fast"'),
      ),
    ).toBe(true);
  });

  it("refuses a call that pins providerId over an offline preset pre-spawn without retrying on fallback (p4 repro)", async () => {
    const p4Catalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "offline",
          available: false,
        },
      ],
      models: {
        pi: [{ id: "antigravity-acp/gemini-4-neon" }],
        "claude-code": [
          { id: "claude-opus-5-5" },
          { id: "claude-sonnet-5-5" },
        ],
      },
    };

    // Case 1: kept offline preset {offline, y/m} + call providerId: "pi" -> fails closed pre-spawn, 0 spawns.
    const { harness: offlinePreset } = await load({ workerModelPolicy: "flexible" }, undefined, p4Catalog, {
      worker: {
        providerId: "pi",
        model: "antigravity-acp/gemini-4-neon",
        fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
        presets: {
          review: { providerId: "offline", model: "y/m" },
        },
      },
    });
    await enable(offlinePreset);
    spawned = [];
    await expect(
      offlinePreset.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "x", preset: "review", providerId: "pi" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/Unknown worker model "y\/m"/);
    expect(spawned).toHaveLength(0);

    // Without a call override, the same stored offline preset still fails spawn and retries on fallback.
    const retryOut = (await offlinePreset.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "x", preset: "review" },
      { threadId: THREAD, projectId: "proj_1" },
    )) as string;
    expect(retryOut).toContain("Re-delegated the same brief on `claude-opus-5-5`");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });

    // Case 2: valid claude preset + call providerId: "pi" -> still fails closed pre-spawn, 0 spawns.
    const { harness: validPreset } = await load({ workerModelPolicy: "flexible" }, undefined, p4Catalog, {
      worker: {
        providerId: "pi",
        model: "antigravity-acp/gemini-4-neon",
        fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
        presets: {
          review: { providerId: "claude-code", model: "claude-sonnet-5-5" },
        },
      },
    });
    await enable(validPreset);
    spawned = [];
    await expect(
      validPreset.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "x", preset: "review", providerId: "pi" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/does not belong to the pinned provider/);
    expect(spawned).toHaveLength(0);
  });

  it("reconciles cross-source merges to the model owner across delegation (p5 repro), fallback merge, and project/global merge", async () => {
    const p5Catalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
      ],
      models: {
        pi: [
          { id: "antigravity-acp/gemini-4-neon" },
          { id: "anthropic/claude-sonnet-5-5" },
        ],
        "claude-code": [{ id: "claude-opus-5-5" }],
      },
    };

    // 1. Delegation p5 repro: stored worker {gone, x/legacy} + per-call model "anthropic/claude-sonnet-5-5"
    //    -> resolves to pi/anthropic/claude-sonnet-5-5 instead of staying on "gone" and falling back to opus.
    const { harness: p5Harness } = await load({ workerModelPolicy: "flexible" }, undefined, p5Catalog, {
      worker: {
        providerId: "gone",
        model: "x/legacy",
        fallback: { providerId: "claude-code", model: "claude-opus-5-5" },
      },
    });
    await enable(p5Harness);
    spawned = [];
    const p5Out = (await p5Harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "x", model: "anthropic/claude-sonnet-5-5" },
      { threadId: THREAD, projectId: "proj_1" },
    )) as string;
    expect(p5Out).not.toContain("Re-delegated");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      providerId: "pi",
      model: "anthropic/claude-sonnet-5-5",
    });

    // 2. Fallback merge: stored worker {gone, x/legacy} + model-only fallback {model: "claude-opus-5-5"}
    //    -> resolves fallback provider to claude-code instead of staying pinned to dead provider "gone".
    const { harness: fbHarness } = await load({}, undefined, p5Catalog, {
      worker: {
        providerId: "gone",
        model: "x/legacy",
        fallback: { model: "claude-opus-5-5" },
      },
    });
    await enable(fbHarness);
    spawned = [];
    const fbOut = (await fbHarness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "fallback over gone worker" },
      { threadId: THREAD, projectId: "proj_1" },
    )) as string;
    expect(fbOut).toContain("Re-delegated the same brief on `claude-opus-5-5`");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
    });

    // 3. Project/global merge: global {gone, x/legacy} + project model-only {model: "claude-opus-5-5"}
    //    (and global fallback {gone, x/legacy} + project model-only fallback {model: "anthropic/claude-sonnet-5-5"})
    //    -> effective resolves both to their model owners instead of staying pinned to "gone".
    const { harness: projHarness } = await load({}, undefined, p5Catalog, {
      worker: {
        providerId: "gone",
        model: "x/legacy",
        fallback: { providerId: "gone", model: "x/legacy" },
      },
      project_worker: {
        proj_1: {
          model: "claude-opus-5-5",
          fallback: { model: "anthropic/claude-sonnet-5-5" },
        },
      },
    });
    expect(
      await projHarness.behavior.callRpc("get_project_worker", { projectId: "proj_1" }),
    ).toMatchObject({
      effective: {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: {
          providerId: "pi",
          model: "anthropic/claude-sonnet-5-5",
        },
      },
    });
    await enable(projHarness);
    spawned = [];
    await projHarness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "project model over global gone" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-5",
    });
  });

  it("marks kept unavailable and unlisted pairs in worker and status CLI text and JSON without needing a save", async () => {
    const readCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "acp-antigravity",
          available: false,
        },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }],
      },
    };
    const { harness } = await load({}, undefined, readCatalog, {
      worker: {
        providerId: "acp-antigravity",
        model: "claude-sonnet-5-5",
        fallback: { providerId: "gone", model: "x/legacy" },
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
          },
        },
      },
    });
    await enable(harness);

    const expectedWarnings = [
      'Warning: Provider "acp-antigravity" is currently unavailable (worker execution: "acp-antigravity/claude-sonnet-5-5").',
      'Warning: Provider "gone" is not in the current catalog (worker fallback: "gone/x/legacy").',
      'Warning: Provider "acp-antigravity" is currently unavailable (preset "review" fallback: "acp-antigravity/claude-sonnet-5-5").',
    ].join("\n");

    const workerText = await harness.behavior.runCli(["worker"]);
    expect(workerText.exitCode).toBe(0);
    expect(workerText.stdout).toContain(
      "provider acp-antigravity (provider unavailable), model claude-sonnet-5-5",
    );
    expect(workerText.stdout).toContain(
      "A failed worker is retried on: provider gone (provider not in catalog), model x/legacy",
    );
    expect(workerText.stdout).toContain(
      "preset review: provider claude-code, model claude-opus-5-5, fallback provider acp-antigravity (provider unavailable), model claude-sonnet-5-5",
    );
    expect(workerText.stderr).toBe(expectedWarnings);

    const workerJson = await harness.behavior.runCli(["worker", "--json"]);
    expect(workerJson.exitCode).toBe(0);
    const parsedWorker = JSON.parse(workerJson.stdout) as Record<string, unknown>;
    // JSON stdout stays pure WorkerConfig (no warnings key mixed in); warnings go to stderr.
    expect(parsedWorker).not.toHaveProperty("warnings");
    expect(parsedWorker).toMatchObject({
      providerId: "acp-antigravity",
      model: "claude-sonnet-5-5",
      fallback: { providerId: "gone", model: "x/legacy" },
    });
    expect(workerJson.stderr).toBe(expectedWarnings);

    // Writing via `worker --json` also keeps stdout pure WorkerConfig and emits warnings on stderr.
    const workerWriteJson = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--reasoning",
      "high",
      "--json",
    ]);
    expect(workerWriteJson.exitCode).toBe(0);
    const parsedWorkerWrite = JSON.parse(workerWriteJson.stdout) as Record<string, unknown>;
    expect(parsedWorkerWrite).not.toHaveProperty("warnings");
    expect(workerWriteJson.stderr).toContain(
      'Warning: Provider "acp-antigravity" is currently unavailable',
    );

    const statusText = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(statusText.exitCode).toBe(0);
    expect(statusText.stdout).toContain(
      "provider acp-antigravity (provider unavailable), model claude-sonnet-5-5",
    );
    expect(statusText.stdout).toContain(
      "    A failed worker is retried on: provider gone (provider not in catalog), model x/legacy",
    );
    expect(statusText.stderr).toBe(expectedWarnings);

    const statusJson = await harness.behavior.runCli(["status", "--thread", THREAD, "--json"]);
    expect(statusJson.exitCode).toBe(0);
    const parsedStatus = JSON.parse(statusJson.stdout) as Record<string, unknown>;
    expect(parsedStatus).not.toHaveProperty("warnings");
    expect(parsedStatus).toMatchObject({ enabled: true, delegations: [] });
    expect(statusJson.stderr).toBe(expectedWarnings);

    // scope --project text output indents "A failed worker is retried on:" under "workers run as:".
    const scopeText = await harness.behavior.runCli(["scope", "--project", "proj_1"]);
    expect(scopeText.exitCode).toBe(0);
    expect(scopeText.stdout).toContain(
      "  workers run as:      provider acp-antigravity (provider unavailable), model claude-sonnet-5-5\n    A failed worker is retried on: provider gone (provider not in catalog), model x/legacy",
    );
  });

  it("includes the failed worker thread id when a fallback retry is refused after the primary ran and errored", async () => {
    const retryRefusedCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "acp-antigravity",
          available: false,
        },
      ],
      models: {
        pi: [{ id: "pi-fast" }],
      },
    };
    const { harness } = await load({}, undefined, retryRefusedCatalog, {
      worker: {
        providerId: "pi",
        model: "pi-fast",
        presets: {
          review: {
            providerId: "pi",
            model: "pi-fast",
            fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
          },
        },
      },
    });
    await enable(harness);
    spawned = [];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "th_failed_primary", parentThreadId: THREAD });
    });
    harness.inspection.sdk.stub("threads.wait", async () => {
      throw new Error("will not reach idle by waiting alone");
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "proj_1",
        status: threadId === "th_failed_primary" ? "error" : "idle",
      }),
    );

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Primary runs then errors", preset: "review", waitForResult: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /Cannot retry on preset "review" fallback: provider "acp-antigravity" is currently unavailable.*th_failed_primary/,
    );
    expect(spawned).toHaveLength(1);
    // The orchestrator can record a verdict for the failed primary thread using the id in the error.
    await expect(
      harness.behavior.callAgentTool(
        REVIEW_TOOL,
        {
          workerThreadId: "th_failed_primary",
          verdict: "rejected",
          notes: "Primary errored and retry unavailable",
        },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).resolves.toBeDefined();
  });

  it("strips reasoningLevel and serviceTier from preset fallbacks on load so hand-edited storage cannot override lane reasoning", async () => {
    const capCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "acp-antigravity",
          available: false,
        },
      ],
      models: {
        "claude-code": [
          { id: "claude-opus-5-5" },
          { id: "claude-haiku-4-5-20251001" },
        ],
      },
    };
    const handEditedWorker = {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallback: {
        providerId: "claude-code",
        model: "claude-haiku-4-5-20251001",
        reasoningLevel: "low" as const,
        serviceTier: "fast" as const,
      },
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          reasoningLevel: "high" as const,
          fallback: {
            providerId: "claude-code",
            model: "claude-haiku-4-5-20251001",
            reasoningLevel: "low" as const,
            serviceTier: "fast" as const,
            permissionMode: "accept-edits" as const,
          },
        },
        research: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: {
            providerId: "acp-antigravity",
            model: "claude-sonnet-5-5",
            reasoningLevel: "low" as const,
            serviceTier: "fast" as const,
          },
        },
      },
    };
    const { harness } = await load({}, undefined, capCatalog, {
      worker: handEditedWorker,
    });

    const loaded = (await harness.behavior.callRpc("get_worker_execution", null)) as {
      fallback?: Record<string, unknown>;
      presets?: {
        review?: { fallback?: Record<string, unknown> };
        research?: { fallback?: Record<string, unknown> };
      };
    };
    // Preset fallbacks strip reasoningLevel and serviceTier on load (both available and unavailable).
    expect(loaded.presets?.review?.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      permissionMode: "accept-edits",
    });
    expect(loaded.presets?.research?.fallback).toEqual({
      providerId: "acp-antigravity",
      model: "claude-sonnet-5-5",
    });
    // Worker-level fallback keeps its own reasoningLevel and serviceTier.
    expect(loaded.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      reasoningLevel: "low",
      serviceTier: "fast",
    });

    // When the review preset retries on its fallback, the lane's high reasoning is preserved.
    await enable(harness);
    spawned = [];
    let attempt = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      if (attempt++ === 0) throw new Error("primary 503");
      return makeThreadResponse({ id: "th_retry", parentThreadId: THREAD });
    });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Review with lane reasoning", preset: "review" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(2);
    expect(spawned[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
    });
    expect(spawned[1]).not.toHaveProperty("serviceTier");
  });

  it("names the failed worker on every retryOnFallback refusal (permission check, spawn error) and includes primary start-failure reason when primary never started (r7 H1)", async () => {
    const capCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "offline",
          available: false,
        },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }],
        pi: [{ id: "anthropic/claude-sonnet-5-5" }],
      },
    };

    // 1. Repro /tmp/r7/a.ts case A: primary runs on claude-code with permissionMode auto,
    // errors, and retryOnFallback refuses because pi does not support auto. Error must name unit_1.
    const { harness } = await load(
      { workerModelPolicy: "flexible" },
      undefined,
      capCatalog,
      {
        worker: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallback: { providerId: "pi", model: "anthropic/claude-sonnet-5-5" },
        },
      },
    );
    await enable(harness);
    spawned = [];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "unit_1", parentThreadId: THREAD });
    });
    harness.inspection.sdk.stub("threads.wait", async () => {
      throw new Error("will not reach idle by waiting alone");
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "proj_1",
        status: threadId === "unit_1" ? "error" : "idle",
      }),
    );

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Primary runs then errors", permissionMode: "auto", waitForResult: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(worker fallback\)\. Supported permission modes for "pi": full\. Failed worker unit_1 was not superseded and still needs a verdict\./,
    );
    expect(spawned).toHaveLength(1);
    await expect(
      harness.behavior.callAgentTool(
        REVIEW_TOOL,
        { workerThreadId: "unit_1", verdict: "rejected", notes: "Retry permission refused" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).resolves.toBeDefined();

    // 2. Retry spawn itself fails after primary ran and errored: error still names the failed worker.
    let spawnCount = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      spawnCount += 1;
      if (spawnCount === 1) return makeThreadResponse({ id: "unit_2", parentThreadId: THREAD });
      throw new Error("fallback backend 503");
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "proj_1",
        status: threadId === "unit_2" ? "error" : "idle",
      }),
    );
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Primary errors then retry spawn throws", permissionMode: "full", waitForResult: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /fallback backend 503 Failed worker unit_2 was not superseded and still needs a verdict\./,
    );

    // 3. When the primary NEVER started (spawn failed) and retryOnFallback refuses,
    // the error includes the primary's start-failure reason.
    const { harness: neverStarted } = await load(
      { workerModelPolicy: "flexible" },
      undefined,
      capCatalog,
      {
        worker: {
          providerId: "offline",
          model: "y/m",
          fallback: { providerId: "pi", model: "anthropic/claude-sonnet-5-5" },
        },
      },
    );
    await enable(neverStarted);
    await expect(
      neverStarted.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Primary unavailable, fallback permission refused", permissionMode: "auto" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(worker fallback\).*Primary start failure: Worker could not start on `y\/m`: .*provider "offline" is currently unavailable/,
    );
  });

  it("validates effective presets on save using the same worker -> project -> preset merge as delegation (r7 H2 / case F)", async () => {
    const liveLikeCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "acp-antigravity",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }, { id: "claude-sonnet-5-5" }],
        pi: [
          { id: "anthropic/claude-opus-5-5" },
          { id: "anthropic/claude-sonnet-5-5" },
          { id: "antigravity-acp/gemini-4-neon" },
          { id: "antigravity-acp/gemini-4-carbon" },
        ],
        "acp-antigravity": [{ id: "claude-sonnet-5-5" }, { id: "gemini-4-neon" }],
      },
    };
    const { harness } = await load(
      { workerModelPolicy: "flexible" },
      undefined,
      liveLikeCatalog,
      {
        worker: {
          providerId: "pi",
          model: "anthropic/claude-opus-5-5",
        },
      },
    );

    // 1. Repro /tmp/r7/a.ts case F (RPC): worker pi/anthropic/claude-opus-5-5 +
    // preset build { providerId: claude-code, permissionMode: auto } reconciles to pi
    // because claude-code does not offer anthropic/claude-opus-5-5 -> save must refuse.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "anthropic/claude-opus-5-5",
        presets: {
          build: { providerId: "claude-code", permissionMode: "auto" },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(preset "build"\)\. Supported permission modes for "pi": full\./,
    );

    // 2. Repro /tmp/r7/a.ts case F (CLI): `worker --preset research --provider claude-code --permission auto` must refuse.
    const badCliPreset = await harness.behavior.runCli([
      "worker",
      "--preset",
      "research",
      "--provider",
      "claude-code",
      "--permission",
      "auto",
    ]);
    expect(badCliPreset.exitCode).toBe(1);
    expect(`${badCliPreset.stdout}\n${badCliPreset.stderr}`).toMatch(
      /Provider "pi" does not support permission mode "auto" \(preset "research"\)\. Supported permission modes for "pi": full\./,
    );

    // 3. Project scope: provider-only preset or project worker override over global pi model must also refuse.
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          presets: {
            build: { providerId: "claude-code", permissionMode: "auto" },
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(preset "build"\)\. Supported permission modes for "pi": full\./,
    );
    await expect(
      harness.behavior.callRpc("set_project_worker", {
        projectId: "proj_1",
        config: {
          providerId: "claude-code",
          permissionMode: "auto",
        },
      }),
    ).rejects.toThrow(
      /Provider "pi" does not support permission mode "auto" \(worker execution\)\. Supported permission modes for "pi": full\./,
    );

    // 4. Live-like config (all pi with full/unset + pi fallbacks) still passes cleanly.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "antigravity-acp/gemini-4-neon",
        reasoningLevel: "medium",
        permissionMode: "full",
        fallback: { providerId: "pi", model: "anthropic/claude-sonnet-5-5" },
        presets: {
          build: {
            providerId: "pi",
            model: "antigravity-acp/gemini-4-neon",
            reasoningLevel: "medium",
            fallback: { providerId: "pi", model: "anthropic/claude-sonnet-5-5" },
          },
          review: {
            providerId: "pi",
            model: "anthropic/claude-opus-5-5",
            reasoningLevel: "high",
            permissionMode: "full",
            fallback: { providerId: "pi", model: "antigravity-acp/gemini-4-carbon" },
          },
          research: {
            providerId: "pi",
            model: "antigravity-acp/gemini-4-neon",
            reasoningLevel: "low",
          },
        },
      }),
    ).resolves.toBeDefined();

    // 5. Shared-model provider-only preset override where the named provider DOES offer the inherited model succeeds.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-sonnet-5-5",
        presets: {
          review: { providerId: "acp-antigravity", permissionMode: "accept-edits" },
        },
      }),
    ).resolves.toBeDefined();
  });

  it("keeps scope --project --json and scope --global --json free of warnings on stdout and emits CLI warnings consistently on stderr (r8 H1 + S2 / E4)", async () => {
    const offlineCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "offline",
          available: false,
        },
      ],
      models: {
        pi: [{ id: "anthropic/claude-sonnet-5-5" }],
      },
    };
    const { harness } = await load({}, undefined, offlineCatalog, {
      worker: {
        providerId: "offline",
        model: "y/m",
        fallback: { providerId: "pi", model: "anthropic/claude-sonnet-5-5" },
      },
      project_worker: {
        proj_1: {
          providerId: "offline",
          model: "y/m",
        },
      },
    });

    // 1. E4 repro: `scope --project proj_1 --worker-model y/m --json` keeps pure base JSON on stdout and emits warning on stderr.
    const scopeProjJson = await harness.behavior.runCli([
      "scope",
      "--project",
      "proj_1",
      "--worker-model",
      "y/m",
      "--json",
    ]);
    expect(scopeProjJson.exitCode).toBe(0);
    const parsedScopeProj = JSON.parse(scopeProjJson.stdout) as Record<string, unknown>;
    expect(Object.keys(parsedScopeProj).sort()).toEqual([
      "contract",
      "overridden",
      "projectId",
      "rules",
      "values",
      "worker",
    ]);
    expect(parsedScopeProj).not.toHaveProperty("warnings");
    expect(scopeProjJson.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable; keeping stored worker execution "offline/y/m" without catalog verification.',
    );

    // 2. `scope --project proj_1` text read and text write both keep stdout clean of `Warning:` and emit warnings on stderr.
    const scopeProjReadText = await harness.behavior.runCli(["scope", "--project", "proj_1"]);
    expect(scopeProjReadText.exitCode).toBe(0);
    expect(scopeProjReadText.stdout).not.toContain("Warning:");
    expect(scopeProjReadText.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable (worker execution: "offline/y/m").',
    );
    const scopeProjWriteText = await harness.behavior.runCli([
      "scope",
      "--project",
      "proj_1",
      "--worker-model",
      "y/m",
    ]);
    expect(scopeProjWriteText.exitCode).toBe(0);
    expect(scopeProjWriteText.stdout).not.toContain("Warning:");
    expect(scopeProjWriteText.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable; keeping stored worker execution "offline/y/m" without catalog verification.',
    );

    // 3. `scope --global --json` and `scope --global` text keep pure stdout and emit warnings on stderr.
    const scopeGlobalJson = await harness.behavior.runCli(["scope", "--global", "--json"]);
    expect(scopeGlobalJson.exitCode).toBe(0);
    const parsedScopeGlobal = JSON.parse(scopeGlobalJson.stdout) as Record<string, unknown>;
    expect(parsedScopeGlobal).not.toHaveProperty("warnings");
    expect(scopeGlobalJson.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable (worker execution: "offline/y/m").',
    );
    const scopeGlobalText = await harness.behavior.runCli(["scope", "--global"]);
    expect(scopeGlobalText.exitCode).toBe(0);
    expect(scopeGlobalText.stdout).not.toContain("Warning:");
    expect(scopeGlobalText.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable (worker execution: "offline/y/m").',
    );

    // 4. E4c/E4d: `worker` text read and `worker --reasoning high` text write both emit warnings on stderr (never stdout).
    const workerRead = await harness.behavior.runCli(["worker"]);
    expect(workerRead.exitCode).toBe(0);
    expect(workerRead.stdout).not.toContain("Warning:");
    expect(workerRead.stderr).toContain('Warning: Provider "offline" is currently unavailable');
    const workerWrite = await harness.behavior.runCli(["worker", "--reasoning", "high"]);
    expect(workerWrite.exitCode).toBe(0);
    expect(workerWrite.stdout).not.toContain("Warning:");
    expect(workerWrite.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable; keeping stored worker execution "offline/y/m" without catalog verification.',
    );
  });

  it("skips save-time permissionMode capability checks with a warning for unchanged kept pairs on unavailable providers while failing closed on changed values (r8 S1 / E1-E3)", async () => {
    const offlineCapCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "offline",
          available: false,
          capabilities: { permissionModes: ["accept-edits"] },
        },
      ],
      models: {
        pi: [
          { id: "antigravity-acp/gemini-4-neon" },
          { id: "anthropic/claude-sonnet-5-5" },
        ],
      },
    };
    const seededGlobal = {
      providerId: "pi",
      model: "antigravity-acp/gemini-4-neon",
      presets: {
        review: {
          providerId: "offline",
          model: "y/m",
          permissionMode: "full" as const,
        },
      },
    };
    const { harness } = await load({}, undefined, offlineCapCatalog, {
      worker: seededGlobal,
    });

    // E1: unchanged global re-save succeeds with a warning instead of failing on offline's capability list.
    const globalResave = (await harness.behavior.callRpc(
      "set_worker_execution",
      seededGlobal,
    )) as { presets?: { review?: unknown }; warnings?: string[] };
    expect(globalResave.presets?.review).toEqual(seededGlobal.presets.review);
    expect(
      globalResave.warnings?.some((w) =>
        w.includes(
          'skipping permissionMode capability check for unchanged preset "review" "offline/y/m"',
        ),
      ),
    ).toBe(true);

    // E2: unrelated project save succeeds with a warning instead of being blocked by inherited offline preset.
    const projectSave = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { reasoningLevel: "low" },
    })) as { own?: { reasoningLevel?: string }; warnings?: string[] };
    expect(projectSave.own?.reasoningLevel).toBe("low");
    expect(
      projectSave.warnings?.some((w) =>
        w.includes(
          'skipping permissionMode capability check for unchanged preset "review" "offline/y/m"',
        ),
      ),
    ).toBe(true);

    // E3: `scope --project proj_1 --worker-provider pi --worker-model ... --json` succeeds with pure stdout and stderr warning.
    const scopeWrite = await harness.behavior.runCli([
      "scope",
      "--project",
      "proj_1",
      "--worker-provider",
      "pi",
      "--worker-model",
      "anthropic/claude-sonnet-5-5",
      "--json",
    ]);
    expect(scopeWrite.exitCode).toBe(0);
    expect(JSON.parse(scopeWrite.stdout) as Record<string, unknown>).not.toHaveProperty("warnings");
    expect(scopeWrite.stderr).toContain(
      'Warning: Provider "offline" is currently unavailable; skipping permissionMode capability check for unchanged preset "review" "offline/y/m".',
    );

    // Fail-closed rule: changing permissionMode on the kept offline preset to another unsupported mode ("auto") is still refused!
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        ...seededGlobal,
        presets: {
          review: {
            providerId: "offline",
            model: "y/m",
            permissionMode: "auto",
          },
        },
      }),
    ).rejects.toThrow(
      /Provider "offline" does not support permission mode "auto" \(preset "review"\)\. Supported permission modes for "offline": accept-edits\./,
    );
  });

  it("names the already-running retry worker and failed primary worker when the superseded-state write fails (r8 S3)", async () => {
    const { bb, harness } = await load({}, undefined, CATALOG, {
      worker: {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallback: { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      },
    });
    await enable(harness);

    let spawnAttempt = 0;
    harness.inspection.sdk.stub("threads.spawn", async () => {
      spawnAttempt += 1;
      return makeThreadResponse({
        id: spawnAttempt === 1 ? "th_failed_primary" : "th_retry_live",
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.wait", async () => {
      throw new Error("will not reach idle by waiting alone");
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "proj_1",
        status: threadId === "th_failed_primary" ? "error" : "idle",
      }),
    );

    const realSet = bb.storage.kv.set.bind(bb.storage.kv);
    vi.spyOn(bb.storage.kv, "set").mockImplementation(async (key: string, value: unknown) => {
      if (key === "state" && JSON.stringify(value).includes("th_retry_live") && JSON.stringify(value).includes("supersededBy")) {
        throw new Error("kv disk full");
      }
      return realSet(key, value);
    });

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Primary errors then superseded write fails", waitForResult: true },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /kv disk full Retry worker th_retry_live is already running, but failed worker th_failed_primary could not be marked superseded and still needs a verdict\./,
    );
  });

  it("merges inherited Global kept-pair warnings with project write warnings on scope --project stderr without duplicating kept slots (r9 S1)", async () => {
    const mixedCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "offline",
          available: false,
        },
      ],
      models: {
        pi: [{ id: "anthropic/claude-sonnet-5-5" }],
      },
    };
    const { harness } = await load({}, undefined, mixedCatalog, {
      worker: {
        providerId: "pi",
        model: "anthropic/claude-sonnet-5-5",
        fallback: { providerId: "gone", model: "x/legacy" },
        presets: {
          review: { providerId: "offline", model: "y/m" },
        },
      },
      project_worker: {
        proj_kept: {
          providerId: "offline",
          model: "y/m",
        },
      },
    });

    // 1. Project write to an available provider still surfaces inherited Global kept pairs on stderr (matching a plain read).
    const writeAvailable = await harness.behavior.runCli([
      "scope",
      "--project",
      "proj_1",
      "--worker-provider",
      "pi",
      "--worker-model",
      "anthropic/claude-sonnet-5-5",
      "--json",
    ]);
    expect(writeAvailable.exitCode).toBe(0);
    expect(JSON.parse(writeAvailable.stdout) as Record<string, unknown>).not.toHaveProperty(
      "warnings",
    );
    expect(writeAvailable.stderr).toBe(
      [
        'Warning: Provider "gone" is not in the current catalog (worker fallback: "gone/x/legacy").',
        'Warning: Provider "offline" is currently unavailable (preset "review": "offline/y/m").',
      ].join("\n"),
    );

    // 2. Project write keeping its own unavailable pair merges write + inherited read warnings without duplicating the kept slot.
    const writeKept = await harness.behavior.runCli([
      "scope",
      "--project",
      "proj_kept",
      "--worker-model",
      "y/m",
      "--json",
    ]);
    expect(writeKept.exitCode).toBe(0);
    const parsedKept = JSON.parse(writeKept.stdout) as { worker?: string };
    expect(parsedKept).not.toHaveProperty("warnings");
    expect(parsedKept.worker).toContain("provider offline (provider unavailable), model y/m");
    expect(writeKept.stderr).toBe(
      [
        'Warning: Provider "offline" is currently unavailable; keeping stored worker execution "offline/y/m" without catalog verification.',
        'Warning: Provider "gone" is not in the current catalog (worker fallback: "gone/x/legacy").',
        'Warning: Provider "offline" is currently unavailable (preset "review": "offline/y/m").',
      ].join("\n"),
    );
  });
});

describe("on-demand worker catalog refresh", () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (cause: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  }

  function makeModelsResponse(ids: string[]) {
    return {
      providers: [],
      models: ids.map((id) => ({
        id,
        model: id,
        description: "",
        isDefault: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: "medium" as const,
      })),
    };
  }

  it("refreshes the catalog on demand to pick up newly added provider models across set_worker_execution, set_project_worker, worker CLI, and orchestrator_delegate", async () => {
    const dynamicCatalog: ProviderCatalogFixture = {
      providers: [
        { id: "claude-code", available: true },
        { id: "pi", available: true },
      ],
      models: {
        "claude-code": [{ id: "claude-opus-5-5" }],
        pi: [{ id: "pi-initial" }],
      },
    };
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, dynamicCatalog);
    await enable(harness);

    // 1. Add a new primary model, fallback model, and preset model to `pi` at runtime -> set_worker_execution RPC picks them up.
    dynamicCatalog.models!.pi!.push(
      { id: "pi-added-primary" },
      { id: "pi-added-fallback" },
      { id: "pi-added-preset" },
    );
    const savedGlobal = await harness.behavior.callRpc("set_worker_execution", {
      providerId: "pi",
      model: "pi-added-primary",
      fallback: { providerId: "pi", model: "pi-added-fallback" },
      presets: {
        build: { providerId: "pi", model: "pi-added-preset" },
      },
    });
    expect(savedGlobal).toEqual({
      providerId: "pi",
      model: "pi-added-primary",
      fallback: { providerId: "pi", model: "pi-added-fallback" },
      presets: {
        build: { providerId: "pi", model: "pi-added-preset" },
      },
    });
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "info" && entry.message.includes("worker-catalog refreshed"),
      ),
    ).toBe(true);

    // 2. Add another model -> set_project_worker RPC picks it up.
    dynamicCatalog.models!.pi!.push({ id: "pi-added-project" });
    const savedProject = await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { providerId: "pi", model: "pi-added-project" },
    });
    expect(savedProject).toMatchObject({
      own: { providerId: "pi", model: "pi-added-project" },
      effective: { providerId: "pi", model: "pi-added-project" },
    });

    // 3. Add another model -> `worker` CLI picks it up.
    dynamicCatalog.models!.pi!.push({ id: "pi-added-cli" });
    const cli = await harness.behavior.runCli([
      "worker",
      "--provider",
      "pi",
      "--model",
      "pi-added-cli",
      "--json",
    ]);
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout)).toMatchObject({
      providerId: "pi",
      model: "pi-added-cli",
    });

    // 4. Add another model -> orchestrator_delegate picks it up AND publishes STATE_CHANGED when catalog changes.
    dynamicCatalog.models!.pi!.push({ id: "pi-added-delegate" });
    const signalsBeforeDelegate = harness.inspection.realtimeSignals.filter(
      (signal) => signal.channel === "orchestrator-state",
    ).length;
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "Use newly added pi model",
        provider: "pi",
        model: "pi-added-delegate",
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "pi", model: "pi-added-delegate" });
    const signalsAfterDelegate = harness.inspection.realtimeSignals.filter(
      (signal) => signal.channel === "orchestrator-state",
    ).length;
    expect(signalsAfterDelegate).toBeGreaterThan(signalsBeforeDelegate);

    // 5. Repeated typo with unchanged catalog does NOT publish spurious STATE_CHANGED or log refreshed.
    const signalsBeforeTypo = harness.inspection.realtimeSignals.filter(
      (signal) => signal.channel === "orchestrator-state",
    ).length;
    const refreshLogsBeforeTypo = harness.inspection.logEntries.filter((entry) =>
      entry.message.includes("worker-catalog refreshed"),
    ).length;
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Typo model", provider: "pi", model: "pi-still-nonexistent", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/Unknown worker model "pi-still-nonexistent"/);
    expect(
      harness.inspection.realtimeSignals.filter((signal) => signal.channel === "orchestrator-state")
        .length,
    ).toBe(signalsBeforeTypo);
    expect(
      harness.inspection.logEntries.filter((entry) =>
        entry.message.includes("worker-catalog refreshed"),
      ).length,
    ).toBe(refreshLogsBeforeTypo);
  });

  it("refreshes on demand when a shared model ID is newly added to another provider without mis-reconciling or throwing mismatch", async () => {
    const sharedModel = "claude-sonnet-shared";
    const dynamicCatalog: ProviderCatalogFixture = {
      providers: [
        { id: "claude-code", available: true },
        { id: "pi", available: true },
      ],
      models: {
        "claude-code": [{ id: sharedModel }, { id: "claude-opus-5-5" }],
        pi: [{ id: "pi-initial" }],
      },
    };
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, dynamicCatalog);
    await enable(harness);

    // Now `pi` also offers `sharedModel` at runtime.
    dynamicCatalog.models!.pi!.push({ id: sharedModel });

    // Saving `{ providerId: "pi", model: sharedModel }` succeeds and keeps `pi` (does not mis-reconcile to `claude-code`).
    const saved = await harness.behavior.callRpc("set_worker_execution", {
      providerId: "pi",
      model: sharedModel,
    });
    expect(saved).toEqual({ providerId: "pi", model: sharedModel });

    // Also test direct delegation with a second shared model newly added to `pi`.
    const sharedModel2 = "claude-opus-5-5";
    dynamicCatalog.models!.pi!.push({ id: sharedModel2 });
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "Run shared model on pi",
        provider: "pi",
        model: sharedModel2,
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "pi", model: sharedModel2 });
  });

  it("coalesces concurrent catalog-miss refreshes into a single flight", async () => {
    const { harness } = await load(
      { workerModelPolicy: "flexible" },
      undefined,
      {
        providers: [{ id: "pi", available: true }],
        models: { pi: [{ id: "pi-initial" }] },
      },
    );
    await enable(harness);

    const gate = deferred<void>();
    let unfilteredCalls = 0;
    harness.inspection.sdk.stub(
      "providers.models",
      async ({ providerId }: { providerId?: string } = {}) => {
        if (providerId === undefined) {
          unfilteredCalls += 1;
          await gate.promise;
          return {
            providers: [{ id: "pi", available: true, displayName: "pi" }],
            models: [],
          };
        }
        return makeModelsResponse(["pi-initial", "pi-concurrent-a", "pi-concurrent-b"]);
      },
    );

    const first = harness.behavior.callRpc("set_worker_execution", {
      providerId: "pi",
      model: "pi-concurrent-a",
    });
    const second = harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { providerId: "pi", model: "pi-concurrent-b" },
    });

    // Wait a tick so both callers enter refreshWorkerCatalog while the first request is in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(unfilteredCalls).toBe(1);

    gate.resolve();
    const [savedGlobal, savedProject] = await Promise.all([first, second]);
    expect(unfilteredCalls).toBe(1);
    expect(savedGlobal).toEqual({ providerId: "pi", model: "pi-concurrent-a" });
    expect(savedProject).toMatchObject({
      own: { providerId: "pi", model: "pi-concurrent-b" },
      effective: { providerId: "pi", model: "pi-concurrent-b" },
    });
  });

  it.each(["throw", "modelLoadError"] as const)(
    "warns, preserves the cached catalog, throws Unknown worker model, and keeps cached models working when refresh fails (%s)",
    async (mode) => {
      const { harness } = await load({}, undefined, {
        providers: [{ id: "pi", available: true }],
        models: { pi: [{ id: "pi-cached" }] },
      });

      harness.inspection.sdk.stub("providers.models", async () => {
        if (mode === "throw") {
          throw new Error("sdk refresh offline");
        }
        return {
          providers: [],
          models: [],
          modelLoadError: { code: "timeout", providerId: "pi", detail: "offline" },
        };
      });

      await expect(
        harness.behavior.callRpc("set_worker_execution", {
          providerId: "pi",
          model: "pi-missing",
        }),
      ).rejects.toThrow(/Unknown worker model "pi-missing"/);

      expect(
        harness.inspection.logEntries.some(
          (entry) =>
            entry.level === "warn" &&
            entry.message.includes("worker provider catalog refresh failed"),
        ),
      ).toBe(true);

      // Existing cached catalog is preserved intact: saving a previously cached model still works
      // without triggering another refresh call.
      const callsBeforeCachedSave = harness.inspection.sdk.callsTo("providers.models").length;
      const saved = await harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "pi-cached",
      });
      expect(saved).toEqual({ providerId: "pi", model: "pi-cached" });
      expect(harness.inspection.sdk.callsTo("providers.models").length).toBe(callsBeforeCachedSave);
    },
  );

  it.each(["resolve", "reject"] as const)(
    "aborts an in-flight on-demand refresh cleanly on plugin disposal without mutating state or leaking rejections (%s)",
    async (lateOutcome) => {
      const { harness } = await load({}, undefined, {
        providers: [{ id: "pi", available: true }],
        models: { pi: [{ id: "pi-initial" }] },
      });

      const gate = deferred<{
        providers: { id: string; available: boolean; displayName: string }[];
        models: never[];
      }>();
      harness.inspection.sdk.stub(
        "providers.models",
        async ({ providerId }: { providerId?: string } = {}) => {
          if (providerId === undefined) return gate.promise;
          return makeModelsResponse(["pi-initial", "pi-late"]);
        },
      );

      const pendingCall = harness.behavior.callRpc("set_worker_execution", {
        providerId: "pi",
        model: "pi-late",
      });

      // Let the RPC enter refreshWorkerCatalog and suspend on `gate.promise`.
      await new Promise((resolve) => setTimeout(resolve, 10));

      const signalsBeforeDispose = harness.inspection.realtimeSignals.length;
      const warningsBeforeDispose = harness.inspection.logEntries.filter(
        (entry) => entry.level === "warn",
      ).length;

      // Dispose plugin while refresh is in flight; refresh returns false cleanly,
      // and the RPC bails out with a disposal error rather than touching stale state.
      await harness.lifecycle.dispose();
      await expect(pendingCall).rejects.toThrow(/disposed/i);

      expect(harness.inspection.realtimeSignals.length).toBe(signalsBeforeDispose);
      expect(
        harness.inspection.logEntries.filter((entry) => entry.level === "warn").length,
      ).toBe(warningsBeforeDispose);

      // Settle the orphaned SDK promise after disposal: must not mutate state, log, or leak unhandled rejection.
      if (lateOutcome === "resolve") {
        gate.resolve({
          providers: [{ id: "pi", available: true, displayName: "pi" }],
          models: [],
        });
      } else {
        gate.reject(new Error("late sdk rejection"));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(harness.inspection.realtimeSignals.length).toBe(signalsBeforeDispose);
      expect(
        harness.inspection.logEntries.filter((entry) => entry.level === "warn").length,
      ).toBe(warningsBeforeDispose);
    },
  );

  it("bails out cleanly on disposal during a cross-layer shared-model miss without KV writes or STATE_CHANGED", async () => {
    const sharedModel = "claude-sonnet-shared";
    const { bb, harness } = await load(
      {},
      undefined,
      {
        providers: [
          { id: "claude-code", available: true },
          { id: "pi", available: true },
        ],
        models: {
          "claude-code": [{ id: sharedModel }],
          pi: [{ id: "pi-initial" }],
        },
      },
      {
        worker: { providerId: "pi", model: "pi-initial" },
      },
    );

    const gate = deferred<{
      providers: { id: string; available: boolean; displayName: string }[];
      models: never[];
    }>();
    harness.inspection.sdk.stub(
      "providers.models",
      async ({ providerId }: { providerId?: string } = {}) => {
        if (providerId === undefined) return gate.promise;
        return makeModelsResponse(providerId === "pi" ? ["pi-initial", sharedModel] : [sharedModel]);
      },
    );

    const kvSetSpy = vi.spyOn(bb.storage.kv, "set");
    const signalsBefore = harness.inspection.realtimeSignals.length;

    // Cross-layer model-only override: `assertInCatalog({ model: sharedModel })` would NOT throw,
    // so only the post-refresh disposal guard stops this write from continuing onto a disposed context.
    const pendingSave = harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { model: sharedModel },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    await harness.lifecycle.dispose();

    await expect(pendingSave).rejects.toThrow(/disposed/i);
    expect(kvSetSpy).not.toHaveBeenCalled();
    expect(harness.inspection.realtimeSignals.length).toBe(signalsBefore);

    gate.resolve({
      providers: [
        { id: "claude-code", available: true, displayName: "claude-code" },
        { id: "pi", available: true, displayName: "pi" },
      ],
      models: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(kvSetSpy).not.toHaveBeenCalled();
    expect(harness.inspection.realtimeSignals.length).toBe(signalsBefore);
  });

  it("refreshes the catalog on demand inside retryOnFallback when a fallback provider recovers before retry", async () => {
    const dynamicCatalog: ProviderCatalogFixture = {
      providers: [
        { id: "pi", available: true },
        { id: "acp-antigravity", available: false },
      ],
      models: {
        pi: [{ id: "pi-fast" }],
        "acp-antigravity": [{ id: "claude-sonnet-5-5" }],
      },
    };
    const { harness } = await load({}, undefined, dynamicCatalog, {
      worker: {
        providerId: "pi",
        model: "pi-fast",
        presets: {
          review: {
            providerId: "pi",
            model: "pi-fast",
            fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
          },
        },
      },
    });
    await enable(harness);

    // Primary spawn fails, and before retry the previously unavailable fallback provider comes online.
    spawned = [];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      const record = args as unknown as Record<string, unknown>;
      spawned.push(record);
      if (record.providerId === "pi") {
        dynamicCatalog.providers![1]!.available = true;
        throw new Error("primary provider 503");
      }
      return makeThreadResponse({ id: WORKER, parentThreadId: THREAD });
    });

    const result = await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Review with recovered fallback", preset: "review", waitForResult: true },
      { threadId: THREAD, projectId: "proj_1" },
    );

    expect(String(result)).toContain("Re-delegated the same brief");
    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toMatchObject({ providerId: "pi", model: "pi-fast" });
    expect(spawned[1]).toMatchObject({
      providerId: "acp-antigravity",
      model: "claude-sonnet-5-5",
    });
  });

  it("detects a provider flipping from unavailable to available on demand, clears unavailableProviders, and publishes STATE_CHANGED", async () => {
    const dynamicCatalog: ProviderCatalogFixture = {
      providers: [
        { id: "pi", available: true },
        { id: "codex", available: false },
      ],
      models: {
        pi: [{ id: "pi-fast" }],
        codex: [{ id: "gpt-5.4" }],
      },
    };
    const { harness } = await load({ workerModelPolicy: "flexible" }, undefined, dynamicCatalog);
    await enable(harness);

    // While unavailable, saving fails with the unavailable-provider error (and triggers no spurious publish).
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "codex",
        model: "gpt-5.4",
      }),
    ).rejects.toThrow(/Worker provider "codex" is currently unavailable/);

    // Flip `codex` to available at runtime.
    dynamicCatalog.providers![1]!.available = true;
    const signalsBefore = harness.inspection.realtimeSignals.filter(
      (signal) => signal.channel === "orchestrator-state",
    ).length;

    const saved = await harness.behavior.callRpc("set_worker_execution", {
      providerId: "codex",
      model: "gpt-5.4",
    });
    expect(saved).toEqual({ providerId: "codex", model: "gpt-5.4" });

    // Both the catalog refresh (fingerprint changed) and the save publish STATE_CHANGED.
    const signalsAfter = harness.inspection.realtimeSignals.filter(
      (signal) => signal.channel === "orchestrator-state",
    ).length;
    expect(signalsAfter - signalsBefore).toBeGreaterThanOrEqual(2);
    expect(
      harness.inspection.logEntries.some(
        (entry) => entry.level === "info" && entry.message.includes("worker-catalog refreshed"),
      ),
    ).toBe(true);

    // Subsequent delegation on `codex` succeeds without hitting unavailableProviders.
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Run on newly available codex", provider: "codex", model: "gpt-5.4", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "codex", model: "gpt-5.4" });
  });

  it("refreshes on cross-layer model-only merge misses (project override and delegation call) and on scope --project CLI", async () => {
    const sharedProjectModel = "claude-sonnet-cross-project";
    const sharedCallModel = "claude-sonnet-cross-call";
    const dynamicCatalog: ProviderCatalogFixture = {
      providers: [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["accept-edits"] },
        },
        {
          id: "pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      models: {
        "claude-code": [{ id: sharedProjectModel }, { id: sharedCallModel }],
        pi: [{ id: "pi-base" }],
      },
    };
    const { harness } = await load(
      { workerModelPolicy: "flexible" },
      undefined,
      dynamicCatalog,
      {
        worker: { providerId: "pi", model: "pi-base", permissionMode: "full" },
      },
    );
    await enable(harness);

    // 1. Cross-layer project model-only override: `sharedProjectModel` is already in `catalog.models`
    //    (via `claude-code`), so `isCatalogMiss(execution)` is false, while `isCatalogMiss(mergedPrimary.exec)`
    //    for `{ providerId: "pi", model: sharedProjectModel }` is true. Adding it to `pi` must refresh
    //    before `effectivePrimaryExecution` + permission validation (otherwise reconciling to `claude-code`
    //    would reject inherited `permissionMode: "full"`).
    dynamicCatalog.models!.pi!.push({ id: sharedProjectModel });
    const callsBeforeProject = harness.inspection.sdk.callsTo("providers.models").length;
    await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: { model: sharedProjectModel },
    });
    expect(harness.inspection.sdk.callsTo("providers.models").length).toBeGreaterThan(
      callsBeforeProject,
    );

    // 2. Cross-layer delegation model-only call: project inherits global provider `pi`, call names only
    //    `model: sharedCallModel` (already on `claude-code`, newly added to `pi`). `isCatalogMiss(rawCallPair)`
    //    is false, while `isCatalogMiss(mergedPrimary.exec)` is true -> must refresh and spawn on `pi`.
    dynamicCatalog.models!.pi!.push({ id: sharedCallModel });
    const callsBeforeDelegate = harness.inspection.sdk.callsTo("providers.models").length;
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Cross-layer call model", model: sharedCallModel, waitForResult: false },
      { threadId: THREAD, projectId: "proj_call" },
    );
    expect(harness.inspection.sdk.callsTo("providers.models").length).toBeGreaterThan(
      callsBeforeDelegate,
    );
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ providerId: "pi", model: sharedCallModel });

    // 3. `scope --project --worker-provider pi --worker-model ...` CLI refreshes on a newly added model.
    dynamicCatalog.models!.pi!.push({ id: "pi-added-scope-cli" });
    const scopeCli = await harness.behavior.runCli([
      "scope",
      "--project",
      "proj_2",
      "--worker-provider",
      "pi",
      "--worker-model",
      "pi-added-scope-cli",
      "--json",
    ]);
    expect(scopeCli.exitCode).toBe(0);
    expect(JSON.parse(scopeCli.stdout) as { worker?: string }).toMatchObject({
      worker: expect.stringContaining("pi-added-scope-cli"),
    });
  });

});

describe("multi-fallback chains, model rotation, async fallback, and CLI", () => {
  const MULTI_CATALOG: ProviderCatalogFixture = {
    providers: [
      {
        id: "claude-code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "pi",
        available: true,
        capabilities: { permissionModes: ["full"] },
      },
      {
        id: "acp-omp",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "offline",
        available: false,
      },
    ],
    models: {
      "claude-code": [
        { id: "claude-opus-5-5" },
        { id: "claude-sonnet-5-5" },
        { id: "claude-haiku-4-5-20251001" },
      ],
      codex: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }],
      pi: [{ id: "pi-fast" }, { id: "pi-deep" }],
      "acp-omp": [
        { id: "command-code/deepseek/deepseek-v4.1-flash-fast" },
        { id: "command-code/qwen/qwen-3-coder" },
      ],
    },
  };

  it("validates and canonically stores 0, 1, 2..5 fallbacks, rejects >5, and preserves modelRotation across global and project scopes", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);

    // 1. 0 fallbacks omits both `fallback` and `fallbacks`.
    const zero = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [],
    })) as Record<string, unknown>;
    expect(zero.fallback).toBeUndefined();
    expect(zero.fallbacks).toBeUndefined();

    // 2. 1 fallback stores `{ fallback }` and omits `fallbacks`.
    const one = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
    })) as Record<string, unknown>;
    expect(one.fallback).toEqual({ providerId: "codex", model: "gpt-5.4" });
    expect(one.fallbacks).toBeUndefined();

    // 3. 2..5 fallbacks store both `fallback: list[0]` and `fallbacks: list`, plus `modelRotation`.
    const fiveList = [
      { providerId: "codex", model: "gpt-5.4" },
      { providerId: "claude-code", model: "claude-sonnet-5-5" },
      { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      { providerId: "codex", model: "gpt-5.4-mini" },
      { providerId: "pi", model: "pi-fast", permissionMode: "full" as const },
    ];
    const five = (await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: fiveList,
      modelRotation: "round-robin",
      presets: {
        review: {
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
          fallbacks: [
            { providerId: "codex", model: "gpt-5.4" },
            { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
          ],
          modelRotation: "sequential",
        },
      },
    })) as Record<string, unknown>;
    expect(five.fallback).toEqual(fiveList[0]);
    expect(five.fallbacks).toEqual(fiveList);
    expect(five.modelRotation).toBe("round-robin");
    expect(
      (five.presets as Record<string, Record<string, unknown>>).review,
    ).toMatchObject({
      fallback: { providerId: "codex", model: "gpt-5.4" },
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "sequential",
    });

    // 4. Rejects >5 fallbacks at worker level and preset level.
    const sixList = [...fiveList, { providerId: "acp-omp", model: "command-code/qwen/qwen-3-coder" }];
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallbacks: sixList,
      }),
    ).rejects.toThrow();
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        presets: {
          build: {
            providerId: "claude-code",
            model: "claude-opus-5-5",
            fallbacks: sixList,
          },
        },
      }),
    ).rejects.toThrow();

    // 5. Rejects invalid permissionMode or unknown model on later entries in the fallback chain.
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "codex", model: "gpt-5.4" },
          { providerId: "pi", model: "pi-fast", permissionMode: "accept-edits" },
        ],
      }),
    ).rejects.toThrow(/Provider "pi" does not support permission mode "accept-edits"/);

    // 6. Project scope inherits global fallbacks & rotation when omitted, and can override
    //    `modelRotation` back to `"sequential"` without stripping it.
    const inherited = (await harness.behavior.callRpc("get_project_worker", {
      projectId: "proj_1",
    })) as { own: Record<string, unknown>; effective: Record<string, unknown> };
    expect(inherited.effective.fallbacks).toEqual(fiveList);
    expect(inherited.effective.modelRotation).toBe("round-robin");

    const overridden = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_1",
      config: {
        modelRotation: "sequential",
        fallbacks: [
          { providerId: "codex", model: "gpt-5.4-mini" },
          { providerId: "pi", model: "pi-deep", permissionMode: "full" },
        ],
      },
    })) as { own: Record<string, unknown>; effective: Record<string, unknown> };
    expect(overridden.own.modelRotation).toBe("sequential");
    expect(overridden.effective.modelRotation).toBe("sequential");
    expect(overridden.effective.fallbacks).toEqual([
      { providerId: "codex", model: "gpt-5.4-mini" },
      { providerId: "pi", model: "pi-deep", permissionMode: "full" },
    ]);

    // 7. Complete single fallback on project replaces global multi-fallback chain.
    const singleReplace = (await harness.behavior.callRpc("set_project_worker", {
      projectId: "proj_2",
      config: {
        fallback: { providerId: "codex", model: "gpt-5.4" },
      },
    })) as { own: Record<string, unknown>; effective: Record<string, unknown> };
    expect(singleReplace.effective.fallback).toEqual({ providerId: "codex", model: "gpt-5.4" });
    expect(singleReplace.effective.fallbacks).toBeUndefined();
  });

  it("surfaces unavailable-pair warnings across all entries in worker and preset fallback chains", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG, {
      worker: {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "codex", model: "gpt-5.4" },
          { providerId: "offline", model: "offline/m1" },
        ],
        presets: {
          review: {
            providerId: "claude-code",
            model: "claude-sonnet-5-5",
            fallbacks: [
              { providerId: "codex", model: "gpt-5.4-mini" },
              { providerId: "offline", model: "offline/m2" },
            ],
          },
        },
      },
    });
    const read = await harness.behavior.runCli(["worker"]);
    expect(read.exitCode).toBe(0);
    expect(read.stderr).toContain('worker fallback: "offline/offline/m1"');
    expect(read.stderr).toContain('preset "review" fallback: "offline/offline/m2"');
  });

  it("walks a 3+ model sync fallback chain, skips unavailable/incompatible intermediate candidates, calls threads.stop before retry, and marks superseded workers", async () => {
    const { harness } = await load(
      { workerModelPolicy: "flexible" },
      undefined,
      MULTI_CATALOG,
      {
        worker: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          permissionMode: "auto",
          fallbacks: [
            { providerId: "offline", model: "offline/m1" }, // unavailable -> skipped
            { providerId: "pi", model: "pi-fast" }, // incompatible with auto -> skipped
            { providerId: "codex", model: "gpt-5.4" }, // runs and errors -> stopped & superseded
            { providerId: "claude-code", model: "claude-haiku-4-5-20251001" }, // succeeds!
          ],
        },
      },
    );
    await enable(harness);

    const stoppedIds: string[] = [];
    harness.inspection.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => {
      stoppedIds.push(threadId);
      return { stopped: true };
    });

    let spawnIdx = 0;
    const spawnedIds = ["w_primary", "w_codex", "w_haiku"];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: spawnedIds[spawnIdx++]!,
        parentThreadId: THREAD,
        environmentId: "env_shared",
      });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "w_haiku" ? "idle" : "error",
      }),
    );
    harness.inspection.sdk.stub("threads.output", async ({ threadId }) => ({
      output: threadId === "w_haiku" ? "Completed by haiku" : "boom",
    }));

    const result = String(
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Solve multi-hop unit" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    );

    expect(spawned).toHaveLength(3);
    expect(spawned.map((s) => s.model)).toEqual([
      "claude-opus-5-5",
      "gpt-5.4",
      "claude-haiku-4-5-20251001",
    ]);
    // Both errored workers were stopped before spawning their replacement.
    expect(stoppedIds).toEqual(["w_primary", "w_codex"]);
    expect(result).toContain("w_primary failed");
    expect(result).toContain("w_codex failed");
    expect(result).toContain("w_haiku");
    expect(result).toContain("Completed by haiku");

    const state = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    expect(state.unreviewed).toBe(1);
    expect(state.delegations.find((d) => d.threadId === "w_primary")?.supersededBy).toBe("w_codex");
    expect(state.delegations.find((d) => d.threadId === "w_codex")?.supersededBy).toBe("w_haiku");
    expect(state.delegations.find((d) => d.threadId === "w_haiku")?.supersededBy).toBeUndefined();
  });

  it("stops retrying when the shared timeout deadline is exhausted", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
    });
    await enable(harness);

    let fakeNow = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      harness.inspection.sdk.stub("threads.spawn", async (args) => {
        spawned.push(args as unknown as Record<string, unknown>);
        return makeThreadResponse({ id: "w_slow_error", parentThreadId: THREAD });
      });
      harness.inspection.sdk.stub("threads.wait", async () => {
        // Primary spends the entire 10s shared budget before erroring.
        fakeNow += 15_000;
        throw new Error("will not reach idle");
      });
      harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
        makeThreadResponse({ id: threadId, status: "error" }),
      );

      const result = String(
        await harness.behavior.callAgentTool(
          DELEGATE_TOOL,
          { task: "Slow failure", timeoutSeconds: 10 },
          { threadId: THREAD, projectId: "proj_1" },
        ),
      );

      expect(spawned).toHaveLength(1);
      expect(result).toContain("Shared timeout");
      expect(result).toContain("w_slow_error");
      expect(result).toContain("was not superseded");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not retry further fallbacks on WorkerBudgetError or StateWriteError", async () => {
    const { harness } = await load({ maxParallelWorkers: 1 }, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
    });
    await enable(harness);

    // Occupy the single parallel slot.
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: "w_busy", parentThreadId: THREAD, status: "active" });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "w_busy" ? "active" : "idle",
      }),
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Occupier", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    // Second delegation hits WorkerBudgetError and must NOT try any fallback.
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Blocked by budget", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(/caps parallel workers at 1/);
    expect(spawned).toHaveLength(1);
  });

  it("rotates across [primary, fb1, fb2] in parallel under round-robin, honors explicit model overrides, and isolates cursors per project and preset", async () => {
    const { harness } = await load(
      { workerModelPolicy: "flexible", maxParallelWorkers: 0, maxDelegationsPerTurn: 0 },
      undefined,
      MULTI_CATALOG,
    );
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "round-robin",
      presets: {
        research: {
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
          fallbacks: [{ providerId: "codex", model: "gpt-5.4-mini" }],
          modelRotation: "round-robin",
        },
      },
    });
    await enable(harness);

    let seq = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `w_rr_${++seq}`, parentThreadId: THREAD });
    });

    // 4 concurrent parallel fan-out delegations get consecutive indices 0, 1, 2, 0.
    await Promise.all([
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Parallel 1", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Parallel 2", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Parallel 3", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Parallel 4", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ]);
    expect(spawned.map((s) => s.model)).toEqual([
      "claude-opus-5-5",
      "gpt-5.4",
      "claude-haiku-4-5-20251001",
      "claude-opus-5-5",
    ]);

    // Explicit model override disables primary rotation and honors caller's choice.
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "Pinned model call",
        provider: "claude-code",
        model: "claude-sonnet-5-5",
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-sonnet-5-5"]);

    // Preset cursor is isolated from default cursor, and proj_2 cursor is isolated from proj_1.
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Research 1", preset: "research", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Research 2", preset: "research", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Proj 2 call 1", waitForResult: false },
      { threadId: THREAD, projectId: "proj_2" },
    );
    expect(spawned.map((s) => s.model)).toEqual([
      "claude-sonnet-5-5",
      "gpt-5.4-mini",
      "claude-opus-5-5",
    ]);
  });

  it("round-robin-fallbacks keeps primary first without advancing cursor on success, and lazily rotates fallbacks on failure", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "round-robin-fallbacks",
    });
    await enable(harness);

    let seq = 0;
    let failPrimary = false;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: `w_rrf_${++seq}`,
        parentThreadId: THREAD,
      });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      const idx = Number(threadId.replace("w_rrf_", ""));
      const isPrimaryAttempt = failPrimary && idx % 2 === 0;
      return makeThreadResponse({
        id: threadId,
        status: isPrimaryAttempt ? "error" : "idle",
      });
    });

    // Call 1: primary succeeds (id w_rrf_1) -> fallback cursor must NOT advance.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Healthy primary" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5"]);

    // Call 2: primary fails (id w_rrf_2) -> rotates from index 0 -> tries gpt-5.4 first.
    failPrimary = true;
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Failing primary 1" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5", "gpt-5.4"]);

    // Call 3: primary fails (id w_rrf_4) -> rotates from index 1 -> tries haiku first!
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Failing primary 2" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => s.model)).toEqual([
      "claude-opus-5-5",
      "claude-haiku-4-5-20251001",
    ]);
  });

  it("handles automatic async fallback (waitForResult: false): immediate spawn error, multi-hop thread.failed with stop + same env reuse, duplicate event idempotency, and exhaustion", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
    });
    await enable(harness);

    const stoppedIds: string[] = [];
    harness.inspection.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => {
      stoppedIds.push(threadId);
      return { stopped: true };
    });

    // Scenario A: multi-hop async fallback chain via thread.failed + duplicate event idempotency.
    let seq = 0;
    const ids = ["w_async_1", "w_async_2", "w_async_3"];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: ids[seq++]!,
        parentThreadId: THREAD,
        environmentId: "env_wt_async",
      });
    });

    const initialMsg = String(
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Async multi-hop work", workspace: "worktree", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    );
    expect(initialMsg).toContain("Automatic fallback is active (2 fallbacks remaining");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.model).toBe("claude-opus-5-5");

    // Emit duplicate thread.failed events synchronously for w_async_1 -> only ONE fallback spawns!
    void harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_async_1", status: "error" }),
      error: "503 overloaded",
    });
    void harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_async_1", status: "error" }),
      error: "503 overloaded duplicate",
    });
    await SETTLE_WAIT();

    expect(spawned).toHaveLength(2);
    expect(stoppedIds).toEqual(["w_async_1"]);
    expect(spawned[1]).toMatchObject({
      providerId: "codex",
      model: "gpt-5.4",
      environment: { type: "reuse", environmentId: "env_wt_async" },
    });

    // Now w_async_2 fails -> spawns w_async_3 on haiku in the same worktree environment.
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_async_2", status: "error" }),
      error: "codex timeout",
    });
    await SETTLE_WAIT();

    expect(spawned).toHaveLength(3);
    expect(stoppedIds).toEqual(["w_async_1", "w_async_2"]);
    expect(spawned[2]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
      environment: { type: "reuse", environmentId: "env_wt_async" },
    });

    // w_async_3 settles idle -> only w_async_3 owes a verdict.
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "w_async_3", status: "idle" }),
      lastAssistantText: "done",
    });
    await SETTLE_WAIT();

    const state = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    expect(state.delegations.find((d) => d.threadId === "w_async_1")?.supersededBy).toBe("w_async_2");
    expect(state.delegations.find((d) => d.threadId === "w_async_2")?.supersededBy).toBe("w_async_3");
    expect(state.unreviewed).toBe(1);

    // Scenario B: immediate spawn failure on primary under waitForResult: false -> starts on fb1,
    // then fb1 fails and fb2 fails to spawn -> exhaustion leaves fb1 un-superseded with combined failure.
    spawned = [];
    let spawnAttempt = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      spawnAttempt += 1;
      if (spawnAttempt === 1) throw new Error("primary 503");
      if (spawnAttempt === 2) {
        return makeThreadResponse({ id: "w_imm_fb1", parentThreadId: THREAD });
      }
      throw new Error("fb2 503");
    });

    const startedOnFallback = String(
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Immediate spawn fail", waitForResult: false },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    );
    expect(startedOnFallback).toContain("Started on fallback `gpt-5.4` as worker w_imm_fb1");
    expect(startedOnFallback).toContain("1 fallback remaining");

    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_imm_fb1", status: "error" }),
      error: "fb1 crashed",
    });
    await SETTLE_WAIT();

    const afterExhaust = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    const exhaustedDelegation = afterExhaust.delegations.find((d) => d.threadId === "w_imm_fb1");
    expect(exhaustedDelegation?.supersededBy).toBeUndefined();
    expect(exhaustedDelegation?.status).toBe("error");
    expect(exhaustedDelegation?.failure).toContain("fb1 crashed");
    expect(exhaustedDelegation?.failure).toContain("Automatic fallback exhausted");
  });

  it("cleans up async fallback registration on thread.idle and falls back along the rotated ring under round-robin", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "round-robin",
    });
    await enable(harness);

    // Call 1 (async): starts on opus (index 0), settles idle -> cleans up async fallback map.
    let seq = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `w_ring_${++seq}`, parentThreadId: THREAD });
    });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Ring call 1", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "w_ring_1", status: "idle" }),
      lastAssistantText: "ok",
    });
    await SETTLE_WAIT();
    // A spurious late thread.failed after idle must NOT spawn any fallback.
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_ring_1", status: "error" }),
      error: "late spurious event",
    });
    await SETTLE_WAIT();
    expect(spawned).toHaveLength(1);

    // Call 2 (sync): rotated ring starts at index 1 -> [gpt-5.4, haiku, opus].
    // gpt-5.4 errors, haiku errors, opus succeeds!
    spawned = [];
    harness.inspection.sdk.stub("threads.get", async ({ threadId }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "w_ring_4" ? "idle" : "error",
      }),
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Ring call 2" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => s.model)).toEqual([
      "gpt-5.4",
      "claude-haiku-4-5-20251001",
      "claude-opus-5-5",
    ]);
    expect(spawned.map((s) => s.title)).toEqual([
      "Ring call 2",
      "Ring call 2 (fallback)",
      "Ring call 2 (retry)",
    ]);
  });

  it("supports CLI --add-fallback, --remove-fallback, --rotation, --clear-rotation, conflict checks, and formatted output", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await enable(harness);

    // Set primary + first fallback.
    const init = await harness.behavior.runCli([
      "worker",
      "--provider",
      "claude-code",
      "--model",
      "claude-opus-5-5",
      "--fallback-provider",
      "codex",
      "--fallback-model",
      "gpt-5.4",
    ]);
    expect(init.exitCode).toBe(0);
    expect(init.stdout).toContain("A failed worker is retried on: provider codex, model gpt-5.4");

    // Append second fallback via --add-fallback.
    const added2 = await harness.behavior.runCli([
      "worker",
      "--add-fallback",
      "--fallback-provider",
      "claude-code",
      "--fallback-model",
      "claude-haiku-4-5-20251001",
      "--rotation",
      "round-robin",
    ]);
    expect(added2.exitCode).toBe(0);
    expect(added2.stdout).toContain("Fallback chain (2):");
    expect(added2.stdout).toContain("1. provider codex, model gpt-5.4");
    expect(added2.stdout).toContain("2. provider claude-code, model claude-haiku-4-5-20251001");
    expect(added2.stdout).toContain("Model rotation: round-robin");

    // status output also displays multi-fallback chain and rotation mode.
    const statusRes = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("Fallback chain (2):");
    expect(statusRes.stdout).toContain("Model rotation: round-robin");

    // Add 3 more fallbacks to hit MAX_FALLBACKS (5), then verify 6th fails.
    for (const [provider, model] of [
      ["claude-code", "claude-sonnet-5-5"],
      ["codex", "gpt-5.4-mini"],
      ["pi", "pi-fast"],
    ] as const) {
      const res = await harness.behavior.runCli([
        "worker",
        "--add-fallback",
        "--fallback-provider",
        provider,
        "--fallback-model",
        model,
      ]);
      expect(res.exitCode).toBe(0);
    }
    const overflow = await harness.behavior.runCli([
      "worker",
      "--add-fallback",
      "--fallback-provider",
      "pi",
      "--fallback-model",
      "pi-deep",
    ]);
    expect(overflow.exitCode).toBe(1);
    expect(overflow.stderr).toContain("maximum of 5 fallbacks");

    // Remove fallback at invalid or out-of-range indices fails cleanly.
    for (const bad of ["0", "-1", "abc", "6"]) {
      const res = await harness.behavior.runCli(["worker", "--remove-fallback", bad]);
      expect(res.exitCode).toBe(1);
    }

    // Remove fallback #2 (haiku) and verify JSON shape.
    const removed = await harness.behavior.runCli(["worker", "--remove-fallback", "2", "--json"]);
    expect(removed.exitCode).toBe(0);
    const afterRemove = JSON.parse(removed.stdout) as { fallbacks?: Array<{ model?: string }> };
    expect(afterRemove.fallbacks?.map((f) => f.model)).toEqual([
      "gpt-5.4",
      "claude-sonnet-5-5",
      "gpt-5.4-mini",
      "pi-fast",
    ]);

    // Clear rotation override.
    const clearedRot = await harness.behavior.runCli(["worker", "--clear-rotation", "--json"]);
    expect(clearedRot.exitCode).toBe(0);
    expect(JSON.parse(clearedRot.stdout)).not.toHaveProperty("modelRotation");

    // Preset fallback chain + rotation via CLI.
    const presetAdd1 = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--add-fallback",
      "--fallback-provider",
      "codex",
      "--fallback-model",
      "gpt-5.4",
      "--rotation",
      "round-robin-fallbacks",
    ]);
    expect(presetAdd1.exitCode).toBe(0);
    const presetAdd2 = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--add-fallback",
      "--fallback-provider",
      "claude-code",
      "--fallback-model",
      "claude-haiku-4-5-20251001",
    ]);
    expect(presetAdd2.exitCode).toBe(0);
    expect(presetAdd2.stdout).toContain("preset review: fallbacks [");
    expect(presetAdd2.stdout).toContain("rotation round-robin-fallbacks");

    // Removing one fallback collapses 2 -> 1 canonically on the preset.
    const presetRemove = await harness.behavior.runCli([
      "worker",
      "--preset",
      "review",
      "--remove-fallback",
      "1",
      "--json",
    ]);
    expect(presetRemove.exitCode).toBe(0);
    const presetJson = JSON.parse(presetRemove.stdout) as {
      presets?: { review?: Record<string, unknown> };
    };
    expect(presetJson.presets?.review?.fallback).toEqual({
      providerId: "claude-code",
      model: "claude-haiku-4-5-20251001",
    });
    expect(presetJson.presets?.review?.fallbacks).toBeUndefined();

    // Conflicting flag combinations are rejected.
    const conflicts: string[][] = [
      ["worker", "--clear-fallback", "--add-fallback", "--fallback-provider", "pi", "--fallback-model", "pi-fast"],
      ["worker", "--clear-fallback", "--remove-fallback", "1"],
      ["worker", "--add-fallback", "--remove-fallback", "1"],
      ["worker", "--remove-fallback", "1", "--fallback-provider", "pi", "--fallback-model", "pi-fast"],
      ["worker", "--rotation", "round-robin", "--clear-rotation"],
      ["worker", "--clear", "--rotation", "round-robin"],
      ["worker", "--clear-all", "--clear-rotation"],
      ["worker", "--clear-preset", "review", "--rotation", "sequential"],
    ];
    for (const args of conflicts) {
      const res = await harness.behavior.runCli(args);
      expect(res.exitCode).toBe(1);
    }

    // Explicit preset `sequential` override under global `round-robin` is shown in CLI output.
    const globalRR = await harness.behavior.runCli([
      "worker",
      "--rotation",
      "round-robin",
    ]);
    expect(globalRR.exitCode).toBe(0);
    const presetSeq = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--model",
      "claude-sonnet-5-5",
      "--provider",
      "claude-code",
      "--rotation",
      "sequential",
    ]);
    expect(presetSeq.exitCode).toBe(0);
    expect(presetSeq.stdout).toContain("Model rotation: round-robin");
    expect(presetSeq.stdout).toContain("preset build:");
    expect(presetSeq.stdout).toContain("rotation sequential");
  });

  it("stops async fallback immediately on post-spawn supersededBy KV write failure without spawning a second concurrent worker or overwriting w1 with exhaustion", async () => {
    const { harness, bb } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
    });
    await enable(harness);

    let seq = 0;
    const ids = ["w_sup_1", "w_sup_2", "w_sup_3"];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: ids[seq++]!,
        parentThreadId: THREAD,
        environmentId: "env_sup_wt",
      });
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Superseded write fail test", workspace: "worktree", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(1);

    let failSupersededWrite = true;
    const realSet = bb.storage.kv.set.bind(bb.storage.kv);
    vi.spyOn(bb.storage.kv, "set").mockImplementation(async (key: string, value: unknown) => {
      if (
        failSupersededWrite &&
        key === "state" &&
        JSON.stringify(value).includes('"supersededBy":"w_sup_2"')
      ) {
        throw new Error("transient kv timeout");
      }
      return realSet(key, value);
    });

    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_sup_1", status: "error" }),
      error: "primary 503",
    });
    await SETTLE_WAIT();

    // Must NOT spawn w_sup_3 concurrently on the same worktree!
    expect(spawned).toHaveLength(2);
    expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5", "gpt-5.4"]);

    const state = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    const w1 = state.delegations.find((d) => d.threadId === "w_sup_1");
    expect(w1?.status).toBe("error");
    expect(w1?.supersededBy).toBeUndefined();
    expect(w1?.failure).toBe("primary 503");
    expect(w1?.failure).not.toContain("Automatic fallback exhausted");
    expect(state.delegations.find((d) => d.threadId === "w_sup_2")).toBeDefined();

    // Multi-hop registration for live w_sup_2 was already wired on spawn, so if w_sup_2
    // later fails (once KV recovers), w_sup_3 still spawns cleanly.
    failSupersededWrite = false;
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_sup_2", status: "error" }),
      error: "codex failed too",
    });
    await SETTLE_WAIT();

    expect(spawned).toHaveLength(3);
    expect(spawned[2]!.model).toBe("claude-haiku-4-5-20251001");
  });

  it("handles fast thread.failed and thread.idle firing synchronously during recordSpawned() KV write without dropping fallback or leaking asyncFallbacks", async () => {
    const { harness, bb } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
    });
    await enable(harness);

    let seq = 0;
    const ids = ["w_fast_1", "w_fast_2", "w_fast_3", "w_fast_idle"];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({
        id: ids[seq++]!,
        parentThreadId: THREAD,
      });
    });

    const firedDuringRecord = new Set<string>();
    const realSet = bb.storage.kv.set.bind(bb.storage.kv);
    vi.spyOn(bb.storage.kv, "set").mockImplementation(async (key: string, value: unknown) => {
      if (key === "state") {
        const serialized = JSON.stringify(value);
        if (serialized.includes('"threadId":"w_fast_1"') && !firedDuringRecord.has("w_fast_1")) {
          firedDuringRecord.add("w_fast_1");
          void harness.behavior.emitThreadEvent("thread.failed", {
            thread: makeThreadResponse({ id: "w_fast_1", status: "error" }),
            error: "instant fail 1",
          });
        } else if (serialized.includes('"threadId":"w_fast_2"') && !firedDuringRecord.has("w_fast_2")) {
          firedDuringRecord.add("w_fast_2");
          void harness.behavior.emitThreadEvent("thread.failed", {
            thread: makeThreadResponse({ id: "w_fast_2", status: "error" }),
            error: "instant fail 2",
          });
        } else if (serialized.includes('"threadId":"w_fast_idle"') && !firedDuringRecord.has("w_fast_idle")) {
          firedDuringRecord.add("w_fast_idle");
          void harness.behavior.emitThreadEvent("thread.idle", {
            thread: makeThreadResponse({ id: "w_fast_idle", status: "idle" }),
            lastAssistantText: "instant done",
          });
        }
      }
      return realSet(key, value);
    });

    // Multi-hop fast failures during recordSpawned() must trigger full chain w_fast_1 -> w_fast_2 -> w_fast_3.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Fast failing async unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await SETTLE_WAIT();

    expect(spawned.map((s) => s.model)).toEqual([
      "claude-opus-5-5",
      "gpt-5.4",
      "claude-haiku-4-5-20251001",
    ]);
    const state = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    expect(state.delegations.find((d) => d.threadId === "w_fast_1")?.supersededBy).toBe("w_fast_2");
    expect(state.delegations.find((d) => d.threadId === "w_fast_2")?.supersededBy).toBe("w_fast_3");

    // Fast thread.idle during recordSpawned() must NOT leak a zombie asyncFallbacks entry.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Fast idle async unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await SETTLE_WAIT();
    const countBeforeLateFail = spawned.length;

    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_fast_idle", status: "error" }),
      error: "spurious late fail after fast idle",
    });
    await SETTLE_WAIT();
    expect(spawned).toHaveLength(countBeforeLateFail);
  });

  it("guards in-flight handleAsyncFallback against racing thread.idle, thread.deleted, thread.archived, late duplicate thread.failed, and archives superseded worker under archive-all", async () => {
    const { harness } = await load({ workerRetention: "archive-all" }, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
    });
    await enable(harness);

    const archivedIds: string[] = [];
    harness.inspection.sdk.stub("threads.archive", async ({ threadId }: { threadId: string }) => {
      archivedIds.push(threadId);
      return { archived: true };
    });

    let seq = 0;
    const ids = ["w_idle_race", "w_idle_race_fb", "w_del_race", "w_arch_race"];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: ids[seq++]!, parentThreadId: THREAD });
    });

    harness.inspection.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => {
      if (threadId === "w_idle_race") {
        // Simulate thread.idle racing while handleAsyncFallback awaits threads.stop.
        void harness.behavior.emitThreadEvent("thread.idle", {
          thread: makeThreadResponse({ id: "w_idle_race", status: "idle" }),
          lastAssistantText: "stopped",
        });
      } else if (threadId === "w_del_race") {
        // Simulate user deleting worker while handleAsyncFallback awaits threads.stop.
        void harness.behavior.emitThreadEvent("thread.deleted", {
          thread: makeThreadResponse({ id: "w_del_race", status: "error" }),
        });
      } else if (threadId === "w_arch_race") {
        // Simulate user archiving worker while handleAsyncFallback awaits threads.stop.
        void harness.behavior.emitThreadEvent("thread.archived", {
          thread: makeThreadResponse({ id: "w_arch_race", status: "error" }),
        });
      }
      return { stopped: true };
    });

    // Scenario A: thread.idle race during threads.stop + archive-all + late duplicate thread.failed.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Idle race unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_idle_race", status: "error" }),
      error: "initial provider error",
    });
    await SETTLE_WAIT();

    expect(spawned).toHaveLength(2);
    expect(archivedIds).toContain("w_idle_race");

    // Late duplicate thread.failed on already-superseded w_idle_race must not clobber failure or nudge.
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_idle_race", status: "error" }),
      error: "late duplicate error",
    });
    await SETTLE_WAIT();

    const afterIdleRace = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    const wIdle = afterIdleRace.delegations.find((d) => d.threadId === "w_idle_race");
    expect(wIdle?.status).toBe("error");
    expect(wIdle?.supersededBy).toBe("w_idle_race_fb");
    expect(wIdle?.failure).toBe("initial provider error");
    expect(afterIdleRace.reviewNudges).toBe(0);

    // Scenario B: thread.deleted race during threads.stop cancels fallback spawn.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Delete race unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(3);
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_del_race", status: "error" }),
      error: "failed right before delete",
    });
    await SETTLE_WAIT();
    expect(spawned).toHaveLength(3);

    const afterDelRace = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    expect(afterDelRace.delegations.find((d) => d.threadId === "w_del_race")).toBeUndefined();

    // Scenario C: thread.archived race during threads.stop cancels fallback spawn.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Archive race unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned).toHaveLength(4);
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_arch_race", status: "error" }),
      error: "failed right before archive",
    });
    await SETTLE_WAIT();
    expect(spawned).toHaveLength(4);
  });

  it("preserves partial single-entry project fallback overrides across catalog load/refresh and merges against non-canonical base.fallbacks[0]", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG, {
      worker: {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        fallbacks: [
          { providerId: "codex", model: "gpt-5.4" },
          { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
        ],
      },
      project_worker: {
        proj_partial: {
          fallback: { permissionMode: "full" },
        },
      },
    });

    const beforeRefresh = (await harness.behavior.callRpc("get_project_worker", {
      projectId: "proj_partial",
    })) as { own: Record<string, unknown>; effective: Record<string, unknown> };
    expect(beforeRefresh.own.fallback).toEqual({ permissionMode: "full" });
    expect(beforeRefresh.effective.fallback).toEqual({
      providerId: "codex",
      model: "gpt-5.4",
      permissionMode: "full",
    });

    // Trigger a live catalog refresh via a catalog-miss validation call (which runs refreshWorkerCatalog -> applyLoadedCatalog).
    await expect(
      harness.behavior.callRpc("set_worker_execution", {
        providerId: "codex",
        model: "nonexistent-model-triggers-refresh",
      }),
    ).rejects.toThrow();

    const afterRefresh = (await harness.behavior.callRpc("get_project_worker", {
      projectId: "proj_partial",
    })) as { own: Record<string, unknown>; effective: Record<string, unknown> };
    expect(afterRefresh.own.fallback).toEqual({ permissionMode: "full" });
    expect(afterRefresh.effective.fallback).toEqual({
      providerId: "codex",
      model: "gpt-5.4",
      permissionMode: "full",
    });
  });

  it("does not advance round-robin-fallbacks cursor or spawn next fallback when signal aborts while awaiting threads.stop", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "round-robin-fallbacks",
    });
    await enable(harness);

    let seq = 0;
    const ids = ["w_abort_1", "w_after_1", "w_after_2"];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: ids[seq++]!, parentThreadId: THREAD });
    });
    harness.inspection.sdk.stub("threads.wait", async ({ threadId }: { threadId: string }) => {
      if (threadId === "w_abort_1" || threadId === "w_after_1") {
        throw new Error("will not reach idle by waiting alone");
      }
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "w_abort_1" || threadId === "w_after_1" ? "error" : "idle",
      }),
    );

    // Pre-aborted signal must not spawn even the primary worker.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Already aborted before start" },
        { threadId: THREAD, projectId: "proj_1", signal: preAborted.signal },
      ),
    ).rejects.toThrow(/Delegation aborted before spawning worker/);
    expect(spawned).toHaveLength(0);

    const controller = new AbortController();
    harness.inspection.sdk.stub("threads.stop", async ({ threadId }: { threadId: string }) => {
      if (threadId === "w_abort_1") {
        controller.abort();
      }
      return { stopped: true };
    });

    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Aborted between retries" },
        { threadId: THREAD, projectId: "proj_1", signal: controller.signal },
      ),
    ).rejects.toThrow(/Delegation aborted.*w_abort_1 was not superseded/);

    // Must NOT have spawned any fallback worker during the aborted call.
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.model).toBe("claude-opus-5-5");

    // Next delegation must still start fallback rotation at index 0 (gpt-5.4),
    // proving the aborted call did not advance the round-robin-fallbacks cursor.
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Normal retry after abort" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5", "gpt-5.4"]);
  });

  it("preserves Automatic fallback exhausted within MAX_STORED_TEXT on verbose >300-char failure and blocks late duplicate thread.failed from clobbering it", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
    });
    await enable(harness);

    let attempt = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      attempt += 1;
      if (attempt === 1) {
        return makeThreadResponse({ id: "w_verbose_1", parentThreadId: THREAD });
      }
      throw new Error("fallback codex unavailable");
    });

    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Verbose failure unit", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );

    const verboseError = `PROVIDER_STACK_TRACE: ${"x".repeat(450)}`;
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_verbose_1", status: "error" }),
      error: verboseError,
    });
    await SETTLE_WAIT();

    const state = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    const record = state.delegations.find((d) => d.threadId === "w_verbose_1");
    expect(record?.status).toBe("error");
    expect(record?.failure).toContain("Automatic fallback exhausted");
    expect(record?.failure).toContain("PROVIDER_STACK_TRACE:");
    expect((record?.failure ?? "").length).toBeLessThanOrEqual(300);

    const savedExhaustionFailure = record?.failure;
    // Late duplicate thread.failed must NOT clobber the exhaustion summary.
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_verbose_1", status: "error" }),
      error: "late duplicate noise",
    });
    await SETTLE_WAIT();

    const afterDuplicate = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    expect(afterDuplicate.delegations.find((d) => d.threadId === "w_verbose_1")?.failure).toBe(
      savedExhaustionFailure,
    );
  });

  it("does not advance round-robin-fallbacks cursor when shared deadline expires before fallback 1 starts", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "round-robin-fallbacks",
    });
    await enable(harness);

    let fakeNow = 2_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      let seq = 0;
      const ids = ["w_dl_1", "w_after_1", "w_after_2"];
      harness.inspection.sdk.stub("threads.spawn", async (args) => {
        spawned.push(args as unknown as Record<string, unknown>);
        return makeThreadResponse({ id: ids[seq++]!, parentThreadId: THREAD });
      });
      harness.inspection.sdk.stub("threads.wait", async ({ threadId }: { threadId: string }) => {
        if (threadId === "w_dl_1") {
          // Primary burns the entire 10s shared deadline before failing.
          fakeNow += 15_000;
          throw new Error("will not reach idle");
        }
        if (threadId === "w_after_1") {
          throw new Error("will not reach idle");
        }
        return makeThreadResponse({ id: threadId, status: "idle" });
      });
      harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          status: threadId === "w_dl_1" || threadId === "w_after_1" ? "error" : "idle",
        }),
      );

      const timedOut = String(
        await harness.behavior.callAgentTool(
          DELEGATE_TOOL,
          { task: "Deadline expires on primary", timeoutSeconds: 10 },
          { threadId: THREAD, projectId: "proj_1" },
        ),
      );
      expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5"]);
      expect(timedOut).toContain("Shared timeout");
      expect(timedOut).toContain("w_dl_1");

      // Next delegation fails primary within deadline: fallback rotation must still start at index 0 (gpt-5.4).
      spawned = [];
      await harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Follow-up after deadline expiry", timeoutSeconds: 10 },
        { threadId: THREAD, projectId: "proj_1" },
      );
      expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5", "gpt-5.4"]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("uses primary label and (retry) title when round-robin falls through onto the configured primary (sync and async)", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
      modelRotation: "round-robin",
    });
    await enable(harness);

    // Call 1 (async): index 0 starts on primary (opus), finishes idle to advance cursor to index 1.
    let seq = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `w_rr_primary_${++seq}`, parentThreadId: THREAD });
    });
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Advance cursor", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "w_rr_primary_1", status: "idle" }),
      lastAssistantText: "ok",
    });
    await SETTLE_WAIT();

    // Call 2 (async): index 1 starts on fallback (gpt-5.4); when it fails, async retry lands on primary (opus)
    // and must use `(retry)` title rather than `(fallback)`.
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Async rotated primary", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    expect(spawned.map((s) => ({ model: s.model, title: s.title }))).toEqual([
      { model: "gpt-5.4", title: "Async rotated primary" },
    ]);
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "w_rr_primary_2", status: "error" }),
      error: "codex down",
    });
    await SETTLE_WAIT();
    expect(spawned.map((s) => ({ model: s.model, title: s.title }))).toEqual([
      { model: "gpt-5.4", title: "Async rotated primary" },
      { model: "claude-opus-5-5", title: "Async rotated primary (retry)" },
    ]);
  });

  it("labels unavailable rotated primary as primary/preset rather than fallback on fall-through (sync and async)", async () => {
    const primaryOfflineCatalog: ProviderCatalogFixture = {
      providers: [
        { id: "codex", available: true, capabilities: { permissionModes: ["full"] } },
        { id: "claude-code", available: false },
      ],
      models: {
        codex: [{ id: "gpt-5.4" }],
        "claude-code": [{ id: "claude-opus-5-5" }],
      },
    };
    const { harness } = await load(
      {},
      undefined,
      primaryOfflineCatalog,
      {
        worker: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
          modelRotation: "round-robin",
          presets: {
            build: {
              providerId: "claude-code",
              model: "claude-opus-5-5",
              fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
              modelRotation: "round-robin",
            },
          },
        },
      },
    );
    await enable(harness);

    // Worker-level (no preset): call 1 starts on index 0 (offline primary -> falls back to gpt-5.4).
    // Call 2 starts on index 1 (gpt-5.4) and fails -> retries onto configured primary (offline claude-code).
    let seq = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `w_unavail_${++seq}`, parentThreadId: THREAD });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({
        id: threadId,
        status: threadId === "w_unavail_1" ? "idle" : "error",
      }),
    );
    harness.inspection.sdk.stub("threads.wait", async ({ threadId }: { threadId: string }) => {
      if (threadId === "w_unavail_1") {
        return makeThreadResponse({ id: threadId, status: "idle" });
      }
      throw new Error("will not reach idle");
    });

    // Call 1 (worker-level, sync): advances cursor from 0 -> 1.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Prime cursor worker" },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Call 2 (worker-level, sync): starts on gpt-5.4, fails, tries configured primary (claude-code unavailable).
    await expect(
      harness.behavior.callAgentTool(
        DELEGATE_TOOL,
        { task: "Sync rotated primary unavailable" },
        { threadId: THREAD, projectId: "proj_1" },
      ),
    ).rejects.toThrow(
      /Cannot retry on worker primary: provider "claude-code" is currently unavailable/,
    );

    // Preset-level (`build`, async): call 1 starts on index 0 (offline primary -> falls back to gpt-5.4).
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Prime cursor build", preset: "build", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    // Call 2 (preset `build`, async): starts on index 1 (gpt-5.4); when it fails, async retry onto primary
    // must report `Cannot retry on preset "build"` rather than `preset "build" fallback`.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Async preset rotated primary unavailable", preset: "build", waitForResult: false },
      { threadId: THREAD, projectId: "proj_1" },
    );
    const asyncWorkerId = `w_unavail_${seq}`;
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: asyncWorkerId, status: "error" }),
      error: "codex crashed",
    });
    await SETTLE_WAIT();
    const state = (await harness.behavior.callRpc("get_state", {
      threadId: THREAD,
    })) as OrchestratorStateDto;
    const failedRecord = state.delegations.find((d) => d.threadId === asyncWorkerId);
    expect(failedRecord?.failure).toContain(
      'Cannot retry on preset "build": provider "claude-code" is currently unavailable',
    );
    expect(failedRecord?.failure).not.toContain('preset "build" fallback');
  });

  it("shares one counter across projects per preset under round-robin-global while keeping presets and per-project round-robin isolated", async () => {
    const { harness } = await load(
      { workerModelPolicy: "flexible", maxParallelWorkers: 0, maxDelegationsPerTurn: 0 },
      undefined,
      MULTI_CATALOG,
    );
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
      modelRotation: "round-robin",
      presets: {
        build: {
          providerId: "claude-code",
          model: "claude-opus-5-5",
          fallbacks: [{ providerId: "codex", model: "gpt-5.4" }],
          modelRotation: "round-robin-global",
        },
        review: {
          providerId: "claude-code",
          model: "claude-sonnet-5-5",
          fallbacks: [{ providerId: "codex", model: "gpt-5.4-mini" }],
          modelRotation: "round-robin-global",
        },
      },
    });
    await enable(harness);

    let seq = 0;
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      spawned.push(args as unknown as Record<string, unknown>);
      return makeThreadResponse({ id: `w_rrg_${++seq}`, parentThreadId: THREAD });
    });

    // Cross-project rotation on `build` preset: proj_a -> A, proj_b -> B, proj_a -> A.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build A1", preset: "build", waitForResult: false },
      { threadId: THREAD, projectId: "proj_a" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build B1", preset: "build", waitForResult: false },
      { threadId: THREAD, projectId: "proj_b" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build A2", preset: "build", waitForResult: false },
      { threadId: THREAD, projectId: "proj_a" },
    );
    expect(spawned.map((s) => s.model)).toEqual([
      "claude-opus-5-5",
      "gpt-5.4",
      "claude-opus-5-5",
    ]);

    // A different preset (`review`) maintains its own independent global counter starting at index 0.
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Review B1", preset: "review", waitForResult: false },
      { threadId: THREAD, projectId: "proj_b" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Review A1", preset: "review", waitForResult: false },
      { threadId: THREAD, projectId: "proj_a" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-sonnet-5-5", "gpt-5.4-mini"]);

    // Explicit model/provider override disables primary rotation and does not advance the global counter.
    // (`build` counter is currently at 3 -> next index would be 1 = gpt-5.4.)
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      {
        task: "Pinned build override",
        preset: "build",
        provider: "claude-code",
        model: "claude-haiku-4-5-20251001",
        waitForResult: false,
      },
      { threadId: THREAD, projectId: "proj_a" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Build B2 resumes counter", preset: "build", waitForResult: false },
      { threadId: THREAD, projectId: "proj_b" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-haiku-4-5-20251001", "gpt-5.4"]);

    // Existing per-project `round-robin` (worker-level default) remains isolated per project:
    // proj_a -> A, proj_b -> A (neither collides with global counters).
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Per-project A1", waitForResult: false },
      { threadId: THREAD, projectId: "proj_a" },
    );
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Per-project B1", waitForResult: false },
      { threadId: THREAD, projectId: "proj_b" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
  });

  it("walks the remaining ring order (including primary) on sync and async failure under round-robin-global", async () => {
    const { harness } = await load(
      { maxParallelWorkers: 0, maxDelegationsPerTurn: 0 },
      undefined,
      MULTI_CATALOG,
    );
    await harness.behavior.callRpc("set_worker_execution", {
      providerId: "claude-code",
      model: "claude-opus-5-5",
      fallbacks: [
        { providerId: "codex", model: "gpt-5.4" },
        { providerId: "claude-code", model: "claude-haiku-4-5-20251001" },
      ],
      modelRotation: "round-robin-global",
    });
    await enable(harness);

    let seq = 0;
    const spawnedIds: Array<{ id: string; model: unknown }> = [];
    harness.inspection.sdk.stub("threads.spawn", async (args) => {
      const id = `w_rrg_fb_${++seq}`;
      spawned.push(args as unknown as Record<string, unknown>);
      spawnedIds.push({ id, model: (args as unknown as Record<string, unknown>).model });
      return makeThreadResponse({ id, parentThreadId: THREAD });
    });
    harness.inspection.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      // Call 1 (w_rrg_fb_1, primary) succeeds.
      // Call 2 (sync from proj_b, starts on gpt-5.4): gpt-5.4 fails, haiku fails, primary succeeds.
      const shouldFail = threadId === "w_rrg_fb_2" || threadId === "w_rrg_fb_3";
      return makeThreadResponse({
        id: threadId,
        status: shouldFail ? "error" : "idle",
      });
    });
    harness.inspection.sdk.stub("threads.wait", async ({ threadId }: { threadId: string }) => {
      if (threadId === "w_rrg_fb_2" || threadId === "w_rrg_fb_3") {
        throw new Error("worker failed");
      }
      return makeThreadResponse({ id: threadId, status: "idle" });
    });

    // Call 1 (proj_a): index 0 -> starts on primary (claude-opus-5-5) and succeeds.
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Sync prime", title: "Prime" },
      { threadId: THREAD, projectId: "proj_a" },
    );

    // Call 2 (proj_b): shared global counter is now 1 -> starts on gpt-5.4, fails -> haiku, fails -> primary (claude-opus-5-5).
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Sync ring wrap", title: "Ring wrap" },
      { threadId: THREAD, projectId: "proj_b" },
    );
    expect(spawned.map((s) => s.model)).toEqual([
      "gpt-5.4",
      "claude-haiku-4-5-20251001",
      "claude-opus-5-5",
    ]);

    // Call 3 (proj_a, async): shared global counter is now 2 -> starts on haiku;
    // when it fails via thread.failed, async fallback retries onto primary (claude-opus-5-5).
    spawned = [];
    await harness.behavior.callAgentTool(
      DELEGATE_TOOL,
      { task: "Async ring wrap", title: "Async wrap", waitForResult: false },
      { threadId: THREAD, projectId: "proj_a" },
    );
    expect(spawned.map((s) => s.model)).toEqual(["claude-haiku-4-5-20251001"]);
    const asyncFirstId = spawnedIds.at(-1)!.id;
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: asyncFirstId, status: "error" }),
      error: "haiku crashed",
    });
    await SETTLE_WAIT();
    expect(spawned.map((s) => s.model)).toEqual([
      "claude-haiku-4-5-20251001",
      "claude-opus-5-5",
    ]);
  });

  it("supports CLI --rotation round-robin-global at worker and preset levels and formats status output", async () => {
    const { harness } = await load({}, undefined, MULTI_CATALOG);
    await enable(harness);

    const workerSet = await harness.behavior.runCli([
      "worker",
      "--provider",
      "claude-code",
      "--model",
      "claude-opus-5-5",
      "--fallback-provider",
      "codex",
      "--fallback-model",
      "gpt-5.4",
      "--rotation",
      "round-robin-global",
    ]);
    expect(workerSet.exitCode).toBe(0);
    expect(workerSet.stdout).toContain("Model rotation: round-robin-global");

    const presetSet = await harness.behavior.runCli([
      "worker",
      "--preset",
      "build",
      "--rotation",
      "round-robin-global",
      "--json",
    ]);
    expect(presetSet.exitCode).toBe(0);
    const parsed = JSON.parse(presetSet.stdout) as {
      modelRotation?: string;
      presets?: { build?: { modelRotation?: string } };
    };
    expect(parsed.modelRotation).toBe("round-robin-global");
    expect(parsed.presets?.build?.modelRotation).toBe("round-robin-global");

    const statusRes = await harness.behavior.runCli(["status", "--thread", THREAD]);
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain("Model rotation: round-robin-global");
    expect(statusRes.stdout).toContain("rotation round-robin-global");
  });
});
