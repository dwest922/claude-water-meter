# Changelog

All notable changes to this extension are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `scripts/make-fixture.js`, which writes synthetic transcripts so the smoke test can
  run on a machine that has never run Claude Code.
- GitHub Actions workflow: unit tests and smoke test on Node 18/20/22, a packaging
  check on every push, and a `.vsix` attached to any tagged release.
- Packaging metadata (`repository`, `bugs`, `homepage`, `keywords`) and npm scripts.
- `.vscodeignore`, so the published `.vsix` carries only the runtime files.

### Fixed

- Day-bucket summary in `test.js` printed `undefined … undefined` when no transcripts
  were present.

## [1.0.0]

### Added

- Status bar item showing an estimated water footprint for Claude Code usage, read
  from the JSONL transcripts under `~/.claude/projects`.
- Detail panel with totals by window, the split across output / prefill / cache-read,
  a 14-day bar chart, and every coefficient the model uses.
- Four scopes — `today`, `session`, `week`, `all` — with a command to cycle them.
- Incremental reads: a byte offset is recorded per file and only appended bytes are
  read, advancing solely past the last complete newline so a half-written entry is
  retried rather than lost.
- Deduplication by `requestId`, because Claude Code replays earlier turns into a
  resumed session's transcript.
- Every energy and water coefficient exposed as a setting, alongside the uncertainty
  multipliers that produce the displayed range.
