Run long BB sessions where the main thread reads, plans, asks, delegates, and reviews while child worker threads carry out each unit of work in your checkout or isolated worktrees.

Long-running threads often start out delegating and later drift into editing files, running commands, or patching worker output directly. In `guard` and `block` enforcement levels, a timeline watchdog inspects new work as the conversation continues so direct work is recorded, corrected, or stopped.

## In the composer

Toggle orchestrator mode for the active thread from the composer icon or the **Orchestrator mode** item in the `+` menu. While enabled, the toggle shows the enforcement level and caught violation count, and the dropdown beside it lists recent direct work with a **Turn off** button. In the root new-thread composer, the switch sets the default for qualifying new root threads created at a user-initiated dispatch without affecting existing threads, child workers, or side chats.

## Delegation and review

Enabled sessions receive a delegation contract plus the `orchestrator_delegate` and `orchestrator_review` tools. Give each worker a self-contained brief, run independent units in parallel, choose `shared` or `worktree` execution, and pin a provider, model, reasoning level, or preset per unit or per project scope. Ordered fallback chains (up to 5 entries, worker-level or per-preset) and model rotation modes (`sequential`, `round-robin`, `round-robin-global`, `round-robin-fallbacks`) distribute delegations or automatically retry failed workers across both synchronous and asynchronous (`waitForResult: false`) delegations. Every worker whose result you use requires a verdict via `orchestrator_review`, and `verify: true` spawns an independent check unit that reports pass or fail.

## Enforcement and limits

- `instruct` injects the contract without checking timeline activity.
- `guard` (default) records direct work and sends corrective reminders up to a configurable cap (tracked separately for direct work and unjudged workers).
- `block` also stops the offending turn once direct work is detected.

Recognised read-only shell commands are allowed by default unless disabled or running under the `delegate-only` contract preset. Because BB does not expose a pre-tool-call veto, `block` detects and stops after work starts, so this plugin is a workflow coordination aid rather than a security boundary.

## CLI, settings, and compatibility

The `bb orchestrator-mode` CLI provides `status`, `delegate`, `on`, `off`, `scope`, `violations`, `default`, `worker`, and `contract`, all supporting `--json`. Settings resolve per project over Global defaults under **Settings > Installed plugins > oh-my-bb**.

**Runtime conflict notice:** `oh-my-bb` keeps the `orchestrator_delegate` and `orchestrator_review` tool names and the `bb orchestrator-mode` CLI namespace for drop-in workflow compatibility. Across plugins, BB keeps the earlier plugin's tool registrations: if `orchestrator-mode` is enabled first, `oh-my-bb`'s duplicate tools are dropped and BB reports the reason in `oh-my-bb`'s plugin status detail. Disable `orchestrator-mode` (`bb plugin disable orchestrator-mode`) before enabling `oh-my-bb`.

Requires BB 0.44+ and Plugin SDK 0.5.29+. Forked from [bb-plugin-orchestrator-mode](https://github.com/MacHatter1/bb-plugin-orchestrator-mode) (v0.1.4) and licensed under MIT.
