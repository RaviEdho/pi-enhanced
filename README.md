# pi-enhanced

An extension suite for the [Pi coding agent](https://github.com/earendil-works/pi). Choose a model, explore a change in read-only mode, then review the diff before committing—all from the same terminal session.

![A three-step Pi workflow: explore with /plan, edit with /implement, and review a proposal with /commit.](docs/assets/workflow.svg)

## Quick start

With Pi installed, install [`pi-enhanced` from npm](https://www.npmjs.com/package/pi-enhanced), then start Pi:

```bash
pi install npm:pi-enhanced
pi
```

In Pi, keep your current model or use `/login` to connect a provider and `/model` to pick a model. Try a read-only task first:

```text
/plan Trace how this project handles configuration. Which file would I change to add a setting?
```

When you’re ready to make changes, use `/implement` with your instructions. Afterward, `/commit` proposes a commit you can edit, approve, or cancel.

## Updating and switching from GitHub

To update to the latest published npm release:

```bash
pi update npm:pi-enhanced
```

If you already installed from GitHub, remove that install before switching to npm:

```bash
pi remove git:github.com/RaviEdho/pi-enhanced
pi install npm:pi-enhanced
```

For a project-local install, add `-l` to both commands. Use only one install source at a time. npm follows published releases; if you prefer to follow the GitHub default branch, use `pi install git:github.com/RaviEdho/pi-enhanced` instead.

## What else can I do?

| Task | Where to start |
| --- | --- |
| Check account limits | `/usage` opens model quotas. Press `Tab` or run [`/usage web`](docs/workflows.md#web-provider-usage) for web balances and limits. |
| See what’s filling the context window | `/context` breaks down messages, tool output, and remaining space. |
| Search without flooding the chat | Ask Pi to find a symbol or search the web. Terminal output is condensed; `/recall <id>` retrieves the original. |
| Delegate a side task | `/subagent` starts an isolated task; `/jobs` shows background work. Pick a **Subagent Model** in `/settings-enhanced` or inherit the parent model. |
| Work from chat | See the [Discord](docs/discord.md) and [WhatsApp](docs/whatsapp.md) gateway guides. Only allow people you trust with your local files and shell. |
| Tune the extension | `/settings-enhanced` controls search, compression, session titles, telemetry, and more. |

## Guides

- **[Providers and accounts](docs/providers.md)** — Sign-in, model selection, billing caveats, and failover for Command Code, Kenari, Token Harbor, OpenKodo (experimental), Sail Research, Ollama Cloud, OpenCode Go, and OpenAI Codex.
- **[Antigravity integration](docs/antigravity.md)** — Pi as a thin UI over Antigravity's own agent loop via `agy acp`; run `/antigravity` to walk through installing and signing in to `agy` (or open the interactive status/action dialog once installed), select a `google-antigravity/*` model to route chat there, and use `/antigravity resume` to continue an earlier Antigravity session.
- **[Terminal workflows and settings](docs/workflows.md)** — Plan mode, selective commits, pull requests, web search keys, and the settings reference.
- **[Discord gateway](docs/discord.md)** — Bot permissions, shared threads, file uploads, schedules, and running the gateway at boot.
- **[WhatsApp gateway](docs/whatsapp.md)** — Experimental QR pairing and allowlisted private text DMs with saved Pi conversations.

## Development

From a checkout, run `npm run typecheck` to check TypeScript or `pi -e ./index.ts` to try the extension without installing it. See [upstream review checkpoints](docs/upstream.md) for the origins of Scout search and the output compressor, and [npm releases](docs/npm-releases.md) for the maintainer guide. Open Scout interceptor/parser defects, with repros and fix guidance, are tracked in [Scout interceptor stress-test findings](docs/scout-interceptor-stress.md), followed by the [fix reply](docs/scout-interceptor-reply.md) and [independent verification](docs/scout-interceptor-verification.md).
