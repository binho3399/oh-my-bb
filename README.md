<div align="center">

<img src="docs/logo.svg" width="96" height="96" alt="oh-my-bb logo">

# oh-my-bb

### Keep the plan here. Send the work to worker threads.

A hardened fork of [Orchestrator Mode](https://github.com/MacHatter1/bb-plugin-orchestrator-mode) (v0.1.4) packaged under the `oh-my-bb` BB plugin ID.<br>
Keep a BB thread planning and reviewing while child workers execute every edit and command, stopping drift back to direct work.

![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue)
![bb ≥ 0.44](https://img.shields.io/badge/bb-%E2%89%A5%200.44-0891b2)
![Plugin SDK ≥ 0.5.29](https://img.shields.io/badge/plugin%20sdk-%E2%89%A5%200.5.29-0f766e)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)

[Features](#features) · [Install](#install) · [How it works](#how-it-works) · [CLI](#cli) · [Scope](#scope) · [Settings](#settings) · [Development](#development)

<br>

<img src="docs/screenshots/orchestrating-thread.png" alt="A BB thread in orchestrator mode: two finished worker threads in the timeline, a third delegation running, and the orchestrator status dropdown in the composer" width="900">

<table>
<tr>
<td width="50%"><img src="docs/screenshots/direct-work-caught.png" alt="The status dropdown recording direct work the watchdog caught"><br><sub>The watchdog caught the thread running a command itself, recorded it and corrected the agent.</sub></td>
<td width="50%"><img src="docs/screenshots/new-thread-default.png" alt="The new-thread composer with the orchestrator default on and the Orchestrator mode row in the + menu"><br><sub>The new-thread default, and the <code>+</code> menu row that toggles either.</sub></td>
</tr>
</table>

</div>

> [!NOTE]
> The screenshots above are inherited demo captures from the upstream
> `bb-plugin-orchestrator-mode` project (a small Node to-do CLI). See
> [screenshot notes](docs/screenshots/README.md) and [PUBLISHING.md](PUBLISHING.md)
> for capturing fresh `oh-my-bb` marketplace screenshots after installing the plugin.

> [!WARNING]
> **Runtime conflict with `orchestrator-mode`:** `oh-my-bb` uses its own plugin
> ID (`oh-my-bb`) so it does not collide on the BB marketplace, but intentionally
> keeps the `orchestrator_delegate` and `orchestrator_review` tool names and
> the `bb orchestrator-mode` CLI namespace for drop-in workflow compatibility.
> Across plugins, BB keeps the earlier plugin's tool registrations: if
> `orchestrator-mode` is enabled first, `oh-my-bb`'s duplicate tools are dropped
> and BB shows the reason in `oh-my-bb`'s plugin status detail. **Disable
> `orchestrator-mode` before enabling `oh-my-bb`** (`bb plugin disable
> orchestrator-mode`).

## The problem

You ask a thread to coordinate a task, but it starts doing the work itself.
The planning, implementation and review accumulate in one transcript, even
when parts of the task could run independently.

It can also start out delegating correctly, then drift during a long-running
conversation. It begins editing files, running commands or fixing a worker's
output itself, despite being asked to stay in the orchestrator role.

`oh-my-bb` gives that thread a delegation contract and a worker tool.
In `guard` and `block`, the watchdog checks new timeline work as the conversation
continues and can correct or stop detected direct work. You keep the plan and
final report in the parent, and can open each worker to inspect its work.

| You need | You get |
| --- | --- |
| A thread that coordinates | Instructions to read, plan, ask, delegate and report |
| Separate units of work | Worker threads in the same environment |
| A long-running thread that drifts into direct work | Ongoing timeline checks in `guard` and `block` |
| Visibility when the parent does direct work | A violation record, corrective messages and an optional stop |

## Features

<table>
<tr>
<td width="50%" valign="top">

### 🎛️ A composer switch

Toggle the current thread from the composer or its `+` menu. While the mode
is on, the toggle shows a compact enforcement/violation badge (displaying the
caught count, or `9+` above nine), and a chevron next to it opens a details
dropdown with the enforcement level, recent direct work and **Turn off** (moving
focus into the panel on open and returning focus to the chevron on Escape or
close), with a red dot when direct work was caught. In compact layouts where BB
hides composer action buttons, a minimal status indicator still shows the
enforcement level and caught count.

</td>
<td width="50%" valign="top">

### 🧩 Worker threads

The `orchestrator_delegate` tool creates a child thread from a self-contained
brief and can wait for its result. Workers use the parent's environment and
appear in the sidebar unless you request a hidden worker. Optional `providerId`
and `model` pins are applied before the worker starts.
Existing sessions without that tool can use `bb orchestrator-mode delegate`.
Follow-ups with `bb thread tell <worker-id>` (alias `message`) are delegation
for recorded workers, including messages supplied through quoted stdin heredocs.

You choose their provider and model with BB's own picker in the plugin's
settings, or per delegation in the tool call, and the orchestrator has to record
a verdict for every worker it used. See [Worker
execution](#worker-execution) and [Reviewing worker
output](#reviewing-worker-output).

</td>
</tr>
<tr>
<td valign="top">

### 👁️ Three enforcement levels

Choose instructions alone, a watchdog that records and corrects, or a watchdog
that also stops the turn. The watchdog keeps checking new work as the
conversation continues. Read-only shell exploration is allowed by default.

</td>
<td valign="top">

### 🌱 A default for new threads

Use the root composer to set how new threads start. Only qualifying root
threads created while the default is on receive it; existing threads, child
workers and side chats are left alone.

</td>
</tr>
</table>

## Install

From a local checkout:

```sh
cd /path/to/oh-my-bb
npm install
bb plugin build
bb plugin install path:$PWD --yes
```

Or once published on GitHub:

```sh
bb plugin install https://github.com/binho3399/oh-my-bb
```

If upstream `orchestrator-mode` is installed, disable or remove it **before**
enabling `oh-my-bb`. Because BB keeps the earlier plugin's tool registrations on
name collisions, enabling `oh-my-bb` while `orchestrator-mode` is already active
causes `oh-my-bb`'s duplicate `orchestrator_delegate` and `orchestrator_review`
tools to be dropped (with the reason shown in `oh-my-bb`'s plugin status detail)
and collides on the `bb orchestrator-mode` CLI namespace:

```sh
bb plugin disable orchestrator-mode
```

Open a thread and use **Orchestrator mode** in the composer to enable it.

**Requirements**

- bb **0.44+**, with Plugin SDK **0.5.29+**.
- Node.js and npm to install dependencies and build from source.

## Where to find it

| Where | What |
| --- | --- |
| **Thread composer** | The delegation icon toggles that thread and shows a compact enforcement/violation badge while on; use **More plugin actions** if the host groups buttons. |
| **Composer `+` menu → Orchestrator mode** | The same toggle, including compact layouts (where a minimal status badge still shows enforcement and caught count). |
| **Chevron beside the toggle** | Details dropdown with enforcement level, recent violations and **Turn off**; red dot when direct work was caught, with keyboard focus management. |
| **Root new-thread composer** | Set whether qualifying new threads start as orchestrators. |
| **Settings → Installed plugins → oh-my-bb** | Every setting, one scope at a time: Global, or the project the selector names. |

## How it works

```mermaid
flowchart TD
    Toggle[Composer or CLI] --> Store[Plugin storage: thread state]
    Store --> Dispatch[Before each message dispatch]
    Dispatch --> Mirror[Refresh thread metadata mirror]
    Mirror --> Configure[Configure provider session]
    Configure --> Contract[Delegation contract and worker tool]
    Contract --> Worker[Child worker in the same environment]
    Worker --> Result[Result returned to the orchestrator]
    Timeline[Thread timeline events] --> Watchdog[Watchdog in guard or block]
    Store --> Watchdog
    Watchdog --> Record[Record and display direct work]
    Record --> Correct[Correct the thread within the nudge cap]
    Record --> Stop[Also stop the turn in block]
```

- **Per-thread state.** The plugin stores the switch in its own KV store and
  refreshes a metadata mirror before dispatch. Session configuration reads that
  mirror synchronously.
- **Delegation.** The worker receives your complete brief, rather than the
  parent's conversation. Independent units can be delegated in parallel.
- **Classification.** The watchdog treats file changes, image generation,
  mutating commands and mutating tool names as work. Reads, searches, plans,
  questions and delegation remain available; command leniency is configurable,
  and the `delegate-only` contract preset disallows read-only shell commands
  even when `allowReadCommands` is on. Read-only queries may discard output to
  `/dev/null` (`>`, `>>`, `1>`, `2>`, `&>`, `&>>`, including attached forms such
  as `ls>/dev/null` and `ls&>/dev/null`) or duplicate/close file descriptors
  (`2>&1`, `1>&2`, `>&2`, `2>&-`); `>&file` and other redirects count as work.
  Quoted heredocs (including ANSI-C `$'…'` and locale `$"…"` delimiters) are
  literal data, while unquoted heredocs containing `$(`, backticks or `${`
  count as work. Unquoted `#` comments are stripped first. Path-prefixed
  programs (relative paths such as `./evil/npm`, `./node_modules/.bin/tsc` or
  `bin/cat`, traversal paths, nested subpaths, and non-system directories such
  as `/tmp/git`) count as work and receive no read-only, help/version, `env`
  unwrapping or `bb` delegation exemptions; only bare names and direct children
  of trusted system binary directories (`/bin`, `/usr/bin`, `/usr/local/bin`,
  `/opt/homebrew/bin`, `/usr/sbin`) keep basename matching. Structural help and
  version rule: `--help`, `-h` and `--version` make a non-read-only `bb`
  command read-only only when no option token comes before it and nothing comes
  after it; for non-read-only `git` subcommands, they count only right after
  the subcommand (`git commit --help`). For other known programs (excluding
  wrappers, shell builtins, interactive shells `sh`/`bash`/`zsh`/`fish`, and
  CLIs whose help or version can load repo-controlled config, plugins or
  binaries — `pytest`, `mvn`, `gradle`, `pnpm` (Corepack), `yarn`, `cargo`,
  `rustc`, `poetry`, `make`, `prettier`, `jest`), bare
  `<program> --help|-h|--version` and per-program standalone short version flags
  (10 `-v`: `node`, `npm`, `npx`, `bun`, `tsc`, `eslint`, `docker`, `podman`,
  `brew`, `terraform`; 11 `-V`: `python`, `python3`, `pip`, `pip3`, `uv`,
  `deno`, `ruff`, `mypy`, `curl`, `wget`, `ssh`) stay read-only
  (`npx <tool> --version` stays work). After a subcommand, `--help`/`-h` is
  read-only only for a per-program allowlist of built-in subcommands across 18
  CLIs (`npm`, `go`, `gh`, `glab`, `docker`, `podman`, `kubectl`, `helm`,
  `terraform`, `aws`, `gcloud`, `az`, `brew`, `apt`, `apt-get`, `pip`, `pip3`,
  `uv`, e.g. `npm install --help`); unknown subcommands, plugin/extension
  dispatch (`gh` extensions, `kubectl`/`docker`/`brew` plugins),
  `run`/`exec`/`dlx` followed by a script, and unknown or excluded programs
  with `--help`/`--version` count as work. Delegation commands may end
  with `2>/dev/null` or `2>&1 | tail -N` / `| head -N`. Recognised reads
  include `cd`, `cut`, `tr`, `free`, `sort` without `-o`, `uniq` with at most
  one file, read-only `bb orchestrator-mode` verbs without write flags
  (`status`, `violations` and `contract` accept only `--thread`/`-t <value>`
  and `--json`), `bb plugin config <id>` without `set`/`unset`, `bb memory
  search|get|list`, `bb git status|diff|branches|files` only with their real
  read-only flags (`bb git log` remains work), `git fsck` only with its
  allowlisted read-only flags (prefixes of `--lost-found` and unknown flags
  count as work), `git branch` with listing flags only (`--list`, `--all`,
  `--remotes`, `--verbose`, `--show-current`, `-a`/`-r`/`-v`/`-l`,
  `--sort`, `--format`, `--merged`/`--no-merged`/`--contains`/`--points-at`,
  `--color`/`--no-color`),
  `git stash list|show`, `git worktree list` and `git grep` without `-O` or
  `--open-files-in-pager` (and its prefixes). Mutating program flags remain
  work, including `find` write/exec actions, `fd -x`/`-X` (even in short-flag
  clusters such as `-Hx`), `yq -i`/`-s`/`--split-exp`, `rg --pre`/`--hostname-bin`,
  and `sort -o`/`--compress-program`. Under `env`, `-u`/`--unset` and
  `-C`/`--chdir` take values, `-S`/`--split-string` (separate, `=`, attached or
  clustered) is unwrapped linearly over a token stream, `-P`, unmodelled
  options and inline command-variable assignments (`PATH`, `PAGER`,
  `LD_PRELOAD`, `GIT_CONFIG_*`, `LESSOPEN`, `RIPGREP_CONFIG_PATH` and similar)
  count as work, and nested `env`/`-S` unwrapping is depth-capped at 32 and
  fails closed. The classifier never throws: errors fail closed as work, and an
  exception while scanning a timeline row records a violation while still
  advancing the scan cursor.
- **Session timing.** Running turns receive mode changes as steering messages.
  Session configuration applies when the provider session is next constructed;
  resuming can retain its original tools, so CLI delegation remains available.
  The watchdog grants grace turns during the transition.

The [design notes](docs/DESIGN.md) cover classification, retained state and
session timing in more detail.

## Worker execution

Workers run on the project's remembered provider and model unless you give them
their own. **Settings → Installed plugins → oh-my-bb** → the scope you
want → **Which provider and model workers use** has two choices, each a visible
pair rather than a switch:

- **Workers run on** `Inherit` (the project's remembered provider and model) or
  `Custom` (the provider, model, reasoning level and service tier you pick with
  BB's own picker).
- **Retry a failed worker** `Report` (hand the failure back to the orchestrator)
  or `Retry` (re-delegate the same brief along an ordered fallback chain of up
  to 5 provider/model/access entries you pick). Each saved preset under
  **Presets** (`Build`, `Review`, `Research`) can also configure its own
  ordered fallback chain (up to 5 entries), overriding the worker-level chain
  for delegations that name that kind.
- **Model rotation** `Sequential` (default), `Round-robin all` (`round-robin`),
  `Round-robin all (global)` (`round-robin-global`), or `Round-robin fallbacks`
  (`round-robin-fallbacks`), configurable at both worker level and per preset.
  `Sequential` always starts on the primary model and walks fallbacks in order
  on failure; `Round-robin all` rotates consecutive delegations per project
  across the deduplicated `[primary, ...fallbacks]` ring and falls back along
  the rest of the ring on failure; `Round-robin all (global)` works the same
  way using one shared counter across all projects (still independent per
  preset); `Round-robin fallbacks` always starts on the primary model and lazily
  rotates which fallback runs first only when the primary fails (with 2+
  fallbacks configured). Under a `Flexible` scope, a call-level
  `provider`/`providerId` or `model` override disables primary rotation for that
  delegation. Rotation cursors live in memory per scope (per project or global
  shared, per preset) and increment synchronously so parallel fan-outs receive
  consecutive indices.
- **Per-unit model overrides** `Pinned` (default) or `Flexible`. Pinned runs
  every worker on the execution above, or on a stored kind it names as a preset:
  a delegation that passes `model`, `provider`, `reasoning` or `permissionMode`
  is refused (presets may still carry a permission), and the
  contract stops inviting one. Flexible lets the orchestrator ask for a stronger
  or cheaper model for a single unit instead.
- **Orchestrator subagents** `Read-only` (default), `All` or `None`. Read-only
  requires launch-specific proof of a reading definition and its capabilities.
  **BB does not currently expose that proof**, so native launches, including
  Explore and Plan, remain unverified work. Familiar names and cached context
  snapshots cannot establish whether a custom writable definition was resolved.
  This limitation needs a provider/SDK change; use `orchestrator_delegate` until
  that evidence is available. `None` counts every launch; `All` permits identified
  subagents, including editing ones, within existing user and parent authority.
  Codex waiting, messaging, resuming and closing are coordination under every
  policy. OMP's `task` arguments are parsed only when its tool is identified.
  Older OMP/ACP rows named only `other` cannot establish that identity: opaque
  task-shaped calls remain unverified work even under `All`. This is a BB
  metadata limitation; use `orchestrator_delegate` for those units.
- **Worker subagents** `Blocked` (default) or `Allowed`. Blocked injects a rule
  into every worker this plugin spawns: do the unit yourself, start no subagents,
  and say so when the unit is too big. A BB plugin cannot remove a provider's own
  subagent tool, so this is an instruction, not a watchdog.

### Where workers run

A scope's **Where workers run** row decides the checkout a delegation uses:

- **Shared** (default) runs every worker in the orchestrator's own checkout, so a
  diff is visible the moment a worker stops, and two units that touch the same
  files can overwrite each other.
- **Worktree** gives one unit its own git worktree and branch, created by BB from
  the orchestrator's current branch when known (falling back to the project's
  default branch otherwise) on the machine the orchestrator runs on. Nothing it
  writes lands in your checkout until you merge it, and its check unit and any
  fallback retry reuse that same worktree, so they inspect and continue the same
  working tree.
- **Mixed** leaves the choice to the orchestrator: every delegation must name
  `workspace: "shared"` or `workspace: "worktree"`, and the contract tells it to
  give a worktree to any unit that would touch files another unit is touching. A
  delegation that names neither is refused with both options spelled out, because a
  silent default would make mixed behave like shared.

A worktree only holds tracked files, so install what the repo needs from a
committed `.bb-env-setup.sh` (see `bb guide environments`); until that runs, a
check unit cannot execute the tests it is meant to run. The delegation result
names the branch, and `bb environment diff <id>` shows what the unit changed.

**Landing a worktree.** The orchestrator cannot merge by hand: the watchdog counts
a `git merge` as doing the work, so the contract tells it to delegate the merge as
its own unit with `workspace: "shared"`, or to name the branch for you. Either way
the merge runs in your checkout and its conflicts land in the report.
`bb environment commit` and `bb environment pull-request` also operate on the
environment directly. Deleting a worktree is core's `bb environment delete <id>`,
refused while its worker thread is live.

Fallback retries walk the ordered fallback chain (up to 5 entries) and cover
both ways a worker fails: a spawn the provider refuses outright, and a worker
thread that lands in `error`. When a delegation names a `preset` with its own
fallback chain, it uses that preset's chain; otherwise it uses the worker-level
fallback chain when configured. Model rotation resolves the same way
(`preset.modelRotation`, else worker `modelRotation`, defaulting to
`sequential`). In project scope:
- a non-empty project `fallbacks` chain or a complete project `fallback`
  `(providerId, model)` pair replaces the Global worker fallback chain (while a
  legacy partial single-entry project `fallback` patch merges over Global
  `fallback`);
- a project `modelRotation` overrides Global `modelRotation` when set and
  inherits it when unset;
- a project-scope preset replaces the Global preset of the same kind as a
  whole, including its fallback chain and `modelRotation` (no field-wise
  inheritance), so a project `build` preset without its own fallback chain
  retries on the effective worker-level fallback chain and without its own
  rotation inherits the effective worker-level rotation mode.

Each fallback inherits every field it does not name from the primary execution,
so a preset retry keeps the lane's reasoning level and permission mode unless
the fallback sets them. Before spawning the next fallback after an `error`
settlement, the server issues a best-effort stop on the failed worker so
`provider-retry` cannot revive or double-run it on the same checkout or
worktree. Retries reuse the same `workerEnvironmentId` (checkout or worktree)
and chain `supersededBy` across attempts: every superseded failed worker owes
no verdict — only the final attempt (or the last un-superseded failed worker if
every fallback fails) owes one — and if `verify: true` was requested, the check
unit runs on the retry's execution and worktree.

- **Synchronous delegations** (`waitForResult` omitted or `true`) walk all
  candidates under one shared total timeout deadline (`timeoutSeconds`, 10–3,600
  seconds, default 900). If the deadline expires before remaining fallbacks can
  start, retrying stops and the shared timeout is reported.
- **Asynchronous delegations** (`waitForResult: false`) retry spawn failures
  before returning, and when additional fallbacks remain after launch, register
  an automatic async fallback plan for `thread.failed`: if the worker later
  fails, the plugin stops it best-effort, reuses its checkout or worktree,
  lazily rotates fallbacks under `round-robin-fallbacks`, chains `supersededBy`
  across multi-hop retries, and only falls back to combined failure reporting
  and review nudges if all fallbacks are exhausted. Pending async fallback plans
  are cleaned up automatically when a worker becomes idle, is deleted or
  archived, or when the plugin disposes.

The orchestrator is told which model the retry used, and the contract's
`workerBudget` summary stays bounded under `configure`'s 4096-character limit
(capping long fallback lists with `+N more` and summarizing per-preset fallback
chains or rotation overrides in one sentence) while telling the orchestrator
not to redo failed work itself.

The picker is BB's, not a copy: choosing a provider shows that provider's
models, and one pick resolves provider, model, reasoning level and service tier
as a single coherent value, the same value `threads.spawn` takes. That is why
this is not a plugin setting: a settings `select` cannot make its options depend
on another `select`, so a flat model list would offer models for providers you
did not choose.

A single delegation overrides it with the tool's arguments:

```json
{
  "task": "Rebuild the index and report timings",
  "model": "claude-opus-5-5",
  "reasoning": "high",
  "permissionMode": "full"
}
```

Under a `Flexible` scope, give the hard units a stronger model and the mechanical
ones a cheaper one. The orchestrator discovers valid IDs with `bb provider list` and
`bb provider models <provider>`; both count as read-only orientation. An ID the
catalog does not offer is refused, naming the options that are available, rather
than spawning a worker whose start cannot succeed. Naming a provider that does
not serve the chosen model resolves to the model's own provider, and the
mismatch is logged.

Provider discovery runs after plugin registration, so it cannot hold up BB's
startup. Saved global and project worker choices remain available while the
catalog loads or a read fails; failed reads retry every 30 seconds. During
save-time validation and delegation, a cache miss triggers an on-demand
single-flight catalog refresh (preserving the cached catalog if the refresh
fails, and notifying UI state only when the discovered catalog actually
changes). Once a full catalog is available, effective worker, fallback and
preset choices are validated and their model/provider pairs reconciled.
Discovery does not rewrite the saved configuration. Pending queue batches also
recover in the background after registration.

`bb orchestrator-mode worker` prints the stored execution, sets it with
`--provider`, `--model`, `--reasoning`, `--tier` and `--permission`, clears it
with `--clear`, manages the fallback chain (up to 5 entries) with
`--fallback-provider`, `--fallback-model`, `--fallback-permission`,
`--add-fallback`, `--remove-fallback <index>` (1-based) and `--clear-fallback`,
and sets or clears model rotation with
`--rotation <sequential|round-robin|round-robin-global|round-robin-fallbacks>` and
`--clear-rotation`. Adding `--preset <name>` (`build`, `review`, or `research`)
applies execution, fallback, or rotation flags to that preset instead of the
worker configuration:
- `--fallback-provider` / `--fallback-model` / `--fallback-permission` without
  `--add-fallback` sets or patches entry 1 of the fallback chain (preserving
  any subsequent entries), creating the preset if it does not exist yet;
- `--add-fallback` appends a new complete fallback entry (requiring both
  `--fallback-provider` and `--fallback-model`) up to 5 entries;
- `--remove-fallback <index>` deletes the fallback at that 1-based index;
- `--clear-fallback` clears the whole fallback chain (or only that preset's
  fallback chain when paired with `--preset <name>`, removing a fallback-only
  preset cleanly if nothing else remains);
- `--rotation <mode>` / `--clear-rotation` sets or clears `modelRotation`
  (worker-level or per-preset, removing a rotation-only preset if clearing
  leaves it empty).

`--clear` clears the worker execution, worker-level fallback chain, and
worker-level rotation while keeping stored presets; `--clear-all` resets
everything, presets included. Editing the provider, model, reasoning, tier,
permission, fallback chain, or rotation keeps presets (and editing a preset's
execution keeps its fallback chain and rotation). Each flag changes one thing
and leaves the rest alone: `worker --permission auto` keeps the provider and
model already stored, and `worker --fallback-permission auto` (or with
`--preset <name>`) keeps entry 1's own provider and model. Every fallback entry
must include both a provider and a model — a single `--fallback-*` flag may
patch an existing entry 1, while an incomplete patch when no fallback is stored,
an out-of-range or non-integer `--remove-fallback` index, or appending past 5
fallbacks fails with `invalid_fallback`. Conflicting flag combinations are
refused: `--clear-all` with any other worker flag; `--clear` with any
execution, fallback, rotation, or preset flag; `--preset` with
`--clear-preset`; `--clear-preset` with execution, fallback, or rotation flags;
`--clear-fallback` with `--fallback-*`, `--add-fallback`, or
`--remove-fallback`; `--add-fallback` with `--remove-fallback`;
`--remove-fallback` with `--fallback-*`; and `--rotation` with
`--clear-rotation`.

Fallback chains are stored in a backwards-compatible canonical sparse format:
`0` entries omits both `fallback` and `fallbacks`; `1` entry stores only
`fallback`; `2..5` entries store `fallback` (mirrored to `fallbacks[0]`) plus
`fallbacks`. Text output from `worker`, `status`, and `scope --project` shows
numbered multi-fallback chains (`Fallback chain (N):`), non-default
`Model rotation:`, and per-preset fallback chains and rotation overrides;
`worker --json` returns the stored shape:

```json
{
  "providerId": "codex",
  "model": "gpt-5.4",
  "fallback": { "providerId": "claude-code", "model": "claude-sonnet-4-6" },
  "fallbacks": [
    { "providerId": "claude-code", "model": "claude-sonnet-4-6" },
    { "providerId": "codex", "model": "gpt-5.3-codex" }
  ],
  "modelRotation": "round-robin-fallbacks",
  "presets": {
    "review": {
      "providerId": "claude-code",
      "model": "claude-opus-4-6",
      "reasoningLevel": "high",
      "fallback": {
        "providerId": "claude-code",
        "model": "claude-haiku-4-5-20251001"
      },
      "modelRotation": "round-robin"
    }
  }
}
```

Worker `permissionMode` values are validated against the provider's declared
capabilities on configuration writes (`bb orchestrator-mode worker`,
`bb orchestrator-mode scope --project`, and the Settings RPCs) as well as at
delegation and fallback retry time. Project-scope writes validate every
effective preset (own and inherited) after merging with Global. Saving a
fallback also verifies that the merged fallback's `model` belongs to its
`providerId` once the catalog is known, and validates its effective retry
permission against the fallback provider's supported modes, rejecting
unsupported ones:
- for a preset fallback: `fallback.permissionMode`, else the preset's
  `permissionMode`, else the worker's `permissionMode`;
- for a worker-level fallback: `fallback.permissionMode`, else the worker's
  `permissionMode` (and for each preset without its own fallback,
  `workerFallback.permissionMode`, else the preset's `permissionMode`, else the
  worker's `permissionMode`).

An unsupported mode is refused with an error naming the preset or context and
the provider's supported modes. Warnings are logged, returned in the RPC result
(`warnings`), and printed as `Warning:` lines on `stderr` by the CLI (for both
reads and writes, in both text and `--json` modes) in non-blocking cases:
- the provider catalog cannot be read while saving a new or changed fallback
  (skipping model-to-provider verification);
- an unrelated edit re-saves an unchanged stored `(providerId, model)` pair
  whose provider is currently unavailable or not listed in the catalog
  (skipping catalog verification, and also skipping the capability check when
  its effective `permissionMode` is unchanged — newly entered or changed values
  remain fail-closed); or
- provider capabilities cannot be read or a provider reports no supported
  `permissionModes` (skipping `permissionMode` verification).

All write paths (Settings, `set_worker_execution` / `set_project_worker` RPCs,
and the CLI) as well as load-time sanitization strip `reasoningLevel` and
`serviceTier` from preset fallbacks (`presets.<name>.fallback`), storing only
`providerId`, `model`, and optional `permissionMode` so retries keep the lane's
reasoning. Kept explicit `(providerId, model)` pairs whose provider is
currently unavailable or unlisted are marked with `(provider unavailable)` or
`(provider not in catalog)` in `worker`, `status`, and `scope` CLI text output
as well as in the `worker` description string inside `scope --json` (with
`Warning:` lines emitted on `stderr` for both reads and writes so
`worker --json`, `status --json`, and `scope --json` keep their pure base JSON
shapes on `stdout`) and shown with the same inline marker in Settings without
needing a save.

In Settings, each permission select offers only the modes the selected provider
supports, plus **Inherit** (or `Inherit (<mode>)`), and shows an inline warning
when a stored value is unsupported by that provider. Changing the provider or
model clamps an unsupported stored permission to the closest supported mode
(`accept-edits` < `auto` < `full`) or clears it to **Inherit** when the new
provider's capabilities are unknown. Under **Retry a failed worker**, selecting
**Retry** renders an ordered fallback list (up to 5 entries): multi-entry chains
show `#1`, `#2`, … ranks with reorder (`↑`/`↓`) and **Remove** buttons, a
**+ Add fallback** button (replaced by `Maximum 5 fallbacks reached` at 5), and
inline warnings if an incomplete saved fallback override is present so it
remains visible and clearable. Below it, **Model rotation** selects
**Sequential**, **Round-robin all**, **Round-robin all (global)**, or
**Round-robin fallbacks** (in Project
scope, with `Inherit (<mode>)` / `Inherit global`, **Inherited from Global**,
and `overrides Global` indicators).

Each configured preset row under **Presets** also renders nested **Fallback**
and **Rotation** controls:
- When the preset has no fallback chain of its own, it displays
  `Uses worker fallback (<provider / model> or None)` (or
  `Uses worker fallbacks (<a → b>)` for a multi-entry worker chain) with a
  **Set fallback** button (disabled while the preset itself is inherited from
  Global in Project scope).
- When set, it renders an ordered list of up to 5 catalog-backed provider and
  model selects (with no reasoning or tier controls), a capability-aware
  fallback permission select per row (whose **Inherit** option falls back to the
  preset's or worker's permission mode), reorder (`↑`/`↓`) and **Remove** buttons
  for multi-entry chains, a **+ Add fallback** button (up to 5, showing
  `Maximum 5 fallbacks reached` at the cap), a
  `Retries keep this lane's reasoning (<reasoning>)` hint, inline warnings if
  any saved fallback is incomplete, and a **Clear** button that removes only
  that preset's fallback chain. Preset fallbacks always store only
  `providerId`, `model` and optional `permissionMode` across every write path
  (Settings, RPC, and CLI), omitting `reasoningLevel` and `serviceTier` so
  retries keep the lane's reasoning.
- Below the preset fallback list, **Rotation** chooses `Inherit (<mode>)` (the
  effective worker rotation) or an explicit mode (**Sequential**,
  **Round-robin all**, **Round-robin all (global)**, **Round-robin fallbacks**). Editing the preset's model,
  permission, or top-level execution preserves its fallback chain and rotation;
  clicking **Default** on the preset removes the preset together with its
  fallback chain and rotation. Presets that store only a fallback, only
  rotation, or both show an inline hint noting that they run on the worker
  execution with only those overrides set.
- Newly created **Review** and **Research** presets — and their fallbacks when
  created via **Set fallback** or **+ Add fallback** — use the provider's
  least-privileged supported mode (`accept-edits` < `auto` < `full`), or
  **Inherit** when capabilities are unknown (while **Build**, its fallbacks,
  worker execution and worker fallbacks start at the machine's permission
  ceiling, clamped if unsupported).
- Clicking **Default** on the last remaining preset in Global scope clears it.
  In Project scope, inherited Global worker execution, fallback chain, rotation,
  and presets (including an inherited Global preset's fallback chain and
  rotation) are shown as **Inherited from Global** (with **Inherit global** on
  the worker fallback and rotation rows and disabled controls on inherited
  presets), while edits save only that project's own overrides. Because a
  project preset replaces the Global preset of the same kind as a whole, a
  project preset without its own fallback chain shows `Uses worker fallback (...)`
  (or `Uses worker fallbacks (...)`) and without its own rotation inherits the
  effective worker rotation rather than the Global preset's values.

> [!NOTE]
> Provider `pi` supports only the `full` permission mode, so read-only presets
> (**Review** and **Research**) on `pi` resolve to `full` and cannot be enforced
> through permission mode (asking for `accept-edits` or `auto` on `pi` is
> refused with an error listing `full` as the only supported mode). Keeping a
> `pi` worker read-only therefore relies on its brief and instructions rather
> than permission mode.

Changing a worker's model needs the target provider to switch models at session
start. `codex` and `claude-code` do. The `acp-omp` provider answers an ACP
`session/set_model` call with *Unknown ACP ext method*, so asking for any model
other than the one it already runs fails that worker's start. Leave workers on
the project default when delegating to `acp-omp`.

## Reviewing worker output

### Queueing child messages

With orchestrator mode on, direct messages from child threads wait in BB's
persistent queue while the orchestrator is working. When its turn ends, BB
rechecks the queue and releases waiting messages as the orchestrator becomes
idle. Compatible pending updates from the same child arrive together in one
turn, with every message preserved in that child's original order. If updates
from several children are interleaved, the earliest child's pending updates
are brought together first, then the next child's. Messages to an idle orchestrator
arrive immediately. User messages and messages from unrelated threads are
not held by this policy.

**Settings → Installed plugins → oh-my-bb → Child messages** defaults
to **queued until turn ends**. Select **immediate** to allow child messages
into a running turn. The setting supports Global and Project scopes:

```sh
bb orchestrator-mode scope --global --child-messages queued
bb orchestrator-mode scope --project <id> --child-messages immediate
bb orchestrator-mode scope --project <id> --inherit childMessageDelivery
```

The messages stay visible in BB's queue, with their content and sender
preserved. You can use **Send now** to override the wait. Turning orchestrator
mode off or selecting immediate delivery releases the plugin's hold on the
next queue recheck.

BB's automatic child completion, failure and attention notices bypass the
plugin dispatch hook. Those notices keep BB's own delivery behavior; extending
this policy to them requires support in BB core. BB also requires queued groups
to share a sender, so combining reports from several children into one dispatch
requires a core change. This setting controls when messages are delivered;
same-child batching requires matching model, reasoning, permissions and service
tier. User messages, unrelated senders, scheduled messages and other plugins'
holds form queue boundaries. Existing groups outside the batch are preserved;
BB's grouping API can prevent automatic batching while such a group remains
queued. Results returned by a waiting
`orchestrator_delegate` call also return directly through that tool.

### Verdicts and verification

Every delegation is meant to end in a verdict, and the plugin checks for one.
The orchestrator records it with the `orchestrator_review` tool, one call per
worker whose result it used, with `accepted` or `rejected` and a line of notes.
`orchestrator_review` refuses a verdict while the worker is still running (wait
for it to settle first; a failed primary worker superseded by a fallback retry
owes no verdict). The watchdog notices when a turn ends without one:

- `bb orchestrator-mode status` shows how many workers are
  judged and how many are waiting.
- At `guard` and `block`, an idle orchestrator with unjudged workers is told
  once. It is asked once per set of workers, not once per turn.
- A finished turn cannot be stopped after the fact, so `block` behaves as
  `guard` for the review gate. That limit is a consequence of BB giving plugins
  no pre-tool veto, not a setting.

`orchestrator_delegate` takes `verify: true`, which spawns an **independent
check unit** on the same brief: a second worker running on the execution and
worktree that actually ran (so after a fallback retry, on the retry's execution
and worktree), told to inspect the repository and report `VERDICT: pass` or
`VERDICT: fail`, and told not to modify anything. A checker that repairs the
work destroys the evidence it was asked for. Both the verifier brief (carrying
the original brief and the worker's output) and the check report are truncated
to 8,000 characters keeping both head and tail and preserving the final
`VERDICT:` line so verdicts are never lost. Its thread is
recorded as that delegation's evidence and its report comes back with the
worker's. A check unit is not itself a unit to judge, so it does not add a
second verdict to record.

## Guardrails

Two caps stop a fan-out from running away, both read from the plugin's own
records so the refusal can name what it hit:

| Setting | Default | Effect |
| --- | --- | --- |
| `maxParallelWorkers` | `8` | Refuses a delegation while this many workers are still running. Every worker counts, including check units and fallbacks, which is why the default fits four units with a check unit each. |
| `maxDelegationsPerTurn` | `20` | Refuses a delegation once one turn has delegated this many. Check units and fallback retries do not count against it. |

`0` removes either cap. A refusal is returned to the orchestrator as a readable
error, and it is never retried on the fallback: a cap is the plugin's own
decision, not a provider that could not start.

`workerRetention` decides what happens to a worker once its result has been
read: `keep` (default) leaves every thread in the sidebar, `archive-checks`
archives check units, `archive-all` archives every worker the orchestrator has
read. Archiving is recoverable, and a worker is only archived after its output
is already in the orchestrator's hands.

## The contract

The instructions a session receives are inspectable and extensible, but not
rewritable, because the contract states exactly which acts the watchdog flags.
A free-form replacement could desync the two and make the watchdog wrong.

```sh
bb orchestrator-mode contract                              # the text this thread receives
bb orchestrator-mode contract --rules "Never edit generated/."
bb orchestrator-mode contract --clear-rules
bb orchestrator-mode contract --json                       # plus its length and the append cap
```

**Settings → Installed plugins → oh-my-bb** shows the same text behind
a disclosure, with its length against `configure`'s 4096-character ceiling.

**Project rules** appends its own section to the contract. The append is capped
(370 characters) because `configure` truncates the block, and the tail of it
is the part that says what to do when delegation is impossible. The cap is
measured, not guessed: the budget test builds the largest contract every preset
can produce with an append at the cap and asserts it fits.

**Contract level** picks what a session does itself, and how much it checks:

| Level | What a session does |
| --- | --- |
| `standard` (default) | Delegates the work, records a verdict on every worker, and adds a check unit only where a report cannot settle a unit. |
| `review-heavy` | Puts an independent check unit in front of every unit. Each one runs what the unit claims, and counts against `maxParallelWorkers`, so this roughly doubles the work in flight. |
| `delegate-only` | Hands the reading over too: the watchdog disallows read-only shell commands even when `allowReadCommands` is enabled, and finding things out is a unit of work. CLI delegation remains available. |

The check unit is adversarial, not a reread: it runs what the unit claims (the
tests, the command, the paths), pastes the raw output, and reports `VERDICT: pass`
or `VERDICT: fail`.

## Enforcement limits

- **A command has to look like one, segment by segment.** A `command` row counts
  as work when it names a program an agent plausibly runs (including capitalised
  known programs and builtins such as `Sudo`, `Xargs` or `Eval`), or carries
  shell evidence (a path, a flag, a pipe, a redirect, an assignment). A provider
  that renders a plugin tool call as a command row carries the call's title
  there instead, and a title is not a command — but the title test runs on each
  segment, because a title never contains an unquoted separator: `Review the
  changes; rm -rf build` is a command line, not a sentence. The cost is that a
  bare unknown program name with no arguments reads as a title, and that piping a
  read-only command into a script counts as work, since a script can do
  anything. A write either one performs still shows
  up as a file change.
- **Detection follows the action.** BB exposes no pre-tool-call veto. `block`
  stops a turn after detection, so a fast write can complete before the stop.
- **Grace turns are intentional.** Enabling an idle thread skips its next turn
  for watchdog judgement. Enabling mid-turn skips the active turn and the next
  one. Earlier timeline work is not judged retroactively.
- **This is a coordination aid.** The instructions and classifier are not a
  security boundary or a guarantee that every action will be caught.
- **Workers share your environment by default.** Delegation uses ordinary worker
  threads; with the default `shared` workspace they edit your checkout directly,
  and the plugin neither isolates them nor removes their provider costs. Set the
  workspace to `worktree` for a unit that needs its own copy of the repo, and see
  [Where workers run](#where-workers-run) for what that costs.

## CLI

```sh
bb orchestrator-mode status
bb orchestrator-mode on --enforcement guard
bb orchestrator-mode violations --json
bb orchestrator-mode worker --model claude-haiku-4-5-20251001
bb orchestrator-mode off
```

<details>
<summary><b>All commands</b></summary>

| Command | Does |
| --- | --- |
| `status [--thread <id>] [--json]` | Show mode, enforcement, violations, nudges and delegations. |
| `delegate --task <brief> [--title <title>] [--provider <id>] [--model <id>] [--no-wait] [--timeout <seconds>] [--hidden] [--workspace shared\|worktree] [--thread <id>] [--json]` | Run the same delegation action, with optional worker pins, when the native tool is unavailable. |
| `on [--thread <id>] [--enforcement instruct\|guard\|block] [--json]` | Enable the thread, with an optional enforcement override. |
| `off [--thread <id>] [--json]` | Disable the thread and clear its enforcement override. |
| `scope [--global \| --project <id>] [--enforcement <level>] [--read-commands on\|off] [--child-messages queued\|immediate] [--max-nudges <n>] [--max-parallel <n>] [--max-per-turn <n>] [--contract-preset <standard\|review-heavy\|delegate-only>] [--model-policy pinned\|flexible] [--retention <policy>] [--worker-workspace <shared\|worktree\|mixed>] [--orchestrator-subagents read-only\|all\|none] [--worker-subagents blocked\|allowed] [--worker-provider <id>] [--worker-model <id>] [--clear-worker] [--rules <text>] [--clear-rules] [--inherit <key>] [--inherit-all] [--json]` | With `--global`, read or write the record every project inherits (settings only; the worker execution and rules have their own commands). With `--project`, read or write that project's overrides: settings, worker execution (`--clear-worker` clears execution, fallback chain, and rotation override while keeping project presets) and appended rules. Without either, list every project that has any. |
| `contract [--thread <id>] [--rules <text>] [--clear-rules] [--json]` | Print the exact instructions this thread receives, or set and clear the project rules appended to them. |
| `violations [--thread <id>] [--clear] [--json]` | List violations, or clear them and reset correction counters. |
| `default [on\|off] [--json]` | Show or set the default for new threads. |
| `worker [--provider <id>] [--model <id>] [--reasoning <level>] [--tier <default\|fast>] [--permission <mode>] [--fallback-provider <id>] [--fallback-model <id>] [--fallback-permission <mode>] [--add-fallback] [--remove-fallback <index>] [--clear-fallback] [--rotation <sequential\|round-robin\|round-robin-global\|round-robin-fallbacks>] [--clear-rotation] [--preset <name>] [--clear-preset <name>] [--clear] [--clear-all] [--json]` | Show, set or clear (`--clear` clears worker execution, fallback chain, and rotation while keeping presets; `--clear-all` resets everything) the execution every delegated worker defaults to, the ordered fallback chain (up to 5 entries, worker-level or per-preset), model rotation (`sequential`, `round-robin`, `round-robin-global`, `round-robin-fallbacks`), and named execution presets. With `--preset`, execution, fallback (`--fallback-*`, `--add-fallback`, `--remove-fallback <1-based-index>`, `--clear-fallback`), and rotation (`--rotation`, `--clear-rotation`) flags apply to that named preset. `--fallback-*` without `--add-fallback` sets/patches entry 1; `--add-fallback` appends a new complete entry up to 5; `--remove-fallback` removes a 1-based index. Refuses incomplete pairs, out-of-range indices, overflow past 5, and conflicting flag combinations. |

`--thread` (alias `-t`) defaults to the thread running the command. In an
ordinary terminal, provide a thread ID for thread commands. `delegate` requires
a known calling thread (`--thread` is refused without a caller or when it does
not match the caller). A recorded worker is refused as a caller for delegation
(tool or CLI) and state-changing CLI writes (`scope` writes, `default on|off`,
`worker` writes, `violations --clear`, and `contract --rules`/`--clear-rules`),
and `on` refuses any recorded worker as its target thread — even when a human
runs it with `--thread <worker-id>`. `on`, `off`, `violations --clear`, and
`contract` writes (`--rules`/`--clear-rules`) restrict `--thread` to the
calling thread when a caller is known; humans running the CLI without a thread
context keep `--thread <id>` support (while `on` still refuses any recorded
worker). Caller verification fails closed (`Could not verify caller …`) if
thread metadata cannot be read.

</details>

A delegation that names a `preset` gives every child it spawns that name in its
title, uppercased and colon-separated (`BUILD: Add a retry to src/retry.ts`,
`RESEARCH: find the call sites (check)`), so the sidebar says what a worker is
doing without opening the brief. A title that already names the preset is left
alone, and a delegation without one is titled exactly as before.

Two tools. `orchestrator_delegate({ task, title?, waitForResult?,
timeoutSeconds?, hidden?, workspace?, preset?, verify?, provider?, providerId?, model?,
reasoning?, permissionMode? })` hands one unit to a worker, and
`orchestrator_review({ workerThreadId, verdict, notes?, verifiedBy? })` records
your verdict on the result. The watchdog expects one verdict per worker whose
result was used.
The brief is required and limited to 20,000 characters; the title is limited to
200. Waiting defaults to `true`, with a 900-second timeout (range 10–3,600).
`hidden` defaults to `false`. A timeout returns the worker's status and leaves it
running. `workspace` picks where this one unit runs: `shared` or `worktree`, overriding the
[worker workspace](#where-workers-run) setting for that call. Under a `mixed`
scope it is required, and under `shared` or `worktree` it is the way to make one
unit the exception. `preset` names a stored execution preset, applied under the call's own
arguments; asking for one that is not stored is an error that names the ones
that are, and the contract names the stored kinds so the orchestrator knows what
it may ask for. `verify` adds a [check unit](#reviewing-worker-output). The four
execution arguments are optional and fall back to a preset, then the
[worker execution](#worker-execution), then the project defaults.

Optional `provider` (alias `providerId`, 1–120 characters) and `model`
(1–200) are trimmed; blank pins are rejected. If both provider names are
supplied, they must match. Provider pins are never silently retargeted: name a
model that the pinned provider serves. The CLI equivalents are `--provider`
(aliases `--provider-id` and `--providerId`) and `--model`. Pins take effect
before the first turn and do not require disabling orchestrator mode. Failed
spawns are not retried with unpinned workers; an explicitly configured retry
target still applies.

The bundled [skill](skills/oh-my-bb/SKILL.md) explains the mode, delegation
and CLI; enabled sessions receive the contract directly.

## Scope

Every setting, the worker execution, the execution presets and the appended rules
resolve in layers, highest first:

1. **The thread.** Its own on/off switch and enforcement override, as before.
2. **The project.** Whatever that project overrides under **Settings → Installed
   plugins → oh-my-bb**, with **Scope** set to that project.
3. **Global.** The record every project inherits, edited with **Scope** set to
   Global or `bb orchestrator-mode scope --global`.
4. **The built-in default**, when nothing names a value at all.

A project that overrides nothing inherits everything, so an install that never
touches the selector behaves exactly as it did before. The selector lists Global
plus every project; switching scope clears unsaved drafts and ignores stale
in-flight load responses. The rows below it show each field's effective value
(including inherited Global worker execution, fallback and presets in Project
scope, saving only the project's own overrides), whether it is overridden, and
the Inherit action that hands it back. Numeric inputs (`maxNudges`,
`maxParallelWorkers`, `maxDelegationsPerTurn`) keep local drafts while typing,
commit on blur or Enter, and revert on Escape or empty/invalid input rather than
writing `0`. `defaultForNewThreads` stays global on purpose: it is a composer
default rather than thread behaviour, and its row appears only in Global scope.
`defaultEnabledAtMs` is bookkeeping for it.

```sh
bb orchestrator-mode scope                                     # every project that overrides anything
bb orchestrator-mode scope --global --max-parallel 2           # the record every project inherits
bb orchestrator-mode scope --global --read-commands off        # ...for read-only shell commands
bb orchestrator-mode scope --project <id> --max-parallel 2     # cap fan-out for one project
bb orchestrator-mode scope --project <id> --contract-preset delegate-only --rules "Never touch generated/."
bb orchestrator-mode scope --project <id> --inherit maxNudges  # one field back to the global value
bb orchestrator-mode scope --project <id> --inherit-all        # this project inherits everything again
```

The global worker execution is `bb orchestrator-mode worker`, and the global
rules are `bb orchestrator-mode contract --rules`, so `scope --global` refuses
their flags rather than writing a second copy of the same value.

`status --thread` names the scope it resolved and which fields the project
overrides, so a surprising cap or contract can be traced to the layer that set it.

## Settings

The plugin renders this surface itself: **Settings → Installed plugins →
oh-my-bb → Settings**. It is not BB's settings form, because a
descriptor setting holds one value per install and these resolve per project.
The values are stored by the plugin, and change only through this section, the
CLI, and the composer toggles.

<details>
<summary><b>All settings</b></summary>

| Setting | Default | Effect |
| --- | --- | --- |
| `defaultForNewThreads` | `false` | Enable qualifying root threads created while the default is on, at a user-initiated dispatch. Global only. |
| `enforcement` | `guard` | `instruct`: contract only. `guard`: record and correct. `block`: also stop. A thread override takes precedence. |
| `allowReadCommands` | `true` | Treat recognised read-only shell commands as exploration; when off (or under the `delegate-only` contract preset), all non-delegation commands count as work. |
| `maxNudges` | `3` | Corrective messages per enablement, capped separately for direct work and for unjudged workers (as explained in Settings' **Reminders per thread** help text): each gate has its own budget of this size, and `bb orchestrator-mode status` reports the split; non-negative numbers are rounded down. `0` disables nudges. Recording and `block` stops continue after the cap. |
| `contractPreset` | `standard` | Which [contract level](#the-contract) a session receives. |
| `workerRetention` | `keep` | What happens to a worker once its result has been read: keep it, archive check units, or archive every read worker. |
| `workerWorkspace` | `shared` | Where a delegation runs: `shared`, `worktree`, or `mixed` (the orchestrator names one per unit, see [Where workers run](#where-workers-run)). |
| `orchestratorSubagents` | `read-only` | Allow verified reading definitions, all identified subagents, or no subagent launches. |
| `workerSubagents` | `blocked` | Inject the no-onward-delegation rule, or omit it with `allowed`; neither value grants tools or changes permission mode. |
| `maxParallelWorkers` | `8` | Refuse a delegation while this many workers are running. `0` removes the cap. |
| `maxDelegationsPerTurn` | `20` | Refuse a delegation once a turn has delegated this many. `0` removes the cap. |

Every row except `defaultForNewThreads` is read and written in the selected
scope, and the defaults above are the built-in record a fresh install starts
from. The worker execution and the presets are stored by the plugin too, so they
can use BB's own provider and model picker. See [Worker execution](#worker-execution).

Re-enabling an already enabled thread preserves its nudge count. Disabling it
or clearing violations resets the correction counters.

</details>

<details>
<summary><b>Turning it off</b></summary>

Use the composer dropdown's **Turn off** button or `bb orchestrator-mode off` for one thread.
Use `bb orchestrator-mode default off` to stop enabling future threads.

```sh
bb plugin disable oh-my-bb
bb plugin enable oh-my-bb
```

`bb plugin remove oh-my-bb` uninstalls the plugin.

</details>

## Release notes

See the [0.1.4 release notes](docs/releases/0.1.4.md) for worker model pins,
subagent policies and contributor acknowledgements. The
[0.1.3 release notes](docs/releases/0.1.3.md) cover the composer fix. The
[0.1.2 release notes](docs/releases/0.1.2.md) cover worker controls,
watchdog fixes and upgrade guidance; the
[changelog](CHANGELOG.md) records the full version history.

## Development

```sh
npm install
npm test
npm run typecheck
bb plugin build
bb plugin install path:$PWD --yes
bb plugin dev
```

```text
server.ts   settings, storage, dispatch hook, watchdog, delegation, RPC and CLI
shared.ts   pure policy, command classification and contract text
app.tsx     composer toggle, details dropdown and menu fallback
assets/     canonical delegation icon used by BB
skills/     bundled agent skill
docs/       README logo, screenshots and design notes
```

Tests exercise the pure policy, backend behaviour through the SDK's fake plugin
host, and composer surfaces through React render tests. They cover state
mirroring, default eligibility, grace turns, read-only commands, delegation,
enforcement, RPC and CLI behaviour.

`PLUGIN_OVERVIEW.md` is the store listing. Keep it in step with this README,
the bundled skill and `bb.description` in `package.json`. Keep generated `dist/`
out of Git. Use `npm run check` to run typecheck, tests, and build, and
`npm run release:check` to validate marketplace readiness (`bb plugin publish --check`).
See [PUBLISHING.md](PUBLISHING.md) for the full marketplace checklist and
`.github/workflows/ci.yml` for GitHub Actions CI.

See [screenshot notes](docs/screenshots/README.md) when refreshing the captures.

## Upstream attribution & Licence

`oh-my-bb` is a fork of
[MacHatter1/bb-plugin-orchestrator-mode](https://github.com/MacHatter1/bb-plugin-orchestrator-mode)
(v0.1.4), originally copyright © 2026 MacHatter1 and distributed under the MIT
License. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for full licence and
attribution details.
