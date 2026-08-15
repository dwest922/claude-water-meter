'use strict';
/**
 * Verifies the extension's parsing and maths outside the VS Code extension host,
 * by stubbing the `vscode` module. Run: node test.js
 *
 * The token totals it prints must match an independent count of the same
 * transcripts — that is the whole point of the exercise.
 */
const Module = require('module');
const path = require('path');
const os = require('os');

// --- minimal vscode stub -------------------------------------------------
const settings = {
  'energy.whPerKiloOutputToken': 0.6,
  'energy.whPerKiloPrefillToken': 0.03,
  'energy.whPerKiloCacheReadToken': 0.003,
  'water.onsiteLitresPerKwh': 0.3,
  'water.gridLitresPerKwh': 1.5,
  'uncertainty.lowMultiplier': 0.35,
  'uncertainty.highMultiplier': 3.0,
};
const vscodeStub = {
  workspace: {
    getConfiguration: () => ({ get: (k, d) => (k in settings ? settings[k] : d) }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  window: {}, commands: {}, StatusBarAlignment: { Right: 2 },
  MarkdownString: class {}, ViewColumn: {}, ConfigurationTarget: {},
  ProgressLocation: {},
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeStub;
  return origLoad.call(this, request, ...rest);
};

const { __test } = require('./extension.js');

// --- run -----------------------------------------------------------------
let failures = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}: ${actual}${ok ? '' : `  (expected ${expected})`}`);
}

(async () => {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const files = await __test.listTranscripts(root);
  console.log(`transcripts found: ${files.length}\n`);

  const seen = new Set();
  const tot = { out: 0, prefill: 0, cacheRead: 0, req: 0 };
  const byDay = {};
  let dupes = 0, unparsed = 0;

  for (const f of files) {
    const res = await __test.readNew(f, 0);
    if (!res) continue;
    for (const line of res.lines) {
      const e = __test.parseLine(line);
      if (!e) { unparsed++; continue; }
      if (e.id) {
        if (seen.has(e.id)) { dupes++; continue; }
        seen.add(e.id);
      }
      tot.out += e.t.out; tot.prefill += e.t.prefill;
      tot.cacheRead += e.t.cacheRead; tot.req += e.t.req;
      const d = byDay[e.day] || (byDay[e.day] = { out: 0, prefill: 0, cacheRead: 0, req: 0 });
      d.out += e.t.out; d.prefill += e.t.prefill; d.cacheRead += e.t.cacheRead; d.req++;
    }
  }

  console.log('AGGREGATE');
  console.log(`  requests    ${tot.req.toLocaleString()}`);
  console.log(`  output      ${tot.out.toLocaleString()}`);
  console.log(`  prefill     ${tot.prefill.toLocaleString()}`);
  console.log(`  cache read  ${tot.cacheRead.toLocaleString()}`);
  console.log(`  duplicates skipped ${dupes.toLocaleString()}`);
  console.log(`  non-usage lines    ${unparsed.toLocaleString()}\n`);

  const w = __test.toWater(tot, {
    whOut: 0.6, whPre: 0.03, whRead: 0.003, onsite: 0.3, grid: 1.5, low: 0.35, high: 3.0,
  });
  console.log('ALL-TIME ESTIMATE');
  console.log(`  energy  ${__test.fmtWh(w.wh)}`);
  console.log(`  water   ~${__test.fmtLitres(w.litres)}  (${__test.fmtLitres(w.low)} – ${__test.fmtLitres(w.high)})\n`);

  const days = Object.keys(byDay).sort();
  const span = days.length ? `  (${days[0]} … ${days[days.length - 1]})` : '  (no transcripts on this machine)';
  console.log(`day buckets: ${days.length}${span}\n`);

  console.log('UNIT CHECKS');
  // 1M output tokens @ 0.6 Wh/1k = 600 Wh = 0.6 kWh; x 1.8 L/kWh = 1.08 L
  const u = __test.toWater({ out: 1e6, prefill: 0, cacheRead: 0, req: 1 },
    { whOut: 0.6, whPre: 0.03, whRead: 0.003, onsite: 0.3, grid: 1.5, low: 0.35, high: 3 });
  check('1M output tokens -> Wh', Math.round(u.wh), 600);
  check('1M output tokens -> litres', Number(u.litres.toFixed(3)), 1.08);
  check('format 0.5 L', __test.fmtLitres(0.5), '500 mL');
  check('format 2.5 L', __test.fmtLitres(2.5), '2.50 L');
  check('format 0.0004 L', __test.fmtLitres(0.0004), '400 µL');
  check('format 12.34 L', __test.fmtLitres(12.34), '12.3 L');
  check('parseLine ignores user turns', __test.parseLine('{"type":"user"}'), null);
  check('parseLine survives junk', __test.parseLine('not json'), null);
  check('parseLine ignores usage-less assistant',
    __test.parseLine('{"type":"assistant","message":{}}'), null);
  const p = __test.parseLine(JSON.stringify({
    type: 'assistant', requestId: 'req_x', timestamp: '2026-08-15T09:00:00Z',
    message: { model: 'claude-opus-5', usage: { output_tokens: 10, input_tokens: 2,
      cache_creation_input_tokens: 3, cache_read_input_tokens: 100 } },
  }));
  check('parseLine output', p && p.t.out, 10);
  check('parseLine folds input+cache_create into prefill', p && p.t.prefill, 5);
  check('parseLine cache read', p && p.t.cacheRead, 100);

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
})();
