# Upstream review checkpoints

These are **last reviewed commits**, not vendored versions or claims of full
upstream parity. Local implementations stay in-process TypeScript; neither RTK
nor FFF binaries are required. Earlier adaptations did not record a baseline.

## Last reviewed: 2026-12-13

| Local subsystem | Upstream / branch | Last reviewed commit | Commit date (UTC) |
| --- | --- | --- | --- |
| `tools/compressor/` | [rtk-ai/rtk](https://github.com/rtk-ai/rtk), `develop` | [`db224b8fa2f37383ac86b4ab87a7dc6fac189e27`](https://github.com/rtk-ai/rtk/commit/db224b8fa2f37383ac86b4ab87a7dc6fac189e27) | 2026-12-13 |
| `tools/scout/` | [dmtrKovalenko/fff](https://github.com/dmtrKovalenko/fff), `main` | [`00999514be020a3b5236131849c85206681cbf72`](https://github.com/dmtrKovalenko/fff/commit/00999514be020a3b5236131849c85206681cbf72) | 2026-12-05 |

Previous checkpoint (2026-11-17): RTK `8bb6096b773546547d7704f9a8683ea9719a5017`
(2026-11-16), FFF `924cb4d758f09bb54654555b0c9440bacd1f97f0` (2026-11-13).

### RTK: behavior adopted independently

- Never-worse guard ([source](https://github.com/rtk-ai/rtk/blob/8bb6096b773546547d7704f9a8683ea9719a5017/src/core/guard.rs)):
  compare bytes and a character-based token estimate, including the actual-size
  `/recall` hint. These are estimates, not a provider-tokenizer guarantee.
- Conservative executable/subcommand recognition: recognize selected wrappers,
  Git global options, and Cargo's leading rustup `+toolchain` override
  ([#5056](https://github.com/rtk-ai/rtk/pull/5056)), but never apply one
  specialized parser to combined shell output, scripts, substitutions,
  redirections or unknown commands.
- `git status` preserves tab-indented file entries even when a path spells
  Git's clean-tree sentence or guidance text, and retains branch tracking plus
  trailing summaries (such as `--show-stash`) on clean working trees
  ([#5140](https://github.com/rtk-ai/rtk/pull/5140)).
- `git show` preserves byte-exact raw output for blob selectors (`<rev>:<path>`,
  `:<stage>:<path>`, `<ref>^{blob}`/`^{object}`/`^{}`) and bare blob SHAs
  (non-commit/non-tag output), bypassing ANSI/CR cleanup, diff truncation, and
  generic deduplication ([#4851](https://github.com/rtk-ai/rtk/pull/4851)).
  `git log` passes through diff/stat/graph invocations (`-p`, `--patch`,
  `--stat`, `--graph`, `--dirstat`, `-u`) without collapsing patches.
- Retain complete Go/Rust test failure details and every Rust suite summary;
  support Go test NDJSON with raw fallback for mixed or truncated records.
- Preserve TypeScript diagnostic continuations, linter file headings, warnings,
  source excerpts and suggested fixes. Unknown formats pass through.
- Pytest section-aware progress removal retains shortened failure headings,
  traceback/E lines, warnings and expected/unexpected failure reports
  ([upstream parser](https://github.com/rtk-ai/rtk/blob/8bb6096b773546547d7704f9a8683ea9719a5017/src/cmds/python/pytest_cmd.rs)).
- Dedicated Bun/Deno handling distinguishes test stdout from runner-owned
  diagnostics; unrecognized failing output is retained
  ([upstream runner](https://github.com/rtk-ai/rtk/blob/8bb6096b773546547d7704f9a8683ea9719a5017/src/core/runner.rs)).
- Declarative rules do not truncate unsuccessful commands or warning/security
  reports. Every specialized semantic rewrite exposes recall, even below caps.
  Download filters retain response data containing percent signs/ETA text, disk
  filtering retains real `/dev/...` device rows, and generic deduplication does
  not conflate differently indented lines.

Already covered locally: Cargo ANSI stripping before parsing
([#5178](https://github.com/rtk-ai/rtk/pull/5178)), failing `pnpm` stdout
preservation ([#4865](https://github.com/rtk-ai/rtk/pull/4865)), plain
`git branch` local-only behavior ([#5185](https://github.com/rtk-ai/rtk/pull/5185)),
`jest` `run` argument preservation ([#4442](https://github.com/rtk-ai/rtk/pull/4442)),
OpenTofu `tofu plan` support ([#769](https://github.com/rtk-ai/rtk/pull/769)),
and CRLF-safe JSON parsing ([#3991](https://github.com/rtk-ai/rtk/pull/3991)).

Intentional differences: no command rewriting, output-format injection,
classifier/model calls, streaming subprocess runner, telemetry service, hooks,
LLM proxy, `nix`/`ansible`/`jj`/`make`/`log` filters, `grep`/`find`/`pipe`
wrappers (handled by Scout), recall invocation accounting, or SQLite recall
migration. Conservative failure handling can save fewer tokens than RTK.
Existing shell Git-diff reduction remains lossy; the separate Git-agent diff
compressor preserves every changed line and its metadata.

**Licensing:** Unchanged at `db224b8f`. RTK's root source license is Apache-2.0,
but `engine/` and `proxy/` have separate licenses. In particular,
[`engine/LICENSE`](https://github.com/rtk-ai/rtk/blob/db224b8fa2f37383ac86b4ab87a7dc6fac189e27/engine/LICENSE)
is BUSL-1.1 with an additional use grant. Do not assume the whole repository is
Apache-2.0 or copy that engine into this project without a license review.

### FFF: behavior adopted independently

- Stable bounded top-K filename ranking, including external filename searches:
  retain at most `offset + limit` candidates while counting every match
  ([#963](https://github.com/dmtrKovalenko/fff/pull/963),
  [#1005](https://github.com/dmtrKovalenko/fff/pull/1005)).
- Grep ranks its first candidate batch eagerly and sorts the suffix only if
  needed; equal-score ordering and existing scan caps stay unchanged
  ([#960](https://github.com/dmtrKovalenko/fff/pull/960)).
- Definition-first ranking requires the match to overlap the declared name;
  fuzzy ranges must remain within that name. Includes Rust auto/const/unsafe
  traits, inline attributes, raw identifiers, namespace exports, and JS/TS
  callable variable definitions (`function`, `class`, single-line arrows, and
  multi-line arrow parameter lists such as `= async (` and `= <T>(`) while
  excluding plain value/call initializers such as `const value = compute(` and
  `const value = (a, b) + 1;`
  ([#996](https://github.com/dmtrKovalenko/fff/pull/996),
  [#1017](https://github.com/dmtrKovalenko/fff/pull/1017),
  [definition classifier](https://github.com/dmtrKovalenko/fff/blob/00999514be020a3b5236131849c85206681cbf72/crates/fff-core/src/definition/mod.rs)).
- Configurable workspace ignore behavior
  ([#988](https://github.com/dmtrKovalenko/fff/pull/988)). Defaults honor Git ignore
  rules **and** preserve existing fixed/hidden-directory exclusions.
  `scout.respectGitIgnore` and `scout.includeHidden` take effect on the next
  search without changing tool schemas. Git evaluates nested `.gitignore`,
  negations, repository/global excludes and tracked exceptions through one
  read-only `git ls-files` call per scan. Outside Git workspaces, or if that
  call fails, Scout retains its fixed exclusions. Explicit external/unindexed
  search routes keep their broad inspection behavior.
- Subdirectory and symlinked-root Git status mapping (surfaced while reviewing
  [#977](https://github.com/dmtrKovalenko/fff/pull/977)): `refreshGitStatus`
  strips `git rev-parse --show-prefix` from `git status --porcelain -uall -- .`
  paths so `git:*` filters and Git status frecency match workspace-relative keys
  when Scout is rooted inside a repository subdirectory or symlinked path.

Already covered locally: basename-only slashless globs
([#902](https://github.com/dmtrKovalenko/fff/pull/902)) and unchanged-content
caching. Not ported: Rust `gitoxide`/`libgit2` SCM backends (#977), Rust 1.100
/ Clippy / `libz-sys` chores (#1013, #1028), Rust search pools/SIMD, filesystem
watchers, mmap/arena storage, native SDK bindings, Neovim UI/vimdoc changes
(#1014, #1020), or aux-finder pool changes (our external route has no such
pool). FFF remains MIT-licensed at `00999514`; preserve applicable notices when
copying upstream code.

### Verification for this checkpoint

Use transient checks only; do not add persistent test files. Cover command
routing (including `cargo +toolchain`, `git show` blob selectors, and `git log`
diff/stat exclusions), `git status` clean-phrase and stash preservation,
byte-exact `git show` blob passthrough, JS/TS multi-line arrow vs value
assignment definition classification (plus Rust/Go with `filePath`), and
isolated Git subdirectory / symlinked-root status fixtures.

Implementation verification (2026-12-13): `npm run typecheck` and
`git diff --check` passed; 35 transient checks passed across compressor command
routing, `git status`/`git show`/`git log` parsers, Scout definition
classification (all FFF #1017 cases plus Rust/Go), and isolated Git subdirectory
and symlinked-root status/grep fixtures. No inference or environment
installation was needed.

## Next review

1. Fetch each upstream branch and compare history **after the full SHA above**.
   Pin the new checkout before reviewing it; a remote tip is not a reviewed SHA.
2. Compare source and fixtures with the local implementation, not just release
   notes. Distinguish new behavior from fixes we already have.
3. Check licenses per subtree before copying code. Prefer independently
   implemented behavior that fits our TypeScript/runtime constraints.
4. Run `npm run typecheck`, relevant transient behavior/equivalence checks and
   performance checks. Remove temporary scripts, fixtures and checkouts.
5. Update this file's full SHAs, dates, adopted changes and intentional gaps only
   after that review. Keep `README.md`, `AGENTS.md`, and `docs/workflows.md`
   pointers current.
