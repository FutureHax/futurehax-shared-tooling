# futurehax-shared-tooling

[![CI](https://github.com/FutureHax/futurehax-shared-tooling/actions/workflows/ci.yml/badge.svg)](https://github.com/FutureHax/futurehax-shared-tooling/actions/workflows/ci.yml) [![Release](https://github.com/FutureHax/futurehax-shared-tooling/actions/workflows/release.yml/badge.svg)](https://github.com/FutureHax/futurehax-shared-tooling/actions/workflows/release.yml) [![Latest Release](https://img.shields.io/github/v/release/FutureHax/futurehax-shared-tooling?sort=semver)](https://github.com/FutureHax/futurehax-shared-tooling/releases) ![License: All Rights Reserved](https://img.shields.io/badge/license-All%20Rights%20Reserved-red)

Shared development tooling for all FutureHax projects. Added as a git submodule at `.shared-tooling/` in each consuming project.

## Quick Start

Add to an existing project:

```bash
git submodule add https://github.com/FutureHax/futurehax-shared-tooling.git .shared-tooling
```

Or use the automated migration script:

```bash
.shared-tooling/scripts/migrate-project.sh /path/to/project foundry-module
```

## What's Included

| Directory      | Purpose                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| `eslint/`      | ESLint flat configs (Foundry module, extended, Node base, TypeScript)                                     |
| `commitlint/`  | Commitlint presets (Foundry module with `tweak` type, generic base)                                       |
| `prettier/`    | Prettier config (`printWidth: 120`)                                                                       |
| `lint-staged/` | lint-staged configs (full, minimal, Node base)                                                            |
| `husky/`       | Pre-commit and commit-msg hook scripts with CI skip                                                       |
| `secrets/`     | Secret scanning: pinned gitleaks, shared rules, one script for hook, CI and sweep                         |
| `taskfile/`    | Taskfile.yml includes for common tasks                                                                    |
| `mcp/`         | Deploy, health check and MCPProxy refresh for MCP servers; Obsidian vault sync                            |
| `release/`     | Build scripts, Foundry semantic-release plugin, install scripts, Patreon patron injector                  |
| `releaserc/`   | semantic-release config factories                                                                         |
| `rules/`       | Baseline Cursor rules per project type (e.g. `next-app/`)                                                 |
| `skills/`      | Baseline agent skills per project type (e.g. `next-app/`)                                                 |
| `scripts/`     | Migration and setup utilities, the [doctor library](#doctor-library), and [agent rule sync](#agent-rules) |

## Secret scanning

`secrets/scan.sh` is the only entry point. The pre-commit hook, CI and the weekly sweep all call it, so they share one set of rules (`secrets/gitleaks.toml`) and one pinned gitleaks.

- **Hook:** `husky/pre-commit.sh` scans staged changes first and blocks on a finding. It downloads gitleaks on first use.
- **CI:** call the reusable workflow. Repos that call a FutureHax doctor workflow already get it.

  ```yaml
  jobs:
    secrets:
      uses: FutureHax/futurehax-shared-tooling/.github/workflows/secret-scan.yml@main
  ```

- **Mode:** CI only warns until the repo sets the Actions variable `SECRET_SCAN_MODE` to `block`.
- **False alarms:** add the fingerprint to `.gitleaksignore` with a comment saying why. Inline `gitleaks:allow` comments are ignored, so every exception is in one file.
- **Real secrets:** rotate first, then remove. Deleting the line leaves the value in history.

Do not add a `.gitleaks.toml` to a project. One without `useDefault = true` loads no rules and passes everything.

## Local CI

Runs a repo's pull request checks on your machine before a push, from the unmodified workflow files, with [act](https://github.com/nektos/act) and Docker. Off unless a push asks for it:

```sh
LOCAL_CI=1 git push       # run the checks, then let GitHub skip the ones that passed
LOCAL_CI=check git push   # run the checks only; GitHub runs them again
```

- **What runs:** `ci.yml` and `doctor.yml`, for the commit being pushed. Uncommitted changes are left out. A failed check stops the push.
- **What GitHub skips:** a pass is saved in the repo variable `LOCAL_CI_PASSED` as `<workflow>@<commit>`. The shared CI and doctor workflows read it in a job-level `if`, which GitHub evaluates without a runner. The secret scan, pushes to `main`, releases and deploys always run.
- **What is not saved:** a branch that is behind the default branch, and a workflow with jobs that cannot run here (macOS, Windows). GitHub runs those as usual.
- **Trust:** anyone who can write repo variables can mark a commit as passed. That is the same group that can push.

Needs Docker, `jq` and a signed-in `gh`. act is downloaded on first use, and the image (`catthehacker/ubuntu:act-latest`) is about 2.4 GB. The jobs get your `gh` token; set `LOCAL_CI_TOKEN` to a token with read access to repos and packages to give them less.

On a machine where another WSL distro runs Docker (the local Actions runners do), the distros share one network. Without the flags below, Docker rewrites the other distro's firewall rules. With them, it deletes the other distro's `docker0` bridge as it starts, and image builds there fail until the bridge is back. Start it only while no runner job is building an image, and put the bridge back right after:

```bash
sudo sh -c 'nohup dockerd --bridge=none --iptables=false --ip6tables=false --ip-forward=false >/var/log/dockerd.log 2>&1 &'
sleep 5
ip link show docker0 || sudo sh -c 'ip link add name docker0 type bridge && ip addr add 172.17.0.1/16 brd 172.17.255.255 dev docker0 && ip link set docker0 up'
```

### Wiring

[Automatic bumps](#automatic-bumps) add `.husky/pre-push` (from `templates/pre-push`) to every repo that has a `.husky/pre-commit` and no pre-push hook of its own. Repos that call the shared CI and doctor workflows need nothing else. A `ci.yml` with its own jobs needs this on each job that has no `needs`:

```yaml
if: ${{ github.event_name != 'pull_request' || !contains(vars.LOCAL_CI_PASSED, format('ci@{0}', github.event.pull_request.head.sha)) }}
```

Use `doctor@{0}` in `doctor.yml`. The doctors report what is missing as `ci.local-ci`.

## Skip repeated tests

A merge to `main` runs the same tests its pull request just passed. `.github/workflows/already-tested.yml` skips them when the merged code is exactly the code that passed:

```yaml
jobs:
  tested:
    uses: FutureHax/futurehax-shared-tooling/.github/workflows/already-tested.yml@main
    permissions:
      contents: read
      actions: read
      pull-requests: read
  test:
    needs: tested
    if: ${{ !cancelled() && needs.tested.outputs.skip != 'true' }}
```

- **Skips when:** the push is the merge of one pull request, its branch already held everything on `main`, and the same workflow passed on it.
- **Runs when:** anything differs, someone pushed straight to `main`, or a lookup failed. `!cancelled()` matters: without it a failed lookup would skip the tests.
- **Pull requests:** nothing changes, and no runner is used.
- **Do not use it on:** releases, deploys, secret scans, jobs that do something only on `main`, or a workflow that others call.

## Project Types

### `foundry-module` (default)

Standard Foundry VTT module with base globals (`game`, `ui`, `Hooks`, `Actor`, `Item`, etc.).

### `foundry-module-extended`

Adds legacy Application framework globals (`Dialog`, `Application`, `FormApplication`, `renderTemplate`).

### `foundry-content`

Extended globals + REFERENCE directory ignores for content/adventure modules.

### `node-base`

Generic Node.js project without Foundry globals.

### `mcp-server`

Node.js MCP server that deploys when `main` changes. Uses the `node-base` configs and adds:

- `taskfile/mcp-server.yml`: the `node-base` tasks plus `deploy:status` and `deploy:rollback SHA=<commit>`
- `templates/mcp-server/`: CI, Deploy and shared-tooling bump workflows, which call the reusable ones in `github-workflows`

`scripts/migrate-project.sh <repo> mcp-server` sets all of this up. See [MCP deploys](#mcp-deploys).

### `next-app`

FutureHax Next.js web app (Chakra UI), audited by
[`futurehax-next-doctor`](https://github.com/FutureHax/futurehax-next-doctor).
Provides:

- `eslint/next-app.mjs` — `createNextConfig()` (wraps `eslint-config-next` + Prettier)
- `releaserc/next-app.js` — `createReleaseConfig({ chartPath })` (optional Helm versioning)
- `taskfile/next-app.yml` — dev/build/lint/type-check/test/db/release tasks
- `rules/next-app-firebase/next-app-spec.mdc` — baseline Cursor rule for
  Firebase App Hosting apps scaffolded from
  [`nextjs-firebase-webapp-template`](https://github.com/FutureHax/nextjs-firebase-webapp-template)
  (Chakra UI + Firestore + App Hosting). Most product apps use this one.
- `rules/next-app-base/next-app-spec.mdc` — baseline Cursor rule for apps with
  no data layer or deploy path, such as
  [`nextjs-webapp-template`](https://github.com/FutureHax/nextjs-webapp-template)
- `rules/next-app/next-app-spec.mdc` — the alpha-5 / Prisma + Helm profile
  (Prisma + PostgreSQL on Helm/Flux, GKE). Only for apps that actually run
  Prisma and Helm/Flux; not the default.
- `skills/next-app/writing-nextjs-app-spec/` — baseline agent skill

Consumer examples:

```javascript
// eslint.config.mjs
import { createNextConfig } from "./.shared-tooling/eslint/next-app.mjs";
export default createNextConfig();
```

```javascript
// release.config.cjs
const { createReleaseConfig } = require("./.shared-tooling/releaserc/next-app.js");
module.exports = createReleaseConfig({ chartPath: "chart/my-app" });
```

```typescript
// commitlint.config.ts
export { default } from "./.shared-tooling/commitlint/base.ts";
```

Symlink the baseline rule and skill into the app's `.cursor/`, picking the rule
variant for the deploy profile. `futurehax-next-doctor` checks the link matches
the profile and `next-doctor apply` creates it. Run from the repo root:

```bash
mkdir -p .cursor/rules .cursor/skills
# Run exactly ONE of the three rule links below.
# Firebase App Hosting apps:
ln -s ../../.shared-tooling/rules/next-app-firebase/next-app-spec.mdc .cursor/rules/next-app-spec.mdc
# Apps with no data layer or deploy path:
# ln -s ../../.shared-tooling/rules/next-app-base/next-app-spec.mdc .cursor/rules/next-app-spec.mdc
# Prisma + Helm/Flux apps only (alpha-5 profile):
# ln -s ../../.shared-tooling/rules/next-app/next-app-spec.mdc .cursor/rules/next-app-spec.mdc

# Every app:
ln -s ../../.shared-tooling/skills/next-app/writing-nextjs-app-spec .cursor/skills/writing-nextjs-app-spec
```

## Consumer Config Examples

### eslint.config.mjs

```javascript
import { createFoundryConfig } from "./.shared-tooling/eslint/foundry-module.mjs";
export default createFoundryConfig({
  extraGlobals: { ActorSheet: "readonly" },
  ignores: ["REFERENCE/**"],
});
```

ESLint 10 only lints `.js`/`.mjs`/`.cjs` unless `files` lists other extensions. `createFoundryConfig` always matches those JS globs. When `@typescript-eslint/parser` or the `typescript-eslint` package is installed in the consumer, it also matches `.ts`/`.mts`/`.cts`/`.tsx` and uses that parser. Pass `typescript: false` to skip the TypeScript block.

```javascript
// TypeScript modules (parser resolved from the app's node_modules)
export default createFoundryConfig({ extraGlobals: { ActorSheet: "readonly" } });
```

### commitlint.config.ts

```typescript
export { default } from "./.shared-tooling/commitlint/foundry-module.ts";
```

### lint-staged.config.js

```javascript
module.exports = require("./.shared-tooling/lint-staged/full.js");
```

### .releaserc.js

```javascript
const { createReleaseConfig } = require("./.shared-tooling/releaserc/foundry-module.js");
module.exports = createReleaseConfig();
```

### Taskfile.yml

```yaml
version: "3"
dotenv: [".env"]
includes:
  shared: .shared-tooling/taskfile/foundry-module.yml
vars:
  MODULE_ID: my-module
tasks:
  default:
    cmds: [task --list]
```

### .husky/pre-commit

```sh
./.shared-tooling/husky/pre-commit.sh
```

### package.json

```json
{
  "prettier": "./.shared-tooling/prettier/base.json"
}
```

## Fleet manifest

`fleet.json` is the one list of FutureHax repos that fleet automation reads. `.github/workflows/propagate.yml` builds its dispatch list from it. The module-doctor and next-doctor compliance audits read it too: each audits the entries for its own `doctor` and skips `audit: false`. A repo that is not listed is not audited, so the audits print a warning for any module or Next.js repo they find outside the list.

```json
{
  "repo": "chaos-survival-mode",
  "type": "foundry-module",
  "doctor": "module",
  "audit": false,
  "reason": "...",
  "canonicalLocalDir": "chaos-survival-mode"
}
```

| Field               | Required | Values                                                                                                         |
| ------------------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| `repo`              | yes      | GitHub repo name under the `org` at the top of the file. Use the current name, not one that redirects          |
| `type`              | yes      | `foundry-module`, `next-app`, `kmp-app`, `mcp-server`, `node`, `template`                                      |
| `doctor`            | yes      | Which doctor baseline applies: `module`, `next`, `commons`, `kmp`, or `null` for none                          |
| `audit`             | no       | Only `false`: the scheduled compliance audits skip this repo. Needs a `reason`                                 |
| `reason`            | no       | Why `audit` is `false`                                                                                         |
| `propagate`         | no       | Only `false`: the repo gets no `bump-shared-tooling` dispatch. Every other entry gets one                      |
| `canonicalLocalDir` | no       | The local checkout folder that owns the repo, when the name differs or a stale second clone of the repo exists |

Entries are sorted by repo name, ignoring case. This repo is public, so the manifest holds repo names and nothing else about them.

To add a repo, add one entry and run the check:

```bash
node --test fleet/*.test.cjs
```

CI runs the same test. It fails on a duplicate name, an unknown type or doctor, an unknown field, or `audit: false` with no reason.

To see who a release would dispatch to, run the filter the workflow uses:

```bash
jq -r -f fleet/propagate.jq fleet.json
```

To see which repos a compliance audit covers:

```bash
jq -r --arg doctor module -f fleet/audit.jq fleet.json
jq -r --arg doctor next -f fleet/audit.jq fleet.json
```

The **Propagate to fleet** workflow can also be started by hand. Its `dry-run` input is on by default and prints the list without dispatching.

## MCP deploys

A push to `main` runs CI on a GitHub runner. If it passes, a self-hosted runner on the server calls one of these scripts. They are installed on the servers, so changing them here needs a reinstall there.

| Script               | What it does                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp/mcp-deploy.sh`  | Checks out one commit from `main`, installs dependencies if they changed, restarts and health-checks. Restores the previous commit on failure |
| `mcp/mcp-smoke.mjs`  | The health check: a real MCP handshake that must return at least one tool                                                                     |
| `mcp/mcp-refresh.sh` | Runs on the MCPProxy host. Reconnects one allowed upstream and approves its held tools                                                        |
| `mcp/vault-sync.sh`  | Fast-forwards one Obsidian vault and leaves local edits in place                                                                              |

`mcp-deploy` refuses to run if tracked files were edited on the server, if the commit is not on `main`, or if it is older than the live one (use `--rollback`). It never resets or cleans a checkout, and it does not install systemd unit changes.

Vault repos need only `templates/vault-sync.yml`, copied to `.github/workflows/` with the vault name filled in.

Servers are listed in `servers.conf`; see `mcp/servers.conf.example`. Real hostnames and paths stay in the private `github-workflows` repo because this one is public.

Run the tests with `node --test mcp/*.test.cjs`.

## Patreon Patron Injection (Foundry modules)

`release/inject-patrons.js` fetches the active patron list from the Patreon Creator API and injects a "Thank You, Patrons!" section into any compendium journal page that contains the FutureHax Patreon link.

### Required env vars

| Variable                | Source                                                                                             | Description                           |
| ----------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `PATREON_CREATOR_TOKEN` | [patreon.com/portal](https://www.patreon.com/portal) → Clients & API Keys → Creator's Access Token | Long-lived token for your campaign    |
| `PATREON_CAMPAIGN_ID`   | Same portal page, or from `futurehax-patreon/.env`                                                 | Numeric campaign ID (e.g. `16174438`) |

These should be set in each module's `.env` (for local development) and as GitHub Actions secrets for CI.

### How modules use it

```json
// package.json
{
  "scripts": {
    "inject-patrons": "node .shared-tooling/release/inject-patrons.js",
    "pack": "npm run inject-patrons && node tasks/pack-compendiums.js"
  }
}
```

Or via Taskfile:

```bash
task inject:patrons
```

### Injection marker

The script looks for `<!-- PATRONS_START -->...<!-- PATRONS_END -->` in journal page HTML and replaces it on each run (idempotent). If no marker is found but the Patreon link paragraph is present, the marker is inserted automatically after the `</p>`. Use `module-doctor apply --yes` to add both the link and marker to a module that is missing them.

### Zero active patrons safety

If the API returns 0 active patrons (possible API hiccup), the script exits 0 with a warning and does **not** overwrite the existing list.

## Doctor library

`scripts/doctor-lib.sh` holds what the bash `doctor` scripts in the templates share (`wear-watchface-template`, `wear-watchface-template-digital`, `runelite-plugin-template` and repos scaffolded from them). Those scripts check the local toolchain, so they stay bash. Source the library, do not run it. It needs bash 4.1 or newer and sets no shell options.

```bash
#!/usr/bin/env bash
set -u
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1
. .shared-tooling/scripts/doctor-lib.sh

doctor_begin "My doctor" "$@"
set -- ${DOCTOR_ARGS[@]+"${DOCTOR_ARGS[@]}"} # "$@" without --json

doctor_detect_jdk
doctor_check_jdk 17
doctor_check_gradle_wrapper
doctor_check_node 20
if [[ -f settings.gradle.kts ]]; then
	pass project.settings "settings.gradle.kts present"
else
	fail project.settings "settings.gradle.kts missing"
fi
doctor_finish
```

| Function                                       | What it does                                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `doctor_begin <title> [args...]`               | Prints the title and takes `--json` out of the arguments. The rest land in `DOCTOR_ARGS`.                                     |
| `pass <id> <message> [description] [severity]` | Records a passed check. `severity` is what the check would report on failure (default `error`).                               |
| `fail <id> <message> [description]`            | Records a failure (severity `error`).                                                                                         |
| `warn <id> <message> [description]`            | Records a warning.                                                                                                            |
| `info <id> <message> [description]`            | Records a note.                                                                                                               |
| `doctor_detect_jdk`                            | Points `JAVA_HOME` at the JDK of the installed `javac` when `JAVA_HOME` is unset or has no compiler. Records nothing.         |
| `doctor_check_jdk <min> [--runtime] [id]`      | Fails unless `javac` is at least `<min>`. With `--runtime` the `java` on `PATH` must meet it too. Default id `toolchain.jdk`. |
| `doctor_check_gradle_wrapper [id]`             | Fails unless `gradlew` is executable and the wrapper jar and properties exist. Default id `toolchain.gradle-wrapper`.         |
| `doctor_check_node <min> [id]`                 | Fails unless Node's major version is at least `<min>`. Default id `toolchain.node`.                                           |
| `doctor_finish`                                | Prints the summary and exits: 1 when any check failed, otherwise 0. Warnings and notes do not fail the run.                   |

`description` defaults to the message. The counters are `DOCTOR_FAILURES`, `DOCTOR_WARNINGS`, `DOCTOR_INFOS` and `DOCTOR_PASSED`. The `doctor_check_*` functions return non-zero when they record a failure, so a script can skip checks that depend on them.

With `--json` (or `DOCTOR_JSON=1`) everything human-readable goes to stderr, including the output of commands the script runs, and `doctor_finish` prints one report on stdout. It has the `RepoReport` shape of the FutureHax doctor CLIs. `repoPath` is the directory the library was sourced from; set `DOCTOR_ROOT` to change it.

```json
{
  "repoPath": "/path/to/repo",
  "generatedAt": "2026-12-22T10:00:00Z",
  "results": [
    {
      "id": "toolchain.jdk",
      "description": "JDK 17 or newer with javac",
      "severity": "error",
      "passed": true,
      "message": "JDK 21 at /usr/lib/jvm/java-21"
    }
  ],
  "summary": { "errors": 0, "warnings": 0, "infos": 0, "passed": 1 }
}
```

`summary.passed` counts passed checks. The other three count the checks that did not pass, by severity.

A template that must also work without the submodule sources the library when `.shared-tooling/scripts/doctor-lib.sh` exists and otherwise defines the functions it calls inline, with the same arguments.

## Workflow refs

`scripts/migrate-workflow-refs.mjs` moves a repo's workflow callers from `@main` to the `v1` tag of the shared FutureHax workflows.

```bash
node .shared-tooling/scripts/migrate-workflow-refs.mjs          # this repo
node .shared-tooling/scripts/migrate-workflow-refs.mjs ../other # another repo
node .shared-tooling/scripts/migrate-workflow-refs.mjs --check  # exit 1 if anything would change
```

In every `.github/workflows/*.yml` it:

- changes `FutureHax/github-workflows/...@main` to `@v1`, and does the same for the reusable workflows and root action of the four doctor repos
- moves module-doctor callers of the legacy `doctor-check.yml` to `doctor-check-v2.yml`
- removes a `commons_doctor_version:` override, and the `with:` block if that leaves it empty, so the workflow's own default applies

It leaves a ref pinned to a commit or to another tag, any other repo's workflows (the shared secret scan among them) and commented-out lines. Running it twice changes nothing.

## Agent rules

`scripts/sync-agent-rules.mjs` generates Claude Code rules from Cursor rules, so a repo keeps one source. Claude Code does not read `.cursor/rules`.

```bash
node .shared-tooling/scripts/sync-agent-rules.mjs          # this repo
node .shared-tooling/scripts/sync-agent-rules.mjs ../other # another repo
node .shared-tooling/scripts/sync-agent-rules.mjs --check  # exit 1 if anything would change
```

For each `.cursor/rules/<name>.mdc` it writes `.claude/rules/<name>.md`. A rule that is a symlink to a file counts, so linked-in baseline rules are converted too; a link whose target is missing is ignored.

- The body is copied byte for byte. Lines that only make sense in Cursor (a `CallMcpTool` call, for example) are not removed, because the script cannot tell them from wanted text.
- `description` is kept as written. Claude Code ignores it; it is there for people.
- `globs` becomes `paths`, a YAML list of quoted patterns. Flow arrays (on one line or several), block lists, single patterns and comma-separated strings are all read. YAML comments after `globs` and `alwaysApply` values are ignored.
- `alwaysApply` is dropped. A rule with `alwaysApply: true` gets no `paths`, even if it has `globs`, so Claude Code loads it in every session.
- A rule with `alwaysApply: false` and no `globs` also gets no `paths`. Cursor loads such a rule only when its description fits the task; Claude Code has no equivalent and loads it in every session.

Generated files start with a `# Generated from .cursor/rules/<name>.mdc` comment in their frontmatter. Edit the `.mdc` and run the script again.

- Running it twice changes nothing.
- It never writes under `.cursor`, including through a symlink whose target does not exist yet.
- A generated file whose `.mdc` is gone is deleted.
- A `.claude/rules` file without the comment is hand-written. The script leaves it alone and says so; `--force` overwrites it. `--check` does not fail on it.
- `--check` writes nothing and exits 1 when a file is missing, out of date or stale. `--quiet` prints only problems.

## Updating

To update all projects to the latest shared tooling:

```bash
cd /path/to/project
git submodule update --remote .shared-tooling
git add .shared-tooling
git commit -m "chore(deps): update shared-tooling"
```

### Automatic bumps

A release here sends a `bump-shared-tooling` dispatch, with the release commit, to every repo in the [fleet manifest](#fleet-manifest) that has not set `propagate: false`. Each repo answers with `.github/workflows/bump-shared-tooling.yml`, a short caller copied from `templates/bump-shared-tooling.yml`. The work is done here, in `.github/workflows/bump-consumer.yml` and `scripts/bump-consumer.sh`, so a fix lands once for the whole fleet.

The dispatch goes out when a merge cuts a release (a `feat` or `fix`, for example), not on every push: `.github/workflows/propagate.yml` runs after each Release run and sends the release commit if that run made one. A docs or chore merge, a change to `fleet.json` included, waits for the next release. To send the latest release again, for example after switching a repo on, run "Propagate to fleet" by hand with `dry-run` off.

Callers use the workflow at `@v1`. The Release workflow points `v1` at each new `v1.x.y` release, and the workflow runs the bump script from its own commit, so a commit on `main` that has not been released is never run in a consumer repo.

The bump:

- pins the dispatched commit, after checking that it is on this repo's `main`. A manual run with no commit pins the newest release
- keeps the current pin when the dispatched commit is older, since dispatches can arrive out of order
- adds `.husky/pre-push` when the repo has Husky hooks and none (see [Local CI](#local-ci))
- regenerates `.claude/rules` in the same commit when the repo has them (see [Agent rules](#agent-rules))
- commits as `chore(deps)`, so a tooling bump does not cause a release by itself
- pushes to the repo's default branch, and redoes the bump on the new tip when the branch moved meanwhile

The push uses the workflow's own token, so it does not start the repo's CI. A bump is checked by the next push or pull request in that repo.

## Development

A release reaches the fleet through [automatic bumps](#automatic-bumps); a repo that is switched off in the manifest is updated by hand, as shown under [Updating](#updating). Releases are tagged `v1.x.y`, and `v1` follows the newest one.

## License

Copyright (c) 2011-2026 FutureHax. All Rights Reserved.

This is proprietary software. See [LICENSE](LICENSE) for full terms. No part of this project may be used, copied, modified, or distributed without the prior written permission of FutureHax.
