// Frontend for the oh-my-bb plugin.
//
// One composer customization with three surfaces over one shared controller:
//
//   banner  (always mounted)  owns the data: it holds the plugin's RPC client,
//                             keeps the thread's state fresh. It renders
//                             nothing itself but stays mounted, which is what makes the other
//                             two surfaces work in every composer layout.
//   action  (toggle button)   renders before the native voice/submit buttons,
//                             with a details dropdown while the mode is on.
//                             Unavailable in compact layout, hence the menu row.
//   plusMenu (toggle row)     host-rendered, so it works in compact layout too.
//
// Scopes are `thread` and `new-thread`. In a thread the toggle writes that
// thread's state; in the root compose screen it writes the plugin's "new
// threads start as orchestrators" default, which the backend applies to the
// thread's first dispatch.
import { useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_ProviderModelPicker as ProviderModelPicker,
  useComposerView,
  useRealtime,
  useRpc,
  useSdk,
  type ComposerView,
  type ExperimentalProviderModelPickerValue,
  type PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { ContractDto, OrchestratorStateDto, ScopeSettingsDto, SettingsViewDto, rpcContract } from "./server";
import {
  CONTRACT_PRESET_DESCRIPTIONS,
  CONTRACT_PRESETS,
  ENFORCEMENT_DESCRIPTIONS,
  ENFORCEMENT_LEVELS,
  INSTRUCTION_LIMIT,
  ORCHESTRATOR_SUBAGENT_POLICIES,
  ORCHESTRATOR_SUBAGENT_POLICY_DESCRIPTIONS,
  PERMISSION_MODES,
  WORKER_MODEL_POLICIES,
  WORKER_MODEL_POLICY_DESCRIPTIONS,
  WORKER_RETENTION,
  WORKER_RETENTION_DESCRIPTIONS,
  WORKER_SUBAGENT_POLICIES,
  WORKER_SUBAGENT_POLICY_DESCRIPTIONS,
  WORKER_WORKSPACE_DESCRIPTIONS,
  WORKER_WORKSPACES,
  extractProviderPermissionModes,
  isOneOf,
  type EnforcementLevel,
  type PermissionMode,
  type Violation,
  type WorkerConfig,
  type WorkerExecution,
  type WorkerPresetName,
} from "./shared";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import "./app.css";

/** The presets the settings section edits, in the order it shows them. */
const PRESET_ROWS: { name: WorkerPresetName; label: string; hint: string }[] = [
  { name: "build", label: "Build", hint: "for units that change files" },
  { name: "review", label: "Review", hint: "for units that only inspect work" },
  { name: "research", label: "Research", hint: "for units that answer a question" },
];

/** The mutable handle every surface in one composer shares. */
interface Controller {
  enabled: boolean;
  busy: boolean;
  /** Thread scope only: the effective enforcement level and caught direct work. */
  enforcement: EnforcementLevel;
  violations: Violation[];
  toggle(): Promise<void>;
}

const registry = new Map<string, Controller>();
const listeners = new Set<() => void>();

function bump(): void {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `thread:<id>` or `new-thread`; null for scopes this plugin does not own. */
function scopeKey(scope: PluginComposerScope): string | null {
  if (scope.kind === "thread") return `thread:${scope.threadId}`;
  if (scope.kind === "new-thread") return "new-thread";
  return null;
}

function controllerFor(view: ComposerView): Controller | null {
  const key = scopeKey(view.scope);
  return key === null ? null : (registry.get(key) ?? null);
}

/** Re-render whenever any controller's contents change. */
function useController(key: string | null): Controller | null {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  useEffect(() => subscribe(rerender), []);
  return key === null ? null : (registry.get(key) ?? null);
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Accessible summary for compact status indicators showing enforcement and caught direct work. */
function compactStatusLabel(enforcement: EnforcementLevel, violationCount: number): string {
  const caught =
    violationCount === 0
      ? "no direct work caught"
      : `${violationCount} direct work caught`;
  return `Orchestrator mode (${enforcement}, ${caught})`;
}

/**
 * The glyph every surface draws. The artwork itself is declared once, in the
 * manifest under `bb.branding.experimental_icons`, and BB serves it hashed and
 * tinted, so there is exactly one drawing of it to keep in step.
 */
const ICON_NAME = "oh-my-bb/hub";

/**
 * Owns the data for one composer. Mounted as a `bare` banner in every thread
 * and new-thread composer, so it exists even when the mode is off and even in
 * compact layout, where the action button does not render.
 */
function OrchestratorHost() {
  const view = useComposerView();
  const rpc = useRpc<typeof rpcContract>();
  const key = scopeKey(view.scope);
  const threadId = view.scope.kind === "thread" ? view.scope.threadId : null;

  const [state, setState] = useState<OrchestratorStateDto | null>(null);
  const [defaultEnabled, setDefaultEnabled] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (key === null) return;
    try {
      if (threadId !== null) {
        setState(await rpc.call("get_state", { threadId }));
      } else {
        const next = await rpc.call("get_default");
        setDefaultEnabled(next.enabled);
      }
    } catch {
      // A read failure leaves the last known state on screen; the toggle
      // reports its own errors.
    }
  }, [key, threadId, rpc]);

  useEffect(() => {
    void load();
  }, [load]);
  useRealtime("orchestrator-state", () => {
    void load();
  });

  const enabled = threadId !== null ? (state?.enabled ?? false) : defaultEnabled;

  const applyEnabled = useCallback(
    async (next: boolean) => {
      if (key === null) return;
      setBusy(true);
      try {
        if (threadId !== null) {
          const updated = await rpc.call("set_enabled", { threadId, enabled: next });
          setState(updated);
          toast.success(
            next
              ? `Orchestrator mode on (${updated.effectiveEnforcement})`
              : "Orchestrator mode off",
          );
        } else {
          const updated = await rpc.call("set_default", { enabled: next });
          setDefaultEnabled(updated.enabled);
          toast.success(
            next
              ? "New threads will start in orchestrator mode"
              : "New threads will start normally",
          );
        }
      } catch (cause) {
        toast.error(message(cause));
      } finally {
        setBusy(false);
      }
    },
    [key, threadId, rpc],
  );

  // Register (and keep current) the controller the other two surfaces read.
  useEffect(() => {
    if (key === null) return;
    const controller: Controller = {
      enabled,
      busy,
      enforcement: state?.effectiveEnforcement ?? "guard",
      violations: state?.violations ?? [],
      toggle: () => applyEnabled(!enabled),
    };
    registry.set(key, controller);
    bump();
    return () => {
      if (registry.get(key) === controller) registry.delete(key);
      bump();
    };
  }, [key, enabled, state, busy, applyEnabled]);

  // In expanded/zen layouts the toggle + dropdown own the status UI; in compact
  // layout BB hides composer actions, so render a minimal status badge here.
  if (!enabled || view.layout !== "compact") return null;
  const enforcement = state?.effectiveEnforcement ?? "guard";
  const violations = threadId !== null ? (state?.violations ?? []) : [];
  const statusLabel =
    threadId !== null
      ? compactStatusLabel(enforcement, violations.length)
      : "New threads start as orchestrators";
  return (
    <div
      className="orch-compact-status"
      role="status"
      aria-label={statusLabel}
      data-testid="orch-compact-layout-indicator"
      data-enforcement={enforcement}
      data-violations={violations.length}
    >
      <span className="orch-compact-status__dot" aria-hidden="true" />
      <span>{threadId !== null ? enforcement : "orchestrator"}</span>
      {violations.length > 0 ? (
        <span className="orch-compact-status__count">{violations.length} caught</span>
      ) : null}
    </div>
  );
}

/** Chevron + dropdown with the mode's details; opens upward from the composer's action bar. */
function OrchestratorDetails({
  controller,
  isThread,
}: {
  controller: Controller;
  isThread: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const [panelStyle, setPanelStyle] = useState<CSSProperties>({ visibility: "hidden" });

  // The panel is portalled to document.body (the composer action bar clips
  // overflow), so it is positioned with fixed coordinates from the trigger:
  // above it, right-aligned, clamped into the viewport.
  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger === null) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const width = panelRef.current?.offsetWidth ?? 288;
    const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
    const bottom = Math.max(margin, window.innerHeight - rect.top + 6);
    setPanelStyle({
      position: "fixed",
      left,
      bottom,
      maxHeight: Math.max(96, rect.top - 6 - margin),
      overflowY: "auto",
      visibility: "visible",
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPanelStyle({ visibility: "hidden" });
      return;
    }
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const violations = isThread ? controller.violations : [];
  const recent = violations.slice(-3);
  return (
    <div className="orch-details" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="orch-details__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label="Orchestrator mode details"
        data-testid="orch-details-trigger"
        data-violations={violations.length > 0 ? "true" : "false"}
        onClick={() => {
          if (open) {
            setOpen(false);
            triggerRef.current?.focus();
          } else {
            setOpen(true);
          }
        }}
      >
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path
            d="M4 6l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {violations.length > 0 ? (
          <span
            className="orch-details__dot"
            data-testid="orch-details-violation-dot"
            title={`Direct work caught (${violations.length} total)`}
          />
        ) : null}
      </button>
      {open
        ? createPortal(
        <div
          ref={panelRef}
          style={panelStyle}
          id={panelId}
          role="dialog"
          tabIndex={-1}
          aria-label="Orchestrator mode details"
          className="orch-details__panel"
          data-testid="orch-details-panel"
        >
          <div className="orch-details__title">
            {isThread ? "Orchestrator mode is on" : "New threads start as orchestrators"}
            {isThread ? (
              <span className="font-normal opacity-70">· {controller.enforcement}</span>
            ) : null}
          </div>
          <div className="orch-details__detail">
            {isThread
              ? `${ENFORCEMENT_DESCRIPTIONS[controller.enforcement]} This thread may only read, plan, ask, delegate and report.`
              : "The thread you are about to create will delegate every unit of work instead of doing it itself."}
          </div>
          {recent.length > 0 ? (
            <div className="orch-details__acts">
              <span className="font-medium">Direct work caught ({violations.length} total):</span>
              {recent.map((violation) => (
                <span key={violation.id} className="block truncate opacity-80">
                  · {violation.detail}
                </span>
              ))}
            </div>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            className="h-6 self-end px-2 text-xs"
            disabled={controller.busy}
            onClick={() => {
              setOpen(false);
              void controller.toggle();
            }}
          >
            Turn off
          </Button>
        </div>,
        document.body,
      )
        : null}
    </div>
  );
}

/** The toggle button that renders before the native voice/submit actions. */
function OrchestratorToggle() {
  const view = useComposerView();
  const key = scopeKey(view.scope);
  const controller = useController(key);
  if (key === null || controller === null) return null;
  const enabled = controller.enabled;
  const isThread = view.scope.kind === "thread";
  const label = isThread
    ? enabled
      ? "Turn orchestrator mode off for this thread"
      : "Turn orchestrator mode on for this thread"
    : enabled
      ? "Stop starting new threads in orchestrator mode"
      : "Start new threads in orchestrator mode";
  const statusSummary = compactStatusLabel(controller.enforcement, controller.violations.length);
  const button = (
    <Button
      variant="ghost"
      size="icon"
      className="orch-toggle size-8"
      aria-pressed={enabled}
      aria-label={label}
      disabled={controller.busy}
      onClick={() => void controller.toggle()}
    >
      <Icon name={ICON_NAME} className="size-4" />
      {enabled && isThread ? (
        <span
          className="orch-toggle__badge"
          role="status"
          data-testid="orch-compact-indicator"
          data-enforcement={controller.enforcement}
          data-violations={controller.violations.length}
          aria-label={statusSummary}
          title={statusSummary}
        >
          {controller.violations.length > 0
            ? controller.violations.length > 9
              ? "9+"
              : String(controller.violations.length)
            : null}
        </span>
      ) : null}
    </Button>
  );
  return (
    <div className="orch-split">
      {button}
      {enabled ? <OrchestratorDetails controller={controller} isThread={isThread} /> : null}
    </div>
  );
}

/**
 * The Settings → Installed plugins → oh-my-bb surface.
 *
 * One section, one scope: **Scope** at the top decides whose values everything
 * below reads and writes. Global is the record every project inherits, and a
 * project stores only the fields it changes — a cleared field inherits again.
 * The section renders the editor itself because BB's settings form has one value
 * per install, and these resolve per project.
 *
 * Worker execution still uses BB's provider/model picker: the model list has to
 * follow the chosen provider, and a `select` cannot depend on another `select`.
 * That picker resolves provider, model, reasoning level and service tier against
 * the live catalog as one coherent value, the same value `threads.spawn` takes.
 * That is why the choice is stored through this plugin's RPC. Each choice is a
 * pressed pair, so `Inherit` is a visible option rather than only the absence of
 * one.
 */
function ScopeSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [scope, setScope] = useState<string | null>(null);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [providerModes, setProviderModes] = useState<Record<string, readonly PermissionMode[]>>({});
  const [settings, setSettings] = useState<ScopeSettingsDto | null>(null);
  const [newThreads, setNewThreads] = useState(false);
  const [workerOwn, setWorkerOwn] = useState<WorkerConfig | null>(null);
  const [workerEffective, setWorkerEffective] = useState<WorkerConfig | null>(null);
  const [contract, setContract] = useState<ContractDto | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [numberDrafts, setNumberDrafts] = useState<Partial<Record<NumberSettingKey, string>>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const loadSeqRef = useRef(0);
  const scopeRef = useRef<string | null>(scope);
  scopeRef.current = scope;
  const lastCommittedNumbersRef = useRef<Partial<Record<NumberSettingKey, string>>>({});

  const load = useCallback(async () => {
    const requestId = ++loadSeqRef.current;
    const targetScope = scope;
    const [projectsResult, modelsResult] = await Promise.allSettled([
      sdk.projects.list({ includePersonal: true }),
      sdk.providers.models(),
    ]);
    if (loadSeqRef.current !== requestId) return;
    if (projectsResult.status === "fulfilled") {
      setProjects(
        projectsResult.value.map((project) => ({ id: project.id, name: project.name ?? project.id })),
      );
    }
    if (modelsResult.status === "fulfilled") {
      setProviderModes(extractProviderPermissionModes(modelsResult.value.providers));
    }
    try {
      if (targetScope === null) {
        const [nextSettings, nextDefault, nextWorker, nextContract] = await Promise.all([
          rpc.call("get_scope_settings", { projectId: null }),
          rpc.call("get_default"),
          rpc.call("get_worker_execution"),
          rpc.call("get_contract", { threadId: null }),
        ]);
        if (loadSeqRef.current !== requestId) return;
        setSettings(nextSettings);
        setNewThreads(nextDefault.enabled);
        setWorkerOwn(nextWorker);
        setWorkerEffective(nextWorker);
        setContract(nextContract);
      } else {
        const [nextSettings, nextDefault, nextProjectWorker, nextContract] = await Promise.all([
          rpc.call("get_scope_settings", { projectId: targetScope }),
          rpc.call("get_default"),
          rpc.call("get_project_worker", { projectId: targetScope }),
          rpc.call("get_project_rules", { projectId: targetScope }),
        ]);
        if (loadSeqRef.current !== requestId) return;
        setSettings(nextSettings);
        setNewThreads(nextDefault.enabled);
        setWorkerOwn(nextProjectWorker.own);
        setWorkerEffective(nextProjectWorker.effective);
        setContract(nextContract);
      }
    } catch {
      // Keep whatever is on screen; every write reports its own failure.
    } finally {
      if (loadSeqRef.current === requestId) setLoading(false);
    }
  }, [rpc, sdk, scope]);

  useEffect(() => {
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load]);
  useRealtime("orchestrator-state", () => {
    void load();
  });

  /**
   * Write one setting in the selected scope. A project reads null as "inherit
   * again"; the global record has nothing above it, so the server refuses null
   * there and this never sends one.
   */
  const writeSetting = useCallback(
    async (key: SettingsKey, value: string | number | boolean | null) => {
      const targetScope = scope;
      setBusy(true);
      try {
        const updated = await rpc.call("set_scope_setting", { projectId: targetScope, key, value });
        if (scopeRef.current === targetScope) setSettings(updated);
      } catch (cause) {
        toast.error(message(cause));
      } finally {
        setBusy(false);
      }
    },
    [rpc, scope],
  );

  /** The composer default is one plugin-wide switch, not a per-project one. */
  const saveNewThreads = useCallback(
    async (enabled: boolean) => {
      setBusy(true);
      try {
        setNewThreads((await rpc.call("set_default", { enabled })).enabled);
      } catch (cause) {
        toast.error(message(cause));
      } finally {
        setBusy(false);
      }
    },
    [rpc],
  );

  /** Write the worker configuration. A promise is awaited first, so a caller that has
   * to read the catalog before it knows the value passes one. */
  const save = useCallback(
    async (next: WorkerConfig | null | Promise<WorkerConfig>) => {
      const targetScope = scope;
      setBusy(true);
      try {
        const value = await next;
        if (targetScope === null) {
          const updated = await rpc.call("set_worker_execution", value);
          if (scopeRef.current === targetScope) {
            setWorkerOwn(updated);
            setWorkerEffective(updated);
          }
        } else {
          // For a project, nothing stored means it inherits the global execution,
          // which is what the Inherit button asks for.
          const config = cleanProjectWorkerConfig(value);
          const updated = await rpc.call("set_project_worker", { projectId: targetScope, config });
          if (scopeRef.current === targetScope) {
            setWorkerOwn(updated.own);
            setWorkerEffective(updated.effective);
          }
        }
      } catch (cause) {
        toast.error(message(cause));
      } finally {
        setBusy(false);
      }
    },
    [rpc, scope],
  );

  /**
   * This machine's catalog default, so every field the picker shows is one the
   * provider it names can actually serve. Review and Research presets ask for the
   * least-privileged mode the provider supports (`accept-edits` < `auto` < `full`),
   * or leave permission unset (Inherit) when provider capabilities are unknown.
   */
  const seed = useCallback(
    async (preferLeastPrivileged = false): Promise<WorkerExecution> => {
      const system = await sdk.providers.models();
      const discovered = extractProviderPermissionModes(system.providers);
      if (Object.keys(discovered).length > 0) {
        setProviderModes((prev) => ({ ...prev, ...discovered }));
      }
      const provider = system.providers.find((entry) => entry.available);
      if (provider === undefined) throw new Error("No provider is available on this machine.");
      const listed = await sdk.providers.models({ providerId: provider.id });
      const model = listed.models.find((entry) => entry.isDefault) ?? listed.models[0];
      if (model === undefined) throw new Error(`${provider.id} offers no models.`);
      const supported = discovered[provider.id];
      const permissionMode = preferLeastPrivileged
        ? leastPrivilegedPermissionMode(supported)
        : supported === undefined
          ? system.permissionCeiling
          : supported.includes(system.permissionCeiling)
            ? system.permissionCeiling
            : clampPermissionMode(system.permissionCeiling, supported);
      return {
        providerId: provider.id,
        model: model.id,
        reasoningLevel: model.defaultReasoningEffort,
        ...(permissionMode === undefined ? {} : { permissionMode }),
      };
    },
    [sdk],
  );

  /** The own and effective executions, only when both provider and model ids are present. */
  const ownExecution = completeExecution(workerOwn);
  const effectiveExecution = completeExecution(workerEffective);
  const shownExecution = ownExecution ?? effectiveExecution;
  const executionInherited = scope !== null && ownExecution === null && effectiveExecution !== null;

  const saveRules = useCallback(async () => {
    if (draft === null) return;
    const targetScope = scope;
    setBusy(true);
    try {
      const updated =
        targetScope === null
          ? await rpc.call("set_contract", { extra: draft })
          : await rpc.call("set_project_rules", { projectId: targetScope, extra: draft });
      if (scopeRef.current === targetScope) {
        setContract(updated);
        setDraft(null);
      }
    } catch (cause) {
      toast.error(message(cause));
    } finally {
      setBusy(false);
    }
  }, [draft, rpc, scope]);

  // A fallback that lost the ids an uninstalled provider can take with it is kept as
  // none, the way the server drops half a retry target instead of retrying on it.
  const ownFallback = completeExecution(workerOwn?.fallback ?? null);
  const effectiveFallback = completeExecution(workerEffective?.fallback ?? null);
  const shownFallback = ownFallback ?? effectiveFallback;
  const fallbackInherited = scope !== null && ownFallback === null && effectiveFallback !== null;

  const commitNumber = useCallback(
    (key: NumberSettingKey) => {
      const draftValue = numberDrafts[key];
      if (draftValue === undefined) return;
      if (lastCommittedNumbersRef.current[key] === draftValue) return;

      const clearDraft = (expected?: string) => {
        setNumberDrafts((prev) => {
          if (!(key in prev)) return prev;
          if (expected !== undefined && prev[key] !== expected) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
      };

      const trimmed = draftValue.trim();
      const { min, max } = NUMBER_BOUNDS[key];
      if (trimmed === "" || !/^-?\d+$/.test(trimmed)) {
        clearDraft();
        return;
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        clearDraft();
        return;
      }
      if (parsed === settings?.values[key]) {
        clearDraft();
        return;
      }
      lastCommittedNumbersRef.current[key] = draftValue;
      void writeSetting(key, parsed).finally(() => {
        if (lastCommittedNumbersRef.current[key] === draftValue) {
          delete lastCommittedNumbersRef.current[key];
        }
        clearDraft(draftValue);
      });
    },
    [numberDrafts, settings, writeSetting],
  );

  const off = loading || busy || settings === null;
  const overridden = (key: SettingsKey) => settings?.overridden.includes(key) ?? false;

  /** One enum setting, in the selected scope. In a project scope the first option
   * is the inherited value, and picking it hands the override back. */
  const enumRow = (
    key: SettingsKey,
    label: string,
    hint: string,
    options: readonly { value: string; label: string; help: string }[],
  ) => {
    const value = settings?.values[key];
    const global = settings?.global[key];
    // The same option list names the inherited value, so `Inherit (allowed)`
    // reads as the choice it stands for rather than the stored `true`.
    const inherited = options.find((option) => option.value === String(global))?.label ?? String(global);
    return (
      <SettingRow
        key={key}
        label={label}
        hint={
          <>
            {hint}
            <OptionHelp>
              {options.map((option) => (
                <OptionLine key={option.value} label={option.label} help={option.help} />
              ))}
            </OptionHelp>
          </>
        }
      >
        <select
          aria-label={label}
          value={scope === null || overridden(key) ? String(value ?? "") : ""}
          disabled={off}
          className="h-7 shrink-0 rounded-md border border-border/60 bg-card px-1.5 text-xs"
          onChange={(event) =>
            void writeSetting(key, event.target.value === "" ? null : event.target.value)
          }
        >
          {scope === null ? null : (
            <option value="">{global === undefined ? "Inherit" : `Inherit (${inherited})`}</option>
          )}
          {options
            .filter((option) => scope === null || option.value !== String(global))
            .map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
        </select>
        {scope !== null && overridden(key) ? (
          <span className="shrink-0 text-xs text-subtle-foreground/75">overrides Global</span>
        ) : null}
      </SettingRow>
    );
  };

  /** One numeric cap. Keeps a local draft while typing and commits on blur or Enter
   * so the input never loses focus mid-edit and clearing it never writes 0. */
  const numberRow = (
    key: NumberSettingKey,
    label: string,
    hint: string,
  ) => {
    const { min, max } = NUMBER_BOUNDS[key];
    const storedValue = settings?.values[key] ?? 0;
    const value = numberDrafts[key] ?? String(storedValue);
    return (
      <SettingRow key={key} label={label} hint={hint}>
        <input
          type="number"
          min={min}
          max={max}
          step={1}
          aria-label={label}
          value={value}
          disabled={loading || settings === null}
          className="h-7 w-20 shrink-0 rounded-md border border-border/60 bg-card px-1.5 text-xs"
          onChange={(event) => {
            delete lastCommittedNumbersRef.current[key];
            setNumberDrafts((prev) => ({ ...prev, [key]: event.target.value }));
          }}
          onBlur={() => commitNumber(key)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              commitNumber(key);
            } else if (event.key === "Escape") {
              delete lastCommittedNumbersRef.current[key];
              setNumberDrafts((prev) => {
                if (!(key in prev)) return prev;
                const next = { ...prev };
                delete next[key];
                return next;
              });
            }
          }}
        />
        {scope !== null && overridden(key) ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 shrink-0 px-2 text-xs"
            disabled={off}
            onClick={() => {
              delete lastCommittedNumbersRef.current[key];
              setNumberDrafts((prev) => {
                if (!(key in prev)) return prev;
                const next = { ...prev };
                delete next[key];
                return next;
              });
              void writeSetting(key, null);
            }}
          >
            Inherit
          </Button>
        ) : null}
      </SettingRow>
    );
  };

  return (
    <div className="rounded-md border border-border bg-surface-recessed/70 p-3">
      <div className="border-b border-border/60 pb-3">
        <SettingRow
          label="Scope"
          hint={
            scope === null
              ? "The values every project inherits."
              : "Only what this project changes. Anything else comes from Global; Inherit hands a field back."
          }
        >
          <select
            id="orchestrator-scope"
            aria-label="Scope"
            value={scope ?? ""}
            disabled={busy}
            className="h-8 shrink-0 rounded-md border border-border/60 bg-card px-2 text-xs"
            onChange={(event) => {
              loadSeqRef.current += 1;
              setLoading(true);
              setDraft(null);
              setNumberDrafts({});
              lastCommittedNumbersRef.current = {};
              setScope(event.target.value === "" ? null : event.target.value);
            }}
          >
            <option value="">Global</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </SettingRow>
      </div>

      <div className="mt-3 flex flex-col gap-2.5">
        {enumRow(
          "enforcement",
          "Enforcement",
          "How hard the watchdog pushes back when the orchestrator does the work itself.",
          ENFORCEMENT_LEVELS.map((level) => ({
            value: level,
            label: level,
            help: ENFORCEMENT_DESCRIPTIONS[level],
          })),
        )}
        {enumRow(
          "allowReadCommands",
          "Read-only commands",
          "Whether a read counts as looking around, or as work.",
          [
            {
              value: "true",
              label: "allowed",
              help: "Allowed treats ls, cat, rg, git status and similar as looking around instead of work.",
            },
            {
              value: "false",
              label: "every command is work",
              help: "Every command is work counts a read as the orchestrator doing the work itself.",
            },
          ],
        )}
        {numberRow(
          "maxNudges",
          "Reminders per thread",
          "How many times this plugin may prod one thread per gate, with separate counters for violations (doing the work itself) and reviews (leaving a worker unjudged). `bb orchestrator-mode status` reports both counts. 0 turns reminders off, and violations are still recorded.",
        )}
        {enumRow(
          "childMessageDelivery",
          "Child messages",
          "When messages from child threads reach an orchestrator. BB's automatic completion notices use its own delivery path.",
          [
            {
              value: "queued",
              label: "queued until turn ends",
              help: "Queues child messages until the turn ends, then delivers compatible updates from each child together with all content preserved.",
            },
            {
              value: "immediate",
              label: "immediate",
              help: "Lets each child message reach the running turn as it arrives.",
            },
          ],
        )}
        {numberRow(
          "maxParallelWorkers",
          "Workers running at once",
          "Further delegations are refused once this many workers are running. Check units and fallbacks count. 0 removes the cap.",
        )}
        {numberRow(
          "maxDelegationsPerTurn",
          "Workers per turn",
          "A turn stops delegating at this many, so a fan-out cannot fill the sidebar. Check units and fallback retries are this plugin's own doing and do not count. 0 removes the cap.",
        )}
        {enumRow(
          "contractPreset",
          "What the orchestrator is told",
          "What a session does itself, and how much it checks.",
          CONTRACT_PRESETS.map((preset) => ({
            value: preset,
            label: preset,
            help: CONTRACT_PRESET_DESCRIPTIONS[preset],
          })),
        )}
        {enumRow(
          "workerWorkspace",
          "Where workers run",
          "Shared keeps every worker in the checkout you are in, worktree gives each unit its own copy, and mixed lets the orchestrator name one per unit.",
          WORKER_WORKSPACES.map((mode) => ({
            value: mode,
            label: mode,
            help: WORKER_WORKSPACE_DESCRIPTIONS[mode],
          })),
        )}
        {enumRow(
          "workerRetention",
          "Workers afterwards",
          "What happens to a worker once its result has been read. Archiving hides it from the sidebar; it stays recoverable.",
          WORKER_RETENTION.map((policy) => ({
            value: policy,
            label: policy,
            help: WORKER_RETENTION_DESCRIPTIONS[policy],
          })),
        )}
        {scope === null ? (
          <SettingRow
            label="Start new threads as orchestrators"
            hint={
              <>
                One plugin-wide default. Threads already open, child workers and side chats are not
                affected.
                <OptionHelp>
                  <OptionLine
                    label="On"
                    help="starts threads you create from the composer in orchestrator mode."
                  />
                  <OptionLine
                    label="Off"
                    help="leaves new threads ordinary; you can still switch any thread on yourself."
                  />
                </OptionHelp>
              </>
            }
          >
            <Button
              variant={newThreads ? "ghost" : "secondary"}
              size="sm"
              aria-pressed={!newThreads}
              disabled={loading || busy}
              className="h-7 px-2 text-xs"
              onClick={() => void saveNewThreads(false)}
            >
              Off
            </Button>
            <Button
              variant={newThreads ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={newThreads}
              disabled={loading || busy}
              className="h-7 px-2 text-xs"
              onClick={() => void saveNewThreads(true)}
            >
              On
            </Button>
          </SettingRow>
        ) : null}
        {enumRow(
          "workerModelPolicy",
          "Per-unit model overrides",
          "Whether a delegation may pick its own model. Pinned runs every worker on the execution below, or on a stored kind it names as a preset; flexible lets the orchestrator ask for a stronger or cheaper model for one unit.",
          WORKER_MODEL_POLICIES.map((policy) => ({
            value: policy,
            label: policy,
            help: WORKER_MODEL_POLICY_DESCRIPTIONS[policy],
          })),
        )}
        {enumRow(
          "orchestratorSubagents",
          "Orchestrator subagents",
          "Whether the orchestrator may start a provider's own subagents. A subagent that edits is the orchestrator doing the work, not delegating it.",
          ORCHESTRATOR_SUBAGENT_POLICIES.map((policy) => ({
            value: policy,
            label: policy,
            help: ORCHESTRATOR_SUBAGENT_POLICY_DESCRIPTIONS[policy],
          })),
        )}
        {enumRow(
          "workerSubagents",
          "Worker subagents",
          "Whether a worker may start subagents of its own. Blocked tells it the unit is its own to finish; a unit too big for that is reported rather than split.",
          WORKER_SUBAGENT_POLICIES.map((policy) => ({
            value: policy,
            label: policy,
            help: WORKER_SUBAGENT_POLICY_DESCRIPTIONS[policy],
          })),
        )}
      </div>

      <div className="mt-3 border-t border-border/60 pt-3 flex items-start justify-between gap-6">
        <div className="min-w-0">
          <div className="text-sm font-medium">Which provider and model workers use</div>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
            {executionInherited
              ? "Inherited from Global. Choose Custom to override for this project."
              : ownExecution === null
                ? "Workers use the project's remembered provider and model."
                : "Every worker starts on the provider and model below."}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Worker provider and model">
          <Button
            variant={ownExecution === null ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={ownExecution === null}
            disabled={loading || busy}
            className="h-7 px-2 text-xs"
            onClick={() => {
              if (ownExecution !== null) {
                void save(replaceExecution(workerOwn, {}));
              }
            }}
          >
            Inherit
          </Button>
          <Button
            variant={ownExecution === null ? "ghost" : "secondary"}
            size="sm"
            aria-pressed={ownExecution !== null}
            disabled={loading || busy}
            className="h-7 px-2 text-xs"
            onClick={() =>
              void save(seed().then((chosen) => replaceExecution(workerOwn, chosen)))
            }
          >
            Custom
          </Button>
        </div>
      </div>

      {shownExecution === null ? null : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ProviderModelPicker
            value={selectionOf(shownExecution)}
            disabled={busy || executionInherited}
            className="h-8 max-w-full"
            onChange={(next) => {
              const permissionMode = reconcilePermissionMode(
                ownExecution?.permissionMode,
                providerModes[next.providerId],
                next.providerId !== ownExecution?.providerId,
              );
              void save(replaceExecution(workerOwn, withPermissionMode(next, permissionMode)));
            }}
          />
          <WorkerPermissionControl
            providerId={shownExecution.providerId}
            value={shownExecution.permissionMode}
            supportedModes={providerModes[shownExecution.providerId]}
            disabled={busy || executionInherited}
            onChange={(permissionMode) =>
              void save(
                replaceExecution(
                  workerOwn,
                  withPermissionMode(ownExecution ?? shownExecution, permissionMode),
                ),
              )
            }
          />
          {executionInherited ? (
            <span
              className="text-xs text-subtle-foreground/75"
              data-testid="worker-execution-inherited"
            >
              Inherited from Global
            </span>
          ) : scope !== null && ownExecution !== null ? (
            <span className="text-xs text-subtle-foreground/75">overrides Global</span>
          ) : null}
        </div>
      )}

      <div className="mt-3 flex items-start justify-between gap-6 border-t border-border/60 pt-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">If a worker fails</div>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
            {fallbackInherited
              ? "Inherited from Global. Choose Retry to override for this project."
              : ownFallback === null
                ? "A failure comes back to the orchestrator to re-delegate."
                : "The same brief runs once more on the provider, model and access below."}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1" role="group" aria-label="Worker fallback">
          <Button
            variant={ownFallback === null ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={ownFallback === null}
            disabled={loading || busy}
            className="h-7 px-2 text-xs"
            onClick={() => {
              if (ownFallback !== null) void save(dropFallback(workerOwn));
            }}
          >
            {scope === null ? "Report" : "Inherit global"}
          </Button>
          <Button
            variant={ownFallback === null ? "ghost" : "secondary"}
            size="sm"
            aria-pressed={ownFallback !== null}
            disabled={loading || busy}
            className="h-7 px-2 text-xs"
            onClick={() =>
              void save(seed().then((chosen) => ({ ...workerOwn, fallback: chosen })))
            }
          >
            Retry
          </Button>
        </div>
      </div>

      {shownFallback === null ? null : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <ProviderModelPicker
            value={selectionOf(shownFallback)}
            disabled={busy || fallbackInherited}
            className="h-8 max-w-full"
            onChange={(next) => {
              const permissionMode = reconcilePermissionMode(
                ownFallback?.permissionMode,
                providerModes[next.providerId],
                next.providerId !== ownFallback?.providerId,
              );
              void save({
                ...workerOwn,
                fallback: withPermissionMode(next, permissionMode),
              });
            }}
          />
          <WorkerPermissionControl
            providerId={shownFallback.providerId}
            value={shownFallback.permissionMode}
            inheritedValue={effectiveExecution?.permissionMode}
            supportedModes={providerModes[shownFallback.providerId]}
            disabled={busy || fallbackInherited}
            onChange={(permissionMode) =>
              void save({
                ...workerOwn,
                fallback: withPermissionMode(ownFallback ?? shownFallback, permissionMode),
              })
            }
          />
          {fallbackInherited ? (
            <span
              className="text-xs text-subtle-foreground/75"
              data-testid="worker-fallback-inherited"
            >
              Inherited from Global
            </span>
          ) : scope !== null && ownFallback !== null ? (
            <span className="text-xs text-subtle-foreground/75">overrides Global</span>
          ) : null}
        </div>
      )}
      <div className="mt-3 border-t border-border/60 pt-3">
        <div className="text-sm font-medium">Presets</div>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
          Save a model and an access level per kind of work. A delegation can name a kind, and
          that unit runs on what you saved here instead of the default above. A kind left off
          uses the default.
        </p>
        <div className="mt-2 flex flex-col gap-2">
          {PRESET_ROWS.map(({ name, label, hint }) => {
            const ownPreset = workerOwn?.presets?.[name] ?? null;
            const effectivePreset = workerEffective?.presets?.[name] ?? null;
            const ownComplete = completeExecution(ownPreset);
            const effectiveComplete = completeExecution(effectivePreset);
            const shownPreset = ownPreset ?? effectivePreset;
            // Partial presets are a stored shape the CLI can write and an uninstalled
            // provider can cause, so the pickers only render when both ids they need are
            // there; otherwise the row explains itself and keeps Set/Default usable.
            const shownComplete = ownComplete ?? effectiveComplete;
            const presetInherited = scope !== null && ownPreset === null && effectivePreset !== null;
            return (
              <div key={name} className="flex flex-wrap items-center gap-2">
                <span className="w-16 shrink-0 text-xs font-medium">{label}</span>
                <Button
                  variant={ownPreset === null ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={ownPreset === null}
                  disabled={loading || busy}
                  className="h-7 px-2 text-xs"
                  onClick={() => {
                    if (ownPreset === null) return;
                    const presets = { ...(workerOwn?.presets ?? {}) };
                    delete presets[name];
                    const { presets: _prevPresets, ...restOwn } = workerOwn ?? {};
                    void save(
                      Object.keys(presets).length === 0
                        ? scope === null
                          ? { ...restOwn, presets: {} }
                          : restOwn
                        : { ...restOwn, presets },
                    );
                  }}
                >
                  Default
                </Button>
                <Button
                  variant={ownPreset === null ? "ghost" : "secondary"}
                  size="sm"
                  aria-pressed={ownPreset !== null}
                  disabled={loading || busy}
                  className="h-7 px-2 text-xs"
                  onClick={() =>
                    void save(
                      seed(name === "review" || name === "research").then((chosen) => ({
                        ...workerOwn,
                        presets: { ...(workerOwn?.presets ?? {}), [name]: chosen },
                      })),
                    )
                  }
                >
                  Set
                </Button>
                {shownComplete === null ? (
                  <span className="text-xs text-subtle-foreground/75">
                    {shownPreset === null
                      ? hint
                      : "Saved without a provider and model; press Set to choose them, or Default to clear it."}
                  </span>
                ) : (
                  <>
                    <ProviderModelPicker
                      value={selectionOf(shownComplete)}
                      disabled={busy || presetInherited}
                      className="h-8 max-w-full"
                      onChange={(next) => {
                        const permissionMode = reconcilePermissionMode(
                          ownComplete?.permissionMode,
                          providerModes[next.providerId],
                          next.providerId !== ownComplete?.providerId,
                        );
                        void save({
                          ...workerOwn,
                          presets: {
                            ...(workerOwn?.presets ?? {}),
                            [name]: withPermissionMode(next, permissionMode),
                          },
                        });
                      }}
                    />
                    <WorkerPermissionControl
                      providerId={shownComplete.providerId}
                      value={shownComplete.permissionMode}
                      inheritedValue={effectiveExecution?.permissionMode}
                      supportedModes={providerModes[shownComplete.providerId]}
                      disabled={busy || presetInherited}
                      onChange={(permissionMode) =>
                        void save({
                          ...workerOwn,
                          presets: {
                            ...(workerOwn?.presets ?? {}),
                            [name]: withPermissionMode(ownComplete ?? shownComplete, permissionMode),
                          },
                        })
                      }
                    />
                    {presetInherited ? (
                      <span
                        className="text-xs text-subtle-foreground/75"
                        data-testid={`worker-preset-${name}-inherited`}
                      >
                        Inherited from Global
                      </span>
                    ) : scope !== null && ownPreset !== null ? (
                      <span className="text-xs text-subtle-foreground/75">overrides Global</span>
                    ) : null}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <div className="mt-3 border-t border-border/60 pt-3">
        <div className="text-sm font-medium">Extra rules</div>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
          {scope === null
            ? "Appended to the contract as its own section. A rule adds to what the orchestrator is told; it does not replace what the watchdog enforces."
            : "Appended the same way. A project with rules of its own uses them in place of the global ones."}
        </p>
        <textarea
          value={draft ?? contract?.extra ?? ""}
          maxLength={contract?.limit ?? 370}
          rows={3}
          spellCheck={false}
          disabled={loading || busy}
          onChange={(event) => setDraft(event.target.value)}
          className="mt-2 w-full resize-y rounded-md border border-border/60 bg-card px-2 py-1.5 text-xs leading-snug text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
          placeholder="e.g. Never touch files under generated/."
        />
        <div className="mt-1 flex items-center justify-between gap-3">
          <span className="text-xs text-subtle-foreground/75">
            {(draft ?? contract?.extra ?? "").length} of {contract?.limit ?? 370} characters used
          </span>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2 text-xs"
            disabled={draft === null || busy}
            onClick={() => void saveRules()}
          >
            Save rules
          </Button>
        </div>
      </div>

      <details className="mt-3 border-t border-border/60 pt-3">
        <summary className="cursor-pointer text-sm font-medium">
          The contract: the exact instructions this plugin adds
          <span className="ml-2 font-normal text-subtle-foreground/75">
            {contract === null ? "" : `${contract.text.length} of ${INSTRUCTION_LIMIT} characters`}
          </span>
        </summary>
        <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-card p-2 font-mono text-xs leading-snug text-foreground/90">
          {contract?.text ?? ""}
        </pre>
      </details>

    </div>
  );
}

/** The settings keys the rows write; the RPC contract takes the same names. */
type SettingsKey = keyof SettingsViewDto;

/** Numeric settings keys edited via local-draft number inputs. */
type NumberSettingKey = "maxNudges" | "maxParallelWorkers" | "maxDelegationsPerTurn";

const NUMBER_BOUNDS: Record<NumberSettingKey, { min: number; max: number }> = {
  maxNudges: { min: 0, max: 1000 },
  maxParallelWorkers: { min: 0, max: 1000 },
  maxDelegationsPerTurn: { min: 0, max: 1000 },
};

/** Permission modes ordered from least privileged to most privileged. */
const PERMISSION_PRIVILEGE_ORDER: readonly PermissionMode[] = ["accept-edits", "auto", "full"];

/** Least-privileged supported mode (accept-edits < auto < full), or undefined when unknown. */
function leastPrivilegedPermissionMode(
  supported: readonly PermissionMode[] | undefined,
): PermissionMode | undefined {
  if (supported === undefined) return undefined;
  return PERMISSION_PRIVILEGE_ORDER.find((mode) => supported.includes(mode));
}

/**
 * Clamp an unsupported mode to the closest supported mode: prefer the highest
 * less-privileged supported mode, otherwise the lowest more-privileged one.
 */
function clampPermissionMode(
  target: PermissionMode,
  supported: readonly PermissionMode[],
): PermissionMode | undefined {
  const index = PERMISSION_PRIVILEGE_ORDER.indexOf(target);
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = PERMISSION_PRIVILEGE_ORDER[i]!;
    if (supported.includes(candidate)) return candidate;
  }
  for (let i = index + 1; i < PERMISSION_PRIVILEGE_ORDER.length; i += 1) {
    const candidate = PERMISSION_PRIVILEGE_ORDER[i]!;
    if (supported.includes(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Reconcile a stored permission mode after a provider or model change: keep it if
 * supported, clamp it when unsupported by known capabilities, or clear to Inherit
 * when switching to a provider whose capabilities are unknown.
 */
function reconcilePermissionMode(
  current: PermissionMode | undefined,
  supported: readonly PermissionMode[] | undefined,
  providerChanged: boolean,
): PermissionMode | undefined {
  if (current === undefined) return undefined;
  if (supported === undefined) return providerChanged ? undefined : current;
  if (supported.includes(current)) return current;
  return clampPermissionMode(current, supported);
}

/** Copy an execution with permissionMode updated or removed when undefined (Inherit). */
function withPermissionMode<T extends WorkerExecution>(
  exec: T,
  permissionMode: PermissionMode | undefined,
): T {
  const next = { ...exec };
  if (permissionMode === undefined) delete next.permissionMode;
  else next.permissionMode = permissionMode;
  return next;
}

/**
 * Permission mode control for an execution, fallback, or preset. Always offers
 * Inherit plus only the modes the selected provider supports, and warns inline if a
 * stored value is unsupported by that provider.
 */
function WorkerPermissionControl({
  providerId,
  value,
  inheritedValue,
  supportedModes,
  disabled,
  onChange,
}: {
  providerId: string;
  value: PermissionMode | undefined;
  inheritedValue?: PermissionMode;
  supportedModes?: readonly PermissionMode[];
  disabled: boolean;
  onChange: (next: PermissionMode | undefined) => void;
}) {
  const inheritedLabel = inheritedValue === undefined ? "Inherit" : `Inherit (${inheritedValue})`;
  const allowedModes =
    supportedModes === undefined
      ? PERMISSION_PRIVILEGE_ORDER
      : PERMISSION_PRIVILEGE_ORDER.filter((mode) => supportedModes.includes(mode));
  const unsupported =
    value !== undefined && supportedModes !== undefined && !supportedModes.includes(value);
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <select
        aria-label="Permission mode"
        value={value ?? ""}
        disabled={disabled}
        data-permission-inherited={value === undefined ? "true" : undefined}
        data-permission-unsupported={unsupported ? "true" : undefined}
        className={
          unsupported
            ? "h-8 shrink-0 rounded-md border border-destructive bg-card px-2 text-xs"
            : "h-8 shrink-0 rounded-md border border-border/60 bg-card px-2 text-xs"
        }
        onChange={(event) => {
          const next = event.target.value;
          if (next === "") {
            onChange(undefined);
          } else if (isOneOf(PERMISSION_MODES, next)) {
            onChange(next);
          }
        }}
      >
        <option value="">{inheritedLabel}</option>
        {unsupported ? (
          <option value={value} disabled>
            {value}
          </option>
        ) : null}
        {allowedModes.map((mode) => (
          <option key={mode} value={mode}>
            {mode}
          </option>
        ))}
      </select>
      {unsupported ? (
        <span
          role="alert"
          className="text-xs text-destructive"
          data-testid="permission-unsupported-warning"
        >
          {value} is not supported by {providerId}; delegations will fail
        </span>
      ) : null}
    </span>
  );
}

/**
 * One row of the settings list: what the setting does, its control, and the state
 * the control writes from. Labels sit on the left and controls on the right, the
 * way BB's own settings rows read.
 */
function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-sm">{label}</div>
        <div className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">{hint}</div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">{children}</div>
    </div>
  );
}

/**
 * What every choice of one setting does, folded away. A row should read at a
 * glance, and the list is reference material for the moment you actually have to
 * pick: a `select` cannot explain the options it is not on, so the answer lives
 * one click under the row instead of in the label column.
 */
function OptionHelp({ children }: { children: ReactNode }) {
  return (
    <details className="mt-1">
      <summary className="w-fit cursor-pointer text-xs text-subtle-foreground/75 underline decoration-dotted underline-offset-2 hover:text-foreground">
        What each option does
      </summary>
      <ul className="mt-1 flex flex-col gap-0.5">{children}</ul>
    </details>
  );
}

/**
 * One choice in a help list. A description that opens with the choice's own name
 * — the convention the shared description maps follow — has that name emphasised
 * where it already is rather than printed twice.
 */
function OptionLine({ label, help }: { label: string; help: string }) {
  const opening = `${label.charAt(0).toUpperCase()}${label.slice(1)} `;
  const names = help.startsWith(opening);
  return (
    <li>
      <span className="font-medium text-foreground/85">{names ? opening.trimEnd() : label}</span>{" "}
      {names ? help.slice(opening.length) : help}
    </li>
  );
}

/** The execution shape that can be rendered: both ids the pickers need are present. */
type CompleteExecution = WorkerConfig & { providerId: string; model: string };

/**
 * The stored execution as the pickers can render it, or null when the provider or model
 * is missing. A partial value is a real stored shape (the CLI can write one, and
 * uninstalling a provider creates one), so it is never handed to a picker that needs both.
 */
function completeExecution(stored: WorkerConfig | null | undefined): CompleteExecution | null {
  return stored === null || stored === undefined || stored.providerId === undefined || stored.model === undefined
    ? null
    : { ...stored, providerId: stored.providerId, model: stored.model };
}

/** The picker's own value shape, filled from what is stored. */
function selectionOf(stored: CompleteExecution): ExperimentalProviderModelPickerValue {
  return {
    providerId: stored.providerId,
    model: stored.model,
    reasoningLevel: stored.reasoningLevel ?? "medium",
    ...(stored.serviceTier === undefined ? {} : { serviceTier: stored.serviceTier }),
  };
}

/** Replace only the top-level execution fields while keeping own fallback and presets intact. */
function replaceExecution(own: WorkerConfig | null, next: WorkerExecution): WorkerConfig {
  return {
    ...next,
    ...(own?.fallback === undefined ? {} : { fallback: own.fallback }),
    ...(own?.presets && Object.keys(own.presets).length > 0 ? { presets: own.presets } : {}),
  };
}

/** Drop empty nested containers and convert an empty project override into null (inherit). */
function cleanProjectWorkerConfig(value: WorkerConfig | null): WorkerConfig | null {
  if (value === null) return null;
  const { fallback, presets, ...execution } = value;
  const nextFallback =
    fallback !== undefined && Object.keys(fallback).length > 0 ? fallback : undefined;
  const nextPresets =
    presets !== undefined && Object.keys(presets).length > 0 ? presets : undefined;
  const cleaned: WorkerConfig = {
    ...execution,
    ...(nextFallback === undefined ? {} : { fallback: nextFallback }),
    ...(nextPresets === undefined ? {} : { presets: nextPresets }),
  };
  return Object.keys(cleaned).length === 0 ? null : cleaned;
}

/** The config without a retry target, keeping the worker execution. */
function dropFallback(config: WorkerConfig | null): WorkerConfig {
  const { fallback: _fallback, ...execution } = config ?? {};
  return execution;
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "scope",
    title: "Settings",
    description:
      "Pick a scope, then edit what it runs with. Global is what every project inherits; a project stores only what it changes. The plugin renders this section itself, since BB's settings form holds one value per install and these resolve per project.",
    component: ScopeSettings,
  });

  app.composer.customize({
    id: "orchestrator-mode",
    scopes: ["thread", "new-thread"],
    actions: [{ id: "toggle", component: OrchestratorToggle }],
    banners: [{ id: "state", chrome: "bare", component: OrchestratorHost }],
    plusMenu: [
      {
        id: "toggle",
        label: "Orchestrator mode",
        description: "Force this thread to delegate every unit of work",
        disabled: (view) => controllerFor(view) === null,
        run: async ({ view }) => {
          const controller = controllerFor(view);
          if (controller === null) {
            toast.error("Orchestrator mode is not available in this composer.");
            return;
          }
          await controller.toggle();
        },
      },
    ],
  });
});
