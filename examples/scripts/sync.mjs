#!/usr/bin/env node
// Excerpt from a private repo (Golem studio), shown as a code example. Two-machine git sync daemon: locks, rebase, bulk-folder skip, failure alerts.
// Paths and account details are sanitized.
// Keeps the studio repos and Claude's memory the same on every computer (Mac, Windows) through GitHub.
//   node .claude/scripts/sync.mjs auto   commit everything, pull (rebase), push, memory both ways. Run by the
//                                        sync daemon every 10 min (launchd / Task Scheduler) and by the session
//                                        hooks; a lock keeps two runs (two sessions, daemon) from overlapping.
//   node .claude/scripts/sync.mjs pull|push   old names for auto
//   node .claude/scripts/sync.mjs status what would sync, nothing changed
// Never "pull --autostash" on a dirty tree: other sessions are editing files at the same time, so local
// changes are committed first and only then rebased onto the other computer's commits.
// Media stays out through .gitignore. Files over 50 MB are never committed (GitHub limit is 100 MB).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const STUDIO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const HOME = os.homedir();
// One repo holds everything (golem): projects, apps/publish-hub, resources.
const REPOS = [STUDIO];
const HOST = os.hostname().replace(/\.local$/, '');
const MAX_BYTES = 50 * 1024 * 1024;
const PUSH_MS = 15 * 60_000;
// A folder that adds this many files and bytes in one run is generated output (render frames: 2 GB on
// 2026-11-29 blocked the sync for a day). It is left out and named, so someone adds it to .gitignore.
const BULK_FILES = 150;
const BULK_BYTES = 150 * 1024 * 1024;
const SECRET = /(^|\/)(\.env(\..*)?|.*\.pem|client_secret.*\.json|.*token.*\.json|credentials.*\.json)$/i;

// Shared memory lives in the repo; Claude reads it from ~/.claude/projects/<encoded project path>/memory.
const SHARED_MEM = path.join(STUDIO, 'memory');
const LOCAL_MEM = path.join(HOME, '.claude', 'projects', STUDIO.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
const BASE_FILE = path.join(STUDIO, '.claude', 'state', 'memory-sync-base.json');

const mode = process.argv[2] || 'status';
const report = [];

function git(repo, args, opts = {}) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}
const name = (r) => path.basename(r);
const hash = (f) => (fs.existsSync(f) ? crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex') : null);
const mdFiles = (d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.md')) : []);

// Three-way merge per file against the hashes seen at the last sync: whichever side changed wins;
// if both changed, the local copy wins and the other is kept as <name>.from-other-pc.md.
function syncMemory() {
  fs.mkdirSync(SHARED_MEM, { recursive: true });
  fs.mkdirSync(LOCAL_MEM, { recursive: true });
  let base = {};
  try { base = JSON.parse(fs.readFileSync(BASE_FILE, 'utf8')); } catch {}
  const files = new Set([...mdFiles(SHARED_MEM), ...mdFiles(LOCAL_MEM)]);
  let moved = 0;
  for (const f of files) {
    if (f.endsWith('.from-other-pc.md')) continue;
    const L = path.join(LOCAL_MEM, f), S = path.join(SHARED_MEM, f);
    const hl = hash(L), hs = hash(S), hb = base[f] ?? null;
    if (hl === hs) { base[f] = hl; continue; }
    // Deleted on one side and untouched on the other since the last sync: delete it everywhere.
    if (!hl && hs === hb) { fs.rmSync(S); delete base[f]; moved++; continue; }
    if (!hs && hl === hb && hb) { fs.rmSync(L); delete base[f]; moved++; continue; }
    if (!hs || (hs === hb && hl)) { fs.copyFileSync(L, S); moved++; }
    else if (!hl || hl === hb) { fs.copyFileSync(S, L); moved++; }
    else {
      fs.copyFileSync(S, L.replace(/\.md$/, '.from-other-pc.md'));
      fs.copyFileSync(L, S);
      report.push(`memory: ${f} changed on both computers; kept this one, other copy saved as ${f.replace(/\.md$/, '.from-other-pc.md')}`);
    }
    base[f] = hash(L);
  }
  fs.mkdirSync(path.dirname(BASE_FILE), { recursive: true });
  fs.writeFileSync(BASE_FILE, JSON.stringify(base, null, 1));
  if (moved) report.push(`memory: ${moved} file(s) synced`);
}

function pull(repo) {
  try {
    const before = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['pull', '--rebase', '--autostash', '-q']);
    const got = git(repo, ['rev-list', '--count', `${before}..HEAD`]);
    if (got !== '0') report.push(`${name(repo)}: pulled ${got} commit(s) from the other computer`);
  } catch (e) {
    const msg = String(e.stderr || e.message).split('\n').find((l) => l.trim()) || 'unknown error';
    try { git(repo, ['rebase', '--abort']); } catch {}
    report.push(`${name(repo)}: PULL FAILED (${msg.slice(0, 160)}). Local files untouched; fix by hand before editing.`);
  }
}

function push(repo) {
  try {
    git(repo, ['add', '-A']);
    const staged = git(repo, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
    const skipped = [];
    for (const f of staged) {
      const full = path.join(repo, f);
      const big = fs.existsSync(full) && fs.statSync(full).size > MAX_BYTES;
      if (big || SECRET.test(f)) { git(repo, ['reset', '-q', '--', f]); skipped.push(`${f}${big ? ' (>50 MB)' : ' (looks like a secret)'}`); }
    }
    const groups = {};
  for (const f of staged) {
    if (SECRET.test(f)) continue;
    const dir = path.posix.dirname(f);
    const full = path.join(repo, f);
    const g = (groups[dir] ||= { files: [], bytes: 0 });
    g.files.push(f);
    try { g.bytes += fs.existsSync(full) ? fs.statSync(full).size : 0; } catch {}
  }
  for (const [dir, g] of Object.entries(groups)) {
    if (g.files.length < BULK_FILES || g.bytes < BULK_BYTES) continue;
    git(repo, ['reset', '-q', '--', dir]);
    skipped.push(`${dir}/ (${g.files.length} files, ${Math.round(g.bytes / 1048576)} MB: generated output? add it to .gitignore)`);
    for (const f of g.files) staged.splice(staged.indexOf(f), 1);
  }
  if (skipped.length) report.push(`${name(repo)}: not synced: ${skipped.join(', ')}`);
    const n = staged.length - skipped.length;
    if (n > 0) git(repo, ['commit', '-q', '-m', `sync(${HOST}): ${n} file(s), ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`]);
    const unpushed = git(repo, ['rev-list', '--count', '@{u}..HEAD']);
    if (unpushed === '0') return;
    try { git(repo, ['push', '-q'], { timeout: PUSH_MS }); }
    catch { git(repo, ['pull', '--rebase', '-q']); git(repo, ['push', '-q'], { timeout: PUSH_MS }); }
    report.push(`${name(repo)}: pushed ${unpushed} commit(s)`);
  } catch (e) {
    try { git(repo, ['rebase', '--abort']); } catch {}
    report.push(`${name(repo)}: PUSH FAILED (${String(e.stderr || e.message).split('\n').find((l) => l.trim())?.slice(0, 160)}). Changes are committed locally; run sync push again.`);
  }
}

// One sync at a time on this computer (sessions and the daemon all call it). A lock older than 10 min is stale.
const LOCK = path.join(STUDIO, '.claude', 'state', 'sync.lock');
const STATUS = path.join(STUDIO, '.claude', 'state', 'sync-status.json');
function notifyDesktop(title, body) {
  const env = { ...process.env, GOLEM_T: title, GOLEM_B: body };
  try {
    if (process.platform === 'win32') {
      const ps = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; $x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); $n = $x.GetElementsByTagName('text'); $n.Item(0).AppendChild($x.CreateTextNode($env:GOLEM_T)) > $null; $n.Item(1).AppendChild($x.CreateTextNode($env:GOLEM_B)) > $null; [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))";
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { env, timeout: 20000, stdio: 'ignore', windowsHide: true });
    } else if (process.platform === 'darwin') {
      execFileSync('osascript', ['-e', 'display notification (system attribute "GOLEM_B") with title (system attribute "GOLEM_T")'], { env, timeout: 10000, stdio: 'ignore' });
    }
  } catch { /* a missing notification must never break the sync */ }
}

function withLock(fn) {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  try {
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
  } catch {
    let age = Infinity;
    let alive = true;
    try { age = Date.now() - fs.statSync(LOCK).mtimeMs; } catch {}
    try { process.kill(JSON.parse(fs.readFileSync(LOCK, 'utf8')).pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
    if (age < 10 * 60_000 && alive) { if (mode !== 'auto-quiet') report.push('another sync is running; skipped'); return false; }
    fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), tookOver: true }));
  }
  try { fn(); return true; } finally { fs.rmSync(LOCK, { force: true }); }
}

// Commit first, then rebase onto the other computer, then push: safe while sessions are editing.
// Sessions keep writing files while this runs, so a rebase can be refused ("unstaged changes"): commit
// what appeared and try again. Only a real conflict (both computers changed the same lines) is a failure.
function commitAll(repo) {
  git(repo, ['add', '-A']);
  const staged = git(repo, ['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
  const skipped = [];
  for (const f of staged) {
    const full = path.join(repo, f);
    const big = fs.existsSync(full) && fs.statSync(full).size > MAX_BYTES;
    if (big || SECRET.test(f)) { git(repo, ['reset', '-q', '--', f]); skipped.push(`${f}${big ? ' (>50 MB)' : ' (looks like a secret)'}`); }
  }
  if (skipped.length) report.push(`${name(repo)}: not synced: ${skipped.join(', ')}`);
  const n = staged.length - skipped.length;
  if (n > 0) git(repo, ['commit', '-q', '-m', `sync(${HOST}): ${n} file(s), ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`]);
  return n;
}

function auto(repo) {
  let err = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      // A session may hold git's own index lock for a moment; wait instead of failing.
      const idx = path.join(repo, '.git', 'index.lock');
      if (fs.existsSync(idx)) {
        let age = 0;
        try { age = Date.now() - fs.statSync(idx).mtimeMs; } catch {}
        if (age > 10 * 60_000) { fs.rmSync(idx, { force: true }); report.push(`${name(repo)}: removed a stale git index.lock (${Math.round(age / 60_000)} min old)`); }
        else execFileSync('sleep', ['2']);
      }
      const n = commitAll(repo);
      git(repo, ['fetch', '-q']);
      const behind = git(repo, ['rev-list', '--count', 'HEAD..@{u}']);
      if (behind !== '0') {
        // Untracked/ignored files stay where they are; tracked files were all committed just above.
        git(repo, ['rebase', '-q', '@{u}']);
        report.push(`${name(repo)}: took ${behind} commit(s) from the other computer`);
      }
      const ahead = git(repo, ['rev-list', '--count', '@{u}..HEAD']);
      if (ahead !== '0') { git(repo, ['push', '-q'], { timeout: PUSH_MS }); report.push(`${name(repo)}: pushed ${ahead} commit(s)`); }
      else if (n > 0) report.push(`${name(repo)}: committed ${n} file(s)`);
      return;
    } catch (e) {
      err = String(e.stderr || e.message);
      const conflict = /CONFLICT|could not apply|Merge conflict/i.test(err) || fs.existsSync(path.join(repo, '.git', 'rebase-merge')) || fs.existsSync(path.join(repo, '.git', 'rebase-apply'));
      try { git(repo, ['rebase', '--abort']); } catch {}
      if (conflict) {
        const files = (err.match(/CONFLICT[^\n]*/g) || []).join('; ').slice(0, 300);
        report.push(`${name(repo)}: SYNC FAILED, both computers changed the same file (${files || 'see git status'}). Local commits are kept and nothing was lost; a session must run: git pull --rebase, fix the conflict, node .claude/scripts/sync.mjs auto.`);
        return;
      }
      // Dirty tree, index lock, push raced by the other computer, network blip: try again.
      execFileSync('sleep', [String(attempt * 2)]);
    }
  }
  const line = (err || '').split('\n').find((l) => l.trim()) || 'unknown error';
  // Offline is normal (laptop on the move): commits stay local and go out on the next run.
  if (/Could not resolve host|unable to access|Connection (timed out|refused)|Network is unreachable/i.test(err || '')) report.push(`${name(repo)}: offline, changes are committed locally and will go out on the next run`);
  else report.push(`${name(repo)}: SYNC FAILED (${line.slice(0, 160)}). Local commits are kept; a session should check git status.`);
}

if (['auto', 'auto-quiet', 'pull', 'push'].includes(mode)) {
  withLock(() => { syncMemory(); REPOS.forEach(auto); });
  const failed = report.some((l) => /FAILED/.test(l));
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(STATUS, 'utf8')); } catch {}
  const failingSince = failed ? prev.failingSince || new Date().toISOString() : null;
  let notified = failed ? !!prev.notified : false;
  if (failed && !notified && Date.now() - Date.parse(failingSince) > 30 * 60_000) {
    notifyDesktop('Golem senkronu bozuk', `${Math.round((Date.now() - Date.parse(failingSince)) / 60_000)} dakikadır başarısız. Bir session aç, düzelttir.`);
    notified = true;
  }
  try { fs.writeFileSync(STATUS, JSON.stringify({ at: new Date().toISOString(), host: HOST, ok: !failed, failingSince, notified, report }, null, 1)); } catch {}
}
else {
  for (const r of REPOS) {
    const changed = git(r, ['status', '--porcelain']).split('\n').filter(Boolean).length;
    let behind = '?';
    try { git(r, ['fetch', '-q']); behind = git(r, ['rev-list', '--count', 'HEAD..@{u}']); } catch {}
    report.push(`${name(r)}: ${changed} local change(s), ${behind} commit(s) waiting on GitHub`);
  }
  report.push(`memory: local ${LOCAL_MEM} (${mdFiles(LOCAL_MEM).length} files) ↔ shared ${SHARED_MEM} (${mdFiles(SHARED_MEM).length} files)`);
}

// Hooks print into the session; quiet when nothing happened.
if (report.length && mode !== 'auto-quiet') process.stdout.write(`## Sync (${mode}, ${HOST})\n${report.map((l) => `- ${l}`).join('\n')}\n`);
else if (mode === 'auto-quiet' && report.length) console.log(`${new Date().toISOString()} ${report.join(' | ')}`);
