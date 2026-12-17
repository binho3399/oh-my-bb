# Changelog

All notable changes to **oh-my-bb** are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

`oh-my-bb` was forked from
[MacHatter1/bb-plugin-orchestrator-mode](https://github.com/MacHatter1/bb-plugin-orchestrator-mode)
v0.1.4 (MIT License). Upstream release history is preserved below.

## [Unreleased]

## [0.3.1] - 2026-12-17

### Added

- Global cross-project round-robin model rotation mode
  (`modelRotation: "round-robin-global"`, UI label `"Round-robin all (global)"`)
  at both worker and per-preset (`build`, `review`, `research`) scope:
  - Shares one in-memory rotation counter per preset across all projects
    (`global-shared:${preset ?? "default"}`) so delegations across different
    projects rotate sequentially through the deduplicated
    `[primary, ...fallbacks]` ring, while keeping counters independent per
    preset and isolated from per-project `"round-robin"` cursors
    (`project:${projectId ?? "global"}:${preset ?? "default"}`).
  - Preserves call-level `provider`/`providerId`/`model` override handling
    (disabling primary rotation under `flexible` policy for that delegation) as
    well as synchronous and asynchronous (`waitForResult: false`) ring fallback
    retries.
  - Adds `bb orchestrator-mode worker --rotation round-robin-global` CLI
    support (worker level and `--preset <name>`), Settings UI selector and
    Global inheritance display (`Inherit (Round-robin all (global))`), and
    updated documentation and unit/integration/UI tests.

## [0.3.0] - 2026-12-17

### Added

- Ordered multi-fallback chains (`fallbacks`, up to `MAX_FALLBACKS = 5` entries)
  at both worker level and per preset (`build`, `review`, `research`). Chains
  are stored in a backwards-compatible canonical sparse format (`0` entries
  omits both `fallback` and `fallbacks`; `1` entry stores only `fallback`;
  `2..5` entries store `fallback` mirrored to `fallbacks[0]` alongside
  `fallbacks`), read with `fallbacks` taking precedence over legacy `fallback`,
  and resolved with project-over-global precedence (a project `fallbacks` chain
  or complete `fallback` pair replaces the global worker chain, a legacy partial
  project `fallback` patch merges over global `fallback`, and a project preset
  replaces the Global preset of the same kind as a whole including its fallback
  chain and rotation).
- Model rotation modes (`modelRotation`: `sequential`, `round-robin`,
  `round-robin-fallbacks`) at both worker and per-preset scope:
  - `sequential` (default) always starts on the primary model and walks the
    fallback chain in order on failure;
  - `round-robin` rotates consecutive delegations across a deduplicated
    `[primary, ...fallbacks]` ring and falls back along the rest of the ring on
    failure;
  - `round-robin-fallbacks` always starts on the primary model and lazily
    advances a separate fallback cursor only when the primary actually fails
    (with 2+ fallbacks configured).
  Rotation cursors live in memory per scope (`${projectId ?? "global"}:${preset ?? "default"}`,
  plus `:fallbacks` for `round-robin-fallbacks`), increment synchronously before
  spawning so parallel fan-outs receive distinct consecutive indices, and clear
  on plugin dispose. Under `flexible` model policy, call-level
  `provider`/`providerId` or `model` overrides disable primary rotation for that
  delegation.
- Multi-hop synchronous fallback retry and automatic asynchronous fallback:
  - Synchronous delegations (`waitForResult` omitted or `true`) walk the
    resolved candidate plan under one shared total timeout deadline
    (`timeoutSeconds`, 10–3,600s, default 900s), issuing a best-effort
    `threads.stop` on each failed worker before spawning the next retry so
    `provider-retry` cannot revive or double-run it, reusing `workerEnvironmentId`
    (same checkout or worktree), and chaining `supersededBy` across attempts.
  - Asynchronous delegations (`waitForResult: false`) now retry spawn failures
    before returning and register remaining candidates for automatic fallback on
    `thread.failed`: the handler deduplicates concurrent failure events,
    best-effort stops the failed worker, reuses `workerEnvironmentId`, chains
    `supersededBy` across multi-hop retries, falls back to combined failure
    reporting and `checkReviews` when all candidates are exhausted, and cleans
    up pending plans on `thread.idle`, `thread.deleted`, `thread.archived`, and
    `onDispose`.
- On-demand single-flight provider catalog refresh on cache misses during
  save-time validation and delegation, preserving the cached catalog on refresh
  failure and publishing `STATE_CHANGED` only when discovered providers/models
  actually change.
- `bb orchestrator-mode worker` CLI additions for fallback chains and rotation:
  `--add-fallback` (appends a complete `--fallback-provider` +
  `--fallback-model` entry up to 5), `--remove-fallback <index>` (1-based),
  `--rotation <sequential|round-robin|round-robin-fallbacks>`, and
  `--clear-rotation`, all working at worker level and with `--preset <name>`.
  `worker`, `status`, and `scope --project` text output now show numbered
  multi-fallback chains (`Fallback chain (N):`), non-default `Model rotation:`,
  and per-preset fallback chains and rotation overrides.
- Settings UI support for ordered fallback chains and model rotation at both
  worker and preset levels: numbered fallback rows with reorder (`↑`/`↓`),
  **Remove**, and **+ Add fallback** up to 5 entries (`Maximum 5 fallbacks
  reached`), inline partial-override warnings when incomplete stored fallbacks
  are present, and a **Model rotation** selector (`Sequential`,
  `Round-robin all`, `Round-robin fallbacks`) with Global inheritance display
  (`Inherit (<mode>)`, `Inherit global`, `Inherited from Global`, `overrides
  Global`) in project scope.

### Changed

- Bounded `workerBudget` contract summaries (capping single-fallback labels and
  multi-fallback lists with `+N more` and summarizing per-preset fallback chains
  and rotation overrides in one sentence) so every contract combination stays
  safely under `configure`'s 4096-character instruction limit.
- `bb orchestrator-mode worker --clear` and
  `bb orchestrator-mode scope --project <id> --clear-worker` now clear the
  worker execution, fallback chain, and rotation override while keeping stored
  presets. `worker` also rejects conflicting flag combinations involving
  `--add-fallback`, `--remove-fallback`, `--rotation`, and `--clear-rotation`.

## [0.2.1] - 2026-12-16

### Fixed

- Prevented explicitly disabled threads from being re-enabled by
  `defaultForNewThreads` after KV state eviction (budget pruning) or
  archive/unarchive: `resolveThreadState` now distinguishes an explicit
  `{ enabled: false }` thread metadata mirror from an absent mirror and from
  transient metadata read errors, and explicit `setEnabled(threadId, false)`
  always persists the off mirror even before first dispatch.
- Eliminated async race conditions between `setEnabled(false)` and in-flight
  `message.dispatch` default application, evicted-mirror recovery, and
  out-of-order `syncMirror` writes by serializing per-thread mirror writes,
  reading latest authoritative KV state, and guarding default/recovery writes
  when a row already exists.
- Fixed composer toggle and **Turn off** UI reliability: added explicit
  `type="button"` to composer buttons so they never submit an enclosing form,
  guarded `OrchestratorHost` against stale `get_state` / `get_default` reloads
  and duplicate clicks while a toggle is in flight, and wired the details
  popover's **Turn off** button directly to `setEnabled(false)`.
- Updated `get_state` RPC and `bb orchestrator-mode status` to fall back
  read-only to an enabled thread mirror when the KV row was evicted or archived,
  keeping UI state aligned with active enforcement.

## [0.2.0] - 2026-12-14

### Added

- Per-preset (per-lane) worker fallback (`presets.<name>.fallback`): each saved
  preset (`build`, `review`, `research`) can configure its own fallback target.
  A failed delegation naming a preset retries once on that preset's fallback
  when configured, otherwise on the worker-level fallback, keeping the lane's
  reasoning level and permission mode unless the fallback sets them.
- `worker` CLI support for per-preset fallbacks:
  `bb orchestrator-mode worker --preset <name> --fallback-provider <id> --fallback-model <id> [--fallback-permission <mode>]`
  sets or patches a preset's fallback (creating the preset if missing; the
  merged fallback must include both provider and model, so a single
  `--fallback-*` flag can patch an existing fallback while an incomplete patch
  with no stored fallback fails with `invalid_fallback`), and
  `--preset <name> --clear-fallback` clears only that preset's fallback
  (removing a fallback-only preset cleanly). `worker`, `status`, and
  `scope --project` text output now show worker-level and per-preset fallbacks,
  and `worker --json` includes `presets.<name>.fallback`.
- Settings UI per-preset **Fallback** control under **Presets** showing
  inherited (`Uses worker fallback (...)` or `Inherited from Global`), set
  (catalog-backed provider/model selects with no reasoning or tier controls,
  storing only `providerId`, `model`, and optional `permissionMode` — matching
  the RPC and CLI write paths — alongside a
  `Retries keep this lane's reasoning (<reasoning>)` hint and a
  capability-aware permission select), fallback-only preset hint, and **Clear**
  states without altering preset execution, other presets, or top-level worker
  settings.
- Contract sentence in `workerBudget` when any stored kind defines its own
  fallback (`Saved kinds with their own fallback retry on it instead.` or
  `Saved kinds with their own fallback retry once on it.`).

### Changed

- Because project-scope presets replace the Global preset of the same kind as a
  whole, per-preset fallbacks follow the same rule (no field-wise fallback
  inheritance): a project preset without its own fallback retries on the
  effective worker-level fallback rather than the Global preset's fallback.
- Saving a fallback (at global or project scope, validating every effective
  preset after merging with Global) now checks that the merged fallback's
  `model` belongs to its `providerId` once the catalog is known and validates
  its effective retry permission against the fallback provider's supported
  permission modes, rejecting unsupported modes:
  - preset fallback: `fallback.permissionMode`, else preset `permissionMode`,
    else worker `permissionMode`;
  - worker-level fallback: `fallback.permissionMode`, else worker
    `permissionMode` (and for each preset without its own fallback,
    `workerFallback.permissionMode`, else preset `permissionMode`, else worker
    `permissionMode`).
  Warnings are logged, returned in the RPC response (`warnings`), and printed
  as `Warning:` lines on `stderr` by the CLI (for both reads and writes, in
  both text and `--json` modes) in non-blocking cases: when the provider
  catalog cannot be read while saving a new or changed fallback (skipping
  model-to-provider verification; unchanged fallbacks no longer emit a
  redundant warning before catalog load), when an unrelated save re-saves an
  unchanged stored `(providerId, model)` pair whose provider is currently
  unavailable or unlisted (also skipping the capability check when its
  effective `permissionMode` is unchanged, while newly entered or changed
  values remain fail-closed), and when provider capabilities cannot be read or
  a provider reports no supported `permissionModes` (skipping `permissionMode`
  verification).
- Multi-provider shared model IDs and explicit `(providerId, model)` pair
  preservation:
  - When multiple available providers serve the same model ID, explicit
    `(providerId, model)` pairs offered by the named provider are preserved
    across load, save, validation, delegation, and fallback retries instead of
    being rewritten to the first catalog owner. Model-only entries still
    resolve to the first catalog owner, and legacy mismatches (an available
    provider that does not serve the named model) resolve to the first catalog
    owner with a logged warning.
  - When a stored record names both `providerId` and `model` in the same
    record and that provider is currently unavailable (`available: false`) or
    not listed in the catalog, the stored pair is kept exactly as stored with
    a warning at every level (worker, worker fallback, preset, preset
    fallback, and project scope) rather than dropped or reassigned to another
    provider. Read surfaces mark kept unavailable pairs immediately without
    needing a save: `worker`, `status`, and `scope` CLI text output — and the
    `worker` description string inside `scope --json` — appends
    `(provider unavailable)` / `(provider not in catalog)`, all CLI `Warning:`
    lines (reads and writes, text and `--json`) are emitted on `stderr` so
    `worker --json`, `status --json`, and `scope --json` preserve their pure
    base JSON shapes on `stdout`, and Settings renders the same inline
    marker. Cross-source merges (per-call `model` overrides, model-only
    fallbacks over an unavailable primary, and project/global merges where
    `providerId` and `model` come from different layers) keep any provider
    that offers the model and fall back to the model's first catalog owner
    only when the named provider does not offer it (including when the
    inherited provider is unavailable), instead of staying pinned to a dead
    provider. Save-time preset validation uses the same
    `effectivePrimaryExecution` layer merge as delegation so effective
    provider/permission mismatches are refused on save. Unrelated edits that
    re-save an unchanged stored unavailable pair are allowed with a warning,
    while newly entered pairs on an unavailable or unlisted provider remain
    refused once the catalog is loaded. At use time, whenever a delegation
    call names a provider or model, the resulting primary is validated
    pre-spawn and fails closed without retrying on the fallback; an
    un-overridden stored primary on an unavailable provider fails the spawn
    and retries on the fallback, and any refusal or failure inside
    `retryOnFallback` (unavailable fallback provider, unsupported fallback
    permission mode, failed retry spawn, or failed superseded-state write)
    includes the failed primary worker's thread ID when one ran (so a verdict
    can still be recorded), plus the running retry worker's thread ID when the
    retry already spawned before the superseded-state write failed, or the
    primary's start-failure reason when the primary never started.
- Preset fallbacks (`presets.<name>.fallback`) strip `reasoningLevel` and
  `serviceTier` both on load (sanitization of stored records) and across all
  write paths (`set_worker_execution` and `set_project_worker` RPCs, CLI, and
  Settings) so retries always keep the lane's reasoning.
- Known limitation (unchanged from base): when a `waitForResult: false`
  delegation's primary spawn fails and retries immediately on the fallback,
  `retryOnFallback` still waits for the retry worker to settle rather than
  returning immediately.
- `bb orchestrator-mode worker --preset <name>` now accepts `--fallback-*` and
  `--clear-fallback` flags (while continuing to refuse `--clear-fallback`
  combined with `--fallback-*`, as well as conflicts with `--clear-preset`,
  `--clear`, and `--clear-all`), and a lone `--fallback-permission` without a
  stored worker-level fallback now fails with `invalid_fallback` instead of
  being silently ignored.

## [0.1.0] - 2026-12-13

Initial `oh-my-bb` release, forked from `bb-plugin-orchestrator-mode` v0.1.4
with full security/reliability audit fixes and BB marketplace packaging.

### Added

- Repackage as `bb-plugin-oh-my-bb` (derived BB plugin ID `oh-my-bb`) with
  original `assets/icon.svg` and `docs/logo.svg`, marketplace metadata
  (`bbMarketplace`, `keywords`, `PLUGIN_OVERVIEW.md`), `NOTICE` upstream
  attribution, `PUBLISHING.md` release checklist, `check` / `release:check` npm
  scripts, and GitHub Actions CI (`.github/workflows/ci.yml`).
- Keep `orchestrator_delegate`, `orchestrator_review`, and the
  `bb orchestrator-mode` CLI namespace for drop-in workflow compatibility (do
  not enable alongside upstream `orchestrator-mode`).
- Rename bundled skill to `skills/oh-my-bb/SKILL.md` and update icon glyph
  namespace to `oh-my-bb/hub`.
- Add `worker --clear-all`, which resets the worker execution, fallback and
  presets.
- Add a compact enforcement and violation status indicator on the composer
  toggle button (displaying the caught count, or `9+` above nine) and in
  compact composer layouts where action buttons are hidden.
- Log info completion lines when the one-shot `worker-catalog` and
  `queue-recovery` startup services finish.

### Changed

- Lower per-thread delegation caps and cap persisted text: retain up to 30
  delegations per thread (keeping up to 60 unsettled or verdict-owed records
  ahead of settled history), cap seen timeline row IDs at 50, and cap stored
  delegation `task`, `notes` and `failure` text at 300 characters with an
  ellipsis.
- `worker --clear` and `scope --project <id> --clear-worker` now clear only the
  worker execution and fallback while keeping stored presets; `worker` CLI now
  refuses conflicting flag combinations (`--clear-all` with any other flag;
  `--clear` with execution, fallback or preset flags; `--preset` with
  `--clear-preset`, `--fallback-*` or `--clear-fallback`; `--clear-preset` with
  execution or fallback flags; and `--clear-fallback` with `--fallback-*`).
- Pinned model policy also refuses `permissionMode` on a delegation, alongside
  `model`, `provider` and `reasoning`; presets may still carry a permission.
- Tighten caller and worker security checks: `delegate` requires a known calling
  thread (`--thread` is refused without a caller or when it does not match the
  caller); recorded workers are refused as callers for delegation
  (`orchestrator_delegate` and CLI `delegate`) and state-changing CLI writes
  (`scope` writes, `default on|off`, `worker` writes, `violations --clear`, and
  `contract --rules`/`--clear-rules`), and `on` refuses any recorded worker as
  its target thread (even when a human passes `--thread <worker-id>`); `on`,
  `off`, `violations --clear`, and `contract` writes (`--rules`/`--clear-rules`)
  restrict `--thread` to the calling thread when a caller is known (humans
  using the no-thread CLI keep `--thread <id>`, while `on` still refuses
  recorded workers); caller verification fails closed with a `"Could not verify
  caller …"` error when thread metadata cannot be read.
- Validate worker `permissionMode` against provider capabilities on config
  writes (`worker` CLI, `scope --project`, and settings RPCs) as well as at
  delegation and fallback retry time, refusing unsupported modes with an error
  naming the preset or context and the provider's supported modes, and allowing
  the call with a logged warning when capabilities cannot be read.
- Under the `delegate-only` contract preset, the watchdog now disallows
  read-only shell commands even when `allowReadCommands` is enabled.
- `orchestrator_review` now refuses to record a verdict while a worker is still
  running (syncing settled `idle`/`error` status if already finished on the
  host), and retention refuses to archive unsettled workers.
- Direct-work and unjudged-worker nudges now use separate counters, each capped
  at `maxNudges` (migrating legacy `nudgeCount` into `violationNudges` without
  persisting `nudgeCount`), and Settings' **Reminders per thread** help text
  describes the separate counters.
- Worktree delegations now branch from the orchestrator's current named branch
  when known, falling back to the project's default branch otherwise.
- Make Settings permission controls capability-aware: the permission select
  offers only modes the provider supports plus **Inherit** (or
  `Inherit (<mode>)`), shows an inline warning for an unsupported stored value,
  and clamps or clears the stored permission when changing provider or model;
  newly created `Review` and `Research` presets use the provider's
  least-privileged supported mode (`accept-edits` < `auto` < `full`), or
  **Inherit** when capabilities are unknown (while `Build`, execution and
  fallback start at the machine ceiling, clamped if unsupported).

### Fixed

- Guarantee state pruning never exceeds `MAX_THREADS` (300) or
  `MAX_STATE_BYTES` (192 KiB) via five ordered stages preserving protected
  threads and in-flight/verdict-owed delegations through stages 1–4: (1) drop
  unprotected disabled records with nothing in flight or owed; (2) trim older
  settled delegations (keeping a 5-item recent tail per thread), `seenRowIds`,
  and `violations`; (3) trim remaining settled delegations, oversized
  `lastReviewNudge` (> 200 chars), and `graceTurnIds`; (4) drop
  least-recently-active unprotected enabled threads with nothing in flight or
  owed; (5) last-resort trim/drop logging an error. Evicted enabled threads
  rebuild from their metadata mirror on dispatch, scan or idle without caching
  transient metadata read errors, and both `thread.deleted` and
  `thread.archived` clear the thread's `notEnabled` cache entry unconditionally.
- Stop wiping worker presets when editing execution fields or switching
  execution back to Inherit in settings, make Global **Default** on the last
  remaining preset clear it (`presets: {}`), and show inherited Global worker
  execution, fallback and presets in Project scope while saving only the
  project's own overrides.
- Retry a failed post-spawn KV state write once and fail with `StateWriteError`
  instead of spawning a duplicate fallback worker.
- Stop treating an aborted wait as a result: when the wait for a worker is
  aborted (Stop, a cancelled CLI, a network error), nothing is read,
  auto-archived, verified or retried on a fallback, and any worker status other
  than `idle` or `error` counts as still running, whatever the deadline.
- Mark failed primary workers retried on a fallback as superseded so they owe
  no verdict, run `verify: true` check units on the execution and worktree that
  actually ran after a fallback, and preserve head, tail and the final
  `VERDICT:` line when truncating the verifier brief (original brief and worker
  output) and check reports to 8,000 characters.
- Reconcile phantom in-flight workers whose settle event was missed before
  refusing on the parallel cap and at startup, marking a worker `error` only on
  not-found errors (leaving transient read errors unchanged); record workers
  archived mid-run as `archived` (preserving settled `idle`/`error`), drop
  deleted worker records, and drop an archived orchestrator's state when
  nothing is owed.
- Queue a pending rescan when a timeline scan is requested while one is already
  in flight, and fail closed by recording a violation (while advancing the
  cursor) if classifying a timeline row throws.
- Fix watchdog false negatives: treat `>&file` as a write; refuse `env`
  command-variable assignments (`PATH`, `GIT_CONFIG_*`, `LESSOPEN`,
  `RIPGREP_CONFIG_PATH` and similar), `env -P`, unmodelled `env` options, and
  mutating commands inside `env -S`/`--split-string` (handled linearly over a
  token stream, still depth-capped at 32 and fail-closed without throwing);
  treat unquoted heredocs containing `$(`, backticks or `${` as work; catch
  `fd -x`/`-X` in short-flag clusters, `yq -s`/`--split-exp`,
  `rg --hostname-bin`, `git fsck` prefixes of `--lost-found` and unknown flags
  (allowing only an explicit read-only flag list), and
  `git grep --open-files-in-pager` and its prefixes; treat path-prefixed
  programs (relative paths such as `./evil/npm`, `./node_modules/.bin/tsc` and
  `bin/cat`, traversal paths, nested subpaths and non-system directories such as
  `/tmp/git`) as work with no read-only, help/version, `env` unwrapping or `bb`
  delegation exemptions, keeping basename matching only for direct children of
  trusted system directories (`/bin`, `/usr/bin`, `/usr/local/bin`,
  `/opt/homebrew/bin`, `/usr/sbin`); enforce structural help rules
  (`--help`/`-h`/`--version` make a non-read-only `bb` command read-only only
  with no preceding option token and nothing after it; non-read-only `git`
  subcommands only right after the subcommand; known programs excluding
  wrappers, shell builtins, interactive shells `sh`/`bash`/`zsh`/`fish`, and
  CLIs whose help or version can load repo-controlled config, plugins or
  binaries — `pytest`, `mvn`, `gradle`, `pnpm` (Corepack), `yarn`, `cargo`,
  `rustc`, `poetry`, `make`, `prettier`, `jest` — only in the bare
  `<program> --help|-h|--version` form, keeping `npx <tool> --version` as work;
  and after a subcommand, `--help`/`-h` is read-only only for a per-program
  allowlist of built-in subcommands across 18 CLIs in
  `SUBCOMMAND_HELP_PROGRAMS`, so unknown subcommands, plugin/extension dispatch
  such as `gh` extensions and `kubectl`/`docker`/`brew` plugins,
  `run`/`exec`/`dlx` followed by a script, and unknown or excluded programs
  with `--help`/`--version` count as work);
  restrict `bb orchestrator-mode status` to `--thread`/`-t <value>` and
  `--json`, and restrict `bb git status|diff|branches|files` to their real
  read-only flags; treat capitalised known programs, path-prefixed known
  basenames and builtins (such as `Sudo`, `Xargs`, `Eval` and `Bin/cat`) as
  commands rather than prose.
- Fix watchdog false positives: allow literal `/dev/null` discards (including
  attached forms such as `ls>/dev/null`), fd duplications and closes (`2>&1`,
  `1>&2`, `>&2`, `2>&-`), unquoted `#` comments, ANSI-C `$'…'` and locale
  `$"…"` heredoc delimiters as quoted literal data, `env -u`/`--unset` and
  `-C`/`--chdir` values, `git fsck` with allowlisted read-only flags,
  `git branch` listing flags (including `-l`, `--sort`, `--format`,
  `--points-at` and `--color`/`--no-color`), per-program standalone short
  version flags (`SHORT_VERSION_FLAGS`: 10 `-v` such as `node`/`npm`/`bun` and
  11 `-V` such as `python`/`pip`/`uv`), `bb git status|diff|branches|files` with
  their real
  read-only flags (keeping `bb git log` as work), and additional read-only
  programs and verbs (including `free`).
- Fix Settings and composer UI issues: commit numeric cap fields on blur or
  Enter and revert empty/invalid input instead of writing `0`; ignore stale
  scope load responses and clear unsaved drafts when switching scope; move
  focus into the composer details dialog on open and return focus to the
  trigger on Escape or close.
- Keep `server.ts` out of the frontend bundle.

---

## Upstream history (`bb-plugin-orchestrator-mode`)

### 0.1.4 - 2026-10-18

### Fixed

- Avoid the 30-second startup dependency loop by discovering worker models and
  recovering queues after registration. Preserve saved worker choices until
  discovery succeeds, retry failed reads, and cancel consumers on reload.

### Added

- Add a worker model policy setting — **Per-unit model overrides** in the scope
  editor, `scope --model-policy pinned|flexible` on the CLI. `Flexible` lets a
  delegation pass `model`, `provider` and `reasoning` and keeps the contract's
  "give a hard unit a stronger model" advice. `Pinned` refuses those three and
  says so in the contract, while leaving stored presets reachable.
- Add subagent policies — **Orchestrator subagents** (`read-only` default,
  `all`, `none`; `scope --orchestrator-subagents`) and **Worker subagents**
  (`blocked` default, `allowed`; `scope --worker-subagents`). The watchdog now
  judges identified provider subagents instead of always allowing them. The
  default requires launch-specific read-only provenance, which BB does not yet
  expose; native reading support remains blocked on that upstream metadata.
  Familiar names and cached telemetry grant no trust. Codex coordination stays allowed;
  unrelated task arrays retain normal classification. Legacy opaque OMP calls
  remain unverified work. Every policy is explicit in the contract and grants
  no additional user or parent authority. Blocked workers receive
  an injected rule against starting subagents; BB cannot remove the provider's
  own tool, so it is an instruction rather than enforcement.
- Queue direct child messages while an orchestrator turn is running, using
  BB's persistent queue and delivery when idle. Global/Project settings
  and `scope --child-messages queued|immediate` control the policy. Automatic
  child system notices still use BB's separate delivery path.

### Changed

- Default the worker model policy to `Pinned`, so a delegation can no longer
  upgrade or downgrade a worker on its own. A scope that wants the previous
  behaviour switches to `Flexible`; scopes that never opened the setting now run
  every worker on the stored execution or a stored preset.

### Fixed

- Deliver compatible queued updates from the same child together, preserving
  all content and each child's message order, including interleaved arrivals.
  Recover pending batches on reload and handle concurrent queue changes.
- Preserve the per-turn delegation budget when messages join a running turn
  or wait in the queue; reset it only when a new turn starts.
- Treat a correction sent to a thread this orchestrator owns, including a
  hidden child and a fork, as coordination rather than direct work.

### Contributors

- Thank you [@GantisStorm](https://github.com/GantisStorm) for
  [PR #10](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/10):
  pin worker models to the scope's stored execution, and
  [PR #12](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/12):
  orchestrator and worker subagent policies.
- [@MacHatter1](https://github.com/MacHatter1) contributed queued child
  messages, batched child updates in
  [PR #9](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/9),
  and the startup stall fix in
  [PR #11](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/11).

## 0.1.3 - 2026-10-07

### Fixed

- Remove the draft-text decoration that drew a stray edge inside the composer
  while orchestrator mode was on; the toggle and status banner remain unchanged.

## 0.1.2 - 2026-10-06

### Added

- Per-delegation worker provider, model, reasoning and permission controls,
  with BB's provider/model picker, named execution presets and an optional
  configured retry target.
- Project-scoped settings, worker execution and appended rules, with global
  defaults and explicit inheritance controls.
- Shared, worktree and mixed worker workspaces. Verification workers and
  fallback retries reuse the unit's checkout.
- Recorded worker verdicts through `orchestrator_review` and independent
  verification with `verify: true`.
- Parallel-worker and per-turn delegation caps, worker-retention policies,
  and an inspectable contract with standard, review-heavy and delegate-only
  levels.

### Fixed

- Apply provider/model pins before workers start, with explicit execution
  provenance. Support the native `providerId` alias and CLI `--provider-id`
  and `--providerId` aliases; trim pins and reject blanks, conflicting
  aliases and incompatible provider/model combinations.
- Recognise `bb thread tell`/`message` follow-ups to recorded workers as
  delegation, including literal quoted stdin heredocs, even when read-only
  exploration is disabled.
- Allow literal `2>/dev/null` stderr suppression on read-only commands,
  without allowing output-file redirects or mutating `find` actions.
- Preserve stricter shell classification: writing/execution flags,
  executable substitutions, unsafe wrappers and mixed work chains remain
  work. Git's program-running global options are checked after directory
  and namespace operands, not only before them.
- Share native and CLI worker handling, including project execution,
  caps, verification and retention; preserve delegation in resumed sessions.
- Harden timeline scans against malformed rows, repeated row IDs and
  missing sequence/timing fields. Attribute block-mode intervention to
  the live turn and retain the post-enable grace period.
- Enforce delegation caps and review reminders under concurrency, sanitise
  stored state, and retain workers still owed a verdict within bounded records.
- Keep injected instructions within the 4096-character limit without
  losing the contract tail or supported project-rules append.

### Changed

- Settings resolve through the plugin's Global/Project scope editor rather
  than BB's single-install settings form; unchanged projects inherit defaults.
- Remove the `.github` directory and GitHub Actions workflow. Verification
  remains available through the local test, typecheck and build commands.

### Contributors

- Thank you [@GantisStorm](https://github.com/GantisStorm) for
  [PR #1](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/1):
  worker execution controls, scoped configuration, reviews and verification,
  workspaces, guardrails, and classifier/watchdog hardening.
- [@MacHatter1](https://github.com/MacHatter1) contributed the delegation and
  watchdog usability fixes in
  [PR #4](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/4)
  and release preparation in
  [PR #5](https://github.com/MacHatter1/bb-plugin-orchestrator-mode/pull/5).

## 0.1.1 - 2026-10-05

### Fixed

- Notify running turns when orchestrator mode changes and provide CLI delegation
  for existing or resumed sessions without the native tool.
- Allow read-only `bb provider list` and `bb provider models` commands, including
  chains with `bb status --json`.

## 0.1.0 - 2026-10-01

### Added

- Composer toggle, `+` menu fallback and status strip for orchestrator threads.
- Instructions that limit the orchestrator to reading, planning, asking,
  delegating and reporting, with a tool that creates worker threads.
- `instruct`, `guard` and `block` enforcement levels, configurable read-only
  command handling and a corrective-message cap.
- CLI commands to inspect and change thread mode, clear violations and set the
  default for new threads.
- Repository documentation, a logo using the plugin's delegation icon and an
  MIT licence.

### Changed

- Explain how long-running threads can drift from delegation into direct work,
  and how ongoing watchdog checks help catch that behaviour.

### Fixed

- Read incremental timeline patches and nested work in completed turns so the
  watchdog does not miss direct work.
- Serialize state mutations to retain simultaneous thread choices and worker
  delegation records.
- Count mutating Git command forms and direct image generation as work.
- Share violation clearing between RPC and CLI, and remove unused vendored UI.
- Apply the new-thread default only to qualifying root threads created while
  it is enabled, on a user-initiated dispatch.
- Refresh the metadata mirror from plugin storage before each dispatch.
- Preserve monitoring of state saved by earlier builds.
- Skip historical work and grant grace turns while provider sessions gain the
  orchestrator contract; allow read-only exploration by default.
