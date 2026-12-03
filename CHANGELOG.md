# Changelog

## 0.3.4 — 2026-12-03

- `ctx-autopsy corpus <dir>` — batch post-mortem over a directory of session logs. The tool's most
  valuable finding (only 9 of ~500 dead sessions died of context/413; most died of upstream errors /
  quota / retry storms) was previously produced by a one-off script that no installer could reproduce.
  Now it is a first-class command: storm distribution, death-code histogram and token-by-event-type
  attribution, each with denominators. `--json` for machine use.
  A depth-limit bug (cutoff 3 → 335/464 sessions, missing all isolated-profile sessions) was caught
  by cross-checking against an earlier probe and fixed to depth 6.
- Explicitly did **not** add "waste tokens per retry" estimation: log events are deltas and the full
  context is re-sent at the API boundary, so such an estimate has huge error — reporting it as "waste"
  is exactly the "estimate billed as invoice" failure this tool warns against.

## 0.3.3 — 2026-12-03

- `session --prescribe` now gives **remedies**, not just diagnosis. A 493-session autopsy showed only
  9 died of context/413; the rest died of rate-limit/quota/credential/upstream/retry-storm — the old
  prescription covered only the 9. New `prescribe-session.js` maps observed evidence to an action,
  a lever (self / provider / context), and an honest boundary. Retry storms get a self-fix (cap retries
  + backoff + don't resend whole context); death codes map to the right lever; unknown codes get
  "判不了" instead of an invented cure; raw token accumulation is downgraded to a hint, not a diagnosis.
- Caught and fixed a judgment bug in a real run: code `RATE_LIMIT` with message "usage limit reached /
  subscribe" is **quota exhaustion**, where backoff cannot help — now overridden to `provider`.
  Selftest 41 → 46; CLI contract 10 → 12. `--prescribe` is now valid on both `request` and `session`.

## 0.3.2 — 2026-12-03

- `session` 按事件类型记 token（`tokensByType` / `topTypes`），最重轮展开类型占比。
- `session` 检测重试风暴（≥3 次重试）+ 实际观测到的失败码；原因取 finish 事件的 `code`，不取 `policyKey`。
- selftest 37 → 41。发布渠道：GitHub Release（npm registry 仍停在 0.2.0，本机未登录 npm）。

## Unreleased

- `session` now detects **retry storms** — the actionable "why" behind a fat turn. Retries
  re-send the whole context, so a storm shows up as repeated `assistant/message` tokens; before
  this, a 1.82M-token turn looked like "80% assistant messages" with no cause. Now each turn with
  ≥3 retries is listed with its retry/attempt counts and the **observed** failure codes
  (`QUOTA(observed)`, `SERVER(observed)`, …). Cause is read from the finish event's
  `chunk.reason.failure.code`, deliberately **not** from `policyKey` — that field is the configured
  retry policy (every category allowed to retry), and reporting it as cause was a false diagnosis
  caught in a real run. Selftest 39 → 41: a real-shaped 429 attempt yields `RATE_LIMIT(observed)`,
  and a policy-only `TIMEOUT` must not be reported.

- `session` now shows where the tokens went per turn: each heavy turn lists its top event types
  by **token**, not event count (`assistant/message 1.45M tok 80%`, `tool/result 176k 10%`, …).
  Before, the tool reported a turn's total but not which events inflated it, even though it was
  already counting events by type — it just never counted their tokens. This came from a real
  autopsy: a 1.82M-token turn looked like a tool-result flood but was 80% repeated assistant
  messages; event counts could not tell the two apart. Selftest 37 → 39 asserts token share can
  disagree with event count (one big `tool/result` beats 30 tiny `step/end` events on token).
  `tokensByType` and `topTypes` are in `--json` output and on each turn object.

- `request` accepts a request body whose top level is the messages array itself
  (`[{"role":"user","content":"hi"}]`). It used to be sliced at the first `{`, which produced
  `Unexpected non-whitespace character after JSON at position N` pointing at end-of-file on a
  file that `JSON.parse` accepts as-is. `stripBanner()` now returns the text untouched when it
  already parses, and only looks for the first `{` *or* `[` when it does not.
- A top-level array is reported as the `messages` field instead of numeric keys (`0`, `1`, `2`),
  and `--prescribe` sees those messages — it reads `body?.messages`, so the array is wrapped once
  at the CLI entry point where both consumers get the same shape.
- `stripBanner()` no longer slices at a bracket that appears *inside* the banner. It tries each
  `{`/`[` candidate until one actually parses, so `PLAINTEXT DUMP [do not edit]` followed by a
  JSON body is read correctly; text with no parseable JSON keeps the old behavior and lets the
  downstream error surface.
- Selftest grows 29 → 37 cases covering plain object, banner + object, banner + array, bare array,
  brackets inside the banner, and unparseable input.

## 0.3.1 — 2026-11-20

- Package the changelog that README links to: `CHANGELOG.md` is now in `files`; the npm tarball
  contains it instead of a dead link.

## 0.3.0 — 2026-11-20

- CLI options are command-scoped: `--latest` is valid only for `session`, `--prescribe` only for `request`.
  Out-of-scope combinations exit 2 with usage instead of being silently ignored.
- CLI contract matrix grows to 10 cases (help / fits / overflow / invalid window / unknown flag /
  extra positional / latest+file / latest-on-request / latest-without-file / prescribe-on-session).
- Published tarball includes `test/`, so `npm test` works from an installed package (29 unit + 10 CLI).

## 0.2.9 — 2026-11-20

- Add `test/cli.js`: 7-case CLI contract matrix.
- Include `test/` in the published `files`; `npm test` now works after `npm install` (29 + 7).

## 0.2.8 — 2026-11-20

- Extra positional arguments are reported as `unexpected argument(s)` instead of being dropped.
- `file --latest` is reported as a conflict instead of silently ignoring `--latest`.

## 0.2.7 — 2026-11-20

- Invalid or unknown options (`--window abc`, missing value, `--window 0`, `--bogus`) now exit 2
  with usage instead of silently falling back to the default window.

## 0.2.6 — 2026-11-20

- Fix a 0.2.5 regression: `session --latest` stopped looking for the newest log because `parseArgs`
  returned `null` for a missing target while `cmdSession` still checked `undefined`.

## 0.2.5 — 2026-11-20

- Parse options by position, not by `args[1]`: `request --prescribe file` and
  `session --window 100 --latest` no longer treat an option as the file path.
- `--prescribe` is listed in usage.

## 0.2.4 — 2026-11-20

- `prescribe` now flags **every** oversized message, not just the largest one; folding skips all of
  them and the `unsplittable` list is complete.

## 0.2.3 — 2026-11-19

- Documentation-only release: README install section now explains `npm link` and the
  `node src/cli.js` fallback.

## 0.2.2 — 2026-11-19

- Add the MIT `LICENSE` file and include it in the published package.
- README install section fixed for users who run examples without linking the binary.

## 0.2.1 — 2026-11-19

- Rank the largest messages by estimated **tokens**, not bytes. A 3.5 KiB CJK message can carry more
  tokens than a 4 KiB ASCII message; the previous byte sort could pick the wrong "unsplittable" item
  and claim a fold would fit.
- Add a regression test: `finds the oversized message by tokens, not bytes`.

## 0.2.0 — 2026-11-19

- Add prescription mode: `cap-field` (safe), `drop-tool` (medium), `fold-history` (medium/high),
  and an explicit `unsplittable` verdict when folding would truncate a single message.

## 0.1.1 — 2026-11-19

- Rename to `ctx-autopsy`; README starts with the three existing tools (`context-lens`, `ccusage`,
  `dabit3/ctxlens`) and when to use them instead.

## 0.1.0 — 2026-11-18

- Initial `request` / `session` modes: decompose top-level request fields and group session events
  by turn, surfacing the last `turn/end` error verbatim.
