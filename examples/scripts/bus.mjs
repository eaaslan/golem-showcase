#!/usr/bin/env node
// Excerpt from a private repo (Golem studio), shown as a code example. Single-writer session bus so parallel agent sessions can coordinate.
// Paths and account details are sanitized.
// Studio bus: sessions see each other and leave each other messages, on this computer and the other one.
// Files live in shared/bus/ and travel through the sync daemon (git, every ~10 min). Each computer writes
// only its own files (<host>.jsonl, sessions-<host>.json), so the two computers never conflict.
//
//   node .claude/scripts/bus.mjs here <project> [--job <job>] [--doing "..."] --session <id>   say what this session works on
//   node .claude/scripts/bus.mjs who                                    open sessions on every computer
//   node .claude/scripts/bus.mjs send --to <project|session-id|all> "message" [--session <id>]
//   node .claude/scripts/bus.mjs inbox --session <id> [--peek]          unread messages for this session
//   node .claude/scripts/bus.mjs check "<topic words>"                  is this topic already an episode anywhere?
//
// The hooks call the same functions: SessionStart registers the session and prints who else is open;
// UserPromptSubmit keeps it alive and injects new messages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BUS = path.join(ROOT, 'shared', 'bus');
const STATE = path.join(ROOT, '.claude', 'state');
export const HOST = os.hostname().replace(/\.local$/, '').replace(/[^\w.-]/g, '-');
const ACTIVE_MS = 3 * 3600_000; // seen in the last 3 h = active; older entries show as idle
const KEEP_MS = 7 * 86400_000;

const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
const short = (id) => String(id || '').slice(0, 8);
const sessFile = (host = HOST) => path.join(BUS, `sessions-${host}.json`);
const msgFile = (host = HOST) => path.join(BUS, `${host}.jsonl`);
const readFile = (sid) => path.join(STATE, `bus-read-${String(sid).replace(/[^\w-]/g, '')}.json`);

function hosts(prefix) {
  if (!fs.existsSync(BUS)) return [];
  return fs.readdirSync(BUS).filter((f) => (prefix ? f.startsWith(prefix) : f.endsWith('.jsonl'))).map((f) => f.replace(prefix || '', '').replace(/\.jsonl?$/, '').replace(/^sessions-/, ''));
}

// ---- sessions --------------------------------------------------------------------------------------
export function register(sessionId, patch = {}) {
  if (!sessionId) return null;
  fs.mkdirSync(BUS, { recursive: true });
  const all = readJson(sessFile(), {});
  const now = Date.now();
  for (const [k, v] of Object.entries(all)) if (now - Date.parse(v.seen) > KEEP_MS) delete all[k];
  const cur = all[sessionId] || { host: HOST, started: new Date().toISOString() };
  Object.assign(cur, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null && v !== '')), { seen: new Date().toISOString() });
  all[sessionId] = cur;
  fs.writeFileSync(sessFile(), `${JSON.stringify(all, null, 1)}\n`);
  return cur;
}

export function end(sessionId) {
  const all = readJson(sessFile(), {});
  if (all[sessionId]) { all[sessionId].ended = new Date().toISOString(); fs.writeFileSync(sessFile(), `${JSON.stringify(all, null, 1)}\n`); }
}

export function sessions() {
  const out = [];
  for (const h of hosts('sessions-')) {
    for (const [id, s] of Object.entries(readJson(path.join(BUS, `sessions-${h}.json`), {}))) {
      if (s.ended) continue;
      out.push({ id, ...s, active: Date.now() - Date.parse(s.seen) < ACTIVE_MS });
    }
  }
  return out.sort((a, b) => String(b.seen).localeCompare(String(a.seen)));
}

const ago = (iso) => { const m = (Date.now() - Date.parse(iso)) / 60000; return m < 60 ? `${Math.round(m)} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`; };
export function whoText(selfId) {
  const list = sessions().filter((s) => s.id !== selfId);
  if (!list.length) return 'No other open sessions.';
  return list.map((s) => `- ${s.active ? 'ACTIVE' : 'idle'} ${s.host} ${short(s.id)} · ${s.project || 'project ?'}${s.job ? ` · ${s.job}` : ''}${s.doing ? ` · ${s.doing}` : ''} (seen ${ago(s.seen)} ago)`).join('\n');
}

// ---- messages --------------------------------------------------------------------------------------
export function send({ from, to, text }) {
  if (!String(text || '').trim()) throw new Error('message is empty');
  if (!to) throw new Error('--to <project|session-id|all> is required');
  fs.mkdirSync(BUS, { recursive: true });
  const me = from ? readJson(sessFile(), {})[from] : null;
  const msg = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), at: new Date().toISOString(), host: HOST, from: short(from) || 'user', fromProject: me?.project || '', to: String(to), text: String(text).trim() };
  fs.appendFileSync(msgFile(), `${JSON.stringify(msg)}\n`);
  return msg;
}

function allMessages() {
  const out = [];
  for (const h of hosts()) {
    for (const line of fs.readFileSync(msgFile(h), 'utf8').split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)); } catch {} }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

// Unread messages addressed to this session, its project or everyone (not the ones it sent).
export function inbox(sessionId, { peek = false } = {}) {
  const me = readJson(sessFile(), {})[sessionId] || {};
  const seen = new Set(readJson(readFile(sessionId), []));
  // Messages from before this session started are skipped, except broadcasts of the last 24 h
  // (so long-running sessions that register late still get announcements).
  const since = me.started || '';
  const dayAgo = new Date(Date.now() - 86400_000).toISOString();
  const mine = allMessages().filter((m) => (m.at >= since || (m.to === 'all' && m.at >= dayAgo)) && !seen.has(m.id) && m.from !== short(sessionId)
    && (m.to === 'all' || m.to === short(sessionId) || m.to === sessionId || (me.project && m.to === me.project)));
  if (!peek && mine.length) {
    fs.mkdirSync(STATE, { recursive: true });
    fs.writeFileSync(readFile(sessionId), JSON.stringify([...seen, ...mine.map((m) => m.id)].slice(-500)));
  }
  return mine;
}
export const inboxText = (msgs) => msgs.map((m) => `- [${new Date(m.at).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}] from ${m.host}/${m.from}${m.fromProject ? ` (${m.fromProject})` : ''} to ${m.to}: ${m.text}`).join('\n');

// ---- topic check: is this topic already an episode in any project? ----------------------------------
export function checkTopic(words) {
  const terms = String(words).toLocaleLowerCase('tr').split(/\s+/).filter((w) => w.length >= 3);
  if (!terms.length) return [];
  const hits = [];
  const projects = path.join(ROOT, 'projects');
  for (const p of fs.readdirSync(projects)) {
    const ep = path.join(projects, p, 'episodes');
    if (!fs.existsSync(ep) || !fs.statSync(ep).isDirectory()) continue;
    for (const slug of fs.readdirSync(ep)) {
      const j = readJson(path.join(ep, slug, 'job.json'), null);
      if (!j) continue;
      let plan = '';
      try { plan = fs.readFileSync(path.join(ep, slug, 'plan.md'), 'utf8').slice(0, 3000); } catch {}
      const hay = `${slug} ${j.title || ''} ${plan}`.toLocaleLowerCase('tr');
      const n = terms.filter((t) => hay.includes(t)).length;
      if (n) hits.push({ job: j.id, title: j.title || slug, status: j.status, score: n / terms.length });
    }
  }
  return hits.filter((h) => h.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, 10);
}

// ---- CLI -------------------------------------------------------------------------------------------
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const flags = new Set(['--session', '--to', '--job', '--doing']);
  const pos = argv.slice(1).filter((a, i, arr) => !a.startsWith('--') && !flags.has(arr[i - 1]));
  const sid = opt('session');
  if (cmd === 'here') {
    if (!sid) { console.error('--session <id> is required (the id is printed at session start)'); process.exit(1); }
    const s = register(sid, { project: pos[0], job: opt('job'), doing: opt('doing') });
    console.log(`registered ${short(sid)} on ${HOST}: ${s.project || '?'}${s.job ? ` · ${s.job}` : ''}`);
    const others = sessions().filter((x) => x.id !== sid && x.active && x.project && x.project === s.project);
    if (others.length) console.log(`WARNING: also active on ${s.project}: ${others.map((x) => `${x.host} ${short(x.id)}${x.job ? ` (${x.job})` : ''}`).join(', ')}. Agree who does what (bus.mjs send) before editing the same job.`);
  } else if (cmd === 'who') {
    console.log(whoText(sid));
  } else if (cmd === 'send') {
    const m = send({ from: sid, to: opt('to'), text: pos.join(' ') });
    console.log(`sent ${m.id} to ${m.to} (reaches the other computer after the next sync, ~10 min)`);
  } else if (cmd === 'inbox') {
    if (!sid) { console.error('--session <id> is required'); process.exit(1); }
    const msgs = inbox(sid, { peek: argv.includes('--peek') });
    console.log(msgs.length ? inboxText(msgs) : 'No new messages.');
  } else if (cmd === 'check') {
    const hits = checkTopic(pos.join(' '));
    console.log(hits.length ? hits.map((h) => `- ${h.job} "${h.title}" (${h.status}, match ${Math.round(h.score * 100)}%)`).join('\n') : 'No episode on this topic yet.');
  } else {
    console.error('usage: bus.mjs here|who|send|inbox|check (see the header of this file)');
    process.exit(1);
  }
}
