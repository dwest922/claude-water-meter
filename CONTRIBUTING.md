# Contributing

Thanks for taking a look. This is a small, deliberately dependency-free extension —
one runtime file, no build step, no `node_modules`. Keep it that way if you can.

## Getting set up

```bash
git clone https://github.com/dwest922/claude-water-meter.git
cd claude-water-meter
```

There is nothing to install. Node 18 or newer is the only requirement.

## Running the checks

```bash
npm test     # unit maths and parsing, with the vscode module stubbed
npm run smoke  # the real activate() path against a stubbed extension host
```

`npm test` passes with no transcripts on disk. `npm run smoke` needs transcripts to be
meaningful — it asserts that day buckets fill, byte offsets are recorded and state
persists. If you have used Claude Code on this machine it will read your real ones. If
not, synthesise some:

```bash
export HOME=/tmp/fakehome && mkdir -p "$HOME"
npm run fixture
npm run smoke
```

That is exactly what CI does.

## Trying it in VS Code

```bash
npm run package
code --install-extension claude-water-meter-*.vsix --force
```

Then reload the window. Or press <kbd>F5</kbd> in VS Code to launch an Extension
Development Host with the extension loaded from source.

## What changes are likely to be welcome

- **Better coefficients, with a citation.** Every energy and water number in
  `package.json` is an estimate, and the README says so. If you can point at a
  published figure that beats the current default, that is the most valuable
  contribution available. Argue with `whPerKiloCacheReadToken` first — it is the one
  doing the most unexamined work.
- **Transcript format robustness.** If Claude Code writes a shape the parser mishandles,
  a failing line added to `test.js` is worth more than a fix without one.
- **Accuracy of the measured half.** Token counts are meant to be exact. A discrepancy
  against an independent count is a bug.

## What to keep in mind

- **The measured/modelled split is the point of the extension.** Anything that blurs
  which numbers come from disk and which come from a coefficient works against it.
- **No runtime dependencies.** The extension reads local files and renders a webview;
  it should never need a package to do that.
- **The reader must never be told a guess is a measurement.** New numbers in the UI
  need their uncertainty shown alongside, as the existing ones do.

## Reporting a problem

Open an issue with your VS Code version, your OS, and — if the parser is involved —
a redacted transcript line that reproduces it. Token counts and timestamps are what
matter; prompt content is not needed and you should strip it.
