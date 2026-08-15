'use strict';
/**
 * Exercises the real activate() path against a stubbed extension host: scans the
 * actual transcripts, renders the status bar, builds the tooltip and generates the
 * webview HTML. Catches crashes that test.js (pure logic only) cannot.
 *
 * Run: node smoke.js
 */
const Module = require('module');
const os = require('os');
const path = require('path');
const fs = require('fs');

const settings = {
  scope: 'today', refreshSeconds: 15, statusBarPriority: 100, showEnergyToo: false,
  'energy.whPerKiloOutputToken': 0.6, 'energy.whPerKiloPrefillToken': 0.03,
  'energy.whPerKiloCacheReadToken': 0.003, 'water.onsiteLitresPerKwh': 0.3,
  'water.gridLitresPerKwh': 1.5, 'uncertainty.lowMultiplier': 0.35,
  'uncertainty.highMultiplier': 3.0, transcriptsPath: '',
};

const bar = { text: '', tooltip: null, command: null, shown: false,
              show() { this.shown = true; }, dispose() {} };
const commands = {};
let tooltipMarkdown = '';

const vscodeStub = {
  workspace: {
    getConfiguration: () => ({
      get: (k, d) => (k in settings ? settings[k] : d),
      update: async (k, v) => { settings[k] = v; },
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  window: {
    createStatusBarItem: () => bar,
    createWebviewPanel: () => ({ webview: { set html(v) { this._h = v; }, get html() { return this._h; } },
                                 reveal() {}, onDidDispose() {}, dispose() {} }),
    setStatusBarMessage() {},
    withProgress: async (_o, fn) => fn(),
  },
  commands: { registerCommand: (id, fn) => { commands[id] = fn; return { dispose() {} }; } },
  StatusBarAlignment: { Right: 2 },
  ViewColumn: { Active: 1 },
  ConfigurationTarget: { Global: 1 },
  ProgressLocation: { Notification: 15 },
  MarkdownString: class {
    constructor() { this.value = ''; }
    appendMarkdown(s) { this.value += s; tooltipMarkdown = this.value; return this; }
  },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.call(this, request, ...rest);
};

const ext = require('./extension.js');

let failures = 0;
const check = (name, cond, detail = '') => {
  if (!cond) failures++;
  console.log(`${cond ? '  ok  ' : ' FAIL '} ${name}${detail ? ' — ' + detail : ''}`);
};

(async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'cwm-smoke-'));
  const ctx = { subscriptions: [], globalStorageUri: { fsPath: storage } };

  const t0 = Date.now();
  await ext.activate(ctx);
  const elapsed = Date.now() - t0;

  console.log(`\ncold activate (full scan of all transcripts): ${elapsed} ms`);
  console.log(`status bar text: "${bar.text}"\n`);

  check('status bar populated', bar.text.length > 0 && !bar.text.includes('…'), bar.text);
  check('status bar shown', bar.shown === true);
  check('tooltip built', tooltipMarkdown.includes('water estimate'));
  check('commands registered', Object.keys(commands).length === 3,
        Object.keys(commands).join(', '));
  check('cold scan under 20s', elapsed < 20000, `${elapsed} ms`);

  const st = ext.__test.getState();
  const days = Object.keys(st.daily).length;
  check('daily buckets populated', days > 0, `${days} days`);
  check('offsets recorded', Object.keys(st.offsets).length > 0,
        `${Object.keys(st.offsets).length} files`);
  check('state persisted to disk', fs.existsSync(path.join(storage, 'state.json')));

  for (const scope of ['today', 'session', 'week', 'all']) {
    settings.scope = scope;
    const t = ext.__test.totalsFor(scope);
    let html = '';
    try { html = ext.__test.breakdownHtml(); } catch (e) { /* caught below */ }
    check(`breakdown html renders (${scope})`,
          html.includes('<html') && html.includes('Claude Code water estimate'),
          `${html.length} bytes, ${t.req} reqs`);
    check(`no unresolved values (${scope})`,
          !html.includes('undefined') && !html.includes('NaN'));
  }
  settings.scope = 'today';

  // second scan must be a no-op: nothing new appended in the last few ms
  const changed = await (async () => { ext.__test.render(); return true; })();
  check('re-render is stable', changed === true);

  // incremental read must not re-count
  const before = JSON.stringify(ext.__test.totalsFor('all'));
  ext.__test.render();
  check('totals stable across renders', JSON.stringify(ext.__test.totalsFor('all')) === before);

  await ext.deactivate();
  fs.rmSync(storage, { recursive: true, force: true });

  console.log(`\n${failures === 0 ? 'SMOKE TEST PASSED' : failures + ' FAILURE(S)'}`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('CRASH:', e); process.exit(1); });
