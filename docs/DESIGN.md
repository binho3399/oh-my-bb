# Orchestrator Mode design notes

## State and dispatch

The plugin's KV store holds authoritative thread state. The synchronous
`bb.agents.configure` callback reads only the thread metadata mirror. Before
each message dispatch, the plugin refreshes that mirror from its own state;
editing the mirror alone does not disable a tracked thread. A mirror refresh
failure logs a warning and allows dispatch to proceed.

State mutations serialize the complete read, update and write operation, so
parallel worker delegations and changes to different threads do not overwrite
one another. RPC and CLI use the same operation to clear violation records
and correction counters.

The new-thread default records when it was enabled. At dispatch it requires a
thread created at or after that moment, a user initiator, no parent, and an
origin other than the side-chat plugin. Existing stored thread choices win.
Configuration never guesses eligibility from a missing mirror.

State is bounded: the store retains at most 300 threads (`MAX_THREADS`) and
never exceeds 196,608 bytes (`MAX_STATE_BYTES`). Per thread, it retains at most
100 violations (`MAX_VIOLATIONS`), 50 seen timeline row IDs (`MAX_SEEN_ROWS`),
and 30 delegations (`MAX_DELEGATIONS`), keeping unsettled and verdict-owed
delegations ahead of settled history up to 60 (`MAX_UNJUDGED_RETAINED`). Stored
delegation `task`, `notes` and `failure` fields are capped at 300 characters
with an ellipsis (`MAX_STORED_TEXT`). Legacy persisted `nudgeCount` is migrated
into `violationNudges` when split counters are absent and is no longer stored
(the DTO still sums `violationNudges + reviewNudges`).

When the thread cap (`MAX_THREADS`, 300) or byte budget (`MAX_STATE_BYTES`,
196,608) is exceeded, `prune` runs in five ordered stages, preserving protected
threads (`protectedIds` — the thread being written plus `scanning`,
`pendingRescan` and `scanTimers` — and the newest touched thread) and every
in-flight (`status === null`) or verdict-owed delegation through stages 1–4:
1. Drop unprotected disabled records with nothing in flight or owed.
2. Trim older settled delegation history (keeping a 5-item recent tail per
   thread, `RETAINED_SETTLED_IN_SOFT_TRIM`), then `seenRowIds`, then
   `violations` across all threads (disabled before enabled, oldest `touchedAt`
   first).
3. Trim all remaining settled delegations, then oversized `lastReviewNudge`
   (> 200 characters) and `graceTurnIds`.
4. Drop the least-recently-active unprotected enabled threads with nothing in
   flight or owed.
5. Last resort: clear `lastReviewNudge`, trim remaining active delegations, or
   drop any remaining threads (unprotected first, disabled before enabled,
   oldest first) until within both caps, logging an error.

An enabled thread whose record was evicted or is missing is rebuilt from its
metadata mirror on its next dispatch, scan or idle event. Transient metadata
read errors are not cached in the negative `notEnabled` set. Both
`thread.deleted` and `thread.archived` clear that thread's `notEnabled` entry
unconditionally (there is no unarchive event handler, so clearing on archive
ensures a later unarchive re-reads the metadata mirror). These are working
records, not a permanent audit archive. Deleted threads lose their stored state.
Archiving an orchestrator thread drops its state, through the archive handler
only, when nothing is in flight or owed a verdict.

Workers whose idle or failure event was missed are reconciled via `threads.get`
before a delegation is refused on the parallel cap and at startup (after a
15-second startup grace `RECONCILE_GRACE_MS` before trusting `idle`/`error`).
Reconcile leaves status unchanged on transient read errors and marks `error`
only on a not-found error. Archiving a worker settles it if still in flight,
preserving `idle`/`error` or recording `archived` when archived mid-run;
deleting a worker drops its delegation record. The one-shot startup services
(`worker-catalog` and `queue-recovery`) log an info completion line when they
finish.

## Child message queue

`childMessageDelivery` defaults to `queued` and resolves through Global/Project
settings. The dispatch hook returns `wait` for messages from direct children
of an enabled, active orchestrator. It verifies each sender's current parent
through `threads.get`, including every sender in a grouped queue re-attempt.
Groups containing a user, a system notice or an unrelated sender proceed.
Lookup errors fail open, as other dispatch-checkpoint errors do.

BB owns the durable queue, retrying and claims. On queue events, the plugin uses
`queuedMessages.reorder` and `setGroupBoundary` to collect compatible updates
from the leading child into one native group. It preserves each child's order,
including when children are interleaved, and all original row contents. A
per-thread job coalesces concurrent events; dispatch and cancellation prepare
the next leading batch, and startup recovers existing plugin-held rows.

Only direct-child inline rows held by this plugin, without scheduling or failure,
are eligible. User rows, unrelated senders and other waits form boundaries.
Updates from one child with different execution options also form a boundary,
so an earlier incompatible update is never overtaken by that child's later one.
The native boundary setter clears trailing group edges, so the plugin skips
batching when it would split an existing group outside the batch. Its expected
prefix IDs protect against stale claims, deletions and reorders; failures retry
with a fresh queue snapshot up to three times.

The plugin keeps no message copies, delivery timers or queue claims. If an idle
dispatch claims a row before grouping completes, the hook allows one preparatory
wait so the original rows can be requeued and grouped. A persisted wait reason
bounds this extra retry; persistent SDK failures leave the original rows
deliverable individually. Otherwise an idle retry proceeds. Disabling
the mode or choosing `immediate` also releases the hold on recheck. BB's manual
Send-now operation bypasses plugin policy. Only `start-turn` attempts reset the
per-turn delegation budget; waits and `join-turn` attempts retain it.

Automatic child system notices use BB's separate parent-system delivery path,
including when a notice was queued for a pending interaction. That path bypasses
`message.dispatch`, so this policy currently applies to direct child messages.
BB's grouping envelope also requires one sender per group, so reports from
different children remain separate dispatches. Tool results returned by
synchronous delegation are unaffected.

## Session timing and grace turns

Enabling a thread seeds the watchdog's timeline sequence from the existing
head. Older work is not judged. A provider session cannot have its instructions
replaced while it is running, so mode changes send steering messages to active
turns. Idle threads receive session configuration on their next construction.
Some providers retain the original native tool list on resume. The CLI
`bb orchestrator-mode delegate` invokes the same delegation handler and remains
usable in those sessions.

The watchdog therefore grants one grace turn when enabled while idle. When
enabled during an active turn, it grants that turn and one subsequent turn.
These turns advance tracking without being classified as violations. A
session constructed with the contract can begin delegating before the watchdog
starts judging its work.

## Work classification

The classifier in `shared.ts` looks at timeline rows, rather than intercepting
tool calls. Scans consume full rows or incremental `delta.upsertRows` patches
and request nested rows so completed turn summaries still expose their work.
File changes and image generation count as work. Command rows count unless they
delegate through the plugin CLI or the read-only command setting allows them.
Delegation command checks respect quoted briefs and reject executable
substitutions, output redirections and mixed chains that perform direct work.
Worker follow-ups through `bb thread tell`/`message` are delegation only when
the literal target ID is in this parent's retained delegation records, even
when read-only exploration is disabled. The watchdog refreshes that worker
list after reading the timeline so newly recorded workers are included.
Quoted stdin heredocs (including tab-stripping `<<-`) are read as literal
message data; unquoted, unfinished or unsupported heredocs remain work.
Generic tool rows are classified using
their names; this is a heuristic, not a complete description of their effects.

Recognised research includes reads, searches, web fetches, plans and questions.
Native subagent launches resolve through `orchestratorSubagents`. Provider
identity scopes the compatibility adapters: BB 0.46.1's Claude display detail
retains the requested role, and Codex's fixed presentation labels distinguish
launches from waiting, messaging, resuming and closing. Display names never grant
read-only access. BB currently supplies no launch-bound resolved definition,
capabilities or revision. Its context API returns stored usage telemetry, which
can predate a custom override or a session change. Even a cached `built-in`
entry therefore grants no exemption. Native reading support remains blocked
on upstream provenance; all unverified launches stay conservative.
Identified OMP `task` tools carry task arrays, but unrelated tools with the same
argument key retain normal classification. Legacy OMP calls named only `other`
cannot prove tool identity; opaque task-shaped calls remain unverified work
under every policy. These limits avoid guessing permissions from payloads.

Shell read-only checks reject writes through redirection and mutating command
chains. Unquoted `#` comments are stripped before judging. Any literal discard
to `/dev/null` (`>`, `>>`, `1>`, `2>`, `&>`, `&>>`, including attached forms
such as `ls>/dev/null` and `ls&>/dev/null`) and fd duplication or closing
(`2>&1`, `1>&2`, `>&2`, `2>&-`) are allowed when every command only reads;
`>&file` and other redirects count as work. Quoted-delimiter heredocs (`'…'`,
`"…"`, ANSI-C `$'…'`, locale `$"…"` and backslash-escaped delimiters) count as
quoted and are stripped as literal data (failing closed on unsupported or
unterminated escapes, `\n`, `\r` or NUL), while unquoted heredocs are scanned
linearly and fail closed as work if their body contains `$(`, backticks or `${`
(or if malformed or unterminated). Path-prefixed programs fail closed as work
for read-only, help/version, `env` unwrapping and `bb` delegation checks unless
the program is a bare name or a direct child of a trusted system binary
directory in `TRUSTED_SYSTEM_BIN_DIRS` (`/bin`, `/usr/bin`, `/usr/local/bin`,
`/opt/homebrew/bin`, `/usr/sbin`); relative paths (`./evil/npm`,
`./node_modules/.bin/tsc`, `bin/cat`), traversal paths, nested subpaths and
non-system directories (`/tmp/git`) get no exemptions (while title-row
detection still inspects basenames so capitalised path commands such as
`Bin/cat f` are recognised as shell commands, not prose). Structural help and
version rule: `--help`, `-h` and `--version` make a non-read-only `bb` command
read-only only when no option token precedes the help/version flag (positional
subcommand words are allowed) and nothing follows it; for non-read-only `git`
subcommands, they count only right after the subcommand (`git commit --help`).
For other known programs (`PLAUSIBLE_PROGRAMS`, excluding wrappers, shell
builtins, interactive shells `sh`/`bash`/`zsh`/`fish`, and CLIs whose help or
version can run repo-controlled config, plugins or binaries — `pytest`, `mvn`,
`gradle`, `pnpm` (Corepack), `yarn`, `cargo`, `rustc`, `poetry`, `make`,
`prettier`, `jest` — in `NO_HELP_EXEMPT_PROGRAMS`), a bare single-argument
`--help`, `-h`, `--version`, or that program's exact standalone short version
flag in `SHORT_VERSION_FLAGS` (10 `-v`: `node`, `npm`, `npx`, `bun`, `tsc`,
`eslint`, `docker`, `podman`, `brew`, `terraform`; 11 `-V`: `python`,
`python3`, `pip`, `pip3`, `uv`, `deno`, `ruff`, `mypy`, `curl`, `wget`, `ssh`)
stays read-only (`npx <tool> --version` stays work). After a subcommand
(`args.length === 2`), `--help` or `-h` is read-only only for a per-program
allowlist of built-in subcommands in `SUBCOMMAND_HELP_PROGRAMS` (18 CLIs:
`npm`, `go`, `gh`, `glab`, `docker`, `podman`, `kubectl`, `helm`, `terraform`,
`aws`, `gcloud`, `az`, `brew`, `apt`, `apt-get`, `pip`, `pip3`, `uv`, e.g.
`npm install --help`; `go` is retained because `GOTOOLCHAIN=auto` fetches only
checksum-verified official toolchains rather than running repo code); unknown
subcommands, plugin/extension dispatch (`gh` extensions,
`kubectl`/`docker`/`brew` plugins), `run`/`exec`/`dlx` followed by a script,
and unknown or excluded programs with `--help`/`--version` fail closed as work.
Delegation commands may
end with `2>/dev/null` or `2>&1 | tail -N` / `| head -N`.

Recognised read-only programs include `cd`, `cut`, `tr`, `free`, `sort` without
`-o`/`--output`/`--compress-program`, and `uniq` with at most one file;
read-only `bb orchestrator-mode` verbs without write flags (`status`,
`violations` and `contract` accept only `--thread`/`-t <value>` and `--json`;
`scope` accepts only `--global`, `--json` and `--project <value>`; `worker` and
`default` accept only `--json`), `bb plugin config <id>` without `set`/`unset`,
`bb memory search|get|list`, `bb git status|diff|branches|files` only with
their real read-only flags (plus at most one positional: `status` accepts
`--json` and `--merge-base-branch`; `diff` accepts `--json`, `--target`,
`--merge-base-branch` and `--sha`; `branches` accepts `--json`, `--query` and
`--limit`; `files` accepts `--ignore-whitespace`, `--json`, `--target`,
`--merge-base-branch` and `--sha`; `bb git log` remains work), `git fsck` only
with an explicit allowlist of read-only flags (`-v` repeats plus
`GIT_FSCK_READ_ONLY_FLAGS`; prefixes of `--lost-found`/`--no-lost-found` and
unknown flags count as work), `git branch` with listing flags only (`--list`,
`--all`, `--remotes`, `--verbose`, `--show-current`, `-a`/`-r`/`-v`/`-l`,
`--sort`, `--format`, `--merged`/`--no-merged`/`--contains`/`--points-at`,
`--color`/`--no-color`), `git stash list|show`, `git worktree
list` and `git grep` without `-O` or `--open-files-in-pager` (including
prefixes such as `--open`, with or without `=`) are also reads. Mutating
program flags are refused, including `find` write/exec actions, `fd -x`/`-X`
(even in short-flag clusters such as `-Hx`), `yq -i`/`-s`/`--split-exp`/`--split-exp-file`,
`rg --pre`/`--hostname-bin`, `tree -o`, `file -C` and `less -o`/`-O`
(accounting for value-taking short flags so attached values are not misread as
flags). Under `env`, `-u`/`--unset` and `-C`/`--chdir` take values,
`-S`/`--split-string` (separate, `=`, attached or clustered) is handled in
linear time via a stack-backed token stream (`TokenStream`) and single-pass
`splitEnvString` without copying or re-joining remaining tokens, `-P`,
unmodelled options, unclosed quotes, live substitutions, shell control/redirect
characters and inline assignments of command variables (`PATH`, `PAGER`,
`LD_PRELOAD`, `GIT_CONFIG_*`, `LESSOPEN`, `RIPGREP_CONFIG_PATH` and similar)
fail closed as work, and nested `env`/`-S` unwrapping is depth-capped at 32
(`MAX_ENV_DEPTH`) and character-capped. `isReadOnlyCommand` never throws and
fails closed as work. Capitalised known programs and shell builtins (such as
`Sudo`, `Xargs` or `Eval`) are classified as commands rather than provider title
prose. Consult `isReadOnlyCommand` and its tests for the exact recognised
commands.
Mixed Git subcommands require recognised query forms: listing branches or
tags, inspecting remotes and showing reflogs. Creating or deleting branches
and tags, changing remotes and rewriting reflogs count as work.

Under `delegate-only`, the watchdog disallows read-only shell commands even when
`allowReadCommands` is enabled. If classifying a timeline row throws, the
watchdog fails closed and records a violation (`classifier error on <row.id>`)
while still advancing `lastSeq` so scanning does not wedge.

In `instruct`, no watchdog classification runs. In `guard`, new violations are
recorded and the thread receives corrective messages up to the nudge cap, with
at most one nudge per offending turn. Direct-work and unjudged-worker (review
gate) nudges keep separate budgets, each capped at `maxNudges`; `status` reports the split. In `block`, the plugin also asks BB to
stop the offending turn, at most once per turn, even after the nudge cap.

Thread events coalesce scans with a 750 ms delay; idle events use 250 ms. If a
scan is requested for a thread while one is already in flight, the thread is
added to `pendingRescan` so a follow-up scan runs immediately when the active
scan completes (and `inFlightThreads` protects those threads during pruning).
These are scheduling delays, not a guaranteed detection latency. Timeline
access, scan duration and BB's stop handling add time. A write can complete
before the stop request. This plugin is a coordination aid, not a security
boundary.

## Worker lifecycle

`orchestrator_delegate` and the `delegate` CLI create a child without passing
the parent's conversation. Shared workers reuse the parent's environment;
worktree workers receive their own checkout, branched from the orchestrator's
current named branch when readable from its environment (falling back to the
project's default branch otherwise). Workers do not inherit the
new-root-thread default.

Caller and worker security checks guard delegation, mode toggles and state writes:
- The `delegate` CLI requires a known calling thread (`ctx.threadId`); `--thread`
  is refused without a caller or when it does not match the caller.
- Recorded workers (present in stored delegations or stamped with `workerFor`
  plugin metadata) are refused as callers for `orchestrator_delegate`, CLI
  `delegate`, and state-changing CLI writes: `scope` writes, `default on|off`,
  `worker` writes, `violations --clear`, and `contract --rules`/`--clear-rules`.
  `bb orchestrator-mode on` refuses any recorded worker as its target thread,
  even when invoked by a human with `--thread <worker-id>`.
- `on`, `off`, `violations --clear`, and `contract` writes (`--rules`/
  `--clear-rules`) restrict `--thread` to the calling thread when a caller is
  known (`X == caller`); humans running the CLI without a thread context keep
  `--thread <id>` support (while `on` still refuses any recorded worker as the
  target).
- Caller verification (`isRecordedWorker`) fails closed if thread metadata
  cannot be read, throwing `caller_verification_failed` (`Could not verify
  caller <id>; refusing to proceed because worker status could not be
  confirmed.`).
- `scope --project <id> --clear-worker` clears only the project's worker
  execution, fallback chain and rotation override, keeping project presets. The
  `worker` CLI refuses conflicting flag combinations (`--clear-all` with any
  other flag; `--clear` with execution/fallback/rotation/preset flags;
  `--preset` with `--clear-preset`; `--clear-preset` with
  execution/fallback/rotation flags; `--clear-fallback` with `--fallback-*`,
  `--add-fallback`, or `--remove-fallback`; `--add-fallback` with
  `--remove-fallback`; `--remove-fallback` with `--fallback-*`; `--rotation`
  with `--clear-rotation`). With `--preset <name>`, execution, fallback
  (`--fallback-provider`, `--fallback-model`, `--fallback-permission`,
  `--add-fallback`, `--remove-fallback <1-based-index>`, `--clear-fallback`),
  and rotation (`--rotation <sequential|round-robin|round-robin-global|round-robin-fallbacks>`,
  `--clear-rotation`) flags apply to that named preset (creating it if missing,
  and removing the preset if clearing leaves it empty). `--fallback-*` without
  `--add-fallback` patches entry 1 (`list[0]`, preserving any subsequent chain
  entries), while `--add-fallback` appends a new complete entry up to
  `MAX_FALLBACKS` (5) and `--remove-fallback` deletes a 1-based index;
  incomplete pairs, out-of-range or non-integer indices, and overflow past
  `MAX_FALLBACKS` fail with `invalid_fallback` at both worker and preset levels.

Optional `provider` (alias `providerId`) and `model` pins (CLI: `--provider`
and `--model`) are trimmed and validated at the input boundary. Conflicting
provider aliases or a model incompatible with a pinned provider are refused.
Execution is passed to `threads.spawn` with explicit provenance, before the
worker's first turn, never through a later update. Omitted fields resolve
through presets, scoped worker settings and BB's defaults. The plugin checks
its provider/model catalog and BB validates availability. Provider
permission-mode support (`capabilities.permissionModes`) is also validated on
config writes (`worker` CLI, `scope --project`, and the `set_worker_execution`
and `set_project_worker` settings RPCs — validating every effective preset
after merging project overrides over Global) and at delegation and fallback
retry time: saving a fallback chain enforces `MAX_FALLBACKS` (5) and complete
`(providerId, model)` pairs (except a legacy partial single-entry project
fallback patch), verifies that each merged fallback's `model`
belongs to its `providerId` once the catalog is known, and validates its
effective retry permission against the fallback provider's supported modes —
for a preset fallback, `fallback.permissionMode`, else the preset's
`permissionMode`, else the worker's `permissionMode`; for a worker-level
fallback, `fallback.permissionMode`, else the worker's `permissionMode`, and
for each preset without its own fallback chain, `workerFallback.permissionMode`,
else the preset's `permissionMode`, else the worker's `permissionMode` — and an
unsupported `permissionMode` is refused with an error naming the context
(such as `worker execution`, `worker fallback`, `preset "<name>"`, or
`preset "<name>" fallback`) and the provider's supported modes. Warnings are logged, returned in optional RPC
`warnings`, and printed as `Warning:` lines on `stderr` in CLI output (both
text and `--json` modes, for reads and writes alike, keeping `stdout` pure) in
non-blocking cases: when the provider catalog cannot be read while saving a
new or changed fallback (skipping model-to-provider verification), when an
unrelated write re-saves an unchanged stored `(providerId, model)` pair whose
provider is currently unavailable or unlisted (skipping catalog verification
and, when the effective `permissionMode` is also unchanged, skipping the
capability check for that preserved pair), and when provider capabilities
cannot be read or a provider reports no supported `permissionModes` (skipping
`permissionMode` verification), so transient host failures, unavailable
providers, or capability-less providers do not block writes or delegations.
Newly entered or changed `permissionMode` values keep the fail-closed rule. A failed
spawn creates no delegation record and is never retried unpinned; a configured
retry target may still apply. After a spawn succeeds, recording the worker in
KV retries once on write failure and throws `StateWriteError` (which is not
retried on the fallback) rather than spawning a duplicate worker.

The tool waits by default, reports the settled status and returns up to 12,000
characters of final output. With `waitForResult: false`, it returns the worker
ID immediately. A timeout reports status without stopping the worker. Open or
inspect the worker later to finish reviewing its work.

Only the first 300 characters (with ellipsis) of a delegation brief, review
notes and failure text are retained in the parent's delegation record. The full
brief is sent to the worker. Hidden workers are omitted from the sidebar; the
delegation result still identifies their thread.

A delegation may name a stored execution preset (`build`, `review`, or
`research`), which is applied under the call's own arguments and over the
worker execution. Each preset (`WorkerPresetExecution`) is partial by design
and may also store its own optional fallback chain (`presets.<name>.fallback` /
`presets.<name>.fallbacks`, up to `MAX_FALLBACKS = 5` entries, requiring both
provider and model per entry) and `modelRotation` override. Empty fallback
entries count as unset and are dropped on save, and `reasoningLevel` and
`serviceTier` are stripped from preset fallbacks both on load/sanitize and
across all write paths (`set_worker_execution` and `set_project_worker` RPCs,
CLI, and Settings) so retries always keep the lane's reasoning even if storage
was hand-edited. Load-time stripping sanitizes the in-memory config without
rewriting KV storage until the next explicit write. On load, when a stored
execution or fallback names both `providerId` and `model` in the same record
and that provider is currently unavailable or not listed in the catalog, the
explicit pair is kept exactly as stored with a warning rather than reassigned
to another provider (at every level: worker, worker fallbacks, preset, preset
fallbacks, and project scope); `worker`, `status`, and `scope` (`--global` /
`--project`) CLI output (inline `(provider unavailable)` /
`(provider not in catalog)` markers in text output — and in the `worker`
description string inside `scope --json` — plus `Warning:` lines on `stderr`
across reads and writes in both text and `--json` modes so `worker --json`,
`status --json`, and `scope --json` keep their pure base JSON shapes on
`stdout`) and Settings UI badges surface kept unavailable pairs on read without
needing a save. When the provider is available, a retired model is dropped —
dropping a retired preset fallback entry while keeping valid preset execution
and remaining valid fallbacks. Whenever `providerId` offers `model`,
`reconcile` keeps that `providerId` — including when multiple providers share
the same model id or across a cross-source merge (such as a per-call model,
model-only fallback, or project/global merge where `providerId` and `model`
come from different layers); it moves to the model's first catalog owner only
for a model-only entry or when the named `providerId` does not offer the model
(a legacy mismatch on an available provider, or a cross-source merge against an
unavailable or incompatible provider). Save-time validation
(`validateWorkerConfig`), project resolution (`workerFor`), and delegation
(`orchestrator_delegate`) all share `effectivePrimaryExecution`
(`mergeExecutionLayers` + `reconcile` over global worker → project worker →
preset → call) so preset permission checks on save cannot drift from runtime
delegation. Once initial discovery completes, save-time validation and
delegation perform a single-flight on-demand catalog refresh
(`refreshWorkerCatalog`) on any cache miss so models or providers added at
runtime are picked up without reloading the plugin. At use time, whenever a
delegation call names a `provider`/`providerId` or `model`, the resulting
primary is validated pre-spawn (outside the fallback retry catch) so invalid or
incompatible call overrides fail closed without spawning or retrying on a
fallback; spawn-failure-then-fallback applies only to stored configuration the
call did not override. The `presets` key, `modelRotation`, and both top-level
and per-preset `fallback`/`fallbacks` keys are stripped before anything reaches
`threads.spawn`, because they are this plugin's own bookkeeping rather than
spawn fields.

When a failed worker is retried on a fallback, its delegation record is marked
`supersededBy` the retry thread ID so it no longer owes a verdict (chaining
across hops when multiple retries occur). `verify: true` spawns a check unit on
the execution and worktree environment that actually ran (so after fallback
retries, on the final running worker's execution and worktree), carrying the
original brief and the worker's claim, and records its thread on the delegation
record. Both the verifier brief (`buildVerifierBrief`, for the original task
and the worker's output) and the check unit's returned report are truncated to
8,000 characters preserving both head (55%) and tail (45%) around
`\n\n[truncated]\n\n`, while keeping the final `VERDICT:` line so check
verdicts are never sliced away. A check unit is evidence for the unit it
checks: it is excluded from the review gate, since judging the checker as well
would add ceremony rather than a decision.

Two caps bound a fan-out, counted from this plugin's own records so the refusal
can name which cap it hit. The per-turn count starts at the last dispatch, which
is where a turn begins. A refusal is a distinct error type
(`WorkerBudgetError`): the delegation tool retries a provider failure along the
fallback chain, and a cap is not a provider failure.

## Fallback chains and model rotation

Workers and presets (`build`, `review`, `research`) each support an ordered
fallback chain of up to `MAX_FALLBACKS` (5) entries alongside an optional
`modelRotation` strategy.

To stay fully backwards compatible with older configs, CLI scripts, and RPC
payloads that only read or write `fallback`, chains are stored in a canonical
sparse format (`canonicalFallbackFields`) and read through `normalizeFallbacks`
(where an explicit `fallbacks` array, even `[]`, takes precedence over
`fallback`):
- `0` entries: both `fallback` and `fallbacks` are omitted (`{}`).
- `1` entry: `{ fallback: list[0] }` (`fallbacks` is omitted).
- `2..5` entries: `{ fallback: list[0], fallbacks: list }` (`fallback` mirrors
  `list[0]`).

At delegation time, `fallbacksFor(workerConfig, preset)` selects the preset's
own normalized fallback chain when non-empty and otherwise the worker-level
fallback chain (`fallbackFor` returns its first entry). `modelRotationFor`
likewise selects the preset's `modelRotation` when valid, else the worker-level
`modelRotation`, defaulting to `"sequential"`. In project scope (`workerFor`):
- Worker-level fallbacks resolve through `resolveEffectiveWorkerFallbacks`: a
  non-empty project `fallbacks` chain or a complete project `fallback`
  `(providerId, model)` pair replaces the global worker chain; a partial
  single-entry project `fallback` patch merges layer-wise over global
  `fallback` for backwards compatibility; an empty `fallbacks` array or absent
  project fallback inherits the global worker chain.
- Project `modelRotation` overrides global `modelRotation` when set and
  inherits it when unset.
- A project-defined preset replaces the global preset of the same kind as a
  whole, including its fallback chain and `modelRotation` (no field-wise
  inheritance): a project preset without its own fallbacks therefore retries on
  the effective worker-level fallback chain, and without its own rotation
  inherits the effective worker-level rotation mode.

`modelRotation` controls how `resolveCandidatePlan` orders the primary and
fallback candidates for each delegation:
- `sequential` (default): always starts on the primary execution, then walks
  fallbacks in configured order (`[primary, ...fallbacks]`).
- `round-robin`: builds a deduplicated ring `[primary, ...fallbacks]`
  (`buildRoundRobinPool`, deduplicated by `executionIdentityKey` across all
  five `WorkerExecution` fields so the primary stays at index 0 and is never
  double-weighted), distributes consecutive delegations per project across the
  ring by rotating the start index (`rotateList`), and falls through the rest of
  the ring on failure.
- `round-robin-global`: identical ring ordering and fallback behavior to
  `round-robin`, using a single shared counter across all projects per preset
  (`global-shared:${preset ?? "default"}`).
- `round-robin-fallbacks`: always starts on the primary execution without
  advancing any cursor; only if the primary actually fails (and more than one
  fallback is configured, `lazyFallbackRotation: true`) does the server lazily
  advance the fallback cursor and walk the fallbacks in rotated order.

Under the `flexible` worker model policy, explicit `provider`/`providerId` or
`model` overrides on a delegation call disable primary rotation for that call
(`allowPrimaryRotation = false`), so `round-robin` and `round-robin-global` run
`[primary, ...fallbacks]` starting on the overridden primary while still
validating the override pre-spawn. Rotation cursors live in an in-memory map
(`rotationCursors`) keyed by `project:${projectId ?? "global"}:${preset ?? "default"}`
for per-project `round-robin`, `global-shared:${preset ?? "default"}` for
`round-robin-global`, and a separate `:fallbacks` namespace
(`project:${projectId ?? "global"}:${preset ?? "default"}:fallbacks`) for
`round-robin-fallbacks`. `nextCursorIndex` reads and increments the cursor
synchronously before any `await` (wrapping at `Number.MAX_SAFE_INTEGER - 1`),
so parallel fan-out delegations receive distinct consecutive indices without
races. Cursors are cleared on plugin dispose (`bb.onDispose`).

In synchronous delegations (`waitForResult` omitted or `true`), `delegateTask`
walks `plan.candidates` under one shared total timeout deadline
(`deadline = Date.now() + timeoutMs`, clamped to 10–3600s, default 900s). Each
fallback candidate is merged over the primary execution using source-aware
`mergeExecutionLayers` + `reconcile` (preserving the lane's reasoning level and
permission mode unless the fallback sets them and never leaving a model-only
fallback pinned to an unavailable primary provider), refreshing the catalog on
cache misses and verifying provider availability and permission-mode support
before spawning. Each `settle` wait consumes only the remaining time budget
(`Math.max(1, deadline - Date.now())`); if the deadline expires before
remaining fallbacks can start, retrying stops and the shared timeout is
reported (naming any un-superseded failed worker that still owes a verdict).
When an attempt settles with `error` and more candidates remain, the server
issues a best-effort `bb.sdk.threads.stop` on the failed worker (while deadline
remains) before spawning the next fallback so `provider-retry` cannot revive or
double-run it on the same checkout or worktree. Retries reuse
`workerEnvironmentId` and mark the previous failed worker `supersededBy` the
new retry thread ID. Non-retryable errors — `WorkerBudgetError`,
`StateWriteError`, caller abort (`signal?.aborted`), plugin disposal
(`disposed` / `pluginAbort.signal.aborted`), or a superseded-state write
failure after a retry has already spawned (`launchedRetryId !== undefined`) —
break out immediately without trying further fallbacks. Refusals and exhaustion
route through `wrapRetryRefusal`, appending any un-superseded failed worker's
thread ID (so a verdict can still be recorded), any already-running retry
worker's thread ID when the superseded-state write failed, or the primary's
start-failure reason.

In asynchronous delegations (`waitForResult: false`), any retryable start
failure advances through the candidate chain before returning. Once a worker
launches while additional candidates remain, `delegateTask` registers an
`AsyncFallbackEntry` in the in-memory `asyncFallbacks` map keyed by the
launched worker's thread ID (holding the remaining candidates,
`workerEnvironmentId`, `lazyFallbackRotation`, `fallbackCursorKey`, attempt
counters, and `refreshedExecKeys`). When `thread.failed` fires for that worker,
the listener checks a synchronous `asyncFallbackInFlight` guard before removing
the entry from `asyncFallbacks` and adding `thread.id` to
`asyncFallbackInFlight`, preventing duplicate `thread.failed` events from
spawning duplicate retries. `handleAsyncFallback` settles the failed worker
record first (releasing its parallel-cap slot without triggering review nudges
yet), issues a best-effort `bb.sdk.threads.stop` to block `provider-retry`
double-runs, verifies the plugin is not disposed/aborted and the orchestrator
is still enabled, lazily rotates remaining candidates if `lazyFallbackRotation`
is set, and walks remaining fallbacks reusing `workerEnvironmentId` (same
checkout or worktree). On a successful retry spawn, it marks the failed worker
`supersededBy` the retry thread ID and, if more candidates remain, registers
the remaining slice on the new worker ID (with `lazyFallbackRotation: false`
and incremented `attemptNumber`) for multi-hop chaining. Non-retryable errors
(`WorkerBudgetError`, `StateWriteError`, disposal/abort) abort further retries.
If every remaining fallback fails, `supersededBy` stays unset, the failed
worker's record receives the combined failure text (original failure plus
exhausted fallback reasons, capped to `MAX_STORED_TEXT`), and `checkReviews`
runs so the orchestrator is notified. Pending async fallback plans are cleaned
up on `thread.idle`, `thread.deleted`, and `thread.archived` (deleting or
archiving a worker while its `handleAsyncFallback` transition is in flight also
records its ID in `asyncFallbackCancelled` so the handler aborts before
spawning a retry), `asyncFallbackInFlight` and `asyncFallbackCancelled` clear
in `handleAsyncFallback`'s `finally`, and `bb.onDispose` clears
`rotationCursors`, `asyncFallbacks`, `asyncFallbackInFlight`, and
`asyncFallbackCancelled`.

The Settings UI exposes an ordered fallback list (add, remove, and reorder up
to `MAX_FALLBACKS` entries) and a model rotation selector (`Sequential`,
`Round-robin all`, `Round-robin all (global)`, `Round-robin fallbacks`) at both
the worker level and per preset (`build`, `review`, `research`), saving chains
in canonical sparse format. The `bb orchestrator-mode worker` CLI mirrors the
same controls via `--add-fallback`, `--remove-fallback <1-based-index>`,
`--clear-fallback`,
`--rotation <sequential|round-robin|round-robin-global|round-robin-fallbacks>`,
and `--clear-rotation`, all compatible with `--preset <name>`.

## The review gate

A verdict is recorded by the tool rather than inferred from the timeline. Reads
leave no row, so "did the orchestrator look at this" is unobservable from the
outside; making the verdict an explicit call is what makes it checkable at all.
`orchestrator_review` refuses a verdict while the worker is still running (if
recorded `status` is `null`, it checks `threads.get`, syncing `idle`/`error` if
already settled on the host and throwing otherwise), and retention archiving
likewise refuses to archive an unsettled worker. Fallback-superseded workers are excluded from `needsVerdict` alongside check units.

The gate runs when an orchestrator's turn ends and when a worker settles, and
only nudges a thread that is idle: a message sent mid-turn would queue behind
the work it is asking about. It remembers the set of workers it last reminded
about, so an ignored reminder is not repeated for the same set. A finished turn
cannot be stopped, so `block` behaves as `guard` here; the nudge text says so
rather than implying a stop that did not happen.

A worker that settles while nothing is waiting on it is found by looking its
thread id up in every stored orchestrator's delegations. A delegation made with
`waitForResult: false` settles that way. On `thread.failed`, if an automatic
async fallback plan is still registered for that worker, `handleAsyncFallback`
claims and retries it before falling through; otherwise (or once all fallbacks
are exhausted) the lookup carries the failure text from `thread.failed` (or the
exhausted fallback summary) onto the record, so the orchestrator is told why a
worker failed and not only that it did.

## Contract shapes

The contract is emitted, never rewritten. It states which acts the classifier
flags, so a free-form replacement could desync the two and make the watchdog
wrong; the two shape settings swap sections and project rules append one.

`configure` truncates dynamic instructions at 4096 characters, so the budget is
an invariant rather than a hope: the budget test builds the largest contract
every combination of the two can produce — the longest model id the catalog
accepts, multi-entry fallback chains and model rotation across worker and
presets (with `workerBudget` capping long fallback lists via `+N more` and
summarizing per-preset fallback/rotation overrides in one sentence), five
reminders, an appended section at the cap — and asserts it fits and that the
tail survives. That test is what sets the append cap, and the render clamps the
append as its last resort rather than handing BB a block it would cut.
