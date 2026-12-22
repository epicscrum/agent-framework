# @epicscrum/agent-framework

Environment-agnostic backlog schemas, 7-topology workflow adapters, Managed-Block `AGENTS.md` synchronization, binary loop validation (`Loop 1` / `Loop 2`), and optional live documentation MCP provisioning for `@epicscrum/*` repositories.

## CLI

```bash
npx @epicscrum/agent-framework init dual-agent-loop
npx @epicscrum/agent-framework switch ai-dual-session
npx @epicscrum/agent-framework sync
npx @epicscrum/agent-framework validate --loop=1
```

| Command | Options |
| :--- | :--- |
| `init`, `switch`, `sync` | `--force` overwrites docs MCP entries that were edited or are not ours |
| `init`, `switch` | `--harnesses=<a,b>` and `--providers=<a,b>` enable live docs MCP servers (below) |
| `validate` | `--loop=1\|2`, and `--online` to also probe the docs MCP endpoints |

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

## Development

- Contributors need Node 20.19 or newer (or 22.12+). The test runner's bundler requires it. The published package still supports Node 20.0 and later.
- `zod` is a peer dependency, supported on `>=3.23 <4`. The published type declarations are built against zod 3 and do not type-check with zod 4. Moving to zod 4 is planned for a future major release.

### Known advisory

`npm audit` reports GHSA-mrhx-c7xc-m3w5 (zod, memory use when validating very large arrays) against the zod 3 dev dependency. It is accepted for now:

- No patched zod 3 release exists, and the fix is only in zod 4.6.6 and later, which would break consumers on zod 3.
- The advisory's code path is in zod 4; zod 3 parses arrays similarly but is not named by it.
- The schemas parse a repo's own `agent-framework.config.json`, so exploiting it needs control of a file the owner already controls. A workflow that runs `validate` or `sync` on an untrusted fork PR's config could be made to run out of memory on a throwaway CI runner, so do not run them there.
- `npm audit --omit=dev` reports 0 vulnerabilities.
