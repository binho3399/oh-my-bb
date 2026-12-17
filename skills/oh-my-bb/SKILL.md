---
name: oh-my-bb
description: "Use when a thread is in orchestrator mode under the oh-my-bb plugin and must delegate every unit of work instead of doing it, or when the user asks to turn orchestrator mode on or off, check what direct work a thread did, or change how new threads start. Covers the composer toggle, native tools, and the `bb orchestrator-mode` CLI."
---

# oh-my-bb (Orchestrator mode)

`oh-my-bb` (plugin id `oh-my-bb`, a hardened fork of `orchestrator-mode`) adds a
per-thread orchestrator switch. While it is on, that thread does not do the
work. It reads, plans, asks, delegates and reports, and every unit of actual
work goes to a worker thread.

> **Runtime conflict notice:** `oh-my-bb` intentionally keeps the
> `orchestrator_delegate` and `orchestrator_review` tool names and the
> `bb orchestrator-mode` CLI namespace for drop-in workflow compatibility.
> Across plugins, BB keeps the earlier plugin's tool registrations: if
> `orchestrator-mode` is enabled first, `oh-my-bb`'s duplicate tools are dropped
> and BB shows the reason in `oh-my-bb`'s plugin status detail. Always disable
> `orchestrator-mode` first (`bb plugin disable orchestrator-mode`) before
> enabling `oh-my-bb` (and manage this plugin with
> `bb plugin enable|disable|reload|logs|remove oh-my-bb`).

## Recognise it

The composer shows a delegation icon, which BB may group under More plugin
actions. While the mode is on, a dropdown beside the toggle names the enforcement
level and any direct work already caught. The thread's own instructions carry
the full contract, so if you are reading an "# ORCHESTRATOR MODE IS ON" block,
the mode is on for you.

## Commands

```
bb orchestrator-mode status [--thread <id>] [--json]
bb orchestrator-mode delegate --task <brief> [--title <title>] [--provider <id>] [--model <id>] [--no-wait] [--timeout <seconds>] [--hidden] [--workspace shared|worktree] [--thread <id>] [--json]
bb orchestrator-mode on [--thread <id>] [--enforcement instruct|guard|block] [--json]
bb orchestrator-mode off [--thread <id>] [--json]
bb orchestrator-mode violations [--thread <id>] [--clear] [--json]
bb orchestrator-mode default [on|off] [--json]
bb orchestrator-mode worker [--provider <id>] [--model <id>] [--reasoning <level>] [--tier default|fast] [--permission <mode>] [--fallback-provider <id>] [--fallback-model <id>] [--fallback-permission <mode>] [--add-fallback] [--remove-fallback <index>] [--clear-fallback] [--rotation sequential|round-robin|round-robin-global|round-robin-fallbacks] [--clear-rotation] [--preset <name>] [--clear-preset <name>] [--clear] [--clear-all] [--json]
bb orchestrator-mode contract [--thread <id>] [--rules <text>] [--clear-rules] [--json]
bb orchestrator-mode scope [--json]
bb orchestrator-mode scope --global|--project <id>
  [--enforcement instruct|guard|block] [--read-commands on|off] [--child-messages queued|immediate]
  [--max-nudges <n>] [--max-parallel <n>] [--max-per-turn <n>]
  [--contract-preset standard|review-heavy|delegate-only] [--model-policy pinned|flexible]
  [--retention keep|archive-checks|archive-all] [--worker-workspace shared|worktree|mixed]
  [--orchestrator-subagents read-only|all|none] [--worker-subagents blocked|allowed] [--json]
bb orchestrator-mode scope --project <id>
  [--worker-provider <id>] [--worker-model <id>] [--clear-worker]
  [--rules <text>] [--clear-rules] [--inherit <key>] [--inherit-all] [--json]
```

`--thread` defaults to the thread running the command, so an agent can inspect
its own mode. Restrictions:
- `delegate` requires a calling thread: `--thread` is refused without a caller
  or when it does not match the caller.
- A recorded worker is refused as a caller for delegation
  (`orchestrator_delegate` or CLI `delegate`) and state-changing CLI writes
  (`scope` writes, `default on|off`, `worker` writes, `violations --clear`, and
  `contract --rules`/`--clear-rules`).
- `on` refuses any recorded worker as its target thread, even when a human runs
  it with `--thread <worker-id>`.
- `on`, `off`, `violations --clear`, and `contract` writes (`--rules`/
  `--clear-rules`) require `--thread` to match the calling thread when a caller
  is known; humans running the CLI without a thread context keep `--thread <id>`
  (while `on` still refuses any recorded worker).
- Caller verification fails closed if thread metadata cannot be read (`Could
  not verify caller …`).

`--workspace` is required when the scope's worker workspace is `mixed`.
`worker --clear` and `scope --project <id> --clear-worker` clear only the
execution, worker-level fallback chain, and worker-level rotation override
while keeping stored presets; `worker --clear-all` resets everything, presets
included. Editing other fields also keeps presets (and editing a preset's
execution keeps its fallback chain and rotation).
`worker --preset <name>` applies execution, fallback (`--fallback-provider`,
`--fallback-model`, `--fallback-permission`, `--add-fallback`,
`--remove-fallback <index>`, `--clear-fallback`), and rotation
(`--rotation <sequential|round-robin|round-robin-global|round-robin-fallbacks>`,
`--clear-rotation`) flags to that preset instead of the worker configuration,
creating the preset if it does not exist yet and removing it cleanly if
clearing leaves it empty. Without `--add-fallback`, `--fallback-*` sets or
patches entry 1 of the chain (preserving any subsequent entries);
`--add-fallback` appends a new complete fallback entry up to 5 entries
(`MAX_FALLBACKS = 5`); `--remove-fallback <index>` removes the 1-based entry;
and `--clear-fallback` clears the whole chain (or only that preset's chain).
Every fallback entry (worker-level or per-preset) must include both
`--fallback-provider` and `--fallback-model`: a single `--fallback-*` flag may
patch an existing entry 1, while an incomplete patch when no fallback is
stored, an out-of-range or non-integer `--remove-fallback` index, or appending
past 5 fallbacks fails with `invalid_fallback`. `worker` refuses conflicting
flag combinations: `--clear-all` with any other flag; `--clear` with execution,
fallback, rotation, or preset flags; `--preset` with `--clear-preset`;
`--clear-preset` with execution, fallback, or rotation flags;
`--clear-fallback` with `--fallback-*`, `--add-fallback`, or
`--remove-fallback`; `--add-fallback` with `--remove-fallback`;
`--remove-fallback` with `--fallback-*`; and `--rotation` with
`--clear-rotation`.
Running turns receive a message when the mode changes. Session configuration is
refreshed when the provider session is next constructed, but resuming may retain
its original tool list.

Direct messages from child threads queue by default until the orchestrator's
current turn ends. BB retains their content and sender. Compatible queued
updates from one child arrive together, preserving every update and its order.
Interleaved children are batched in order of their first pending update. Matching
execution settings are required; user messages, other waits and existing groups
can prevent batching across a boundary. BB requires one sender per queued group,
so reports from different children remain separate dispatches. Send now overrides the hold. The
`childMessageDelivery` scope setting selects `queued` or `immediate`; use
`--inherit childMessageDelivery` to clear a project's override. User messages,
unrelated senders and idle orchestrators proceed immediately. Automatic child
completion/failure/attention notices use BB's separate system delivery path
and cannot be held by this plugin; waiting delegation tool results also return
directly. Finish the current turn after delegating async work so queued child
messages can reach you.

## Enforcement levels

- `instruct` writes the rules into every turn and checks nothing.
- `guard` (the default) writes the rules and warns the orchestrator when it does
  work itself or leaves a worker unjudged.
- `block` writes the rules too and stops the turn as soon as the orchestrator
  does work itself, though a fast write can still land first.

The watchdog grants grace turns while provider sessions gain the contract: one
when enabled while idle, or the active turn and the next one when enabled
mid-turn. Historical work is not judged. Follow the contract whenever your
session receives it, including during grace turns.

The new-thread default only reaches qualifying root threads created while it is
on, at a user-initiated dispatch. Existing threads, child workers and side chats
are left alone.

Read-only shell commands (`ls`, `cat`, `rg`, `free`, `git status`, `git diff`,
`git log`, `git fsck` with allowlisted read-only flags only, `git branch` with
listing flags only — including `-l`, `--sort`, `--format`, `--points-at` and
`--color`/`--no-color` — `find`, `wc`, `bb status`, `bb orchestrator-mode status`
with `--thread`/`-t <value>` and `--json` only, `bb git status|diff|branches|files`
with their real read-only flags only, `bb provider list`, `bb provider models`)
do not count as work while "Let the orchestrator read with shell commands" is on
— except under the `delegate-only` contract preset, which disallows read-only
shell commands even when that setting is on. Chained commands are allowed when
every segment is read-only.

Redirect, expansion and flag rules:
- Allowed: literal discards to `/dev/null` (`>`, `>>`, `1>`, `2>`, `&>`, `&>>`,
  including attached forms like `ls>/dev/null`) and fd duplications/closes
  (`2>&1`, `1>&2`, `>&2`, `2>&-`), including on chained `find` queries.
- Work: `>&file` and other file redirects; unquoted heredocs containing `$(`,
  backticks or `${` (quoted heredocs — including `$'…'` and `$"…"` delimiters —
  are literal data); mutating `find` actions (`-delete`, `-exec`, `-fprint`),
  `fd -x`/`-X` (even in clusters like `-Hx`), `yq -i`/`-s`/`--split-exp`,
  `rg --pre`/`--hostname-bin`, `sort -o`/`--compress-program`; `git fsck` with
  prefixes of `--lost-found` or unknown flags; `git grep -O` or
  `--open-files-in-pager` (and its prefixes); `bb git log` and unrecognised
  flags on `bb git`/`bb orchestrator-mode status`; Git commands that create or
  delete branches/tags, change remotes or rewrite reflogs; creating images
  (inspecting images is allowed).
- Path-prefixed programs: any program containing `/` counts as work (no
  read-only, help/version, `env` unwrapping or `bb` delegation exemptions)
  unless it is a direct child of `/bin`, `/usr/bin`, `/usr/local/bin`,
  `/opt/homebrew/bin` or `/usr/sbin` (relative paths such as `./evil/npm`,
  `./node_modules/.bin/tsc` or `bin/cat`, traversal paths, nested subpaths and
  non-system paths such as `/tmp/git` are work).
- Structural help and version rule: `--help`, `-h` and `--version` make a
  non-read-only `bb` command read-only only when no option token comes before
  it and nothing comes after it; for non-read-only `git` subcommands, they
  count only right after the subcommand (`git commit --help`). For other known
  programs (excluding wrappers, shell builtins, interactive shells
  `sh`/`bash`/`zsh`/`fish`, and CLIs whose help or version can load
  repo-controlled config, plugins or binaries — `pytest`, `mvn`, `gradle`,
  `pnpm` (Corepack), `yarn`, `cargo`, `rustc`, `poetry`, `make`, `prettier`,
  `jest`), a bare `<program> --help|-h|--version` or that program's standalone
  short version flag (10 `-v`: `node`, `npm`, `npx`, `bun`, `tsc`, `eslint`,
  `docker`, `podman`, `brew`, `terraform`; 11 `-V`: `python`, `python3`, `pip`,
  `pip3`, `uv`, `deno`, `ruff`, `mypy`, `curl`, `wget`, `ssh`) stays read-only
  (`npx <tool> --version` stays work). After a subcommand, `--help`/`-h` is
  read-only only for a per-program allowlist of built-in subcommands across 18
  CLIs (`npm`, `go`, `gh`, `glab`, `docker`, `podman`, `kubectl`, `helm`,
  `terraform`, `aws`, `gcloud`, `az`, `brew`, `apt`, `apt-get`, `pip`, `pip3`,
  `uv`, e.g. `npm install --help`); unknown subcommands, plugin/extension
  dispatch (`gh` extensions, `kubectl`/`docker`/`brew` plugins),
  `run`/`exec`/`dlx` followed by a script, and unknown or excluded programs
  with `--help`/`--version` count as work.
- Under `env`, `-u`/`--unset` and `-C`/`--chdir` take values; linear
  `-S`/`--split-string` (attached or clustered) classifies its command; `-P`,
  unmodelled options and command-variable assignments (`PATH`, `GIT_CONFIG_*`,
  `LESSOPEN`, `RIPGREP_CONFIG_PATH`, etc.) count as work; nested unwrapping is
  depth-capped at 32 and fails closed.
- Capitalised known programs (`Sudo`, `Xargs`, `Eval`, etc.) count as commands,
  not prose. If classifying a row throws, the watchdog fails closed and records
  a violation.

Your provider's own subagents follow the scope's **Orchestrator subagents**
policy. Under the default `read-only`, only reading definitions with
launch-specific provenance and capability proof can be allowed. BB currently
exposes no such proof, so native launches remain unverified work, including
Explore and Plan. Familiar names and cached context snapshots confer no trust.
`none` prohibits launches, while `all` allows identified subagents, including
editing ones, within existing user and parent authority. Codex coordination
(waiting, messaging, resuming or closing) is allowed under every policy. An OMP
tool whose identity was erased to `other` cannot establish a subagent exemption.
Delegate unverified units with `orchestrator_delegate` instead.

## Delegating

Use the `orchestrator_delegate` tool, which the mode selects for the thread.
If it is unavailable, use `bb orchestrator-mode delegate --task 'complete brief'`.
The CLI runs the same worker creation, recording and result handling. It is
allowed even when read-only shell exploration is disabled. Quote the brief
safely; `--no-wait` lets you start independent workers without waiting.
Give it a complete, self-contained brief: the worker cannot see this
conversation. Fan out independent units; sequence only real dependencies.

Arguments are `task` (required, at most 20,000 characters), `title` (optional,
at most 200), `waitForResult` (default `true`), `timeoutSeconds` (default `900`,
integer range 10 to 3,600), `hidden` (default `false`), `preset` (optional, a
stored execution preset), `verify` (default `false`, adds the check unit
described below) and `provider` (alias `providerId`), `model`, `reasoning`, `permissionMode` for this
one unit. With `waitForResult: false` the worker keeps running: inspect it later
and review its result.

Optional `provider` (alias `providerId`, 1–120 characters) and `model`
(1–200) are trimmed; blank pins are rejected. If both provider names are
supplied, they must match. Provider pins are never silently retargeted: name a
model that the pinned provider serves. The CLI equivalents are `--provider`
(aliases `--provider-id` and `--providerId`) and `--model`. Pins take effect
before the first turn and do not require disabling orchestrator mode. Failed
spawns are not retried with unpinned workers; an explicitly configured retry
target still applies.

A resumed session may retain an older native tool schema without the pin
arguments. Use the CLI with `--provider` and `--model` rather than unpinned
delegation in that case.

### Following up with a worker

`bb thread tell <worker-id> ...` (alias `message`) counts as delegation when
the target is in this orchestrator's retained delegation records. It remains
allowed when read-only shell exploration is disabled. Literal quoted messages
and `--message-file <path>` can carry the follow-up. For stdin, use a quoted
heredoc delimiter so the shell cannot execute substitutions in the message:

```sh
bb thread tell <worker-id> --model <model-id> --mode steer --message-file - <<'FOLLOWUP'
Review the implementation and add the missing tests in your worker thread.
FOLLOWUP
```

Unknown/unrecorded targets (including the orchestrator itself), unquoted
heredocs, command substitutions outside literal message data, file-output
redirects and mixed chains doing local work are not delegation. Each worker
in a chained follow-up must be recorded. Up to 30 delegation records are
retained per thread, with up to 60 unsettled or unjudged records kept ahead of
settled history.

## Recording a verdict

Every worker whose result you used needs a verdict before you finish the turn.
Call `orchestrator_review` with the worker's thread id, `accepted` or `rejected`,
and a line of notes. `orchestrator_review` refuses a verdict while the worker is
still running — wait for it to finish first. A failed primary worker retried on
a fallback is superseded and owes no verdict (judge the retry instead). A turn
that ends with unjudged workers gets one reminder. A rejected result is
re-delegated, never patched by you.

`verify: true` on a delegation spawns an independent check unit on the execution
and worktree that actually ran (so after a fallback retry, on the retry's
execution and worktree) that inspects the repository and reports `VERDICT: pass`
or `VERDICT: fail`. Both the verifier brief (carrying the original brief and
the worker's output) and the check report keep head and tail when truncated to
8,000 characters, with the final `VERDICT:` line preserved. Its report comes
back with the worker's, and its thread is recorded as that delegation's
evidence. Use it when you cannot judge a unit from its report alone.

## Choosing the worker's execution

Workers run on the provider, model and access the settings section's worker rows
name, falling back to this project's remembered defaults. The scope is pinned by
default, so a delegation must not pass `provider`, `model`, `reasoning` or
`permissionMode`: every
worker runs on what the settings say. Only when the user switches the scope to
`flexible` do those work, and then a hard unit may take a stronger model
and a mechanical one a cheaper one. A refusal names the policy; re-delegate
without the argument rather than asking for it again.

`preset` names a kind of work the plugin has a saved setup for, such as `build`,
`review` or `research` when one of those is stored: the contract lists the stored
kinds, and one that is not stored is refused rather than ignored. Under
`flexible` your own arguments beat the preset for that unit; under the default
`pinned` the preset is how a unit gets a different execution, because raw
`model`, `provider`, `reasoning` and `permissionMode` are refused (a preset may
still carry a permission). Naming one also titles the child
`BUILD:`, `REVIEW:` or `RESEARCH:`, so the sidebar shows what it is doing.

`workspace` picks where the unit runs. `shared` (the default) uses the checkout
you are in, so its edits are visible to you immediately. `worktree` gives the
unit its own worktree and branch (branched from the orchestrator's current
branch when known, falling back to the project's default branch otherwise);
nothing it writes lands in your checkout, the result names the branch, and the
user merges it. Ask for `worktree` when two units would touch the same files,
or when a unit should not disturb the working tree.

Under a `mixed` scope every delegation has to name one. To land a worktree unit,
delegate the merge as its own unit with `workspace: "shared"`, naming the branch
to bring in; merging by hand counts as doing the work yourself.

When the plugin has a fallback chain configured (up to 5 ordered entries), it
automatically retries a failed worker along the chain before reporting failure,
so do not re-run a failed unit by hand. A delegation naming a `preset` uses
that preset's own fallback chain when configured and otherwise the worker-level
chain; each retry keeps the lane's reasoning level and permission mode unless
the fallback overrides them. Model rotation (`sequential`, `round-robin`,
`round-robin-global`, or `round-robin-fallbacks`) resolves the same way (preset
`modelRotation`, else worker `modelRotation`, defaulting to `sequential`):
`sequential` starts on the primary and walks fallbacks in order; `round-robin`
rotates delegations per project across the deduplicated
`[primary, ...fallbacks]` ring and falls back along the rest of the ring;
`round-robin-global` does the same using one shared counter across all projects
(still separate per preset); `round-robin-fallbacks` starts on the primary and
lazily rotates which fallback runs first only when the primary fails (with 2+
fallbacks).
Under `flexible` policy, call-level `provider`/`providerId` or `model`
overrides disable primary rotation for that call. In project scope, a project
`fallbacks` chain or complete `fallback` pair replaces the global worker chain,
project `modelRotation` overrides global rotation when set, and a project
preset replaces the global preset of the same kind as a whole (including its
fallback chain and rotation, with no field-wise inheritance), so a project
preset without its own fallbacks retries on the effective worker-level chain
and without its own rotation inherits the effective worker-level rotation.

Synchronous delegations (`waitForResult` omitted or `true`) walk all fallback
candidates under one shared total timeout deadline (`timeoutSeconds`), stopping
each failed worker best-effort before spawning the next retry, reusing the same
checkout or worktree, and chaining `supersededBy` across attempts. Asynchronous
delegations (`waitForResult: false`) retry spawn failures before returning and
automatically retry turn failures (`thread.failed`) along remaining candidates
in the background (reusing the same checkout or worktree, chaining
`supersededBy`, and reporting combined failure text only if all fallbacks are
exhausted). When configured, the contract's `workerBudget` sentence summarizes
the active fallback chain, rotation mode, and per-preset overrides within the
4096-character instruction budget (capping long lists with `+N more`).

Valid ids come from `bb provider list` and `bb provider models <provider>`, both
read-only. On a catalog cache miss during saves or delegations, the plugin
triggers an on-demand single-flight catalog refresh before refusing an unknown
provider or model. A model the catalog does not offer is refused with the
available ids named, so pass a model you have seen there rather than guessing. A
`permissionMode` that the selected provider does not support is also refused on
config writes, delegations and fallback retries with an error naming the preset
or context and the provider's supported modes — validating every effective
preset after merging project overrides over Global, rejecting merged fallbacks
whose `model` does not belong to `providerId` once the catalog is known, and
validating a preset fallback's effective retry permission
(`fallback.permissionMode`, else preset `permissionMode`, else worker
`permissionMode`) and a worker-level fallback's effective retry permission
(`fallback.permissionMode`, else worker `permissionMode`, plus each preset
without its own fallback using `workerFallback.permissionMode`, else preset
`permissionMode`, else worker `permissionMode`) against the fallback provider's
supported modes. Warnings are logged, returned in RPC `warnings`, and printed
as `Warning:` lines on `stderr` by the CLI (for both reads and writes, in both
text and `--json` modes) in non-blocking cases: when the provider catalog
cannot be read while saving a new or changed fallback (skipping
model-to-provider verification), when an unrelated write keeps an unchanged
stored `(providerId, model)` pair whose provider is currently unavailable or
unlisted (also skipping the capability check when its effective
`permissionMode` is unchanged, while newly entered or changed values remain
fail-closed), and when provider capabilities cannot be read or a provider
reports no supported `permissionModes` (skipping `permissionMode`
verification). Preset fallbacks store only `providerId`, `model`, and optional
`permissionMode` both on load and across all write paths (RPC, CLI, and
Settings), stripping `reasoningLevel` and `serviceTier` so retries keep the
lane's reasoning. Kept stored pairs whose provider is unavailable or unlisted
are flagged in `worker`, `status`, and `scope` output (`(provider unavailable)`
/ `(provider not in catalog)` inline in text output and in the `worker`
description string of `scope --json`, plus `Warning:` lines on `stderr`,
keeping `worker --json`, `status --json`, and `scope --json` pure base JSON
on `stdout`). When a delegation call overrides
`provider`/`providerId` or `model`, invalid or incompatible primaries are
refused before spawn rather than retrying on the fallback; whenever a fallback
retry is refused or fails (unavailable fallback provider, unsupported fallback
permission mode, retry spawn error, or superseded-state write failure), the
error includes the failed worker's thread ID when one ran (so you can still
record a verdict), plus the running retry worker's thread ID if the retry
already spawned before the superseded-state write failed, or the primary's
start-failure reason when the primary never started.

Two caps can refuse a delegation: workers running at once, and workers per turn.
The refusal names the cap, and it is not a provider failure, so re-delegating
through the retry target will not help. Fold what came back into a report
instead.

The default corrective-message cap is three per enablement. Recording and
block-mode stops continue after the cap. Clearing violations or disabling the
thread resets correction counters.

Do not try to turn the mode off yourself or work around it. If the work genuinely
cannot be delegated, say so and stop, and ask the user to turn the mode off in
the composer.
