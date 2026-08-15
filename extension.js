'use strict';
/**
 * Claude Water Meter
 *
 * Reads Claude Code's local session transcripts (~/.claude/projects/**\/*.jsonl),
 * sums per-request token usage, and turns that into an ESTIMATED water footprint.
 *
 * The token counts are measured. Everything after that is a model with published
 * uncertainty of roughly an order of magnitude, so the UI shows a range and keeps
 * every coefficient in settings rather than burying it here.
 */

const vscode = require('vscode');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');

const SCOPES = ['today', 'session', 'week', 'all'];
const SCOPE_LABEL = { today: 'today', session: 'session', week: '7 days', all: 'all time' };

/** @type {vscode.StatusBarItem} */ let bar;
/** @type {vscode.ExtensionContext} */ let ctx;
let timer = null;
let panel = null;
let scanning = false;

/**
 * Persisted aggregation state.
 *   offsets  file -> bytes already consumed (only complete lines are counted)
 *   daily    'YYYY-MM-DD' -> token totals
 *   perFile  file -> token totals (used for the "session" scope)
 *   seen     request ids already counted, to survive Claude Code replaying
 *            earlier turns into a resumed session's new transcript
 */
let state = { offsets: {}, daily: {}, perFile: {}, seen: [], lastFile: null };
let seenSet = new Set();

// ---------------------------------------------------------------- settings

function cfg() {
  const c = vscode.workspace.getConfiguration('claudeWater');
  return {
    scope: c.get('scope', 'today'),
    refreshSeconds: Math.max(3, c.get('refreshSeconds', 15)),
    priority: c.get('statusBarPriority', 100),
    showEnergy: c.get('showEnergyToo', false),
    whOut: c.get('energy.whPerKiloOutputToken', 0.6),
    whPre: c.get('energy.whPerKiloPrefillToken', 0.03),
    whRead: c.get('energy.whPerKiloCacheReadToken', 0.003),
    onsite: c.get('water.onsiteLitresPerKwh', 0.3),
    grid: c.get('water.gridLitresPerKwh', 1.5),
    low: c.get('uncertainty.lowMultiplier', 0.35),
    high: c.get('uncertainty.highMultiplier', 3.0),
    transcripts: c.get('transcriptsPath', '') || path.join(os.homedir(), '.claude', 'projects'),
  };
}

// ------------------------------------------------------------------- model

const emptyTotals = () => ({ out: 0, prefill: 0, cacheRead: 0, req: 0 });

function addInto(target, src) {
  target.out += src.out; target.prefill += src.prefill;
  target.cacheRead += src.cacheRead; target.req += src.req;
  return target;
}

/** Token totals -> kWh and litres, with a plausible range. */
function toWater(t, c) {
  const wh = (t.out / 1000) * c.whOut
           + (t.prefill / 1000) * c.whPre
           + (t.cacheRead / 1000) * c.whRead;
  const kwh = wh / 1000;
  const litres = kwh * (c.onsite + c.grid);
  return { wh, kwh, litres, low: litres * c.low, high: litres * c.high };
}

function fmtLitres(l) {
  if (!isFinite(l) || l <= 0) return '0 mL';
  if (l < 0.001) return `${(l * 1e6).toFixed(0)} µL`;
  if (l < 1) return `${(l * 1000).toFixed(l < 0.1 ? 1 : 0)} mL`;
  if (l < 10) return `${l.toFixed(2)} L`;
  return `${l.toFixed(1)} L`;
}

function fmtWh(wh) {
  if (wh < 1) return `${(wh * 1000).toFixed(0)} mWh`;
  if (wh < 1000) return `${wh.toFixed(1)} Wh`;
  return `${(wh / 1000).toFixed(2)} kWh`;
}

const n = (x) => x.toLocaleString('en-GB');

// -------------------------------------------------------------- transcript

async function listTranscripts(root) {
  /** @type {string[]} */ const out = [];
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  }
  await walk(root);
  return out;
}

/**
 * Read only the bytes appended since we last looked. Returns the new offset,
 * which is advanced only past the last complete line so a half-written entry
 * is re-read next tick rather than dropped.
 */
async function readNew(file, from) {
  let st;
  try { st = await fsp.stat(file); } catch { return null; }
  if (st.size === from) return { offset: from, lines: [] };
  if (st.size < from) from = 0;                     // truncated or rotated

  const fh = await fsp.open(file, 'r');
  try {
    const len = st.size - from;
    const buf = Buffer.allocUnsafe(len);
    await fh.read(buf, 0, len, from);
    let text = buf.toString('utf8');
    let consumed = len;
    const lastNl = text.lastIndexOf('\n');
    if (lastNl === -1) return { offset: from, lines: [] };   // no complete line yet
    if (lastNl !== text.length - 1) {
      consumed = Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
      text = text.slice(0, lastNl + 1);
    }
    return { offset: from + consumed, lines: text.split('\n').filter(Boolean) };
  } finally {
    await fh.close();
  }
}

function localDay(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (isNaN(d)) return null;
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Pull usage out of one transcript line, or null if it isn't a billable turn. */
function parseLine(line) {
  let d;
  try { d = JSON.parse(line); } catch { return null; }
  if (d.type !== 'assistant') return null;
  const m = d.message;
  if (!m || typeof m !== 'object') return null;
  const u = m.usage;
  if (!u || typeof u !== 'object') return null;

  const id = d.requestId || m.id || null;
  const out = u.output_tokens || 0;
  const prefill = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const cacheRead = u.cache_read_input_tokens || 0;
  if (!out && !prefill && !cacheRead) return null;

  return { id, day: localDay(d.timestamp), model: m.model || 'unknown',
           t: { out, prefill, cacheRead, req: 1 } };
}

async function scan() {
  if (scanning) return false;
  scanning = true;
  let changed = false;
  try {
    const c = cfg();
    const files = await listTranscripts(c.transcripts);
    let newestMtime = -1, newestFile = state.lastFile;

    for (const f of files) {
      let st;
      try { st = await fsp.stat(f); } catch { continue; }
      if (st.mtimeMs > newestMtime) { newestMtime = st.mtimeMs; newestFile = f; }

      const from = state.offsets[f] || 0;
      if (st.size <= from) continue;

      const res = await readNew(f, from);
      if (!res) continue;
      state.offsets[f] = res.offset;

      for (const line of res.lines) {
        const e = parseLine(line);
        if (!e) continue;
        if (e.id) {
          if (seenSet.has(e.id)) continue;
          seenSet.add(e.id);
        }
        const day = e.day || localDay(null);
        state.daily[day] = addInto(state.daily[day] || emptyTotals(), e.t);
        state.perFile[f] = addInto(state.perFile[f] || emptyTotals(), e.t);
        changed = true;
      }
    }
    state.lastFile = newestFile;
    if (changed) await persist();
  } catch (err) {
    console.error('[claude-water-meter] scan failed:', err);
  } finally {
    scanning = false;
  }
  return changed;
}

// --------------------------------------------------------------- persistence

function stateFile() {
  return path.join(ctx.globalStorageUri.fsPath, 'state.json');
}

async function persist() {
  try {
    await fsp.mkdir(ctx.globalStorageUri.fsPath, { recursive: true });
    // Cap the dedupe set so it cannot grow without bound on a long-lived install.
    const seen = Array.from(seenSet);
    const capped = seen.length > 400000 ? seen.slice(seen.length - 400000) : seen;
    if (capped.length !== seen.length) seenSet = new Set(capped);
    await fsp.writeFile(stateFile(), JSON.stringify({ ...state, seen: capped }));
  } catch (err) {
    console.error('[claude-water-meter] persist failed:', err);
  }
}

async function restore() {
  try {
    const raw = await fsp.readFile(stateFile(), 'utf8');
    const s = JSON.parse(raw);
    state = {
      offsets: s.offsets || {}, daily: s.daily || {},
      perFile: s.perFile || {}, seen: [], lastFile: s.lastFile || null,
    };
    seenSet = new Set(s.seen || []);
  } catch {
    /* first run */
  }
}

// -------------------------------------------------------------- aggregation

function totalsFor(scope) {
  const acc = emptyTotals();
  if (scope === 'session') {
    return state.lastFile && state.perFile[state.lastFile]
      ? { ...state.perFile[state.lastFile] } : acc;
  }
  if (scope === 'today') {
    const d = state.daily[localDay(null)];
    return d ? { ...d } : acc;
  }
  if (scope === 'week') {
    const cutoff = new Date(); cutoff.setDate(cutoff.getDate() - 6);
    const cut = localDay(cutoff.toISOString());
    for (const [day, t] of Object.entries(state.daily)) if (day >= cut) addInto(acc, t);
    return acc;
  }
  for (const t of Object.values(state.daily)) addInto(acc, t);
  return acc;
}

// ------------------------------------------------------------------- render

function render() {
  const c = cfg();
  const t = totalsFor(c.scope);
  const w = toWater(t, c);

  bar.text = `$(beaker) ~${fmtLitres(w.litres)}${c.showEnergy ? ` · ${fmtWh(w.wh)}` : ''}`;

  const md = new vscode.MarkdownString(undefined, true);
  md.supportThemeIcons = true;
  md.appendMarkdown(`**Claude Code water estimate — ${SCOPE_LABEL[c.scope]}**\n\n`);
  md.appendMarkdown(`### ~${fmtLitres(w.litres)}\n`);
  md.appendMarkdown(`plausible range ${fmtLitres(w.low)} – ${fmtLitres(w.high)}\n\n`);
  md.appendMarkdown(`| | |\n|---|--:|\n`);
  md.appendMarkdown(`| Requests | ${n(t.req)} |\n`);
  md.appendMarkdown(`| Output tokens | ${n(t.out)} |\n`);
  md.appendMarkdown(`| Prefill tokens | ${n(t.prefill)} |\n`);
  md.appendMarkdown(`| Cache-read tokens | ${n(t.cacheRead)} |\n`);
  md.appendMarkdown(`| Energy | ${fmtWh(w.wh)} |\n\n`);
  md.appendMarkdown(`_Token counts are measured. The conversion to energy and water\n`);
  md.appendMarkdown(`is a model — assume it is right to about an order of magnitude._\n\n`);
  md.appendMarkdown(`Click for the full breakdown.`);
  bar.tooltip = md;
  bar.command = 'claudeWater.showBreakdown';
  bar.show();

  if (panel) panel.webview.html = breakdownHtml();
}

// ------------------------------------------------------------- webview panel

function esc(s) {
  return String(s).replace(/[&<>"]/g, (ch) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
}

function breakdownHtml() {
  const c = cfg();
  const rows = SCOPES.map((s) => {
    const t = totalsFor(s);
    const w = toWater(t, c);
    return { s, t, w };
  });

  const days = Object.entries(state.daily).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 14);
  const dayMax = Math.max(...days.map(([, t]) => toWater(t, c).litres), 1e-9);

  const contrib = (() => {
    const t = totalsFor(c.scope);
    const parts = [
      ['Output', (t.out / 1000) * c.whOut],
      ['Prefill', (t.prefill / 1000) * c.whPre],
      ['Cache read', (t.cacheRead / 1000) * c.whRead],
    ];
    const sum = parts.reduce((a, [, v]) => a + v, 0) || 1;
    return parts.map(([k, v]) => ({ k, v, pct: (v / sum) * 100 }));
  })();

  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);
       background:var(--vscode-editor-background);padding:22px 26px;line-height:1.55;font-size:13px;}
  h1{font-size:19px;margin:0 0 2px;font-weight:600;}
  h2{font-size:11px;text-transform:uppercase;letter-spacing:.09em;
     color:var(--vscode-descriptionForeground);margin:26px 0 10px;font-weight:600;}
  .lede{color:var(--vscode-descriptionForeground);margin:0 0 4px;}
  .hero{font-size:38px;font-weight:650;margin:14px 0 2px;}
  .range{color:var(--vscode-descriptionForeground);font-size:12.5px;}
  table{border-collapse:collapse;width:100%;}
  th,td{text-align:left;padding:6px 10px 6px 0;border-bottom:1px solid var(--vscode-panel-border);}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;}
  .bar{height:7px;border-radius:4px;background:var(--vscode-progressBar-background,#0a84ff);}
  .track{background:var(--vscode-panel-border);border-radius:4px;height:7px;width:100%;}
  .muted{color:var(--vscode-descriptionForeground);}
  .note{border-left:3px solid var(--vscode-textLink-foreground);padding:10px 14px;margin-top:26px;
        background:var(--vscode-textBlockQuote-background);border-radius:0 5px 5px 0;font-size:12.5px;}
  code{font-family:var(--vscode-editor-font-family);
       background:var(--vscode-textCodeBlock-background);padding:1px 5px;border-radius:3px;}
</style></head><body>

<h1>Claude Code water estimate</h1>
<p class="lede">Measured token usage, modelled footprint.</p>

<div class="hero">~${esc(fmtLitres(toWater(totalsFor(c.scope), c).litres))}</div>
<div class="range">${esc(SCOPE_LABEL[c.scope])} · plausible range
  ${esc(fmtLitres(toWater(totalsFor(c.scope), c).low))} –
  ${esc(fmtLitres(toWater(totalsFor(c.scope), c).high))}</div>

<h2>By window</h2>
<table>
  <tr><th>Window</th><th class="num">Requests</th><th class="num">Output tok</th>
      <th class="num">Energy</th><th class="num">Water</th></tr>
  ${rows.map(({ s, t, w }) => `<tr>
    <td>${esc(SCOPE_LABEL[s])}${s === c.scope ? ' <span class="muted">← shown</span>' : ''}</td>
    <td class="num">${esc(n(t.req))}</td>
    <td class="num">${esc(n(t.out))}</td>
    <td class="num">${esc(fmtWh(w.wh))}</td>
    <td class="num">~${esc(fmtLitres(w.litres))}</td></tr>`).join('')}
</table>

<h2>Where the energy goes (${esc(SCOPE_LABEL[c.scope])})</h2>
<table>
  ${contrib.map((p) => `<tr>
    <td style="width:110px">${esc(p.k)}</td>
    <td style="width:100%"><div class="track"><div class="bar" style="width:${p.pct.toFixed(1)}%"></div></div></td>
    <td class="num" style="width:64px">${p.pct.toFixed(1)}%</td></tr>`).join('')}
</table>
<p class="muted" style="margin-top:8px">Cache reads are cheap per token but enormous in
volume, so they often rival output despite the 200× lower coefficient.</p>

<h2>Last 14 days</h2>
<table>
  ${days.length ? days.map(([day, t]) => {
    const w = toWater(t, c);
    return `<tr><td style="width:96px">${esc(day)}</td>
      <td style="width:100%"><div class="track"><div class="bar"
        style="width:${((w.litres / dayMax) * 100).toFixed(1)}%"></div></div></td>
      <td class="num" style="width:86px">~${esc(fmtLitres(w.litres))}</td></tr>`;
  }).join('') : '<tr><td class="muted">No usage recorded yet.</td></tr>'}
</table>

<h2>The model</h2>
<table>
  <tr><td>Output</td><td class="num">${c.whOut} Wh / 1k tokens</td></tr>
  <tr><td>Prefill (input + cache write)</td><td class="num">${c.whPre} Wh / 1k tokens</td></tr>
  <tr><td>Cache read</td><td class="num">${c.whRead} Wh / 1k tokens</td></tr>
  <tr><td>Datacentre cooling (WUE)</td><td class="num">${c.onsite} L / kWh</td></tr>
  <tr><td>Grid generation water</td><td class="num">${c.grid} L / kWh</td></tr>
</table>

<div class="note">
  <strong>Read this as an order of magnitude, not a measurement.</strong>
  The token counts are real — they come from your own transcripts. Everything after
  that is inference. Anthropic does not publish per-request energy or water figures,
  datacentre WUE varies by more than 10× between sites, and grid water intensity
  depends on what is generating at the time. The coefficients are all editable under
  <code>claudeWater.*</code> in Settings; the range shown is
  ${c.low}×–${c.high}× the central estimate.
  <br><br>
  Not counted: amortised training, hardware manufacture, your own machine's CPU, or
  network transfer.
</div>

</body></html>`;
}

// ----------------------------------------------------------------- commands

async function showBreakdown() {
  if (panel) { panel.reveal(vscode.ViewColumn.Active); panel.webview.html = breakdownHtml(); return; }
  panel = vscode.window.createWebviewPanel(
    'claudeWaterBreakdown', 'Claude Water', vscode.ViewColumn.Active, { enableScripts: false });
  panel.webview.html = breakdownHtml();
  panel.onDidDispose(() => { panel = null; });
}

async function cycleScope() {
  const c = vscode.workspace.getConfiguration('claudeWater');
  const cur = c.get('scope', 'today');
  const next = SCOPES[(SCOPES.indexOf(cur) + 1) % SCOPES.length];
  await c.update('scope', next, vscode.ConfigurationTarget.Global);
  render();
  vscode.window.setStatusBarMessage(`Claude Water: showing ${SCOPE_LABEL[next]}`, 2000);
}

async function rescan() {
  state = { offsets: {}, daily: {}, perFile: {}, seen: [], lastFile: null };
  seenSet = new Set();
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Claude Water: rescanning transcripts…' },
    async () => { await scan(); });
  render();
}

// ------------------------------------------------------------------ lifecycle

async function activate(context) {
  ctx = context;
  const c = cfg();

  bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, c.priority);
  bar.text = '$(beaker) …';
  bar.tooltip = 'Claude Water Meter — scanning transcripts';
  bar.show();
  context.subscriptions.push(bar);

  context.subscriptions.push(
    vscode.commands.registerCommand('claudeWater.showBreakdown', showBreakdown),
    vscode.commands.registerCommand('claudeWater.cycleScope', cycleScope),
    vscode.commands.registerCommand('claudeWater.rescan', rescan),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('claudeWater')) { restartTimer(); render(); }
    }),
  );

  await restore();
  await scan();
  render();
  restartTimer();
}

function restartTimer() {
  if (timer) clearInterval(timer);
  timer = setInterval(async () => {
    const changed = await scan();
    if (changed) render();
  }, cfg().refreshSeconds * 1000);
}

function deactivate() {
  if (timer) clearInterval(timer);
  return persist();
}

module.exports = { activate, deactivate };

// Exposed so the logic can be verified outside the extension host (see test.js).
module.exports.__test = {
  parseLine, readNew, toWater, fmtLitres, fmtWh, localDay, listTranscripts,
  breakdownHtml, totalsFor, render, getState: () => state,
};
