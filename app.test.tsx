// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { toast } from "sonner";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  canonicalFallbackFields,
  executionFields,
  isNonEmptyExecution,
  normalizeFallbacks,
  type EnforcementLevel,
  type Violation,
  type WorkerConfig,
  type WorkerExecution,
} from "./shared";

const app = await loadPluginApp(() => import("./app"));
const customization = app.composerCustomizations[0]!;
const Host = customization.banners![0]!.component;
const Toggle = customization.actions![0]!.component;

const THREAD = "th_1";

interface StateDto {
  enabled: boolean;
  enforcement: EnforcementLevel | null;
  effectiveEnforcement: EnforcementLevel;
  enabledAt: string | null;
  violations: Violation[];
  delegations: never[];
  nudgeCount: number;
  defaultForNewThreads: boolean;
  allowReadCommands: boolean;
  maxNudges: number;
}

function baseState(overrides: Partial<StateDto> = {}): StateDto {
  return {
    enabled: false,
    enforcement: null,
    effectiveEnforcement: "guard",
    enabledAt: null,
    violations: [],
    delegations: [],
    nudgeCount: 0,
    defaultForNewThreads: false,
    allowReadCommands: true,
    maxNudges: 3,
    ...overrides,
  };
}

/** An in-memory stand-in for the backend's RPC surface. */
function makeRpc(initial: Partial<StateDto> = {}) {
  const state = baseState(initial);
  let defaultEnabled = state.defaultForNewThreads;
  const calls: { method: string; input: unknown }[] = [];
  const handlers = {
    get_state: async () => {
      calls.push({ method: "get_state", input: null });
      return { ...state };
    },
    set_enabled: async (input: {
      threadId: string;
      enabled: boolean;
      enforcement?: EnforcementLevel | null;
    }) => {
      calls.push({ method: "set_enabled", input });
      state.enabled = input.enabled;
      state.enforcement = input.enforcement ?? null;
      state.effectiveEnforcement = input.enforcement ?? "guard";
      return { ...state };
    },
    get_default: async () => {
      calls.push({ method: "get_default", input: null });
      return { enabled: defaultEnabled };
    },
    set_default: async (input: { enabled: boolean }) => {
      calls.push({ method: "set_default", input });
      defaultEnabled = input.enabled;
      return { enabled: defaultEnabled };
    },
    clear_violations: async (input: { threadId: string }) => {
      calls.push({ method: "clear_violations", input });
      state.violations = [];
      return { ...state };
    },
  };
  return { handlers, calls, state, isDefaultEnabled: () => defaultEnabled };
}

type Rpc = ReturnType<typeof makeRpc>;

// renderSlot mounts into the shared document, so every query is scoped to the
// slot it came from; two surfaces of one composer are two slots.
const slots: RenderedSlot[] = [];

function mount(component: typeof Host, rpc: Rpc, options: Record<string, unknown>): RenderedSlot {
  const slot = renderSlot({ component }, {}, { rpc: rpc.handlers as never, ...options });
  slots.push(slot);
  return slot;
}

/** Let the components' effects and RPC promises settle inside act(). */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    fireEvent.click(element);
  });
  await flush();
}

function threadOptions() {
  return {
    composer: { scope: { kind: "thread" as const, threadId: THREAD }, text: "do the thing" },
    context: { threadId: THREAD, projectId: "proj_1" },
  };
}

function composeOptions() {
  return {
    composer: { scope: { kind: "new-thread" as const, projectId: "proj_1" }, text: "" },
  };
}

function toggleButton(slot: RenderedSlot): HTMLElement {
  return slot.container.querySelector("button[aria-pressed]") as HTMLElement;
}

function trigger(slot: RenderedSlot): HTMLElement | null {
  return within(slot.container).queryByTestId("orch-details-trigger");
}

const VIOLATION = {
  id: "row_1",
  turnId: "turn_1",
  workKind: "file-change" as const,
  detail: "changed src/server.ts itself",
  detectedAt: Date.now(),
};

function plusMenuView(scope: unknown) {
  return {
    scope,
    layout: "compact" as const,
    draft: { text: "", isEmpty: true, attachmentCount: 0 },
    run: { isRunning: false, isSubmitting: false },
  };
}

afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  cleanup();
});

describe("registration", () => {
  it("registers one composer customization for thread and new-thread scopes", () => {
    expect(app.composerCustomizations).toHaveLength(1);
    expect(customization.id).toBe("orchestrator-mode");
    expect(customization.scopes).toEqual(["thread", "new-thread"]);
    expect(customization.actions).toHaveLength(1);
    expect(customization.banners).toHaveLength(1);
    expect(customization.banners![0]!.chrome).toBe("bare");
    expect(customization.plusMenu).toHaveLength(1);
  });

  it("draws the manifest-declared glyph on every surface", async () => {
    const rpc = makeRpc({ enabled: true });
    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    expect(host.container.querySelectorAll('[data-icon="oh-my-bb/hub"]')).toHaveLength(0);
    expect(
      toggle.container.querySelectorAll('[data-icon="oh-my-bb/hub"]'),
    ).toHaveLength(1);
  });
});

describe("thread composer", () => {
  it("leaves an enabled thread's editable draft undecorated", async () => {
    const rpc = makeRpc({ enabled: true });
    const options = threadOptions();
    options.composer.text = "First line\nSecond line";
    const host = mount(Host, rpc, options);
    await flush();

    expect(host.container.textContent).toBe("");
    expect(host.container.querySelector(".orch-strip")).toBeNull();
    expect(host.inspection.composer.textEffect).toBeNull();
    expect(host.inspection.composer.textEffectCalls).toEqual([]);
    expect(host.inspection.composer.text).toBe(options.composer.text);
  });

  it("shows an off toggle without a dropdown trigger while the mode is off", async () => {
    const rpc = makeRpc();
    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    expect(host.container.textContent).toBe("");
    expect(trigger(toggle)).toBeNull();
    const button = toggleButton(toggle);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.getAttribute("aria-label")).toContain("Turn orchestrator mode on");
    expect(host.inspection.composer.textEffect).toBeNull();
  });

  it("turns the mode on from the toggle without decorating the draft", async () => {
    const rpc = makeRpc();
    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    await click(toggleButton(toggle));

    expect(rpc.calls.some((call) => call.method === "set_enabled")).toBe(true);
    expect(toggleButton(toggle).getAttribute("aria-pressed")).toBe("true");
    expect(host.inspection.composer.textEffect).toBeNull();
    expect(host.inspection.composer.textEffectCalls).toEqual([]);
    expect(host.inspection.composer.text).toBe("do the thing");
    expect(host.container.textContent).toBe("");
    expect(trigger(toggle)).not.toBeNull();
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();
  });

  it("does not submit an enclosing form when toggling orchestrator mode", async () => {
    const rpc = makeRpc();
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    const originalParent = toggle.container.parentNode;
    const form = document.createElement("form");
    const onSubmit = vi.fn();
    const handleSubmit = (event: Event) => {
      event.preventDefault();
      onSubmit(event);
    };
    form.addEventListener("submit", handleSubmit);
    document.body.appendChild(form);
    form.appendChild(toggle.container);

    try {
      const button = toggleButton(toggle);
      expect(button.getAttribute("type")).toBe("button");

      await click(button);

      expect(rpc.calls.some((call) => call.method === "set_enabled")).toBe(true);
      expect(onSubmit).not.toHaveBeenCalled();

      await click(trigger(toggle)!);
      const turnOff = within(document.body).getByRole("button", { name: "Turn off" });
      expect(turnOff.getAttribute("type")).toBe("button");
    } finally {
      form.removeEventListener("submit", handleSubmit);
      if (originalParent) {
        originalParent.appendChild(toggle.container);
      } else {
        document.body.appendChild(toggle.container);
      }
      form.remove();
    }
  });

  it("ignores a stale get_state reload that resolves after turning orchestrator mode off", async () => {
    const rpc = makeRpc({ enabled: true });
    let deferNextGetState = false;
    let resolveStaleGetState: ((value: StateDto) => void) | null = null;
    const baseGetState = rpc.handlers.get_state;
    rpc.handlers.get_state = async () => {
      if (deferNextGetState) {
        deferNextGetState = false;
        const staleSnapshot = { ...rpc.state };
        return new Promise<StateDto>((resolve) => {
          resolveStaleGetState = () => resolve(staleSnapshot);
        });
      }
      return baseGetState();
    };

    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    expect(toggleButton(toggle).getAttribute("aria-pressed")).toBe("true");

    // Start a background reload while enabled is still true.
    deferNextGetState = true;
    await act(async () => {
      await host.behavior.emitRealtime("orchestrator-state", { at: Date.now() });
    });
    expect(resolveStaleGetState).not.toBeNull();

    // User turns orchestrator mode off before the stale reload finishes.
    await click(toggleButton(toggle));
    expect(toggleButton(toggle).getAttribute("aria-pressed")).toBe("false");

    // When the stale get_state finally resolves, the UI must remain off.
    await act(async () => {
      resolveStaleGetState!(baseState({ enabled: true }));
    });
    await flush();
    expect(toggleButton(toggle).getAttribute("aria-pressed")).toBe("false");
    expect(trigger(toggle)).toBeNull();
  });

  it("renders no banner and shows the trigger only while enabled", async () => {
    const rpc = makeRpc({ enabled: true });
    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    expect(document.querySelector(".orch-strip")).toBeNull();
    expect(document.querySelector('[data-testid^="orch-strip"]')).toBeNull();
    expect(host.container.textContent).toBe("");
    const chevron = trigger(toggle)!;
    expect(chevron.getAttribute("aria-haspopup")).toBe("dialog");
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    expect(toggleButton(toggle).getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the dropdown with title, enforcement and detail, then closes on Escape", async () => {
    const rpc = makeRpc({ enabled: true, effectiveEnforcement: "block" });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    const view = within(document.body);

    await click(trigger(toggle)!);
    trigger(toggle)!.blur();
    expect(trigger(toggle)!.getAttribute("aria-expanded")).toBe("true");
    expect(view.getByText(/Orchestrator mode is on/)).toBeTruthy();
    expect(view.getByText(/· block/)).toBeTruthy();
    expect(view.getByText(/may only read, plan, ask/)).toBeTruthy();
    expect(view.queryByText(/Direct work caught/)).toBeNull();

    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(view.queryByTestId("orch-details-panel")).toBeNull();
    expect(document.activeElement).toBe(trigger(toggle));
  });

  it("closes the dropdown on an outside click", async () => {
    const rpc = makeRpc({ enabled: true });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    await click(trigger(toggle)!);
    expect(within(document.body).getByTestId("orch-details-panel")).toBeTruthy();

    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();
  });

  it("portals the panel to document.body, keeps it open, and toggles on trigger click", async () => {
    const rpc = makeRpc({ enabled: true });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    await click(trigger(toggle)!);
    await flush();
    const panel = within(document.body).getByTestId("orch-details-panel");
    expect(toggle.container.contains(panel)).toBe(false);
    expect(panel.parentElement).toBe(document.body);
    expect(panel.style.position).toBe("fixed");
    expect(trigger(toggle)!.getAttribute("aria-controls")).toBe(panel.id);

    // Still open after the opening event has fully completed.
    await flush();
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeTruthy();

    // A mousedown inside the panel does not close it.
    await act(async () => {
      fireEvent.mouseDown(panel);
    });
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeTruthy();

    // Trigger again closes it (mousedown on the trigger must not pre-close).
    await act(async () => {
      fireEvent.mouseDown(trigger(toggle)!);
    });
    await click(trigger(toggle)!);
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();

    await click(trigger(toggle)!);
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeTruthy();
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();
  });

  it("positions the panel above and right-aligned to the trigger, clamped into the viewport", async () => {
    const rpc = makeRpc({ enabled: true });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
    const originalW = window.innerWidth;
    const originalH = window.innerHeight;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 288 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
    const rectAt = (left: number, right: number) =>
      ({ left, right, top: 700, bottom: 732, width: right - left, height: 32, x: left, y: 700, toJSON: () => ({}) }) as DOMRect;
    try {
      const chevron = trigger(toggle)!;
      chevron.getBoundingClientRect = () => rectAt(582, 600);
      await click(chevron);
      let panel = within(document.body).getByTestId("orch-details-panel");
      expect(panel.style.left).toBe("312px"); // right edge 600 - width 288
      expect(panel.style.bottom).toBe("106px"); // 800 - 700 + 6

      await click(chevron);
      expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();
      chevron.getBoundingClientRect = () => rectAt(10, 40);
      await click(chevron);
      panel = within(document.body).getByTestId("orch-details-panel");
      expect(panel.style.left).toBe("8px"); // clamped to the viewport margin
      expect(panel.style.bottom).toBe("106px");
    } finally {
      if (originalWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalWidth);
      else delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalW });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalH });
    }
  });

  it("keeps the same toggle button node when the mode switches on and off", async () => {
    const rpc = makeRpc();
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    const before = toggleButton(toggle);
    await click(before);
    expect(toggleButton(toggle)).toBe(before);
    await click(trigger(toggle)!);
    await click(within(document.body).getByText("Turn off"));
    expect(toggleButton(toggle)).toBe(before);
  });

  it("turns the mode off from the dropdown without changing the draft", async () => {
    const rpc = makeRpc({ enabled: true });
    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    await click(trigger(toggle)!);
    await click(within(document.body).getByText("Turn off"));

    expect(rpc.state.enabled).toBe(false);
    expect(trigger(toggle)).toBeNull();
    expect(toggleButton(toggle).getAttribute("aria-pressed")).toBe("false");
    expect(host.inspection.composer.textEffect).toBeNull();
    expect(host.inspection.composer.textEffectCalls).toEqual([]);
    expect(host.inspection.composer.text).toBe("do the thing");
  });

  it("flags caught direct work on the trigger and lists it in the dropdown", async () => {
    const rpc = makeRpc({
      enabled: true,
      effectiveEnforcement: "block",
      violations: [VIOLATION],
    });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    const view = within(document.body);

    expect(view.getByTestId("orch-details-violation-dot")).toBeTruthy();
    expect(trigger(toggle)!.getAttribute("data-violations")).toBe("true");
    expect(view.queryByText(/changed src\/server.ts itself/)).toBeNull();

    await click(trigger(toggle)!);
    expect(view.getByText(/Direct work caught \(1 total\)/)).toBeTruthy();
    expect(view.getByText(/changed src\/server.ts itself/)).toBeTruthy();
  });

  it("shows no violation indicator when nothing was caught", async () => {
    const rpc = makeRpc({ enabled: true });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    expect(within(toggle.container).queryByTestId("orch-details-violation-dot")).toBeNull();
    expect(trigger(toggle)!.getAttribute("data-violations")).toBe("false");
  });

  it("renders a compact enforcement and violation indicator on the toggle with an aria-label", async () => {
    const rpc = makeRpc({
      enabled: true,
      effectiveEnforcement: "block",
      violations: [VIOLATION, { ...VIOLATION, id: "row_2" }],
    });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    const indicator = within(toggle.container).getByTestId("orch-compact-indicator");
    expect(indicator.getAttribute("data-enforcement")).toBe("block");
    expect(indicator.getAttribute("data-violations")).toBe("2");
    expect(indicator.getAttribute("aria-label")).toContain("block");
    expect(indicator.getAttribute("aria-label")).toContain("2 direct work caught");
    expect(indicator.textContent).toBe("2");
  });

  it("moves focus into the details dialog on open and returns it to the trigger on Escape or toggle close", async () => {
    const rpc = makeRpc({ enabled: true, effectiveEnforcement: "guard" });
    mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();

    const chevron = trigger(toggle)!;
    chevron.focus();
    expect(document.activeElement).toBe(chevron);

    // Opening moves focus into the dialog panel.
    await click(chevron);
    const panel = within(document.body).getByTestId("orch-details-panel");
    expect(panel.contains(document.activeElement)).toBe(true);

    // Closing via the trigger (toggle) returns focus to the trigger.
    await click(chevron);
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();
    expect(document.activeElement).toBe(chevron);

    // Opening again moves focus back into the panel; Escape returns it to the trigger.
    await click(chevron);
    const reopened = within(document.body).getByTestId("orch-details-panel");
    expect(reopened.contains(document.activeElement)).toBe(true);
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(within(document.body).queryByTestId("orch-details-panel")).toBeNull();
    expect(document.activeElement).toBe(chevron);
  });

  it("refetches when the backend publishes a state change", async () => {
    const rpc = makeRpc();
    const host = mount(Host, rpc, threadOptions());
    const toggle = mount(Toggle, rpc, threadOptions());
    await flush();
    const before = rpc.calls.filter((call) => call.method === "get_state").length;

    rpc.state.enabled = true;
    await act(async () => {
      await host.behavior.emitRealtime("orchestrator-state", { at: Date.now() });
    });
    await flush();

    expect(rpc.calls.filter((call) => call.method === "get_state").length).toBeGreaterThan(before);
    expect(trigger(toggle)).not.toBeNull();
  });

  it("toggles through the plus-menu row the compact layout falls back to", async () => {
    const rpc = makeRpc();
    mount(Host, rpc, threadOptions());
    await flush();

    const item = customization.plusMenu![0]!;
    expect(item.label).toBe("Orchestrator mode");
    const disabled = item.disabled as (view: unknown) => boolean;
    expect(disabled(plusMenuView({ kind: "thread", threadId: THREAD }))).toBe(false);

    await act(async () => {
      await item.run({ composer: {} as never, view: plusMenuView({ kind: "thread", threadId: THREAD }) as never });
    });
    expect(rpc.calls.some((call) => call.method === "set_enabled")).toBe(true);
  });

  it("disables the plus-menu row in a scope this plugin does not own", async () => {
    const rpc = makeRpc();
    mount(Host, rpc, threadOptions());
    await flush();
    const disabled = customization.plusMenu![0]!.disabled as (view: unknown) => boolean;
    expect(
      disabled(
        plusMenuView({
          kind: "side-chat",
          projectId: "p",
          parentThreadId: "t",
          tabId: "tab",
          childThreadId: null,
        }),
      ),
    ).toBe(true);
  });
});

describe("new-thread composer", () => {
  it("leaves the new-thread draft undecorated when the default is on", async () => {
    const rpc = makeRpc({ defaultForNewThreads: true });
    const options = composeOptions();
    options.composer.text = "Start a new task";
    const host = mount(Host, rpc, options);
    const toggle = mount(Toggle, rpc, options);
    await flush();

    expect(host.container.textContent).toBe("");
    await click(trigger(toggle)!);
    expect(within(document.body).getByText(/New threads start as orchestrators/)).toBeTruthy();
    expect(within(document.body).getByText(/will delegate every unit of work/)).toBeTruthy();
    expect(within(document.body).queryByText(/Direct work caught/)).toBeNull();
    expect(host.inspection.composer.textEffect).toBeNull();
    expect(host.inspection.composer.textEffectCalls).toEqual([]);
    expect(host.inspection.composer.text).toBe(options.composer.text);
  });

  it("toggles the plugin-wide default instead of a thread", async () => {
    const rpc = makeRpc();
    const host = mount(Host, rpc, composeOptions());
    const toggle = mount(Toggle, rpc, composeOptions());
    await flush();

    expect(toggleButton(toggle).getAttribute("aria-label")).toContain("Start new threads");
    await click(toggleButton(toggle));

    expect(host.container.textContent).toBe("");
    expect(trigger(toggle)).not.toBeNull();
    expect(rpc.calls.some((call) => call.method === "set_default")).toBe(true);
    expect(rpc.calls.some((call) => call.method === "set_enabled")).toBe(false);
    expect(rpc.isDefaultEnabled()).toBe(true);
    expect(host.inspection.composer.textEffect).toBeNull();
    expect(host.inspection.composer.textEffectCalls).toEqual([]);
    expect(host.inspection.composer.text).toBe("");
  });

  it("turns the default off from the dropdown", async () => {
    const rpc = makeRpc({ defaultForNewThreads: true });
    mount(Host, rpc, composeOptions());
    const toggle = mount(Toggle, rpc, composeOptions());
    await flush();

    await click(trigger(toggle)!);
    await click(within(document.body).getByText("Turn off"));

    const call = rpc.calls.filter((entry) => entry.method === "set_default").at(-1);
    expect(call?.input).toEqual({ enabled: false });
    expect(rpc.calls.some((entry) => entry.method === "set_enabled")).toBe(false);
  });

  it("renders nothing in the root compose screen while the default is off", async () => {
    const rpc = makeRpc();
    const host = mount(Host, rpc, composeOptions());
    await flush();
    expect(host.container.textContent).toBe("");
  });
});

describe("the settings section", () => {
  /** The section's own RPC surface: the settings of one scope, the worker configuration and the rules append. */
  function makeSettingsRpc(initial: WorkerConfig = {}) {
    let worker: WorkerConfig = initial;
    let extra = "";
    let newThreads = false;
    /** The global record the server would resolve every scope over. */
    const globals: Record<string, unknown> = {
      enforcement: "guard",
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
    const projectWorker: Record<string, WorkerConfig> = {};
    const projectRules: Record<string, string> = {};
    const projectSettings: Record<string, Record<string, unknown>> = {};
    /** One scope's settings as the server returns them. */
    const scopeView = (projectId: string | null) => ({
      values: projectId === null ? globals : { ...globals, ...(projectSettings[projectId] ?? {}) },
      global: globals,
      overridden: projectId === null ? [] : Object.keys(projectSettings[projectId] ?? {}),
    });
    const effectiveProjectWorker = (projectId: string): WorkerConfig => {
      const override = projectWorker[projectId];
      if (override === undefined) return worker;
      const exec = { ...executionFields(worker), ...executionFields(override) };
      const baseFallbacks = normalizeFallbacks(worker, false);
      let effectiveFallbacks: WorkerExecution[];
      if (override.fallbacks !== undefined) {
        const overrideList = normalizeFallbacks(override, false);
        effectiveFallbacks = overrideList.length > 0 ? overrideList : baseFallbacks;
      } else if (isNonEmptyExecution(override.fallback)) {
        const cleaned = executionFields(override.fallback);
        if (cleaned.providerId !== undefined && cleaned.model !== undefined) {
          effectiveFallbacks = [cleaned];
        } else {
          const merged = { ...executionFields(worker.fallback ?? {}), ...cleaned };
          effectiveFallbacks = isNonEmptyExecution(merged) ? [merged] : [];
        }
      } else {
        effectiveFallbacks = baseFallbacks;
      }
      const fallbackFields = canonicalFallbackFields(effectiveFallbacks);
      const effectiveRotation = override.modelRotation ?? worker.modelRotation;
      const presets = { ...(worker.presets ?? {}), ...(override.presets ?? {}) };
      return {
        ...exec,
        ...fallbackFields,
        ...(effectiveRotation === undefined ? {} : { modelRotation: effectiveRotation }),
        ...(Object.keys(presets).length === 0 ? {} : { presets }),
      };
    };
    const projectWorkerView = (projectId: string) => ({
      own: projectWorker[projectId] ?? {},
      effective: effectiveProjectWorker(projectId),
    });
    const calls: { method: string; input: unknown }[] = [];
    const handlers = {
      get_default: async () => {
        calls.push({ method: "get_default", input: null });
        return { enabled: newThreads };
      },
      set_default: async (input: { enabled: boolean }) => {
        calls.push({ method: "set_default", input });
        newThreads = input.enabled;
        return { enabled: newThreads };
      },
      get_worker_execution: async () => {
        calls.push({ method: "get_worker_execution", input: null });
        return worker;
      },
      set_worker_execution: async (next: WorkerConfig | null) => {
        calls.push({ method: "set_worker_execution", input: next });
        // Match server.ts: omitting `presets` keeps stored presets, while an
        // explicit `presets` object (including `{}`) replaces them.
        const presets = next === null ? worker.presets : (next.presets ?? worker.presets);
        const { presets: _ignored, ...rest } = next ?? {};
        worker = {
          ...rest,
          ...(presets !== undefined && Object.keys(presets).length > 0 ? { presets } : {}),
        };
        return worker;
      },
      get_contract: async () => {
        calls.push({ method: "get_contract", input: { threadId: null } });
        return { text: "contract text", extra, limit: 370 };
      },
      set_contract: async (input: { extra: string }) => {
        calls.push({ method: "set_contract", input });
        extra = input.extra;
        return { text: "contract text", extra, limit: 370 };
      },
      get_project_worker: async (input: { projectId: string }) => {
        calls.push({ method: "get_project_worker", input });
        return projectWorkerView(input.projectId);
      },
      set_project_worker: async (input: { projectId: string; config: WorkerConfig | null }) => {
        calls.push({ method: "set_project_worker", input });
        if (input.config === null || Object.keys(input.config).length === 0) {
          delete projectWorker[input.projectId];
        } else {
          projectWorker[input.projectId] = input.config;
        }
        return projectWorkerView(input.projectId);
      },
      get_project_rules: async (input: { projectId: string }) => {
        calls.push({ method: "get_project_rules", input });
        return { text: "contract text", extra: projectRules[input.projectId] ?? "", limit: 370 };
      },
      set_project_rules: async (input: { projectId: string; extra: string }) => {
        calls.push({ method: "set_project_rules", input });
        projectRules[input.projectId] = input.extra;
        return { text: "contract text", extra: input.extra, limit: 370 };
      },
      get_scope_settings: async (input: { projectId: string | null }) => {
        calls.push({ method: "get_scope_settings", input });
        return scopeView(input.projectId);
      },
      set_scope_setting: async (input: { projectId: string | null; key: string; value: unknown }) => {
        calls.push({ method: "set_scope_setting", input });
        if (input.projectId === null) {
          globals[input.key] = input.value;
        } else {
          const current = { ...(projectSettings[input.projectId] ?? {}) };
          if (input.value === null) delete current[input.key];
          else current[input.key] = input.value;
          projectSettings[input.projectId] = current;
        }
        return scopeView(input.projectId);
      },
    };
    return {
      handlers,
      calls,
      /** The inputs one method was called with, in order. */
      inputsOf: (method: string) => calls.filter((call) => call.method === method).map((call) => call.input),
      worker: () => worker,
      projectWorker,
      projectRules,
      projectSettings,
    };
  }

  type MockProvider = {
    id: string;
    name: string;
    available: boolean;
    capabilities?: {
      permissionModes?: ("auto" | "accept-edits" | "full")[];
    };
  };

  /** A catalog stand-in: one available provider with full capability metadata, one default model. */
  function makeSettingsSdk(
    permissionCeiling: "auto" | "accept-edits" | "full" = "accept-edits",
    providers: MockProvider[] = [
      {
        id: "command-code",
        name: "Command Code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
    ],
    modelsByProvider?: Record<
      string,
      { id: string; name: string; isDefault: boolean; defaultReasoningEffort: string }[]
    >,
  ) {
    return {
      projects: {
        list: async () => [
          { id: "proj_alpha", name: "Alpha" },
          { id: "proj_beta", name: "Beta" },
        ],
      },
      providers: {
        models: async (input?: { providerId?: string }) =>
          input?.providerId === undefined
            ? { providers, permissionCeiling }
            : {
                models: modelsByProvider?.[input.providerId] ?? [
                  { id: "model-a", name: "Model A", isDefault: true, defaultReasoningEffort: "high" },
                ],
              },
      },
    };
  }

  const section = app.settingsSections[0]!;

  function mountSettings(
    rpc: ReturnType<typeof makeSettingsRpc>,
    sdk: ReturnType<typeof makeSettingsSdk> = makeSettingsSdk(),
  ) {
    const slot = renderSlot({ component: section.component }, {}, {
      rpc: rpc.handlers as never,
      sdk: sdk as never,
    });
    slots.push(slot);
    return slot;
  }

  const lastWrite = (rpc: ReturnType<typeof makeSettingsRpc>) =>
    [...rpc.calls].reverse().find((call) => call.method === "set_worker_execution")?.input as WorkerConfig | undefined;

  it("writes a seeded execution on Custom and clears it on Inherit", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    await click(within(slot.container).getByRole("button", { name: "Custom" }));
    expect(lastWrite(rpc)).toMatchObject({ providerId: "command-code", model: "model-a", reasoningLevel: "high" });

    await click(within(slot.container).getByRole("button", { name: "Inherit" }));
    expect(lastWrite(rpc)).toEqual({});
  });

  it("keeps stored presets when Inherit clears the execution", async () => {
    const presets = { build: { providerId: "command-code", model: "model-a" } };
    const rpc = makeSettingsRpc({ providerId: "command-code", model: "model-a", presets });
    const slot = mountSettings(rpc);
    await flush();

    await click(within(slot.container).getByRole("button", { name: "Inherit" }));
    expect(lastWrite(rpc)).toEqual({ presets });
  });

  it("sets a retry target on Retry and drops it on Report", async () => {
    const rpc = makeSettingsRpc({ providerId: "command-code", model: "model-a" });
    const slot = mountSettings(rpc);
    await flush();

    await click(within(slot.container).getByRole("button", { name: "Retry" }));
    expect(lastWrite(rpc)).toMatchObject({ fallback: { providerId: "command-code", model: "model-a" } });

    await click(within(slot.container).getByRole("button", { name: "Report" }));
    expect(lastWrite(rpc)).toEqual({ providerId: "command-code", model: "model-a" });
  });

  it("shows a partial preset as repairable instead of Unsupported", async () => {
    const rpc = makeSettingsRpc({ providerId: "command-code", model: "model-a", presets: { research: { reasoningLevel: "high" } } });
    const slot = mountSettings(rpc);
    await flush();

    // Scoped to the Research row: the provider pickers elsewhere on the page render the
    // SDK's own "Unsupported" for a model their catalog does not list, which is not this.
    const researchRow = within(slot.container).getByText("Research").closest("div")!;
    expect(researchRow.textContent).not.toContain("Unsupported");
    expect(researchRow.textContent).toContain("Saved without a provider and model");

    // The Set button repairs it into a complete preset, which is what fills the row.
    const setButtons = within(slot.container).getAllByRole("button", { name: "Set" });
    await click(setButtons[2]!);
    expect(lastWrite(rpc)).toMatchObject({ presets: { research: { providerId: "command-code", model: "model-a" } } });
  });

  it("writes the project rules through", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    const textarea = within(slot.container).getByRole("textbox");
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "Never touch files under generated/." } });
    });
    await click(within(slot.container).getByRole("button", { name: "Save rules" }));
    expect(rpc.calls.filter((call) => call.method === "set_contract").at(-1)?.input).toEqual({
      extra: "Never touch files under generated/.",
    });
  });
  it("writes the global record from the rows while Global is selected", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    // Global scope offers no Inherit: the record has nothing above it to fall back to.
    const enforcement = within(slot.container).getByLabelText("Enforcement") as HTMLSelectElement;
    expect(Array.from(enforcement.options, (option) => option.textContent)).toEqual([
      "instruct",
      "guard",
      "block",
    ]);
    await act(async () => {
      fireEvent.change(enforcement, { target: { value: "block" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: null,
      key: "enforcement",
      value: "block",
    });
    expect((within(slot.container).getByLabelText("Enforcement") as HTMLSelectElement).value).toBe("block");

    // The contract level is one row with three levels, and writes its own key.
    const shape = within(slot.container).getByLabelText("What the orchestrator is told") as HTMLSelectElement;
    expect(Array.from(shape.options, (option) => option.textContent)).toEqual([
      "standard",
      "review-heavy",
      "delegate-only",
    ]);
    await act(async () => {
      fireEvent.change(shape, { target: { value: "delegate-only" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: null,
      key: "contractPreset",
      value: "delegate-only",
    });
  });

  it("writes the worker model policy from the scope editor", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);
    const policy = query.getByLabelText("Per-unit model overrides") as HTMLSelectElement;
    // Pinned first, because it is the value a scope that never opened the row keeps.
    expect(Array.from(policy.options, (option) => option.textContent)).toEqual([
      "pinned",
      "flexible",
    ]);
    await act(async () => {
      fireEvent.change(policy, { target: { value: "flexible" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: null,
      key: "workerModelPolicy",
      value: "flexible",
    });
  });

  it("writes the orchestrator and worker subagent policies from the scope editor", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Read-only first, and none last: the value a scope that never opened the row
    // keeps is the one the row shows when it opens.
    const orchestrator = query.getByLabelText("Orchestrator subagents") as HTMLSelectElement;
    expect(Array.from(orchestrator.options, (option) => option.textContent)).toEqual([
      "read-only",
      "all",
      "none",
    ]);
    await act(async () => {
      fireEvent.change(orchestrator, { target: { value: "none" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: null,
      key: "orchestratorSubagents",
      value: "none",
    });

    // The worker policy keeps its own key, one row further down.
    const worker = query.getByLabelText("Worker subagents") as HTMLSelectElement;
    expect(Array.from(worker.options, (option) => option.textContent)).toEqual([
      "blocked",
      "allowed",
    ]);
    await act(async () => {
      fireEvent.change(worker, { target: { value: "allowed" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: null,
      key: "workerSubagents",
      value: "allowed",
    });
  });

  it("lets a project override queued child messages and inherit the global policy again", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);
    expect((query.getByLabelText("Child messages") as HTMLSelectElement).value).toBe("queued");
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();
    expect(query.getByRole("option", { name: "Inherit (queued until turn ends)" })).toBeTruthy();
    await act(async () => {
      fireEvent.change(query.getByLabelText("Child messages"), { target: { value: "immediate" } });
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting").at(-1)).toEqual({
      projectId: "proj_alpha", key: "childMessageDelivery", value: "immediate",
    });
    await act(async () => {
      fireEvent.change(query.getByLabelText("Child messages"), { target: { value: "" } });
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting").at(-1)).toEqual({
      projectId: "proj_alpha", key: "childMessageDelivery", value: null,
    });
  });

  it("keeps the new-thread default global, and out of a project's scope", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    await click(within(slot.container).getByRole("button", { name: "On" }));
    expect(rpc.calls.filter((call) => call.method === "set_default").at(-1)?.input).toEqual({ enabled: true });

    // A project has no such setting: it is a composer default, not thread behaviour.
    const selector = within(slot.container).getByLabelText("Scope") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(selector, { target: { value: "proj_alpha" } });
    });
    await flush();
    expect(within(slot.container).queryByText("Start new threads as orchestrators")).toBeNull();
  });

  it("scopes the section to a project, and writes the override there", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    // Global by default: the project RPCs are untouched.
    expect(rpc.calls.some((call) => call.method === "get_project_worker")).toBe(false);
    const selector = within(slot.container).getByLabelText("Scope") as HTMLSelectElement;
    expect(Array.from(selector.options, (option) => option.textContent)).toEqual(["Global", "Alpha", "Beta"]);

    await act(async () => {
      fireEvent.change(selector, { target: { value: "proj_alpha" } });
    });
    await flush();
    expect(rpc.inputsOf("get_project_worker")).toContainEqual({ projectId: "proj_alpha" });

    // A settings row writes one field for the project, and Inherit clears it again.
    const enforcement = within(slot.container).getByLabelText("Enforcement") as HTMLSelectElement;
    expect(Array.from(enforcement.options, (option) => option.textContent)).toEqual([
      "Inherit (guard)",
      "instruct",
      "block",
    ]);
    await act(async () => {
      fireEvent.change(enforcement, { target: { value: "block" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: "proj_alpha",
      key: "enforcement",
      value: "block",
    });

    // The select's first option is the inherit affordance for an enum row.
    await act(async () => {
      fireEvent.change(within(slot.container).getByLabelText("Enforcement"), { target: { value: "" } });
    });
    await flush();
    expect(rpc.calls.filter((call) => call.method === "set_scope_setting").at(-1)?.input).toEqual({
      projectId: "proj_alpha",
      key: "enforcement",
      value: null,
    });
  });

  it("clears a project's worker execution when Inherit is pressed in project scope", async () => {
    const rpc = makeSettingsRpc({ providerId: "command-code", model: "model-a" });
    const slot = mountSettings(rpc);
    await flush();
    const selector = within(slot.container).getByLabelText("Scope") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(selector, { target: { value: "proj_beta" } });
    });
    await flush();

    // Custom stores a project execution; Inherit then hands it back to the global one.
    await click(within(slot.container).getByRole("button", { name: "Custom" }));
    expect(rpc.calls.filter((call) => call.method === "set_project_worker").at(-1)?.input).toMatchObject({
      projectId: "proj_beta",
    });
    await click(within(slot.container).getByRole("button", { name: "Inherit" }));
    expect(rpc.calls.filter((call) => call.method === "set_project_worker").at(-1)?.input).toEqual({
      projectId: "proj_beta",
      config: null,
    });
  });

  it("keeps focus while typing multi-digit numbers, ignores clearing, and commits on blur or Enter", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    const input = within(slot.container).getByLabelText("Reminders per thread") as HTMLInputElement;
    input.focus();
    expect(document.activeElement).toBe(input);

    // Multi-digit typing updates only the local draft without saving or dropping focus.
    await act(async () => {
      fireEvent.change(input, { target: { value: "1" } });
    });
    expect(rpc.inputsOf("set_scope_setting")).toHaveLength(0);
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);

    await act(async () => {
      fireEvent.change(input, { target: { value: "12" } });
    });
    expect(rpc.inputsOf("set_scope_setting")).toHaveLength(0);
    expect(input.value).toBe("12");
    expect(document.activeElement).toBe(input);

    // Clearing the field does not save 0; blurring reverts to the stored value (3).
    await act(async () => {
      fireEvent.change(input, { target: { value: "" } });
    });
    expect(rpc.inputsOf("set_scope_setting")).toHaveLength(0);
    await act(async () => {
      fireEvent.blur(input);
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting")).toHaveLength(0);
    expect(input.value).toBe("3");

    // Out-of-bounds values (> 1000 or negative) are ignored and revert on blur.
    input.focus();
    await act(async () => {
      fireEvent.change(input, { target: { value: "1001" } });
      fireEvent.blur(input);
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting")).toHaveLength(0);
    expect(input.value).toBe("3");

    // Valid multi-digit entry saves on blur.
    input.focus();
    await act(async () => {
      fireEvent.change(input, { target: { value: "15" } });
      fireEvent.blur(input);
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting").at(-1)).toEqual({
      projectId: null,
      key: "maxNudges",
      value: 15,
    });
    expect(input.value).toBe("15");

    // Pressing Enter commits while keeping the input enabled and focused.
    input.focus();
    await act(async () => {
      fireEvent.change(input, { target: { value: "25" } });
      fireEvent.keyDown(input, { key: "Enter" });
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting").at(-1)).toEqual({
      projectId: null,
      key: "maxNudges",
      value: 25,
    });
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);

    // Explicitly typing 0 and blurring still saves 0 (only clearing/empty is ignored).
    await act(async () => {
      fireEvent.change(input, { target: { value: "0" } });
      fireEvent.blur(input);
    });
    await flush();
    expect(rpc.inputsOf("set_scope_setting").at(-1)).toEqual({
      projectId: null,
      key: "maxNudges",
      value: 0,
    });
  });

  it("shows inherited global worker values in project scope and saves only the project's own overrides", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      permissionMode: "full",
      fallback: { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
      presets: {
        build: { providerId: "command-code", model: "model-a", permissionMode: "full" },
      },
    });
    const slot = mountSettings(rpc);
    await flush();

    const query = within(slot.container);
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Effective global values render with an inherited marker.
    expect(query.getByTestId("worker-execution-inherited").textContent).toContain("Inherited");
    expect(query.getByTestId("worker-fallback-inherited").textContent).toContain("Inherited");
    expect(query.getByTestId("worker-preset-build-inherited").textContent).toContain("Inherited");

    // Setting only the Review preset in project scope must NOT copy global execution, fallback, or Build preset.
    const setButtons = query.getAllByRole("button", { name: "Set" });
    await click(setButtons[1]!);
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        presets: {
          review: {
            providerId: "command-code",
            model: "model-a",
            reasoningLevel: "high",
            permissionMode: "accept-edits",
          },
        },
      },
    });
    // Inherited markers remain for global execution, fallback, and Build preset.
    expect(query.getByTestId("worker-execution-inherited")).toBeTruthy();
    expect(query.getByTestId("worker-fallback-inherited")).toBeTruthy();
    expect(query.getByTestId("worker-preset-build-inherited")).toBeTruthy();

    // Clearing the Review preset with Default removes the project override completely.
    const defaultButtons = query.getAllByRole("button", { name: "Default" });
    await click(defaultButtons[1]!);
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: null,
    });
  });

  it("ignores stale scope load responses and resets unsaved drafts when switching scope", async () => {
    const rpc = makeSettingsRpc();
    rpc.projectRules.proj_alpha = "Alpha rules";
    rpc.projectRules.proj_beta = "Beta rules";
    rpc.projectSettings.proj_alpha = { enforcement: "instruct" };
    rpc.projectSettings.proj_beta = { enforcement: "block" };

    // Hold proj_alpha's get_scope_settings response so it resolves AFTER proj_beta's.
    let resolveAlpha!: () => void;
    const origGetSettings = rpc.handlers.get_scope_settings;
    rpc.handlers.get_scope_settings = async (input) => {
      if (input.projectId === "proj_alpha") {
        await new Promise<void>((resolve) => {
          resolveAlpha = resolve;
        });
      }
      return origGetSettings(input);
    };

    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Type an unsaved rules draft and an uncommitted number draft in Global scope.
    const textarea = query.getByRole("textbox") as HTMLTextAreaElement;
    const nudges = query.getByLabelText("Reminders per thread") as HTMLInputElement;
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "Unsaved global rule" } });
      fireEvent.change(nudges, { target: { value: "42" } });
    });
    expect(textarea.value).toBe("Unsaved global rule");
    expect(nudges.value).toBe("42");

    // Switch to Alpha (whose load is slow), then immediately switch to Beta before Alpha resolves.
    const scopeSelect = query.getByLabelText("Scope") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(scopeSelect, { target: { value: "proj_alpha" } });
    });
    await act(async () => {
      fireEvent.change(scopeSelect, { target: { value: "proj_beta" } });
    });
    await flush();

    // Beta's data is displayed and the unsaved Global drafts were cleared (not carried into Beta).
    expect((query.getByLabelText("Enforcement") as HTMLSelectElement).value).toBe("block");
    expect(textarea.value).toBe("Beta rules");
    expect(nudges.value).toBe("3");
    expect((query.getByRole("button", { name: "Save rules" }) as HTMLButtonElement).disabled).toBe(true);

    // Now let stale Alpha load finish — it must NOT overwrite Beta's data.
    await act(async () => {
      resolveAlpha();
    });
    await flush();
    expect((query.getByLabelText("Enforcement") as HTMLSelectElement).value).toBe("block");
    expect(textarea.value).toBe("Beta rules");
  });

  it("defaults new Review and Research presets to accept-edits while Build keeps the ceiling, and shows Inherit for unset permissions", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      fallback: { providerId: "command-code", model: "model-a" },
    });
    const slot = mountSettings(rpc, makeSettingsSdk("full"));
    await flush();
    const query = within(slot.container);

    // Unset permission modes on execution and fallback display "Inherit", not "full".
    const inheritedSelects = query.getAllByLabelText("Permission mode") as HTMLSelectElement[];
    expect(inheritedSelects.length).toBeGreaterThanOrEqual(2);
    for (const select of inheritedSelects) {
      expect(select.value).toBe("");
      expect(select.options[0]?.textContent).toBe("Inherit");
    }

    // Setting Build uses the machine ceiling ("full"); Review and Research default to "accept-edits".
    const setButtons = query.getAllByRole("button", { name: "Set" });
    await click(setButtons[0]!);
    expect(lastWrite(rpc)?.presets?.build?.permissionMode).toBe("full");

    await click(setButtons[1]!);
    expect(lastWrite(rpc)?.presets?.review?.permissionMode).toBe("accept-edits");

    await click(setButtons[2]!);
    expect(lastWrite(rpc)?.presets?.research?.permissionMode).toBe("accept-edits");
  });

  it("marks a preset's unset permission as inheriting the execution permission and saves an explicit selection", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      permissionMode: "accept-edits",
      presets: {
        review: { providerId: "command-code", model: "model-a" },
      },
    });
    const slot = mountSettings(rpc, makeSettingsSdk("full"));
    await flush();
    const query = within(slot.container);

    const reviewRow = query.getByText("Review").closest("div")!;
    const reviewPerm = within(reviewRow).getByLabelText("Permission mode") as HTMLSelectElement;
    expect(reviewPerm.value).toBe("");
    expect(reviewPerm.options[0]?.textContent).toBe("Inherit (accept-edits)");

    await act(async () => {
      fireEvent.change(reviewPerm, { target: { value: "auto" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review?.permissionMode).toBe("auto");
  });

  it("never defaults Review/Research to accept-edits on a full-only provider and filters permission select options", async () => {
    const piSdk = makeSettingsSdk("accept-edits", [
      {
        id: "pi",
        name: "Pi",
        available: true,
        capabilities: { permissionModes: ["full"] },
      },
    ]);
    const rpc = makeSettingsRpc({
      providerId: "pi",
      model: "model-a",
      permissionMode: "full",
      fallback: { providerId: "pi", model: "model-a" },
    });
    const slot = mountSettings(rpc, piSdk);
    await flush();
    const query = within(slot.container);

    // Every rendered permission select offers only Inherit and full (never accept-edits or auto).
    const selects = query.getAllByLabelText("Permission mode") as HTMLSelectElement[];
    expect(selects.length).toBe(2);
    for (const select of selects) {
      expect(Array.from(select.options, (option) => option.value)).toEqual(["", "full"]);
    }

    // Seeding Build, Review, and Research on pi gives full (never accept-edits).
    const setButtons = query.getAllByRole("button", { name: "Set" });
    await click(setButtons[0]!);
    expect(lastWrite(rpc)?.presets?.build?.permissionMode).toBe("full");

    await click(setButtons[1]!);
    expect(lastWrite(rpc)?.presets?.review?.permissionMode).toBe("full");

    await click(setButtons[2]!);
    expect(lastWrite(rpc)?.presets?.research?.permissionMode).toBe("full");

    // Review preset's permission select also offers only Inherit and full, and switching to Inherit clears permissionMode.
    const reviewRow = query.getByText("Review").closest("div")!;
    const reviewPerm = within(reviewRow).getByLabelText("Permission mode") as HTMLSelectElement;
    expect(Array.from(reviewPerm.options, (option) => option.value)).toEqual(["", "full"]);
    await act(async () => {
      fireEvent.change(reviewPerm, { target: { value: "" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review?.permissionMode).toBeUndefined();
  });

  it("picks least-privileged supported mode (auto before full) and leaves permission unset when capabilities are unknown", async () => {
    const autoFullSdk = makeSettingsSdk("full", [
      {
        id: "auto-provider",
        name: "Auto Provider",
        available: true,
        capabilities: { permissionModes: ["full", "auto"] },
      },
    ]);
    const rpcAuto = makeSettingsRpc();
    const slotAuto = mountSettings(rpcAuto, autoFullSdk);
    await flush();
    const setButtonsAuto = within(slotAuto.container).getAllByRole("button", { name: "Set" });
    await click(setButtonsAuto[1]!);
    expect(lastWrite(rpcAuto)?.presets?.review?.permissionMode).toBe("auto");

    const unknownSdk = makeSettingsSdk("full", [
      {
        id: "mystery",
        name: "Mystery",
        available: true,
      },
    ]);
    const rpcUnknown = makeSettingsRpc();
    const slotUnknown = mountSettings(rpcUnknown, unknownSdk);
    await flush();
    const setButtonsUnknown = within(slotUnknown.container).getAllByRole("button", { name: "Set" });
    await click(setButtonsUnknown[1]!);
    expect(lastWrite(rpcUnknown)?.presets?.review).toEqual({
      providerId: "mystery",
      model: "model-a",
      reasoningLevel: "high",
    });
    expect("permissionMode" in (lastWrite(rpcUnknown)?.presets?.review ?? {})).toBe(false);
  });

  it("warns when a stored permission mode is unsupported by the selected provider", async () => {
    const piSdk = makeSettingsSdk("full", [
      {
        id: "pi",
        name: "Pi",
        available: true,
        capabilities: { permissionModes: ["full"] },
      },
    ]);
    const rpc = makeSettingsRpc({
      providerId: "pi",
      model: "model-a",
      permissionMode: "full",
      presets: {
        review: { providerId: "pi", model: "model-a", permissionMode: "accept-edits" },
      },
    });
    const slot = mountSettings(rpc, piSdk);
    await flush();
    const query = within(slot.container);

    const reviewRow = query.getByText("Review").closest("div")!;
    const reviewPerm = within(reviewRow).getByLabelText("Permission mode") as HTMLSelectElement;
    expect(reviewPerm.value).toBe("accept-edits");
    const warning = within(reviewRow).getByTestId("permission-unsupported-warning");
    expect(warning.textContent).toContain("not supported by pi; delegations will fail");

    // Switching to the supported mode clears the warning.
    await act(async () => {
      fireEvent.change(reviewPerm, { target: { value: "full" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review?.permissionMode).toBe("full");
    expect(within(reviewRow).queryByTestId("permission-unsupported-warning")).toBeNull();
  });

  it("clamps or clears an unsupported permission when the provider or model changes", async () => {
    const multiSdk = makeSettingsSdk("full", [
      {
        id: "command-code",
        name: "Command Code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "pi",
        name: "Pi",
        available: true,
        capabilities: { permissionModes: ["full"] },
      },
      {
        id: "unknown-caps",
        name: "Unknown Caps",
        available: true,
      },
    ]);
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      permissionMode: "accept-edits",
      presets: {
        review: { providerId: "pi", model: "model-a", permissionMode: "accept-edits" },
      },
    });
    const slot = mountSettings(rpc, multiSdk);
    await flush();
    const query = within(slot.container);

    // 1. Changing execution provider from command-code (accept-edits) to pi (only full) clamps permissionMode to full.
    const pickers = query.getAllByTestId("bb-provider-model-picker");
    const execPicker = pickers[0]!;
    await act(async () => {
      fireEvent.change(within(execPicker).getByLabelText("Provider ID"), { target: { value: "pi" } });
    });
    await click(within(execPicker).getByRole("button", { name: "Apply execution selection" }));
    expect(lastWrite(rpc)?.providerId).toBe("pi");
    expect(lastWrite(rpc)?.permissionMode).toBe("full");

    // 2. Changing only the model on a preset whose stored permission is unsupported on pi clamps it to full.
    const reviewRow = query.getByText("Review").closest("div")!;
    const reviewPicker = within(reviewRow).getByTestId("bb-provider-model-picker");
    await act(async () => {
      fireEvent.change(within(reviewPicker).getByLabelText("Model"), { target: { value: "model-b" } });
    });
    await click(within(reviewPicker).getByRole("button", { name: "Apply execution selection" }));
    expect(lastWrite(rpc)?.presets?.review?.model).toBe("model-b");
    expect(lastWrite(rpc)?.presets?.review?.permissionMode).toBe("full");

    // 3. Switching execution provider to one with unknown capabilities clears permissionMode to Inherit.
    await act(async () => {
      fireEvent.change(within(execPicker).getByLabelText("Provider ID"), {
        target: { value: "unknown-caps" },
      });
    });
    await click(within(execPicker).getByRole("button", { name: "Apply execution selection" }));
    expect(lastWrite(rpc)?.providerId).toBe("unknown-caps");
    expect(lastWrite(rpc)?.permissionMode).toBeUndefined();
  });

  it("sends explicit presets: {} in global scope when Default removes the last preset", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      presets: {
        review: { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    const reviewRow = query.getByText("Review").closest("div")!;
    const defaultBtn = within(reviewRow).getByRole("button", { name: "Default" });
    expect(defaultBtn.getAttribute("aria-pressed")).toBe("false");

    await click(defaultBtn);

    expect(lastWrite(rpc)).toEqual({
      providerId: "command-code",
      model: "model-a",
      presets: {},
    });
    expect(rpc.worker()).toEqual({
      providerId: "command-code",
      model: "model-a",
    });
    expect(defaultBtn.getAttribute("aria-pressed")).toBe("true");
    expect(reviewRow.textContent).toContain("for units that only inspect work");
  });

  it("describes separate violation and review counters in the Reminders per thread help text", async () => {
    const rpc = makeSettingsRpc();
    const slot = mountSettings(rpc);
    await flush();

    const text = slot.container.textContent ?? "";
    expect(text).not.toContain("One budget covers both gates");
    expect(text).toContain("separate counters for violations");
    expect(text).toContain("reviews");
  });

  it("shows the worker fallback as inherited when a preset has no fallback, or None when no worker fallback is set", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      fallback: { providerId: "pi", model: "fallback-model" },
      presets: {
        review: { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    expect(
      within(reviewFallbackGroup).getByTestId("worker-preset-review-fallback-inherited").textContent,
    ).toContain("pi / fallback-model");

    // Removing the worker-level fallback updates the inherited display to None.
    await click(query.getByRole("button", { name: "Report" }));
    expect(
      within(reviewFallbackGroup).getByTestId("worker-preset-review-fallback-inherited").textContent,
    ).toContain("None");
  });

  it("saves a preset fallback in own only in project scope without copying global settings", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-exec",
      permissionMode: "full",
      fallback: { providerId: "command-code", model: "global-fb" },
      presets: {
        build: { providerId: "command-code", model: "global-build", permissionMode: "full" },
      },
    });
    rpc.projectWorker.proj_alpha = {
      presets: {
        review: { providerId: "command-code", model: "review-a", permissionMode: "accept-edits" },
      },
    };
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Without a preset fallback, Review shows the inherited global worker fallback.
    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    expect(
      within(reviewFallbackGroup).getByTestId("worker-preset-review-fallback-inherited").textContent,
    ).toContain("command-code / global-fb");

    // Setting Review's fallback saves presets.review.fallback in own only.
    await click(within(reviewFallbackGroup).getByRole("button", { name: "Set fallback for review" }));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        presets: {
          review: {
            providerId: "command-code",
            model: "review-a",
            permissionMode: "accept-edits",
            fallback: {
              providerId: "command-code",
              model: "model-a",
              permissionMode: "accept-edits",
            },
          },
        },
      },
    });
    // Inherited global execution, worker fallback, and Build preset remain untouched.
    expect(query.getByTestId("worker-execution-inherited")).toBeTruthy();
    expect(query.getByTestId("worker-fallback-inherited")).toBeTruthy();
    expect(query.getByTestId("worker-preset-build-inherited")).toBeTruthy();
  });

  it("clears only the preset fallback while keeping preset execution, other presets, worker fallback, and top-level execution, and removes it when the preset is removed", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      permissionMode: "full",
      fallback: { providerId: "command-code", model: "worker-fb", permissionMode: "auto" },
      presets: {
        build: { providerId: "command-code", model: "build-model", permissionMode: "full" },
        review: {
          providerId: "command-code",
          model: "review-model",
          permissionMode: "accept-edits",
          fallback: { providerId: "pi", model: "review-fb", permissionMode: "full" },
        },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Clearing Review's fallback removes only presets.review.fallback.
    await click(query.getByRole("button", { name: "Clear fallback for review" }));
    expect(lastWrite(rpc)).toEqual({
      providerId: "command-code",
      model: "top-model",
      permissionMode: "full",
      fallback: { providerId: "command-code", model: "worker-fb", permissionMode: "auto" },
      presets: {
        build: { providerId: "command-code", model: "build-model", permissionMode: "full" },
        review: {
          providerId: "command-code",
          model: "review-model",
          permissionMode: "accept-edits",
        },
      },
    });
    expect(
      query.getByTestId("worker-preset-review-fallback-inherited").textContent,
    ).toContain("command-code / worker-fb");

    // Re-setting Review's fallback and then removing Review via Default drops both the preset and its fallback.
    await click(query.getByRole("button", { name: "Set fallback for review" }));
    expect(lastWrite(rpc)?.presets?.review?.fallback).toEqual({
      providerId: "command-code",
      model: "model-a",
      permissionMode: "accept-edits",
    });

    const reviewRow = query.getByText("Review").closest("div")!;
    await click(within(reviewRow).getByRole("button", { name: "Default" }));
    expect(lastWrite(rpc)?.presets?.review).toBeUndefined();
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-model",
      permissionMode: "full",
    });
    expect(query.queryByRole("group", { name: "Fallback for review" })).toBeNull();
  });

  it("keeps a preset's fallback when editing the preset model, permission, or top-level execution", async () => {
    const presetFallback = { providerId: "pi", model: "review-fb", permissionMode: "full" as const };
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      presets: {
        review: {
          providerId: "command-code",
          model: "review-a",
          permissionMode: "accept-edits",
          fallback: presetFallback,
        },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // 1. Editing the preset's model keeps its fallback.
    const reviewRow = query.getByText("Review").closest("div")!;
    const reviewPicker = within(reviewRow).getByTestId("bb-provider-model-picker");
    await act(async () => {
      fireEvent.change(within(reviewPicker).getByLabelText("Model"), { target: { value: "review-b" } });
    });
    await click(within(reviewPicker).getByRole("button", { name: "Apply execution selection" }));
    expect(lastWrite(rpc)?.presets?.review).toMatchObject({
      providerId: "command-code",
      model: "review-b",
      permissionMode: "accept-edits",
      fallback: presetFallback,
    });

    // 2. Editing the preset's permission keeps its fallback.
    const reviewPerm = within(reviewRow).getByLabelText("Permission mode") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(reviewPerm, { target: { value: "auto" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review).toMatchObject({
      providerId: "command-code",
      model: "review-b",
      permissionMode: "auto",
      fallback: presetFallback,
    });

    // 3. Clearing the top-level execution keeps the preset and its fallback.
    await click(query.getByRole("button", { name: "Inherit" }));
    expect(lastWrite(rpc)).toEqual({
      presets: {
        review: {
          providerId: "command-code",
          model: "review-b",
          reasoningLevel: "medium",
          permissionMode: "auto",
          fallback: presetFallback,
        },
      },
    });
  });

  it("limits preset fallback permission options to the chosen provider's supported modes, warns on unsupported values, and clamps on provider change", async () => {
    const multiSdk = makeSettingsSdk("full", [
      {
        id: "command-code",
        name: "Command Code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "pi",
        name: "Pi",
        available: true,
        capabilities: { permissionModes: ["full"] },
      },
    ]);
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      presets: {
        review: {
          providerId: "command-code",
          model: "review-a",
          permissionMode: "accept-edits",
          fallback: { providerId: "pi", model: "pi-model", permissionMode: "accept-edits" },
        },
      },
    });
    const slot = mountSettings(rpc, multiSdk);
    await flush();
    const query = within(slot.container);

    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    const fallbackPerm = within(reviewFallbackGroup).getByLabelText(
      "Fallback permission mode for review",
    ) as HTMLSelectElement;

    // Unsupported stored permission on full-only provider pi warns and only offers Inherit + full (plus disabled unsupported value).
    expect(fallbackPerm.value).toBe("accept-edits");
    expect(Array.from(fallbackPerm.options, (option) => option.value)).toEqual([
      "",
      "accept-edits",
      "full",
    ]);
    expect(fallbackPerm.options[1]?.disabled).toBe(true);
    expect(
      within(reviewFallbackGroup).getByTestId("permission-unsupported-warning").textContent,
    ).toContain("not supported by pi; delegations will fail");

    // Switching to full clears the warning and removes the unsupported option.
    await act(async () => {
      fireEvent.change(fallbackPerm, { target: { value: "full" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review?.fallback?.permissionMode).toBe("full");
    expect(within(reviewFallbackGroup).queryByTestId("permission-unsupported-warning")).toBeNull();
    expect(Array.from(fallbackPerm.options, (option) => option.value)).toEqual(["", "full"]);

    // Switching the fallback provider to command-code allows accept-edits, then switching back to pi clamps it to full.
    const fallbackProvider = within(reviewFallbackGroup).getByLabelText(
      "Fallback provider for review",
    ) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(fallbackProvider, { target: { value: "command-code" } });
    });
    await flush();
    expect(Array.from(fallbackPerm.options, (option) => option.value)).toEqual([
      "",
      "accept-edits",
      "auto",
      "full",
    ]);

    await act(async () => {
      fireEvent.change(fallbackPerm, { target: { value: "accept-edits" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review?.fallback?.permissionMode).toBe("accept-edits");

    await act(async () => {
      fireEvent.change(fallbackProvider, { target: { value: "pi" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.review?.fallback?.providerId).toBe("pi");
    expect(lastWrite(rpc)?.presets?.review?.fallback?.permissionMode).toBe("full");
  });

  it("shows an inherited global preset fallback as disabled in project scope and drops empty preset fallbacks when saving", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-exec",
      presets: {
        build: {
          providerId: "command-code",
          model: "global-build",
          fallback: { providerId: "command-code", model: "global-build-fb", permissionMode: "full" },
        },
      },
    });
    rpc.projectWorker.proj_alpha = {
      presets: {
        review: { providerId: "command-code", model: "review-a", fallback: {} },
      },
    };
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Inherited global Build preset displays its preset fallback as Inherited from Global and disabled.
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-inherited").textContent,
    ).toContain("Inherited from Global");
    const buildFallbackPerm = within(buildFallbackGroup).getByLabelText(
      "Fallback permission mode for build",
    ) as HTMLSelectElement;
    expect(buildFallbackPerm.disabled).toBe(true);
    expect(within(buildFallbackGroup).queryByRole("button", { name: "Clear fallback for build" })).toBeNull();

    // Project Review preset with an empty fallback: {} treats it as unset and strips the empty fallback on save.
    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    expect(
      within(reviewFallbackGroup).getByTestId("worker-preset-review-fallback-inherited").textContent,
    ).toContain("None");

    const reviewRow = query.getByText("Review").closest("div")!;
    const reviewPerm = within(reviewRow).getByLabelText("Permission mode") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(reviewPerm, { target: { value: "auto" } });
    });
    await flush();
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        presets: {
          review: {
            providerId: "command-code",
            model: "review-a",
            permissionMode: "auto",
          },
        },
      },
    });
  });

  it("shows Uses worker fallback (not Inherited from Global) when a project preset replaces a global preset without setting a fallback", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-exec",
      fallback: { providerId: "command-code", model: "worker-fb" },
      presets: {
        build: {
          providerId: "command-code",
          model: "global-build",
          fallback: { providerId: "pi", model: "global-build-fb", permissionMode: "full" },
        },
      },
    });
    rpc.projectWorker.proj_alpha = {
      presets: {
        build: { providerId: "command-code", model: "project-build" },
      },
    };
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    const inheritedText = within(buildFallbackGroup).getByTestId(
      "worker-preset-build-fallback-inherited",
    ).textContent;
    expect(inheritedText).toContain("Uses worker fallback (command-code / worker-fb)");
    expect(inheritedText).not.toContain("Inherited from Global");
    const setFallbackBtn = within(buildFallbackGroup).getByRole("button", {
      name: "Set fallback for build",
    }) as HTMLButtonElement;
    expect(setFallbackBtn.disabled).toBe(false);
  });

  it("renders catalog-backed provider/model selects without reasoning or tier controls, shows the lane reasoning hint, and saves no reasoningLevel or serviceTier", async () => {
    const multiModelSdk = makeSettingsSdk(
      "accept-edits",
      [
        {
          id: "command-code",
          name: "Command Code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          name: "Pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      {
        "command-code": [
          { id: "model-a", name: "Model A", isDefault: true, defaultReasoningEffort: "high" },
          { id: "fallback-b", name: "Fallback B", isDefault: false, defaultReasoningEffort: "low" },
        ],
        pi: [{ id: "pi-fast", name: "Pi Fast", isDefault: true, defaultReasoningEffort: "medium" }],
      },
    );
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      presets: {
        review: {
          providerId: "command-code",
          model: "review-a",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
        },
      },
    });
    const slot = mountSettings(rpc, multiModelSdk);
    await flush();
    const query = within(slot.container);

    // 1. Clicking Set fallback strips reasoningLevel and serviceTier from the saved preset fallback.
    await click(query.getByRole("button", { name: "Set fallback for review" }));
    const afterSet = lastWrite(rpc)?.presets?.review?.fallback;
    expect(afterSet).toEqual({
      providerId: "command-code",
      model: "model-a",
      permissionMode: "accept-edits",
    });
    expect("reasoningLevel" in (afterSet ?? {})).toBe(false);
    expect("serviceTier" in (afterSet ?? {})).toBe(false);

    // 2. Preset fallback renders plain provider/model selects (no host ProviderModelPicker, no reasoning or tier controls) and shows the lane reasoning hint.
    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    expect(within(reviewFallbackGroup).queryByTestId("bb-provider-model-picker")).toBeNull();
    expect(within(reviewFallbackGroup).queryByLabelText("Reasoning level")).toBeNull();
    expect(within(reviewFallbackGroup).queryByLabelText("Service tier")).toBeNull();
    expect(
      within(reviewFallbackGroup).getByTestId("worker-preset-review-fallback-reasoning-hint")
        .textContent,
    ).toBe("Retries keep this lane's reasoning (high)");

    // 3. Changing the fallback model via the plain model select keeps no reasoningLevel or serviceTier.
    const modelSelect = within(reviewFallbackGroup).getByLabelText(
      "Fallback model for review",
    ) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(modelSelect, { target: { value: "fallback-b" } });
    });
    await flush();
    const afterModelChange = lastWrite(rpc)?.presets?.review?.fallback;
    expect(afterModelChange).toEqual({
      providerId: "command-code",
      model: "fallback-b",
      permissionMode: "accept-edits",
    });
    expect("reasoningLevel" in (afterModelChange ?? {})).toBe(false);
    expect("serviceTier" in (afterModelChange ?? {})).toBe(false);
  });

  it("shows an accurate hint when a preset holds only a fallback", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      presets: {
        research: {
          fallback: { providerId: "pi", model: "pi-fast", permissionMode: "full" },
        },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    const researchSection = query.getByTestId("worker-preset-research");
    expect(researchSection.textContent).toContain(
      "Runs on the worker execution; only its fallback is set.",
    );
    expect(researchSection.textContent).not.toContain("Saved without a provider and model");
    expect(within(researchSection).getByRole("group", { name: "Fallback for research" })).toBeTruthy();
  });

  it("clears and disables the preset fallback model select without saving when switching to a provider with no models, and shows an inline error on catalog load failure", async () => {
    const baseSdk = makeSettingsSdk(
      "accept-edits",
      [
        {
          id: "command-code",
          name: "Command Code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "broken-provider",
          name: "Broken Provider",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
        {
          id: "empty-provider",
          name: "Empty Provider",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      {
        "command-code": [
          { id: "model-a", name: "Model A", isDefault: true, defaultReasoningEffort: "high" },
        ],
        "empty-provider": [],
      },
    );
    const sdkWithErrors = {
      ...baseSdk,
      providers: {
        models: async (input?: { providerId?: string }) => {
          if (input?.providerId === "broken-provider") {
            return {
              models: [],
              modelLoadError: { code: "offline", message: "provider unreachable" },
            };
          }
          return baseSdk.providers.models(input);
        },
      },
    };
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      presets: {
        review: {
          providerId: "command-code",
          model: "review-a",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          fallback: {
            providerId: "command-code",
            model: "model-a",
            permissionMode: "accept-edits",
          },
        },
      },
    });
    const slot = mountSettings(rpc, sdkWithErrors as ReturnType<typeof makeSettingsSdk>);
    await flush();
    const query = within(slot.container);

    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    const providerSelect = within(reviewFallbackGroup).getByLabelText(
      "Fallback provider for review",
    ) as HTMLSelectElement;
    const modelSelect = within(reviewFallbackGroup).getByLabelText(
      "Fallback model for review",
    ) as HTMLSelectElement;

    const workerWrites = () => rpc.calls.filter((call) => call.method === "set_worker_execution");
    expect(workerWrites()).toHaveLength(0);
    expect(modelSelect.value).toBe("model-a");
    expect(modelSelect.disabled).toBe(false);

    // 1. Switching to a provider whose models failed to load clears and disables model select,
    // does not save the old model, and shows the inline catalog load error.
    await act(async () => {
      fireEvent.change(providerSelect, { target: { value: "broken-provider" } });
    });
    await flush();
    expect(workerWrites()).toHaveLength(0);
    expect(modelSelect.value).toBe("");
    expect(modelSelect.disabled).toBe(true);
    expect(
      within(reviewFallbackGroup).getByTestId("worker-preset-review-fallback-load-error")
        .textContent,
    ).toBe("Could not load models for broken-provider");

    // 2. Switching to a provider with an empty model list clears and disables model select
    // without saving, and does not show a catalog load error.
    await act(async () => {
      fireEvent.change(providerSelect, { target: { value: "empty-provider" } });
    });
    await flush();
    expect(workerWrites()).toHaveLength(0);
    expect(modelSelect.value).toBe("");
    expect(modelSelect.disabled).toBe(true);
    expect(
      within(reviewFallbackGroup).queryByTestId("worker-preset-review-fallback-load-error"),
    ).toBeNull();

    // 3. Switching back to the saved provider restores its model and re-enables selection.
    await act(async () => {
      fireEvent.change(providerSelect, { target: { value: "command-code" } });
    });
    await flush();
    expect(workerWrites()).toHaveLength(0);
    expect(modelSelect.value).toBe("model-a");
    expect(modelSelect.disabled).toBe(false);
  });

  it("calls toast.warning when global or project worker saves return warnings", async () => {
    const warnSpy = vi.spyOn(toast, "warning").mockImplementation(() => "");
    try {
      const rpc = makeSettingsRpc();
      const baseSetWorker = rpc.handlers.set_worker_execution;
      const baseSetProjectWorker = rpc.handlers.set_project_worker;
      let nextGlobalWarnings: string[] | undefined = [
        "Catalog unreadable for fallback.",
        "Capability metadata missing.",
      ];
      let nextProjectWarnings: string[] | undefined = [
        'Provider "acp-antigravity" is currently unavailable.',
      ];

      rpc.handlers.set_worker_execution = async (input) => {
        const saved = await baseSetWorker(input);
        return nextGlobalWarnings === undefined ? saved : { ...saved, warnings: nextGlobalWarnings };
      };
      rpc.handlers.set_project_worker = async (input) => {
        const saved = await baseSetProjectWorker(input);
        return nextProjectWarnings === undefined
          ? saved
          : { ...saved, warnings: nextProjectWarnings };
      };

      const slot = mountSettings(rpc);
      await flush();

      // 1. Global save returning multiple warnings triggers toast.warning with joined text.
      await click(within(slot.container).getByRole("button", { name: "Custom" }));
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        "Catalog unreadable for fallback. Capability metadata missing.",
      );

      // 2. Global save returning no warnings does not trigger toast.warning.
      warnSpy.mockClear();
      nextGlobalWarnings = undefined;
      await click(within(slot.container).getByRole("button", { name: "Inherit" }));
      expect(warnSpy).not.toHaveBeenCalled();

      // 3. Project save returning warnings triggers toast.warning.
      const scopeSelect = within(slot.container).getByLabelText(
        "Scope",
      ) as HTMLSelectElement;
      await act(async () => {
        fireEvent.change(scopeSelect, { target: { value: "proj_alpha" } });
      });
      await flush();
      await click(within(slot.container).getByRole("button", { name: "Custom" }));
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'Provider "acp-antigravity" is currently unavailable.',
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("shows inline unavailable and not-in-catalog markers for kept stored pairs without needing a save", async () => {
    const rpc = makeSettingsRpc({
      providerId: "acp-antigravity",
      model: "claude-sonnet-5-5",
      fallback: { providerId: "gone", model: "x/legacy" },
      presets: {
        review: {
          providerId: "command-code",
          model: "model-a",
          fallback: { providerId: "acp-antigravity", model: "claude-sonnet-5-5" },
        },
        build: {
          providerId: "gone",
          model: "x/legacy",
        },
      },
    });
    const sdk = makeSettingsSdk("accept-edits", [
      {
        id: "command-code",
        name: "Command Code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "acp-antigravity",
        name: "Antigravity",
        available: false,
      },
    ]);
    const slot = mountSettings(rpc, sdk);
    await flush();

    expect(
      within(slot.container).getByTestId("worker-execution-unavailable").textContent,
    ).toBe("(provider unavailable)");
    expect(
      within(slot.container).getByTestId("worker-fallback-unavailable").textContent,
    ).toBe("(provider not in catalog)");
    expect(
      within(slot.container).getByTestId("worker-preset-review-fallback-unavailable").textContent,
    ).toBe("(provider unavailable)");
    expect(
      within(slot.container).getByTestId("worker-preset-build-unavailable").textContent,
    ).toBe("(provider not in catalog)");
    expect(
      within(slot.container).queryByTestId("worker-preset-review-unavailable"),
    ).toBeNull();
  });

  it("supports adding, editing, reordering, removing, capping at 5, and dropping multi-fallback worker chains", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "primary-model",
      modelRotation: "round-robin",
      fallback: {
        providerId: "command-code",
        model: "fb-1",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
      },
      presets: {
        build: { providerId: "command-code", model: "build-model" },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Single fallback has no rank badge or reorder/remove buttons, and shows + Add fallback.
    expect(query.queryByTestId("worker-fallback-0-rank")).toBeNull();
    expect(query.queryByRole("button", { name: "Move fallback 1 up" })).toBeNull();
    expect(query.getByTestId("worker-fallback-add")).toBeTruthy();

    // Add 2nd fallback -> canonical { fallback: list[0], fallbacks: [fb1, fb2] }, preserving rotation & presets.
    await click(query.getByTestId("worker-fallback-add"));
    expect(lastWrite(rpc)).toEqual({
      providerId: "command-code",
      model: "primary-model",
      modelRotation: "round-robin",
      fallback: {
        providerId: "command-code",
        model: "fb-1",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
      },
      fallbacks: [
        {
          providerId: "command-code",
          model: "fb-1",
          reasoningLevel: "medium",
          permissionMode: "accept-edits",
        },
        {
          providerId: "command-code",
          model: "model-a",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
        },
      ],
      presets: {
        build: { providerId: "command-code", model: "build-model" },
      },
    });
    expect(query.getByTestId("worker-fallback-0-rank").textContent).toBe("#1");
    expect(query.getByTestId("worker-fallback-1-rank").textContent).toBe("#2");

    // Edit 2nd fallback's model to distinguish entries before reordering.
    const row1 = query.getByTestId("worker-fallback-row-1");
    const row1Picker = within(row1).getByTestId("bb-provider-model-picker");
    await act(async () => {
      fireEvent.change(within(row1Picker).getByLabelText("Model"), { target: { value: "fb-2" } });
    });
    await click(within(row1Picker).getByRole("button", { name: "Apply execution selection" }));
    expect(lastWrite(rpc)?.fallbacks?.map((entry) => entry.model)).toEqual(["fb-1", "fb-2"]);

    // Add 3rd fallback and edit its model to fb-3.
    await click(query.getByTestId("worker-fallback-add"));
    const row2 = query.getByTestId("worker-fallback-row-2");
    const row2Picker = within(row2).getByTestId("bb-provider-model-picker");
    await act(async () => {
      fireEvent.change(within(row2Picker).getByLabelText("Model"), { target: { value: "fb-3" } });
    });
    await click(within(row2Picker).getByRole("button", { name: "Apply execution selection" }));
    expect(lastWrite(rpc)?.fallbacks?.map((entry) => entry.model)).toEqual([
      "fb-1",
      "fb-2",
      "fb-3",
    ]);

    // Boundary disabled states: #1 up disabled, #3 down disabled.
    expect((query.getByRole("button", { name: "Move fallback 1 up" }) as HTMLButtonElement).disabled).toBe(true);
    expect((query.getByRole("button", { name: "Move fallback 3 down" }) as HTMLButtonElement).disabled).toBe(true);

    // Move #2 up -> [fb-2, fb-1, fb-3] and fallback mirrors fallbacks[0].
    await click(query.getByRole("button", { name: "Move fallback 2 up" }));
    expect(lastWrite(rpc)?.fallback?.model).toBe("fb-2");
    expect(lastWrite(rpc)?.fallbacks?.map((entry) => entry.model)).toEqual([
      "fb-2",
      "fb-1",
      "fb-3",
    ]);

    // Move #1 down -> [fb-1, fb-2, fb-3].
    await click(query.getByRole("button", { name: "Move fallback 1 down" }));
    expect(lastWrite(rpc)?.fallback?.model).toBe("fb-1");
    expect(lastWrite(rpc)?.fallbacks?.map((entry) => entry.model)).toEqual([
      "fb-1",
      "fb-2",
      "fb-3",
    ]);

    // Add 4th and 5th -> capped at MAX_FALLBACKS (5), add button replaced by max-reached label.
    await click(query.getByTestId("worker-fallback-add"));
    await click(query.getByTestId("worker-fallback-add"));
    expect(lastWrite(rpc)?.fallbacks).toHaveLength(5);
    expect(query.queryByTestId("worker-fallback-add")).toBeNull();
    expect(query.getByTestId("worker-fallback-max-reached").textContent).toContain(
      "Maximum 5 fallbacks reached",
    );

    // Remove down to 1 fallback -> canonical single-fallback shape without `fallbacks` key.
    await click(query.getByRole("button", { name: "Remove fallback 5" }));
    await click(query.getByRole("button", { name: "Remove fallback 4" }));
    await click(query.getByRole("button", { name: "Remove fallback 3" }));
    await click(query.getByRole("button", { name: "Remove fallback 2" }));
    expect(lastWrite(rpc)?.fallback?.model).toBe("fb-1");
    expect("fallbacks" in (lastWrite(rpc) ?? {})).toBe(false);
    expect(query.queryByTestId("worker-fallback-0-rank")).toBeNull();

    // Add 2nd again then press Report -> strips both fallback and fallbacks while keeping execution, rotation, and presets.
    await click(query.getByTestId("worker-fallback-add"));
    expect(lastWrite(rpc)?.fallbacks).toHaveLength(2);
    await click(query.getByRole("button", { name: "Report" }));
    expect(lastWrite(rpc)).toEqual({
      providerId: "command-code",
      model: "primary-model",
      modelRotation: "round-robin",
      presets: {
        build: { providerId: "command-code", model: "build-model" },
      },
    });
  });

  it("changes worker modelRotation on global and project scope, preserving explicit sequential override and resetting to inherit", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "primary-model",
      fallback: { providerId: "command-code", model: "fb-1" },
      fallbacks: [
        { providerId: "command-code", model: "fb-1" },
        { providerId: "command-code", model: "fb-2" },
      ],
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Global defaults to sequential and renders all four rotation options including Round-robin all (global).
    const rotationSelect = query.getByTestId("worker-model-rotation") as HTMLSelectElement;
    expect(rotationSelect.value).toBe("sequential");
    expect(Array.from(rotationSelect.options).map((o) => [o.value, o.textContent])).toEqual([
      ["sequential", "Sequential"],
      ["round-robin", "Round-robin all"],
      ["round-robin-global", "Round-robin all (global)"],
      ["round-robin-fallbacks", "Round-robin fallbacks"],
    ]);

    // Switch Global to round-robin-global -> saves modelRotation while keeping execution and fallbacks.
    await act(async () => {
      fireEvent.change(rotationSelect, { target: { value: "round-robin-global" } });
    });
    await flush();
    expect(lastWrite(rpc)?.modelRotation).toBe("round-robin-global");

    // Switch to project scope -> shows inherited label for Round-robin all (global), then return to Global.
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();
    expect(
      (query.getByTestId("worker-model-rotation") as HTMLSelectElement).options[0]?.textContent,
    ).toBe("Inherit (Round-robin all (global))");
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "" } });
    });
    await flush();

    // Switch Global to round-robin -> saves modelRotation while keeping execution and fallbacks.
    await act(async () => {
      fireEvent.change(rotationSelect, { target: { value: "round-robin" } });
    });
    await flush();
    expect(lastWrite(rpc)).toEqual({
      providerId: "command-code",
      model: "primary-model",
      fallback: { providerId: "command-code", model: "fb-1" },
      fallbacks: [
        { providerId: "command-code", model: "fb-1" },
        { providerId: "command-code", model: "fb-2" },
      ],
      modelRotation: "round-robin",
    });

    // Switch Global to round-robin-fallbacks and back to round-robin.
    await act(async () => {
      fireEvent.change(rotationSelect, { target: { value: "round-robin-fallbacks" } });
    });
    await flush();
    expect(lastWrite(rpc)?.modelRotation).toBe("round-robin-fallbacks");

    await act(async () => {
      fireEvent.change(rotationSelect, { target: { value: "round-robin" } });
    });
    await flush();
    expect(lastWrite(rpc)?.modelRotation).toBe("round-robin");

    // Switch to project scope -> inherits Global round-robin.
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    const projectRotation = query.getByTestId("worker-model-rotation") as HTMLSelectElement;
    expect(projectRotation.value).toBe("");
    expect(projectRotation.options[0]?.textContent).toBe("Inherit (Round-robin all)");
    expect(query.getByTestId("worker-model-rotation-inherited").textContent).toBe(
      "Inherited from Global",
    );

    // Override project rotation explicitly back to "sequential" -> must be persisted, not dropped.
    await act(async () => {
      fireEvent.change(projectRotation, { target: { value: "sequential" } });
    });
    await flush();
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: { modelRotation: "sequential" },
    });
    expect(projectRotation.value).toBe("sequential");
    expect(query.queryByTestId("worker-model-rotation-inherited")).toBeNull();

    // Editing worker execution in project scope preserves explicit modelRotation: "sequential".
    await click(query.getByRole("button", { name: "Custom" }));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toMatchObject({
      projectId: "proj_alpha",
      config: {
        providerId: "command-code",
        model: "model-a",
        modelRotation: "sequential",
      },
    });

    // Clearing project execution keeps modelRotation: "sequential".
    await click(query.getByRole("button", { name: "Inherit" }));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: { modelRotation: "sequential" },
    });

    // Resetting project rotation back to Inherit ("") clears the override to null and restores inherited label.
    await act(async () => {
      fireEvent.change(projectRotation, { target: { value: "" } });
    });
    await flush();
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: null,
    });
    expect(projectRotation.value).toBe("");
    expect(projectRotation.options[0]?.textContent).toBe("Inherit (Round-robin all)");
    expect(query.getByTestId("worker-model-rotation-inherited")).toBeTruthy();
  });

  it("supports multi-fallback chains and modelRotation on presets, preserving fields across edits and capping at 5", async () => {
    const multiModelSdk = makeSettingsSdk(
      "accept-edits",
      [
        {
          id: "command-code",
          name: "Command Code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          name: "Pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      {
        "command-code": [
          { id: "model-a", name: "Model A", isDefault: true, defaultReasoningEffort: "high" },
          { id: "model-b", name: "Model B", isDefault: false, defaultReasoningEffort: "low" },
        ],
        pi: [
          { id: "pi-1", name: "Pi 1", isDefault: true, defaultReasoningEffort: "medium" },
          { id: "pi-2", name: "Pi 2", isDefault: false, defaultReasoningEffort: "low" },
        ],
      },
    );
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "top-model",
      fallback: { providerId: "pi", model: "pi-1" },
      fallbacks: [
        { providerId: "pi", model: "pi-1" },
        { providerId: "command-code", model: "model-b" },
      ],
      presets: {
        build: {
          providerId: "command-code",
          model: "build-primary",
          reasoningLevel: "high",
          permissionMode: "full",
        },
        research: {
          modelRotation: "round-robin",
        },
      },
    });
    const slot = mountSettings(rpc, multiModelSdk);
    await flush();
    const query = within(slot.container);

    // Rotation-only preset shows accurate hint and exposes Round-robin all (global).
    const researchSection = query.getByTestId("worker-preset-research");
    expect(researchSection.textContent).toContain(
      "Runs on the worker execution; only its rotation is set.",
    );
    const researchRotationSelect = query.getByTestId(
      "worker-preset-research-rotation",
    ) as HTMLSelectElement;
    expect(researchRotationSelect.value).toBe("round-robin");
    expect(Array.from(researchRotationSelect.options).map((o) => [o.value, o.textContent])).toEqual([
      ["", "Inherit (Sequential)"],
      ["sequential", "Sequential"],
      ["round-robin", "Round-robin all"],
      ["round-robin-global", "Round-robin all (global)"],
      ["round-robin-fallbacks", "Round-robin fallbacks"],
    ]);

    await act(async () => {
      fireEvent.change(researchRotationSelect, { target: { value: "round-robin-global" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.research?.modelRotation).toBe("round-robin-global");

    await act(async () => {
      fireEvent.change(researchRotationSelect, { target: { value: "round-robin" } });
    });
    await flush();

    // Inherited multi-fallback summary on build preset lists the ordered chain.
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-inherited").textContent,
    ).toBe("Uses worker fallbacks (pi / pi-1 → command-code / model-b)");

    // Set preset rotation on build first.
    const buildRotation = query.getByTestId("worker-preset-build-rotation") as HTMLSelectElement;
    expect(buildRotation.value).toBe("");
    expect(buildRotation.options[0]?.textContent).toBe("Inherit (Sequential)");
    await act(async () => {
      fireEvent.change(buildRotation, { target: { value: "round-robin-fallbacks" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-primary",
      reasoningLevel: "high",
      permissionMode: "full",
      modelRotation: "round-robin-fallbacks",
    });

    // Set 1st fallback on build -> preserves execution & modelRotation, strips reasoningLevel/serviceTier.
    await click(within(buildFallbackGroup).getByRole("button", { name: "Set fallback for build" }));
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-primary",
      reasoningLevel: "high",
      permissionMode: "full",
      modelRotation: "round-robin-fallbacks",
      fallback: {
        providerId: "command-code",
        model: "model-a",
        permissionMode: "accept-edits",
      },
    });
    expect("fallbacks" in (lastWrite(rpc)?.presets?.build ?? {})).toBe(false);

    // Add 2nd fallback -> canonical { fallback: list[0], fallbacks: [fb1, fb2] }, preserving modelRotation.
    await click(within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-add"));
    expect(lastWrite(rpc)?.presets?.build?.fallbacks).toHaveLength(2);
    expect(lastWrite(rpc)?.presets?.build?.modelRotation).toBe("round-robin-fallbacks");

    // Change 2nd fallback provider to pi (clamps permissionMode to full) and verify 1st is untouched.
    const fb2Provider = within(buildFallbackGroup).getByLabelText(
      "Fallback 2 provider for build",
    ) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(fb2Provider, { target: { value: "pi" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.build?.fallbacks).toEqual([
      { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
      { providerId: "pi", model: "pi-1", permissionMode: "full" },
    ]);

    // Move #2 up -> [pi/pi-1, command-code/model-a] and fallback mirrors fallbacks[0].
    await click(within(buildFallbackGroup).getByRole("button", { name: "Move fallback 2 up for build" }));
    expect(lastWrite(rpc)?.presets?.build?.fallback).toEqual({
      providerId: "pi",
      model: "pi-1",
      permissionMode: "full",
    });
    expect(lastWrite(rpc)?.presets?.build?.fallbacks).toEqual([
      { providerId: "pi", model: "pi-1", permissionMode: "full" },
      { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
    ]);

    // Editing preset execution permission preserves multi-fallback chain & modelRotation.
    const buildRow = query.getByText("Build").closest("div")!;
    const buildPerm = within(buildRow).getByLabelText("Permission mode") as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(buildPerm, { target: { value: "auto" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-primary",
      reasoningLevel: "high",
      permissionMode: "auto",
      modelRotation: "round-robin-fallbacks",
      fallback: { providerId: "pi", model: "pi-1", permissionMode: "full" },
      fallbacks: [
        { providerId: "pi", model: "pi-1", permissionMode: "full" },
        { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
      ],
    });

    // Add up to 5 fallbacks -> max-reached indicator replaces + Add fallback.
    await click(within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-add"));
    await click(within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-add"));
    await click(within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-add"));
    expect(lastWrite(rpc)?.presets?.build?.fallbacks).toHaveLength(5);
    expect(within(buildFallbackGroup).queryByTestId("worker-preset-build-fallback-add")).toBeNull();
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-max-reached").textContent,
    ).toContain("Maximum 5 fallbacks reached");

    // Remove entries down to 1 -> canonical single-fallback shape without `fallbacks`.
    await click(within(buildFallbackGroup).getByRole("button", { name: "Remove fallback 5 for build" }));
    await click(within(buildFallbackGroup).getByRole("button", { name: "Remove fallback 4 for build" }));
    await click(within(buildFallbackGroup).getByRole("button", { name: "Remove fallback 3 for build" }));
    await click(within(buildFallbackGroup).getByRole("button", { name: "Remove fallback 2 for build" }));
    expect(lastWrite(rpc)?.presets?.build?.fallback).toEqual({
      providerId: "pi",
      model: "pi-1",
      permissionMode: "full",
    });
    expect("fallbacks" in (lastWrite(rpc)?.presets?.build ?? {})).toBe(false);

    // Clear removes all fallbacks while keeping execution and modelRotation.
    await click(within(buildFallbackGroup).getByRole("button", { name: "Clear fallback for build" }));
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-primary",
      reasoningLevel: "high",
      permissionMode: "auto",
      modelRotation: "round-robin-fallbacks",
    });

    // Resetting build rotation back to Inherit keeps execution intact.
    await act(async () => {
      fireEvent.change(buildRotation, { target: { value: "" } });
    });
    await flush();
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-primary",
      reasoningLevel: "high",
      permissionMode: "auto",
    });
    expect("modelRotation" in (lastWrite(rpc)?.presets?.build ?? {})).toBe(false);
  });

  it("displays inherited multi-fallback chains and preset rotation as disabled in project scope", async () => {
    const sdk = makeSettingsSdk("accept-edits", [
      {
        id: "command-code",
        name: "Command Code",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
      {
        id: "acp-antigravity",
        name: "Antigravity",
        available: false,
      },
    ]);
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
      modelRotation: "round-robin",
      fallback: { providerId: "command-code", model: "global-fb-1" },
      fallbacks: [
        { providerId: "command-code", model: "global-fb-1" },
        { providerId: "acp-antigravity", model: "global-fb-2" },
      ],
      presets: {
        build: {
          providerId: "command-code",
          model: "global-build",
          modelRotation: "round-robin-fallbacks",
          fallback: { providerId: "command-code", model: "build-fb-1" },
          fallbacks: [
            { providerId: "command-code", model: "build-fb-1" },
            { providerId: "acp-antigravity", model: "build-fb-2" },
          ],
        },
      },
    });
    const slot = mountSettings(rpc, sdk);
    await flush();
    const query = within(slot.container);

    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Inherited multi-fallback worker chain renders both rows disabled with rank badges, inherited badge, and no mutation controls.
    expect(query.getByTestId("worker-fallback-0-rank").textContent).toBe("#1");
    expect(query.getByTestId("worker-fallback-1-rank").textContent).toBe("#2");
    expect(query.getByTestId("worker-fallback-inherited").textContent).toBe(
      "Inherited from Global",
    );
    expect(query.getByTestId("worker-fallback-1-unavailable").textContent).toBe(
      "(provider unavailable)",
    );
    expect(query.queryByTestId("worker-fallback-add")).toBeNull();
    expect(query.queryByRole("button", { name: "Move fallback 1 down" })).toBeNull();
    expect(query.queryByRole("button", { name: "Remove fallback 1" })).toBeNull();

    const row0Perm = within(query.getByTestId("worker-fallback-row-0")).getByLabelText(
      "Permission mode",
    ) as HTMLSelectElement;
    const row1Perm = within(query.getByTestId("worker-fallback-row-1")).getByLabelText(
      "Fallback 2 permission mode",
    ) as HTMLSelectElement;
    expect(row0Perm.disabled).toBe(true);
    expect(row1Perm.disabled).toBe(true);

    // Inherited preset multi-fallback chain & rotation render disabled with inherited badges and no mutation controls.
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-0-rank").textContent,
    ).toBe("#1");
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-1-rank").textContent,
    ).toBe("#2");
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-inherited").textContent,
    ).toBe("Inherited from Global");
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-1-unavailable")
        .textContent,
    ).toBe("(provider unavailable)");
    expect(
      (
        within(buildFallbackGroup).getByLabelText(
          "Fallback provider for build",
        ) as HTMLSelectElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        within(buildFallbackGroup).getByLabelText(
          "Fallback 2 provider for build",
        ) as HTMLSelectElement
      ).disabled,
    ).toBe(true);
    expect(within(buildFallbackGroup).queryByTestId("worker-preset-build-fallback-add")).toBeNull();
    expect(
      within(buildFallbackGroup).queryByRole("button", { name: "Clear fallback for build" }),
    ).toBeNull();

    const buildRotation = query.getByTestId("worker-preset-build-rotation") as HTMLSelectElement;
    expect(buildRotation.value).toBe("round-robin-fallbacks");
    expect(buildRotation.disabled).toBe(true);
    expect(query.getByTestId("worker-preset-build-rotation-inherited").textContent).toBe(
      "Inherited from Global",
    );
  });

  it("saves project-scope preset multi-fallback chains and explicit sequential rotation via set_project_worker without copying global state", async () => {
    const multiModelSdk = makeSettingsSdk(
      "accept-edits",
      [
        {
          id: "command-code",
          name: "Command Code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "pi",
          name: "Pi",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      {
        "command-code": [
          { id: "model-a", name: "Model A", isDefault: true, defaultReasoningEffort: "high" },
        ],
        pi: [{ id: "pi-1", name: "Pi 1", isDefault: true, defaultReasoningEffort: "medium" }],
      },
    );
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
      modelRotation: "round-robin",
      fallback: { providerId: "pi", model: "pi-1" },
    });
    rpc.projectWorker.proj_alpha = {
      presets: {
        build: {
          providerId: "command-code",
          model: "proj-build",
          permissionMode: "full",
          fallback: { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
        },
      },
    };
    const slot = mountSettings(rpc, multiModelSdk);
    await flush();
    const query = within(slot.container);

    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Project build preset inherits global round-robin until overridden to sequential.
    const buildRotation = query.getByTestId("worker-preset-build-rotation") as HTMLSelectElement;
    expect(buildRotation.value).toBe("");
    expect(buildRotation.options[0]?.textContent).toBe("Inherit (Round-robin all)");

    await act(async () => {
      fireEvent.change(buildRotation, { target: { value: "sequential" } });
    });
    await flush();
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        presets: {
          build: {
            providerId: "command-code",
            model: "proj-build",
            permissionMode: "full",
            modelRotation: "sequential",
            fallback: {
              providerId: "command-code",
              model: "model-a",
              permissionMode: "accept-edits",
            },
          },
        },
      },
    });

    // Adding a 2nd preset fallback in project scope writes canonical { fallback, fallbacks } and preserves modelRotation: "sequential".
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    await click(within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-add"));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        presets: {
          build: {
            providerId: "command-code",
            model: "proj-build",
            permissionMode: "full",
            modelRotation: "sequential",
            fallback: {
              providerId: "command-code",
              model: "model-a",
              permissionMode: "accept-edits",
            },
            fallbacks: [
              {
                providerId: "command-code",
                model: "model-a",
                permissionMode: "accept-edits",
              },
              {
                providerId: "command-code",
                model: "model-a",
                permissionMode: "accept-edits",
              },
            ],
          },
        },
      },
    });
  });

  it("handles legacy partial project fallback patches and incomplete worker/preset fallbacks without mislabeling as inherited", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
      fallback: {
        providerId: "command-code",
        model: "global-fb",
        permissionMode: "accept-edits",
      },
      presets: {
        build: {
          providerId: "command-code",
          model: "build-primary",
          fallbacks: [
            { permissionMode: "full" },
            { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
          ],
        },
      },
    });
    rpc.projectWorker.proj_alpha = {
      fallback: { permissionMode: "full" },
    };
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Mixed [partial, complete] preset fallback chain in Global surfaces the partial notice and lets Clear remove it.
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-partial").textContent,
    ).toContain("incomplete");
    await click(within(buildFallbackGroup).getByRole("button", { name: "Clear fallback for build" }));
    expect(lastWrite(rpc)?.presets?.build).toEqual({
      providerId: "command-code",
      model: "build-primary",
    });

    // Switch to proj_alpha, which has a legacy partial single-entry fallback patch over Global's complete fallback.
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Must NOT mislabel as Inherited from Global; must show partial notice and disabled merged row.
    expect(query.queryByTestId("worker-fallback-inherited")).toBeNull();
    expect(query.getByTestId("worker-fallback-partial").textContent).toContain("incomplete");
    const row0 = query.getByTestId("worker-fallback-row-0");
    const row0Perm = within(row0).getByLabelText("Permission mode") as HTMLSelectElement;
    expect(row0Perm.value).toBe("full");
    expect(row0Perm.disabled).toBe(true);
    expect(row0.textContent).toContain("overrides Global");

    const fallbackButtons = query.getByRole("group", { name: "Worker fallback" });
    const inheritGlobalBtn = within(fallbackButtons).getByRole("button", { name: "Inherit global" });
    const retryBtn = within(fallbackButtons).getByRole("button", { name: "Retry" });
    expect(inheritGlobalBtn.getAttribute("aria-pressed")).toBe("false");
    expect(retryBtn.getAttribute("aria-pressed")).toBe("true");

    // Clicking "Inherit global" must clear the partial project override instead of being a no-op.
    await click(inheritGlobalBtn);
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: null,
    });
    expect(query.queryByTestId("worker-fallback-partial")).toBeNull();
    expect(query.getByTestId("worker-fallback-inherited").textContent).toBe(
      "Inherited from Global",
    );
    expect(
      (within(query.getByTestId("worker-fallback-row-0")).getByLabelText("Permission mode") as HTMLSelectElement)
        .value,
    ).toBe("accept-edits");

    // Global-scope incomplete fallback only: shows notice and Report clears it (not a no-op).
    const globalPartialRpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
      fallback: { permissionMode: "full" },
    });
    const slot2 = mountSettings(globalPartialRpc);
    await flush();
    const query2 = within(slot2.container);
    expect(query2.getByTestId("worker-fallback-partial").textContent).toContain("incomplete");
    await click(query2.getByRole("button", { name: "Report" }));
    expect(lastWrite(globalPartialRpc)).toEqual({
      providerId: "command-code",
      model: "global-primary",
    });
    expect(query2.queryByTestId("worker-fallback-partial")).toBeNull();
  });

  it("clears unbacked provider state on preset fallback reorder and remove when sibling rows share the same provider and model", async () => {
    const sdk = makeSettingsSdk(
      "accept-edits",
      [
        {
          id: "command-code",
          name: "Command Code",
          available: true,
          capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
        },
        {
          id: "empty-provider",
          name: "Empty Provider",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      {
        "command-code": [
          { id: "model-a", name: "Model A", isDefault: true, defaultReasoningEffort: "high" },
        ],
        "empty-provider": [],
      },
    );
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "primary-model",
      presets: {
        review: {
          providerId: "command-code",
          model: "review-a",
          fallbacks: [
            { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
            { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
          ],
        },
      },
    });
    const slot = mountSettings(rpc, sdk);
    await flush();
    const query = within(slot.container);

    const reviewFallbackGroup = query.getByRole("group", { name: "Fallback for review" });
    const row0Provider = () =>
      within(reviewFallbackGroup).getByLabelText("Fallback provider for review") as HTMLSelectElement;
    const row0Model = () =>
      within(reviewFallbackGroup).getByLabelText("Fallback model for review") as HTMLSelectElement;
    const row1Model = () =>
      within(reviewFallbackGroup).getByLabelText("Fallback 2 model for review") as HTMLSelectElement;

    // Select an unbacked provider in row #1 while row #2 has the same saved (providerId, model).
    await act(async () => {
      fireEvent.change(row0Provider(), { target: { value: "empty-provider" } });
    });
    await flush();
    expect(row0Model().value).toBe("");
    expect(row0Model().disabled).toBe(true);

    // Move row #1 down (swap #1 and #2): neither row should be stuck showing "No models available".
    await click(
      within(reviewFallbackGroup).getByRole("button", { name: "Move fallback 1 down for review" }),
    );
    expect(row0Model().value).toBe("model-a");
    expect(row0Model().disabled).toBe(false);
    expect(row1Model().value).toBe("model-a");
    expect(row1Model().disabled).toBe(false);

    // Select unbacked provider in row #1 again, then remove row #1: surviving row must NOT be stuck.
    await act(async () => {
      fireEvent.change(row0Provider(), { target: { value: "empty-provider" } });
    });
    await flush();
    expect(row0Model().value).toBe("");
    expect(row0Model().disabled).toBe(true);

    await click(
      within(reviewFallbackGroup).getByRole("button", { name: "Remove fallback 1 for review" }),
    );
    expect(row0Model().value).toBe("model-a");
    expect(row0Model().disabled).toBe(false);
  });

  it("disables execution and fallback row controls while a scope switch load is in flight", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
      permissionMode: "full",
      fallbacks: [
        { providerId: "command-code", model: "fb-1", permissionMode: "accept-edits" },
        { providerId: "command-code", model: "fb-2", permissionMode: "full" },
      ],
      presets: {
        build: {
          providerId: "command-code",
          model: "build-primary",
          permissionMode: "full",
          fallbacks: [
            { providerId: "command-code", model: "model-a", permissionMode: "accept-edits" },
            { providerId: "command-code", model: "model-a", permissionMode: "full" },
          ],
        },
      },
    });
    let resolveProjectLoad!: () => void;
    const origGetProjectWorker = rpc.handlers.get_project_worker;
    rpc.handlers.get_project_worker = async (input) => {
      if (input.projectId === "proj_alpha") {
        await new Promise<void>((resolve) => {
          resolveProjectLoad = resolve;
        });
      }
      return origGetProjectWorker(input);
    };

    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    // Start switching to proj_alpha while get_project_worker stays pending (loading === true).
    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });

    // Worker execution, worker fallback, and preset execution pickers and permission controls must be disabled during loading.
    const allPickers = query.getAllByTestId("bb-provider-model-picker");
    expect(allPickers).toHaveLength(4);
    for (const picker of allPickers) {
      expect(picker.getAttribute("data-disabled")).toBe("true");
      expect((picker.querySelector("fieldset") as HTMLFieldSetElement).disabled).toBe(true);
    }
    for (const permSelect of query.getAllByLabelText("Permission mode") as HTMLSelectElement[]) {
      expect(permSelect.disabled).toBe(true);
    }
    expect(
      (query.getByLabelText("Fallback 2 permission mode") as HTMLSelectElement).disabled,
    ).toBe(true);

    // Worker fallback move/remove/add buttons must be disabled during loading.
    expect((query.getByRole("button", { name: "Move fallback 1 down" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((query.getByRole("button", { name: "Remove fallback 1" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((query.getByTestId("worker-fallback-add") as HTMLButtonElement).disabled).toBe(true);

    // Preset fallback selects, permission control, and move/remove/add/clear buttons must be disabled during loading.
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    expect(
      (within(buildFallbackGroup).getByLabelText("Fallback provider for build") as HTMLSelectElement)
        .disabled,
    ).toBe(true);
    expect(
      (within(buildFallbackGroup).getByLabelText("Fallback model for build") as HTMLSelectElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        within(buildFallbackGroup).getByLabelText(
          "Fallback permission mode for build",
        ) as HTMLSelectElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        within(buildFallbackGroup).getByRole("button", {
          name: "Move fallback 1 down for build",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        within(buildFallbackGroup).getByRole("button", {
          name: "Remove fallback 1 for build",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-add") as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        within(buildFallbackGroup).getByRole("button", {
          name: "Clear fallback for build",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Finish loading so cleanup leaves no dangling promise.
    await act(async () => {
      resolveProjectLoad();
    });
    await flush();
  });

  it("sends explicit presets: {} in Global and cleans Project cleanly when clearing a rotation-only or fallback-only preset", async () => {
    // 1. Global rotation-only preset -> clearing sends { presets: {} }.
    const rpcRotGlobal = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      presets: {
        review: { modelRotation: "round-robin" },
      },
    });
    const slotRotGlobal = mountSettings(rpcRotGlobal);
    await flush();
    await act(async () => {
      fireEvent.change(within(slotRotGlobal.container).getByTestId("worker-preset-review-rotation"), {
        target: { value: "" },
      });
    });
    await flush();
    expect(lastWrite(rpcRotGlobal)).toEqual({
      providerId: "command-code",
      model: "model-a",
      presets: {},
    });

    // 2. Global fallback-only preset -> clearing sends { presets: {} }.
    const rpcFbGlobal = makeSettingsRpc({
      providerId: "command-code",
      model: "model-a",
      presets: {
        research: { fallback: { providerId: "command-code", model: "model-a" } },
      },
    });
    const slotFbGlobal = mountSettings(rpcFbGlobal);
    await flush();
    await click(
      within(slotFbGlobal.container).getByRole("button", { name: "Clear fallback for research" }),
    );
    expect(lastWrite(rpcFbGlobal)).toEqual({
      providerId: "command-code",
      model: "model-a",
      presets: {},
    });

    // 3. Project rotation-only and fallback-only presets -> clearing removes project override cleanly (config: null).
    const rpcProj = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
    });
    rpcProj.projectWorker.proj_alpha = {
      presets: {
        review: { modelRotation: "round-robin" },
      },
    };
    rpcProj.projectWorker.proj_beta = {
      presets: {
        research: { fallback: { providerId: "command-code", model: "model-a" } },
      },
    };
    const slotProj = mountSettings(rpcProj);
    await flush();
    const queryProj = within(slotProj.container);

    await act(async () => {
      fireEvent.change(queryProj.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();
    await act(async () => {
      fireEvent.change(queryProj.getByTestId("worker-preset-review-rotation"), {
        target: { value: "" },
      });
    });
    await flush();
    expect(rpcProj.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: null,
    });

    await act(async () => {
      fireEvent.change(queryProj.getByLabelText("Scope"), { target: { value: "proj_beta" } });
    });
    await flush();
    await click(queryProj.getByRole("button", { name: "Clear fallback for research" }));
    expect(rpcProj.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_beta",
      config: null,
    });
  });

  it("supports project worker multi-fallback override + Inherit global, and whole-preset replacement when clicking Set on an inherited Global preset", async () => {
    const rpc = makeSettingsRpc({
      providerId: "command-code",
      model: "global-primary",
      fallbacks: [
        { providerId: "command-code", model: "global-fb-1", permissionMode: "accept-edits" },
        { providerId: "command-code", model: "global-fb-2", permissionMode: "full" },
      ],
      presets: {
        build: {
          providerId: "command-code",
          model: "global-build",
          permissionMode: "full",
          modelRotation: "round-robin",
          fallback: { providerId: "command-code", model: "global-build-fb", permissionMode: "full" },
        },
      },
    });
    const slot = mountSettings(rpc);
    await flush();
    const query = within(slot.container);

    await act(async () => {
      fireEvent.change(query.getByLabelText("Scope"), { target: { value: "proj_alpha" } });
    });
    await flush();

    // Initially inherits Global's 2-entry worker fallback chain.
    expect(query.getByTestId("worker-fallback-inherited").textContent).toBe(
      "Inherited from Global",
    );
    expect(query.getByTestId("worker-fallback-0-rank").textContent).toBe("#1");
    expect(query.getByTestId("worker-fallback-1-rank").textContent).toBe("#2");

    // Override worker fallbacks in project scope with Retry + Add fallback.
    await click(query.getByRole("button", { name: "Retry" }));
    await click(query.getByTestId("worker-fallback-add"));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        fallback: {
          providerId: "command-code",
          model: "model-a",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
        },
        fallbacks: [
          {
            providerId: "command-code",
            model: "model-a",
            reasoningLevel: "high",
            permissionMode: "accept-edits",
          },
          {
            providerId: "command-code",
            model: "model-a",
            reasoningLevel: "high",
            permissionMode: "accept-edits",
          },
        ],
      },
    });
    expect(query.queryByTestId("worker-fallback-inherited")).toBeNull();

    // Click "Inherit global" -> clears project fallbacks and restores Global's 2-entry chain.
    await click(query.getByRole("button", { name: "Inherit global" }));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: null,
    });
    expect(query.getByTestId("worker-fallback-inherited").textContent).toBe(
      "Inherited from Global",
    );
    expect(query.getByTestId("worker-fallback-1-rank").textContent).toBe("#2");

    // Click Set on inherited Global build preset -> whole-preset replacement without copying Global's preset fallback or rotation.
    const buildRow = query.getByTestId("worker-preset-build");
    await click(within(buildRow).getByRole("button", { name: "Set" }));
    expect(rpc.inputsOf("set_project_worker").at(-1)).toEqual({
      projectId: "proj_alpha",
      config: {
        presets: {
          build: {
            providerId: "command-code",
            model: "model-a",
            reasoningLevel: "high",
            permissionMode: "accept-edits",
          },
        },
      },
    });
    const buildFallbackGroup = query.getByRole("group", { name: "Fallback for build" });
    expect(
      within(buildFallbackGroup).getByTestId("worker-preset-build-fallback-inherited").textContent,
    ).toBe("Uses worker fallbacks (command-code / global-fb-1 → command-code / global-fb-2)");
    expect(
      (query.getByTestId("worker-preset-build-rotation") as HTMLSelectElement).value,
    ).toBe("");
  });
});
