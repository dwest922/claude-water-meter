# Claude Water Meter

[![CI](https://github.com/dwest922/claude-water-meter/actions/workflows/ci.yml/badge.svg)](https://github.com/dwest922/claude-water-meter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

An always-visible status bar estimate of the water footprint of your Claude Code usage,
computed from the session transcripts already on your disk.

```
🧪 ~412 mL
```

Click it for a full breakdown: totals by window, where the energy actually goes, a
14-day bar chart, and every coefficient the model uses.

## What is measured and what is guessed

This distinction is the whole point of the extension, so it is worth being blunt about.

**Measured.** Claude Code writes a JSONL transcript per session under
`~/.claude/projects/`. Every assistant turn carries a `usage` block with exact token
counts, split into output, fresh input, cache writes and cache reads. The extension
reads those. They are real numbers from your own machine.

**Modelled.** Turning tokens into joules, and joules into litres, is inference. Anthropic
publishes neither per-request energy nor water figures. Datacentre water-use
effectiveness varies by more than 10× between sites. Grid water intensity depends on
what happens to be generating. **Treat the output as an order of magnitude, not a
measurement.** That is why the tooltip and panel always show a range alongside the
central number.

### The default model

| Token class | Default | Reasoning |
|---|---|---|
| Output | 0.6 Wh / 1k | One full forward pass per token, memory-bandwidth bound, no batching gain along the sequence. ≈2.2 J/token, within the commonly cited 1–3 J range for frontier-scale models. |
| Prefill (input + cache write) | 0.03 Wh / 1k | Processed in parallel with far better hardware utilisation than decode. Set at 1/20th of output. |
| Cache read | 0.003 Wh / 1k | Not recomputed — the KV cache is loaded from memory. Set at 1/200th of output. |

| Water term | Default | Reasoning |
|---|---|---|
| On-site cooling (WUE) | 0.3 L / kWh | Mid-range for hyperscale. Near zero for closed-loop or air-cooled sites, >1 for evaporative cooling in hot climates. |
| Grid generation | 1.5 L / kWh | Upstream thermoelectric cooling and hydro losses. Wind and solar are ≈0; thermal plants much higher. |

The plausible range shown is 0.35× to 3× the central estimate.

**A counterintuitive result the panel makes visible:** cache reads are 200× cheaper per
token than output, but they outnumber output tokens by more than 100:1, so they end up
contributing a comparable share of the total. If you want to argue with one coefficient,
argue with that one.

### Not counted

Amortised model training, hardware manufacture, your own machine's CPU, and network
transfer. Each is real; none can be honestly attributed to a single session.

## Install

It is not on the Marketplace. Take the `.vsix` from the
[latest release](https://github.com/dwest922/claude-water-meter/releases/latest):

```bash
code --install-extension claude-water-meter-1.0.0.vsix
```

Or build it yourself — no dependencies to install first, Node 18+ is all it needs:

```bash
git clone https://github.com/dwest922/claude-water-meter.git
cd claude-water-meter
npm run package
code --install-extension claude-water-meter-*.vsix --force
```

Then reload the window (**Developer: Reload Window**). It activates on startup, needs
no configuration, and appears at the right-hand end of the status bar as `⚗ ~412 mL`.

## Settings

Everything lives under `claudeWater.*`:

- `scope` — `today` (default), `session`, `week` or `all`. `session` uses the most
  recently modified transcript.
- `refreshSeconds` — default 15. Only newly appended bytes are read, so this is cheap
  regardless of how large your transcript history gets.
- `showEnergyToo` — also show Wh in the status bar.
- `energy.*` and `water.*` — every coefficient above, editable.
- `uncertainty.lowMultiplier` / `highMultiplier` — the displayed range.
- `transcriptsPath` — override if your transcripts are not in `~/.claude/projects`.

## Commands

| Command | Does |
|---|---|
| `Claude Water: Show Breakdown` | Opens the detail panel (also on status bar click) |
| `Claude Water: Cycle Scope` | today → session → week → all |
| `Claude Water: Rescan All Transcripts` | Clears cached state and re-reads everything |

## How it stays cheap

A full first scan reads every transcript once. After that the extension records a byte
offset per file and reads only what has been appended, advancing the offset solely past
the last complete newline so a half-written entry is retried rather than lost.

Claude Code replays earlier turns into a resumed session's new transcript, which would
otherwise double-count heavily — on a 70-file history here, 2,914 duplicate requests.
The extension deduplicates by `requestId`, persisting the set alongside daily totals in
the extension's global storage.

## Testing

```bash
npm test       # unit maths and parsing
npm run smoke  # the real activate() path, end to end
```

`npm test` stubs the `vscode` module, replays every real transcript through the
extension's own parser, and asserts the unit maths and formatting. It prints the
aggregate so you can check it against an independent count. It passes with no
transcripts present.

`npm run smoke` drives `activate()` against a stubbed extension host — status bar,
tooltip, command registration, webview HTML for all four scopes — catching crashes that
pure-logic tests cannot. It needs transcripts to be meaningful; if this machine has
none, synthesise some first:

```bash
export HOME=/tmp/fakehome && mkdir -p "$HOME"
npm run fixture && npm run smoke
```

Both run in CI on Node 18, 20 and 22.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Better coefficients — with a citation — are the
most valuable contribution available.

## Licence

MIT. See [LICENSE](LICENSE).
