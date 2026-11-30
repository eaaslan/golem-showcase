#!/usr/bin/env node
// Excerpt from a private repo (Golem studio), shown as a code example. Job-card CLI: approval gates, evidence, autofix flag per video job.
// Paths and account details are sanitized.
// Job cards: one folder per video under projects/<project>/episodes/<slug>/ (job.json, plan.md, WORKLOG.md, evidence/).
//
//   node .claude/scripts/job.mjs list [--all]
//   node .claude/scripts/job.mjs new <series>/<slug> --title "..." [--match a,b] [--source p1,p2] [--post id]
//   node .claude/scripts/job.mjs show <job>
//   node .claude/scripts/job.mjs gate <job> <gate> <todo|waiting|approved|skip> [--note "..."] [--force]
//   node .claude/scripts/job.mjs next <job> "what happens next"
//   node .claude/scripts/job.mjs pin <job> [--session <id>]
//   node .claude/scripts/job.mjs close <job>        (status done; the panel tracks it from here)
//   node .claude/scripts/job.mjs flag <job> autofix <on|off|default> [--max 2]   (only on the user's word)
//   node .claude/scripts/job.mjs fix <job> --note "defect -> change" [--asked "user's words"]
//
// autofix: after a render, defects found by verify-render or the critic are fixed and re-rendered
// without asking, at most --max times per round (a round starts when stills or render last changed).
// Off (the default unless the series sets "autofix" in projects/registry.json): every fix needs the
// user's yes, passed as --asked. Effective value: job flag, else series default, else off.
//
// <job> is "series/slug", a bare slug, a match alias or a publish-hub post id.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import {
  ROOT, WORK, DONE_STATES, registry, listJobs, resolveJob, saveJob, nextGate, jobDir, expand, writePin, short,
} from './lib.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const VALUE_FLAGS = new Set(['--title', '--match', '--source', '--post', '--note', '--session', '--max', '--asked']);
const pos = [];
for (let i = 1; i < argv.length; i++) {
  if (VALUE_FLAGS.has(argv[i])) i++;
  else if (!argv[i].startsWith('--')) pos.push(argv[i]);
}
const die = (m) => { console.error(m); process.exit(1); };
const need = (ref) => resolveJob(ref) || die(`no job "${ref}". List: node .claude/scripts/job.mjs list`);

function autofix(j) {
  const series = registry()[j.series] || {};
  const on = j.flags?.autofix ?? series.autofix ?? false;
  const max = Number(j.flags?.maxFix ?? series.maxFix ?? 2);
  const marks = [j.gates.stills?.at, j.gates.render?.at].filter(Boolean).sort();
  const since = marks[marks.length - 1] || '';
  const used = (j.fixes || []).filter((f) => f.at > since && f.auto).length;
  return { on: Boolean(on), max, used, source: j.flags?.autofix !== undefined ? 'job' : series.autofix !== undefined ? 'series' : 'default' };
}

function row(j) {
  const n = nextGate(j);
  const where = j.status === 'done' ? 'done' : n ? `${n.gate}: ${n.state}` : 'all gates passed';
  const af = autofix(j).on ? ' [autofix]' : '';
  return `${j.id.padEnd(28)} ${String(j.title || '').slice(0, 34).padEnd(34)} ${where.padEnd(22)} ${j.next ? '→ ' + j.next : ''}${af}`;
}

const today = () => new Date().toISOString().slice(0, 10);

switch (cmd) {
  case 'list': {
    const jobs = listJobs().filter((j) => opt('all') || j.status !== 'done');
    if (!jobs.length) { console.log('no open jobs'); break; }
    for (const j of jobs) console.log(row(j));
    break;
  }

  case 'new': {
    const id = pos[0];
    if (!id || !/^[\w-]+\/[\w-]+$/.test(id)) die('usage: new <series>/<slug> --title "..."');
    const [series, slug] = id.split('/');
    const reg = registry()[series] || die(`unknown series "${series}". Known: ${Object.keys(registry()).join(', ')}`);
    if (resolveJob(id)) die(`${id} already exists`);
    const d = jobDir(id);
    fs.mkdirSync(path.join(d, 'evidence'), { recursive: true });
    const job = {
      id, series, slug,
      title: opt('title', slug),
      status: 'open',
      match: String(opt('match', slug)).split(',').filter(Boolean),
      source: opt('source') ? String(opt('source')).split(',') : [],
      post: opt('post', `${reg.postPrefix || ''}${slug}`),
      order: reg.gates,
      gates: Object.fromEntries(reg.gates.map((g) => [g, { state: 'todo' }])),
      next: 'write the script table and show it',
      created: new Date().toISOString(),
    };
    saveJob(job);
    const plan = path.join(d, 'plan.md');
    if (!fs.existsSync(plan)) {
      fs.writeFileSync(plan, `# ${job.title}\n\nSeries: ${reg.name} · Bible: \`${reg.bible}\` · Source: ${job.source.join(', ') || '(not yet)'}\n\n## Idea\n\n## Brief\n\n## Hooks\n\n## Script\n\n| # | Beat (what the viewer sees) | Caption TR | Caption EN | Sec |\n|---|---|---|---|---|\n\n## Script review\n\n## Decisions\n\n## Change history\n\n- ${today()}: job created\n`);
    }
    const wl = path.join(d, 'WORKLOG.md');
    if (!fs.existsSync(wl)) {
      fs.writeFileSync(wl, `# WORKLOG ${id}\n\nRewrite this file (prune, never append). It is what the next session needs.\n\n## Status\n\nJust created.\n\n## Dead ends (with why)\n\n## Next steps\n\n1. Script table → show the user → gate script\n\n## Key locations\n\n- Bible: ${reg.bible}\n`);
    }
    console.log(`created ${path.relative(ROOT, jobDir(id))}/ (job.json, plan.md, WORKLOG.md, evidence/)`);
    break;
  }

  case 'show': {
    const j = need(pos[0]);
    console.log(JSON.stringify(j, null, 2));
    const af = autofix(j);
    console.log(`\nautofix: ${af.on ? 'on' : 'off'} (${af.source}), fixes this round: ${af.used}/${af.max}`);
    console.log(`folder: ${path.relative(ROOT, jobDir(j.id))}/`);
    break;
  }

  case 'gate': {
    const [ref, gate, state] = pos;
    const j = need(ref);
    if (!j.gates[gate]) die(`${j.id} has no gate "${gate}". Gates: ${j.order.join(', ')}`);
    if (!['todo', 'waiting', 'approved', 'skip'].includes(state)) die('state must be todo|waiting|approved|skip');
    const force = opt('force', false);
    if (state === 'approved' && !force) {
      const earlier = j.order.slice(0, j.order.indexOf(gate)).filter((g) => !DONE_STATES.has(j.gates[g].state));
      if (earlier.length) die(`${gate} cannot pass before: ${earlier.join(', ')} (use --force only if the user said so)`);
      const check = registry()[j.series]?.checks?.[gate];
      if (check) {
        const c = check.cmd.replace('{match}', j.match[0]);
        try {
          execSync(c, { cwd: expand(check.cwd), stdio: 'pipe' });
        } catch (e) {
          die(`${gate} check failed (${c}):\n${(e.stdout || '') + (e.stderr || '')}`);
        }
      }
      if (gate === 'render') {
        const ev = path.join(jobDir(j.id), 'evidence');
        const files = fs.existsSync(ev) ? fs.readdirSync(ev).filter((f) => /^render-.*\.json$/.test(f)) : [];
        if (!files.length) die('render needs proof: run node .claude/scripts/verify-render.mjs <mp4> --job ' + j.id);
        const bad = files.filter((f) => !JSON.parse(fs.readFileSync(path.join(ev, f), 'utf8')).ok);
        if (bad.length) die(`render proof failed: ${bad.join(', ')} (see the file for the checks)`);
        // Motion: a motion-critic review newer than the motion evidence of the same language.
        const reviewed = fs.readdirSync(ev).filter((f) => /^motion-review-.*\.md$/.test(f)).filter((f) => {
          const m = path.join(ev, f.replace('motion-review-', 'motion-').replace(/\.md$/, '.json'));
          return fs.existsSync(m) && fs.statSync(path.join(ev, f)).mtimeMs >= fs.statSync(m).mtimeMs;
        });
        // Viewer: a cold-viewer review newer than the render proof, ending in VERDICT: SHOW (renders from 2026-11-26 on).
        const newest = Math.max(...files.map((f) => fs.statSync(path.join(ev, f)).mtimeMs));
        if (newest >= Date.parse('2026-11-26T00:00:00+03:00') && !opt('force')) {
          const shown = fs.readdirSync(ev).filter((f) => /^viewer-(?!stills).*\.md$/.test(f)).filter((f) => {
            const proof = path.join(ev, f.replace('viewer-', 'render-').replace(/\.md$/, '.json'));
            return fs.existsSync(proof) && fs.statSync(path.join(ev, f)).mtimeMs >= fs.statSync(proof).mtimeMs && /^VERDICT:\s*SHOW\b/m.test(fs.readFileSync(path.join(ev, f), 'utf8'));
          });
          if (!shown.length) die('render needs a viewer review with VERDICT: SHOW: node .claude/scripts/hook-frames.mjs <mp4> --job ' + j.id + ' --lang <lang>, then the viewer agent (it writes evidence/viewer-<lang>.md). FIX → fix and re-render; KILL → do not show it, park the job. --force only if the user said to skip it');
        }
        if (!reviewed.length && !opt('force')) die('render needs a motion review: run the motion-critic agent on evidence/motion-<lang>.json (it writes evidence/motion-review-<lang>.md); --force only if the user said to skip it');
      }
    }
    j.gates[gate] = { state, at: new Date().toISOString(), ...(opt('note') ? { note: String(opt('note')) } : {}) };
    // Reopening a gate reopens everything after it: a proof only counts while it postdates the change.
    if (state === 'todo' || state === 'waiting') {
      for (const g of j.order.slice(j.order.indexOf(gate) + 1)) {
        if (j.gates[g].state === 'approved') j.gates[g] = { state: 'todo', at: new Date().toISOString(), note: `reopened by ${gate}` };
      }
      if (j.status === 'done') j.status = 'open';
    }
    saveJob(j);
    console.log(row(j));
    break;
  }

  case 'next': {
    const j = need(pos[0]);
    j.next = pos.slice(1).join(' ');
    saveJob(j);
    console.log(row(j));
    break;
  }

  case 'pin': {
    const j = need(pos[0]);
    writePin(opt('session', 'last'), j.id);
    if (opt('session')) writePin('last', j.id);
    console.log(`pinned ${j.id}\n`);
    console.log(fs.readFileSync(path.join(jobDir(j.id), 'WORKLOG.md'), 'utf8'));
    break;
  }

  case 'close': {
    const j = need(pos[0]);
    j.status = 'done';
    saveJob(j);
    console.log(`${j.id} closed (${short(j.updated)})`);
    break;
  }

  case 'flag': {
    const [ref, name, value] = pos;
    const j = need(ref);
    if (name !== 'autofix' || !['on', 'off', 'default'].includes(value)) die('usage: flag <job> autofix <on|off|default> [--max N]');
    j.flags = { ...(j.flags || {}) };
    if (value === 'default') { delete j.flags.autofix; delete j.flags.maxFix; } else j.flags.autofix = value === 'on';
    if (opt('max')) j.flags.maxFix = Number(opt('max'));
    if (!Object.keys(j.flags).length) delete j.flags;
    saveJob(j);
    const af = autofix(j);
    console.log(`${j.id}: autofix ${af.on ? 'on' : 'off'} (${af.source}), max ${af.max} fixes per round`);
    break;
  }

  case 'fix': {
    const j = need(pos[0]);
    if (!opt('note') || opt('note') === true) die('usage: fix <job> --note "defect -> change" [--asked "user\'s words"]');
    const af = autofix(j);
    const asked = opt('asked') && opt('asked') !== true ? String(opt('asked')) : null;
    if (!asked) {
      if (!af.on) die(`${j.id}: autofix is off. Show the user the defect and the proposed change, then pass their answer with --asked "<their words>".`);
      if (af.used >= af.max) die(`${j.id}: ${af.used}/${af.max} automatic fixes used this round. Stop and ask the user (show the defect, what was tried, the proposed next change); pass their answer with --asked.`);
    }
    j.fixes = [...(j.fixes || []), { at: new Date().toISOString(), note: String(opt('note')), auto: !asked, ...(asked ? { asked } : {}) }];
    saveJob(j);
    console.log(`${j.id}: fix recorded (${asked ? 'user asked' : `automatic ${af.used + 1}/${af.max}`}). Now change, re-render, verify.`);
    break;
  }

  default:
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
}
