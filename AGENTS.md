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
  - **OpenKodo**: Experimental subscription integration (`https://api.openkodo.dev/v1`), `/login openkodo` or `OPENKODO_API_KEY`, authenticated key-scoped discovery with last-verified cache fallback, exact reasoning tiers (DeepSeek/GLM `off` via thinking-disabled), 429/402-only multi-account failover, and read-only rolling-window usage from `/api/plugin/usage`. No OAuth minting, static catalog, or wallet reporting.
  - **Sail Research**: Inference integration (`https://api.sailresearch.com/v1`), `/login sail` or `SAIL_API_KEY`, authenticated `/v1/models` discovery strictly intersected with `docs.sailresearch.com/models` and `docs.sailresearch.com/pricing.md` (with last-verified cache fallback and unpublished output caps omitted via `maxTokens: 0`), ASAP and Balanced service tiers over Chat Completions (`max_completion_tokens`, `store` omitted, always-on reasoning models omitting `reasoning_effort: none`), Flex tier over background Responses polling (`background: true` + `GET /v1/responses/{id}`), 429/402/503 multi-account failover, and prepaid credit balance + inference spend from `GET /v2/usage/summary`.
  - **Codex**: Account model discovery and usage reporting; the managed OpenAI ChatGPT provider was retired.
  - **Ollama**: Model discovery and integration.
  - **OpenCode Go**: Native Pi catalog and inference, saved-key failover with session affinity, and read-only `/zen/go/v1/usage` reporting.
- **Usage and context (`ux/usage/`, `ux/context/`)**: Multi-account `/usage` reports and quota footer; native `/context` modal with category breakdown, headroom/compaction thresholds, and `c` compact / `r` refresh / `Esc` close.
- **Git assistant (`tools/git/`)**: Isolated in-memory `/git` and `/commit` agents for atomic commits, PRs, branches, conflicts, and release drafts without adding their working context to the conversation. Selective `/commit <instruction>` picks whole files or numbered hunks, keeps a feature's docs in the same stage, and warns when unselected hunks mention the requested change.
- **Plan mode (`ux/plan/`)**: Read-only exploration via `/plan`, `/implement`, `--plan`, `Ctrl+Alt+P`, and `Alt+M`; tool-call sandbox, approval gate, mode footer, and reasoning-effort border colors. Keep tool schemas byte-stable across modes for prompt caching; block writes and mutating shell commands while allowing inspection tools and safe bash.
- **Settings and telemetry (`ux/settings/`, `ux/timer/`, `ux/continue/`)**: Native `/settings-enhanced` modal and `get|set|list|reset`, persisted in `~/.pi/agent/enhanced-settings.json`; toggles for tools, footer, telemetry, continuation, failover, balancing, and subagents. Warn before enabling or disabling settings that change active tool definitions (Web, Subagent, Ask User) when a cold-cache rewrite of the current context would cost ≥ $0.01, falling back to a 10k-token threshold when the active model has no usable input pricing. A literal `.` triggers invisible continuation without a user bubble.
- **Compressor (`tools/compressor/`)**: In-process bash/PowerShell output compression for test, git, lint, log, and progress noise; `/recall` retains full output.
- **Scout (`tools/scout/`)**: Pure-TypeScript in-memory search engine operating via transparent shell-search interception (`rg`, `grep`, `find`, `fd`, `tree -d`, `ls -R`, PowerShell search cmdlets, and safe chained search commands, plus Antigravity `run_command` CLI rewriting via `tools/antigravity/agy-hook.ts` and `tools/scout/cli.mjs`) with `SCOUT_CURSOR=<id>` pagination, git-aware indexing, declared-symbol-aware definition ranking, bounded top-K filename selection, lazy grep ranking, and strict match-centered output budgets. Workspace search honors Git ignore rules by default while preserving fixed exclusions; `scout.respectGitIgnore` and `scout.includeHidden` configure this without schema changes. (`git grep` and `git ls-files` intentionally bypass Scout so real `git` handles tracked/ignored/pathspec rules faithfully.)
- **Web (`tools/web/`)**: `web_search` / `web_fetch` with priority routing and failover across Brave, Tavily, TinyFish, Exa, and Parallel; customizable fallback order via `web.searchOrder` / `web.fetchOrder` (read per request, reorder only — availability still decides); search operators, Markdown extraction, SPA/anti-bot handling, lenient constraints, canonical redirects, and `/login` / `/logout` key management.
- **Subagents (`tools/subagent/`)**: In-memory sessions with a configurable saved model (`subagent.model`, defaults to inheriting the parent's model), inherited thinking where supported, focused prompts, turn/time limits, context budgets, enhanced tools, escalation, and coordinated follow-ups. Background by default; sync via `background: false` or `/subagent --sync`. Manage with `/jobs`, `subagent_list`, `subagent_status`, and `subagent_cancel`.
- **Feedback (`tools/feedback/`)**: Native `ask_user` freeform input, three-choice selectors with custom answers, and sequential questionnaires; supports dismissal, non-interactive environments, signals/timeouts, and plan mode.
- **Antigravity tool (`tools/antigravity/`)**: The former Antigravity provider and Antigravity Grounding web search were **removed** because direct Cloud Code Assist access with Antigravity-minted credentials violates Section 6 of the [Antigravity Additional Terms](https://antigravity.google/terms/). It ships two compliant modes over `agy`'s own loop, tools, permissions, and credentials:
  - **Subagent delegation (`tools/subagent/`)** — selecting a `google-antigravity/*` model for `subagent.model` (or inheriting one from pipe mode) routes `subagent` / `/subagent` through `agy acp`, with an `agy -p` headless fallback (no tier/context/approval reporting there). Pi configures the default `agy` tool permission via `antigravity.toolPermission` in `/settings-enhanced` or `/antigravity permission` (defaults to `request-review`; allows `always-proceed` and `strict`; enforced via `agy acp --cli_dir_name` or `agy -p --settings` without modifying `~/.gemini/antigravity-cli/settings.json`). When effective `toolPermission` is `request-review` or `strict`, subagents run in the foreground so interactive approval prompts reach Pi; under `always-proceed` they may run in the background.
  - **Pipe mode** — discovered `agy` models are registered as *virtual* models under `google-antigravity`, so they appear in `/model`. While one is selected, the `input` hook returns `action: "handled"`, so Pi's agent never starts and no Pi model is called; the turn runs through `agy acp` and renders via `appendEntry` + `registerEntryRenderer`. Selecting a non-Antigravity model disarms it and closes the process but keeps the session binding. The virtual `route()` throws on purpose: a request reaching it means pipe mode was bypassed, and streaming Antigravity through Pi would make Pi a raw model proxy.
  Never turn this into a Pi model provider, and never add multi-account pooling, credential import, user-agent spoofing, or multi-user Discord/WhatsApp gateway access (Antigravity is disabled in gateway child processes and excluded from gateway pickers/configs to comply with §6(c)). Quota via `agy -p "/usage"`.
  - **CLI lifecycle & dialog (`tools/antigravity/lifecycle.ts`, `tools/antigravity/lifecycle-ui.ts`, `tools/antigravity/login-hook.ts`, `tools/antigravity/dialog.ts`, `tools/antigravity/profiles.ts`)** — bare `/antigravity` in interactive mode walks users without `agy` through install + login in one flow and opens the interactive Antigravity status/action dialog (showing Sign in when signed out, plus Switch account when additional profiles exist, and returning to the main dialog after login); `/antigravity status` prints the plain-text report (also used in headless mode). `/antigravity account [list | use <name> | add <name> [--no-browser] | remove <name>]` (and the dialog's `Account` action) provides strictly manual profile switching without touching `accounts.json` or `auth.json`: `default` uses normal `~/.gemini/`, while named profiles isolate state under `~/.pi/agent/antigravity-profiles/<name>/.gemini/` via `HOME`/`USERPROFILE` on `agy` CLI subcommands and `--gemini-dir` on `agy acp` (keeping real `HOME` intact for agent tools), with per-profile model caches and `antigravity-session` bindings, and no background polling, quota aggregation, balancing, or 429 failover. `/login` (Account providers, or `/login google-antigravity`) and `/logout` also expose **Google Antigravity** via a `ModelRuntime` hook for the active profile without writing credentials to `auth.json`/`accounts.json` or turning Antigravity into an inference provider, running the exact same install + `agy login` flow (`setupAgyCli` when `agy` is missing, `loginAgyCli` when installed) and signing out via `agy logout` + virtual model cache cleanup when selected in `/logout`. Every successful Antigravity login/setup flow (`/login`, `/antigravity login`, `/antigravity setup`, `/antigravity account add`, bare `/antigravity` onboarding, and the `/antigravity` dialog Sign in action) automatically syncs the global Compressor/Scout plugin (`<activeGeminiDir>/config/plugins/pi-enhanced`), and every successful logout flow (`/logout`, `/antigravity logout`, and the `/antigravity` dialog Sign out action) removes it; while installed, `session_start` and `compressor.enabled`/`scout.interceptShell` setting changes keep it in sync. `/antigravity setup`, `install`, `update`, `login [--no-browser]`, and `logout` streamline onboarding strictly by delegating to Google's official installer (`install.sh` / `install.ps1`, gated on explicit Terms of Service confirmation) and unmodified `agy` subcommands over piped stdio inside native Pi TUI progress and Codex-style login dialogs (no `tui.stop()` terminal handoff), with `resolveAgyCommand()` falling back to `~/.local/bin/agy` (`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows) so in-session installs work immediately without restarting the shell. Never bundle `agy`, auto-install without consent, or inspect credential files.
  - **Session resumption** — the Pi↔Antigravity session mapping is an append-only `antigravity-session` custom entry in the Pi transcript (leaf path only), so `pi -r`, `--continue`, `--session`, `/resume`, `/clone`, and forks all see it. On the first pipe turn or `/antigravity resume` attach (unless `--no-session`), pipe mode flushes Pi's `.jsonl` file via `setSessionFile` without writing fake `user`/`assistant` messages, sets a fallback `session_info` title when unnamed, and restores the `google-antigravity/*` model and thinking level on reopen. Owned bindings call `session/resume` (never `session/load`, which replays history); `/antigravity resume [id]` attaches a session from `session/list`, `/antigravity fork` clones at the leaf, and `/antigravity detach` appends a clear marker. Forks inheriting a parent binding call `session/fork` on their first turn to branch Antigravity's context onto their own `sessionId` (falling back to `session/new` when gone/unsupported, or cleared via `/antigravity detach`). Drift is reported once per Pi session (Antigravity `updatedAt` vs the newest rendered turn, >60 s on a single clock) rather than repaired — Antigravity stays the source of truth and Pi never replays history to it.
- **Discord (`gateway/`)**: Detached bot with `/discord setup|configure|start|stop|teardown|status|logs` and menu; allowlisted DM/server routes, mention threads, per-channel or per-thread conversations, model-decided reply routing with deterministic escalation, bounded automatic recent-message context, full-tool Pi CLI sessions, shared thread history, isolated DM/user sessions, author identity, and participant-scoped approvals.

- **WhatsApp (`gateway/whatsapp/`)**: Experimental detached Baileys gateway with local `/whatsapp` QR pairing and management, explicit phone allowlists, and private text DMs. Reuses Discord's Pi RPC/session runtime but not its history IPC, commands, or UI. Never log QR payloads or auth state.

### Directory map

This map is a starting point, not an exhaustive or guaranteed-current inventory. Inspect the code for current files and responsibilities.

```text
index.ts                     Root extension entry point
lazy-load.ts                 Shared Jiti-serialized lazy loader and interactive boot deferral guards
accounts/                    Store, balancer, quota sync, logout, retired-provider cleanup, failover wrapper
providers/                   Registration plus codex/, commandcode/, kenari/, ollama/
  oauth-page.ts              Shared OAuth response pages
  <provider>/                Discovery/catalog, auth, plan rules, streaming, constants, types as applicable
gateway/                     Discord commands/dialogs, storage, workspace handoff tool
  daemon.mjs, runtime/       Discord entry point, shared session/RPC, and Discord runtime modules
  whatsapp/                   WhatsApp commands, detached daemon, auth, and DM adapter
tools/
  git/                       Runners, inspection/proposal tools, prompts, dialogs, git helpers
  compressor/                Pipeline, parsers/, rules, sanitizer, recall, savings tracker
  scout/                     Indexer, matcher, classifier, external search, formatter, interceptor, CLI wrapper, cursors
  web/                       Search providers/, fetch/, pipelines, auth/login, query, formatter, tools
  subagent/                  Runner, background jobs, sync loader, lifecycle tools
  feedback/                  ask_user schemas, execution, and renderers
ux/
  context/                   Analyzer, command, viewer component, formatter
  continue/                  Dot-input handler and continuation directive
  plan/                      Manager, sandbox (safe-bash.ts), approval gate, editor, prompts
  settings/                  Persistent store, definitions, command, native SettingsList component
  timer/                     Live working status and settled-turn telemetry
  usage/                     Provider scrapers, shared semantics, report formatting, footer
package.json, tsconfig.json Pi manifest/dependencies and NodeNext configuration
README.md                    User documentation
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
  - Command Code: `https://api.commandcode.ai/provider/v1/models`.
  - Kenari: `https://kenari.id/v1/models` and `https://kenari.id/api/public/pricing`.
  - Sail Research: `https://api.sailresearch.com/v1/models` strictly intersected with `https://docs.sailresearch.com/models` and `https://docs.sailresearch.com/pricing.md`.
  - Codex: its documented catalog and verified entitlement data; never invent plan access.

### New provider / endpoint integrations

**Mandatory pre-flight:** Audit provider documentation and API completeness before writing integration code. Present the audit, disclose gaps/limitations and proposed mitigations, and obtain user confirmation before implementation. Never fabricate capabilities, prices, plan identities, entitlements, quotas, reset intervals, or reset mechanics.

**Check the terms of service first.** Some providers publish terms that prohibit third-party use of their entitlements or credentials outside their own runtime. Google Antigravity is the known case: Section 6 of the [Antigravity Additional Terms](https://antigravity.google/terms/) forbids using its OAuth tokens directly in third-party software and repurposing its harness as a raw model proxy for an external agent loop, while permitting the unmodified `agy` harness driven via ACP, headless CLI, or as a tool/subagent. Direct API access is not an acceptable fallback for such a provider — see [`docs/antigravity.md`](docs/antigravity.md). If compliance requires delegating the agent loop to an external binary, the integration belongs in `tools/`, not `providers/`, and must not add multi-account pooling.

The following standards are **recommended, not prerequisites** for adding a provider:

1. **Dynamic catalog, pricing, and reasoning:** Prefer credential-aware discovery filtered to the account's subscription, with per-token input/output/cache-read/cache-write prices and supported reasoning efforts (e.g. `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Missing metadata is unknown, not assumed; follow the discovery/fallback rules above.
2. **Programmatic plan identification:** Prefer account/subscription/billing endpoints, decoded OAuth claims (e.g. `chatgpt_plan_type`, `tier`, plan IDs), or usage payloads identifying the plan/product. Without reliable identification, do not infer tier, entitlements, quota windows, or countdowns; use independently documented account/quota data where available and otherwise report unknown.
3. **Parseable usage and resets:** Prefer APIs exposing usage or remaining quota and reset timings for `/usage` and the footer. Verify whether resets are **global/bulk** (fixed-schedule replenishment, such as daily UTC or billing boundaries) or **rolling** (older usage continuously ages out of a sliding window). Display only verified values and timing when data is incomplete.

Audit checklist:

- **Inference:** OpenAI/Anthropic compatibility, SSE, tool calling, reasoning translation, structured outputs, embeddings.
- **Catalog:** Dynamic active models, pricing, and account entitlements.
- **Usage/cost:** Inline token/cost fields, balances, settled exports, `/usage` readiness.
- **Limits/errors:** 429 semantics, rate-limit headers, daily caps, retry-after, failover.
- **Auth/lifecycle:** API keys, OAuth, provisioning versus inference permissions, multi-account support.
- **Gaps:** Missing endpoints (e.g. token counting/webhooks), parameter quirks, platform constraints.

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
- Show elapsed markers and reset countdowns only with valid, known timing data. Never invent quota values or reset behavior.
- Render balances/credits as named values, not bars: show the amount without suffixes such as `available` or `on-demand (never expires)`, without changing underlying data. Unknown balances are not zero.
- Shared semantics live in `ux/usage/buckets.ts`, `identity.ts`, `timing.ts`, and `windows.ts`; presentation belongs in `format.ts` and `footer.ts`.

### Footer

- Keep the active account's quota compact and right-aligned on line two, after session statistics. Preserve the native two-line layout and truncate gracefully on narrow terminals.
- Longest window: `<window> [<10-character bar>] <pct%> (<reset countdown>)`. Controlled by `usage.quotaBarMode` (`remaining` default: 100% → 0% draining bar with `█` remaining, `░` consumed, and `┃` remaining-window time; `used`: 0% → 100% filling bar with `█` consumed, `░` unused, and `┃` elapsed time).
- Use compact labels (`5h`, `1d`, `wk`, `mo`). Append shorter nonzero-usage windows in descending order as ` · <window>: <pct%> (<reset countdown>)`, matching `usage.quotaBarMode`; highlight secondary windows at ≥80%/≥95% used (≤20%/≤5% remaining).
- Use verified compact countdowns (`2d14h`, `3h05m`, `12m`). Hide known-zero balances; show loading, cooldown, or unavailable states when appropriate.

### `/usage`

- `/usage` defaults to Models. `/usage web` opens Web Providers; `Tab` switches, `r` refreshes the current tab, and `c` manages optional monitoring on Web Providers. Keep web reporting out of the model footer and Discord model reports. Search must work independently of monitoring.
- Web provider reports live in `ux/usage/web.ts`; monitoring authentication lives under `tools/web/`. Use existing search keys for Tavily and TinyFish, a separate `usage:read` admin key for Brave, a service key **only** for Exa, and read-only Account API OAuth (`balance:read usage:read`) for Parallel. Never infer remaining balances from session traffic; distinguish Brave's estimated free allowance from a spending cap. No automatic OAuth or setup prompts on startup.

- Group by provider → account → bucket. Show the active session model/account when available; mark the active account `●` and `[in use]`, others `○`. Lowercase displayed tiers without altering stored identities.
- Use descriptive labels (`5-Hour`, `Daily`, `Weekly`, `Monthly`) while retaining meaningful provider-specific names. Bars and one-decimal percentages follow `usage.quotaBarMode` (`remaining` 100% → 0% by default, or `used` 0% → 100%), matching the footer; `┃` requires known elapsed-window timing.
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
