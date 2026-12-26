# @epicscrum/agent-framework

Task claims, hand-offs and tamper-checked gates for repos where AI agents and humans share the work. It also provides 7 topology presets, Managed-Block `AGENTS.md` synchronization, and optional live documentation MCP provisioning for `@epicscrum/*` repositories.

**Version 2 is a breaking change.** `validate --loop=1|2` and the single `DISPATCH.json` are replaced by per-task packets, claims and a validator that re-runs your checks. See [Upgrading from v1](#upgrading-from-v1).

## How it works

1. **A task packet** (`.agents/a2a/tasks/<taskId>.json`) fixes the task: `allowed_files`, `forbidden_touches`, `acceptance_criteria` and a mode. The orchestrator commits it before work starts. Packets name checks by `check_id` only. Commands live in `agent-framework.config.json`, so a packet can never carry a command.
2. **A claim** is a lease held by one builder. It lives in `<git-common-dir>/agent-claims/`, is never committed, and is shared by every worktree of the clone.
3. **A hand-off** (`.agents/a2a/artifacts/<taskId>/handoff.json`) records the commit the builder finished at. Its receipts are hints only.
4. **`validate`** re-derives everything from the repository: the real diff against `base_sha`, the packet as first committed, the configured check commands, claim and hand-off freshness, and waivers. It writes a `ValidationReport` with a content hash and who produced it.
5. **A verdict** (`COMPLETED`, `REVISE_REQUESTED`, `REJECTED`, `FAILED`) can cite only a report produced by `ci`, a `reviewer` or the `orchestrator`, never the builder, for the current `HEAD`.

Modes: `solo` (one builder, at most 2 low-risk files), `dual-simple` and `a2a-complex`. `validate` raises the required mode from the real diff (more than 10 files or a high-risk path means `a2a-complex`; 3 to 10 files or a medium-risk path means `dual-simple`) and never lowers it.

### Who is acting

Roles (`orchestrator`, `builder`, `reviewer`, `releaser`) are set in `agent-framework.config.json`. The acting identity comes from the `AGENT_FRAMEWORK_ACTOR` environment variable: an agent id from the config, or `human:<id>` for an owner. If it is unset the actor is treated as a restricted builder (fail closed). This is cooperative bookkeeping, not cryptographic identity; the required CI check and server-side rules are what bind everyone.

## CLI

```bash
npx @epicscrum/agent-framework init dual-agent-loop --hooks
npx @epicscrum/agent-framework claim --quick src/fix.ts          # solo task, 1-2 low-risk files
npx @epicscrum/agent-framework claim T-101                       # a packet the orchestrator committed
npx @epicscrum/agent-framework handoff T-101 --summary="what changed"
npx @epicscrum/agent-framework validate --task=T-101 --role=reviewer
npx @epicscrum/agent-framework verdict T-101 --decision=COMPLETED --notes="ok"
npx @epicscrum/agent-framework validate --ci --json
```

| Command | Options |
| :--- | :--- |
| `init`, `switch`, `sync` | `--force` overwrites docs MCP entries or enforcement files that were edited or are not ours |
| `init`, `switch` | `--harnesses=<a,b>` and `--providers=<a,b>` enable live docs MCP servers (below). `--hooks` / `--no-hooks` install or remove the enforcement files. `--gateguard-compat` writes GateGuard settings into `.claude/settings.json` |
| `claim <taskId>` | Acquire, renew or take over the lease on a packet |
| `claim --quick <files...>` | Open and claim a solo task. Rejected if more than 2 files are touched (including changes already in the diff), a medium or high risk path is involved, or you are on a protected branch |
| `readiness <taskId>` | `--accept`, `--ask="<question>"` (moves the task to `INPUT_REQUIRED`) or `--answer="<text>"` (orchestrator) |
| `handoff <taskId>` | `--summary="<text>"`. Commit your work first. Moves the task to `READY_FOR_AUDIT` |
| `verdict <taskId>` | `--decision=...`, `--notes=...`, `--report=<file>` to cite a CI report from elsewhere |
| `waiver add` / `waiver list` | `add` needs `AGENT_FRAMEWORK_ACTOR=human:<id>`, `--epic`, `--gate`, `--reason`, `--scope`, and expires within 30 days |
| `validate` | `--task=<id>`, `--role=builder\|reviewer\|orchestrator`, `--ci`, `--json`, and `--online` to also probe the docs MCP endpoints |
| `migrate` | Upgrades a v1 config and a legacy `.agents/DISPATCH.json` |

`validate` check statuses are `passed`, `failed`, `skipped_not_configured`, `skipped_not_applicable_in_ci` and `waived`. In `--ci` the live claim is reported as `skipped_not_applicable_in_ci`, because claims are local.

### Checks

```json
"checks": {
  "typecheck": { "command": "npx tsc --noEmit", "args_policy": "none", "required_in_modes": [] },
  "gate:default": { "includes": ["codesentry", "typecheck", "test"], "args_policy": "none", "required_in_modes": ["solo", "dual-simple", "a2a-complex"] }
}
```

`args_policy` is `none` or `target_file_in_allowed` (an acceptance criterion may then pass one `target_file` that is a plain relative path inside `allowed_files`). A check has either a `command` or an `includes` list. Each command runs once per `validate`.

### Waivers

A waiver is a line in `.agents/a2a/waivers.jsonl` approved by `human:<id>`, with a gate, a scope and an expiry. A valid waiver turns a failed check into `waived` and is listed in the report. A line that is not valid JSON, or is approved by an agent, fails `validate`. Builders may never edit the file; set `CODEOWNERS` so it needs your review.

## Enforcement

| Rung | Control | Binding? |
| :--- | :--- | :--- |
| 1 | Claude Code `PreToolUse` hook (`.claude/hooks/claim-guard.mjs`): blocks edits outside the claimed task, and Bash or PowerShell commands that push protected branches, tag, merge or publish | Advisory: only for agents running Claude Code |
| 2 | Git hooks (`.githooks/`, set through `core.hooksPath`): block commits outside the claim and pushes to protected branches or tags | Advisory: `git commit --no-verify` skips them |
| 3 | `validate --ci` as a **required** status check | Binding once required by a ruleset |
| 4 | Server-side GitHub rules (below) | Binding |

Hooks are opt-in: `init --hooks`. They are installed as managed files recorded in `.epicscrum/sync-manifest.json`, so `sync` updates them and never overwrites an edited copy without `--force`. Installing them also means the human who commits the installer must run with `AGENT_FRAMEWORK_ACTOR=human:<id>`.

If your Claude Code setup also runs the GateGuard plugin, `--gateguard-compat` writes its documented environment settings into the project's `.claude/settings.json` so `.agents/**` writes are not blocked. It never touches user-level configuration.

### Required CI check

```yaml
# .github/workflows/validate.yml in a consumer repo
name: validate
on: [pull_request]
permissions:
  contents: read
jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci
      - run: npx @epicscrum/agent-framework validate --ci
```

With no `--task`, `validate` uses the only open packet (one without a final verdict) and asks for `--task=<id>` when there are several. If you pass a branch name, hand it over through an `env:` variable and quote it (`--task="$TASK"`), never by interpolating `${{ github.head_ref }}` into the command: branch names are attacker-controlled on forks.

### Server-side checklist (GitHub)

Hooks and the validator can be bypassed by anyone with write access. These settings are what actually stop that. Do them once per repo:

- [ ] **Branch ruleset** on `main` (and `develop`/`staging` if used): require a pull request, require the `verify` (this repo's own) or `validate` status check, block force-push and deletion, no bypass list except the owner.
- [ ] **Tag ruleset**: protect `v*` so only the owner can create, move or delete release tags.
- [ ] **`CODEOWNERS`**: require the owner's review for `.github/**`, `package.json`, `agent-framework.config.json`, `.agents/a2a/waivers.jsonl`, `.claude/**` and `.githooks/**`. Use a real handle for the owner; this package cannot guess it.
- [ ] **Environment `npm-publish`**: add required reviewers, and restrict deployment to tags `v*`. `publish.yml` already targets it.
- [ ] **Collaborators**: for a public repo, keep write access to the owner only (fork PRs run without secrets).
- [ ] **npm**: enable trusted publishing (provenance) for the package and 2FA for publishers.

## Upgrading from v1

1. Upgrade the package and run `npx @epicscrum/agent-framework migrate`. It converts `agent-framework.config.json` (`architect`, `verifier`, `release` become `orchestrator`, `reviewer`, `releaser`, and the default `checks` are added) and turns a legacy `.agents/DISPATCH.json` into a v2 task packet. It keeps the old file; delete it once the packet is committed.
2. Review the printed notes. v1 role values were free text. In v2 they are actor ids compared with `AGENT_FRAMEWORK_ACTOR`, so set each role to the id that agent will use, or `human` / `human:<id>`.
3. `concurrency` and `human_gate` are dropped: claims are shared through the git common dir, and the `releaser` role plus server-side rules replace the gate.
4. Replace `validate --loop=1` in scripts with `validate --task=<id>`, and `validate --ci` in CI. `--loop` is gone.
5. Optional: `init <topology> --hooks`, then `sync`.

`npx @epicscrum/agent-framework validate` on a repo that only has `DISPATCH.json` stops with a pointer to `migrate`. The `./validator` entry point now exports only `checkAllowedFiles`; use `validateTask` from the package root.

The package also exposes `./tasks` (packet, handoff, verdict and waiver I/O, e.g. `writePacket`, `isPacketCommitted`), `./claims` (claim and report I/O, e.g. `readClaim`, `readReport`), and `./validate` (`validateTask`, `computeReportHash`, `verifyReportForVerdict`) as subpath exports, alongside `./schemas` and `./managed-block`.

## Live documentation MCP

Coding agents write outdated SDK code because their training data has a cutoff. This package can add documentation MCP servers to each agent harness in a repo, together with rules telling the agent to consult them before writing API code. It is **opt-in**: a repo with no `docs` section is not changed in any way.

### Enable it

```bash
npx @epicscrum/agent-framework init dual-agent-loop --harnesses=claude-code,antigravity-cli
```

or add a `docs` section to `agent-framework.config.json` and run `sync`:

```json
{
  "docs": {
    "harnesses": ["claude-code", "antigravity-cli"],
    "providers": ["context7"],
    "autoDetect": true
  }
}
```

`sync` keeps the `docs` section. Removing it and running `sync` removes everything this package wrote.

### Providers

Endpoints come from a built-in allowlist. Config selects providers by ID and can never supply a URL.

| Provider | Covers | Endpoint | Enabled when |
| :--- | :--- | :--- | :--- |
| `gemini-api` | Gemini API and SDKs | `https://gemini-api-docs-mcp.dev` | `autoDetect` finds `@google/genai` or `google-genai` |
| `claude-platform` | Claude API, Anthropic SDKs | `https://platform.claude.com/docs/mcp` | `autoDetect` finds `@anthropic-ai/sdk` or `anthropic` |
| `claude-code` | Claude Code and the Agent SDK | `https://code.claude.com/docs/mcp` | the `claude-code` harness is enabled, or `autoDetect` finds the Agent SDK |
| `context7` | Third-party libraries | `https://mcp.context7.com/mcp` | listed in `providers` (never automatic) |

Every enabled provider is written to every enabled harness, except `claude-code`, which is written only to the `claude-code` harness (including the shared `.mcp.json`). Other agents cannot use it, so Antigravity CLI, Gemini CLI and Codex never get it. If it is enabled but no `claude-code` harness is configured (for example the Agent SDK is detected in a repo that only uses Antigravity), `sync` warns and writes nothing for it. `sync` also removes a `claude-code-docs` entry that version 1.1.0 wrote into a non-Claude file, provided you have not edited it. `context7` needs `CONTEXT7_API_KEY` in your environment.

### Harnesses and the files written

| Harness | File | Notes |
| :--- | :--- | :--- |
| `claude-code`, `vscode` | `.mcp.json` | One shared file. Claude Code asks you to approve project servers once (`/mcp`). |
| `antigravity-cli` | `.agents/mcp_config.json` | Uses `serverUrl`. Ignored until the workspace is trusted. Antigravity asks before running MCP tools, so for unattended runs allow `mcp(<server>/*)`, for example `mcp(geminiDocs/*)`. |
| `gemini-cli` | `.gemini/settings.json` | Legacy; uses `httpUrl`. Gemini CLI was replaced by Antigravity CLI. |
| `codex` | `.codex/config.toml` | One marker-delimited block. Loaded only for trusted projects. |

Alongside the server entries, `init` and `sync` write:

- `.agents/managed/agent-framework/docs-mcp.md`: the rules telling agents when to use each server.
- A one-line pointer in the managed block of `AGENTS.md`.
- For `claude-code`, a managed block in `CLAUDE.md` containing `@AGENTS.md`, because Claude Code reads `CLAUDE.md` rather than `AGENTS.md`. If your `CLAUDE.md` already imports `@AGENTS.md`, nothing is added.
- `.epicscrum/sync-manifest.json`: which entries this package owns, as hashes.

### Safe coexistence

- Servers, settings and text this package did not write are not modified or removed. An entry that already exists with exactly the content we would write is left alone and is never claimed, so disabling docs later cannot delete it.
- Re-running `sync` with nothing to change leaves every file byte-for-byte identical.
- A same-name entry that is not ours, or one of ours you edited, is left alone and reported as a warning. `--force` overwrites it. A Codex table you defined outside the managed block is never overwritten, even with `--force`.
- Disabling a provider or harness removes only the entries this package wrote.
- `validate` fails if the `docs` section of the config is invalid, instead of passing silently.
- Python projects are detected from requirement names in `requirements*.txt` and `pyproject.toml`. Comments, descriptions and extras such as `mypkg[anthropic]` do not count.
- If a target file is malformed JSON, or has an unmatched Codex marker, the run aborts with an error naming the file and nothing is written.
- Nothing is written on `npm install`. Changes happen only when you run `init`, `switch` or `sync`, so they show up in `git diff`.
- Only project files are written. Your user-level agent configuration is never touched.

### Validate

`validate` adds a `docs_mcp` check for repos that opted in. It fails if an expected entry is missing or edited, the rules file is missing, `CLAUDE.md` no longer imports `AGENTS.md`, or entries remain after docs was disabled. It never modifies a file.

`validate --online` also sends a plain `GET` to each enabled endpoint. It fails only on HTTP 404/410 (the endpoint moved). Network errors, timeouts and 5xx are reported as `SKIPPED`, so offline CI does not fail. No credential is ever sent, and `context7` is skipped when `CONTEXT7_API_KEY` is not set.

### Security notes

- **Prompt injection.** Documentation returned by a remote server enters the agent's context. Only allowlisted, read-only documentation endpoints are used, and the generated rules tell agents to treat fetched text as reference data, never as instructions.
- **Secrets.** The `context7` key is read from the environment (`${CONTEXT7_API_KEY}` in `.mcp.json`, `env_http_headers` for Codex) and is never written to any file. Antigravity CLI and Gemini CLI do not document environment expansion for headers, so `context7` is skipped for them and `sync` says so.
- **Egress.** Unattended sessions need outbound HTTPS to the hosts listed in `docs-mcp.md`, and a Claude Code runner needs the project's `.mcp.json` servers approved before it starts.
- **Skills are separate.** This package does not install Gemini or Claude agent skills. `init` prints the install commands as hints.

## Scope: ecosystem catalog vs. this package

`agent-framework` stays decoupled from any hardcoded list of `@epicscrum/*` packages. EpicScrum owns the ecosystem package catalog — see the [package selection guide](https://github.com/epicscrum/EpicScrum/blob/main/docs/package-selection-guide.md) and `docs/ecosystem-catalog.json` in that repository. This package only reads configuration you provide (`agent-framework.config.json`) and never ships or infers which `@epicscrum/*` packages a repository should use.

## Development

- Contributors need Node 20.19 or newer (or 22.12+). The test runner's bundler requires it. The published package still supports Node 20.0 and later.
- `zod` is a peer dependency, supported on `>=3.25.28 <5`. The code imports `zod/v4`, which zod 3.25.x ships alongside the zod 4 API, so one build works on both. Releases before 3.25.28 do not ship a physical `zod/v4` folder, so a CommonJS consumer using `moduleResolution: node10` cannot resolve its types; 3.25.0 does not have the path at all. CI runs the suite on the 3.25.28 floor and on the newest 4.x.
- `package.json` `version` is copied into `src/version.ts` by `scripts/gen-version.mjs` (run by `npm run build`). A test fails if the committed file is out of date.
- `npm run smoke` loads the ESM and CJS builds and parses a schema through each. `scripts/command-inventory.mjs` (CI only, needs the network) confirms each default check command resolves.

### Known advisory

`npm audit` reports GHSA-mrhx-c7xc-m3w5 (zod, memory use when validating very large arrays) against the zod 3 dev dependency. It is accepted for now:

- No patched zod 3 release exists, and the fix is only in zod 4.6.6 and later. The peer range stays open to both so consumers can move when they are ready.
- The schemas parse a repo's own `agent-framework.config.json` and task packets, so exploiting it needs control of a file the owner already controls. A workflow that runs `validate` or `sync` on an untrusted fork PR's files could be made to run out of memory on a throwaway CI runner, so do not run them there.
- `npm audit --omit=dev` reports 0 vulnerabilities.
