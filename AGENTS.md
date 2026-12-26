# AGENTS.md

Guidance for AI agents working in this repository.

## Repository Overview

`pi-enhanced` is an installable extension suite for the [Pi](https://github.com/earendil-works/pi) coding agent, bundling providers, multi-account management, tools, and workflow enhancements.

Upstream review checkpoints for the RTK-inspired compressor and FFF-inspired Scout are recorded in [`docs/upstream.md`](docs/upstream.md). Read it before future upstream sync work and update the full reviewed SHAs after verification.

### Main subsystems

- **Accounts (`accounts/`)**: `accounts.json` storage, `auth.json` sync, session affinity, token refresh, quota pace balancing, and transparent streaming 429/402 failover (OpenKodo policy).
- **Providers (`providers/`)**:
  - **Command Code**: `https://api.commandcode.ai/provider/v1`, loopback OAuth (`/login commandcode`) or `COMMANDCODE_API_KEY`, dynamic models, Anthropic/OpenAI protocol routing, plan gating/credit bypass, and quota monitoring (`/alpha/billing/credits`).
  - **Kenari**: `https://kenari.id/v1`, loopback OAuth PKCE (`/login kenari`) or `KENARI_API_KEY`, dynamic models/pricing, plan gating (`/api/plans`), prepaid IDR bypass/balance (`/v1/account/balance`), reasoning translation, multi-account failover, and quotas (`/v1/account/quota`).
  - **OpenKodo**: `https://api.openkodo.dev/v1`, `/login openkodo` or `OPENKODO_API_KEY`, key-scoped discovery (cached fallback), exact reasoning tiers (DeepSeek/GLM `off` via thinking-disabled), 429/402-only failover, and `/api/plugin/usage` rolling usage. No OAuth minting, static catalog, or wallet reporting. See [`docs/providers.md`](docs/providers.md).
  - **Sail Research**: `https://api.sailresearch.com/v1`, `/login sail` or `SAIL_API_KEY`, docs-intersected dynamic discovery (cached fallback, `maxTokens: 0` when unpublished), ASAP/Balanced (Chat Completions) and Flex (background Responses), 429/402/503 failover, and `/v2/usage/summary` balance/spend. See [`docs/providers.md`](docs/providers.md).
  - **Codex**: Account model discovery and usage reporting; the managed OpenAI ChatGPT provider was retired.
  - **Ollama**: Model discovery and integration.
  - **OpenCode Go**: Native Pi catalog and inference, saved-key failover with session affinity, and read-only `/zen/go/v1/usage` reporting.
- **Usage and context (`ux/usage/`, `ux/context/`)**: Multi-account `/usage` reports and quota footer; native `/context` modal with category breakdown, headroom/compaction thresholds, and `c` compact / `r` refresh / `Esc` close.
- **Git assistant (`tools/git/`)**: Isolated `/git` and `/commit` agents (no conversation context pollution) for commits, PRs, branches, conflicts, and releases. Selective `/commit <instruction>` stages files or numbered hunks, keeps feature docs together, and warns when unselected hunks mention the requested change. See [`docs/workflows.md`](docs/workflows.md).
- **Plan mode (`ux/plan/`)**: Read-only exploration via `/plan`, `/implement`, `--plan`, `Ctrl+Alt+P`, and `Alt+M`; tool-call sandbox, approval gate, mode footer, and reasoning-effort border colors. Keep tool schemas byte-stable across modes for prompt caching; block writes and mutating shell commands while allowing inspection tools and safe bash.
- **Settings and telemetry (`ux/settings/`, `ux/timer/`, `ux/continue/`)**: `/settings-enhanced` modal and `get|set|list|reset` persisted in `~/.pi/agent/enhanced-settings.json`. Warn before toggling tool-defining settings (Web, Subagent, Ask User) when a cold-cache rewrite would cost ≥ $0.01 (or ≥ 10k tokens without usable input pricing). Literal `.` triggers invisible continuation without a user bubble.
- **Compressor (`tools/compressor/`)**: In-process bash/PowerShell output compression for test, git, lint, log, and progress noise; `/recall` retains full output.
- **Scout (`tools/scout/`)**: Pure-TS in-memory search via transparent shell interception (`rg`, `grep`, `find`, `fd`, `tree -d`, `ls -R`, PowerShell search cmdlets, plus Antigravity `run_command` via `tools/antigravity/agy-hook.ts` and `tools/scout/cli.mjs`) with `SCOUT_CURSOR=<id>` pagination. Honors Git ignore by default (`scout.respectGitIgnore`, `scout.includeHidden`, no schema changes); `git grep` and `git ls-files` intentionally bypass Scout.
- **Web (`tools/web/`)**: `web_search` / `web_fetch` with failover across Brave, Tavily, TinyFish, Exa, and Parallel; `web.searchOrder` / `web.fetchOrder` reorder per request without overriding availability; `/login` / `/logout` key management.
- **Subagents (`tools/subagent/`)**: In-memory sessions (`subagent.model`, defaults to parent model; inherited thinking where supported). Background by default; sync via `background: false` or `/subagent --sync`. Managed via `/jobs`, `subagent_list`, `subagent_status`, and `subagent_cancel`.
- **Feedback (`tools/feedback/`)**: Native `ask_user` freeform input, three-choice selectors with custom answers, and sequential questionnaires; supports dismissal, non-interactive environments, signals/timeouts, and plan mode.
- **Antigravity tool (`tools/antigravity/`)**: Compliant replacement for the removed direct-API provider and Grounding search (§6 of the [Antigravity Additional Terms](https://antigravity.google/terms/)), driving unmodified `agy` in two modes (details in [`docs/antigravity.md`](docs/antigravity.md)):
  - **Subagent delegation (`tools/subagent/`)** — `google-antigravity/*` subagents run via `agy acp` (`agy -p` headless fallback lacks tier/context/approval reporting). `antigravity.toolPermission` (`request-review` default, `always-proceed`, `strict`) uses `--cli_dir_name` / `--settings` without touching `~/.gemini/antigravity-cli/settings.json`; `request-review` and `strict` run foreground for approval prompts.
  - **Pipe mode** — virtual `google-antigravity/*` models consume turns in `input` (`action: "handled"`), run `agy acp`, and render via `appendEntry` + `registerEntryRenderer`; virtual `route()` throws on purpose so Pi never proxies Antigravity. Never turn into a Pi provider or add pooling, credential import, UA spoofing, or Discord/WhatsApp gateway access (§6(c)). Quota via `agy usage --json` (fallback `agy -p "/usage"`).
  - **Lifecycle, profiles & plugin sync** — `/antigravity`, `/login`, and `/logout` (`lifecycle.ts`, `dialog.ts`, `login-hook.ts`, `profiles.ts`) run Google's official installer (ToS-gated) and unmodified `agy` subcommands in native Pi TUI dialogs (no `tui.stop()`). Named profiles isolate under `~/.pi/agent/antigravity-profiles/<name>/.gemini/` without touching `auth.json`/`accounts.json` or polling/pooling. Login/setup syncs `<activeGeminiDir>/config/plugins/pi-enhanced`; logout removes it. Never bundle `agy`, auto-install without consent, or inspect credential files.
  - **Session resumption** — append-only `antigravity-session` entries (leaf path) flush `.jsonl` via `setSessionFile` without fake messages. Owned bindings use `session/resume` (never `session/load` for resume); forks call `session/fork` on first turn; Antigravity stays source of truth (never replay Pi history back to it).
- **Discord (`gateway/`)**: Detached bot (`/discord setup|configure|start|stop|teardown|status|logs`) with allowlisted DM/server routes, mention threads, full-tool Pi CLI sessions, shared thread / isolated DM histories, and participant-scoped approvals. See [`docs/discord.md`](docs/discord.md).

- **WhatsApp (`gateway/whatsapp/`)**: Experimental detached Baileys gateway with local `/whatsapp` QR pairing and management, explicit phone allowlists, and private text DMs. Reuses Discord's Pi RPC/session runtime but not its history IPC, commands, or UI. Never log QR payloads or auth state.

### Directory map

```text
index.ts, lazy-load.ts  Root entry point, Jiti-serialized lazy loader, boot deferral guards
accounts/               Store, balancer, quota sync, logout, retired cleanup, failover wrapper
providers/              Registration, oauth-page.ts, and <provider>/ modules
gateway/                Discord commands/daemon.mjs/runtime/, plus whatsapp/
tools/                  antigravity/, compressor/, feedback/, git/, scout/, subagent/, web/
ux/                     context/, continue/, plan/ (safe-bash.ts), settings/, timer/, usage/
docs/, package.json     Subsystem docs, Pi manifest, and NodeNext tsconfig.json
```

## Security and Workspace Safety

- Never expose API keys, OAuth tokens, or other secrets in logs, tool output, examples, or commits. Use redacted values; abbreviated credential identifiers below are permitted only for identification.
- Do not modify real user credentials or configuration without approval. Verify with isolated temporary configuration and remove it afterward.
- Inspect working-tree status before editing. Preserve unrelated changes, including staged work; do not reset, overwrite, or commit them.
- Every Git commit requires explicit user approval for that commit. A change request or earlier approval is not authorization.
- **Commit message format:** Use a Conventional Commits subject line (`<type>(<scope>): <concise summary>`) followed by a blank line and a 3-bullet (`- ...`) description body summarizing the key changes.

## Development Rules

### Package structure and TypeScript

- Keep `index.ts` at the repository root; do not add redundant nesting such as `pi-enhanced/pi-enhanced/`. The manifest must declare `"pi": { "extensions": ["./index.ts"] }`.
- Use NodeNext module resolution with `allowImportingTsExtensions` (`noEmit: true`). **All relative TypeScript imports targeting `.ts` modules must use `.ts` extensions**, e.g. `import { foo } from "./bar.ts";` (use `.js`/`.mjs` only for actual JavaScript files on disk). Writing `.js` for `.ts` files triggers Jiti's multi-pass fallback resolution (~59k failed `statSync` probes on boot, adding ~3 s to startup).
- **Keep startup `register.ts` entry points thin:** Do not pull heavy execution bodies, dialogs, usage scrapers, or network fetchers into `index.ts`, `providers/register.ts`, `tools/register.ts`, `ux/register.ts`, or subsystem `register.ts` modules. Route dynamic imports through `createLazyLoader` / `serializeLazyLoad` in `lazy-load.ts` so concurrent first-use loads never race inside Jiti's non-reentrant evaluator. Always keep tool schemas, hook registration order (Plan Mode → Scout → Compressor; multi-account logout LIFO), and entry-renderer registrations synchronous.
- **Preserve `canDeferInteractiveBoot()` boundaries:** Deferring unconfigured providers, web-search login providers, non-default cached Antigravity virtual models, and non-UI `session_start` background tasks (unref'd `setTimeout`, cleared on `session_shutdown` — not `setImmediate`, which blocks first keystroke echo) applies only to fresh interactive TUI boots. Headless (`-p`), RPC/JSON, `pi auth`, `-c`/`-r`/`--session`/`--fork`, `--model`/`--provider`, positional prompts, and gateway children must register synchronously. Keep `VALUE_FLAGS` and `EAGER_REQUIRED_FLAGS` in `lazy-load.ts` updated if Pi adds CLI flags.
- Host-provided packages `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, and `@earendil-works/pi-agent-core` belong in `peerDependencies` with `"*"` and in `devDependencies`, **never** `dependencies` (avoids duplicate packages during `pi install`).
- Run `npm run typecheck` after code changes, whether or not a commit is requested. See documentation-only checks below.

### Dynamic model discovery

- Discover models dynamically whenever possible. If usable discovery is unavailable, disclose the limitation and obtain approval **before** implementing a fallback in the provider's `catalog.json`. Temporary failures must follow the approved cache/fallback policy.
- Use verified sources and record their URLs and verification dates. Never invent availability, entitlements, pricing, or capabilities.
- Discovery sources:
  - Command Code: `https://api.commandcode.ai/provider/v1/models`.
  - Kenari: `https://kenari.id/v1/models` and `https://kenari.id/api/public/pricing`.
  - Sail Research: `https://api.sailresearch.com/v1/models` strictly intersected with `https://docs.sailresearch.com/models` and `https://docs.sailresearch.com/pricing.md`.
  - Codex: its documented catalog and verified entitlement data; never invent plan access.

### New provider / endpoint integrations

**Mandatory pre-flight:** Audit provider documentation and API completeness before writing integration code. Present the audit, disclose gaps/limitations and proposed mitigations, and obtain user confirmation before implementation. Never fabricate capabilities, prices, plan identities, entitlements, quotas, reset intervals, or reset mechanics.

**Check the terms of service first.** If terms prohibit third-party credential use or raw model proxying (as in Antigravity §6; see [`docs/antigravity.md`](docs/antigravity.md)), direct API access is not an acceptable fallback: delegate to the unmodified external binary under `tools/` (not `providers/`) with no multi-account pooling.

Recommended standards (not prerequisites):

1. **Dynamic catalog, pricing, and reasoning:** Credential-aware discovery filtered to the account's subscription, with per-token input/output/cache prices and supported reasoning efforts (`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`). Missing metadata is unknown, not assumed.
2. **Programmatic plan identification:** Use account/billing endpoints, OAuth claims (e.g. `chatgpt_plan_type`, `tier`), or usage payloads. Never infer tier, entitlements, quota windows, or countdowns; report unknown when unavailable.
3. **Parseable usage and resets:** Expose remaining quota/usage and verified reset mechanics — distinguish **global/bulk** (fixed schedule) from **rolling** (sliding window) resets; display only verified data.

Audit checklist: **Inference** (OpenAI/Anthropic compat, SSE, tools, reasoning, structured outputs, embeddings), **Catalog** (active models, pricing, entitlements), **Usage/cost** (inline tokens/cost, balances, `/usage` readiness), **Limits/errors** (429s, headers, daily caps, retry-after, failover), **Auth/lifecycle** (API keys, OAuth, provisioning vs inference, multi-account), and **Gaps** (missing endpoints, parameter quirks, platform constraints).

### Native UI and minimal host changes

- Match Pi's native interaction model, styling, and keyboard conventions.
- Do not add synthetic `[ Cancel ]`, `[ Back ]`, or `← Back` selector options; native `Esc` handles dismissal.
- Use `→ ` selection arrows with `theme.cursor`, including custom modals; never substitute `>` or `*`. Keep choice labels clean, without competing leading glyphs/icons (`*`, `▶`, `■`, emojis). Use suffixes such as `(current)` or `(active)`.
- Prefer targeted hooks, lightweight lifecycle events, or native `ctx.ui.select`, `ctx.ui.confirm`, and `ctx.ui.notify` over replacing core editors or recreating host dialogs.
- Multi-account flows such as `/logout` should resemble native sub-selectors with clean identities and `(active)` labels, not custom dashboards.

## Shared Usage and Quota Conventions

### Data and identity

- `/usage` and the footer share the report repository, identity resolution, and bucket semantics; presentation may differ. Never persist session-specific display state in shared reports.
- Retain the last successful report after refresh failure. `/usage` must show the error, mark stale data, and show its age; the footer may retain the successful report.
- Prefer a verified account name or user-provided label, then a verified account ID. Otherwise identify credentials using the first 7 characters, `...`, and last 4; use `key` for keys ≤12 characters. Never show a full credential or treat abbreviated keys as proof of shared account identity.
- Sort known-duration windows longest to shortest using reported durations or canonical labels. Put unknown-duration buckets and value-only balances afterward, preserving their relative provider order. Ordering labels must not create reset timing or marker intervals.
- Show elapsed markers (`┃`) and reset countdowns only with valid, known timing data; never invent quota values or reset behavior. Bars and percentages follow `usage.quotaBarMode` (`remaining` default: 100% → 0% draining bar with `█` remaining, `░` consumed, `┃` remaining-window time; `used`: 0% → 100% filling bar with `█` consumed, `░` unused, `┃` elapsed time).
- Render balances/credits as named values, not bars: show the amount without suffixes such as `available` or `on-demand (never expires)`, without changing underlying data. Unknown balances are not zero.
- Shared semantics live in `ux/usage/buckets.ts`, `identity.ts`, `timing.ts`, and `windows.ts`; presentation belongs in `format.ts` and `footer.ts`.

### Footer

- Keep the active account's quota compact and right-aligned on line two, after session statistics. Preserve the native two-line layout and truncate gracefully on narrow terminals.
- Longest window: `<window> [<10-character bar>] <pct%> (<reset countdown>)`, following `usage.quotaBarMode`.
- Use compact labels (`5h`, `1d`, `wk`, `mo`). Append shorter nonzero-usage windows in descending order as ` · <window>: <pct%> (<reset countdown>)`, highlighting at ≥80%/≥95% used (≤20%/≤5% remaining).
- Use verified compact countdowns (`2d14h`, `3h05m`, `12m`). Hide known-zero balances; show loading, cooldown, or unavailable states when appropriate.

### `/usage`

- `/usage` defaults to Models. `/usage web` opens Web Providers; `Tab` switches, `r` refreshes the current tab, and `c` manages optional monitoring on Web Providers. Keep web reporting out of the model footer and Discord model reports. Search must work independently of monitoring.
- Web provider reports live in `ux/usage/web.ts`; monitoring authentication lives under `tools/web/`. Use existing search keys for Tavily and TinyFish, a separate `usage:read` admin key for Brave, a service key **only** for Exa, and read-only Account API OAuth (`balance:read usage:read`) for Parallel. Never infer remaining balances from session traffic; distinguish Brave's estimated free allowance from a spending cap. No automatic OAuth or setup prompts on startup.
- Group by provider → account → bucket. Show the active session model/account when available; mark the active account `●` and `[in use]`, others `○`. Lowercase displayed tiers without altering stored identities.
- Use descriptive labels (`5-Hour`, `Daily`, `Weekly`, `Monthly`) while retaining meaningful provider-specific names, with one-decimal percentages following `usage.quotaBarMode`.
- Show verified countdowns or `ready` where appropriate, known-zero balances as named values, and errors/unavailable reasons within the affected account section.
- Adapt to terminal dimensions; keep each provider's accounts together in multi-column layouts.

## Verification

- **No persistent test files:** Do not write, commit, or persist `*.test.ts`, `*.spec.ts`, `tests/`, or `__tests__/`. Use transient headless runs, interactive checks, or temporary inline scripts; clean up ephemeral scripts before finishing.
- **Code changes:** Run type checking and relevant transient behavior checks before finishing.
- **Documentation-only changes:** Review the diff and run `git diff --check -- AGENTS.md` (substitute affected paths).
- Summarize checks, failures, and skipped checks with reasons. Inference checks may incur usage. `pi install .` changes the environment and requires approval.

```bash
npm run typecheck

# Select an available, authenticated model before inference checks
pi --list-models
pi -e ./index.ts --model '<available-provider/model>' -p "say hello"

# Headless slash-command checks
pi -e ./index.ts -p "/settings-enhanced list"
pi -e ./index.ts -p "/usage"
```

## Distribution

GitHub installs (`pi install git:github.com/RaviEdho/pi-enhanced`) follow the default branch on update. npm installs (`pi install npm:pi-enhanced`) follow approved registry versions.

The manual **Publish npm release** workflow packages `main` and publishes directly with npm Trusted Publishing. It also ships as the template for `/git release npm` setup in other repositories; keep `tools/git/npm-project.ts` generation and compatibility checks in sync with `.github/workflows/npm-release.yml`. The `/git release npm` confirmation authorizes publication of the reviewed SHA; there is no subsequent npm approval. Keep `package.json` and `package-lock.json` versions in sync. Do not bump versions, stage/publish packages, or create tags or GitHub releases without separate approval. See [npm releases](docs/npm-releases.md) for bootstrap and release steps.
