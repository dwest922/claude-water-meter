'use strict';
/**
 * Writes synthetic Claude Code transcripts so smoke.js can exercise the real
 * activate() path on a machine that has never run Claude Code — a CI runner.
 *
 * These are NOT a fixture for asserting exact totals; they exist so the scan,
 * dedup, day-bucketing and state-persistence paths have something to chew on.
 * Deliberately included: duplicate requestIds across files (Claude Code replays
 * earlier turns into a resumed session's transcript), user turns, usage-less
 * assistant turns, and a junk line — all of which the parser must survive.
 *
 * Usage: node scripts/make-fixture.js [targetDir]
 * Default target: $HOME/.claude/projects
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = process.argv[2] || path.join(os.homedir(), '.claude', 'projects');

// Day 0 is today, so the `today` scope has data to show.
const dayISO = (back) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
};

let seq = 0;
const turn = (back, hour, usage) => JSON.stringify({
  type: 'assistant',
  requestId: `req_fixture_${String(++seq).padStart(4, '0')}`,
  timestamp: `${dayISO(back)}T${String(hour).padStart(2, '0')}:00:00.000Z`,
  message: { model: 'claude-opus-5', usage },
});

const u = (out, input, cacheCreate, cacheRead) => ({
  output_tokens: out,
  input_tokens: input,
  cache_creation_input_tokens: cacheCreate,
  cache_read_input_tokens: cacheRead,
});

const projects = {
  '-home-runner-alpha': ['session-a.jsonl', 'session-b.jsonl'],
  '-home-runner-beta': ['session-c.jsonl'],
};

let written = 0;
const replayed = [];

for (const [proj, files] of Object.entries(projects)) {
  const dir = path.join(root, proj);
  fs.mkdirSync(dir, { recursive: true });

  files.forEach((file, fi) => {
    const lines = [];

    // A resumed session replays the previous file's turns verbatim. Keep the
    // exact same line so dedup is tested by requestId, not by chance.
    if (fi > 0 && replayed.length) lines.push(...replayed.slice(0, 3));

    for (let back = 4; back >= 0; back--) {
      for (let n = 0; n < 3; n++) {
        const line = turn(back, 9 + n, u(400 + n * 50, 900, 1200, 60000 + n * 5000));
        lines.push(line);
        if (fi === 0 && replayed.length < 3) replayed.push(line);
      }
    }

    // Noise the parser must ignore rather than crash on.
    lines.push(JSON.stringify({ type: 'user', message: { content: 'hello' } }));
    lines.push(JSON.stringify({ type: 'assistant', message: {} }));
    lines.push('{ this is not valid json');

    fs.writeFileSync(path.join(dir, file), lines.join('\n') + '\n', 'utf8');
    written++;
  });
}

console.log(`fixture: ${written} transcript(s) under ${root}`);
console.log(`         days ${dayISO(4)} … ${dayISO(0)}, ${seq} unique requests, 3 replayed`);
