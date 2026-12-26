# Antigravity integration design (ACP, compliant)

[← pi-enhanced](../README.md)

Status: **implemented.** The direct-API provider and Antigravity Grounding web search were deleted;
`tools/antigravity/` now ships the compliant integration in two modes:

- **Subagent delegation (`subagent` / `/subagent`)** — when `subagent.model` is set to a `google-antigravity/*` model (or inherits one from pipe mode), `subagent` delegates to Antigravity's own loop via `agy acp` (foreground when `antigravity.toolPermission` is `request-review` or `strict`, background allowed under `always-proceed`).
- **Pipe mode** — selecting a `google-antigravity/*` model makes Pi a thin UI over Antigravity's
  agent loop. The `input` hook consumes the turn (`action: "handled"`), so Pi's agent never starts
  and no Pi model is ever called; `agy` owns the loop and the result is rendered as a TUI-only
  session entry.

## 1. Why this exists

Until this change, `providers/antigravity/` talked to
`daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent` directly, using
Antigravity-minted OAuth credentials inside Pi's own agent loop, with a spoofed Antigravity user
agent. Google's Antigravity Additional Terms of Service, Section 6, prohibits that shape of use:

> (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service
> directly within third-party software, tools, or services outside the official Antigravity runtime;
> (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as
> a raw model proxy for an external agent loop or inference backend

Section 6 also names what *is* permitted:

> running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with
> a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from
> another harness, using the Antigravity CLI in headless mode

This design moves the integration onto those sanctioned interfaces and deletes the direct API path.

Reference: <https://antigravity.google/terms/> (reviewed 2026-12-03).

## 2. The shape constraint

The single most important rule, and the one a naive port violates:

**Antigravity must own the agent loop. Pi must not become an external loop driving it as a model.**

- Rejected — `agy` registered as a Pi `Model`, Pi pipelines its transcript in and reads text out.
  This is still "a raw model proxy for an external agent loop" and remains a violation.
- Accepted — Pi delegates a *task*; `agy` runs its own loop, tools, and permission prompts;
  Pi consumes a *result*.

### Capability consequence

| Today | After |
|---|---|
| Antigravity models selectable in `/model` | Not a provider; a tool |
| Pi's tool loop drives Gemini/Claude through Antigravity entitlements | Antigravity's own loop runs the task |
| `/usage` via direct scraper; multi-account failover | `/usage` retained via `agy usage --json` / `agy -p "/usage"` for the active profile; multi-account pooling/failover removed (manual profile switching only) |

This is a real downgrade in integration depth and no implementation removes it.

## 3. Verified ACP surface

Probed live against `agy acp` on this machine, protocol version 1. Everything below is observed, not
inferred from documentation.

### Handshake

`initialize` with `protocolVersion: 1` returns `agentInfo: { name: "Antigravity ACP Server",
version: "1.5.23" }`. Note the binary reports `agy --version` = **1.5.19** while the ACP agent
reports **1.5.23** — treat the ACP-reported version as the real capability signal, and do not gate
features on `agy --version` alone.

Advertised capabilities:

```json
{"loadSession":true,
 "promptCapabilities":{"image":true,"audio":false,"embeddedContext":true},
 "sessionCapabilities":{"resume":{},"close":{},"load":{},"list":{},
                        "additionalDirectories":{},"fork":{}},
 "_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true}}},
 "auth":{"logout":{}}}
```

`authMethods` offers `oauth-personal`, `oauth-business`, `gemini-api-key`, and
`agent-platform` (Vertex/ADC).

### Methods exercised

| Method | Result |
|---|---|
| `session/new` | `sessionId`, `models.availableModels[]`, `modes`, `configOptions`, `_meta.antigravity.tier` |
| `session/prompt` | `{ stopReason, usage }` — **no content**; text arrives via `session/update` |
| `session/set_mode` | `{}` on success; `modeId: "plan"` accepted |
| `session/set_config_option` | `{ configOptions }` (updated); `-32602` on unknown id or invalid value |
| `session/resume` | returns full session info, same `sessionId` |
| `session/load` | returns full session info, replays history as updates |
| `session/list` | `{ sessions: [{ sessionId, cwd, title, updatedAt }] }`; extra params ignored |
| `session/fork` | returns a **new** `sessionId` with copied context |
| `session/request_permission` | agent → client; standard ACP outcome reply |

`session/cancel` was not exercised.

### Config options (model and thinking level)

`session/new` returns `configOptions[]`. Observed on 1.5.23:

| `id` | `category` | `currentValue` | `options[].value` |
|---|---|---|---|
| `model` | `model` | `gemini-4-hydrogen` | `gemini-4-hydrogen` (only the base id) |
| `thought_level` | `thought_level` | `high` | `low`, `medium`, `high`, `xhigh` |
| `mode` | `mode` | `default` | `default`, `accept-edits`, `plan` |

The setter is **`session/set_config_option`**, taking `{ sessionId, configId, value }` and returning
the updated `configOptions`.

```json
{"jsonrpc":"2.0","id":3,"method":"session/set_config_option",
 "params":{"sessionId":"…","configId":"thought_level","value":"xhigh"}}
```

Rejected candidates, confirmed `-32601 Method not found`: `session/config/set`, `session/set_config`,
`session/update_config`, `session/set_model`, `session/set_thought_level`, `session/set_option`.
Also note `configId` is the required key — passing `optionId` returns
`-32602 Unknown config option: <empty>` because the field is ignored.

Validation is real. An invalid value is refused with a useful message:

```text
-32602: Thinking level "not-a-tier" is not offered for model "Gemini 4 Hydrogen"
-32602: Unknown config option: nope
```

A rejected set does **not** change state.

#### Thinking level has a measurable effect

Two arithmetic prompts on one session, same model:

| `thought_level` | `thoughtTokens` |
|---|---|
| `low` | 65 |
| `xhigh` | 165 |

So `thought_level` genuinely controls reasoning effort, and Pi can map its own effort levels onto it
(`low`/`medium`/`high`/`xhigh`).

#### Model selection is split across two axes — the one real gotcha

`models.availableModels[]` lists **variant** ids (`gemini-4-hydrogen-low`, `-medium`, `-high`,
`-xhigh`), but the `model` config option only accepts the **base** id (`gemini-4-hydrogen`) and
rejects variants by silently doing nothing — `currentValue` stays `gemini-4-hydrogen`, no error.

The two axes are independent:

- choose the model family via `configId: "model"` with the base id,
- choose reasoning effort via `configId: "thought_level"`.

The `-low` / `-xhigh` suffixes in `availableModels` are a projection of model × thought level, **not**
selectable model ids. A wrapper that offers them as separate Pi models would produce silent no-ops.
Expose model family and effort as two separate controls.

Also: `configId: "mode"` exists as a third alias for what `session/set_mode` does. Prefer
`session/set_mode` and treat `mode` as read-only reporting.

### Notification types observed

| `sessionUpdate` | Payload |
|---|---|
| `usage_update` | `{ used, size }` — context window consumption, e.g. `used: 14364, size: 1048576` |
| `tool_call` / `tool_call_update` | `toolCallId`, `name`, `args`, `kind`, `status`, `title`, `locations`, `rawInput`, `rawOutput`, `content` |
| `agent_message_chunk` | `{ content: { type: "text", text } }` |
| `agent_thought_chunk` | reasoning text |
| `session_info_update` | `{ title }` |
| `available_commands_update` | `[{ name, description }]` |

### Cross-process resume: works (`session/resume`, not `session/load`)

Re-verified on `agy` 1.5.24 with two separate processes. Process 1 planted the token
`PINEAPPLE-42`; process 2 attached to the same id on a fresh `agy acp` process and correctly
recalled it. Both methods restore the full session context, but they differ in a way that decides
which one to use:

| method | params | returns | replays history |
|---|---|---|---|
| `session/resume` | `{ sessionId }` (extra `cwd`/`mcpServers` tolerated, ignored) | full session info, same `sessionId` | **no** (0 notifications before the response) |
| `session/load` | `{ sessionId, cwd, mcpServers }` | full session info, same `sessionId` | **yes** — every prior turn as `session/update` before the response |

Use `session/resume`. The replay hazard is real and easy to hit: with `session/load`, a prompt issued
after loading produced `"OKPINEAPPLE-42PINEAPPLE-42"` because the client's buffer also accumulated the
replayed history. Pi already renders its own transcript on `pi -r`, so replay is duplicated content,
not recovered state. `acp-session.ts` therefore wires a discarding `session/update` handler across the
`session/resume` request as insurance for agent versions that replay anyway.

Other verified behaviours:

- An unknown or deleted id fails permanently with
  `-32603 Failed to read session <id>; retry, or load it with session/load` — treat that as "gone"
  and stop reusing the binding, rather than retrying every turn.
- The session keeps its own workspace; passing a different `cwd` to `session/resume` still attaches.
- `session/list` ignores `cwd` and paging parameters and returns every session the CLI knows
  (120 in this environment, unsorted). Filter by `cwd` and sort by `updatedAt` client-side.

### Permission requests: real, but gated by local settings

Captured shape:

```json
{"sessionId":"…",
 "toolCall":{"sessionUpdate":"tool_call","toolCallId":"call_…","name":"write_file",
   "args":{"Content":"hello","Overwrite":true,"Path":"/tmp/…/probe.txt"},
   "status":"pending","kind":"edit","title":"File …",
   "locations":[{"path":"/tmp/…/probe.txt"}],
   "content":[{"type":"diff","path":"/tmp/…/probe.txt","newText":"hello"}]},
 "options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},
            {"optionId":"deny","name":"Deny","kind":"reject_once"}]}
```

Reply: `{"outcome":{"outcome":"selected","optionId":"deny"}}`. A `deny` was honored — the file
was not written. Note the request carries a ready-made **diff** in `toolCall.content`, so Pi can
render the change natively in its approval prompt.

> **Field name:** the diff part lives in `content` (ACP `ToolCallContent`), *not* a `diffContent`
> field — `agy` never emits that name. The diff is present on the initial `tool_call` as well as on
> `tool_call_update`, and `content` on an update *replaces* the whole array, so a client that keys
> off the first `tool_call` keeps the preview. `edit_file` itself sends only `Target`/`Replacement`
> (`Edits: [{Target, Replacement}]` for multiple), which is what the header preview diffs against
> the file on disk.

**The catch, and how Pi configures it safely:** whether the client is consulted at all is decided by
`agy`'s active `toolPermission` preset (`request-review`, `always-proceed`, or `strict`). With
`request-review` (default), `session/request_permission` fires for writes, commands, web, and MCP
tools; with `strict`, it fires for every tool including file reads; with `always-proceed`, **no
permission request is sent** unless an ask/deny rule matches.

Although `agy acp` exposes no `--settings` flag, it **does** expose `--cli_dir_name <subdir>`, which
loads CLI `settings.json` and logs from `~/.gemini/antigravity-cli/<subdir>/` while keeping
authentication, sessions, `brain/`, and plugins shared with `~/.gemini/antigravity-cli/`. Pi
therefore never modifies `~/.gemini/antigravity-cli/settings.json`; instead, it exposes
`antigravity.toolPermission` in `/settings-enhanced` and `/antigravity permission` (defaulting to
`request-review`, also allowing `always-proceed` and `strict`), mirrors the user's non-`toolPermission`
settings read-only into `~/.gemini/antigravity-cli/pi-enhanced-<preset>/settings.json` with the
chosen `toolPermission`, and passes `--cli_dir_name pi-enhanced-<preset>` to `agy acp` (or
`--settings '{"toolPermission":"..."}'` to headless `agy -p`). On older `agy` builds lacking
`--cli_dir_name`, Pi falls back to `~/.gemini/antigravity-cli/settings.json` and warns whenever the
effective policy bypasses approval prompts or differs from Pi's setting.

### Plan mode gates writes

`session/set_mode` with `modeId: "plan"` was accepted, and a subsequent request to create a file did
**not** create it: the agent instead wrote a plan artifact under
`~/.gemini/antigravity-cli/brain/<sessionId>/implementation_plan.md` and asked for approval. Plan mode
is a real gate independent of `toolPermission`.

### Transport comparison

| | `agy acp` (verified) | `agy -p --input-format stream-json` |
|---|---|---|
| Transport | JSON-RPC over stdio | NDJSON in/out |
| Startup | Once per process, then native sessions | ~13 s cold per process |
| Resume | `session/resume` (preferred; `session/load` replays), cross-process verified | `--conversation <id>` |
| Streaming | `tool_call`, `agent_message_chunk`, `usage_update` | `step_update` events |
| Model catalog | `session/new` → `models.availableModels[]` | TSV from `agy models` |
| Plan tier | `session/new` → `_meta.antigravity.tier` | not available |
| Context window | `usage_update { used, size }` | `/context` unsupported in print mode |
| Permissions | Bidirectional, but silent under `always-proceed` | Coarse: exit, or `settings.json` rules |
| System prompt | `_meta.antigravity.systemPrompt.append` | not available |

**Decision: ACP primary, headless fallback.** ACP reports strictly more — tier, context usage, model
catalog, and resumable sessions — and is the only transport with an approval channel.

Headless `stream-json` remains the fallback when `agy acp` is unavailable on an older binary or when
stdio JSON-RPC cannot be used. Accept that under headless, tier and context reporting are lost.

## 4. Module layout

Implemented under `tools/antigravity/` (with `/usage` in `ux/usage/antigravity.ts`):

```text
tools/antigravity/
  index.ts            registers `/antigravity` (interactive dialog/onboarding + subcommands), pipe mode, and entry renderers
  dialog.ts           interactive `/antigravity` TUI dialog (`DialogFrame` + `SelectList`) with status, login prompt when signed out, and action hub
  detect.ts           resolves `agy` (PATH + default install dir), checks version, `agy acp --help`, `agy login --status`, and reads `~/.gemini/antigravity-cli/settings.json`
  lifecycle.ts        user-initiated `/antigravity setup|install|update|login|logout` delegating to Google's official installer and `agy` CLI subcommands over piped stdio
  lifecycle-ui.ts     in-Pi TUI progress (`AgyProgressDialog`) and Codex-style OAuth (`AgyLoginDialog`) components plus stdout parsers for `install`/`update`/`login`
  login-hook.ts       lightweight `ModelRuntime` hook exposing Google Antigravity in `/login` (Account providers) and `/logout` (when signed in), delegating to `setupAgyCli`/`loginAgyCli`/`logoutAgyCli` without touching `auth.json`
  catalog.ts          discovers models via ACP `session/new`, collapses effort variants, registers virtual models, clamps effort
  acp-client.ts       minimal JSON-RPC 2.0 stdio transport for `agy acp`
  acp-session.ts      `Conversation` (multi-turn pipe sessions) and `runTaskAcp` (one-shot delegation)
  headless.ts         fallback `agy -p --output-format stream-json` runner for delegated tasks
  run.ts              delegation facade choosing ACP or headless fallback (used by `tools/subagent/`)
  pipe.ts             pipe-mode lifecycle, multi-turn `Conversation` orchestration, `input` hook, telemetry
  pricing.ts          API-equivalent USD cost estimation from `@earendil-works/pi-ai` built-in catalogs
  profiles.ts         isolated manual profile store (`default` + named profiles under `~/.pi/agent/antigravity-profiles/<name>/`), CLI `HOME` env and `--gemini-dir` isolation without reading/swapping tokens
  session-bindings.ts persists which Antigravity session a Pi transcript continues (scoped per profile); resume, list, picker labels
  entry-renderer.ts   TUI entry renderers for `antigravity-user`, `antigravity-thinking`, `antigravity-stream`, `antigravity-tool`, `antigravity-turn`
  thinking-block.ts   live mutable Markdown thinking blocks per reasoning segment (never truncated)
  stream-block.ts     live mutable Markdown response segments updated in place as `agent_message_chunk` streams
  tool-components.ts  live mutable `ToolExecutionComponent` per tool call (mutated in place on `tool_call_update`);
                      headers mirror native Pi colours — tool name in bold `toolTitle`, primary
                      parameter in `accent` (including shell commands), extras in `toolOutput`, and
                      line range in `warning`, with compact one-line headers for orchestration tools
                      (`manage_task`, `schedule`, `invoke_subagent`, `define_subagent`, `manage_subagents`,
                      `send_message`, `run_workflow`, `swarm`). `read_file` stays header-only while collapsed
                      (matching native Pi's `read`) and, when expanded or on error, renders its line-range
                      preamble in `muted` and syntax-highlights numbered code lines with dimmed line numbers. A call that
                      carries a whole new file body (`write_file`'s `Content`) previews it under the
                      call line exactly like Pi's `write` renderer, blank line and all, ending in
                      `... (N more lines, M total, <key> to expand)`; an `edit_file` call previews Pi's
                      `edit` hunk instead — `Target`/`Replacement` pairs are located in the file on
                      disk and diffed with Pi's own `generateDiffString` at 4 context lines, so line
                      numbers, global number width, and the ` ...` skip marker match `edit` exactly, and
                      the diff is never capped. The diff is read asynchronously once per call args and
                      cached uncoloured (`editPreviewCache`), because `tool_call_update` arrives after
                      the file changed: `invalidate` repaints when the read lands, and a cached entry
                      keeps rendering the pre-edit hunks afterwards. The result then omits the change so
                      it is never shown twice. `agy`'s `toolSummary` / `toolAction` intent annotations
                      and bulky prompt/script/brief/message bodies are dropped from one-line headers;
                      collapsed previews reuse Pi's hint wording — shell-like output (`run_command` and
                      `manage_task` `status`/`send_input`) keeps the trailing
                      5 lines under `... (N earlier lines, <key> to expand)`, `read_file` hides its output
                      until expanded (or on error), and everything else keeps the
                      leading 10 under `... (N more lines, <key> to expand)`. No custom middle
                      `lines omitted` marker, so collapsed and expanded views match native Pi exactly.
  normalize.ts        shared envelope/timestamp/truncation stripping for all Antigravity tools, plus
                      `run_command` / `manage_task` exit-code extraction, `read_file` preservation,
                      and `search_web` formatting into Pi's `web_search` shape
  border-spinner.ts   embedded top-border working spinner during pipe turns, inheriting/clamping border colour
  loader.ts           widget loader fallback when the editor surface is unavailable
  live-ui.ts          captures live `TUI` for in-place component repaints
  types.ts            ACP wire types, tool-call records, detection/task shapes
```

`session/new` also reports available modes and config options, which feed Pi's model/effort
selection:

```text
session/new
  -> modes.availableModes[]           (default | accept-edits | plan)
  -> configOptions[model]             base ids only; set via session/set_config_option
  -> configOptions[thought_level]     low | medium | high | xhigh
  -> models.availableModels[]         display names; variant suffixes are model x effort
  -> _meta.antigravity.tier           plan identity
```

Expose **model family** and **thinking level** as two separate controls. Never surface the
`-low`/`-xhigh` variant ids as selectable models; `session/set_config_option` accepts only the base
id and silently ignores a variant.

### Flows

**One-shot delegation (`subagent` with `google-antigravity/*`):**

```text
subagent({ task, ... }) with resolved model google-antigravity/<id>
  -> detect.ts           agy present? ACP available? read effective policy (request-review -> foreground)
  -> run.ts              ACP primary (`acp-session.ts:runTaskAcp`), headless fallback (`headless.ts`)
  -> session/new + session/set_config_option (validated against advertised configOptions)
  -> stream session/update (text, thought, normalized tool calls, context usage, permission prompts)
  -> tool result: response text + usage
```

**Pipe mode (selecting `google-antigravity/*` in `/model`):**

```text
user input -> input hook returns { action: "handled" } (Pi's agent loop never starts)
  -> pipe.ts             keeps one multi-turn `Conversation` while the same model stays selected;
                         effort changes reconfigure in place via `session/set_config_option`;
                         switching to another model closes the process but keeps the binding, so
                         coming back resumes the same Antigravity session;
                         the first turn of a Pi session resumes the bound session instead of
                         creating one (see §4.1)
  -> live transcript:
       antigravity-user      user prompt bubble
       antigravity-thinking  appended per reasoning segment, updated in place as `agent_thought_chunk` streams,
                             and persisted when settled so reasoning renders intact on session resume
       antigravity-stream    appended per response segment, updated in place as `agent_message_chunk` streams
       antigravity-tool      appended on `tool_call`, mutated in place via `ToolExecutionComponent.updateResult()`
                             on `tool_call_update` (with `normalize.ts` stripping `run_command` envelopes), and
                             persisted with settled output (`update: true`) so tool results survive resume
       antigravity-turn      persisted turn record + summary (TTFT/TPS/tokens) + `sessionId`/`resumed`;
                             suppressed live when already streamed via `antigravity-stream`, rendered
                             normally on session resume (`pi -r`, backfilling legacy thinking/tool entries)
       antigravity-session   the Pi transcript's binding to an Antigravity session (see §4.1)
       antigravity-title     records titles applied by Antigravity so user `/name` overrides stay intact
  -> border-spinner.ts   embeds a working spinner in the editor's top border for the turn, reusing the
                         active custom editor (e.g. `PlanModeEditor`) and matching the clamped effort colour
```

Under headless fallback (when `agy acp` is unavailable), model is chosen with
`--model` and effort with `--effort`, and tier/context/approval reporting is lost.

### 4.1 Session resumption

An `agy acp` session outlives the Pi process, so pipe mode records which Antigravity session the
transcript continues and reattaches with `session/resume` instead of starting over.

**Where the binding lives.** As an `antigravity-session` custom entry in the Pi session itself:

```json
{"type":"custom","customType":"antigravity-session",
 "data":{"sessionId":"4aabc4a4-…","model":"gemini-4-hydrogen","cwd":"/tmp/agy-e2e",
         "attachedAt":1796381077710,"ownerSessionId":"01a240a8-…"}}
```

`ownerSessionId` is the Pi session the binding belongs to. A fork copies its parent's transcript,
so ownership — not mere presence — decides whether a binding is resumed directly or forked: a
binding written by the parent triggers `session/fork` on the fork's first turn (yielding a new
owned `sessionId` with the parent's Antigravity context), while `/antigravity resume` attaches a
different session or `/antigravity detach` clears the pending fork to start blank.

Custom entries never enter LLM context, they travel with the transcript, and they are append-only, so
`pi -r`, `pi --continue`, `pi --session <id>`, and `/fork` all see the same binding without a sidecar
file to drift. Only the leaf path is read (`getBranch()`), so a branch created before the binding was
written cannot inherit a sibling's session. `/antigravity detach` appends `{"cleared":true}` rather
than deleting anything.

**Lifecycle.**

| event | behaviour |
|---|---|
| first turn of a Pi session | `activeBinding(ctx)` → `session/resume`; no binding → `session/new` |
| model switch away, then back | process closed, binding kept → the next turn resumes it |
| Pi restart / `-r` / `--continue` | same: the binding is read from the transcript |
| `/antigravity resume [id]` | no argument opens a picker over `session/list` for this workspace; an id or unique prefix attaches directly, persists the binding immediately, and backfills missing turns via `session/load` |
| `/antigravity sync` | pulls turns run outside Pi into the active Pi transcript via `session/load` (appending only the unseen tail; warns without duplicating if history diverged) |
| `/antigravity fork` | clones the current Pi session at the leaf (`position: "at"`); the fork's first turn calls `session/fork` on Antigravity |
| `/antigravity detach` | cancels a running turn, clears any owned or pending-fork binding; the next turn starts fresh |
| Antigravity forgot the session | `Failed to read session …` → warn, clear the binding, start a new session, persist it |
| agent could not start | report the error, keep the binding for a later turn |
| cancelled or failed turn | keep the binding: a retry resumes rather than restarts |
| Antigravity moved past this transcript | once per Pi session when `updatedAt` exceeds the newest rendered turn by >60 s, automatically backfills the missing tail via `session/load` (falling back to a warning if diverged or unreachable) |
| `/clone`, `/fork`, `pi --fork`, or `/antigravity fork` | **calls `session/fork`** on an inherited Antigravity binding to branch into its own `sessionId` (see below) |

**Forks isolate their Antigravity history via `session/fork`.** A forked Pi session copies its
parent's transcript, including the binding, so resuming the parent's `sessionId` directly would
interleave both branches on one Antigravity history. Because a binding only resumes directly when
this Pi session owns it (`ownerSessionId`), an inherited binding instead runs `session/fork` on the
fork's first turn and persists the new returned `sessionId` under the fork's own `ownerSessionId`.
If the parent session was deleted or `session/fork` is unsupported, pipe mode warns and falls back
to `session/new`. `/antigravity detach` clears the pending fork to start blank, and
`/antigravity resume <id>` attaches an explicit session instead. (Note: `session/fork` branches
Antigravity's latest session state; `/tree` cannot rewind Antigravity to an earlier mid-session
turn.)

**Pure pipe-mode Pi sessions persist for `pi -r`, `pi -c`, and `/resume`.** Pi normally defers creating
a session `.jsonl` file until a `user`/`assistant` *message* exists, and pipe mode consumes turns
through the `input` hook without writing LLM messages. To keep pure Antigravity sessions resumable
without polluting Pi's LLM context, pipe mode flushes the `.jsonl` file via `setSessionFile` on
the first pipe turn or `/antigravity resume` attach (honoring `--no-session`), forwards `agy`'s
own session titles via `setSessionName` (from live and post-turn `session_info_update` notifications,
`session/list` drift checks, `session/load` syncs, and `/antigravity resume` — never inferring titles
from raw user prompts, gated by `session.autoTitle`, and tracked via `antigravity-title` so explicit
`/name` or Pi titles are never overwritten), and restores the recorded `google-antigravity/*` model and thinking level
on `session_start`. Note that Pi's session picker still counts `0` messages and timestamps pure
custom-entry sessions by creation time (`pi -c` uses file `mtime`, which updates on every turn).

**Drift is backfilled via `session/load`, with honest partial telemetry.** Antigravity owns the
conversation; the Pi transcript only renders what it recorded, so the two can diverge — a turn run
on the same session from another Pi process, a schedule, or the `agy` CLI. Once per Pi session,
when pipe mode is armed and an owned binding exists, the wrapper compares Antigravity's `updatedAt`
for the bound session (from `session/list`) with the newest `antigravity-turn` on the active branch.

The comparison is skew-proof by construction: the `session/list` response is stamped with the local
clock as it arrives, so both sides are measured on one clock and only the quiet time between them is
reported. Measured on `agy` 1.5.24, an ordinary turn settles within ~12 s of its `updatedAt`, so
drift must exceed **60 s** to trigger sync — keeping every normal resume silent while catching turns
run elsewhere. When drift is detected (or when `/antigravity sync` or `/antigravity resume` runs),
`session-sync.ts` calls `session/load` on a short-lived ACP client, reconstructs ordered turns from
the replayed `session/update` notifications, diffs them against turns already on the active branch,
and appends only the unseen tail (never overwriting existing Pi turns or duplicating history when
diverged). Because ACP `session/load` does not expose per-turn token usage, cost, or timing,
backfilled turns are tagged `replayed: true`, render `synced from Antigravity` in place of fake
zeros, and mark cumulative footer estimated cost as partial (`~$...+`). Nothing is ever replayed back
to Antigravity. In the TUI the drift check runs detached (it must never delay a turn); headless runs
await it so sync/warning output is not lost when a short-lived process exits.

**One-shot delegation stays one-shot.** Delegated `subagent` runs report their `sessionId` in the result
details; it does not resume or extend a pipe-mode session, and pipe mode never adopts one of its
sessions automatically.

## 5. What was removed

All of the following have been deleted from the working tree. The table is kept as a record of the
§6 exposure that was eliminated.

| Removed | Location | Rationale |
|---|---|---|
| `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` | `providers/antigravity/constants.ts:11-12` | Third-party client registration is the §6(a) core |
| `loginAntigravity`, `refreshAntigravityToken` | `providers/antigravity/oauth.ts:158-403` | `agy` owns authentication |
| `discoverProject`, `onboardUser`, `FREE_TIER_ID` | `providers/antigravity/oauth.ts:56-155` | Free-tier provisioning emulation |
| `getAntigravityUserAgent()` + 5 call sites | `constants.ts:48-54`; `stream.ts:477`, `oauth.ts:41,65`, `models.ts:252`, `ux/usage/antigravity.ts:55,65` | UA spoofing is the clearest intent signal; unnecessary once `agy` issues the request |
| `resolveWireModelId`, `ANTIGRAVITY_WIRE_PROFILES`, `functionCallingConfig`, `requestType`, fabricated `requestId` / `labels` | `constants.ts:62-75`, `stream.ts:170-470` | Entire wire-emulation layer |
| `streamAntigravity` + SSE parser | `providers/antigravity/stream.ts` | Direct inference path |
| `fetchAndCollapseAntigravityModels`, `fetchAvailableModels` | `providers/antigravity/models.ts` | Direct API surface; replace with `agy models` |
| `retrieveUserQuotaSummary` fetch + `loadCodeAssist` tier lookup | `ux/usage/antigravity.ts` | Replace with `agy -p "/usage"`; keep the mapping logic, change the source |
| Antigravity provider registration | `providers/index.ts`, `accounts/store.ts:11`, `accounts/balancer.ts:304-342` | Not a provider; **no** multi-account pooling or failover — keeps §6(c) untouched |
| Antigravity Grounding web search | `tools/web/providers/antigravity.ts`, `tools/web/{types,auth,tools,pipeline}.ts` | Same OAuth tokens and `v1internal` endpoint via the web pipeline — same §6(a) exposure |

Remaining accounts in `accounts.json` are filtered out by `SUPPORTED_PROVIDERS` and become inert; no
migration is required. The stale `~/.pi/agent/antigravity-models-cache.json` is no longer read.

**Do not** carry over session affinity, quota-pace balancing, or transparent 429 failover. Those
mechanisms distribute one user's usage across several entitlements, which §6(c) addresses.

## 6. Hard rules for the implementation

- Never pass `--dangerously-skip-permissions`. Default to plan/request-review.
- Never set `--override_user_agent_name`.
- Never read, copy, or migrate `~/.gemini/antigravity-cli/antigravity-oauth-token`. `agy` owns it.
- Do not enable `--disable-telemetry` silently; if exposed, make it an explicit setting defaulting to off.
- No fallback to the direct API when `agy` is missing or unauthenticated. Fail with "run `agy` and sign in."
- Never log paths, token contents, or full `agy` stderr (it can contain identity material).
- Never enable Antigravity (pipe mode, virtual models, subagent delegation, or `/usage` probing) inside multi-user Discord or WhatsApp gateway child processes (`PI_ENHANCED_DISCORD_GATEWAY_CHILD=1` / `PI_ENHANCED_WHATSAPP_GATEWAY_CHILD=1`), and exclude `google-antigravity/*` from gateway setup, pickers, `/model`, and startup/config validation — keeps §6(c) (no sharing individual entitlements across multiple users) enforced.
- Apply the existing cold-cache rewrite warning in `ux/settings/`, since this adds a tool definition.

## 7. Authentication, installation, and detection

`agy` owns its binary distribution and cached credentials under `~/.gemini/antigravity-cli/` (or OS keyring). Pi never bundles/modifies `agy`, never inspects token files, and never runs OAuth itself.

```text
detect.ts
  resolveAgyCommand()            -> PI_ANTIGRAVITY_AGY -> PATH -> default install dir (~/.local/bin/agy or %LOCALAPPDATA%\agy\bin\agy.exe)
  agy --version                  -> missing: report /antigravity setup (or /antigravity install)
  agy acp --help                 -> failure: fall back to headless
  agy login --status             -> reports signed-in status without reading credential files; passive detection never auto-launches login
```

User-initiated lifecycle commands (`tools/antigravity/lifecycle.ts`, `tools/antigravity/lifecycle-ui.ts`) delegate directly to Google's official endpoints and unmodified `agy` subcommands over piped stdio inside native Pi TUI dialogs (never suspending Pi's TUI or flashing an external shell in interactive mode):

- `/antigravity` — interactive hub (`tools/antigravity/dialog.ts`):
  - If `agy` is not installed, walks directly through `setupAgyCli` (Terms confirmation → in-Pi progress dialog for the official installer → in-Pi Codex-style login dialog for `agy login` → model discovery) and then opens the main Antigravity dialog.
  - If `agy` is installed but not signed in, opens the Antigravity dialog showing `Auth: not signed in` with a **Sign in** action (plus **Switch account** when other profiles exist), returning to the main dialog after sign-in completes.
  - If `agy` is installed and signed in, opens the interactive status and action dialog (refresh models, account switching, session resume/fork/detach/compact, plugin install/reinstall, CLI update, sign out) without printing to the transcript.
  - Outside interactive UI (headless) or via `/antigravity status`, prints the plain-text status report.
- `/antigravity account [list | use <name> | add <name> [--no-browser] | remove <name>]` — strictly manual profile switcher (also reachable via **Account** in `/antigravity`). `default` uses normal `~/.gemini/`; named profiles live under `~/.pi/agent/antigravity-profiles/<name>/.gemini/` (isolated via `HOME`/`USERPROFILE` for `agy` CLI subcommands and `--gemini-dir` for `agy acp`, keeping real `HOME` intact for tools). Never pools, auto-rotates, or polls inactive profiles.
- `/antigravity setup [--no-browser] [--dir <path>]` — direct guided onboarding: installs `agy` if missing, signs in if unauthenticated, syncs the global Compressor/Scout plugin (`~/.gemini/config/plugins/pi-enhanced`), and refreshes virtual models.
- `/antigravity install [--dir <path>] [--accept-terms]` — requires explicit user confirmation referencing <https://antigravity.google/terms/> before fetching and running Google's official installer (`install.sh` / `install.ps1`) inside an in-Pi progress dialog.
- `/antigravity update` — closes any idle ACP process, runs `agy update` inside an in-Pi progress dialog, and refreshes models.
- `/antigravity login [--no-browser]` — runs `agy login` (offering `--no-browser` automatically in SSH/headless environments) inside an in-Pi login dialog with a clickable/copyable URL, live browser waiting spinner, and native `Input` for pasting an authorization code or callback URL when in `--no-browser` or headless fallback mode, then verifies via `agy login --status`, syncs the global Compressor/Scout plugin, and refreshes models.
- `/antigravity logout` — confirms, runs `agy logout`, clears the local virtual model cache, unregisters `google-antigravity/*` models, and removes the global Compressor/Scout plugin.
- `/antigravity permission [request-review|always-proceed|strict]` — configure Pi's default `antigravity.toolPermission` preset (also selectable from the `/antigravity` dialog and `/settings-enhanced`).
- `/login` (Account providers) / `/login google-antigravity` — via `tools/antigravity/login-hook.ts`, lists **Google Antigravity** under account providers (showing `✓ agy CLI` when signed in or `• not configured` otherwise) and runs the same install + sign-in flow (`setupAgyCli` when `agy` is missing, `loginAgyCli` when installed), automatically syncing the global Compressor/Scout plugin without persisting any credentials to `auth.json` or `accounts.json`.
- `/logout` — via `tools/antigravity/login-hook.ts`, lists **Google Antigravity** whenever `agy` is signed in; selecting it closes any idle ACP process, runs `agy logout`, clears the local virtual model cache, unregisters `google-antigravity/*` models, and removes the global Compressor/Scout plugin without touching `auth.json` or `accounts.json`.

## 8. Usage and cost reporting

Quota reporting **is** available through a sanctioned interface. `agy usage --json` (added in
`1.5.22`) and `agy -p "/usage" --output-format json` (used as fallback on older CLI builds) return
a `command` envelope carrying structured buckets. Verified on `agy` 1.5.19 and `1.5.25` (which
returns both `weekly` and `5h` buckets):

```json
{"status":"SUCCESS","conversation_id":"","num_turns":0,"usage":{...all zero...},
 "command":{"name":"usage","data":{
   "description":"Within each group, models share a weekly limit...",
   "groups":[{"name":"Gemini Models",
     "description":"Models within this group: Gemini 4 Hydrogen",
     "buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining",
       "description":"You have used some of your weekly limit, it will fully refresh in 6 days, 23 hours.",
       "window":"weekly","remaining_fraction":0.994,
       "reset_time":"2026-12-10T17:13:27Z"}]}]}}}
```

### Field mapping

The envelope is snake_case; the existing `RawQuotaSummaryResponse` types are camelCase. Rename only —
the semantics are identical to what `retrieveUserQuotaSummary` returned.

| `agy -p /usage` | Existing scraper field | Handling |
|---|---|---|
| `groups[].name` | `displayName` | pass through |
| `groups[].description` | `description` | pass through |
| `buckets[].id` | `bucketId` | pass through |
| `buckets[].name` | `displayName` | pass through |
| `buckets[].description` | `description` | pass through |
| `buckets[].window` | `window` | `normalizeWindowToken` already maps `"weekly"` → `QUOTA_WINDOW.weekly`; no change |
| `buckets[].remaining_fraction` | `remainingFraction` | **remaining**, not used; also derives `usedFraction = 1 - remaining` |
| `buckets[].reset_time` | `resetTime` | ISO-8601 UTC; feeds the countdown as today |

### Cost and latency

Measured: **~2.2 s** wall clock per call, `num_turns: 0`, all token counters zero. It is a quota read,
not an inference turn — no conversation is created (`conversation_id: ""`) and no model quota is spent.
That makes it safe to call for the footer, but it is a process spawn plus a network round trip, so it
belongs behind the existing quota cache/TTL rather than on every render.

### Plan tier: available via ACP

Tier is **not** unknown. `session/new` returns it directly:

```json
"_meta":{"antigravity":{"tier":{"name":"Antigravity Starter Quota","id":"free-tier",
  "upgradeUri":"https://antigravity.google/g1-upgrade"}}}
```

That is a verified, provider-supplied plan identity — exactly the "programmatic plan identification"
the project standards prefer, obtained through a sanctioned interface.

Over headless (`agy usage --json` / `agy -p "/usage"`) tier is **not** recoverable: the `/usage` envelope never names it,
only saying the limit "is tied directly to your individual tier." `ux/usage/antigravity.ts` uses the
tier captured by ACP (`session/new` → `external-stats.ts`) when a pipe-mode session has run, and
leaves tier unknown otherwise rather than inferring it.

### Footer and `/usage` integration

- `ux/usage/antigravity.ts` invokes `agy usage --json` (falling back to `agy -p "/usage" --output-format json` when the `usage` subcommand is unsupported), validates `command.data.groups`, maps `gemini-*` / `3p-*` bucket labels cleanly, and fails closed without exposing raw stderr or paths.
- `ux/usage/command.ts` queries Antigravity in `/usage` whenever `google-antigravity` is active, cached history exists, or `agy` succeeds; it hides unconfigured/missing-CLI errors for users who do not use Antigravity.
- `ux/usage/footer.ts` caches the report in `QuotaManager` under `google-antigravity:agy` (`60_000` ms background TTL), renders the active model family's longest window (`wk`) and nonzero shorter windows (`5h`), retains stale data on refresh failure, and refreshes immediately (`maxAgeMs = 0`) on `EXTERNAL_TURN_SETTLED` emitted by `pipe.ts`.

### Verified scope limits

- This account returned **one** bucket (`weekly`, 99%). The `5h` path in the existing formatter was
  not exercised, and no 5-hour bucket appeared. Multi-group and multi-bucket handling must stay
  defensive but is **unverified**.
- `/credits` works as a command but failed here (`/credits failed: retrieving credits: no credits
  info found`), so prepaid balances are not available on this account.
- `/context` is unavailable **in headless print mode**: *"/context is not available in print mode (it
  opens the interactive context breakdown)."* The ACP transport does expose context consumption via
  `usage_update { used, size }`, so context reporting is an ACP-only capability.
- The `command` field of the headless JSON envelope is **not documented** in the reference, only
  observed. Treat the shape as version-sensitive and fail closed if it is absent.
- The `/usage` envelope was only observed for a single-bucket free-tier account; multi-group and
  5-hour handling stays unverified in both transports.

### Model catalog and active model

| Source | Output | Use |
|---|---|---|
| `agy models` | TSV on **stdout** (`<id>\t<label>`); progress line goes to **stderr** | model catalog |
| `agy -p "/model" --output-format json` | `command.data = { id, label, effort, is_default }` | active model + effort for `/usage` header |

`agy models` has no `--json` flag (passing one prints usage) — parse the TSV, skipping blank lines.
Note this is discovery of what the *CLI* has entitled, not what Pi may request; no model id may be
invented.

### Currency cost

`agy` returns per-turn token counts (`inputTokens` excluding cached tokens, `cachedReadTokens`,
`cachedWriteTokens`, and `outputTokens` including `thoughtTokens`) without per-token pricing or
currency cost. For pipe-mode footer display, `pricing.ts` estimates an API-equivalent USD cost using
Pi's built-in catalog rates (`@earendil-works/pi-ai`, via `calculateCost`) whenever the model ID
matches an entry in `google`, `google-vertex`, or `anthropic`, and prefixes the footer cost with
`~` (e.g. `~$0.022`) to mark it as an estimate rather than provider billing. Models without a
matching catalog entry omit the dollar estimate; no per-token price is ever invented.

## 9. Permissions mapping

| Pi state | Behaviour |
|---|---|
| Plan mode | `session/set_mode` → `plan`. Verified to block writes and require plan approval. |
| Approval gate | `session/request_permission` → height-bounded scrollable `DialogFrame` (`ScrollableChoiceDialog` via `ctx.ui.custom` in TUI, `ctx.ui.confirm` fallback), with pinned `Yes`/`No` actions and `toolCall.content` diff rendered in content colour. `deny` verified honored. Driven by Pi's `antigravity.toolPermission` (`request-review` default, `always-proceed`, or `strict`) via `agy acp --cli_dir_name pi-enhanced-<preset>` (or `--settings` in headless fallback). **Only fires when effective `toolPermission` is not `always-proceed`.** |
| Sandbox | `agy acp --sandbox` as an explicit opt-in setting. |
| Non-interactive | Deny by default; no implicit allow rule injection. |

**Pre-flight requirement:** surface Pi's effective `toolPermission` alongside `agentMode` and
`allowNonWorkspaceAccess` read from `~/.gemini/antigravity-cli/settings.json` in `/antigravity`
status. If effective `toolPermission` is `always-proceed`, warn plainly that Antigravity tasks run
without per-action approval prompts. Pi never modifies `~/.gemini/antigravity-cli/settings.json`;
it only mirrors non-`toolPermission` keys read-only into its own `--cli_dir_name` profile directory
(`~/.gemini/antigravity-cli/pi-enhanced-<preset>/settings.json`).

### `run_command` PreToolUse hook (`agy-hook.ts`)

When the global plugin (`~/.gemini/config/plugins/pi-enhanced`) is installed (automatically synced on Antigravity login and removed on logout) or `PLUGIN_ROOT` points to the workspace plugin,
`tools/antigravity/agy-hook.ts` rewrites Antigravity `run_command` shell searches to
`tools/scout/cli.mjs` and supported commands to `tools/compressor/cli.mjs`.

- **Default decision (`ask`):** Rewritten commands default to `decision: "ask"` so Antigravity
  prompts before running the wrapped CLI command.
- **Overrides:** Set `PI_AGY_HOOK_DECISION` (`allow` | `ask` | `force_ask`) for all rewrites, or
  `PI_AGY_SCOUT_DECISION` to override Scout rewrites specifically. When Scout's resolved decision
  is `allow`, the hook passes `--no-shell-fallback` (strict Scout mode without falling back to the
  raw shell command).

## 10. Migration plan

1. ~~**Docs first** — update `README.md`, `AGENTS.md`, `docs/providers.md`.~~ **Done.**
2. ~~**Land the tool** — `tools/antigravity/` with ACP client and headless fallback.~~ **Done**,
   plus pipe mode and the virtual-model catalog.
3. ~~**Retire the provider** — unregister from `providers/index.ts`, delete `providers/antigravity/`,
   remove from `accounts/store.ts` `SUPPORTED_PROVIDERS` and `accounts/balancer.ts` /
   `accounts/priority.ts` / `accounts/logout.ts` / `accounts/quota.ts` branches, plus the
   `ux/usage/antigravity.ts` fetch and the Antigravity Grounding web provider.~~ **Done.**

Step 3 landed before step 2, so there was a window with no Antigravity support at all. That window is
closed: the integration is back as a delegated tool plus pipe mode.

## 11. Open questions

Resolved by probing (see §3):

- ~~Session resume~~ → `session/load`, `session/resume`, `session/fork`, `session/list` all work;
  cross-process resume verified, and **wired up** in pipe mode (§4.1). `session/resume` is preferred
  over `session/load` because load replays history into the client's buffers.
- ~~Per-turn usage~~ → `session/prompt` returns `usage` per turn on ACP; headless emits per-step usage.
- ~~Permission shape~~ → captured; `deny` honored.
- ~~Plan tier~~ → `session/new` `_meta.antigravity.tier`.
- ~~Config option setters~~ → `session/set_config_option`. Thinking level verified to change
  `thoughtTokens`; model accepts base ids only.

Still open:

- Is there a **read** method for current config outside `session/new` and the setter's response, or
  must a client track it locally?
- `session/cancel` semantics and whether a cancelled turn still reports usage.
- `_meta.antigravity.systemPrompt.append` — how appended text composes with Antigravity's own prompt,
  and whether it is a stable extension point across versions.
- ACP-reported version (`1.5.23`) diverges from `agy --version` (`1.5.19`). Confirm which gates
  behaviour, and what the real minimum supported version is.
- Is `agy acp` functional on Windows stdio without flags?
- The `command` envelope in headless print-mode JSON: stable across versions? What does it look like
  for accounts with 5-hour buckets or multiple groups?
- Does headless `/usage` succeed when unauthenticated, and what error shape does it return?

Each needs verification against a pinned `agy` version before implementation begins.

## 12. Verification plan

```bash
# presence and capability
agy --version
agy acp --help

# compliant headless path, no credentials touched
agy -p "Reply with exactly: ok" --output-format json
agy -p "/usage" --output-format json

# ACP smoke test: initialize -> session/new -> session/prompt over stdio JSON-RPC
# (transient script only; assert on session/new models, _meta.antigravity.tier, and prompt usage)

# Session resume (transient, verified on agy 1.5.24):
#   1. seed a persisted Pi session, run one pipe turn, then quit (binding is written)
#   2. re-run with --continue / --session and ask for a token planted in turn 1
#   3. /antigravity detach, then confirm the next turn starts a new Antigravity session
#   4. attach a deleted id and confirm the warning, the cleared binding, and a fresh session
# after implementation: transient checks only, no persisted test files
npm run typecheck
pi -e ./index.ts -p "use subagent to report the current git branch" # with subagent.model = google-antigravity/gemini-4-hydrogen
```

Inference checks consume quota; run them deliberately. Permission-path checks require an isolated
`HOME` with `toolPermission: "request-review"` — never modify the real
`~/.gemini/antigravity-cli/settings.json` for testing.
