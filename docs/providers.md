# Provider guide

[← pi-enhanced](../README.md)

## Sign in

```bash
# In an interactive Pi session (choose account or API key):
/login commandcode

# Or log in to OpenKodo with an API key:
/login openkodo

# Or log in to Sail Research with an API key:
/login sail

# Or login to Kenari:
/login kenari

# Or log in to Token Harbor with a Universal Key:
/login tokenharbor

# Or log in to Ollama Cloud:
/login ollama-cloud
```

Credentials and tokens are stored in `~/.pi/agent/auth.json` and refreshed automatically where supported. You can also export `COMMANDCODE_API_KEY="sk-cmd-..."`, `KENARI_API_KEY="kn-..."`, `TOKENHARBOR_API_KEY`, `OPENKODO_API_KEY`, `SAIL_API_KEY`, or `OLLAMA_API_KEY` directly.

## Run a model

```bash
# Interactive mode with Command Code
pi --model commandcode/claude-sonnet-5-5
pi --model commandcode/deepseek/deepseek-v4.1-flash
pi --model commandcode/google/gemini-3.7-flash

# Interactive mode with Kenari (no subscription or balance needed)
pi --model kenari/kenari-free

# If your account has access to the paid model
pi --model kenari/claude-haiku-5-5

# Token Harbor: use the exact ID discovered for your key
pi --model tokenharbor/deepseek-v4.1-flash:free

# Sail Research: default (ASAP), Balanced, or Flex service tiers
pi --model sail/zai-org/GLM-5.3
pi --model sail/zai-org/GLM-5.3:balanced
pi --model sail/zai-org/GLM-5.3:flex

# Non-interactive query
pi --model kenari/claude-haiku-5-5 -p "Summarize git status"
```

## Sail Research Provider

- Sign in with `/login sail` using a Sail API key (`sk_…`), or set `SAIL_API_KEY`. Repeated logins add credentials to the multi-account pool; `/logout` uses the native-style account selector.
- Authenticated `GET /v1/models` discovery is strictly intersected with Sail's official [Models](https://docs.sailresearch.com/models) and [Pricing](https://docs.sailresearch.com/pricing) pages (no static catalog is bundled; offline startup and transient errors reuse the last-verified snapshot, and `401`/`403` clears it). Models not listed on the Sail models page are skipped. Per-model output token caps are not published by Sail, so Pi omits `max_completion_tokens` unless explicitly specified.
- Exposes all supported service tiers per model:
  - **ASAP (default):** `<model>` (e.g. `sail/zai-org/GLM-5.3`) — low-latency foreground streaming via OpenAI Chat Completions (`max_completion_tokens`, automatic 1h prefix caching via `prompt_cache_key`, `store` omitted).
  - **Balanced:** `<model>:balanced` — lower-cost foreground streaming via Chat Completions with `service_tier: "balanced"` (up to 5 min first-turn queue, seconds on follow-up turns).
  - **Flex:** `<model>:flex` (including Flex-only models such as `Qwen/Qwen3.6-35B-A3B:flex`) — lowest-cost background mode via `POST /v1/responses` (`background: true`, `service_tier: "flex"`) and `GET /v1/responses/{id}` polling (up to 1h first-turn queue, seconds on follow-up turns; cancellable with `Esc` / abort signal).
- Models with always-on reasoning (`zai-org/GLM-5.3`, `thinkingmachines/Inkling-2-Mini`, `Amazon-FMR/Ergo`) omit `reasoning_effort` when thinking is `off` rather than sending `none` (which returns HTTP `400`).
- Multi-account failover rotates on `429` (`rate_limited`), `402` (`credits_exhausted`), and `503` (`model_capacity_unavailable` / `service_overloaded`); keys within the same Sail organization share org-level rate limits and balance.
- `/usage` and the footer read prepaid credit balance and inference-only spend from `GET /v2/usage/summary?range=30d` (cached for 60s). Unknown or unavailable balances are never coerced to `$0.00`, and plan names are not inferred from history clamping.
- Sources audited December 16, 2026: [docs](https://docs.sailresearch.com/), [models](https://docs.sailresearch.com/models), [pricing](https://docs.sailresearch.com/pricing), [service tiers](https://docs.sailresearch.com/service-tiers), [API support matrix](https://docs.sailresearch.com/support), [usage API](https://docs.sailresearch.com/usage-endpoints), [OpenAPI spec](https://docs.sailresearch.com/openapi.json) (`2026-02-18`), and [Terms of Service](https://www.sailresearch.com/terms) (updated October 29, 2026). Live unauthenticated probe confirmed `GET /v1/models` returns `401`; authenticated inference and usage have not been verified live without an API key.

## OpenKodo Provider (experimental)

- Sign in with `/login openkodo` using an API key (`ok_live_…`), or set `OPENKODO_API_KEY`. Keys are created in the OpenKodo console and only work with an active subscription; website OAuth (GitHub/Google/X) is used to subscribe, not to mint inference credentials. Repeated logins add credentials to the multi-account pool; `/logout` uses the native-style account selector.
- Account-filtered `/v1/models` discovery supplies context/output limits, vision input, and exact reasoning tiers (`none`/`low`/`high`/`max` for DeepSeek, `low`/`medium`/`high` for most, plus `xhigh`/`max` for GPT). The unauthenticated public catalog (`/api/public/models`) enriches list prices in USD per 1M tokens; standard (off-peak) rates are used where published, peak rates are not modeled. No static catalog is bundled: offline startup and temporary failures use the last successful key-scoped snapshot, and auth failures clear that snapshot.
- Uses Pi's OpenAI Chat Completions streaming for text, tools, and cancellation. DeepSeek/GLM route `off` through `thinking: { type: "disabled" }` instead of `reasoning_effort: none`, because those routes treat `none` as "default" rather than off. Only advertised efforts are sent; unknown tiers are never invented.
- Multi-account failover triggers only on `429` and `402` (quota/rate-limit). Authentication errors, `403 model_not_in_plan`, and persistent billing errors never rotate keys; configure a strong account before relying on failover for a paid pool.
- `/usage` and the footer show the subscription pool from the read-only `GET /api/plugin/usage` endpoint, cached for a minute: monthly included vs remaining credits, plus rolling 5-hour and 7-day spend. The 5-hour/7-day windows are rolling (usage frees when the oldest spend ages out, reported as `oldest_5h`/`oldest_7d`) and are never shown as countdowns. Wallet top-up balance is not exposed by this endpoint, so it is not displayed. Failed refreshes retain successful data; `/usage` shows the error and stale age.
- OpenKodo is a young subscription gateway (~2 weeks old at implementation, docs `v0.1`) that routes requests to third-party model providers under their own terms; it does not train on customer prompts, but request bodies and usage metadata pass through its infrastructure. Model names, prices, and plan allowances have already churned between docs pages, so the live API is the source of truth, not the docs; no SLA or uptime guarantee is assumed.
- Sources audited December 4, 2026: [docs](https://openkodo.dev/docs), [API reference](https://openkodo.dev/docs/api), [models](https://openkodo.dev/models), [pricing](https://openkodo.dev/pricing), [billing](https://openkodo.dev/docs/billing), [security](https://openkodo.dev/docs/security), [terms](https://openkodo.dev/legal/terms), [acceptable use](https://openkodo.dev/legal/aup). Live unauthenticated checks: public catalog 200 with 39 models, `/v1/models` lists 39, usage endpoint 401 without a key. No authenticated inference test has been run (requires a paid key).

## OpenCode Go (native Pi provider)

- Use `/login opencode-go` once per key to build a failover pool. Existing Pi logins are imported; `OPENCODE_API_KEY` remains a single-key fallback and is not copied to disk. Use `/logout opencode-go` to remove one saved key or all saved keys. Keys may share the same allowance.
- Pi still owns the model catalog, streaming, tools, reasoning, and `x-opencode-session` header. Sessions prefer the key they last used and can retry another saved key on recognized rate-limit errors before output starts. Billing, access, and policy-budget errors do not trigger rotation. Custom proxy endpoints are not pooled.
- `/usage` and the quota footer show the 5-hour, weekly, and monthly included allowances from `GET /zen/go/v1/usage`. The 5-hour window starts with use, the weekly window resets Monday at 00:00 UTC, and the monthly window resets at renewal. An idle or rounded-zero 5-hour reading has no countdown. The response does not identify the plan, account, or credit balance; quota lookup never blocks inference or changes Extra Usage settings.
- Sources checked November 17, 2026: [Go documentation](https://opencode.ai/docs/console/go/), [API key documentation](https://opencode.ai/docs/console/api/), and [upstream usage route](https://github.com/anomalyco/opencode/blob/dev/packages/console/app/src/routes/zen/go/v1/usage.ts). The live route returned `401` without a key; authenticated usage has not been verified live.

## Ollama Cloud Provider

- Sign in with `/login ollama-cloud` or set `OLLAMA_API_KEY`. Discover cloud models and their tool, vision, thinking and context metadata dynamically.
- On login, the account plan and purchased balance are checked. Free accounts without purchased credits hide models observed to be restricted in a Free-account probe; paid plans or accounts with purchased credits retain the full catalog. Unknown access is not hidden. The snapshot is an observation, not an Ollama entitlement guarantee.
- `/usage` and the quota footer show included and purchased balances or legacy limits when reported. Model prices are estimates parsed from Ollama's pricing page; unknown rates use Pi's required numeric zero placeholders and are labeled unknown or incomplete. Output limits are estimates. Actual billing can differ, including off-peak rates.
- Ollama's catalog is public and is not known to filter by account entitlement. Native model-specific thinking controls are not currently mapped to Pi's effort slider.

## Token Harbor Provider

- Sign in with `/login tokenharbor` using a Universal Key, or set `TOKENHARBOR_API_KEY`. Pi saves the key once `/v1/models` accepts it, then refreshes the model catalog in the background. On first login, new models appear in `/model` after verification. Repeated logins add credentials to the multi-account pool; `/logout` uses the native-style account selector.
- Credential-scoped `/v1/models` discovery is enriched from each exact model's public specification page. Models without verified chat/tool support, a context window, text input, or input/output prices are omitted. A missing maximum output limit is marked unknown; Pi leaves the cap to the gateway unless the caller supplies one. Cache-read and cache-write prices are optional: unknown rates use 0 for Pi's cost estimates and are flagged as unknown in model metadata, not verified free. Every fresh API listing rebuilds the catalog, reconsidering skipped models and new IDs even within the 30-minute discovery cache window. Calls without a fresh listing may reuse that cache; public metadata remains cached for 24 hours. Offline startup uses the last successful credential-scoped snapshot.
- Native OpenAI streaming preserves tools, reasoning output, images, cancellation, and token usage. The documented `reasoning.efforts` controls Pi's available efforts, with `low`/`high`/`max` overrides for all `deepseek-v4.1-flash` IDs and `glm-5.3-flash`, based on direct force-refresh probes on November 27, 2026. DeepSeek was tested on its `:free` route; sibling variants were not independently tested. GLM's `none` request still returned reasoning, so its override keeps `off` disabled. Neither probe returned an applied-effort header or separate reasoning-token count. Unknown (`null`) and checked-none (`[]`/`false`) stay distinct outside these explicit overrides. `default_effort` is retained as metadata, not guessed or forced. Omitting an effort leaves the gateway's default.
- Strict Pass filtering uses the account's verified active `plan_name` and each exact ID's `covered_by_plans`. Only paid models covered by that Pass and explicit `:free` routes appear; unknown coverage, another Pass's models, and wallet-only models are hidden. Without a verified active Pass, only free routes remain. Wallet balances never expand access. Select explicit `:free` IDs for free routes: their coverage is correctly `[]` because they use a separate allowance. Enabling free-route data sharing remains a dashboard action; free-route content may be retained and used under the provider's terms.
- `/usage` and the footer read live allowances through `GET /api/cli/free-tier` using the Universal Key. They show the verified Pass name, separate Pass/free percentages, and their shared seven-day reset window. Activated windows show elapsed markers even at zero usage; inactive windows have no invented timing. Exhaustion flags remain distinct from rounded percentages. Polling is shared per credential at most once a minute; failed refreshes retain the last successful report with an error and age in `/usage`. No browser credentials or inference calls are needed.
- Coverage is kept only in short-lived, credential-scoped memory, not persisted as entitlement. Each paid request re-reads `/v1/models` and checks an active, non-exhausted Pass using allowance data cached for at most one minute; failures block paid calls. Before live Pass verification (including offline startup and cache-only `--list-models`), only verified cached free routes are listed. Open `/model` to refresh the live catalog; paid requests also verify access before sending. Discovery uses the bulk listing rather than individual model detail requests. The allowance response's separate model list is also not used for routing.
- Wallet balance and the wallet-continuation setting remain unavailable. Client checks are not atomic billing guarantees: disable wallet continuation in the dashboard if required. No billing settings, model substitutions, or wallet fallback are enabled. Quota-pace balancing remains neutral; account selection respects verified model coverage, and conservative pre-content 429 failover never bypasses detected spending caps, billing, quota, or access errors.
- Displayed costs are list-price estimates, not settled Pass/wallet charges; discounts and boosts can differ. Known complete long-context price tiers are applied when reported. MiMo V2.6 Flash exceeded small output caps in live probes; do not rely on such caps as a financial safeguard.
- Sources audited November 8, 2026: [catalog/API](https://tokenharbor.ai/docs/api/models), [Pass rules](https://tokenharbor.ai/docs/billing/subscription), [key restrictions](https://tokenharbor.ai/docs/getting-started/universal-key), and [privacy](https://tokenharbor.ai/privacy). The [read-only allowance API](https://tokenharbor.ai/docs/api/allowance) was verified November 9, 2026; the catalog's reasoning and Pass-coverage contracts were verified November 11, 2026. Free-route detail/list parity, zero pricing, and both literal and encoded colon forms were verified November 12, 2026. Each cached model also records its exact public specification URL and verification timestamp.

## Kenari AI Gateway Provider

- Direct connection to Kenari (`https://kenari.id/v1`) with access to 110+ open and closed frontier models in Rupiah.
- Dual authentication: Choose browser loopback PKCE sign-in or API-key login via `/login kenari`, or set `KENARI_API_KEY`.
- Dynamic live model discovery ([`/v1/models`](https://kenari.id/v1/models) and [`/api/public/pricing`](https://kenari.id/api/public/pricing)) with live micro-IDR token pricing converted to USD, context length limits, tool calling, and discrete reasoning effort controls.
- Free-tier keys need no subscription or top-up. Select `kenari/kenari-free` or choose a current `:free` model from `/model`. Free requests have daily and per-minute limits; paid models require plan or coupon coverage, or prepaid balance. See Kenari’s [model catalog](https://kenari.id/docs/models.md), [billing](https://kenari.id/docs/billing.md), and [plan quota](https://kenari.id/docs/langganan.md) docs (checked November 18, 2026).
- Multi-account pooling with transparent 429 rate limit failover (`plan_limit_reached`, `free_quota_daily`, `free_quota_rpm`) and 402 balance backoff (`insufficient_balance`).
- Live rolling window quota (5-hour, weekly, monthly) and prepaid balance monitoring via `/usage` and interactive status footer.

## Command Code Provider

- Direct connection to Command Code's Provider API (`https://api.commandcode.ai/provider/v1`) with access to 80+ open & closed frontier models.
- Dual authentication: Native Pi login supports account OAuth and interactive API-key sign-in; `COMMANDCODE_API_KEY` is also supported.
- Dynamic live model discovery (`/provider/v1/models`) with dual-protocol routing (Anthropic Messages API for Claude Sonnet/Opus/Haiku, and OpenAI Completions API for DeepSeek V4/4.1, Gemini, GPT-6/5, Qwen, Kimi, GLM, MiniMax, etc.).
- Subscription plan gating (GOAT, Pro, Max) and automatic credit bypass rules when on-demand credits exist. The internal CLI gateway (`/alpha/generate`) has been retired because Go subscriptions are blocked for third-party use; Go accounts without on-demand credits have no Provider API access.
- Multi-account pooling with transparent 429 rate limit failover.
- Live quota, monthly pool, and 5-hour/weekly burst window tracking via `/usage` and interactive footer status bar.

## OpenAI Codex

Automatically discovers newly available models from OpenAI's live Codex catalog, including their context windows, input modalities, and reasoning levels, without waiting for Pi's bundled catalog to update. Detects your ChatGPT plan tier from your OAuth token and filters unavailable or hidden models from `/model` and `pi --list-models`, with cached discovery for offline startup.

## Accounts and failover

- **Multi-Account Support & Auto-Failover**: Pool multiple accounts per provider (OpenAI Codex, Command Code, Kenari, Token Harbor). Where verified plan and quota data exist, prefer the highest healthy tier eligible for the requested model; lower tiers are fallback-only, and selection returns to higher tiers when they recover. Session affinity and weekly reset-pace balancing apply within the preferred tier, with automatic OAuth token refresh and transparent failover on 429 / quota exhaustion. ChatGPT priority: Enterprise > Business/Team > Pro > Plus > Go > Free. Unknown tiers and PAYG accounts remain fallback candidates. Pi's native OpenAI provider is not managed by this extension; existing OpenAI credentials are left intact.
- **Provider Quotas with Reset Pace Markers**: Live multi-account quota monitoring via `/usage` showing usage percentage, plan tier, reset countdowns, and real-time reset progress markers (`┃`) on the usage bar.
- **Pi Auth Sync**: Automatically imports credentials from `~/.pi/agent/auth.json` into the accounts pool and syncs the active healthy account back to `auth.json`.

## Check quotas and balances

Run `/usage` to view live quotas, progress bars, and reset times across all accounts. Accounts stack vertically within each provider. In the TUI, providers fill each column top-to-bottom before flowing into the next column when the dialog body is full. Provider blocks stay together; oversized blocks and overflow beyond the available columns remain vertically scrollable. Narrow terminals and plain-text output use a single column:

```bash
# In interactive Pi session:
/usage

# Or from terminal:
pi -p "/usage"
```

## Retired integrations

- **Cloudflare Workers AI**: Extension-specific model filtering and usage reporting have been retired. Pi's native provider and existing credentials are unaffected.

Charm Hyper has been removed because its usage, quota, and reset data cannot be fetched reliably enough to meet this package's provider requirements. On the next extension load, saved Hyper credentials, pooled accounts, session bindings, and model/quota caches are automatically deleted; other providers and conversation history are preserved. `HYPER_API_KEY` is no longer used—remove it from your shell configuration if set. Select another provider if your default model used Hyper.
