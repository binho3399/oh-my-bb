# Changelog

All notable changes to **oh-my-bb** are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

`oh-my-bb` was forked from
[MacHatter1/bb-plugin-orchestrator-mode](https://github.com/MacHatter1/bb-plugin-orchestrator-mode)
v0.1.4 (MIT License). Upstream release history is preserved below.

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
