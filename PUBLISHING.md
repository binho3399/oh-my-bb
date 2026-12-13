# Publishing `oh-my-bb` to the BB Public Marketplace (`bb-community`)

This checklist reflects the BB public marketplace contract (`publish-a-plugin`
and `bb-plugin-authoring` specifications). Listing on
<https://getbb.app/marketplace> (`bb-community`) is self-service: there is no
pull request and no manual review. A crawler discovers opted-in repositories or
npm packages and reads all listing fields from the latest stable release; the
listing appears within about 30 minutes of the release. Every community listing
displays **"Not reviewed by BB"**.

Status markers below reflect the current state of this local repository:
- `[x]` Done locally
- `[ ]` Todo (requires user approval / remote action / live BB install)

---

## 1. Plugin Identity & `id-claimed` Rules

- Plugin package name: `bb-plugin-oh-my-bb`
- Derived plugin ID: `oh-my-bb`
  - Algorithm (`derive-plugin-id.mjs`): strip npm scope and leading `bb-plugin-`,
    lowercase, replace non-`[a-z0-9-]` characters with `-`, trim edge hyphens,
    reject empty results.
- Reserved / rejected IDs:
  - Must not start with `bb--`.
  - Must not match any plugin bundled with BB (`bb-official`).
  - Must not be `npm`, `cache`, `runtime`, or `snapshots` (reserved BB data directories).
  - Must not already be listed in the live marketplace from another source
    (`id-claimed` error — if claimed, rename the package to get a new ID).

Checklist:
- [x] `package.json` `name` (`bb-plugin-oh-my-bb`) derives valid, unreserved ID `oh-my-bb`.
- [x] Verified `oh-my-bb` is not claimed on the live catalog via `bb plugin publish --check`.

---

## 2. GitHub Repository Requirements (Preferred Source)

The crawler lists a GitHub plugin only when all of the following hold:
- Repository is **public**.
- Repository is **not a fork** (must be created as a standalone repository, not a GitHub fork).
- Repository is **not archived**.
- Repository has the GitHub topic **`bb-plugin`**.
- For a single-plugin repo, `package.json` sits at the repository root (multi-plugin repos must list subdirectories in `.bb/plugins.json`).
- **Release tag:** must be a stable semver tag starting with **`v`**:
  - Root plugin: `vX.Y.Z` (e.g. `v0.1.0`).
  - Subdirectory plugin: `<dir>/vX.Y.Z` (or `<id>/vX.Y.Z`).
  - A bare `X.Y.Z` tag without `v` is **never listed** (`no-release-tag`).
  - Prerelease tags, branches, and the default branch are **never listed**.
  - Every listing field is read from the highest stable tag, not the default branch.
  - Tags are **immutable**: BB refuses a plugin if an installed tag moves to a different commit. Ship fixes as a new version (`v0.1.1`) rather than retagging.

Checklist:
- [x] Local git repository initialized on `main` with `origin` remote pointing to `https://github.com/binho3399/oh-my-bb.git` (`dist/` and `node_modules/` excluded).
- [x] `package.json` `repository`, `homepage`, and `bugs` set to `https://github.com/binho3399/oh-my-bb`.
- [ ] Create public, non-fork, non-archived GitHub repository `binho3399/oh-my-bb`.
- [ ] Add the `bb-plugin` topic to `binho3399/oh-my-bb`.
- [ ] Push `main` and annotated semver tag `v0.1.0` after release approval.

*(Alternative source — npm: keep `"bb-plugin"` in `keywords`, include `dist/`, `PLUGIN_OVERVIEW.md`, file icon, and screenshots in `files`, verify with `npm pack --dry-run --ignore-scripts`, and `npm publish --ignore-scripts`. If published on both GitHub and npm with matching `repository`, the crawler lists it once from npm. A deprecated `latest` version is never listed.)*

---

## 3. Listing Fields (Required & Optional)

Every marketplace listing field comes from files inside the release:

| Listing field | Source | Required? | Status | Current value / notes |
| --- | --- | --- | --- | --- |
| `id` | `package.json` `name` via `derive-plugin-id.mjs` | Required | [x] Done | `oh-my-bb` (from `bb-plugin-oh-my-bb`) |
| `display name` | `bb.name` | Required | [x] Done | `oh-my-bb` (short product name; no "plugin" word) |
| `description` | `bb.description` | Required | [x] Done | 127 chars (< 140), verb-first, outcome-focused, no banned adjectives |
| `icon` | `bb.branding.icon` | Required (or `logo.light`) | [x] Done | `./assets/icon.svg` |
| `tags` | `keywords` | Required for npm; recommended for GitHub | [x] Done | Includes `bb-plugin` plus 8 kebab-case tags (≤ 32 chars, ≤ 10 kept; `bb-plugin`/`bb`/`bb-plugins` dropped automatically) |
| `category` | `bbMarketplace.category` | Recommended (unknown ID is an error; missing lists uncategorized) | [x] Done | `tasks-and-workflows` |
| `secondary categories` | `bbMarketplace.secondaryCategories` | Optional (up to 3 valid category IDs) | [x] Done | `["agents-and-providers", "thread-management"]` |
| `screenshots` | `bbMarketplace.screenshots` | Optional (recommended for visible UI surfaces; up to 6) | [ ] Todo | Omitted until `oh-my-bb` is installed and fresh real screenshots are captured (see §4) |
| `overview` | `PLUGIN_OVERVIEW.md` beside `package.json` | Optional (recommended; invalid file drops overview only) | [x] Done | Present, UTF-8, ≤ 4000 chars, valid Markdown |
| `author` | GitHub repo owner (or npm `repository` owner) | Derived automatically | [ ] Todo | Will derive `binho3399` once pushed to GitHub |

Notes:
- `bbMarketplace` is a top-level `package.json` key beside `bb`. BB ignores it at runtime, and unknown keys inside `bbMarketplace` are errors.
- Valid category IDs (as reported by `bb plugin publish --check`): `agents-and-providers`, `cloud-and-remote`, `code-and-reviews`, `command-line`, `file-viewers-and-editors`, `memory-and-context`, `notifications`, `plugin-development`, `security`, `tasks-and-workflows`, `themes-and-appearance`, `thread-content`, `thread-management`, `token-usage-and-limits`, `utilities`.
- `engines.bb` (`>=0.44`) and `engines.bbPluginSdk` (`>=0.5.29`) are declared in `package.json`.

---

## 4. Icon, Screenshot, and `PLUGIN_OVERVIEW.md` Specifications

### Icon spec (`bb.branding.icon`)
- Either a canonical BB icon name (e.g. `NotebookPen`) or a plugin-relative `.svg` path starting with `./`, at most **256 KiB** (`experimental_icons` entries: at most **32 KiB**).
- Well-formed XML with `<svg>` root; no doctype, processing instructions, `<script>`, `on*` handlers, `<style>`, `<foreignObject>`, remote resources, or private data.
- BB renders SVG icons as single-color CSS masks (`currentColor`), so use a monochrome glyph that reads clearly at 40 px.
- [x] `./assets/icon.svg` created (original monochrome SVG, < 1 KiB, passes `bb plugin build` and `bb plugin publish --check`).

### Screenshot spec (`bbMarketplace.screenshots`)
- Up to **6** plugin-relative paths inside the plugin directory (e.g. `./screenshots/overview.png`).
- Format: **PNG, JPEG, or WebP** whose file extension matches the actual image format.
- Size & resolution: at most **2 MiB** per file and at least **1200 px wide**.
- Must be real captures from BB with `oh-my-bb` installed (no mockups, no splash screens/logos). Capture at device pixel ratio `2` when possible.
- Lead with the primary visible surface (composer toggle + worker delegations), plus additional surfaces (caught violation dropdown, settings scope view).
- Inspect every image before committing to strip tokens, emails, home paths, and unrelated thread text.
- For npm releases, include screenshot paths in `package.json` `files`.
- [ ] Install `oh-my-bb` in an isolated test BB session (after disabling `orchestrator-mode`), capture fresh screenshots, add them to `bbMarketplace.screenshots`, and commit before tagging. *(Not captured yet because local validation did not install `oh-my-bb` over the live `orchestrator-mode` instance.)*

### `PLUGIN_OVERVIEW.md` spec
- Located beside `package.json` (and included in `files` for npm).
- UTF-8, at most **4000 characters** (recommended 700–1800 characters; current file is well under the 4000-character limit).
- Allowed Markdown only: `##` headings, paragraphs, emphasis, strong text, strikethrough, inline code, code blocks, blockquotes, lists, thematic breaks, and links.
- Forbidden: `#` top-level title, repeating `bb.description` as the first sentence, raw HTML, images, tables, footnotes, task lists, control characters, relative links.
- Every link must be an absolute `https://` URL.
- Names exact tools (`orchestrator_delegate`, `orchestrator_review`), CLI (`bb orchestrator-mode`), requirements, external costs (none beyond ordinary BB providers), and the conflict with `orchestrator-mode`.
- [x] `PLUGIN_OVERVIEW.md` passes `bb plugin publish --check` without `invalid-overview`.

---

## 5. Local Validation (`bb plugin publish --check`)

- [x] `npm ci` (or `npm install`) succeeds cleanly.
- [x] `npm run typecheck` (`tsc --noEmit`) passes with 0 errors.
- [x] `npm test` (`vitest run`) passes all tests.
- [x] `npm run build` (`bb plugin build`) succeeds cleanly.
- [x] `bb plugin publish --check` (`npm run release:check`) reports **zero local-fixable errors** (only remote-dependent checks remain until GitHub repo/topic/tag exist).
- [ ] Re-run `bb plugin publish --check` after creating the public GitHub repository and adding the `bb-plugin` topic to confirm **0 errors** before pushing the tag.

---

## 6. Release Steps (Run Only After Explicit User Approval)

Before executing any remote mutation, confirm the exact GitHub account, repository URL, commit SHA, package name/version, tag (`v0.1.0`), and commands.

### Step A — Create public GitHub repo (not a fork)

*(The local `origin` remote is already configured to `https://github.com/binho3399/oh-my-bb.git`; adjust if publishing under a different `OWNER`.)*

```sh
gh repo create OWNER/oh-my-bb --public --description "Keep a BB thread planning and reviewing while child workers execute every edit and command, stopping drift back to direct work."
```

*(Substitute `OWNER` with your GitHub login, e.g. `binho3399`.)*

### Step B — Re-run local check with remote repository live

```sh
npm run check
bb plugin publish --check
```

### Step C — Add topic, tag, and push `v0.1.0`

Use the exact commands printed by `bb plugin publish --check` (with `OWNER` = `binho3399`):

```sh
gh repo edit binho3399/oh-my-bb --add-topic bb-plugin
git tag v0.1.0
git push origin HEAD v0.1.0
```

*(An annotated tag `git tag -a v0.1.0 -m "Release v0.1.0"` is also valid.)*

### Step D — Verify the remote tag

```sh
git ls-remote --tags https://github.com/OWNER/oh-my-bb.git
```

---

## 7. Verify Marketplace Indexing (`report.json`)

The listing appears within about **30 minutes** of the release, and the crawler
publishes one verdict per source at
<https://getbb.app/marketplace/index/v1/report.json>. The lookup key is
`github:OWNER/REPO` (or `github:OWNER/REPO/SUBDIR` / `npm:PACKAGE`).

```sh
curl -s https://getbb.app/marketplace/index/v1/report.json | jq '.sources["github:OWNER/oh-my-bb"]'
```

- `"status": "listed"` with `"version": "0.1.0"` means the listing is live at:
  `https://getbb.app/marketplace/oh-my-bb`
- `"status": "skipped"` includes a `reason` code matching `bb plugin publish --check`
  (e.g. `no-release-tag`, `missing-category`, `invalid-screenshot`, `id-claimed`).
  Fix the issue, bump the version, push a new `vX.Y.Z` tag (never move an existing tag), and re-check.

Checklist:
- [ ] Confirmed `"status": "listed"` in `report.json` after release crawl.
- [ ] Verified listing page at `https://getbb.app/marketplace/oh-my-bb`.
