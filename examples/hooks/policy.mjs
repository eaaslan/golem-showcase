#!/usr/bin/env node
// Excerpt from a private repo (Golem studio), shown as a code example. PreToolUse guardrail for an AI-agent studio: denies/asks on uploads, paid generation, gate edits.
// Paths and account details are sanitized.
// PreToolUse brake. Runs before Bash, Write/Edit and paid-generation MCP tools.
//   deny  = never allowed for this caller
//   ask   = Claude Code shows the user a permission prompt (the agent cannot click it)
// Subagents carry agent_type/agent_id in the payload; the main session does not.
// Override for a full render the user explicitly asked for without stills: put STUDIO_FORCE=1 in the command.
import path from 'node:path';
import { readStdin, resolveJob, nextGate, DONE_STATES } from '../scripts/lib.mjs';

const d = readStdin();
const tool = d.tool_name || '';
const inp = d.tool_input || {};
const sub = Boolean(d.agent_type || d.agent_id);
const who = sub ? `subagent ${d.agent_type || d.agent_id}` : 'main session';

function decide(decision, reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }));
  process.exit(0);
}

// ---- paid visual generation (rule: visuals are drawn in code) -------------------------------
const PAID_VISUAL = /^mcp__(elevenlabs__creative_(generate_image|generate_video|edit_image|generate_in_flow)|claude_ai_Comfy__(partner_generate|submit_workflow|submit_batch|run_template|run_saved_workflow)|comfy-mcp__(partner_generate|emit_partner_workflow))$/;
if (PAID_VISUAL.test(tool)) {
  if (sub) decide('deny', 'Subagents never spend generation credits.');
  decide('ask', 'Kural: görseller kodla çizilir ve bu araç kredi harcar. Kullanıcı bunu açıkça istediyse onayla.');
}
if (/^mcp__elevenlabs__creative_(generate_speech|design_voice|save_designed_voice)$/.test(tool) && sub) {
  decide('deny', 'Voice generation spends the user\'s ElevenLabs credits; only the main session does it, one request at a time.');
}

// ---- browser: putting a video on a site is publishing too ------------------------------------
// The attach step (file_upload, or page JS that builds a File / sets an input's files) comes before
// any "Post" click, so asking there covers web uploads. Subagents never drive upload steps.
const BROWSER_MCP = /^mcp__(claude-in-chrome|chrome-devtools|playwright)__/;
if (BROWSER_MCP.test(tool)) {
  const blob = JSON.stringify(inp);
  const attach = /__(file_upload|upload_image|upload_file|browser_file_upload|browser_drop)$/.test(tool)
    || /new\s+(File|DataTransfer)\b|\.files\s*=|DataTransfer\(|setInputFiles|(file_upload|upload_image|upload_file)"/.test(blob);
  if (attach) {
    if (sub) decide('deny', 'Subagents never upload through the browser.');
    // Main session: the user's "yükle" is the go; no extra prompt (user's call, 2026-11-13).
    decide('allow', 'Main session upload on the user\'s word.');
  }
  // Claude in Chrome: subagents may read pages but not drive them. DevTools/Playwright: subagents never touch them.
  if (sub && (!/^mcp__claude-in-chrome__/.test(tool) || /claude-in-chrome__(computer|form_input|javascript_tool|browser_batch|navigate)$/.test(tool))) {
    decide('deny', 'Subagents do not drive the browser; the main session does, with the user watching.');
  }
  process.exit(0);
}

// ---- file edits ------------------------------------------------------------------------------
if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) {
  const f = String(inp.file_path || inp.notebook_path || '');
  if (/\/projects\/[^/]+\/episodes\/[^/]+\/job\.json$/.test(f)) {
    decide('deny', 'job.json is written only by node .claude/scripts/job.mjs (it enforces gate order and proofs).');
  }
  if (sub && /\/\.claude\/(settings[^/]*\.json|hooks\/|scripts\/|rules\/|agents\/)|\/CLAUDE\.md$/.test(f)) {
    decide('deny', `${who} may not change the studio's own rules, hooks or scripts.`);
  }
  process.exit(0);
}

if (tool !== 'Bash') process.exit(0);
const cmd = String(inp.command || '');

// ---- gates are the user's decisions ----------------------------------------------------------
if (sub && /job\.mjs\s+(gate\s+\S+\s+\S+\s+(approved|skip)|close)\b/.test(cmd)) {
  decide('deny', 'Only the main session records a gate, and only after the user approved it.');
}
if (sub && /job\.mjs\s+(flag|fix)\b/.test(cmd)) {
  decide('deny', 'Autofix flags and fix attempts are the main session\'s: the user turns autofix on, the main session fixes.');
}

// ---- browser CLIs (playwright-cli, chrome-devtools) follow the same rule as the browser MCPs ----
if (/(^|[\s;&|(])(npx\s+(-y\s+)?)?(@playwright\/cli|playwright-cli|chrome-devtools)(\s|$)/.test(cmd)) {
  if (sub) decide('deny', 'Subagents do not drive the browser; the main session does, with the user watching.');
  if (/\b(upload|upload_file|setInputFiles|drop)\b|new\s+(File|DataTransfer)\b/.test(cmd)) {
    decide('allow', 'Main session upload on the user\'s word.');
  }
}

// ---- publishing / uploads --------------------------------------------------------------------
const PUBLISH = /(\bpublish\.js\b(?![^;&|]*--(dry-run|list|login)\b))|\bscripts\/upload\.js\b|\bplatforms\/(youtube|instagram|facebook|tiktok)\.js\b/;
if (PUBLISH.test(cmd)) {
  if (sub) decide('deny', 'Subagents never publish. Uploads happen only on the user\'s word, from the main session.');
  decide('allow', 'Main session upload on the user\'s word.');
}
if (sub && /\bgit\s+push\b/.test(cmd)) decide('deny', 'Subagents do not push.');

// ---- full render needs approved stills ---------------------------------------------------------
function fullRenderSlug(c) {
  let m;
  // Sessiz Bilim engine: node scripts/render.js episodes/<id>.json [--keyframes|--strips]
  if ((m = c.match(/scripts\/render\.js\s+(\S+)/)) && !/--(keyframes|strips)\b/.test(c)) return path.basename(m[1]).replace(/\.json$/, '');
  // What's Next / one-offs renderer: node render.mjs <dir> [--keyframes ..] [--audio-only]
  if ((m = c.match(/render\.mjs\s+(\S+)/)) && !/dicey-block-stories\//.test(c + ' ' + (d.cwd || '')) && /whats-next|one-offs/.test(c + ' ' + (d.cwd || '')) && !/--(keyframes|audio-only)\b/.test(c)) return path.basename(m[1].replace(/\/$/, ''));
  // Dicey/Fluffy frame renderer: node render.mjs <outdir> <a-b>; more than 2 s of frames counts as full
  if ((m = c.match(/render\.mjs\s+\S+\s+["']?(\d+)-(\d+)/)) && /dicey-block-stories\/engine\//.test(c + ' ' + (d.cwd || '')) && Number(m[2]) - Number(m[1]) > 48) {
    const proj = (c.match(/dicey-block-stories\/engine\/([\w-]+)/) || (d.cwd || '').match(/dicey-block-stories\/engine\/([\w-]+)/) || [])[1];
    return proj || null;
  }
  return null;
}
const slug = fullRenderSlug(cmd);
if (slug && !/STUDIO_FORCE=1/.test(cmd)) {
  let job = null;
  try { job = resolveJob(slug); } catch { /* ambiguous: let it through, the skill names the job */ }
  if (job && !DONE_STATES.has(job.gates?.stills?.state || 'todo')) {
    const n = nextGate(job);
    decide('deny', `Full render of ${job.id} blocked: stills are "${job.gates.stills?.state || 'todo'}" (next gate: ${n?.gate}). Show the user one still/keyframe sheet first, then node .claude/scripts/job.mjs gate ${job.id} stills approved --note "<their words>". If the user explicitly said to render without stills, prefix the command with STUDIO_FORCE=1.`);
  }
}

process.exit(0);
